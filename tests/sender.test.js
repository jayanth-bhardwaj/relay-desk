import test from "node:test";
import assert from "node:assert/strict";
import { postEvent } from "../apps/sender/post.js";
test("outage and duplicate acknowledgement preserve event identity", async () => {
  const event = {
    kind: "metric",
    event_id: crypto.randomUUID(),
    timestamp: Math.floor(Date.now() / 1000),
    value: 3,
  };
  const packets = [];
  const run = (response) =>
    postEvent(
      "https://receiver.invalid/api/ingest",
      "fixture",
      event,
      async (_, options) => {
        packets.push(options.body);
        return response;
      },
    );
  assert.deepEqual(await run(new Response(null, { status: 503 })), {
    ok: false,
    held: false,
  });
  assert.ok((await run(Response.json({ accepted: 1, duplicates: 0 }))).ok);
  assert.ok((await run(Response.json({ accepted: 0, duplicates: 1 }))).ok);
  assert.equal(new Set(packets).size, 1);
  assert.ok((await run(Response.json({ accepted: 0, duplicates: 0 }))).held);
  assert.ok(
    (await postEvent("", "fixture", { ...event, email: "private" })).held,
  );
  assert.ok(
    (await postEvent("https://receiver.invalid/api/ingest", "fixture", {
      ...event,
      kind: "constructor",
    })).held,
  );
  assert.ok(
    (await postEvent("https://receiver.invalid/api/ingest", "fixture", null))
      .held,
  );
});

test("legacy warn log level normalizes to warning without mutating input", async () => {
  const legacyEvent = {
    kind: "log",
    event_id: crypto.randomUUID(),
    timestamp: Math.floor(Date.now() / 1000),
    level: "warn",
    category: "availability",
    code: "delivery_retry",
    trace_id: crypto.randomUUID(),
  };
  const snapshot = structuredClone(legacyEvent);
  const packets = [];
  const send = async (_, options) => {
    packets.push(JSON.parse(options.body));
    return Response.json({ accepted: 1, duplicates: 0 });
  };

  const first = await postEvent(
    "https://receiver.invalid/api/ingest",
    "fixture",
    legacyEvent,
    send,
  );
  assert.deepEqual(first, { ok: true, held: false });
  assert.deepEqual(legacyEvent, snapshot);
  assert.equal(packets[0].events[0].level, "warning");
  assert.equal(packets[0].events[0].event_id, legacyEvent.event_id);

  // Duplicate acknowledgement still succeeds with identical normalized payload.
  const dup = await postEvent(
    "https://receiver.invalid/api/ingest",
    "fixture",
    legacyEvent,
    async (_, options) => {
      packets.push(JSON.parse(options.body));
      return Response.json({ accepted: 0, duplicates: 1 });
    },
  );
  assert.deepEqual(dup, { ok: true, held: false });
  assert.deepEqual(packets[1], packets[0]);

  // Existing warning level remains unchanged.
  const currentEvent = { ...legacyEvent, level: "warning" };
  const currentResult = await postEvent(
    "https://receiver.invalid/api/ingest",
    "fixture",
    currentEvent,
    send,
  );
  assert.deepEqual(currentResult, { ok: true, held: false });
  assert.equal(packets[2].events[0].level, "warning");
  assert.equal(packets[2].events[0].event_id, currentEvent.event_id);

  // Unauthorized extra fields remain rejected even when level is warn.
  const rejected = await postEvent(
    "https://receiver.invalid/api/ingest",
    "fixture",
    { ...legacyEvent, email: "private" },
    send,
  );
  assert.deepEqual(rejected, { ok: false, held: true });
  assert.equal(packets.length, 3);
});
