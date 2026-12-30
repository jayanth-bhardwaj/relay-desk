import assert from "node:assert/strict";
import { appendFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { env, pool } from "../db/core.js";
import { buildSchedule, nextDelayMs } from "./stability-schedule.js";

const apiRoot = env.STABILITY_BASE_URL || "http://api:3000";
const base = apiRoot + "/api/";
const origin = env.ORIGIN || "https://localhost:8446";
const schedule = buildSchedule({
  durationHours: env.STABILITY_DURATION_HOURS,
  intervalSeconds: env.STABILITY_INTERVAL_SECONDS,
  windows: env.STABILITY_WINDOWS,
});
const logFile = env.STABILITY_LOG || "";

function record(entry) {
  const line = JSON.stringify({ ts: new Date().toISOString(), ...entry });
  console.log(line);
  if (logFile) appendFileSync(logFile, line + "\n");
}

async function snapshot() {
  const [jobs, notices, breaches, outbox, counters] = await Promise.all([
    pool.query(
      "select state,attempts,count(*)::int n from jobs group by state,attempts order by state,attempts",
    ),
    pool.query("select count(*)::int n from notices"),
    pool.query("select count(*)::int n from breaches"),
    pool.query(
      "select service,held,ack is not null as acknowledged,count(*)::int n from telemetry_outbox group by 1,2,3 order by 1,2,3",
    ),
    pool.query("select drops::int from counters"),
  ]);
  return {
    jobs: jobs.rows,
    notices: notices.rows[0].n,
    breaches: breaches.rows[0].n,
    outbox: outbox.rows,
    drops: counters.rows[0].drops,
  };
}

function parseSidCookie(header) {
  assert.ok(header, "missing set-cookie header");
  const pair = header.split(";")[0].trim();
  assert.ok(pair.startsWith("sid=") && pair.length > 4, "invalid sid cookie");
  return pair;
}

const sessionCookies = new Map();

async function login(name) {
  const prevCookie = sessionCookies.get(name);
  const r = await fetch(base + "auth/login", {
    method: "POST",
    headers: {
      origin,
      "Content-Type": "application/json",
      ...(prevCookie ? { cookie: prevCookie } : {}),
    },
    body: JSON.stringify({
      email: name + "@relay.test",
      password: env.DEMO_PASSWORD,
    }),
  });
  assert.equal(r.status, 200, `login failed for ${name}: ${r.status}`);
  const cookie = parseSidCookie(r.headers.get("set-cookie"));
  // Store immediately in memory so a subsequent failure cannot leave a revoked cookie cached.
  sessionCookies.set(name, cookie);
  const authBody = await r.json();
  assert.ok(
    typeof authBody?.csrf === "string" && authBody.csrf.length > 0,
    `missing csrf token for ${name}`,
  );

  const meRes = await fetch(base + "me", { headers: { cookie } });
  assert.equal(meRes.status, 200, `profile fetch failed for ${name}: ${meRes.status}`);
  const me = await meRes.json();
  assert.ok(
    typeof me?.csrf === "string" && me.csrf === authBody.csrf,
    `csrf mismatch for ${name}`,
  );
  assert.ok(
    Array.isArray(me.memberships) && me.memberships.length > 0,
    `missing memberships for ${name}`,
  );

  return async (
    path,
    method = "GET",
    data,
    version,
    key = crypto.randomUUID(),
    wsIndex = 0,
  ) => {
    const wid = me.memberships[wsIndex]?.w;
    assert.ok(wid, `missing workspace membership[${wsIndex}] for ${name}`);
    const res = await fetch(base + "workspaces/" + wid + "/" + path, {
      method,
      headers: {
        cookie,
        origin,
        "X-CSRF-Token": me.csrf,
        ...(method === "GET"
          ? {}
          : {
              "Content-Type": "application/json",
              "Idempotency-Key": key,
            }),
        ...(version ? { "If-Match": '"' + version + '"' } : {}),
      },
      body: method === "GET" ? undefined : JSON.stringify(data),
    });
    return {
      status: res.status,
      body: await res.json(),
      trace: res.headers.get("x-trace-id"),
    };
  };
}

const startedAt = new Date().toISOString();
const startMono = performance.now();
const before = await snapshot();
record({
  event: "trial_start",
  startedAt,
  maxWindows: schedule.totalWindows,
  intervalSec: schedule.intervalSec,
  durationHours: schedule.durationHours,
  waitFinalInterval: schedule.waitFinalInterval,
  before,
});

let passed = 0,
  failed = 0;

for (let w = 1; w <= schedule.totalWindows; w++) {
  try {
    const [health, ready] = await Promise.all([
      fetch(apiRoot + "/health"),
      fetch(apiRoot + "/ready"),
    ]);
    assert.equal(health.status, 200, "/health not 200");
    assert.equal(ready.status, 200, "/ready not 200");
    const readyBody = await ready.json();

    const [lena, maya, theo, noah] = await Promise.all(
      ["lena", "maya", "theo", "noah"].map(login),
    );
    const teamsRes = await lena("teams");
    assert.equal(teamsRes.status, 200, `teams fetch failed: ${teamsRes.status}`);
    assert.ok(
      Array.isArray(teamsRes.body) && teamsRes.body[0]?.id,
      "missing team id",
    );
    const teamId = teamsRes.body[0].id;

    const created = await lena("tickets", "POST", {
      title: `[TRIAL] window ${w}`,
      body: "Automated stability probe.",
      team_id: teamId,
      priority: "P2",
    });
    assert.equal(created.status, 201);
    const path = "tickets/" + created.body.id;
    const key = crypto.randomUUID();
    const racers = [maya, theo];
    const claims = await Promise.all(
      racers.map((a) => a(path + "/claim", "POST", {}, 1, key)),
    );
    assert.deepEqual(
      claims.map((c) => c.status).sort(),
      [200, 409],
    );
    const winner = racers[claims.findIndex((c) => c.status === 200)];
    const replay = await winner(path + "/claim", "POST", {}, 1, key);
    assert.equal(replay.body.version, 2);

    const note = await winner(
      path + "/messages",
      "POST",
      { visibility: "internal", body: "internal-probe" },
      2,
    );
    assert.equal(note.status, 201);

    const reply = await winner(
      path + "/messages",
      "POST",
      { visibility: "public", body: "Public probe reply." },
      3,
    );
    assert.equal(reply.status, 201);

    const resolved = await winner(path + "/resolve", "POST", {}, 4);
    assert.equal(resolved.body.version, 5);

    const customerView = await lena(path);
    assert.equal(customerView.body.messages.length, 2);
    assert.ok(!JSON.stringify(customerView.body).includes("internal-probe"));

    const crossTenant = await maya(path, "GET", undefined, undefined, undefined, 1);
    assert.equal(crossTenant.status, 404);

    const summary = await noah("summary");
    assert.equal(summary.status, 200);

    passed++;
    record({
      event: "window_ok",
      window: w,
      cache: readyBody.cache,
      traces: [
        created.trace,
        ...claims.map((c) => c.trace),
        note.trace,
        reply.trace,
        resolved.trace,
      ],
    });
  } catch (err) {
    failed++;
    record({
      event: "window_failed",
      window: w,
      error: err instanceof Error ? err.message : String(err),
    });
  }

  const delayMs = nextDelayMs(schedule, startMono, w, performance.now());
  if (delayMs > 0) await sleep(delayMs);
}

const after = await snapshot();
record({
  event: "trial_end",
  startedAt,
  endedAt: new Date().toISOString(),
  elapsedSec: Number(((performance.now() - startMono) / 1000).toFixed(3)),
  passed,
  failed,
  drops_delta: after.drops - before.drops,
  after,
});
await pool.end();
if (failed > 0) process.exit(1);
