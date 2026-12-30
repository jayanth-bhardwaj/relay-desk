# Staging evidence and handoff

Local Docker checks on 2026-12-29 used fictional accounts. Screenshots in this folder come from Playwright. Times shown in the UI use the browser timezone. SLA comparisons use database instants.

| Case | Observed result |
|---|---|
| Startup | Two migrations and seed runs produced 11 users, 12 memberships and distinct tenant fixtures. API and worker recreated with retained data |
| Claim race | Two simultaneous agent requests returned 200 and 409. Winner replay kept version 2. Note, reply and resolution reached version 5 |
| Visibility | Raw customer response contained two public messages and excluded the note. Pine request for a Harbor ticket returned 404. Customer summary returned 403 |
| Desktop and mobile | Chromium created a ticket, claimed it, replied and opened manager reports at 390 and 1280 pixels |
| Mail and traces | First run produced 3 sent jobs, 3 notices and 3 Mailpit messages. Local API 201 and worker notice_sent shared trace 184c09b8-018c-4bd1-8ef4-c4cde83f4bf1 |
| Recovery | A reply three minutes late produced one breach and one escalation after two scans. Expired lease recovered with one notice. Waiting returned to Active after customer reply. Reopening advanced the cycle. A 49-hour-old resolution closed |
| Membership | Last-owner removal returned 409. Disabling a temporary Harbor member blocked the existing session there while Pine remained accessible |
| Cache | Two company totals matched SQL. With Redis stopped, readiness reported degraded and the API workflow passed. Readiness returned to ready after startup |
| Delivery interruption | A paused Mailpit left one ready job with one attempt. After recovery, sent jobs increased from seven to eight with one delivery_retry event |
| Monitoring | All five service types recorded locally. Mock receiver checks cover temporary failure, replay, duplicate acknowledgement and field rejection |
| Measured SLA | Controlled timestamps returned 25 minutes to reply, 40 to resolve, two met targets and zero breaches. Completion exactly at deadline also produced zero breaches |
| Pending | Live SentinelAI ingestion, collector readings, hosted CI, and a complete 24-hour run remain unverified. Security review, hardening, load testing, and the stability harness are documented in [security-and-load.md](security-and-load.md) |

## SentinelAI

Create a private staging parent Relay Desk API and related worker, security, queue and deadlines services. Configure separate keys in local files secrets/api, secrets/worker, secrets/security, secrets/queue and secrets/deadlines. Set SENTINEL_INGEST in .env to the authorized HTTPS endpoint ending /api/ingest. Review retained local events before enabling export. Start with `docker compose --profile monitoring up -d sender`. Stop with `docker compose stop sender`. Keys are mounted read-only in that container.

The sender transmits one approved event per packet and retains IDs across retries. Compare accepted plus duplicates against one. Query held, attempts, due and ack in telemetry_outbox for troubleshooting. Query counters.drops for capacity drops. Unacknowledged events accrue even with the sender disabled, up to approximately 10,000 pending events. Request events are recorded asynchronously after response completion and may be lost during a process or database outage.

The worker emits `info` for successful mail deliveries and `warning` for retries, failures, and cancellations (matching SentinelAI severity requirements). For backward compatibility, `postEvent` in [post.js](../apps/sender/post.js) normalizes legacy `log` events with `level: "warn"` to `"warning"` on a shallow copy right before transmission without mutating the original object, changing `event_id`, or altering allowlist/size/duplicate checks. Previously held rows in `telemetry_outbox` (`held = true`) are **not** automatically released; inspect and release them explicitly only after reviewing the reason they were held.

Configure read-only collectors separately for PostgreSQL connections and latency, and Redis connected_clients. Match Ready jobs and Open overdue targets against PostgreSQL at sample time. Link a private GitHub repository through the authorized build connector. Never send ticket text or credentials to monitoring.

## Extended trial

Use an isolated fresh stack and record UTC start and end times. Run the stability harness ([stability.js](../tests/stability.js)) with the default schedule (`STABILITY_DURATION_HOURS=24`, `STABILITY_INTERVAL_SECONDS=900`, `96` windows). Scheduling is anchored to `performance.now()` so request duration does not accumulate as drift, and the default run waits through the final 900-second interval before capturing the final database snapshot so the full 24 hours are covered. Explicit `STABILITY_WINDOWS` overrides support short dry runs without a trailing wait; invalid durations, intervals, or window counts are rejected with `RangeError`.

At the start of every window, [stability.js](../tests/stability.js) re-authenticates all four fictional users (`lena`, `maya`, `theo`, `noah`), passing each user's previous `sid` cookie so the backend rotates and revokes the old session in PostgreSQL. Fresh cookies and CSRF tokens are kept in memory only and validated against `/api/me`, and workspace memberships and team IDs are refreshed each window without extending the eight-hour session lifetime or replaying failed writes.

Alternatively, run the API scenario periodically with `npx playwright test -g claims`. Capture the six printed trace IDs per window. Compare five successful requests, one 409 and the worker trace with the receiver. Additional assertions and setup calls create other events. During one window pause Mailpit until a retry appears, then restore it. Record counts before and after using the following queries in the relay_staging database.

```sql
select now(),state,attempts,count(*) from jobs group by state,attempts;
select count(*) from notices;
select count(*) from breaches;
select service,held,ack is not null as acknowledged,count(*) from telemetry_outbox group by 1,2,3;
select drops from counters;
```

Compare Mailpit message IDs with job IDs. Pause the sender for one window and confirm normal ticket writes. After resuming, compare a retained event ID with the receiver's duplicate count. Keep monitoring for a full 24 hours before recording trial results. Store sanitized aggregate evidence only.
