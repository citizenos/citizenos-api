# System & Application Architecture

`citizenos-api` is a modular Express 5 application built on Node.js 24, Sequelize 6 (PostgreSQL 15), and Redis 7. Rather than an external IoC framework, it uses the Express `app` instance as a lightweight service locator (`app.set()` / `app.get()`), cleanly separating HTTP transport (`routes/api/`), domain business logic (`services/`), infrastructure adapters (`libs/`), and persistence (`db/models/`).

---

## 1. Architectural Layers & Dependency Injection

| Layer | Directory | Responsibility | Registration Pattern |
|---|---|---|---|
| **Bootstrap & Process** | `bin/www`, `app.js` | HTTP/HTTPS servers, graceful shutdown, middleware stack, auto-loading | Entry point loads `app.js` |
| **Transport / Routes** | `routes/api/*.js`, `routes/api/internal/*.js` | Input parsing, auth/permission middleware, delegating to services, formatting HTTP response | Export `function(app)`, auto-loaded by `app.js` |
| **Domain Services** | `services/*.js` | Business rules, transactions, complex queries, activity logging, cross-entity coordination | Auto-loaded by `app.js` as `app.set('<name>Service', ...)` |
| **Infrastructure Libs** | `libs/*.js`, `libs/redis/`, `libs/passport/`, `libs/campaign/` | Etherpad client, BDOC/e-ID signing, S3/local upload, email, SSRF guard, JWT, crypto, Redis | Registered explicitly via `app.set(key, lib)` in `app.js` |
| **Middleware** | `libs/middleware/*.js`, `libs/sequelize/middleware/error.js` | Auth token parsing, scope checks, API key auth, rate/speed limiters, response & error wrappers | Global `app.use(...)` or `app.set('middleware.*', ...)` |
| **Persistence** | `db/models/*.js`, `db/migrations/*.js` | Sequelize 6 models, associations, hooks, `toJSON()` whitelists, schema migrations | `app.set('models', require('./db/models'))` |

### Auto-Loaded Services (`app.js`)

At startup, `app.js` scans `services/*.js` and registers each module on `app` under `<filename>Service`:

- `activityService` (`services/activity.js`)
- `activityLogService` (`services/activityLog.js`)
- `authService` (`services/auth.js`)
- `commentsService` (`services/comments.js`)
- `discussionService` (`services/discussion.js`)
- `groupService` (`services/group.js`)
- `ideationService` (`services/ideation.js`)
- `permissionsService` (`services/permissions.js`)
- `searchService` (`services/search.js`)
- `topicService` (`services/topic.js`)
- `userService` (`services/user.js`)
- `voteService` (`services/vote.js`)

Route files (`routes/api/*.js` and `routes/api/internal/*.js`) are loaded immediately afterward. Modularized route domains (`auth.js`, `group.js`, `ideation.js`, `topic.js`, `vote.js`) serve as thin mount entry points delegating to submodules inside `routes/api/<domain>/`.

---

## 2. Application Bootstrap Sequence

```mermaid
flowchart TD
    WWW["bin/www"] --> AppLoad["Require app.js"]
    AppLoad --> SecurityBase["helmet + trust proxy"]
    SecurityBase --> RedisInit["libs/redis -> Redis Client + Limit Stores + Cache"]
    RedisInit --> Limiters["Define rateLimiter & speedLimiter factories"]
    Limiters --> Swagger["Mount /documentation (dev/test or enableSwagger)"]
    Swagger --> Logging["Configure log4js + morgan request logger"]
    Logging --> EtherpadInit["Connect etherpad-lite-client (mocked in Mocha tests)"]
    EtherpadInit --> InfraLibs["Register S3 (if s3), models, notifications, cosActivities, cosEtherpad, cosUpload, ssrf, certTrust, webEid"]
    InfraLibs --> EidClients["Init smartId & mobileId + cosSignature + emailClient + Passport strategies"]
    EidClients --> ExpressMW["cookieParser -> json/urlencoded -> CORS -> static -> response.js"]
    ExpressMW --> SessionAuth["express-session -> Cache-Control -> authTokenParser -> passport.initialize"]
    SessionAuth --> RegisterMW["Register middleware.* helpers on app"]
    RegisterMW --> LoadServices["Auto-load services/*.js -> app.set('<name>Service')"]
    LoadServices --> LoadRoutes["Auto-load routes/api/*.js & routes/api/internal/*.js"]
    LoadRoutes --> ErrorChain["Mount Sequelize error mapper & cosErrorHandler"]
    ErrorChain --> Listen["bin/www listens HTTP :3002 (and dev HTTPS :3003)"]
```

---

## 3. HTTP Request Middleware Pipeline

Every API request under `/api/*` flows through a predictable middleware pipeline before reaching a service method:

```mermaid
flowchart LR
    Req["Incoming HTTP Request"] --> Global["helmet -> morgan -> cookieParser -> json -> CORS"]
    Global --> RespHelper["libs/middleware/response.js (attaches res.ok, res.badRequest, ...)"]
    RespHelper --> Session["express-session + Cache-Control: private"]
    Session --> TokenParser["authTokenParser (Cookie or Bearer JWT -> TokenRevocation + Redis passwordChangedAt -> req.user)"]
    TokenParser --> RouteGuards{"Route Guards"}
    RouteGuards -->|"Public / Internal"| ApiKey["authApiKey (X-API-KEY timingSafeEqual) / rateLimiter / speedLimiter"]
    RouteGuards -->|"Authenticated"| LoginCheck["loginCheck(scopes) (checks req.user.userId & scope)"]
    RouteGuards -->|"Restricted Token"| RestrictedJWT["authTokenRestrictedUse (checks aud = METHOD + path)"]
    LoginCheck --> DomainAuthZ["permissionsService (hasTopicPermission / hasGroupPermission / hasModeratorPermission)"]
    DomainAuthZ --> Handler["asyncMiddleware(routeHandler)"]
    ApiKey --> Handler
    RestrictedJWT --> Handler
    Handler --> Service["Domain Service + activityLogService.withTransaction()"]
    Service -->|"t.afterCommit()"| SuccessResp["res.ok / res.created / res.noContent"]
    Service -->|"next(err)"| SeqErr["libs/sequelize/middleware/error.js"]
    SeqErr --> ErrHandler["libs/middleware/error.js (5-digit code, hides 5xx details in prod)"]
```

---

## 4. Service Dependency Graph

The diagram below shows how the 12 domain services collaborate and consume shared infrastructure libraries:

```mermaid
flowchart LR
    subgraph Routes["routes/api/*"]
        RAuth["auth/*"]
        RUser["user.js"]
        RTopic["topic/*"]
        RGroup["group/*"]
        RIdea["ideation/*"]
        RDisc["discussion.js"]
        RVote["vote/*"]
        RAct["activity.js"]
        RSearch["search.js"]
    end

    subgraph Services["services/*"]
        SAuth["authService"]
        SUser["userService"]
        SPerm["permissionsService"]
        STopic["topicService"]
        SGroup["groupService"]
        SIdea["ideationService"]
        SDisc["discussionService"]
        SComm["commentsService"]
        SVote["voteService"]
        SAct["activityService"]
        SLog["activityLogService"]
        SSearch["searchService"]
    end

    subgraph Libs["libs/* & External"]
        LEther["cosEtherpad"]
        LSig["cosSignature / certTrust"]
        LAct["cosActivities / notifications"]
        LEmail["email / campaign"]
        LUp["cosUpload / cosS3 / ssrf"]
        LEid["webEid / smartId / mobileId"]
        LRedis["redisCache"]
    end

    RAuth --> SAuth
    RUser --> SUser
    RTopic --> STopic
    RTopic --> SPerm
    RGroup --> SGroup
    RGroup --> SPerm
    RIdea --> SIdea
    RIdea --> SComm
    RDisc --> SDisc
    RDisc --> SComm
    RVote --> SVote
    RVote --> STopic
    RAct --> SAct
    RAct --> SPerm
    RSearch --> SSearch

    STopic --> SPerm
    STopic --> SLog
    STopic --> SVote
    STopic --> LEther
    STopic --> LSig
    STopic --> LAct
    STopic --> LUp

    SIdea --> STopic
    SIdea --> SLog
    SIdea --> LAct

    SComm --> STopic
    SComm --> LAct
    SComm --> LEmail
    SComm --> LUp

    SVote --> STopic
    SVote --> LSig
    SVote --> LAct
    SVote --> LEther
    SVote --> LEid

    SGroup --> LAct
    SDisc --> LAct
    SAuth --> LAct
    SAuth --> LEid
    SAuth --> LRedis
    SUser --> LAct
    SUser --> LEmail
    SUser --> LUp
    SUser --> LEid
    SUser --> LRedis
    SAct --> LAct
    LAct --> LEmail
```

---

## 5. Cross-Cutting Architectural Conventions

### 5.1 Standardized Response Envelope

All endpoints use `libs/middleware/response.js` (`libs/models/Response.js`):

```json
// Success (2xx)
{
  "status": {
    "code": 20000
  },
  "data": { ... }
}

// Error (4xx / 5xx)
{
  "status": {
    "code": 40001,
    "message": "Validation error message"
  },
  "errors": { ... }
}
```

- **Status code formula**: `HTTP_STATUS * 100 + subCode` (e.g., `20000`, `20100`, `40001`, `40100`, `40300`, `40400`, `42900`, `50000`).
- **Error mapping**: `libs/sequelize/middleware/error.js` converts Sequelize `ValidationError` and `DatabaseError` instances into structured `400` responses before falling through to `libs/middleware/error.js`.

### 5.2 Transactions & Side-Effect Isolation

Mutations are executed via `activityLogService.withTransaction(async (t) => { ... })` or `db.transaction(...)`:

1. Database writes and `cosActivities.*` calls share the same Sequelize transaction `t`.
2. HTTP responses (`res.ok(...)`) and outbound emails (`emailLib.*`) are scheduled inside `t.afterCommit(() => ...)` so clients and recipients never observe uncommitted state.
3. Validation or authorization failures throw or return early inside the transaction block, triggering automatic rollback.

### 5.3 Soft Deletes & Output Whitelisting

- Every Sequelize model uses `timestamps: true` and `paranoid: true` (`deletedAt`).
- Every domain model defines a custom `prototype.toJSON()` using an explicit **property whitelist** (never a blacklist), preventing accidental leakage of internal fields (`password`, `passwordResetCode`, `sessionId`, `creatorIp`) when new columns are added.

### 5.4 Raw SQL vs. Sequelize Policy

Sequelize ORM queries are used for standard CRUD and simple joins. Complex queries use parameterized `db.query(..., { replacements, type: db.QueryTypes.SELECT })` annotated with a `// Raw SQL: <reason>` comment — specifically for:
- Multi-branch permission resolution (`services/permissions.js`)
- Recursive CTE vote delegation chain cycle detection (`services/vote.js`)
- Window functions, demographic aggregations, and ActivityStreams audience array queries (`services/ideation.js`, `services/activity.js`)
- Streaming large exports via `pg-query-stream`

### 5.5 Graceful Shutdown (`bin/www`)

On `SIGTERM` or `SIGINT`, `bin/www` executes an ordered shutdown with a 10-second hard timeout:

1. Stop all scheduled `cronTasks` registered on `app` (e.g., vote reminder cron).
2. Close HTTP (`serverHttp`) and development HTTPS (`serverHttps`) listeners.
3. Close the Redis client (`redis.close()`).
4. Close the Sequelize PostgreSQL connection pool (`sequelize.close()`).
