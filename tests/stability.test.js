import test from "node:test";
import assert from "node:assert/strict";
import { buildSchedule, nextDelayMs } from "./stability-schedule.js";

test("default schedule covers full 24 hours across 96 windows including final interval", () => {
  const s = buildSchedule();
  assert.equal(s.durationHours, 24);
  assert.equal(s.intervalSec, 900);
  assert.equal(s.intervalMs, 900000);
  assert.equal(s.totalWindows, 96);
  assert.equal(s.durationMs, 86400000);
  assert.equal(s.waitFinalInterval, true);

  const start = 1000;
  // Window 1 ran for 250 ms; window 2 compensates so no drift accumulates.
  assert.equal(nextDelayMs(s, start, 1, start + 250), 900000 - 250);
  // Window 95 ran for 400 ms; window 96 still aligns at start + 95 * 900s.
  assert.equal(
    nextDelayMs(s, start, 95, start + 94 * 900000 + 400),
    900000 - 400,
  );
  // After window 96 finishes, wait through the final 900s interval to reach exactly 24h.
  assert.equal(
    nextDelayMs(s, start, 96, start + 95 * 900000 + 500),
    900000 - 500,
  );
  // Overrunning a slot clamps to 0 instead of going negative.
  assert.equal(nextDelayMs(s, start, 1, start + 901000), 0);
});

test("explicit STABILITY_WINDOWS override terminates without final wait", () => {
  const s = buildSchedule({ intervalSeconds: "3", windows: "2" });
  assert.equal(s.totalWindows, 2);
  assert.equal(s.intervalMs, 3000);
  assert.equal(s.waitFinalInterval, false);
  assert.equal(s.durationMs, 3000);

  const start = 5000;
  assert.equal(nextDelayMs(s, start, 1, start + 120), 2880);
  assert.equal(nextDelayMs(s, start, 2, start + 3120), 0);
});

test("invalid schedule parameters are rejected safely", () => {
  for (const bad of [
    { durationHours: "0" },
    { durationHours: "-1" },
    { durationHours: "" },
    { durationHours: "abc" },
    { durationHours: "Infinity" },
    { intervalSeconds: "0" },
    { intervalSeconds: "-10" },
    { intervalSeconds: "" },
    { intervalSeconds: "NaN" },
    { windows: "0" },
    { windows: "-2" },
    { windows: "1.5" },
    { windows: "" },
    { windows: "two" },
  ]) {
    assert.throws(() => buildSchedule(bad), RangeError);
  }
});
