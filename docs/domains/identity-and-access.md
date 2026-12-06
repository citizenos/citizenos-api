# Domain 1 & 2: Identity, Authentication, Users & Access Control

This document covers the two foundational **Access & Identity** domains:
1. **Identity, Authentication & Users** (`routes/api/auth/*`, `routes/api/user.js`, `routes/api/internal/users.js`, `services/auth.js`, `services/user.js`)
2. **Access Control & Partner Federation** (`services/permissions.js`, `routes/api/partner.js`, `/api/auth/openid/*`)

---

## Domain 1: Identity, Authentication & Users

### Purpose & Boundaries
Manages user lifecycle, multi-provider authentication (local credentials, Google/Facebook OAuth2, Estonian e-ID), external identity connections (`UserConnection`), JWT session issuance/revocation, and user profile management.

### Core Entities & Business Rules

| Entity | Key Fields & Enums | Rules |
|---|---|---|
| `User` | `id`, `name`, `email`, `password`, `passwordChangedAt`, `emailIsVerified`, `emailVerificationCode`, `passwordResetCode`, `source` (`citizenos`, `citizenosSystem`, `google`, `facebook`), `sourceId`, `imageUrl`, `termsVersion`, `termsAcceptedAt`, `authorId` (Etherpad), `preferences` | Passwords hashed with salted `scrypt` (`N=16384, r=8, p=1`); legacy unsalted SHA-256 hashes are transparently re-hashed on successful login. Invited placeholder accounts cannot be silently claimed via `POST /api/auth/signup` without email verification or valid invite context. |
| `UserConnection` | `userId`, `connectionId` (`esteid`, `smartid`, `google`, `facebook`, `citizenos`), `connectionUserId`, `connectionData` (JSONB) | Links external identities (e.g. Estonian personal ID code `EE<pid>`, OAuth sub, Smart-ID) to a single `User`. |
| `TokenRevocation` | `tokenId`, `expiresAt` | Stores explicitly logged-out/revoked JWT `tokenId` values until expiration. |

### Authentication Mechanisms

1. **Session & Partner JWTs (`libs/middleware/authTokenParser.js`)**:
   - Reads JWT from the `sessionID` (`config.session.name`) cookie for first-party web clients, or `Authorization: Bearer <JWT>` for Partner API consumers (Bearer overrides cookie).
   - Verifies signature against `config.session.publicKey`, requires `tokenId` (unless `aud` is present for `authTokenRestrictedUse`), checks `TokenRevocation`, and compares `issuedAtMs` against `passwordChangedAt` (cached in Redis with a `0` sentinel for 300s).
2. **Local Credentials (`routes/api/auth/index.js`, `libs/passport/index.js`)**:
   - Signup (`POST /api/auth/signup`), Passport Local login (`POST /api/auth/login` with rate + speed + per-email limiters), email verification (`GET /api/auth/verify/:code`), password change (`POST /api/auth/password`), and Redis-backed password reset (`POST /api/auth/password/reset/send` + `POST /api/auth/password/reset`).
   - Password change/reset updates `User.passwordChangedAt` and writes the timestamp to Redis (`setPasswordChangedAt`), immediately invalidating all older JWTs.
3. **OAuth2 Social Login (`routes/api/auth/oauth.js`)**:
   - Google (`passport-google-oauth20`) and Facebook (`passport-facebook` with `enableProof: true`). Guards against linking unverified OAuth email addresses onto existing accounts.
4. **Estonian e-ID (`routes/api/auth/eid.js`, `libs/webEid.js`, `libs/certTrust.js`)**:
   - **Web-eID / ID-card**: Proof-of-possession challenge-signature flow using server-issued nonces in Redis (`cos.idNonce`, 300s TTL), signature verification (`RS256/384/512`, `PS*`, `ES*`), and X.509 certificate validation against the Estonian TSL (`config/tsl/`) + `id-kp-clientAuth` EKU (`1.3.6.1.5.5.7.3.2`).
   - **Smart-ID & Mobiil-ID**: Asynchronous init (`POST /api/auth/smartid/init`, `POST /api/auth/mobile/init`) returning an AES-256-GCM encrypted session token wrapped in a 5-minute JWT, followed by status polling (`GET .../status`).

### Web-eID Challenge-Signature Login Flow

```mermaid
sequenceDiagram
    actor User
    participant FE as "citizenos-fe-next"
    participant API as "citizenos-api (/api/auth/id/*)"
    participant Redis as "Redis Cache"
    participant Trust as "certTrust + webEid"
    participant DB as "PostgreSQL"

    User->>FE: Click "Log in with ID-card"
    FE->>API: GET /api/auth/id/init
    API->>Redis: Store single-use nonce (300s TTL)
    API-->>FE: Set cos.idNonce cookie + return nonce
    FE->>User: Web-eID browser extension signs challenge (origin + nonce)
    FE->>API: POST /api/auth/id (unverifiedCertificate, signature, algorithm)
    API->>Redis: consumeWebEidNonce (atomic get + delete)
    API->>Trust: Verify signature + X.509 TSL chain + EKU + Origin
    Trust-->>API: Extracted personalInfo (pid, firstName, lastName)
    API->>DB: authService.getUserByPersonalId (UserConnection esteid)
    DB-->>API: User (+ created flag)
    API-->>FE: Set JWT session cookie + 200 OK (User)
```

---

## Domain 2: Access Control & Partner Federation

### Purpose & Boundaries
Provides unified authorization enforcement across Topics, Groups, and Moderators (`services/permissions.js`), and operates CitizenOS as an **OpenID Connect Implicit Identity Provider** for registered third-party `Partner` platforms (`routes/api/auth/index.js`, `routes/api/partner.js`, `routes/api/user.js`).

### Partner OpenID Connect Authorization & Consent Flow

```mermaid
sequenceDiagram
    actor User
    participant Partner as "Partner Application"
    participant API as "citizenos-api (/api/auth/openid/authorize)"
    participant FE as "citizenos-fe-next"
    participant DB as "PostgreSQL"

    Partner->>API: GET /api/auth/openid/authorize (client_id, redirect_uri, response_type, scope=openid, nonce, state)
    API->>DB: Validate Partner & redirectUriRegexp
    alt User not logged in
        API-->>FE: Redirect /:lang/partners/:partnerId/login (with state cookie)
        FE->>API: User authenticates -> resumes /api/auth/openid/authorize
    end
    API->>DB: Count UserConsents (userId, partnerId)
    alt Consent missing
        API-->>FE: Redirect /:lang/partners/:partnerId/consent
        FE->>API: POST /api/users/:userId/consents
        FE->>API: Resume /api/auth/openid/authorize
    end
    API->>DB: Build TokenRevocation tokenId
    API-->>Partner: 302 Redirect to redirect_uri#access_token=...&id_token=...&state=...
```

### Unified Topic & Group Permission Resolution (`services/permissions.js`)

`permissionsService` resolves effective access via parameterized SQL so every route shares one authorization truth:

```mermaid
flowchart TD
    Start["hasTopicPermission(level, allowPublic, topicStatusesAllowed, allowSelf)"] --> Query["SQL Lookup on Topics + TopicMemberUsers + TopicMemberGroups/GroupMemberUsers"]
    Query --> Found{"Topic exists & not soft-deleted?"}
    Found -->|"No"| Deny["403 Forbidden"]
    Found -->|"Yes"| ResolveLevel["Resolve userLevel: COALESCE(direct User level, MAX Group level, public->read, none)"]
    ResolveLevel --> DraftRule{"Topic status = draft AND group MAX level < edit?"}
    DraftRule -->|"Yes"| Downgrade["Group-inherited level treated as none"]
    DraftRule -->|"No"| KeepLevel["Keep resolved level"]
    Downgrade --> AccessGate
    KeepLevel --> AccessGate{"hasDirectAccess OR (allowPublic AND isPublic) OR allowSelf OR req.user.moderator?"}
    AccessGate -->|"No"| Deny
    AccessGate -->|"Yes"| StatusGate{"topicStatusesAllowed matches topic.status?"}
    StatusGate -->|"No"| Deny
    StatusGate -->|"Yes"| PartnerGate{"Private topic with partnerId != sourcePartnerId?"}
    PartnerGate -->|"Yes"| Deny
    PartnerGate -->|"No"| LevelGate{"TOPIC_LEVELS[required] <= TOPIC_LEVELS[userLevel]?"}
    LevelGate -->|"No"| Deny
    LevelGate -->|"Yes"| Allow["Attach req.locals.topic -> next()"]
```

- **Topic Hierarchy**: `none (0) < read (1) < edit (2) < admin (3)`.
- **Group Hierarchy**: `read < admin` (`GroupMemberUser.LEVELS`).
- **Moderator Override**: `isModerator()` attaches `req.user.moderator` (global `partnerId = NULL` or matching `Topic.sourcePartnerId`); `hasModeratorPermission()` rejects `scope === 'partner'` callers and requires an active `Moderator` record.

---

## Endpoint Reference

### Authentication (`routes/api/auth/index.js`)

| Method | Path | Auth / Guard | Description |
|---|---|---|---|
| `POST` | `/api/auth/signup` | `rateLimiter(100)` | Register local user account; sends email verification |
| `POST` | `/api/auth/login` | `rateLimiter(50)`, `speedLimiter(15)`, `expressRateLimitInput` | Authenticate via Passport Local; sets JWT session cookie |
| `POST` | `/api/auth/logout` | Session / optional | Revokes `tokenId` in `TokenRevocations`, clears session & EP cookies |
| `GET` | `/api/auth/verify/:code` | Public | Verifies user email address by verification code |
| `POST` | `/api/auth/password` | `loginCheck()` | Changes authenticated user's password & invalidates old tokens |
| `POST` | `/api/auth/password/reset/send` | `rateLimiter(50)` | Issues Redis password reset token & emails link |
| `POST` | `/api/auth/password/reset` | `rateLimiter(50)` | Resets password using token & invalidates old tokens |
| `GET` | `/api/auth/status` | `loginCheck(['partner'])` | Returns authenticated user payload |
| `GET` | `/api/auth/openid/authorize` | Public / OIDC state | OpenID Connect Implicit authorization endpoint for Partners |
| `GET` | `/api/auth/openid/cancel` | OIDC state cookie | Cancels OpenID Connect authorization and redirects with `access_denied` |

### Estonian e-ID & OAuth2 (`routes/api/auth/eid.js`, `routes/api/auth/oauth.js`)

| Method | Path | Auth / Guard | Description |
|---|---|---|---|
| `POST` | `/api/auth/smartid/init` | `rateLimiter(50)` | Starts Smart-ID authentication; returns `challengeID` + encrypted JWT |
| `GET` | `/api/auth/smartid/status` | Public (session token) | Polls Smart-ID result; sets auth cookie on completion |
| `GET` | `/api/auth/id/init` | `rateLimiter(50)` | Issues Web-eID challenge nonce in Redis & `cos.idNonce` cookie |
| `POST` / `GET` | `/api/auth/id` | `rateLimiter(50)` | Verifies Web-eID proof-of-possession signature & certificate chain |
| `POST` | `/api/auth/mobile/init` | `rateLimiter(50)` | Starts Mobiil-ID authentication; returns `challengeID` + encrypted JWT |
| `GET` | `/api/auth/mobile/status` | Public (session token) | Polls Mobiil-ID result; sets auth cookie on completion |
| `GET` | `config.passport.google.url` & `callbackUrl` | Passport Google | Initiates & handles Google OAuth2 callback |
| `GET` | `config.passport.facebook.url` & `callbackUrl` | Passport Facebook | Initiates & handles Facebook OAuth2 callback |

### Users, Consents, Connections & Partners (`routes/api/user.js`, `routes/api/partner.js`, `routes/api/internal/users.js`)

| Method | Path | Auth / Guard | Description |
|---|---|---|---|
| `POST` | `/api/users/:userId/upload` | `loginCheck(['partner'])` | Uploads user avatar image (`cosUpload`) |
| `GET` | `/api/users/:userId` | `loginCheck(['partner'])` | Reads authenticated user profile (`:userId` = `self` or own ID) |
| `PUT` | `/api/users/:userId` | `loginCheck(['partner'])` | Updates user profile (`name`, `email`, `company`, `language`, `preferences`, terms) |
| `DELETE` | `/api/users/:userId` | `loginCheck()` | Soft-deletes/anonymizes user account |
| `POST` | `/api/users/:userId/consents` | `loginCheck()` | Records `UserConsent` for a `partnerId` |
| `GET` | `/api/users/:userId/consents` | `loginCheck()` | Lists user's Partner consents |
| `DELETE` | `/api/users/:userId/consents/:partnerId` | `loginCheck()` | Revokes Partner consent & partner tokens |
| `GET` | `/api/users/:userId/userconnections` | `loginCheck(['partner'])` | Lists linked external `UserConnections` |
| `GET` | `/api/users/:userId/userconnections/:connection` | OAuth/e-ID flow | Initiates external provider connection |
| `POST` | `/api/users/:userId/userconnections/:connection` | `loginCheck(['partner'])` | Links verified external connection (e.g. Web-eID) |
| `GET` | `/api/users/:userId/notifications` | `loginCheck()` | Retrieves user notification settings/summary |
| `GET` | `/api/partners/:partnerId` | Public | Returns public `Partner` metadata (`website`, `linkPrivacyPolicy`, etc.) |
| `GET` | `/api/partners/:partnerId/topics/:sourcePartnerObjectId` | Public | Maps Partner's external object ID to CitizenOS `topic.id` |
| `PUT` | `/api/internal/users/:userId` | `authApiKey` | Updates user Etherpad `authorId` from internal services |
