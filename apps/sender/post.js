const common = ["kind", "event_id", "timestamp"];
const allowed = {
  log: ["level", "category", "code", "trace_id"],
  security: ["event", "actor", "zone", "trace_id"],
  metric: ["value"],
  request: ["method", "route", "status", "latency_ms", "trace_id"],
};
export async function postEvent(url, key, event, send = fetch) {
  if (!event || typeof event !== "object" || !Object.hasOwn(allowed, event.kind))
    return { ok: false, held: true };
  const normalized =
    event.kind === "log" && event.level === "warn"
      ? { ...event, level: "warning" }
      : event;
  const body = JSON.stringify({ events: [normalized] });
  const fields = allowed[event.kind];
  if (
    Object.keys(normalized).some((k) => ![...common, ...fields].includes(k)) ||
    Buffer.byteLength(body) > 16384 ||
    !key
  )
    return { ok: false, held: true };
  try {
    const r = await send(url, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(8000),
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer " + key,
      },
      body,
    });
    if (r.ok) {
      const data = await r.json();
      const ok =
        (data.accepted === 1 && data.duplicates === 0) ||
        (data.accepted === 0 && data.duplicates === 1);
      return { ok, held: !ok };
    }
    return {
      ok: false,
      held: r.status < 500 && ![408, 429].includes(r.status),
    };
  } catch {
    return { ok: false, held: false };
  }
}
