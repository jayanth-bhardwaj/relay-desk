import assert from "node:assert/strict";
import { env, pool } from "../db/core.js";

const base = (env.LOAD_BASE_URL || "http://api:3000") + "/api/";
const origin = env.ORIGIN || "https://localhost:8446";
const durationMs = Number(env.LOAD_PHASE_MS || 5000);
const readConcurrency = Number(env.LOAD_READ_CONCURRENCY || 20);
const writeConcurrency = Number(env.LOAD_WRITE_CONCURRENCY || 10);
const claimRounds = Number(env.LOAD_CLAIM_ROUNDS || 5);
const claimBurst = Number(env.LOAD_CLAIM_BURST || 10);

function pct(values, p) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(
    sorted.length - 1,
    Math.ceil((p / 100) * sorted.length) - 1,
  );
  return Number(sorted[idx].toFixed(1));
}

async function login(name) {
  const res = await fetch(base + "auth/login", {
    method: "POST",
    headers: { origin, "Content-Type": "application/json" },
    body: JSON.stringify({
      email: name + "@relay.test",
      password: env.DEMO_PASSWORD,
    }),
  });
  assert.equal(res.status, 200, `login failed for ${name}: ${res.status}`);
  const cookie = res.headers.get("set-cookie").split(";")[0];
  const { csrf } = await res.json();
  const me = await fetch(base + "me", { headers: { cookie } });
  const { memberships } = await me.json();
  const call = async (
    path,
    method = "GET",
    body,
    version,
    key = crypto.randomUUID(),
    wsIndex = 0,
  ) => {
    const start = performance.now();
    const r = await fetch(
      base + "workspaces/" + memberships[wsIndex].w + "/" + path,
      {
        method,
        headers: {
          cookie,
          origin,
          "X-CSRF-Token": csrf,
          ...(method === "GET"
            ? {}
            : {
                "Content-Type": "application/json",
                "Idempotency-Key": key,
              }),
          ...(version ? { "If-Match": '"' + version + '"' } : {}),
        },
        body: method === "GET" ? undefined : JSON.stringify(body),
      },
    );
    const ms = performance.now() - start;
    const text = await r.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {}
    return { status: r.status, body: json, ms, trace: r.headers.get("x-trace-id") };
  };
  return { name, call, memberships };
}

async function runPhase(label, concurrency, fn) {
  const end = Date.now() + durationMs;
  const latencies = [];
  const statuses = {};
  let errors = 0;
  const start = performance.now();
  await Promise.all(
    Array.from({ length: concurrency }, async (_, worker) => {
      let i = 0;
      while (Date.now() < end) {
        try {
          const r = await fn(worker, i++);
          latencies.push(r.ms);
          statuses[r.status] = (statuses[r.status] || 0) + 1;
          if (r.status >= 500) errors++;
        } catch {
          errors++;
          statuses.net_error = (statuses.net_error || 0) + 1;
        }
      }
    }),
  );
  const elapsedSec = (performance.now() - start) / 1000;
  const summary = {
    phase: label,
    concurrency,
    requests: latencies.length,
    rps: Number((latencies.length / elapsedSec).toFixed(1)),
    p50_ms: pct(latencies, 50),
    p95_ms: pct(latencies, 95),
    p99_ms: pct(latencies, 99),
    max_ms: Number(Math.max(0, ...latencies).toFixed(1)),
    statuses,
    errors,
  };
  console.log(JSON.stringify(summary));
  assert.equal(errors, 0, `${label} produced server/network errors`);
  return summary;
}

const dropsBefore = (await pool.query("select drops::int from counters")).rows[0]
  .drops;
const [lena, maya, theo, noah] = await Promise.all(
  ["lena", "maya", "theo", "noah"].map(login),
);
const harborTeam = (await lena.call("teams")).body[0].id;

// Verify ILIKE wildcard escaping (searching '100%' must not return unrelated tickets).
const wildcard = await lena.call("tickets?q=" + encodeURIComponent("100%"));
assert.equal(wildcard.status, 200);
assert.equal(wildcard.body.items.length, 0, "wildcard search leaked rows");

// Verify CSRF rejection on missing/wrong token.
const badCsrf = await fetch(
  base + "workspaces/" + lena.memberships[0].w + "/tickets",
  {
    method: "POST",
    headers: {
      origin,
      "Content-Type": "application/json",
      "Idempotency-Key": crypto.randomUUID(),
      "X-CSRF-Token": "0000",
    },
    body: JSON.stringify({
      title: "Bad CSRF",
      body: "Should fail",
      team_id: harborTeam,
      priority: "P3",
    }),
  },
);
assert.ok([401, 403].includes(badCsrf.status));

// Phase 1: Read-heavy (tickets list, cached summary, notices).
await runPhase("read_heavy", readConcurrency, async (_, i) => {
  const mod = i % 5;
  if (mod === 0) return noah.call("summary");
  if (mod === 1) return lena.call("notices");
  if (mod === 2) return maya.call("tickets?limit=25");
  return lena.call("tickets?limit=25");
});

// Phase 2: Mixed create + reply + read workload.
await runPhase("mixed_write", writeConcurrency, async (worker, i) => {
  if (i % 3 === 0) {
    return lena.call("tickets", "POST", {
      title: `[LOAD] w${worker}-${i}`,
      body: "Synthetic load test ticket.",
      team_id: harborTeam,
      priority: ["P2", "P3", "P4"][i % 3],
    });
  }
  if (i % 3 === 1) return maya.call("tickets?unassigned=true&limit=10");
  return noah.call("summary");
});

// Phase 3: Concurrent claim contention burst (must yield exactly one 200 per ticket).
const claimLatencies = [];
const claimStatuses = {};
for (let round = 0; round < claimRounds; round++) {
  const created = await lena.call("tickets", "POST", {
    title: `[LOAD] Claim race ${round}`,
    body: "Contention verification.",
    team_id: harborTeam,
    priority: "P2",
  });
  assert.equal(created.status, 201);
  const path = "tickets/" + created.body.id + "/claim";
  const racers = Array.from({ length: claimBurst }, (_, idx) =>
    idx % 2 === 0 ? maya : theo,
  );
  // Each competing request gets a distinct Idempotency-Key to test real write contention.
  const results = await Promise.all(
    racers.map((agent) => agent.call(path, "POST", {}, 1, crypto.randomUUID())),
  );
  let wins = 0,
    conflicts = 0;
  for (const r of results) {
    claimLatencies.push(r.ms);
    claimStatuses[r.status] = (claimStatuses[r.status] || 0) + 1;
    if (r.status === 200) wins++;
    else if (r.status === 409) conflicts++;
    else assert.fail(`Unexpected claim status ${r.status}`);
  }
  assert.equal(wins, 1, `round ${round} had ${wins} claim winners`);
  assert.equal(
    conflicts,
    claimBurst - 1,
    `round ${round} had ${conflicts} conflicts`,
  );
}
console.log(
  JSON.stringify({
    phase: "claim_contention",
    rounds: claimRounds,
    burst: claimBurst,
    p50_ms: pct(claimLatencies, 50),
    p95_ms: pct(claimLatencies, 95),
    p99_ms: pct(claimLatencies, 99),
    statuses: claimStatuses,
    errors: 0,
  }),
);

// Wait briefly for async telemetry writes to settle before reading outbox stats.
await new Promise((r) => setTimeout(r, 400));
const dropsAfter = (await pool.query("select drops::int from counters")).rows[0]
  .drops;
const outboxPending = (
  await pool.query(
    "select count(*)::int n from telemetry_outbox where ack is null",
  )
).rows[0].n;
const readyJobs = (
  await pool.query("select count(*)::int n from jobs where state='ready'")
).rows[0].n;
const pgConns = (
  await pool.query(
    "select count(*)::int n from pg_stat_activity where datname=current_database()",
  )
).rows[0].n;
console.log(
  JSON.stringify({
    phase: "db_stats",
    drops_delta: dropsAfter - dropsBefore,
    outbox_pending: outboxPending,
    ready_jobs: readyJobs,
    pg_connections: pgConns,
  }),
);
await pool.end();
