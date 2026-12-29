import { z } from "zod";
import { hash } from "../../db/core.js";
import { targets } from "../../db/seed/index.js";
import {
  ticket,
  message,
  patch,
  canReopen,
} from "../../packages/contracts/index.js";
export function check(ok, codeNum, version) {
  if (!ok) throw { codeNum, version };
}
export function page(f) {
  const limit = z.coerce
    .number()
    .int()
    .min(1)
    .max(100)
    .parse(f.limit || 25);
  if (!f.cursor)
    return ["infinity", "ffffffff-ffff-ffff-ffff-ffffffffffff", limit];
  const [time, id] = Buffer.from(f.cursor, "base64url").toString().split("|");
  check(Number.isFinite(Date.parse(time)), 422);
  return [time, z.uuid().parse(id), limit];
}
const scope = "t.w=$1 and ($2 or t.requester=$3 or t.team_id=$4)";
const args = ({ w, admin, m }) => [
  w,
  admin,
  m.role === "customer" ? m.id : null,
  m.role === "agent" ? m.team_id : null,
];
const fields = `t.*,t.updated::text as stamp,
 (select name from memberships m join users u on m.uid=u.id where m.w=t.w and m.id=t.assignee_id) as owner,
 (select json_agg(x order by kind) from targets x where x.w=t.w and x.ticket=t.id and (x.kind='reply' or x.cycle=t.cycle)) as targets`;
export function tickets(route) {
  route("get", "/tickets", async (c) => {
    const { q, filters: f, m } = c,
      [time, id, n] = page(f),
      rawQ = f.q || null,
      likeQ = rawQ ? rawQ.replace(/[\\%_]/g, "\\$&") : null;
    const rows = await q(
      `select ${fields} from tickets t where ${scope} and (updated,t.id)<($5,$6)
 and ($7::text is null or state=$7) and ($8::text is null or priority=$8)
 and ($9::text is null or title ilike '%'||$9||'%' escape '\\' or number::text=$10)
 and (not $11 or assignee_id=$12) and (not $13 or assignee_id is null)
 and (not $14 or exists(select from targets x where x.w=t.w and x.ticket=t.id and met_at is null and due_at<now()))
 order by updated desc,t.id desc limit $15`,
      ...args(c),
      time,
      id,
      f.state || null,
      f.priority || null,
      likeQ,
      rawQ,
      f.mine === "true",
      m.id,
      f.unassigned === "true",
      f.overdue === "true",
      n + 1,
    );
    const last = rows[n - 1];
    return {
      items: rows.slice(0, n),
      next_cursor:
        rows.length > n
          ? Buffer.from(last.stamp + "|" + last.id).toString("base64url")
          : null,
    };
  });
  const T = "/tickets/:tid";
  route("get", T, async (c) => {
    const { q, one, w, m, params } = c,
      id = z.uuid().parse(params.tid);
    const t = await one(
      `select ${fields} from tickets t where ${scope} and t.id=$5`,
      ...args(c),
      id,
    );
    check(t, 404);
    t.messages = await q(
      "select x.id,x.visibility,x.body,x.created,u.name from messages x join memberships a on a.w=x.w and a.id=x.author join users u on u.id=a.uid where x.w=$1 and ticket=$2 and ($3 or visibility='public') order by x.created,x.id",
      w,
      id,
      m.role !== "customer",
    );
    return t;
  });
  for (const action of [
    "create",
    "claim",
    "messages",
    "update",
    "resolve",
    "reopen",
  ]) {
    route(
      action === "update" ? "patch" : "post",
      action === "create"
        ? "/tickets"
        : action === "update"
          ? T
          : T + "/" + action,
      async (c) => {
        const { q, one, w, m, admin, req, b, params, audit } = c;
        const customer = m.role === "customer",
          create = action === "create";
        const key = hash(
          z.string().min(1).max(200).parse(req.get("idempotency-key")),
        );
        const match = req.get("if-match");
        const id = create ? null : z.uuid().parse(params.tid);
        const op = [req.method, action, id].join("/");
        const payload = hash(JSON.stringify([b, match]));
        const keys = [w, m.id, op, key];
        const read = (id) =>
          one(
            `select t.* from tickets t where ${scope} and t.id=$5 for update`,
            ...args(c),
            id,
          );
        let t = create ? null : await read(id);
        if (!create) check(t, 404);
        if (create) check(customer, 403);
        if (action === "update") check(admin, 403);
        if (action === "messages" && customer)
          check(b?.visibility === "public" && !b?.request_input, 403);
        if (["claim", "resolve"].includes(action)) check(!customer, 403);
        const prior = await one(
          "select * from idempotency where w=$1 and actor=$2 and operation=$3 and key_hash=$4 and created>now()-interval '24 hours'",
          ...keys,
        );
        if (prior) {
          check(prior.payload === payload, 409);
          if (create) check(await read(prior.result.id), 404);
          return prior.result;
        }
        let msg;
        if (create) {
          const d = ticket.parse(b);
          const { n } = await one(
            "update workspaces set next_number=next_number+1 where id=$1 returning next_number-1 as n",
            w,
          );
          t = await one(
            "insert into tickets(w,number,requester,team_id,title,priority) values($1,$2,$3,$4,$5,$6) returning *",
            w,
            n,
            m.id,
            d.team_id,
            d.title,
            d.priority,
          );
          await targets(q, w, t);
          msg = { body: d.body, visibility: "public" };
        } else {
          check(match === '"' + t.version + '"', 409, t.version);
          check(
            t.state !== "Closed" &&
              (action === "reopen") === (t.state === "Resolved"),
            409,
          );
          const assigned = admin || t.assignee_id === m.id;
          const eligible = (mid) =>
            one(
              "select id from memberships where w=$1 and id=$2 and active and ((role='agent' and team_id=$3) or ($4 and role in ('manager','owner')))",
              w,
              mid,
              t.team_id,
              action === "reopen",
            );
          if (action === "claim") {
            check(!t.assignee_id && t.state === "Open", 409);
            t.assignee_id = m.id;
            t.state = "Active";
          } else if (action === "update") {
            const d = patch.parse(b);
            if (d.priority) t.priority = d.priority;
            else {
              if (d.assignee_id) check(await eligible(d.assignee_id), 422);
              t.assignee_id = d.assignee_id;
              t.state = d.assignee_id ? "Active" : "Open";
            }
          } else if (action === "messages") {
            check(customer || assigned, 403);
            msg = message.parse(b);
            if (msg.visibility === "public") {
              if (customer) {
                if (t.state === "Waiting") t.state = "Active";
              } else {
                await q(
                  "update targets set met_at=now() where w=$1 and ticket=$2 and kind='reply' and met_at is null",
                  w,
                  id,
                );
                if (msg.request_input) {
                  check(t.state === "Active", 409);
                  t.state = "Waiting";
                }
              }
            } else check(!msg.request_input, 422);
          } else if (action === "resolve") {
            check(assigned, 403);
            check(
              ["Active", "Waiting"].includes(t.state) &&
                (await one(
                  "select from targets where w=$1 and ticket=$2 and kind='reply' and met_at is not null",
                  w,
                  id,
                )),
              409,
            );
            t.state = "Resolved";
            await q(
              "update targets set met_at=now() where w=$1 and ticket=$2 and kind='resolution' and cycle=$3",
              w,
              id,
              t.cycle,
            );
          } else {
            check(customer || assigned, 403);
            check(canReopen(t.resolved, Date.now()), 409);
            if (!(await eligible(t.assignee_id))) t.assignee_id = null;
            t.state = t.assignee_id ? "Active" : "Open";
            t.cycle++;
            await q(
              "insert into targets(w,ticket,kind,cycle,duration,due_at) select w,ticket,kind,$3,duration,now()+duration*interval '1 second' from targets where w=$1 and ticket=$2 and kind='resolution' and cycle=1",
              w,
              id,
              t.cycle,
            );
          }
          t = await one(
            "update tickets set version=version+1,updated=now(),assignee_id=$3,priority=$4,state=$5,cycle=$6,resolved=case when $5='Resolved' then now() end where w=$1 and id=$2 and version=$7 returning *",
            w,
            id,
            t.assignee_id,
            t.priority,
            t.state,
            t.cycle,
            t.version,
          );
          check(t, 409);
        }
        if (msg) {
          const row = await one(
            "insert into messages(w,ticket,author,visibility,body) values($1,$2,$3,$4,$5) returning id",
            w,
            t.id,
            m.id,
            msg.visibility,
            msg.body,
          );
          t.message_id = row.id;
          const recipient = customer ? t.assignee_id : t.requester;
          if (!create && msg.visibility === "public" && recipient)
            await q(
              "insert into jobs(w,ticket,event,recipient,kind,trace) values($1,$2,$3,$4,'reply',$5)",
              w,
              t.id,
              row.id,
              recipient,
              req.trace,
            );
        }
        await audit(action === "messages" ? msg.visibility : action, t.id);
        t.targets = await q(
          "select * from targets where w=$1 and ticket=$2 and (kind='reply' or cycle=$3)",
          w,
          t.id,
          t.cycle,
        );
        await q(
          "insert into idempotency(w,actor,operation,key_hash,payload,result) values($1,$2,$3,$4,$5,$6) on conflict(w,actor,operation,key_hash) do update set result=excluded.result,payload=excluded.payload,created=now()",
          ...keys,
          payload,
          JSON.stringify(t),
        );
        return t;
      },
    );
  }
}
