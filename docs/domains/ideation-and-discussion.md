# Domain 5 & 6: Ideation & Discussions

This document covers the two collaborative deliberation domains attached to a Topic:
5. **Ideation & Brainstorming** (`routes/api/ideation/*`, `services/ideation.js`)
6. **Discussions & Arguments** (`routes/api/discussion.js`, `routes/api/ideation/comments.js`, `services/discussion.js`, `services/comments.js`)

---

## Domain 5: Ideation & Brainstorming

### Purpose & Boundaries
Manages structured idea-gathering phases (`Ideation`) attached to a `Topic` (`TopicIdeations`). Supports authenticated and optional anonymous submissions, draft/published workflows, thematic folders, customizable demographic metadata, idea upvoting, idea comments, attachments, and CSV export.

### Core Entities & Business Rules

| Entity | Key Fields & Enums | Rules |
|---|---|---|
| `Ideation` | `id`, `creatorId`, `question`, `deadline`, `disableReplies`, `allowAnonymous`, `template`, `demographicsConfig` (JSONB) | Created by Topic `admin`; required before transitioning a `Topic` into `Topic.STATUSES.ideation`. |
| `Idea` | `id`, `ideationId`, `authorId` (nullable), `sessionId` (encrypted anonymous ID), `statement` (max `2048`), `description`, `imageUrl`, `status` (`draft`, `published`), `demographics` (JSONB), `deletedById`, `deletedReasonType`, `deletedByReportId` | Anonymous drafts are owned via encrypted `sessionId`; `updateIdea` verifies caller owns either `authorId` or matching `sessionId`. `imageUrl` validates safe URL schemes via `libs/util.isValidImageUrl`. |
| `Folder` & `FolderIdea` | `id`, `ideationId`, `creatorId`, `name`, `description` | Organizes ideas into groups/themes within an ideation. |
| `IdeaVote` | `ideaId`, `creatorId`, `value` | Upvote/vote records on individual ideas (`IdeaVotes` table). |
| `IdeaFavourite` | `ideaId`, `userId` | User bookmarks for ideas. |
| `IdeaAttachment` | `ideaId`, `attachmentId`, `type` (`image`, `file`) | Links `Attachment` records to an idea. |

### Parent-Hierarchy Authorization (BOLA Prevention)
Every nested ideation and discussion operation enforces full hierarchy validation in `services/ideation.js` and `services/comments.js`:
- `verifyTopicIdeation(topicId, ideationId)` confirms `TopicIdeations` links `ideationId` to `topicId`.
- `verifyIdeaInTopic(topicId, ideationId, ideaId)` confirms the `Idea` belongs to `ideationId` under `topicId`.
- `verifyFolderInTopic(topicId, ideationId, folderId)` confirms the `Folder` belongs to `ideationId`.
- CSV exports (`GET .../ideations/:ideationId/download`) and `demographics` filters enforce strict `order`/`orderBy` allowlists and parameterized queries.

---

## Domain 6: Discussions & Arguments

### Purpose & Boundaries
Manages structured deliberation (`Discussion` via `TopicDiscussions`) and provides the **shared comment engine** (`services/comments.js`) consumed by both Discussions (`DiscussionComments`) and Ideation Ideas (`IdeaComments`).

### Core Entities & Business Rules

| Entity | Key Fields & Enums | Rules |
|---|---|---|
| `Discussion` | `id`, `creatorId`, `question`, `deadline` | Attached to a `Topic` via `TopicDiscussions`; required before transitioning a Topic to `Topic.STATUSES.inProgress`. |
| `Comment` | `id`, `type` (`pro`, `con`, `poi`, `reply`), `parentId`, `parentVersion`, `subject`, `text` (max `2048` per `TYPE_LENGTH_LIMIT`), `creatorId`, `edits` (keyed edit history), `deletedById`, `deletedReasonType`, `deletedReasonText`, `deletedByReportId` | Supports top-level typed arguments (`pro`/`con`/`poi`) and threaded `reply` nesting referencing `parentId` + `parentVersion`. |
| `CommentVote` | `commentId`, `creatorId`, `value` | Upvote/downvote tally on arguments and replies. |
| `CommentAttachment` | `commentId`, `attachmentId`, `type` (`image`, `file`) | Links uploaded files/images to comments; `PUT`/`DELETE` enforce `isCommentCreator()` plus parent attachment ownership verification. |

---

## Shared Ideation, Discussion & Comment Architecture

`Ideation` and `Discussion` both attach to `Topic` and converge on the unified `Comment`, `Attachment`, and `Report` engines. Ideas can also be promoted into `VoteOptions` (`VoteOption.ideaId`) when a Topic advances to voting:

```mermaid
erDiagram
    Topics ||--o{ TopicIdeations : "has phase"
    Ideations ||--o{ TopicIdeations : "attached to"
    Ideations ||--o{ Ideas : "contains"
    Ideations ||--o{ Folders : "organizes via"
    Folders ||--o{ FolderIdeas : "maps"
    Ideas ||--o{ FolderIdeas : "grouped in"
    Ideas ||--o{ IdeaVotes : "receives"
    Ideas ||--o{ IdeaComments : "has comments"
    Ideas ||--o{ IdeaAttachments : "has media"
    Ideas ||--o{ IdeaReports : "flagged by"
    Ideas ||--o{ VoteOptions : "promoted to"

    Topics ||--o{ TopicDiscussions : "has phase"
    Discussions ||--o{ TopicDiscussions : "attached to"
    Discussions ||--o{ DiscussionComments : "contains"

    Comments ||--o{ DiscussionComments : "discussion item"
    Comments ||--o{ IdeaComments : "idea item"
    Comments ||--o{ Comments : "replies via parentId"
    Comments ||--o{ CommentVotes : "voted via"
    Comments ||--o{ CommentAttachments : "has media"
    Comments ||--o{ CommentReports : "flagged by"
```

---

## Endpoint Reference

### Ideations, Ideas, Folders & Idea Comments (`routes/api/ideation/*`)

| Method | Path | Auth / Guard | Description |
|---|---|---|---|
| `POST` | `/api/users/:userId/topics/:topicId/ideations` | `hasPermission(admin)` | Create an Ideation phase on a Topic |
| `GET` | `/api/topics/:topicId/ideations/:ideationId`, `/api/users/:userId/topics/:topicId/ideations/:ideationId` | `hasPermission(read, true)` | Read Ideation metadata and configuration |
| `PUT` / `DELETE` | `/api/users/:userId/topics/:topicId/ideations/:ideationId` | `hasPermission(admin)` | Update or delete an Ideation phase |
| `GET` | `/api/topics/:topicId/ideations/:ideationId/participants`, `/api/users/:userId/.../participants` | `hasPermission(read, true)` | List Ideation participants |
| `GET` | `/api/users/:userId/topics/:topicId/ideations/:ideationId/download` | `hasPermission(read, true)` | Export Ideation ideas as CSV (`fast-csv`) |
| `POST` / `GET` / `PUT` / `DELETE` | `.../ideations/:ideationId/ideas`, `.../ideas/:ideaId` | `hasPermission` + hierarchy verification | Create, filter/paginate (with demographics), read, update, or delete Ideas |
| `POST` / `DELETE` | `.../ideations/:ideationId/ideas/:ideaId/favourite` | `hasPermission(read, true)` | Favourite or unfavourite an Idea |
| `GET` / `POST` | `.../ideations/:ideationId/ideas/:ideaId/votes` | `hasPermission(read, true)` | Read vote counts or cast/toggle an Idea vote |
| `POST` / `GET` / `PUT` / `DELETE` | `.../ideations/:ideationId/folders*` | `hasPermission(read / admin)` | Manage Folders and assign/remove Ideas (`folders/:folderId/ideas*`) |
| `GET` / `POST` / `PUT` / `DELETE` | `.../ideas/:ideaId/attachments*` | `hasPermission` + creator/admin check | Upload, link, update, or delete Idea attachments |
| `POST` / `GET` / `PUT` / `DELETE` | `.../ideas/:ideaId/comments*` | `hasPermission` / `isCommentCreator()` | Create, list, edit, delete, vote, and attach files to Idea comments |

### Discussions & Arguments (`routes/api/discussion.js`)

| Method | Path | Auth / Guard | Description |
|---|---|---|---|
| `POST` | `/api/users/:userId/topics/:topicId/discussions` | `hasPermission(admin)` | Create a Discussion phase on a Topic |
| `GET` | `/api/topics/:topicId/discussions/:discussionId`, `/api/users/:userId/.../discussions/:discussionId` | Visible / `hasPermission(read, true)` | Read Discussion details |
| `PUT` / `DELETE` | `/api/users/:userId/topics/:topicId/discussions/:discussionId` | `hasPermission(admin)` | Update or delete a Discussion |
| `GET` | `/api/topics/:topicId/discussions/:discussionId/participants`, `/api/users/:userId/.../participants` | Visible / `hasPermission(read, true)` | List Discussion participants |
| `POST` / `GET` / `PUT` / `DELETE` | `.../discussions/:discussionId/comments`, `.../comments/:commentId` | `hasPermission` / `isCommentCreator()` | Create, list, edit (tracked in `edits`), or delete arguments/replies |
| `GET` / `POST` | `.../discussions/:discussionId/comments/:commentId/votes` | `hasPermission(read, true)` | Read or cast votes on a comment |
| `GET` / `POST` / `PUT` / `DELETE` | `.../discussions/:discussionId/comments/:commentId/attachments*` | `hasPermission(read)` / `isCommentCreator()` | Upload (`attachments/upload`, `image/upload`), link, update, or delete comment attachments |
