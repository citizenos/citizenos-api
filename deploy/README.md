# CitizenOS API Deployment Profiles (Phase 4)

## 1. Single-Process Modular Monolith (Default)
- `ENABLED_DOMAINS=all`
- `EVENT_DELIVERY_MODE=inline`
- Optional: set `ENABLE_INLINE_VOTE_REMINDER=true` to run the `voteReminder` cron inside the HTTP `web` process when running without a dedicated `worker` dyno/container (duplicate sends across web replicas remain prevented by atomic DB claiming).
- Run HTTP server: `node ./bin/www`

## 2. API + Dedicated Background Worker (Multi-Role)
- HTTP API (`citizenos-api` in `docker-compose.yml`):
  - `ENABLED_DOMAINS=all`
  - `EVENT_DELIVERY_MODE=outbox` (persists outbox events in `DomainEvents`; does not run in-process subscribers or `voteReminder` cron)
- Worker (`citizenos-worker` in `docker-compose.yml` / `Procfile` `worker`):
  - `node ./bin/worker.js` (`npm run start:worker`)
  - Polls `DomainEvents` with `FOR UPDATE SKIP LOCKED` (`OUTBOX_POLL_INTERVAL_MS`, `OUTBOX_BATCH_SIZE`, `OUTBOX_RETRY_FAILED`, `OUTBOX_MAX_ATTEMPTS`, `OUTBOX_RETRY_DELAY_MS`)
  - Runs `voteReminder` cron (`VOTE_REMINDER_CRON=* * * * *`) when `votes` is enabled and `ENABLE_VOTE_REMINDER !== 'false'`

## 3. Domain-Sharded Horizontal Scaling
Run multiple stateless API deployments using the same image with different `ENABLED_DOMAINS` values behind [nginx/citizenos-api.conf](./nginx/citizenos-api.conf) or [k8s/ingress.yaml](./k8s/ingress.yaml):

| Deployment | `ENABLED_DOMAINS` | Notes |
| --- | --- | --- |
| `citizenos-api-votes` | `votes` | Scale out during active e-ID voting |
| `citizenos-api-ideation` | `ideation` | Ideation & idea voting |
| `citizenos-api-discussion` | `discussion,comments` | Discussions & threaded comments |
| `citizenos-api-queries` | `queries` | Activity feeds, search, stats, news (can target PG read-replica `DATABASE_URL`) |
| `citizenos-api-core` | `core` (`topic,group`) | Topics, groups, Etherpad webhooks |
| `citizenos-api-identity` | `identity` | Auth, users, consents, invites, partners |
| `citizenos-api-activity` | `activity` | Newsletter, help/feedback, CSP reports |
| `citizenos-worker` | `all` (or sharded) | Outbox consumer + scheduled `voteReminder` cron |

Every HTTP deployment exposes `GET /healthz` returning `200 { status, domains, eventDeliveryMode }`.

## 4. Database Migrations
- **Heroku:** `Procfile` defines `release: npm run dbmigrate`, so pending Sequelize migrations run automatically during every release before `web` and `worker` dynos start.
- **Docker Compose:** The one-shot `citizenos-migrate` service runs `npm run dbmigrate` once `db` is healthy; both `citizenos-api` and `citizenos-worker` wait for `citizenos-migrate` (`service_completed_successfully`).

