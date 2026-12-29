# Relay Desk

Private multi-company support desk for staging. The React and TypeScript frontend, Express API, worker, PostgreSQL, Redis, Mailpit and Caddy gateway run locally. The optional SentinelAI sender stays off by default.

## First launch

Use Docker Compose v2, Node 24.14 or newer with npm, and free ports 8446 and 8026. Run from the project directory. Skip init if .env already exists. Keep the generated credentials with the local volume.

```sh
node init.js
docker compose up -d --wait db redis mailpit
docker compose build api web
docker compose run --rm setup
docker compose run --rm fixtures
docker compose up -d --wait api worker web
```

Open [Relay Desk](https://localhost:8446) and [Mailpit](http://127.0.0.1:8026). Use localhost for the application so the origin and certificate match. Both ports bind to IPv4 loopback only. To inspect the public development root certificate, run the following.

```sh
docker compose cp web:/data/caddy/pki/authorities/local/root.crt ./relay-local.crt
```

For a dedicated development browser, import that public root under Authorities for this local stack if you trust it. Remove it after testing. Leave the private key in Docker. No trust store changes are made by setup.

On subsequent launches run `docker compose up -d --wait`. Run `docker compose stop` to pause. Named volumes retain the database and CA. Rebuild with `docker compose build api web` after edits and run the launch commands again. Migration and fixtures use dedicated containers so the API has neither the migration password nor the demo password. Rerunning fixtures preserves existing passwords, policies and tickets.

## Sign in

Use the lowercase first name followed by @relay.test and the **DEMO_PASSWORD** value in the local .env file. Do not share that file. These accounts share a password for fictional staging data only.

| Company | Owner | Manager | Support agents | Customers |
|---|---|---|---|---|
| Harbor | Olive | Noah | Maya, Theo | Lena, Sam |
| Pine | Ari | Zoe | Ivy, Kai | Maya, Finn |

Try lena@relay.test in one browser profile and maya@relay.test in another. Choose Harbor, create a Support ticket as Lena, claim it as Maya and compare an internal note with a public reply. Use the header company button to switch Maya to Pine. Use noah@relay.test for reports and olive@relay.test for roles and future SLA defaults. Billing is an additional team for isolation tests. Assign an agent to it in Settings to process its queue.

## Verify

```sh
npm ci
npm test
npm run build
npx playwright install chromium --only-shell
npx playwright test
```

The browser and API tests expect the running local stack. They create fictional tickets, notices, audit entries and screenshots. The recovery test controls time by changing only its own fixture's timestamps and temporarily grants Finn access to Harbor. Use a disposable staging installation with the default members and a healthy Mailpit. Stop other worker processes before this test and restart even on failure.

```sh
docker compose stop worker
docker compose run --rm fixtures node tests/recovery.js
docker compose up -d --wait worker
```

See [architecture and API](docs/architecture.md), [monitoring and verification](docs/handoff.md), [desktop](docs/agent-1280.png) and [mobile](docs/agent-390.png).
