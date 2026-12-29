# Architecture and API

Caddy serves the Vite build and forwards /api, /ready and /health. Express reads the database on every authenticated request. PostgreSQL owns durable state. Redis holds only short-lived manager aggregates. The worker scans targets and drains delivery jobs independently. The sender reads a separate telemetry outbox. No telemetry service keys enter the browser.

## HTTP

All application routes start with /api. Use JSON, send Origin matching the configured browser origin and keep the secure HttpOnly sid cookie. POST /auth/login accepts email and password. GET /me returns memberships, name and csrf. Send csrf as X-CSRF-Token on subsequent writes, including POST /auth/logout. Each response has X-Trace-Id. Errors include message, code and trace_id. Missing session, denied operation, hidden record, conflict, invalid request and throttling use 401, 403, 404, 409, 422 and 429 respectively.

Workspace paths below follow /api/workspaces/{wid}. All ticket writes need a unique Idempotency-Key. Retry with identical body, version and key within 24 hours. Existing tickets require If-Match containing a quoted decimal version. A replay returns the original ticket snapshot after scope checks. Message writes include message_id. A stale edit returns current_version.

| Endpoint | Contract |
|---|---|
| GET /teams, /notices | Routing choices or most recent personal notices |
| GET /tickets | q, priority, state, mine, unassigned, overdue, cursor and limit. Defaults to 25, maximum 100. Returns items and next_cursor |
| POST /tickets | title, body, team_id, priority P1 through P4 |
| GET /tickets/{id} | Visible messages, assignee, state and current targets |
| POST /tickets/{id}/claim, /resolve, /reopen | Empty JSON object |
| POST /tickets/{id}/messages | body, visibility public or internal, optional request_input |
| PATCH /tickets/{id} | priority or assignee_id, null to unassign |
| GET /summary, /audit | Manager or owner. Optional from and to UTC ISO instants. Summary groups by ticket creation, audit by event time. Audit also accepts action, limit and cursor derived from base64url of stamp, pipe and id |
| GET /members | Manager or owner roster |
| GET /available | Owner list of fictional users outside this workspace |
| POST /members, PATCH /members/{id} | Create with user_id, role and agent team_id. Patch role, team_id or active |
| GET /policies, PUT /policies/{priority} | Owner. Use positive integer reply and resolution seconds |

## Consistency

Writers serialize on the workspace row, then lock membership and ticket. This keeps numbering, assignments, counters, audit and job records consistent for a small staging workload. High-volume workspaces may need finer-grained locks. SQL predicates restrict reads by requester or team. Composite foreign keys keep ticket children in one workspace. Runtime grants prohibit changes to existing audit entries. This design relies on application authorization. It does not enable PostgreSQL row-level security.

Deadline scans run every 15 seconds. Strictly late targets produce a single breach, including late replies recorded before a scan. The first active manager ordered by ID receives escalations, with an owner fallback. A reopened ticket keeps its first response and copies the original resolution duration. Redis keys include revision, workspace, role and date range. Counts that change solely with time can lag by up to 30 seconds.

The worker reserves a 60-second lease using SKIP LOCKED and checks eligibility before creating a notice. The SMTP message has a stable Message-ID. A crash after SMTP acceptance may duplicate mail. Verify questionable deliveries against Mailpit. Failed jobs appear in Reports after five attempts. A notice records in-app availability independently of SMTP success.
