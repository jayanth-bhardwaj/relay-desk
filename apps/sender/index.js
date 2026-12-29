import { postEvent } from "./post.js";
import { readFileSync } from "node:fs";
import { pool, env } from "../../db/core.js";
import { setTimeout as sleep } from "node:timers/promises";
const url = new URL(env.SENTINEL_INGEST);
if (url.protocol !== "https:" || url.pathname !== "/api/ingest")
  throw Error("Expected HTTPS ingest URL");
const keys = Object.fromEntries(
  ["api", "worker", "security", "queue", "deadlines"].map((k) => [
    k,
    readFileSync("/keys/" + k, "utf8").trim(),
  ]),
);
if (new Set(Object.values(keys)).size !== 5 || Object.values(keys).includes(""))
  throw Error("Provide distinct keys");
async function send() {
  const row = (
    await pool.query(
      "update telemetry_outbox set attempts=attempts+1,lease=gen_random_uuid(),expiry=now()+interval '60 seconds' where id=(select id from telemetry_outbox where ack is null and not held and due<=now() and (expiry is null or expiry<now()) order by due limit 1 for update skip locked) returning *",
    )
  ).rows[0];
  if (!row) return sleep(1000);
  const { ok, held } = await postEvent(url, keys[row.service], row.event);
  await pool.query(
    "update telemetry_outbox set lease=null,expiry=null,ack=case when $3 then now() end,held=$4,due=now()+$5*interval '1 second' where id=$1 and lease=$2",
    [
      row.id,
      row.lease,
      ok,
      held,
      Math.min(600, 2 ** Math.min(10, row.attempts)),
    ],
  );
  if (held) console.error("Review export", row.id);
}
let stopping = false;
const stop = () => {
  stopping = true;
};
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
while (!stopping) {
  try {
    await send();
  } catch {
    console.error("Sender unavailable");
    if (!stopping) await sleep(5000);
  }
}
await pool.end().catch(() => {});
