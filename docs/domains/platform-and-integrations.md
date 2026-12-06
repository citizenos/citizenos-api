# Domain 10: Search, Media Storage & Platform Operations

**Search, Media Storage & Platform Operations** encompasses cross-cutting platform capabilities (`routes/api/search.js`, `routes/api/stats.js`, `routes/api/news.js`, `routes/api/internal/feedback.js`, `routes/api/internal/report.js`), file/attachment management (`libs/cosUpload.js`, `libs/cosS3.js`, `libs/ssrf.js`), and the Redis caching/rate-limiting backbone (`libs/redis/*`).

---

## Purpose & Boundaries
- **Unified Search (`services/search.js`)**: Queries public and user-accessible Topics and Groups, plus user directory search for authenticated invites/mentions.
- **Media & Attachments (`libs/cosUpload.js`, `libs/cosS3.js`)**: Handles multipart uploads (`Busboy` + `stream_upload`), validates file extensions/MIME types/sizes against `config.storage`, stores assets locally (`public/uploads`) or in AWS S3 (`@aws-sdk/client-s3`), and enforces SSRF allowlisting on `?download=true` attachment proxies.
- **Platform Telemetry & Support**: Exposes aggregate public statistics (`/api/stats`), RSS news feeds (`/api/news`), help/feedback email submission (`/api/internal/help`, `/api/internal/feedback`), and Content Security Policy violation logging (`/api/internal/report`).
- **Redis Infrastructure (`libs/redis/*`)**: Provides session storage (`connect-redis`), sliding rate/speed limiters, Web-eID nonces, password reset tokens, and `passwordChangedAt` caches with in-memory fallback when Redis is unavailable.

---

## Core Entities & Storage Rules

| Component | Key Fields / Keys | Rules |
|---|---|---|
| `Attachment` | `id`, `name`, `type`, `source` (`upload`, `dropbox`, `onedrive`, `googledrive`), `size`, `link`, `sessionId`, `creatorId` | Shared across `TopicAttachments`, `IdeaAttachments`, and `CommentAttachments`. |
| `cosUpload` | `maxFileSize`, `allowedFileTypes`, `allowedMimeTypes`, `baseFolder`, `baseURL` | Rejects empty streams (`Missing file in upload request`), enforces path-traversal checks on local deletes (`resolvedTarget.startsWith(resolvedBase)`), and validates remote `?download=true` URLs via `ssrf.validateOutboundUrl(..., { requireAllowlist: true })`. |
| Redis Keyspace | `rl:<n>:*`, `sl:<n>:*`, `webeid:nonce:<nonce>`, `user:pwchanged:<userId>`, reset token keys | Keepalive `PING` every 30s (`PING_INTERVAL_MS`). `webeid:nonce:*` uses 300s TTL with atomic `getDel`; `user:pwchanged:*` caches `0` sentinel for 300s (or timestamp for 30 days). |

---

## Upload, Storage & SSRF-Guarded Download Flow

```mermaid
flowchart TD
    UploadReq["Multipart Upload Request"] --> Busboy["Busboy stream parser (enforces maxFileSize)"]
    Busboy --> EmptyCheck{"File stream present?"}
    EmptyCheck -->|"No"| Err400["400 Missing file in upload request"]
    EmptyCheck -->|"Yes"| StreamUp["stream_upload (checks allowedFileTypes & allowedMimeTypes)"]
    StreamUp --> StorageSwitch{"config.storage.type?"}
    StorageSwitch -->|"s3"| S3["libs/cosS3 -> AWS S3 Bucket"]
    StorageSwitch -->|"local"| LocalFS["Local Disk (public/uploads)"]
    S3 --> Meta["Return { link, size, name, type } -> Save Attachment"]
    LocalFS --> Meta

    DownloadReq["GET .../attachments/:id?download=true"] --> SsrfCheck["cosUpload.isAllowedDownloadUrl -> ssrf.validateOutboundUrl"]
    SsrfCheck -->|"Blocked / Private IP / Non-Allowlisted"| Err403["Reject outbound proxy"]
    SsrfCheck -->|"Allowed Host + Public IP"| ProxyStream["Stream file to client"]
```

### Redis Keyspace Overview

```mermaid
flowchart LR
    API["citizenos-api"] --> Redis["Redis 7 Client (30s PING keepalive)"]
    Redis --> RL["rl:N:* (express-rate-limit counters)"]
    Redis --> SL["sl:N:* (express-slow-down counters)"]
    Redis --> Nonce["webeid:nonce:* (300s TTL, atomic getDel)"]
    Redis --> PW["user:pwchanged:* (300s 0-sentinel or 30d timestamp)"]
    Redis --> Reset["Password reset tokens (JSON + TTL)"]
    Redis --> Sess["express-session (connect-redis when configured)"]
```

---

## Endpoint Reference

| Method | Path | Auth / Guard | Description |
|---|---|---|---|
| `GET` | `/api/search` | Public (enriches with `req.user` access if logged in) | Search public & authorized Topics and Groups |
| `GET` | `/api/users/:userId/search/users` | `loginCheck()` | Search Users by `str` query for invites/mentions |
| `GET` | `/api/stats` | Public | Aggregate counts (`topicsCreated`, `votesCast`, `ideasProposed`, `groupsCreated`, `usersCreated`) |
| `GET` | `/api/news` | Public | Parses `config.news.url` RSS feed via `rss-parser` (returns `[]` on upstream error) |
| `POST` | `/api/internal/help` | `rateLimiter(5, 15m, false)` | Sends support/help request via `emailLib.sendHelpRequest` |
| `POST` | `/api/internal/feedback` | `rateLimiter(2, 15m, false)` | Sends user feedback via `emailLib.sendFeedback` |
| `POST` | `/api/internal/report` | `rateLimiter(30)` | Logs browser `application/csp-report` payloads via `logger` |
