import assert from "node:assert/strict";
import { env, pool } from "../db/core.js";
import { scan, deliver } from "../apps/worker/index.js";
if (
  env.APP_ENV !== "staging" ||
  new URL(env.DATABASE_URL).pathname !== "/relay_staging"
)
  throw Error("Use staging");
const sql = async (query, ...args) => (await pool.query(query, args)).rows;
const one = async (...args) => (await sql(...args))[0];
const origin = env.ORIGIN;
async function client(name) {
  const response = await fetch("http://api:3000/api/auth/login", {
    method: "POST",
    headers: { origin, "Content-Type": "application/json" },
    body: JSON.stringify({
      email: name + "@relay.test",
      password: env.DEMO_PASSWORD,
    }),
  });
  assert.equal(response.status, 200);
  const cookie = response.headers.get("set-cookie").split(";")[0];
  const { csrf } = await response.json();
  const { memberships } = await (
    await fetch("http://api:3000/api/me", { headers: { cookie } })
  ).json();
  return async (
    path,
    method = "GET",
    body,
    version,
    status = 200,
    index = 0,
  ) => {
    const res = await fetch(
      "http://api:3000/api/workspaces/" + memberships[index].w + "/" + path,
      {
        method,
        headers: {
          cookie,
          origin,
          "X-CSRF-Token": csrf,
          "Content-Type": "application/json",
          "Idempotency-Key": crypto.randomUUID(),
          "If-Match": '"' + version + '"',
        },
        body: JSON.stringify(body),
      },
    );
    assert.equal(res.status, status, path);
    return res.json();
  };
}
const [customer, agent, owner, pine, manager] = await Promise.all(
  ["sam", "theo", "olive", "zoe", "noah"].map(client),
);
const team = (await customer("teams"))[0].id;
const t = await customer(
  "tickets",
  "POST",
  {
    priority: "P2",
    title: "Delivery recovery check",
    body: "Please confirm receipt.",
    team_id: team,
  },
  null,
  201,
);
const { w, id } = t,
  path = "tickets/" + id;
await agent(path + "/claim", "POST", {}, 1);
await sql(
  "update targets set started=now()-interval '63 minutes',due_at=now()-interval '3 minutes' where w=$1 and ticket=$2 and kind='reply'",
  w,
  id,
);
await agent(
  path + "/messages",
  "POST",
  { body: "Confirmed.", visibility: "public", request_input: true },
  2,
  201,
);
await scan();
await scan();
assert.equal(
  (
    await sql(
      "select from breaches b join targets t on b.w=t.w and b.target=t.id where t.w=$1 and t.ticket=$2",
      w,
      id,
    )
  ).length,
  1,
);
assert.equal(
  (
    await sql(
      "select from jobs where w=$1 and ticket=$2 and kind='escalation'",
      w,
      id,
    )
  ).length,
  1,
);
const job = await one(
  "update jobs set state='sending',lease=gen_random_uuid(),expiry=now()-interval '1 second',attempts=1 where w=$1 and ticket=$2 and kind='reply' returning id",
  w,
  id,
);
await sql(
  "insert into notices(w,job) values($1,$2) on conflict do nothing",
  w,
  job.id,
);
for (let i = 0; i < 20 && (await deliver()); i++) {}
assert.equal(
  (await one("select state from jobs where w=$1 and id=$2", w, job.id)).state,
  "sent",
);
assert.equal(
  (await sql("select from notices where w=$1 and job=$2", w, job.id)).length,
  1,
);
assert.equal(
  (
    await customer(
      path + "/messages",
      "POST",
      { body: "Thanks!", visibility: "public" },
      3,
      201,
    )
  ).state,
  "Active",
);
await agent(path + "/resolve", "POST", {}, 4);
await sql(
  "update tickets set resolved=now()-interval '49 hours' where w=$1 and id=$2",
  w,
  id,
);
await customer(path + "/reopen", "POST", {}, 5, 409);
await scan();
assert.equal((await customer(path)).state, "Closed");
const users = await owner("members");
await owner(
  "members/" + users.find((u) => u.role === "owner").id,
  "PATCH",
  { active: false },
  null,
  409,
);
const maya = await client("maya");
// Exercise access removal on a new fixture membership without changing existing assignments.
const available = await owner("available");
const person = available.find((u) => u.name === "Finn");
assert.ok(person);
const member = await owner(
  "members",
  "POST",
  { user_id: person.id, role: "customer" },
  null,
  201,
);
const shared = await client("finn");
await owner("members/" + member.id, "PATCH", { active: false });
await shared("tickets", "GET", undefined, null, 404);
await shared("tickets", "GET", undefined, null, 200, 1);
await sql("delete from memberships where w=$1 and id=$2", w, member.id);
await maya(path, "GET", undefined, null, 404, 1);
for (const [call, company] of [
  [manager, "Harbor"],
  [pine, "Pine"],
]) {
  const report = await call("summary");
  assert.equal(
    Number(report.total),
    Number(
      (
        await one(
          "select count(*) n from tickets join workspaces on w=workspaces.id where name=$1",
          company,
        )
      ).n,
    ),
  );
}
// Isolate the measured ticket in a unique historical reporting window.
const measured = await customer(
  "tickets",
  "POST",
  {
    priority: "P2",
    title: "Measured SLA example",
    body: "Please check.",
    team_id: team,
  },
  null,
  201,
);
const measuredPath = "tickets/" + measured.id;
await agent(measuredPath + "/claim", "POST", {}, 1);
await agent(
  measuredPath + "/messages",
  "POST",
  { visibility: "internal", body: "Staff only." },
  2,
  201,
);
await agent(
  measuredPath + "/messages",
  "POST",
  { visibility: "public", body: "Checked." },
  3,
  201,
);
await agent(measuredPath + "/resolve", "POST", {}, 4);
const start = new Date(Date.UTC(2000, 0, 1, 9) + measured.number * 86400000);
await sql(
  "update tickets set created=$3,resolved=$3::timestamptz+interval '40 minutes' where w=$1 and id=$2",
  w,
  measured.id,
  start,
);
await sql(
  `update targets set started=$3,due_at=$3::timestamptz+duration*interval '1 second',
 met_at=$3::timestamptz+case when kind='reply' then interval '25 minutes' else interval '40 minutes' end
 where w=$1 and ticket=$2`,
  w,
  measured.id,
  start,
);
await sql("update workspaces set revision=revision+1 where id=$1", w);
await scan();
const date = start.toISOString();
const example = await manager("summary?from=" + date + "&to=" + date);
assert.deepEqual(
  [
    example.total,
    example.response_minutes,
    example.resolution_minutes,
    example.met,
    example.breaches,
  ].map(Number),
  [1, 25, 40, 2, 0],
);
assert.equal((await customer(measuredPath)).messages.length, 2);
assert.equal((await agent(measuredPath)).messages.length, 3);
await sql(
  "update targets set met_at=due_at where w=$1 and ticket=$2",
  w,
  measured.id,
);
await scan();
assert.equal(
  (
    await sql(
      "select from breaches b join targets t on b.w=t.w and b.target=t.id where t.w=$1 and t.ticket=$2",
      w,
      measured.id,
    )
  ).length,
  0,
);
await sql(
  "update targets set met_at=started+case when kind='reply' then interval '25 minutes' else interval '40 minutes' end where w=$1 and ticket=$2",
  w,
  measured.id,
);
console.log("Recovery and SLA checks passed", new Date().toISOString(), id);
await pool.end();
