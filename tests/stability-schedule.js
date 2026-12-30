function parsePositiveNumber(raw, fallback, name) {
  if (raw === undefined) return fallback;
  if (typeof raw === "string" && raw.trim() === "")
    throw new RangeError(`${name} must be a positive finite number`);
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0)
    throw new RangeError(`${name} must be a positive finite number`);
  return n;
}

function parsePositiveInt(raw, name) {
  if (typeof raw === "string" && raw.trim() === "")
    throw new RangeError(`${name} must be a positive integer`);
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1)
    throw new RangeError(`${name} must be a positive integer`);
  return n;
}

export function buildSchedule({
  durationHours,
  intervalSeconds,
  windows,
} = {}) {
  const intervalSec = parsePositiveNumber(
    intervalSeconds,
    900,
    "STABILITY_INTERVAL_SECONDS",
  );
  const intervalMs = intervalSec * 1000;
  const hasExplicitWindows = windows !== undefined;

  if (hasExplicitWindows) {
    const totalWindows = parsePositiveInt(windows, "STABILITY_WINDOWS");
    const durationMs = (totalWindows - 1) * intervalMs;
    return {
      intervalSec,
      intervalMs,
      totalWindows,
      durationHours: durationMs / 3600000,
      durationMs,
      waitFinalInterval: false,
    };
  }

  const hours = parsePositiveNumber(
    durationHours,
    24,
    "STABILITY_DURATION_HOURS",
  );
  const durationMs = hours * 3600000;
  const totalWindows = Math.max(1, Math.ceil(durationMs / intervalMs));
  return {
    intervalSec,
    intervalMs,
    totalWindows,
    durationHours: hours,
    durationMs,
    waitFinalInterval: true,
  };
}

export function nextDelayMs(schedule, startMs, completedWindow, nowMs) {
  if (completedWindow < schedule.totalWindows) {
    const targetMs = startMs + completedWindow * schedule.intervalMs;
    return Math.max(0, targetMs - nowMs);
  }
  if (completedWindow === schedule.totalWindows && schedule.waitFinalInterval) {
    const targetMs = startMs + schedule.durationMs;
    return Math.max(0, targetMs - nowMs);
  }
  return 0;
}
