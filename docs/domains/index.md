# Domain Catalog & Bounded Context Map

`citizenos-api` is structured into **10 bounded domains** organized across three architectural tiers. Each domain owns a cohesive set of database tables, business rules, services, and HTTP route modules.

---

## 1. Domain Context Map

```mermaid
flowchart TB
    subgraph Tier1["Access & Identity Tier"]
        D1["1. Identity, Auth & Users"]
        D2["2. Access Control & Partner Federation"]
    end

    subgraph Tier2["Core Participation Tier"]
        D3["3. Topics & Collaborative Authoring"]
        D4["4. Groups & Organizational Membership"]
        D5["5. Ideation & Brainstorming"]
        D6["6. Discussions & Arguments"]
        D7["7. Voting, Delegations & Digital Signing"]
    end

    subgraph Tier3["Governance, Communications & Platform Tier"]
        D8["8. Moderation & Content Reporting"]
        D9["9. Activity Streams, Notifications & Email"]
        D10["10. Search, Media Storage & Platform Ops"]
    end

    D1 --> D2
    D3 --> D2
    D4 --> D2
    D5 --> D3
    D5 --> D2
    D6 --> D3
    D6 --> D2
    D7 --> D3
    D7 --> D5
    D7 --> D1

    D8 --> D2
    D8 --> D3
    D8 --> D5
    D8 --> D6

    D3 --> D9
    D4 --> D9
    D5 --> D9
    D6 --> D9
    D7 --> D9
    D8 --> D9
    D1 --> D9

    D3 --> D10
    D5 --> D10
    D6 --> D10
    D1 --> D10
```

---

## 2. Master Domain Matrix

| # | Domain | Bounded Responsibility | Route Modules (`routes/api/`) | Services (`services/`) | Primary Models (`db/models/`) | Guide |
|---|---|---|---|---|---|---|
| **1** | **Identity, Authentication & Users** | Local signup/login, password reset, Google/Facebook OAuth2, Smart-ID/Mobiil-ID/Web-eID login, user profiles, external identity links, session revocation | `auth.js`, `auth/index.js`, `auth/oauth.js`, `auth/eid.js`, `user.js`, `internal/users.js` | `auth.js`, `user.js` | `User`, `UserConnection`, `TokenRevocation` | [Identity & Access](identity-and-access.md) |
| **2** | **Access Control & Partner Federation** | Unified Topic/Group permission resolution, Partner OpenID Connect Implicit IdP, OAuth consent management, Partner topic mapping | `partner.js`, `auth/index.js` (`/openid/*`) | `permissions.js` | `Partner`, `UserConsent`, `Moderator` | [Identity & Access](identity-and-access.md) |
| **3** | **Topics & Collaborative Authoring** | Topic CRUD, lifecycle transitions, Etherpad-Lite pad sync & revision history, DOCX/HTML export, follow-up events, topic members, invites & join tokens | `topic.js`, `topic/index.js`, `topic/members.js`, `topic/invites.js`, `topic/events.js`, `topic/attachments.js`, `topic/preferences.js`, `internal/topic.js`, `invite.js` | `topic.js` | `Topic`, `TopicMemberUser`, `TopicMemberGroup`, `TopicInviteUser`, `TopicJoin`, `TopicEvent`, `TopicFavourite`, `TopicAttachment` | [Topics & Groups](topics-and-groups.md) |
| **4** | **Groups & Organizational Membership** | Group CRUD, hierarchy (`parentId`), group members & invites, join tokens, topic-group membership requests (`addTopicGroup` / `addGroupTopic`) | `group.js`, `group/index.js`, `group/members.js`, `group/invites.js` | `group.js` | `Group`, `GroupMemberUser`, `GroupInviteUser`, `GroupJoin`, `GroupFavourite`, `Request` | [Topics & Groups](topics-and-groups.md) |
| **5** | **Ideation & Brainstorming** | Ideation phases, anonymous (`sessionId`) & authenticated ideas, folders, custom demographics, idea upvoting, CSV export | `ideation.js`, `ideation/index.js`, `ideation/ideas.js`, `ideation/folders.js`, `ideation/votes.js`, `ideation/attachments.js` | `ideation.js` | `Ideation`, `TopicIdeation`, `Idea`, `Folder`, `FolderIdea`, `IdeaVote`, `IdeaFavourite`, `IdeaAttachment` | [Ideation & Discussion](ideation-and-discussion.md) |
| **6** | **Discussions & Arguments** | Discussion phases, typed arguments (`pro`, `con`, `poi`, `reply`), threaded replies, edit history, comment voting, shared comment attachment engine | `discussion.js`, `ideation/comments.js` | `discussion.js`, `comments.js` | `Discussion`, `TopicDiscussion`, `DiscussionComment`, `IdeaComment`, `Comment`, `CommentVote`, `CommentAttachment` | [Ideation & Discussion](ideation-and-discussion.md) |
| **7** | **Voting, Delegations & Digital Signing** | Soft & hard voting, liquid-democracy delegation chains, BDOC/ZIP container assembly, Smart-ID/Mobiil-ID/Web-eID signing, OCSP/TSA, reminder cron | `vote.js`, `vote/index.js`, `vote/delegations.js`, `vote/signing.js`, `internal/cron.js` | `vote.js` | `Vote`, `TopicVote`, `VoteOption`, `VoteList`, `VoteDelegation`, `VoteContainerFile`, `VoteUserContainer`, `Signature` | [Voting & Signing](voting-and-signing.md) |
| **8** | **Moderation & Content Reporting** | Reporting Topics, Ideas, and Comments; moderator review, restriction enforcement, author review requests, report resolution | `topic/reports.js`, `ideation/reports.js`, `discussion.js` (report routes) | `comments.js`, `ideation.js`, `permissions.js` | `Report`, `TopicReport`, `CommentReport`, `IdeaReport`, `Moderator` | [Moderation & Activities](moderation-and-activities.md) |
| **9** | **Activity Streams, Notifications & Email** | ActivityStreams 2.0 audit log with JSON Patch diffs, unread tracking, per-topic/group notification settings, Mustache email templates, newsletters | `activity.js`, `topic/preferences.js`, `internal/notification.js` | `activity.js`, `activityLog.js` | `Activity`, `UserNotificationSettings`, `UserNewsletter`, `user_activity_views` | [Moderation & Activities](moderation-and-activities.md) |
| **10** | **Search, Media Storage & Platform Ops** | Full-text search across topics/groups/users, S3/local file uploads, SSRF-guarded attachment downloads, Redis cache/limiters, stats, RSS news, CSP & help/feedback | `search.js`, `stats.js`, `news.js`, `internal/feedback.js`, `internal/report.js` | `search.js` | `Attachment` | [Platform & Integrations](platform-and-integrations.md) |

---

## 3. Shared Kernel & Cross-Cutting Engines

Several modules act as shared infrastructure consumed across multiple bounded domains:

1. **Permission Resolution Engine (`services/permissions.js`)** — Consolidates SQL permission checks (`_topicPermission`, `_groupPermission`, `_isModerator`) so Topic, Group, Discussion, Ideation, Vote, and Activity routes enforce identical access rules.
2. **Unified Comment Engine (`services/comments.js`)** — Powers comments, threaded replies, comment votes, comment reports, and comment attachments for both **Discussion** (`DiscussionComment`) and **Ideation** (`IdeaComment`).
3. **Activity & Transaction Logger (`services/activityLog.js` + `libs/cosActivities.js`)** — Standardizes Sequelize transaction wrapping (`withTransaction`) and emits ActivityStreams 2.0 events (`Add`, `Create`, `Update`, `Delete`, etc.) with JSON Patch diffs that feed `libs/notifications.js`.
4. **Media & Attachment Store (`Attachment` + `libs/cosUpload.js` + `libs/cosS3.js`)** — Shared attachment metadata and binary upload/download pipeline reused by Users, Groups, Topics, Ideas, and Comments.
5. **Cryptographic & e-ID Trust Kernel (`libs/crypto.js`, `libs/certTrust.js`, `libs/webEid.js`)** — Shared across Authentication (login/profile linking) and Voting (qualified BDOC ballot signing).
