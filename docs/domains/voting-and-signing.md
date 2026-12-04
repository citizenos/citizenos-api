# Domain 7: Voting, Delegations & Digital Signing

**Voting, Delegations & Digital Signing** (`routes/api/vote/*`, `routes/api/internal/cron.js`, `services/vote.js`, `libs/cosSignature.js`, `libs/bdoc.js`, `libs/certTrust.js`) is the cryptographic decision-making domain of CitizenOS. It supports both authenticated ("soft") voting and Estonian qualified digital-signature ("hard") voting into BDOC containers, liquid-democracy delegation chains, final container archival, and automated vote reminders.

---

## Purpose & Boundaries
- Owns `Vote` creation, configuration (`regular`/`multiple`, `minChoices`/`maxChoices`, `soft`/`hard`, `autoClose`, `endsAt`, `reminderTime`), ballot casting, vote delegations, digital signature container generation, result tallying, and reminder scheduling.
- Bridges from **Ideation** (`VoteOption.ideaId`) and requires **Topic** `status === 'voting'` to accept ballots.

---

## Core Entities & Business Rules

| Entity | Key Fields & Enums | Rules |
|---|---|---|
| `Vote` | `id`, `minChoices`, `maxChoices`, `delegationIsAllowed`, `endsAt`, `description` (max 255), `type` (`regular`, `multiple`), `authType` (`soft`, `hard`), `autoClose` (`allMembersVoted`), `reminderTime`, `reminderSent` | Attached to a `Topic` via `TopicVotes`. Soft votes require login; hard votes allow unauthenticated public-topic voters if they digitally sign with an Estonian e-ID. |
| `VoteOption` | `id`, `voteId`, `value`, `ideaId` | Selectable ballot option; optionally references an `Idea`. |
| `VoteList` | `voteId`, `userId`, `optionId`, `optionGroupId`, `userHash` | Records cast choices; `userHash` protects voter privacy while guaranteeing one ballot per user. |
| `VoteDelegation` | `voteId`, `toUserId`, `byUserId` | Liquid-democracy delegation scoped to a single `Vote`. Overridden if the delegating user later casts a direct vote. |
| `VoteContainerFile` | `id`, `voteId`, `fileName`, `mimeType`, `content`, `hash` | Shared base files packaged inside every voter's BDOC container (topic HTML/description, ballot metadata, option definitions). |
| `VoteUserContainer` | `userId`, `voteId`, `container` (binary BDOC), `PID` | Individual voter's signed BDOC (`application/vnd.etsi.asic-e+zip`). |
| `Signature` | `id`, `data` | Stored cryptographic signature metadata for verification and final container assembly. |

---

## Hard Digital Signing Vote Flow

Hard voting supports **ID-card** (`idCard`), **Mobiil-ID** (`mid`), and **Smart-ID** (`smartId`). Every signed vote token is bound to both `topicId` and `voteId`, and `TopicVote` hierarchy is verified on `/sign` and `/status`.

```mermaid
sequenceDiagram
    actor Voter
    participant API as "routes/api/vote/signing.js"
    participant VoteSvc as "services/vote.js"
    participant SigLib as "cosSignature + bdoc + certTrust"
    participant EID as "Smart-ID / Mobiil-ID / Web-eID + OCSP/TSA"
    participant DB as "PostgreSQL"

    Voter->>API: POST .../votes/:voteId (options, signingMethod, pid/phone/certificate)
    API->>VoteSvc: handleTopicVotePreconditions -> handleTopicVoteHard
    VoteSvc->>SigLib: ensureVoteBaseFiles + prepareSigningContainer
    SigLib->>EID: Start Smart-ID / Mobiil-ID session or generate ID-card digest
    EID-->>VoteSvc: ChallengeID / digest + signing token (JWT bound to topicId & voteId)
    VoteSvc-->>Voter: 200 OK { token, challengeID / digest }

    alt ID-card (client-side signature)
        Voter->>API: POST .../votes/:voteId/sign (token, signatureValue)
        API->>VoteSvc: handleTopicVoteSign
    else Smart-ID / Mobiil-ID (polling)
        Voter->>API: GET .../votes/:voteId/status?token=...
        API->>VoteSvc: handleTopicVoteStatus
    end

    VoteSvc->>SigLib: Finalize BDOC + OCSP timemark / TSA timestamp
    SigLib-->>VoteSvc: Signed BDOC buffer
    VoteSvc->>DB: Save VoteUserContainer + VoteList + Activity
    VoteSvc-->>Voter: 200 OK (with restricted-use download token for user BDOC)
```

### Final Containers & Send-to-Parliament

Once a vote has ended (or via authorized download tokens):
- `GET .../downloads/bdocs/user` streams the individual voter's `vote.bdoc` (`authTokenRestrictedUse`).
- `GET .../downloads/bdocs/final` generates/streams the combined final BDOC (`cosSignature.getFinalBdoc`).
- `GET .../downloads/zip/final` packages the topic document, vote results, and signed containers into a ZIP archive (`cosSignature.getFinalZip`, using native `7z` / `archiver`).
- When configured (`features.sendToParliament`), reaching `voteCountMin` can dispatch the signed container to Parliament via `emailLib.sendToParliament`.

---

## Liquid Democracy Vote Delegation

Delegations are enabled per vote when `vote.delegationIsAllowed === true` and `vote.endsAt` has not passed:

```mermaid
flowchart TD
    Req["POST .../votes/:voteId/delegations (byUserId -> toUserId)"] --> SelfCheck{"byUserId === toUserId?"}
    SelfCheck -->|"Yes"| Err1["400 Cannot delegate to self"]
    SelfCheck -->|"No"| AccessCheck{"toUserId has Topic read permission?"}
    AccessCheck -->|"No"| Err2["400 Delegate lacks Topic access"]
    AccessCheck -->|"Yes"| VoteCheck{"Vote active & delegationIsAllowed?"}
    VoteCheck -->|"No"| Err3["400 / 404 Rejected"]
    VoteCheck -->|"Yes"| CTE["PostgreSQL WITH RECURSIVE delegation_chains"]
    CTE --> CycleCheck{"Cycle back to byUserId detected?"}
    CycleCheck -->|"Yes"| Err4["400 Circular delegation rejected"]
    CycleCheck -->|"No"| Save["Upsert VoteDelegation + Activity"]
```

During tallying (`voteService.getVoteResults`), direct votes cast by a user override any outgoing delegation, and transitive delegation weights roll up to the terminal voter.

---

## Scheduled Vote Reminder Cron (`routes/api/internal/cron.js`)

A `node-cron` job runs every minute (`* * * * *`) and is registered in `app.get('cronTasks')` for clean shutdown in `bin/www`:
1. Guarded by an in-process `isRunning` mutex to prevent overlapping ticks.
2. Queries open `Votes` where `reminderTime <= NOW()`, `reminderSent IS NULL`, and `endsAt > NOW()` (or `endsAt IS NULL`).
3. Atomically claims each vote with `Vote.update({ reminderSent: NOW() }, { where: { id, reminderSent: null } })` so concurrent workers never duplicate reminders.
4. Queries topic members (`TopicMemberUsers` + `TopicMemberGroups` excluding users already in `VoteLists`) and dispatches `emailLib.sendVoteReminder`.

---

## Endpoint Reference

### Vote Management (`routes/api/vote/index.js`)

| Method | Path | Auth / Guard | Description |
|---|---|---|---|
| `POST` | `/api/users/:userId/topics/:topicId/votes` | `loginCheck(['partner'])`, `hasPermission(admin)` | Create a Vote and its `VoteOptions` |
| `GET` | `/api/users/:userId/topics/:topicId/votes/:voteId` | `loginCheck(['partner'])`, `hasPermission(read, true)` | Read Vote details, user's cast options, delegation, and results |
| `GET` | `/api/topics/:topicId/votes/:voteId` | `hasVisibility(public)` | Read public Vote details and results |
| `PUT` | `/api/users/:userId/topics/:topicId/votes/:voteId` | `loginCheck(['partner'])`, `hasPermission(admin)` | Update Vote settings (deadline, reminders, autoClose) |

### Voting, Digital Signing & Container Downloads (`routes/api/vote/signing.js`)

| Method | Path | Auth / Guard | Description |
|---|---|---|---|
| `POST` | `/api/users/:userId/topics/:topicId/votes/:voteId` | `loginCheck(['partner'])`, `hasPermission(read, true, [voting])` | Cast soft vote or initialize hard e-ID signing |
| `POST` | `/api/topics/:topicId/votes/:voteId` | Public topic in `voting` status | Initialize unauthenticated hard e-ID signing (soft voting rejected) |
| `POST` | `/api/users/:userId/topics/:topicId/votes/:voteId/sign`, `/api/topics/:topicId/votes/:voteId/sign` | `hasPermission` / token bound to `topicId` + `voteId` | Submit client-side ID-card signature to finalize BDOC |
| `GET` | `/api/users/:userId/topics/:topicId/votes/:voteId/status`, `/api/topics/:topicId/votes/:voteId/status` | `hasPermission` / token bound to `topicId` + `voteId` | Poll Smart-ID / Mobiil-ID signing status and finalize BDOC |
| `GET` | `.../votes/:voteId/downloads/bdocs/user` | `authTokenRestrictedUse` | Download voter's signed `vote.bdoc` |
| `GET` | `.../votes/:voteId/downloads/bdocs/final` | `authTokenRestrictedUse` | Download final combined BDOC container |
| `GET` | `.../votes/:voteId/downloads/zip/final` | `authTokenRestrictedUse` | Download final ZIP container |

### Delegations (`routes/api/vote/delegations.js`)

| Method | Path | Auth / Guard | Description |
|---|---|---|---|
| `POST` | `/api/users/:userId/topics/:topicId/votes/:voteId/delegations` | `loginCheck(['partner'])`, `hasPermission(read, true)` | Delegate vote to another Topic member (cycle-checked) |
| `DELETE` | `/api/users/:userId/topics/:topicId/votes/:voteId/delegations` | `loginCheck(['partner'])`, `hasPermission(read, true)` | Revoke active vote delegation |
