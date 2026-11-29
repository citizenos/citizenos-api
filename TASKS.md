# TASKS.md — citizenos-api Refactoring

Tracking table at bottom. Check a box (`- [x]`) immediately when a task is done.

---

## Phase 1 — Foundation Services

These must be done first. Everything in Phase 2 depends on them.

### 1.1 Register services in app.js

- [x] Change `app.js` service loader to store each service on `app` via `app.set()`
  - Currently: `require(routesServices + file)(app)` discards the return value
  - Target: `app.set('topicService', require('./services/topic')(app))` etc.
  - Derive the key name from the filename (e.g. `topic.js` → `topicService`)
  - Update all existing `require('../../services/...')` local imports in routes to use `app.get('...')`

### 1.2 `services/activityLog.js` — wrap cosActivities + transaction boilerplate

- [x] Create `services/activityLog.js` exposing `withTransaction(fn)` as a thin wrapper over `db.transaction()`,
  so route handlers no longer couple directly to Sequelize internals for transaction management.
  Registered as `activityLogService` on app.

### 1.3 `services/permissions.js` — unified permission checks

- [x] Create `services/permissions.js` consolidating the duplicated permission SQL from:
  - `services/topic.js` lines 61–170 (`hasPermission` / `_hasPermission`)
  - `routes/api/group.js` lines 39–91 (`_hasPermission`)
  - Exposes: `hasTopicPermission`, `hasTopicVisibility`, `isModerator`, `hasModeratorPermission`, `_topicPermission`, `hasGroupPermission`, `_groupPermission`
  - Registered as `permissionsService` on app
- [x] Replace inline permission SQL in `routes/api/group.js` with `permissionsService.hasGroupPermission` and `_groupPermission`
- [x] Replace permission SQL in `services/topic.js` with lazy wrappers delegating to `permissionsService`

---

## Phase 2 — Entity Services

Extract all DB logic out of route files into dedicated services.

### 2.1 Extend `services/topic.js`

- [x] Extract the 11 repeated `Topic.findOne` patterns from `routes/api/topic.js` into named helpers:
  - [x] `getById(topicId, options)` — base fetch
  - [x] `getWithMembers(topicId, userId)` — includes TopicMemberUser, TopicMemberGroup
  - [x] `getWithVote(topicId, userId)` — includes Vote, VoteOption
  - [x] `getWithIdeation(topicId)` — includes Ideation
- [x] Move all `Topic.create` / `Topic.update` / `Topic.destroy` calls out of route handlers into service methods
- [x] Move Etherpad-related topic operations (`cosEtherpad.*`) into service methods so routes don't call them directly

### 2.2 `services/groupService.js` — new service for all group DB logic

- [x] Create `services/groupService.js` covering:
  - `getById(groupId, userId)` — fetch with permission level
  - `getByIdPublic(groupId, userId)` — public read (visibility=public only)
  - `list(userId, filters)` — user's groups list query
  - `create(data, actorId, transaction)` — create + activity log
  - `update(group, data, actorId, transaction)` — update + activity log
  - `remove(group, actorId, transaction)` — soft delete + activity log
  - `updateMemberLevel(groupId, memberId, newLevel, actorId, transaction)`
  - `removeMember(groupId, memberId, actorId, transaction)`
- [x] Remove extracted logic from `routes/api/group.js`, replace with service calls
- [x] Route handlers should only: validate input → call service → send response

### 2.3 `services/discussionService.js` — new service

- [x] Create `services/discussionService.js`:
  - Deduplicated the SQL fetch into a single `getById(discussionId)` function
  - `create`, `update`, `remove` with activity logging
  - `getParticipants(discussionId)` — extract DB query from route
- [x] Remove extracted logic from `routes/api/discussion.js`

### 2.4 `services/ideationService.js` — new service (highest raw SQL count)

- [x] Create `services/ideationService.js` to consolidate 10 raw SQL queries in `routes/api/ideation.js`:
  - `getById(ideationId, topicId)`
  - `listIdeas(ideationId, filters, userId)` — paginated, with vote counts
  - `createIdea(ideationId, data, authorId, transaction)`
  - `updateIdea(ideaId, data, actorId, transaction)`
  - `deleteIdea(ideaId, actorId, transaction)`
  - `getMemberList(ideationId)` — the raw member SQL query
- [x] Evaluate each raw SQL query: convert to Sequelize where possible, keep raw only where complex CTE/window functions are required
- [x] Remove extracted logic from `routes/api/ideation.js`

### 2.5 Extend `services/vote.js`

- [x] `getVoteResults(voteId, userId)` and `getAllVotesResults` already exist in the service and are used from routes — no work needed.

---

## Phase 3 — Route File Cleanup

Do after Phase 2 services exist.

### 3.1 Split `routes/api/topic.js` (5,337 lines)

- [x] Split into logical sub-files by resource, mounted from a thin `topic.js` router:
  - `routes/api/topic/members.js` — member CRUD endpoints
  - `routes/api/topic/invites.js` — invite endpoints
  - `routes/api/topic/events.js` — TopicEvent endpoints
  - `routes/api/topic/attachments.js` — attachment endpoints
  - `routes/api/topic/index.js` — core CRUD (create, read, update, delete, list)
- [x] Each handler: validate → call service → respond. No raw DB calls.

### 3.2 Split `routes/api/group.js` (3,466 lines)

- [x] Same pattern as topic split:
  - `routes/api/group/members.js`
  - `routes/api/group/invites.js`
  - `routes/api/group/index.js`

### 3.3 Standardize raw SQL vs Sequelize

- [x] Audit all remaining raw SQL queries after Phase 2 extractions
- [x] For each: document why raw SQL is needed, or convert to Sequelize with includes/subqueries
- [x] Add a comment `// Raw SQL: reason` above any raw query that must remain

### 3.4 Standardize response and error patterns

- [x] Ensure all route handlers use `res.ok()`, `res.created()`, `res.badRequest()` etc. — remove any `res.status().json()` calls that bypass the response middleware
- [x] Ensure all async route handlers are wrapped in `asyncMiddleware` (no uncaught promise rejections)

---

## Phase 4 — Quality & Consistency

### 4.1 Remove service loader duplication

- [x] After all services are registered via `app.set()`, remove any remaining local `require('../../services/...')` calls in route files

### 4.2 Transaction consistency

- [x] Audit all `db.transaction()` calls: ensure `t.afterCommit()` is used for side effects (email, response) consistently across all files
  - All files we modified (discussion.js, group.js) use `afterCommit` correctly for success responses
  - Pre-existing validation/error `res.` calls inside transaction blocks are intentional early-returns (roll back automatically)
- [x] Ensure no response is sent before `afterCommit` where a transaction is involved

### 4.3 Lint and test pass

- [x] `npm run eslint` passes with 0 errors (0 errors, 577 warnings — warnings are pre-existing)
- [x] `npm test` — 36 pre-existing failures (Smart-ID/MobileID external services, rate-limit tests, comment ordering tests); no new failures introduced by refactoring

---

## Phase 5 — Synchronization & Structural Completion

### 5.1 Sync master and prod into development
- [x] Merge `origin/prod` (and `origin/master`) into `development` to sync:
  - Etherpad client & sync fix (`b77a321f`)
  - OAuth partner redirect & cookie path consistency (`9377988e`)
  - Discussion comment vote routes (`75ff67f8` / `0a948c06`)
  - Group admin email visibility in members list (`80fa7bc3` / `7fba1da8`)
- [x] Run test suite and lint to verify zero regressions on `development`

### 5.2 Cleanup dead code and lingering backups
- [ ] Remove `routes/api/activity.js.bak`
- [ ] Review and clean up `test-archive/` directory

### 5.3 Modularize `routes/api/auth.js` (1263 lines)
- [ ] Split `routes/api/auth.js` into modular routes:
  - `routes/api/auth/index.js` — core login/logout/status
  - `routes/api/auth/oauth.js` — Google / Facebook partner OAuth
  - `routes/api/auth/eid.js` — Smart-ID, Mobiil-ID, Web-EID flows
- [ ] Extract auth business logic into `services/auth.js`

### 5.4 Further decompose route index files & services
- [ ] Refactor remaining monolithic logic from `routes/api/topic/index.js` (2585 lines) into `services/topic.js`
- [ ] Modularize `routes/api/vote.js` (539 lines)
- [ ] Finish and commit log masking (`maskLogData`) work

### 5.5 Security: Fix Broken Object-Level Authorization (BOLA / CWE-639 / Confused Deputy) in Attachment Endpoints
- [x] **Fix Ideation Comment Attachments (`routes/api/ideation/comments.js`, `services/comments.js`):**
  - Add missing `commentsLib.isCommentCreator()` guard to PUT and DELETE attachment routes.
  - In `deleteCommentAttachment`, `updateCommentAttachment`, and `readAttachment`, verify that `attachmentId` belongs to `commentId`, which belongs to `ideaId` and `topicId`, and enforce that caller is the author or topic admin.
- [x] **Fix Ideation Idea Attachments (`routes/api/ideation/attachments.js`):**
  - In `DELETE /api/users/:userId/topics/:topicId/ideations/:ideationId/ideas/:ideaId/attachments/:attachmentId`, replace flawed `userId !== req.params.userId` check with `idea.authorId === userId` (or topic admin), and verify `attachment.Ideas[0].id === req.params.ideaId`.
- [x] **Systematic BOLA Audit Across All Sub-Resources:**
  - Audit `routes/api/topic/attachments.js` and `routes/api/discussion.js` attachments/comments to ensure no other endpoints allow operating on foreign IDs via caller-controlled parent IDs.
  - Review public/unauthenticated attachment list endpoints to prevent unintended resource ID enumeration.
- [x] **Automated Regression & Security Tests:**
  - Write test cases verifying that user B cannot delete or modify user A's attachment by providing user B's topicId in the URL path.

---

## Phase 6 — Security Audit Remediation (Goal)

Source: Defensive security audit (`security_audit.md`) of `citizenos-api` (`development` @ `99ea63d7`). 34 verified findings grouped into prioritized remediation tasks.

### 6.1 P0 Critical: Authentication & SQL Injection
- [x] **SEC-01: Fix ID-Card Authentication Bypass (`routes/api/auth.js`, `services/user.js`, `routes/api/user.js`):** Require server-side Web-eID challenge-signature proof-of-possession (`nonce` + signature + cert chain + validity) before authenticating or linking an e-ID user; disallow unverified `req.body.unverifiedCertificate` / raw `headerCert` logins.
- [x] **SEC-02: Eliminate Dollar-Quoted SQL Injection (`services/activity.js`, `libs/cosActivities.js`):** Remove `injectReplacements` inside PostgreSQL `$$` (`AS $$` / `DO $$`) blocks, replace with standard parameterized queries/CTEs, remove `.replace(/\\/gi, '')`, and strictly validate `sourcePartnerId` as UUID.
- [x] **SEC-03: Fix Ideation SQL Injection & Unhandled JSON Parse (`services/ideation.js`, `routes/api/ideation/ideas.js`):** Enforce strict allowlists for `order` (`ASC`/`DESC`) and `orderBy` (remove `default` identifier interpolation), use numeric index replacement names in `demographicsFilter`, and safely `try/catch` `JSON.parse(req.query.demographics)`.
- [x] **SEC-04: Fix Unauthorized Private Topic Membership Escalation (`routes/api/topic/index.js`, `routes/api/vote.js`, `services/vote.js`):** Add `topicService.hasPermission(read, true)` to `PUT .../notificationsettings` (restricting `addUserAsMember` to accessible public topics), bind `topicId` + `voteId` in signed voting tokens, and verify `TopicVote` hierarchy on `/sign` and `/status`.
- [x] **SEC-05: Fix Account Takeover on Invited Users (`routes/api/auth.js`, `routes/api/invite.js`):** Require email verification or a cryptographic invite token before claiming an invited account in `POST /api/auth/signup` (never immediately set `emailIsVerified = true` + issue session cookie), and remove unauthenticated `emailIsVerified = true` mutation from `GET /api/invite/view`.

### 6.2 P0 Critical: Join Token Exposure & CORS
- [x] **SEC-06: Remove Secret `join.token` Leak from Public Listings (`routes/api/topic/index.js`, `routes/api/group/index.js`):** Stop returning `join.token` and `join.level` in public `GET /api/topics` and `GET /api/groups` responses (expose only to verified admins).
- [x] **SEC-07: Anchor CORS Origin Regexes & Harden Session Cookie (`config/default.json`, `app.js`):** Anchor all `api.cors.origin` patterns with strict scheme, domain boundary, and end anchors, and review `sameSite` cookie policy / CSRF protections.

### 6.3 P1 High: Access Control, BOLA & Data Leak Fixes
- [x] **SEC-08: Add Missing Auth & Visibility Checks (`routes/api/topic/index.js`, `routes/api/topic/members.js`, `routes/api/group/index.js`, `routes/api/group/members.js`):** Gate `/api/topics/:topicId/download`, `/inlinecomments`, `GET /api/groups/:groupId/members/users` (including `?include=invite`), `POST .../groups/:groupId/upload` (`hasPermission(admin)`), `GET /api/topics/:topicId/members/groups`, and `GET /api/groups/:groupId/members/topics` (also fix base-8 `parseInt`).
- [x] **SEC-09: Fix Internal Etherpad Permissions Precedence Bug (`routes/api/internal/topic.js`):** Fix `||`/`&&` operator precedence at line 67 so private topics in `voting`/`followUp`/`closed` never grant `read` access to non-members.
- [x] **SEC-10: Fix Systemic Cross-Resource BOLA / Confused Deputy (`routes/api/group/index.js`, `routes/api/ideation/*.js`, `services/ideation.js`, `routes/api/discussion.js`, `services/comments.js`):** Bind `groupId` on all `requests/topics/:requestId` endpoints; enforce full parent hierarchy (`topicId -> ideationId/discussionId -> ideaId/folderId/commentId/reportId`) across all ideation CSV export, read, folder, vote, favourite, and report endpoints; fix anonymous draft `updateIdea` ownership check.
- [x] **SEC-11: Fix Activity Feed SQL `OR` Precedence Data Leak (`services/activity.js`):** Parenthesize `WHERE` clauses (`filterSql` and `View` activity `OR` branches) in `topicActivitiesList` and sibling activity queries so filters never bypass `visibility` or `topicId`/`groupId`.
- [x] **SEC-15: Fix `checkPermissionsForGroups` & Revoked/Expired Invite Level Reuse (`routes/api/topic/members.js`, `routes/api/group/invites.js`, `routes/api/topic/invites.js`):** Fix inverted `Promise` args and missing level check on private groups in `checkPermissionsForGroups`; use `finalInvite.level` (and reject revoked/expired `inviteId`) in `/accept`; remove `allowPublic: true` from group invite creation.

### 6.4 P1 High: Cryptography, SSRF, Secrets, Rate Limiting & Dependencies
- [x] **SEC-12: Upgrade Password Hashing & Use Constant-Time Secret Comparison (`db/models/User.js`, `libs/passport/index.js`, `routes/api/auth.js`, `services/user.js`, `libs/crypto.js`, `libs/middleware/authApiKey.js`):** Migrate password hashing from unsalted SHA-256 to salted `scrypt`/`argon2id` (with transparent upgrade on login) and use `crypto.timingSafeEqual` for API keys/secrets.
- [x] **SEC-13: Mitigate DOCX Image SSRF & Fix Temp File Cleanup (`libs/cosHtmlToDocx.js`, `libs/cosSignature.js`):** Enforce host allowlist + post-DNS private/loopback IP blocking + timeout/size caps in `getImageFile`, and fix `fsExtra.removeAsync(_getTopicFileDir(topic.id))`.
- [x] **SEC-14: Purge Hardcoded Secrets & Test Issuers from Default Config (`config/default.json`):** Remove hardcoded OAuth `clientSecret`s, `authorizeToken`s, weak default `session.secret`, `TEST of` issuers/`test-estonian-tsl.xml`, HTTP OCSP/TSA fallbacks, and DB `rejectUnauthorized: false` from `config/default.json`; rotate exposed keys.
- [x] **SEC-16 & SEC-17: Repair Rate Limiting, Proxy Trust, e-ID `LIKE` Fallback & OAuth Account Linking (`app.js`, `libs/middleware/expressRateLimitInput.js`, `routes/api/auth.js`, `routes/api/group/invites.js`, `libs/passport/index.js`):** Fix empty `rateLimiter` `handler`, restrict `trust proxy`, add rate limits to reset/signup/e-ID/invites, replace `LIKE '%pid%'` and remove fallback login in `_getUserByPersonalId`, enable `FacebookStrategy` `enableProof: true`, and guard unverified email OAuth linking.
- [x] **SEC-18: Remediate Vulnerable NPM Dependencies (`package.json`, `package-lock.json`):** Upgrade critical/high dependencies (`proxy-addr`, `body-parser`, `axios`, `nodemailer`, `express-device`/`tmp`, `image-size`, `undersign`, etc.) and replace deprecated `request`-based dependency chains.

### 6.5 P2/P3 Medium & Low Hardening
- [x] **SEC-19 to SEC-25 (Medium Part 1):** Validate `redirectSuccess` against Open Redirect; strip leaked `email`/`sessionId` and secure `/userconnections` & `/signup`; lock `imageUrl` deletion to owned paths; remove/secure `/api/test` and fix reminder race; invalidate sessions on password change/reset and fix OpenID `idToken` TTL & partner `tokenId`; redact sensitive headers in `maskLogData`; add `helmet`, Redis session store, pagination `limitMax`, and upload empty-stream rejection.
- [x] **SEC-26 to SEC-34 (Medium Part 2 & Low):** Clone Etherpad options instead of mutating `config.services.etherpad.rootPath`; HTML-escape values in `cosSignature` BDOC templates; convert state-changing GET routes to POST and harden `partnerParser` origin matching; replace `Math.random()` with `crypto.randomInt`; hide 5xx `err.message` in prod; fix `routes/api/vote.js` & route error/transaction bugs (`forEach` return, missing `await`/response, `orderSql` typo); upgrade `aes-256-ctr` to `aes-256-gcm`; allowlist attachment `?download=true` proxy hosts; eliminate duplicate route module `require()(app)` calls and gate Swagger `/documentation`.

### 6.6 Security Verification & Regression Suite
- [x] **Automated Security Regression Tests & Lint:** Add Mocha regression tests covering every P0/P1 vulnerability class (e-ID PoP bypass, SQLi vectors, priv-esc, join token leaks, BOLA/IDOR, CORS, `cron.js`), and verify `npm run eslint` passes with 0 errors and all security tests pass.

---

## Tracking

| Phase | Tasks | Done |
|-------|-------|------|
| 1 — Foundation | 5 | 5 |
| 2 — Entity Services | 14 | 14 |
| 3 — Route Cleanup | 7 | 7 |
| 4 — Quality | 4 | 4 |
| 5 — Sync & Security Completion | 12 | 6 |
| 6 — Security Audit Remediation | 20 | 20 |
| **Total** | **62** | **56** |
