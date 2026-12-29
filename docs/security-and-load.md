# Security review and load test results

Date: 2026-12-29 (local hardened staging stack, Docker Compose on Windows host).

## Dependency audit

- `npm audit --omit=dev`: **0 vulnerabilities**.

## Security hardening applied

| Area | Finding | Fix |
|---|---|---|
| CSRF verification | Non-constant-time `===` comparison in [index.js](../apps/api/index.js) | Replaced with `crypto.timingSafeEqual` over equal-length UTF-8 buffers |
| Frontend security headers | Only `/api/*` received `helmet()` headers; static HTML/JS/CSS had none | Added strict `Content-Security-Policy`, `Strict-Transport-Security`, `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy`, `Permissions-Policy`, and removed `Server` header in [Caddyfile](../Caddyfile) |
| Container runtime privileges | App containers ran as `root` with writable filesystems and default Linux capabilities | Switched `app` stage to `USER node` in [Dockerfile](../Dockerfile) (build stage runs as `root` so runtime cannot edit source). Added `read_only: true`, `tmpfs: ["/tmp"]`, `cap_drop: ["ALL"]`, `security_opt: ["no-new-privileges:true"]`, and `stop_grace_period: 15s` in [compose.yaml](../compose.yaml) |
| Signal handling & PID 1 | `npm run` wrapped Node.js and no process handled `SIGTERM`, delaying stops and interrupting in-flight work | Changed container commands to direct `node` invocations and added graceful `SIGTERM`/`SIGINT` shutdown to API, worker, and sender |
| Search wildcard escaping | `title ilike '%'||$9||'%'` treated `%`, `_`, and `\` as SQL LIKE wildcards | Escaped LIKE metacharacters while keeping exact `number::text` matching in [tickets.js](../apps/api/tickets.js) |
| Telemetry allowlist lookup | `allowed[event.kind]` was vulnerable to prototype property names and null events | Guarded with `typeof event === "object"` and `Object.hasOwn(allowed, event.kind)` in [post.js](../apps/sender/post.js) |
| Corrupt cache resilience | `JSON.parse(hit)` on a malformed Redis entry could throw 500 | Wrapped cache parse in `try/catch` to fall back to PostgreSQL |
| Password hash format validation | Malformed stored hash strings could throw during `split` / `Buffer.from` | Validated strict `<32-hex>.<64-hex>` format before decoding in [core.js](../db/core.js) |
| Role change cleanup | Direct API `PATCH /members/:mid` changing role away from `agent` could leave stale `team_id` | Normalized `team_id` to `null` for non-agent roles server-side |
| Audit cursor encoding | Frontend used raw `btoa()` instead of `base64url` | Switched to URL-safe `base64url` encoding in [main.tsx](../apps/web/main.tsx) |
| Fetch headers | Frontend sent `Content-Type` and `Idempotency-Key` on `GET` requests | Attached mutation headers and request body only on non-`GET` requests |
| Pool sizing | Hard-coded implicit `pg` pool size | Made `PG_POOL_MAX` configurable (default `10`) in [core.js](../db/core.js) |

## Verified controls

- HTTPS-only browser origin, `HttpOnly` + `Secure` + `SameSite=Strict` session cookie, `Origin` exact-match enforcement, constant-time CSRF check.
- Argon2id password hashing (`memory: 19456`, `passes: 2`, `parallelism: 1`) with dummy hash verification on unknown emails.
- Parameterized SQL queries throughout; composite foreign keys enforce single-workspace children; runtime DB role `relay` cannot `UPDATE`/`DELETE` `audit_events` or modify `schema_version`.
- `.dockerignore` and `.gitignore` exclude `.env*` and `secrets/`.
- Separate `sender` container mounts service keys read-only, enforces HTTPS `/api/ingest`, rejects redirects, caps event payload at 16 KB, and drops unknown event fields.
- Live Caddy response header check confirmed CSP, HSTS, `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, and absence of `Server` header on `/`.
- Playwright confirmed zero CSP regressions across desktop (1280px) and mobile (390px) flows.

## Production gaps remaining (out of scope for local staging)

- External secret manager / TLS certificate automation (replace Caddy `tls internal` and local `.env`).
- Automated PostgreSQL backups, PITR, and failover testing.
- Shared Redis-backed login rate limiting plus per-account lockout if deploying multiple API replicas.
- Optional PostgreSQL Row-Level Security (RLS) as defense-in-depth alongside application predicates.
- Edge WAF / DDoS throttling and sustained multi-host load testing over TLS.
- Note: `telemetry_outbox` uses a `SELECT count(*) < 10000` check per emitted request; for very high RPS, consider replacing this with an approximate/cached counter or periodic pruning.

## Verification runs

| Check | Result |
|---|---|
| `npm test` | 3/3 passed (contracts, cursor validation, sender allowlist & prototype guard) |
| `npm run build` | `tsc --noEmit` + Vite production build passed (249 ms) |
| `npx playwright test` | 3/3 passed (5.4 s): API lifecycle/claims/isolation + 390px + 1280px UI |
| `tests/recovery.js` | Passed: SLA breach/escalation, expired lease recovery, 49h close, member disable, Redis-backed summary totals, exact deadline boundary |
| `tests/stability.js` (2-window dry run) | 2/2 windows passed, 0 errors |

## Load test results (`tests/load.js`)

Run inside Docker network (`http://api:3000`) against the hardened non-root, read-only stack. Also asserted wildcard search (`?q=100%` returned 0 rows) and invalid CSRF rejection.

| Phase | Concurrency | Requests | Throughput | p50 | p95 | p99 | Max | Statuses | Errors |
|---|---:|---:|---:|---:|---:|---:|---:|---|---:|
| Read-heavy (`GET /tickets`, `/summary`, `/notices`) | 20 | 3,153 | 627.4 RPS | 29.3 ms | 49.1 ms | 75.2 ms | 117.9 ms | `200`: 3,153 | 0 |
| Mixed write (`POST /tickets`, `GET /tickets`, `/summary`) | 10 | 1,766 | 348.3 RPS | 23.8 ms | 63.6 ms | 91.0 ms | 135.2 ms | `200`: 1,173, `201`: 593 | 0 |
| Claim contention (5 rounds × 10 competing racers) | 10 | 50 | — | 20.8 ms | 38.5 ms | 41.2 ms | — | `200`: 5, `409`: 45 | 0 |

### Operational observation: `telemetry_outbox` cap

With the SentinelAI `sender` disabled during the burst load test, `telemetry_outbox` filled to **10,003 pending rows** and `counters.drops` incremented by **579** (and by **35** during the 2-window stability dry run), while API error rate stayed at **0%** and `pg_connections` sat at **12**. Use a fresh isolated database volume before starting live SentinelAI verification or the 24-hour stability trial so synthetic load-test events are not exported.

## Commands

```sh
# Load test (creates [LOAD]-prefixed synthetic tickets)
docker compose run --rm fixtures node tests/load.js

# 24-hour stability trial (15-minute intervals = 96 windows)
docker compose run --rm -e STABILITY_DURATION_HOURS=24 -e STABILITY_INTERVAL_SECONDS=900 fixtures node tests/stability.js
```
