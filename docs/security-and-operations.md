# Security, Configuration & Operations Guide

This guide documents the security controls, `node-config` hierarchy, environment variables, container deployment, and testing/CI workflows for `citizenos-api`.

---

## 1. Defense-in-Depth Security Architecture

```mermaid
flowchart TD
    Edge["1. Network & HTTP Edge (trust proxy, Helmet, anchored CORS regexes)"] --> Limits["2. Abuse Protection (Redis rateLimiter + speedLimiter + per-email input limiter)"]
    Limits --> AuthN["3. Authentication (Salted scrypt, JWT Cookie/Bearer, TokenRevocation, passwordChangedAt, Web-eID PoP + TSL)"]
    AuthN --> AuthZ["4. Authorization & BOLA Guards (permissionsService, parent-hierarchy checks, Partner isolation, authTokenRestrictedUse)"]
    AuthZ --> Input["5. Input, SQLi & SSRF Guards (Parameterized SQL, orderBy allowlists, libs/ssrf.js DNS/IP checks)"]
    Input --> Crypto["6. Crypto & Observability (AES-256-GCM, timingSafeEqual, maskLogData, prod 5xx redaction)"]
```

### Key Security Controls

| Control Area | Implementation | Details |
|---|---|---|
| **Password Hashing** | `libs/crypto.js`, `db/models/User.js` | Salted `scrypt` (`N=16384, r=8, p=1`, `keylen=64`). Legacy unsalted SHA-256 hashes are transparently upgraded to `scrypt$` on login. |
| **Constant-Time Secret Comparison** | `libs/crypto.js` (`safeEqual`), `libs/middleware/authApiKey.js` | SHA-256 pre-hash + `crypto.timingSafeEqual` + length check for API key (`X-API-KEY`) and secret comparisons. |
| **Symmetric Encryption** | `libs/crypto.js` | `aes-256-gcm` authenticated encryption for internal session/state payloads (`smartid`/`mobileid` encrypted tokens). |
| **JWT & Immediate Revocation** | `libs/middleware/authTokenParser.js`, `TokenRevocation` | Requires `tokenId` on session/partner JWTs; checks `TokenRevocations` on logout and `passwordChangedAt` (Redis cached) on password change/reset. Restricted-use tokens require exact `aud` match (`"METHOD /api/path"`). |
| **Web-eID Proof-of-Possession** | `libs/webEid.js`, `libs/certTrust.js` | Single-use Redis nonce (`cos.idNonce`, 300s TTL), signature verification (`RS*`/`PS*`/`ES*`), origin validation, X.509 TSL chain (`config/tsl/`) & `id-kp-clientAuth` EKU (`1.3.6.1.5.5.7.3.2`). Raw `X-SSL-Client-Cert` header is disabled unless `services.trustClientCertHeader === true` and `services.idCard` is off. |
| **SSRF Protection** | `libs/ssrf.js`, `libs/cosUpload.js`, `libs/cosHtmlToDocx.js` | Blocks private/loopback/link-local/CGNAT/NAT64 IPv4 & IPv6 addresses after DNS resolution; enforces host allowlists (`requireAllowlist: true`) on attachment `?download=true` proxies and DOCX image embedding. |
| **SQLi & BOLA Prevention** | `services/permissions.js`, `services/ideation.js`, `services/activity.js`, `services/comments.js` | Parameterized replacements everywhere, strict `order`/`orderBy` allowlists, parenthesized activity `WHERE` filters, parent-hierarchy checks (`topicId -> ideationId -> ideaId/folderId -> commentId/attachmentId`), and `join.token` stripped from public topic/group listings. |
| **HTTP Hardening & Rate Limits** | `app.js`, `libs/middleware/error.js`, `libs/util.js` | `helmet`, anchored CORS origin regexes, `trustProxy`, Swagger `/documentation` restricted to `development`/`test` (unless `api.enableSwagger === true`), 5xx `err.message` hidden in production, and sensitive headers/fields redacted via `maskLogData`. Rate/speed limiters are no-ops in `test` unless `ENABLE_RATE_LIMIT=true`. |

---

## 2. Configuration & Environment Variables

`citizenos-api` uses `node-config` with strict precedence (lowest to highest):
1. `config/default.json` — baseline defaults (contains no production secrets).
2. `config/{NODE_ENV}.json` — environment overrides (`development.json`, `test.json`, `production.json`).
3. `config/local.json` — untracked local developer overrides (`.gitignore`d).
4. Environment variables mapped via [`config/custom-environment-variables.json`](../config/custom-environment-variables.json).

### Environment Variable Reference

| Variable | Mapped Config Path / Purpose | Format / Notes |
|---|---|---|
| `NODE_ENV` | Runtime environment (`development`, `test`, `production`) | Controls HTTPS listener, Swagger `/documentation`, and error detail masking |
| `HOST` | Bind interface for HTTP/HTTPS servers | Defaults to `localhost` (`0.0.0.0` in `development` and Docker) |
| `PORT` / `PORT_SSL` | HTTP / dev HTTPS ports | Defaults: `3002` HTTP, `3003` HTTPS (`development` only) |
| `DATABASE_URL` | `db.url` | PostgreSQL connection string (`postgres://user:pass@host:5432/db`) |
| `DATABASE_OPTIONS` | `db.options` | JSON string (e.g. SSL / pool overrides) |
| `REDIS_URL` / `REDIS_TLS_URL` | `rateLimit.client.url` / Redis client | Redis 7 connection URI (`libs/redis/clientConfig.js`) |
| `CITIZENOS_URL_API` / `CITIZENOS_URL_FE` | `url.api` / `url.fe` | Public API & frontend base URLs |
| `CITIZENOS_API_KEY` | `api.key` | Shared secret for `X-API-KEY` internal routes (required at startup) |
| `CITIZENOS_SESSION` | `session` | JSON: `privateKey`, `publicKey`, `algorithm`, `secret`, `cookie` |
| `CITIZENOS_SERVICES` | `services` | JSON: `etherpad`, `smartId`, `mobileId`, `signature`, `twitter`, `prerender` |
| `CITIZENOS_EMAIL` | `email` | JSON: `provider` (`mailgun`, `mailgun-smtp`, `nodemailer`, `terminal`, `noop`), `from`, `trap` |
| `CITIZENOS_PASSPORT` | `passport` | JSON: Google & Facebook OAuth2 `clientId`, `clientSecret`, URLs |
| `CITIZENOS_STORAGE` | `storage` | JSON: `type` (`local` or `s3`), S3 bucket/credentials, `maxFileSize`, allowed types |
| `CITIZENOS_LOGGING` | `logging` | JSON: `log4js` & `morgan` config |
| `CITIZENOS_ENCRYPTION_SALT` | `encryption.salt` | Salt for internal encryption helpers |
| `CITIZENOS_RATE_LIMIT_STORAGE_TYPE` / `CITIZENOS_RATE_LIMIT_CLIENT_OPTIONS` | `rateLimit.storageType` / `rateLimit.client.options` | Configure `redis` store for rate limits & `express-session` |
| `CITIZENOS_FEATURES_SENDTOPARLIAMENT_VOTECOUNTMIN` / `..._FROM` | `features.sendToParliament.*` | Threshold & sender for Parliament container dispatch |
| `CITIZENOS_NEWS_URL` | `news.url` | RSS feed URL for `GET /api/news` |
| `TITLE_LENGTH_MAX` / `ATTACHMENTS_LIMIT` | `topic.titleLengthMax` / `attachments.limit` | Numeric limits for topic title & attachments |
| `ENABLE_RATE_LIMIT` / `MOCK_ETHERPAD` / `FORCE_DB_SYNC` / `NODE_CONFIG` | Test & runtime flags | Used by Mocha test suites and CI |

---

## 3. Container Deployment & Lifecycle

- **Docker Image (`Dockerfile`)**: Built on `node:24-slim`, installs native `7zip` (required by `node-7z` for final BDOC/ZIP archives), installs production dependencies via `npm ci --omit=dev`, runs as non-root `node` user on port `3002`, and defines a `HEALTHCHECK` against `GET /`.
- **Local Stack (`docker-compose.yml`)**: Orchestrates `citizenos-api`, `postgres:15` (auto-initialized from `db/config/database.sql`), and `redis:7` with healthcheck dependencies.
- **Graceful Shutdown (`bin/www`)**: On `SIGTERM`/`SIGINT`, stops `cronTasks`, closes HTTP/HTTPS servers, calls `redis.close()`, and closes the Sequelize pool within a 10-second timeout.

---

## 4. Testing, Linting & CI

### Running Tests & Linter

```sh
# ESLint (0 warnings required by CI)
npm run eslint
npx eslint . --max-warnings=0

# Full Mocha test suite (single DB)
npm test

# Single test file or filtered suite
NODE_ENV=test NODE_TLS_REJECT_UNAUTHORIZED=0 ./node_modules/.bin/mocha --ui tdd --exit test/api/topic-crud.js
NODE_ENV=test NODE_TLS_REJECT_UNAUTHORIZED=0 ./node_modules/.bin/mocha --ui tdd --exit --grep "Success" test/api/security-audit.js

# Parallel multi-DB test execution (23 worker DBs: citizenos_test_<worker>, concurrency limit 6)
npm run test:setup
npm run test:parallel
```

### CI Pipeline (`.github/workflows/ci.yml`)

Runs on pushes and pull requests to `main` and `development` against `postgres:15` and `redis:7` services:
1. Initializes `citizenos_test` schema from `db/config/database.sql`.
2. Runs `npx eslint . --max-warnings=0`.
3. Runs core unit, security, and regression Mocha suites (`test/libs/*`, `test/api/security-audit.js`, `test/api/stability-regression.js`, `test/api/invite.js`).
