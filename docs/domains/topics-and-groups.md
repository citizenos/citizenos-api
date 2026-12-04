# Domain 3 & 4: Topics, Collaborative Authoring & Groups

This document covers the two core organizational domains:
3. **Topics & Collaborative Authoring** (`routes/api/topic/*`, `routes/api/internal/topic.js`, `routes/api/invite.js`, `services/topic.js`, `libs/cosEtherpad.js`, `libs/cosHtmlToDocx.js`)
4. **Groups & Organizational Membership** (`routes/api/group/*`, `services/group.js`)

---

## Domain 3: Topics & Collaborative Authoring

### Purpose & Boundaries
Manages the lifecycle of civic participation **Topics** from initial draft through ideation, open discussion, voting, follow-up, and closure. Owns collaborative document synchronization with Etherpad-Lite, topic membership (direct users and inherited groups), invitations, join tokens, follow-up events, attachments, favourites, and user notification preferences.

### Core Entities & Business Rules

| Entity | Key Fields & Enums | Rules |
|---|---|---|
| `Topic` | `id`, `title` (max `1000`), `intro` (max `500`), `description`, `status` (`draft`, `ideation`, `inProgress`, `voting`, `followUp`, `closed`), `visibility` (`public`, `private`), `categories` (17 values, max 3), `padUrl`, `endsAt`, `hashtag`, `authorIds`, `memberCount`, `commentCount`, `lastActivityAt`, `sourcePartnerId`, `sourcePartnerObjectId` | `memberCount` is kept synchronized automatically by PostgreSQL triggers (`recalculate_topic_member_count`) across `TopicMemberUsers`, `TopicMemberGroups`, `GroupMemberUsers`, and `Groups`. |
| `TopicMemberUser` | `topicId`, `userId`, `level` (`none`, `read`, `edit`, `admin`) | Direct user membership overrides group-inherited permissions. |
| `TopicMemberGroup` | `topicId`, `groupId`, `level` (`none`, `read`, `edit`, `admin`) | Grants all members of a `Group` access to the `Topic` (except `draft` topics require `edit`+ group level). |
| `TopicInviteUser` | `id`, `topicId`, `userId`, `creatorId`, `level`, `expiresAt` | User invitation with explicit level; `/accept` enforces `finalInvite.level` and rejects expired/revoked invites. |
| `TopicJoin` | `topicId`, `token`, `level` | Secret shareable join link; `join.token` and `join.level` are omitted on public list endpoints and exposed only to verified admins. |
| `TopicEvent` | `id`, `topicId`, `subject`, `text` | Follow-up timeline updates published on a topic. |
| `TopicAttachment` | `topicId`, `attachmentId` | Links uploaded or cloud-linked files (`Attachment`) to a topic. |
| `TopicFavourite` | `topicId`, `userId` | Per-user bookmark flag. |

### Topic Lifecycle State Machine

`Topic.STATUSES` defines a strict progression (`services/topic.js`). Moving into `ideation`, `inProgress`, or `voting` requires the corresponding phase sub-entity (`Ideation`, `Discussion`, or `Vote`) to exist, and content editing in Etherpad is locked once voting starts.

```mermaid
stateDiagram-v2
    [*] --> draft: "POST /api/users/:userId/topics"
    draft --> ideation: "Requires Ideation (Etherpad editable)"
    draft --> inProgress: "Requires Discussion (Etherpad editable)"
    draft --> voting: "Requires Vote (locks Etherpad)"

    ideation --> inProgress: "Requires Discussion (Etherpad editable)"
    ideation --> voting: "Requires Vote (locks Etherpad)"

    inProgress --> voting: "Requires Vote (locks Etherpad)"
    inProgress --> followUp: "Follow-up phase (read-only pad)"
    inProgress --> closed: "Archive / complete"

    voting --> followUp: "Voting ended (read-only pad)"
    voting --> closed: "Archive / complete"

    followUp --> voting: "Special revert-to-voting allowed"
    followUp --> closed: "Topic completed (terminal)"
    closed --> [*]
```

### Etherpad-Lite Bi-Directional Integration

Each `Topic` maps 1:1 to an Etherpad pad (`padID === topicId`). Access control and content synchronization run over two internal endpoints protected by `X-API-KEY` (`authApiKey`):

```mermaid
sequenceDiagram
    actor User
    participant FE as "citizenos-fe-next"
    participant API as "citizenos-api"
    participant EP as "etherpad-lite (ep_auth_citizenos + ep_webhooks)"
    participant DB as "PostgreSQL"

    User->>FE: Open Topic Editor
    FE->>API: GET /api/users/:userId/topics/:topicId
    API->>API: cosEtherpad.getUserAccessUrl (1m JWT handover)
    API-->>FE: Topic + padUrl with auth token
    FE->>EP: Load Etherpad iframe
    EP->>API: GET /api/internal/topics/:topicId/permissions?userId=... (X-API-KEY)
    API->>DB: Resolve userLevel + topic status
    Note right of API: Public non-draft -> read; non-editable status -> capped at read
    API->>EP: cosEtherpad.ensureTopicPad (recreates pad from Topic.description if missing)
    API-->>EP: { level, isPublic, status }
    User->>EP: Edit collaborative document
    EP->>API: POST /api/internal/notifications/pads/update (X-API-KEY, pads[topicId])
    API->>EP: Fetch HEAD HTML (getHTML) & pad authors
    API->>DB: syncTopicWithPad (update Topic.title, description, authorIds + Activity)
```

Additional Topic authoring features:
- **Revisions & Revert**: `POST /api/users/self/topics/:topicId/revert` restores an earlier Etherpad revision.
- **Inline Comments**: `GET /api/users/:userId/topics/:topicId/inlinecomments` fetches Etherpad inline comments and replies.
- **Document Export**: `GET /api/topics/:topicId/download` and `GET /api/users/:userId/topics/:topicId/download` export formatted `.docx` via `libs/cosHtmlToDocx.js` (with SSRF-validated image fetching) or `.zip` packages.
- **Duplicate**: `POST /api/users/:userId/topics/:topicId/duplicate` clones a topic and copies its Etherpad pad (`cosEtherpad.createPadCopy`).

---

## Domain 4: Groups & Organizational Membership

### Purpose & Boundaries
Manages **Groups** (`Groups`), hierarchical group membership (`GroupMemberUsers`), group invitations (`GroupInviteUsers`), shareable join tokens (`GroupJoins`), favourites (`GroupFavourites`), and the cross-domain **Request** workflow (`Requests`) connecting Groups and Topics.

### Core Entities & Business Rules

| Entity | Key Fields & Enums | Rules |
|---|---|---|
| `Group` | `id`, `parentId`, `name`, `creatorId`, `visibility` (`public`, `private`), `sourcePartnerId`, `imageUrl`, `country`, `language`, `rules`, `contact`, `description` | `public` groups are readable by anyone; `private` groups require `GroupMemberUser` membership. |
| `GroupMemberUser` | `groupId`, `userId`, `level` (`read`, `admin`) | Admins can manage members, invites, group settings, and approve/reject Topic-Group requests. |
| `GroupInviteUser` | `id`, `groupId`, `userId`, `creatorId`, `level`, `expiresAt` | Invite-only onboarding; `POST .../invites/users` is rate-limited (`rateLimiter(50)`). |
| `GroupJoin` | `groupId`, `token`, `level` | Shareable token join link; token hidden on public group listings. |
| `Request` | `id`, `creatorId`, `actorId`, `topicId`, `groupId`, `level` (`none`, `read`, `edit`, `admin`), `type` (`addTopicGroup`, `addGroupTopic`, `userTopic`, `userGroup`), `text`, `acceptedAt`, `rejectedAt` | Coordinates requests to link a Topic to a Group (`requests/topics`), supporting both authenticated admin approval (`POST`) and restricted-use JWT links (`GET` with `authTokenRestrictedUse`). |

### Group-Topic Membership & Request Flow

```mermaid
flowchart LR
    User["User"] -->|"GroupMemberUser (read / admin)"| Group["Group"]
    Group -->|"TopicMemberGroup (none / read / edit / admin)"| Topic["Topic"]
    User -->|"TopicMemberUser (direct override)"| Topic
    Group -.->|"Request (addTopicGroup / addGroupTopic)"| Topic
    Topic -->|"PG Trigger: recalculate_topic_member_count"| Count["Topic.memberCount"]
```

---

## Endpoint Reference

### Topics (`routes/api/topic/index.js`, `members.js`, `invites.js`, `events.js`, `attachments.js`, `preferences.js`)

| Method | Path | Auth / Guard | Description |
|---|---|---|---|
| `POST` | `/api/users/:userId/topics` | `loginCheck(['partner'])`, `partnerParser` | Create a new Topic + Etherpad pad |
| `GET` | `/api/topics`, `/api/users/:userId/topics` | Public / `loginCheck(['partner'])` | List public or user-accessible Topics (join tokens stripped for non-admins) |
| `GET` | `/api/users/:userId/topics/count` | `loginCheck(['partner'])` | Count user's Topics grouped by status |
| `GET` | `/api/topics/:topicId`, `/api/users/:userId/topics/:topicId` | Visibility / `hasPermission(read, true)` | Read Topic details + Etherpad handover URL |
| `PUT` / `PATCH` | `/api/users/:userId/topics/:topicId` | `hasPermission(edit, null, [draft, ideation, inProgress, voting, followUp])` | Update Topic metadata, status, categories, or content |
| `DELETE` | `/api/users/:userId/topics/:topicId` | `hasPermission(admin)` | Soft-delete Topic |
| `POST` | `/api/users/:userId/topics/:topicId/duplicate` | `hasPermission(admin)` | Duplicate Topic and Etherpad pad |
| `GET` | `/api/users/self/topics/:topicId/description` | `hasPermission(edit)` | Fetch raw Etherpad HTML description |
| `POST` | `/api/users/self/topics/:topicId/revert` | `hasPermission(edit)` | Revert Etherpad pad to a target revision |
| `GET` | `/api/topics/:topicId/download`, `/api/users/:userId/topics/:topicId/download` | Public / `hasPermission(read, true)` | Export Topic content (DOCX / ZIP) |
| `GET` | `/api/users/:userId/topics/:topicId/inlinecomments` | `hasPermission(read, true)` | Fetch Etherpad inline comments |
| `POST` | `/api/users/:userId/topics/:topicId/upload` | `hasPermission(edit)` | Upload Topic header image |
| `PUT` | `/api/users/:userId/topics/:topicId/join` & `.../join/:token` | `hasPermission(admin)` | Update join token or default join level |
| `GET` / `POST` | `/api/topics/join/:token`, `/api/users/:userId/topics/:topicId/join` | Public / `loginCheck()` | Inspect or redeem a Topic join token |
| `GET` / `POST` / `PUT` / `DELETE` | `/api/users/:userId/topics/:topicId/members/*` | `hasPermission(read / admin)` | List, add, update level, or remove user & group members |
| `POST` / `GET` / `PUT` / `DELETE` | `/api/users/:userId/topics/:topicId/invites/users*` | `loginCheck()`, `hasPermission` | Create, view, update, cancel, or `/accept` user invites |
| `POST` / `GET` / `PUT` / `DELETE` | `/api/topics/:topicId/events*`, `/api/users/:userId/topics/:topicId/events*` | `hasPermission(read / admin)` | Manage follow-up `TopicEvent` entries |
| `GET` / `POST` / `PUT` / `DELETE` | `/api/topics/:topicId/attachments*`, `/api/users/:userId/topics/:topicId/attachments*` | `hasPermission(read / edit)` | Upload, link, update, download, or delete Topic attachments |
| `GET` | `/api/topics/:topicId/mentions`, `/api/users/:userId/topics/:topicId/mentions` | `hasPermission(read, true)` | Autocomplete `@` mentions for Topic participants |
| `POST` / `DELETE` | `/api/users/:userId/topics/:topicId/favourite` | `loginCheck(['partner'])` | Favourite or unfavourite a Topic |
| `GET` / `PUT` / `DELETE` | `/api/users/:userId/topics/:topicId/notificationsettings`, `/api/users/:userId/notificationsettings/topics` | `loginCheck(['partner'])` | Manage per-topic notification preferences (requires `hasPermission(read, true)` on PUT) |

### Groups & Internal/Email Links (`routes/api/group/*`, `routes/api/internal/topic.js`, `routes/api/invite.js`)

| Method | Path | Auth / Guard | Description |
|---|---|---|---|
| `POST` | `/api/users/:userId/groups` | `loginCheck(['partner'])` | Create a Group |
| `GET` | `/api/groups`, `/api/users/:userId/groups` | Public / `loginCheck(['partner'])` | List public or user's Groups |
| `GET` | `/api/groups/:groupId`, `/api/users/:userId/groups/:groupId` | Public / `hasGroupPermission(read, true)` | Read Group details |
| `PUT` / `DELETE` | `/api/users/:userId/groups/:groupId` | `hasGroupPermission(admin)` | Update or soft-delete Group |
| `POST` | `/api/users/:userId/groups/:groupId/upload` | `hasGroupPermission(admin)` | Upload Group avatar image |
| `GET` | `/api/groups/:groupId/members/topics`, `/api/users/:userId/groups/:groupId/members/topics` | `hasGroupPermission(read, true)` | List Topics accessible to the Group |
| `GET` / `PUT` / `DELETE` | `/api/groups/:groupId/members/users*`, `/api/users/:userId/groups/:groupId/members/users*` | `hasGroupPermission(read / admin)` | List, update level, or remove Group members |
| `PUT` / `GET` / `POST` | `/api/users/:userId/groups/:groupId/join*`, `/api/groups/join/:token` | `hasGroupPermission(admin)` / `loginCheck()` | Manage or redeem Group join tokens |
| `POST` / `GET` / `PUT` / `DELETE` | `/api/users/:userId/groups/:groupId/invites/users*` | `loginCheck()`, `rateLimiter(50)` | Manage and `/accept` Group user invites |
| `POST` / `DELETE` | `/api/users/:userId/groups/:groupId/favourite` | `loginCheck(['partner'])` | Favourite or unfavourite a Group |
| `POST` / `GET` / `PUT` / `DELETE` | `/api/users/:userId/groups/:groupId/requests/topics*` | `hasGroupPermission(admin)` / `authTokenRestrictedUse` | Create, manage, `/accept`, or `/reject` Group-Topic requests (bound to `groupId`) |
| `GET` | `/api/internal/topics/:topicId/permissions` | `authApiKey` | Etherpad permission check & self-healing pad recreation |
| `POST` | `/api/internal/notifications/pads/update` | `authApiKey` | Etherpad webhook syncing pad HTML & authors back to `Topic` |
| `GET` | `/api/invite/view` | Public (email proxy) | Redirects email invite recipients to FE topic/group or login page |
