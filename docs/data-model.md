# Data Model & Entity-Relationship Architecture

`citizenos-api` persists state in **PostgreSQL 15** via **Sequelize 6** (`db/models/index.js`), spanning **55 tables** in `public.*`.

---

## 1. ORM Conventions & Model Loading

`db/models/index.js` initializes Sequelize from `config.db.url` / `config.db.options`, sets `pg.defaults.parseInt8 = true` (so `COUNT(*)` returns numeric JS values), and auto-loads every `.js` file in `db/models/` **except** `index.js` and `_*.js` abstract base definitions (`_GroupInvite`, `_GroupMember`, `_Invite`, `_TopicInvite`, `_TopicMember`).

Key global conventions:
- **Paranoid soft deletes**: All domain models use `paranoid: true` (`deletedAt` column) and `timestamps: true` (`createdAt`, `updatedAt`).
- **Whitelisted serialization**: Every model overrides `prototype.toJSON()` with an explicit property whitelist so sensitive attributes (`password`, `passwordResetCode`, `sessionId`, `creatorIp`) are never leaked.
- **Input sanitization**: `beforeValidate` hooks (`libs/sequelize/hooks.js`) trim strings and normalize hashtags.

---

## 2. Complete Table Inventory (55 Tables by Domain)

| Owning Domain | Tables in `public.*` |
|---|---|
| **1. Identity, Auth & Users** | `Users`, `UserConnections`, `TokenRevocations` |
| **2. Access Control & Partners** | `Partners`, `UserConsents`, `Moderators` |
| **3. Topics & Authoring** | `Topics`, `TopicMemberUsers`, `TopicMemberGroups`, `TopicInviteUsers`, `TopicJoins`, `TopicEvents`, `TopicFavourites`, `TopicAttachments`, `TopicPins` |
| **4. Groups & Requests** | `Groups`, `GroupMemberUsers`, `GroupInviteUsers`, `GroupJoins`, `GroupFavourites`, `Requests` |
| **5. Ideation & Brainstorming** | `Ideations`, `TopicIdeations`, `Ideas`, `Folders`, `FolderIdeas`, `IdeaVotes`, `IdeaFavourites`, `IdeaAttachments` |
| **6. Discussions & Comments** | `Discussions`, `TopicDiscussions`, `DiscussionComments`, `IdeaComments`, `Comments`, `CommentVotes`, `CommentAttachments` |
| **7. Voting & Digital Signing** | `Votes`, `TopicVotes`, `VoteOptions`, `VoteLists`, `VoteDelegations`, `VoteContainerFiles`, `VoteUserContainers`, `Signatures` |
| **8. Moderation & Reporting** | `Reports`, `TopicReports`, `CommentReports`, `IdeaReports` |
| **9. Activities & Notifications** | `Activities`, `UserNotificationSettings`, `UserNewsletters`, `user_activity_views` |
| **10. Shared Storage & Infra** | `Attachments`, `SequelizeMeta`, `store` (Etherpad `ueberdb`) |

---

## 3. Entity-Relationship Diagrams

### 3.1 Identity, Partners, Groups, Topics & Access Control

```mermaid
erDiagram
    Users ||--o{ UserConnections : "links identity"
    Users ||--o{ UserConsents : "grants consent"
    Partners ||--o{ UserConsents : "receives consent"
    Users ||--o{ Moderators : "acts as"
    Partners ||--o{ Moderators : "scoped to"

    Users ||--o{ Groups : "creates"
    Groups ||--o{ GroupMemberUsers : "has members"
    Users ||--o{ GroupMemberUsers : "belongs to"
    Groups ||--o{ GroupInviteUsers : "invites"
    Groups ||--o{ GroupJoins : "join token"
    Groups ||--o{ GroupFavourites : "bookmarked"

    Users ||--o{ Topics : "creates"
    Partners ||--o{ Topics : "sourcePartnerId"
    Topics ||--o{ TopicMemberUsers : "direct access"
    Users ||--o{ TopicMemberUsers : "member of"
    Topics ||--o{ TopicMemberGroups : "group access"
    Groups ||--o{ TopicMemberGroups : "inherits access"
    Topics ||--o{ TopicInviteUsers : "invites"
    Topics ||--o{ TopicJoins : "join token"
    Topics ||--o{ TopicFavourites : "bookmarked"
    Topics ||--o{ TopicPins : "pinned"

    Topics ||--o{ Requests : "target topic"
    Groups ||--o{ Requests : "target group"
    Users ||--o{ Requests : "creator / actor"
```

### 3.2 Participation Phases (Ideation, Discussion & Voting)

```mermaid
erDiagram
    Topics ||--o{ TopicIdeations : "links"
    Ideations ||--o{ TopicIdeations : "phase"
    Ideations ||--o{ Ideas : "contains"
    Ideations ||--o{ Folders : "organizes"
    Folders ||--o{ FolderIdeas : "maps"
    Ideas ||--o{ FolderIdeas : "grouped"
    Ideas ||--o{ IdeaVotes : "upvoted"
    Ideas ||--o{ IdeaFavourites : "bookmarked"

    Topics ||--o{ TopicDiscussions : "links"
    Discussions ||--o{ TopicDiscussions : "phase"
    Discussions ||--o{ DiscussionComments : "contains"
    Ideas ||--o{ IdeaComments : "contains"
    Comments ||--o{ DiscussionComments : "discussion arg"
    Comments ||--o{ IdeaComments : "idea comment"
    Comments ||--o{ Comments : "parentId reply"
    Comments ||--o{ CommentVotes : "voted"

    Topics ||--o{ TopicVotes : "links"
    Votes ||--o{ TopicVotes : "phase"
    Votes ||--o{ VoteOptions : "defines"
    Ideas ||--o{ VoteOptions : "optional ideaId"
    Votes ||--o{ VoteLists : "records ballot"
    VoteOptions ||--o{ VoteLists : "selected"
    Votes ||--o{ VoteDelegations : "delegates"
    Votes ||--o{ VoteContainerFiles : "base BDOC files"
    Votes ||--o{ VoteUserContainers : "signed BDOC"
```

### 3.3 Moderation, Attachments, Events & Activity Feeds

```mermaid
erDiagram
    Topics ||--o{ TopicEvents : "follow-up timeline"
    Topics ||--o{ TopicReports : "reported"
    Reports ||--o{ CommentReports : "comment flag"
    Comments ||--o{ CommentReports : "flagged"
    Reports ||--o{ IdeaReports : "idea flag"
    Ideas ||--o{ IdeaReports : "flagged"

    Attachments ||--o{ TopicAttachments : "topic file"
    Topics ||--o{ TopicAttachments : "has file"
    Attachments ||--o{ IdeaAttachments : "idea file"
    Ideas ||--o{ IdeaAttachments : "has file"
    Attachments ||--o{ CommentAttachments : "comment file"
    Comments ||--o{ CommentAttachments : "has file"

    Users ||--o{ UserNotificationSettings : "preferences"
    Topics ||--o{ UserNotificationSettings : "topic scope"
    Groups ||--o{ UserNotificationSettings : "group scope"
    Users ||--o{ UserNewsletters : "subscriptions"
    Users ||--o{ user_activity_views : "read cursor"
```

---

## 4. PostgreSQL Functions & Triggers (`db/config/database.sql`)

| Object Name | Type | Attached Table(s) / Purpose |
|---|---|---|
| `recalculate_topic_member_count(p_topic_id uuid)` | Function | Computes deduplicated user count across direct `TopicMemberUsers` and active `TopicMemberGroups` -> `GroupMemberUsers` and updates `"Topics"."memberCount"`. |
| `trg_sync_topic_member_count_by_topic()` | Trigger Fn | `trg_topic_member_users_member_count` (`TopicMemberUsers`), `trg_topic_member_groups_member_count` (`TopicMemberGroups`). |
| `trg_sync_topic_member_count_by_group()` | Trigger Fn | `trg_group_member_users_member_count` (`GroupMemberUsers`), `trg_groups_member_count` (`Groups`). |
| `get_user_accessible_topics(user_id uuid)` | Function | Returns `("topicId", "accessLevel")` accessible to a user. |
| `get_user_accessible_groups(user_id uuid)` | Function | Returns `("groupId")` accessible to a user. |
| `refresh_user_access_mvs()` / `refresh_user_access_mvs_trigger()` | Function / Trigger Fn | Refreshes access materialized views when memberships change. |
| `refresh_user_activities_summary()` | Trigger Fn | Maintains activity summary read state. |
| `ueberdb_insert_or_update(varchar, text)` | Function | Upsert helper used by Etherpad's `ueberdb` adapter into the `store` table. |

---

## 5. Schema & Migration Workflow

```sh
# Create database from baseline SQL schema (requires DATABASE_URL)
npm run dbcreate

# Check pending / applied Sequelize migrations
npm run dbstatus

# Apply pending migrations
npm run dbmigrate

# Undo the most recent migration
npm run dbrollback

# Refresh db/config/database.sql from live PostgreSQL schema
npm run dbdump
```
