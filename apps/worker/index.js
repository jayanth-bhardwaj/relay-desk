import nodemailer from "nodemailer";
import { pool, tx, env, emit } from "../../db/core.js";
const mail = nodemailer.createTransport({
  host: env.SMTP_HOST,
  port: Number(env.SMTP_PORT),
  connectionTimeout: 4000,
  greetingTimeout: 4000,
  socketTimeout: 7000,
});
export async function scan() {
  for (const { id: w } of (await pool.query("select id from workspaces"))
    .rows) {
    await tx(async (q, one) => {
      await q("select from workspaces where id=$1 for update", w);
      const closed = await q(
        "update tickets set state='Closed',updated=now(),version=version+1 where w=$1 and state='Resolved' and resolved<=now()-interval '48 hours' returning id",
        w,
      );
      for (const t of closed)
        await q(
          "insert into audit_events(w,actor,action,entity,trace) values($1,'worker','closed',$2,gen_random_uuid())",
          w,
          t.id,
        );
      const overdue = await q(
        "select * from targets x where w=$1 and due_at<now() and (met_at is null or met_at>due_at) and not exists(select from breaches b where b.w=x.w and b.target=x.id) limit 100 for update skip locked",
        w,
      );
      for (const x of overdue) {
        const job = await one(
          "insert into jobs(w,ticket,event,recipient,kind,trace) select w,$2,$3,id,'escalation',gen_random_uuid() from memberships where w=$1 and active and role in ('manager','owner') order by role,id limit 1 returning id,trace",
          w,
          x.ticket,
          x.id,
        );
        await q(
          "insert into breaches(w,target,due_at,job) values($1,$2,$3,$4)",
          w,
          x.id,
          x.due_at,
          job.id,
        );
        await q(
          "insert into audit_events(w,actor,action,entity,trace) values($1,'worker','breach',$2,$3)",
          w,
          x.ticket,
          job.trace,
        );
      }
      if (overdue.length + closed.length)
        await q("update workspaces set revision=revision+1 where id=$1", w);
    });
  }
}
const ready =
  "(state='ready' and due_at<=now() or state='sending' and expiry<now())";
export async function deliver() {
  const job = await tx(async (q, one) =>
    one(
      `update jobs j set state='sending',attempts=attempts+1,lease=gen_random_uuid(),expiry=now()+interval '60 seconds' from (select w,id from jobs where ${ready} order by due_at limit 1 for update skip locked) s where j.w=s.w and j.id=s.id returning j.*`,
    ),
  );
  if (!job) return false;
  const { w, id, lease, attempts } = job;
  const dest = await tx(async (q, one) => {
    const user = await one(
      `select email from jobs j join memberships m on j.w=m.w and j.recipient=m.id join users u on m.uid=u.id join tickets t on j.w=t.w and j.ticket=t.id where j.w=$1 and j.id=$2 and lease=$3 and m.active and
 (m.role in ('owner','manager') or (j.kind='reply' and ((m.role='customer' and t.requester=m.id) or (m.role='agent' and m.team_id=t.team_id and t.assignee_id=m.id))))`,
      w,
      id,
      lease,
    );
    if (user)
      await q(
        "insert into notices(w,job) values($1,$2) on conflict do nothing",
        w,
        id,
      );
    return user;
  });
  let state = "cancelled",
    delay = 0;
  if (dest) {
    try {
      await mail.sendMail({
        from: "desk@relay.test",
        to: dest.email,
        subject: "Relay Desk update",
        messageId: "<" + id + "@relay.test>",
        text: "Sign in to view your notifications. " + env.ORIGIN,
      });
      state = "sent";
    } catch {
      state = attempts >= 5 ? "failed" : "ready";
      delay = ([10, 30, 90, 270][attempts - 1] || 0) + Math.random() * 2;
    }
  }
  const done = await tx(async (q, one) => {
    await q("select from workspaces where id=$1 for update", w);
    const row = await one(
      "update jobs set state=$4,lease=null,expiry=null,due_at=now()+$5*interval '1 second' where w=$1 and id=$2 and lease=$3 returning id",
      w,
      id,
      lease,
      state,
      delay,
    );
    if (row)
      await q("update workspaces set revision=revision+1 where id=$1", w);
    return row;
  });
  if (done)
    await emit("worker", {
      kind: "log",
      level: state === "sent" ? "info" : "warning",
      category: "availability",
      code: {
        sent: "notice_sent",
        ready: "delivery_retry",
        failed: "delivery_failed",
        cancelled: "delivery_cancelled",
      }[state],
      trace_id: job.trace,
    });
  return true;
}
async function sample() {
  for (const [service, sql] of [
    ["queue", "jobs where " + ready],
    ["deadlines", "targets where met_at is null and due_at<now()"],
  ]) {
    await emit(service, {
      kind: "metric",
      value: (await pool.query("select count(*)::int n from " + sql)).rows[0].n,
    });
  }
  await pool.query(
    "delete from idempotency where created<now()-interval '24 hours';delete from telemetry_outbox where ack<now()-interval '24 hours';delete from sessions where expires<now()",
  );
}
let stopping = false;
const timers = new Set();
let active = 0;
function loop(fn, ms) {
  async function run() {
    if (stopping) return;
    active++;
    try {
      await fn();
    } catch (e) {
      console.error(fn.name, e.code || e.name);
    } finally {
      active--;
      if (!stopping) {
        const t = setTimeout(() => {
          timers.delete(t);
          run();
        }, ms);
        timers.add(t);
      }
    }
  }
  run();
}
function shutdown() {
  if (stopping) return;
  stopping = true;
  for (const t of timers) clearTimeout(t);
  timers.clear();
  const wait = setInterval(async () => {
    if (active === 0) {
      clearInterval(wait);
      await pool.end().catch(() => {});
      process.exit(0);
    }
  }, 100);
  setTimeout(() => process.exit(1), 10000).unref();
}
if (import.meta.main) {
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
  loop(scan, 15000);
  loop(sample, 60000);
  loop(deliver, 800);
}
