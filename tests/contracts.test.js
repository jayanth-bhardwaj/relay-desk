import test from "node:test";
import assert from "node:assert/strict";
import {
  canReopen,
  manager,
  message,
  durations,
} from "../packages/contracts/index.js";
import { page } from "../apps/api/tickets.js";
test("48 hour boundary", () => {
  assert.ok(canReopen(0, 172799999));
  assert.ok(!canReopen(0, 172800000));
});
test("role and input restrictions", () => {
  assert.equal(manager("agent"), false);
  assert.equal(manager("owner"), true);
  assert.throws(() => message.parse({ body: " ", visibility: "public" }));
  assert.throws(() => durations.parse({ reply: 0, resolution: 60 }));
  assert.throws(() => page({ limit: 101 }));
  assert.throws(() => page({ cursor: "not-a-cursor" }));
});
