import express from "express";
import cookies from "cookie-parser";
import helmet from "helmet";
import { rateLimit } from "express-rate-limit";
import { createClient } from "redis";
import { randomBytes, createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { pool, env, emit, tx, hash, alias, password } from "../../db/core.js";
import {
  manager,
  member,
  durations,
  priority,
} from "../../packages/contracts/index.js";
import { tickets, check, page } from "./tickets.js";
const app = express(),
  redis = createClient({ url: env.REDIS_URL, disableOfflineQueue: true });
redis.on("error", () => {});
redis.connect().catch(() => {});
const cache = async (promise) =>
  Promise.race([promise, new Promise((r) => setTimeout(r, 80))]).catch(
    () => null,
  );
const csrf = (s) =>
  createHmac("sha256", env.SESSION_SECRET).update(s).digest("hex");
const safeEqual = (a, b) => {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const x = Buffer.from(a),
    y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};
const cookie = { secure: true, httpOnly: true, sameSite: "strict", path: "/" };
const dummy = await password(crypto.randomUUID());
app.set("trust proxy", 1);
app.use(
  helmet(),
  cookies(),
  (req, res, next) => {
    const trace = (req.trace = crypto.randomUUID()),
      start = performance.now();
    res.set({ "X-Trace-Id": trace, "Cache-Control": "no-store" });
    res.on("finish", () => {
      if (!req.originalUrl.startsWith("/api/")) return;
      const route = (req.route?.path || "/api/unknown").replace(
        /:(\w+)/g,
        "{$1}",
      );
      emit("api", {
        kind: "request",
        method: req.method,
        route,
        status: res.statusCode,
        latency_ms: performance.now() - start,
        trace_id: trace,
      }).catch(() => console.error("Request export dropped"));
      if ([403, 404].includes(res.statusCode)) security(req, "access_denied");
    });
    next();
  },
  express.json({ limit: "48kb" }),
);
function security(req, event) {
  const w = req.w || "login";
  emit("security", {
    kind: "security",
    event,
    trace_id: req.trace,
    actor: "a_" + alias(w + (req.uid || req.ip)),
    zone: "w_" + alias(w),
  }).catch(() => console.error("Security export dropped"));
}
app.get("/health", (req, res) => res.json({ ok: true }));
app.get("/ready", async (req, res) => {
  try {
    const { rows } = await pool.query(
      "select version,has_table_privilege('tickets','INSERT') and not pg_is_in_recovery() as writable from schema_version",
    );
    check(rows[0]?.version === 1 && rows[0].writable, 503);
    res.json({
      ok: true,
      cache:
        redis.isReady && (await cache(redis.ping())) ? "ready" : "degraded",
    });
  } catch {
    res.sendStatus(503);
  }
});
app.use("/api", (req, res, next) => {
  if (req.method !== "GET") check(req.get("origin") === env.ORIGIN, 403);
  next();
});
app.post(
  "/api/auth/login",
  rateLimit({
    windowMs: 60000,
    limit: 30,
    handler: (req, res, next) => next({ codeNum: 429 }),
  }),
  async (req, res) => {
    const { email, password: pass } = z
      .object({ email: z.string().max(254), password: z.string().max(256) })
      .parse(req.body);
    const u = (
      await pool.query("select * from users where email=$1", [
        email.trim().toLowerCase(),
      ])
    ).rows[0];
    if (!(await password(pass, u?.password || dummy)) || !u) {
      security(req, "auth_failure");
      check(false, 401);
    }
    const s = randomBytes(32).toString("hex");
    await tx(async (q) => {
      await q(
        "update sessions set revoked=now() where token=$1",
        hash(req.cookies.sid || ""),
      );
      await q("insert into sessions(token,uid) values($1,$2)", hash(s), u.id);
    });
    req.uid = u.id;
    security(req, "auth_success");
    res.cookie("sid", s, cookie).json({ name: u.name, csrf: csrf(s) });
  },
);
app.use("/api", async (req, res, next) => {
  const s = req.cookies.sid || "";
  const user = (
    await pool.query(
      "select uid,name from sessions join users on uid=users.id where token=$1 and revoked is null and expires>now()",
      [hash(s)],
    )
  ).rows[0];
  check(user, 401);
  Object.assign(req, user);
  if (req.method !== "GET")
    check(safeEqual(req.get("x-csrf-token"), csrf(s)), 403);
  next();
});
app.post("/api/auth/logout", async (req, res) => {
  await pool.query("update sessions set revoked=now() where token=$1", [
    hash(req.cookies.sid),
  ]);
  res.clearCookie("sid", cookie).status(204).end();
});
app.get("/api/me", async (req, res) =>
  res.json({
    name: req.name,
    csrf: csrf(req.cookies.sid),
    memberships: (
      await pool.query(
        "select m.*,name from memberships m join workspaces on w=workspaces.id where uid=$1 and active order by name",
        [req.uid],
      )
    ).rows,
  }),
);
const W = "/api/workspaces/:wid";
function route(method, path, handler) {
  app[method](W + path, async (req, res) => {
    const w = (req.w = z.uuid().parse(req.params.wid)),
      write = method !== "get";
    const result = await tx(async (q, one) => {
      const ws = await one(
        "select revision from workspaces where id=$1" +
          (write ? " for update" : " for share"),
        w,
      );
      const m = await one(
        "select * from memberships where w=$1 and uid=$2 and active" +
          (write ? " for update" : ""),
        w,
        req.uid,
      );
      check(m, 404);
      const audit = async (action, entity) => {
        await q(
          "insert into audit_events(w,actor,action,entity,trace) values($1,$2,$3,$4,$5)",
          w,
          alias(w + m.id),
          action,
          entity,
          req.trace,
        );
        await q("update workspaces set revision=revision+1 where id=$1", w);
      };
      return handler({
        q,
        one,
        w,
        m,
        req,
        audit,
        rev: ws.revision,
        b: req.body,
        admin: manager(m.role),
        params: req.params,
        filters: req.query,
      });
    });
    if (write && path.startsWith("/members")) security(req, "privilege_change");
    if (result.summary) {
      const { key, compute } = result;
      const hit = redis.isReady && (await cache(redis.get(key)));
      if (hit) {
        try {
          return res.json(JSON.parse(hit));
        } catch {}
      }
      const data = await compute();
      if (redis.isReady)
        await cache(redis.setEx(key, 30, JSON.stringify(data)));
      return res.json(data);
    }
    res
      .status(
        method === "post" &&
          ["/tickets", "/members", "/tickets/:tid/messages"].includes(path)
          ? 201
          : 200,
      )
      .json(result);
  });
}
tickets(route);
route("get", "/teams", ({ q, w }) =>
  q("select * from teams where w=$1 order by name desc", w),
);
route("get", "/notices", ({ q, w, m }) =>
  q(
    "select n.created,j.kind,t.number,t.id from notices n join jobs j on j.w=n.w and j.id=n.job join tickets t on t.w=j.w and t.id=j.ticket where n.w=$1 and j.recipient=$2 and ($3 or t.requester=$4 or t.team_id=$5) order by n.created desc limit 50",
    w,
    m.id,
    manager(m.role),
    m.role === "customer" ? m.id : null,
    m.role === "agent" ? m.team_id : null,
  ),
);
route("get", "/members", ({ q, w, admin }) => {
  check(admin, 403);
  return q(
    "select m.*,name from memberships m join users u on m.uid=u.id where w=$1 order by name",
    w,
  );
});
route("get", "/available", ({ q, w, m }) => {
  check(m.role === "owner", 403);
  return q(
    "select id,name from users where not exists(select from memberships where w=$1 and uid=users.id)",
    w,
  );
});
route("post", "/members", async ({ one, w, m, b, audit }) => {
  check(m.role === "owner", 403);
  const d = member.extend({ user_id: z.uuid() }).parse(b);
  const r = await one(
    "insert into memberships(w,uid,role,team_id) values($1,$2,$3,$4) returning *",
    w,
    d.user_id,
    d.role,
    d.team_id,
  );
  await audit("member_added", r.id);
  return r;
});
route("patch", "/members/:mid", async ({ one, q, w, m, b, params, audit }) => {
  check(m.role === "owner", 403);
  const id = z.uuid().parse(params.mid),
    old = await one(
      "select * from memberships where w=$1 and id=$2 for update",
      w,
      id,
    );
  check(old, 404);
  const d = {
    ...old,
    ...member.partial().extend({ active: z.boolean().optional() }).parse(b),
  };
  if (d.role !== "agent") d.team_id = null;
  const r = await one(
    "update memberships set role=$3,team_id=$4,active=$5 where w=$1 and id=$2 returning *",
    w,
    id,
    d.role,
    d.team_id,
    d.active,
  );
  check(
    await one(
      "select from memberships where w=$1 and role='owner' and active",
      w,
    ),
    409,
  );
  if (!d.active || d.role !== old.role || d.team_id !== old.team_id) {
    for (const t of await q(
      "update tickets set assignee_id=null,state='Open',updated=now(),version=version+1 where w=$1 and assignee_id=$2 and state in ('Active','Waiting') returning id",
      w,
      id,
    ))
      await audit("requeued", t.id);
  }
  await audit("member_changed", id);
  return r;
});
route("get", "/policies", ({ q, w, m }) => {
  check(m.role === "owner", 403);
  return q("select * from sla_policies where w=$1 order by priority", w);
});
route("put", "/policies/:priority", async ({ one, w, m, b, params, audit }) => {
  check(m.role === "owner", 403);
  const d = durations.parse(b),
    p = priority.parse(params.priority);
  const r = await one(
    "update sla_policies set reply=$3,resolution=$4,version=version+1 where w=$1 and priority=$2 returning *",
    w,
    p,
    d.reply,
    d.resolution,
  );
  await audit("policy_" + p, w);
  return r;
});
const range = (f) => [
  f.from ? z.iso.datetime().parse(f.from) : "1970-01-01",
  f.to ? z.iso.datetime().parse(f.to) : "infinity",
];
route("get", "/audit", ({ admin, q, w, filters: f }) => {
  check(admin, 403);
  const [at, id, limit] = page(f);
  return q(
    "select *,created::text as stamp from audit_events where w=$1 and created between $2 and $3 and (created,id)<($4,$5) and ($6::text is null or action=$6) order by created desc,id desc limit $7",
    w,
    ...range(f),
    at,
    id,
    f.action || null,
    limit,
  );
});
route("get", "/summary", ({ admin, w, m, filters, rev }) => {
  check(admin, 403);
  const dates = range(filters);
  return {
    summary: true,
    key: ["summary", w, m.role, rev, ...dates].join(":"),
    compute: async () =>
      (
        await pool.query(
          `
 with cases as (select * from tickets where w=$1 and created between $2 and $3)
 select (select count(*) from cases) as total,
 (select count(*) from cases where state not in ('Resolved','Closed')) as pending,
 count(*) filter(where met_at is null and due_at<now()) as overdue,
 count(*) filter(where met_at<=due_at) as met,
 round(avg(extract(epoch from met_at-started)/60) filter(where kind='reply'),1) as response_minutes,
 round(avg(extract(epoch from met_at-started)/60) filter(where kind='resolution'),1) as resolution_minutes,
 (select count(*) from breaches join targets on target=targets.id and breaches.w=targets.w where targets.w=$1 and ticket in(select id from cases)) as breaches,
 (select json_agg(json_build_object('id',id,'attempts',attempts,'kind',kind,'state',state)) from jobs where w=$1 and ticket in(select id from cases) and (state='failed' or (state='ready' and attempts>0))) as failures
 from targets where w=$1 and ticket in(select id from cases)`,
          [w, ...dates],
        )
      ).rows[0],
  };
});
app.use((req, res, next) => next({ codeNum: 404 }));
app.use((e, req, res, next) => {
  const status =
    e.codeNum ||
    (e.code === "23505"
      ? 409
      : e instanceof z.ZodError ||
          ["23503", "23514", "22P02", "22007"].includes(e.code) ||
          e.status < 500
        ? 422
        : 500);
  if (status === 500) console.error(req.trace, e.code, e.stack?.split("\n")[1]);
  const message =
    {
      401: "Sign in again or check your credentials.",
      403: "Access denied.",
      404: "Record unavailable.",
      409: "Conflict. Refresh and check the latest version.",
      422: "Check your fields and try again.",
      429: "Too many attempts. Please wait.",
    }[status] || "Service unavailable.";
  res
    .status(status)
    .json({
      message,
      code: "HTTP_" + status,
      current_version: e.version,
      trace_id: req.trace,
    });
});
const server = app.listen(3000);
let closing = false;
async function shutdown() {
  if (closing) return;
  closing = true;
  const timer = setTimeout(() => process.exit(1), 10000);
  timer.unref();
  server.close(async () => {
    try {
      if (redis.isOpen) await redis.quit();
    } catch {
      redis.disconnect();
    }
    await pool.end().catch(() => {});
    process.exit(0);
  });
}
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
