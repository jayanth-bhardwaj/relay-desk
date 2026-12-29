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
