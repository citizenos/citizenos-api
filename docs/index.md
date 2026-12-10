# CitizenOS API — Technical & Domain Documentation

**CitizenOS API** (`citizenos-api` v5.1.9) is the Node.js 24 / Express 5 REST backend powering the CitizenOS civic participation platform. It manages user authentication (including Estonian e-ID and OpenID Connect partner federation), collaborative topic authoring with Etherpad-Lite, groups, ideation, structured discussions, liquid-democracy voting with qualified digital signatures (BDOC), content moderation, ActivityStreams notifications, and media storage.

---

## System Context

![CitizenOS Platform Components](imgs/schematics/components.svg)

```mermaid
flowchart TB
    subgraph Clients["Clients & Consumers"]
        FE["citizenos-fe-next (Angular 22 SPA)"]
        PartnerApp["Partner Applications (OIDC / REST)"]
    end

    subgraph Core["CitizenOS Backend"]
        API["citizenos-api (Node.js 24 / Express 5)"]
        EP["etherpad-lite (ep_auth_citizenos + ep_webhooks)"]
    end

    subgraph State["Data & Storage"]
        PG["PostgreSQL 15 (55 tables)"]
        Redis["Redis 7 (Sessions, Rate Limits, Cache)"]
        Store["File Storage (AWS S3 or Local FS)"]
    end

    subgraph External["External Providers"]
        EID["Smart-ID / Mobiil-ID / OCSP & TSA"]
        OAuth["Google & Facebook OAuth2"]
        Email["Mailgun / SMTP"]
    end

    FE -->|"REST JSON + JWT Cookie"| API
    FE -->|"Session Handover JWT"| EP
    PartnerApp -->|"OIDC + Bearer JWT"| API
    API <-->|"Pad Sync / Internal Auth API"| EP
    API -->|"Sequelize 6 / pg-query-stream"| PG
    API -->|"Sessions, Nonces, Limiters"| Redis
    API -->|"Uploads & Containers"| Store
    API -->|"Auth & Signing"| EID
    API -->|"Passport OAuth2"| OAuth
    API -->|"Transactional & Newsletter Email"| Email
```

---

## Documentation Map

| Document | Audience & Scope |
|---|---|
| [Architecture Overview](architecture.md) | `app.js` DI container, bootstrap order, middleware pipeline, service dependency graph, response/transaction conventions, graceful shutdown |
| [Domain Catalog & Context Map](domains/index.md) | Decomposition of `citizenos-api` into 10 bounded domains across 3 tiers, cross-domain dependencies, shared kernel |
| [Domain 1 & 2: Identity, Auth & Access Control](domains/identity-and-access.md) | Local/OAuth2/e-ID auth, Web-eID PoP, OpenID Connect IdP, user connections, unified topic & group permissions, partner isolation |
| [Domain 3 & 4: Topics, Etherpad & Groups](domains/topics-and-groups.md) | Topic lifecycle state machine, Etherpad bi-directional sync, groups, hierarchical memberships, join tokens, topic/group requests |
| [Domain 5 & 6: Ideation & Discussions](domains/ideation-and-discussion.md) | Ideation phases, anonymous/authenticated ideas, folders, demographics, CSV export, typed arguments (`pro`/`con`/`poi`/`reply`), shared comment engine |
| [Domain 7: Voting, Delegations & Digital Signing](domains/voting-and-signing.md) | Soft vs. hard voting, recursive CTE liquid-democracy delegations, BDOC container assembly, Smart-ID/Mobiil-ID/Web-eID signing, reminder cron |
| [Domain 8 & 9: Moderation, Activities & Notifications](domains/moderation-and-activities.md) | Topic/Idea/Comment reporting & moderation workflow, ActivityStreams 2.0 feed, JSON Patch diffs, notification preferences, Mustache email engine |
| [Domain 10: Search, Storage & Platform Ops](domains/platform-and-integrations.md) | Unified search, S3/local upload & SSRF-guarded downloads, Redis keyspace, stats, RSS news, CSP & feedback internal endpoints |
| [Data Model & ER Diagrams](data-model.md) | All 55 PostgreSQL tables mapped to domains, 3 Mermaid ER diagrams, DB functions, triggers, and Sequelize migration workflow |
| [Security & Operations](security-and-operations.md) | Defense-in-depth controls, SSRF/SQLi/BOLA mitigations, `node-config` hierarchy, env vars, Docker, parallel Mocha & ESLint CI |
| [Ubiquitous Language Glossary](../CONTEXT.md) | Concise definitions of CitizenOS API domain terms and conventions |

### Interactive OpenAPI / Swagger Specification

- **Machine-readable spec**: [`swagger.json`](../swagger.json)
- **Swagger UI**: Served at `GET /documentation` when `NODE_ENV` is `development` or `test`, or when `config.api.enableSwagger === true`.

---

## Full-Stack Platform Components & Installation Order

To run the complete CitizenOS stack in your own environment, install and configure the components in the following order:

1. **PostgreSQL >= 15** — Primary relational database (`citizenos-api-db`), initialized from [`db/config/database.sql`](../db/config/database.sql).
2. **Redis >= 7** — Session store (`connect-redis`), rate/speed limiters, Web-eID nonces, password reset tokens, and `passwordChangedAt` cache.
3. **Etherpad-Lite** ([`citizenos/etherpad-lite-heroku`](https://github.com/citizenos/etherpad-lite-heroku)) — Collaborative topic document server. Must include and configure:
   - `ep_auth_citizenos` — Calls `GET /api/internal/topics/:topicId/permissions` on `citizenos-api` using `X-API-KEY`.
   - `ep_webhooks` — Pushes pad edit events to `POST /api/internal/notifications/pads/update` on `citizenos-api`.
4. **`citizenos-api`** — Express REST backend (`bin/www`, port `3002` HTTP and `3003` HTTPS in development). See [Security & Operations](security-and-operations.md) for environment variables and Docker setup.
5. **`citizenos-fe-next`** — Angular 22 standalone/signal SPA (replacing legacy `citizenos-fe`).
