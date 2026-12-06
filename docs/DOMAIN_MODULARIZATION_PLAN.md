# `citizenos-api` domeenipõhise jaotuse ja skaleerimise plaan

> **Staatus:** Planeeritud (alusdokument tulevaseks refaktoreerimiseks)
> **Ulatus:** `citizenos-api/` (Node.js / Express 5 / Sequelize 6 / PostgreSQL 15 / Redis 7)
> **Eesmärk:** Luua koodi- ja andmebaasitasemel selged domeenipiirid (*Modular Monolith*), vähendada ristsõltuvusi ning võimaldada komponentide (nt `user`/`identity`, `topic`, `ideation`, `comments`, `votes`, taustatööd) järkjärgulist eraldamist ja sõltumatut skaleerimist ilma olemasolevat REST API lepingut rikkumata.

---

## 1. Eesmärk ja strateegiline lähenemine

`citizenos-api` on juba läbinud olulise eeltöö (suurte marsruudifailide tükeldamine alamkaustadesse ja äriloogika koondamine `services/*.js` kihti), kuid praegu on domeenid läbi põimunud nii kooditasemel (`app.get('models')`, ristsõltuvad teenused, `app.set/get` Service Locator) kui ka andmebaasitasemel (ühised tabelid, võõrvõtmed, PostgreSQL triggerid). Lisaks on kõik avalikud REST URL-id hierarhilised (`/api/users/:userId/topics/:topicId/votes/:voteId`, `.../ideations/:ideationId/...`).

### 3-astmeline skaleerimisstrateegia (sama koodibaasi pealt)

1. **Tase 1 — Range Modular Monolith (ühine protsess):**
   - Selged kaustapiirid (`src/domains/<domeen>/`), mida jõustatakse ESLint-i impordireeglitega.
   - Iga domeen suhtleb teiste domeenidega **ainult** nende avaliku lepingu (`public.js`) või domeenisündmuste (*EventBus + Transactional Outbox*) kaudu.
   - Ühtegi avalikku REST URL-i ega JSON-vastuse kuju ei muudeta (`citizenos-fe-next` ja olemasolevad kliendid jäävad 100% ühilduvaks).
2. **Tase 2 — Rollipõhine horisontaalne skaleerimine (`ENABLED_DOMAINS` + eraldi `worker`):**
   - Sama Docker image käivitatakse keskkonnamuutuja abil erinevate teenuserollidena (nt `votes` + allkirjastamine eraldi pod'ides valimiste tippkoormusel; `queries` suunatud PostgreSQL read-replicale).
   - Taustatööd (`cron`, e-kirjad, teavitused, uudiskirjad, raske BDOC/ZIP genereerimine) liiguvad eraldi `bin/worker.js` protsessi.
   - Reverse proxy (Nginx / Kubernetes Ingress) suunab URL-i mustrite alusel liikluse sobivale teenusegrupile.
3. **Tase 3 — Füüsiline teenuse ja andmebaasi eraldamine (vajaduspõhine):**
   - Kui mõni domeen (tõenäoliselt esimesena `activity` logid või `votes`) jõuab ühe PostgreSQL-i kirjutuslaeni, saab selle tõsta eraldi andmebaasi ja teenuseks, vahetades välja ainult `public.js` adapteri (in-process kutse -> HTTP/gRPC) ja event-transpordi.

---

## 2. Sihtjaotus: Domeenid (Bounded Contexts)

Kogu `citizenos-api` koodibaas jaguneb üheksaks selge vastutusega domeeniks/alamdomeeniks, lugemiskompositsiooni kihiks (`queries/`) ja äriloogikast vabaks platvormitaristuks (`shared/`):

| Domeen / Kiht | Vastutusala | Omanduses olevad DB mudelid (kirjutusõigus) | Peamised olemasolevad failid |
|---|---|---|---|
| **`access`** *(Shared Kernel)* | Ühtne õiguste kontroll (`Topic`, `Group`, `Moderator`) ja efektiivsete liikmete leidmine | *(ainult loeb liikmesusi läbi optimeeritud päringute; ei oma tabeleid)* | `services/permissions.js`, dubleeritud õiguste/liikmete SQL failidest `routes/api/internal/topic.js` ja `routes/api/internal/cron.js` |
| **`identity`** *(alammoodulid: `user`, `auth`, `partner`)* | Kasutajakontod, autentimine, sessioonid, OAuth, e-ID login, nõusolekud, partnerid, moderaatorid | `User`, `UserConnection`, `UserConsent`, `UserNewsletter`, `TokenRevocation`, `Partner`, `Moderator` | `services/user.js`, `services/auth.js`, `routes/api/user.js`, `routes/api/auth/*`, `routes/api/invite.js`, `routes/api/partner.js`, `routes/api/internal/users.js` |
| **`group`** | Grupid, grupiliikmed, grupikutsed, lemmikud, grupi-teema lisamise taotlused (`Request`) | `Group`, `GroupMemberUser`, `GroupInviteUser`, `GroupJoin`, `GroupFavourite`, `Request` | `services/group.js`, `routes/api/group/*` |
| **`topic`** | Teemad, elutsükli olekud (`Topic.status`), teemaliikmed/kutsed, sündmused (`TopicEvent`), Etherpad, DOCX eksport, teemaraportid | `Topic`, `TopicMemberUser`, `TopicMemberGroup`, `TopicInviteUser`, `TopicJoin`, `TopicFavourite`, `TopicEvent`, `TopicReport`, `TopicAttachment` | `services/topic.js`, `routes/api/topic/*`, `routes/api/internal/topic.js`, `libs/cosEtherpad.js`, `libs/cosHtmlToDocx.js` |
| **`ideation`** | Ideekorjed, ideed, kaustad (`Folder`), ideede hääled, lemmikud, raportid, manused | `Ideation`, `TopicIdeation`, `Idea`, `IdeaVotes`, `IdeaFavourite`, `IdeaAttachment`, `IdeaReport`, `Folder`, `FolderIdea` | `services/ideation.js`, `routes/api/ideation/*` |
| **`discussion`** | Teema arutelufaas (algus/lõpp, olek, osalejad) — õhuke fassaad `comments` peal | `Discussion`, `TopicDiscussion` | `services/discussion.js`, `routes/api/discussion.js` |
| **`comments`** *(geneeriline alamdomeen)* | Argumendid/kommentaarid, vastused, redigeerimisajalugu, kommentaarihääled, manused, raporteerimine (teenindab nii `discussion` kui `ideation` kontsepte) | `Comment`, `CommentVote`, `CommentAttachment`, `CommentReport`, `DiscussionComment`, `IdeaComment` | `services/comments.js` |
| **`votes`** *(alammoodulid: `core` + `signing`)* | Hääletused, valikud, delegeerimine, pehme/tugev hääletamine, digiallkirjastamine, BDOC/ZIP konteinerid | `Vote`, `TopicVote`, `VoteOption`, `VoteList`, `VoteDelegation`, `VoteUserContainer`, `VoteContainerFile`, `Signature` | `services/vote.js`, `routes/api/vote/*`, `libs/cosSignature.js`, `libs/bdoc.js` |
| **`activity`** *(teavitused, e-mailid, cron)* | Tegevusvoog (*ActivityStreams*), teavituseelistused, e-kirjade koostamine/saatmine, taustatööd (meeldetuletused, uudiskirjad) | `Activity`, `UserNotificationSettings` | `services/activity.js`, `services/activityLog.js`, `libs/cosActivities.js`, `libs/notifications.js`, `libs/email.js`, `routes/api/activity.js`, `routes/api/internal/cron.js`, `routes/api/internal/notification.js`, `routes/api/internal/feedback.js`, `routes/api/internal/report.js` |
| **`queries/`** *(CQRS-lite lugemiskompositsioon)* | Domeeniülesed **ainult lugemise** agregatsioonid | *(ei oma kirjutatavaid tabeleid)* | `services/search.js`, `routes/api/search.js`, `routes/api/stats.js`, `routes/api/news.js`, grupi teemade loend (`routes/api/group/index.js`) |
| **`shared/`** *(platvormi infra)* | DB ühendus, Redis, HTTP middleware'id, S3/upload (`Attachment`), e-ID draiverid (`webEid`, `certTrust`, Smart-ID/Mobile-ID), `Report` baas, puhas meilitransport | `Attachment`, `Report` *(kuni polümorfsete tabelite lahutamiseni)* | `libs/redis/*`, `libs/middleware/*`, `libs/cosS3.js`, `libs/cosUpload.js`, `libs/webEid.js`, `libs/certTrust.js`, `libs/campaign/*`, `libs/ssrf.js`, `libs/url.js`, `libs/crypto.js`, `libs/util.js` |

---

## 3. Ristsõltuvuste audit ja lahtisidumise plaan

### 3.1 Praegune vs siht-sõltuvusgraaf

```mermaid
flowchart LR
  subgraph NOW["Praegune olukord (tihedalt põimunud)"]
    direction TB
    T1["topic"] <-->|"tsükkel: voteResults, cosSignature, addUserAsMember, Topic.status"| V1["votes"]
    I1["ideation"] -->|"Topic.status, addUserAsMember"| T1
    C1["comments"] -->|"addUserAsMember + Idea/Discussion mudelid"| T1
    C1 --> I1
    G1["group/index.js"] -->|"getAllVotesResults + 15-tabeli SQL"| V1
    G1 --> T1
    A1["auth"] -->|"TopicInviteUser, GroupInviteUser"| T1
    A1 --> G1
    V1 -->|"authHelpers"| A1
    U1["user"] -->|"authHelpers"| A1
    HUB["cosActivities -> notifications -> email\n(4169 rida, 17+ mudelit, sync Topic.update)"]
    T1 --> HUB
    V1 --> HUB
    I1 --> HUB
    C1 --> HUB
    G1 --> HUB
    HUB -->|"otse SQL/Sequelize"| T1
    HUB -->|"otse SQL/Sequelize"| G1
    HUB -->|"otse SQL/Sequelize"| U1
  end
```

```mermaid
flowchart TD
  subgraph TARGET["Sihtarhitektuur (ühesuunalised lepingud + sündmused)"]
    GW["API Gateway / Express Router"]
    Q["queries/ (Read Aggregators: search, stats, topic-view, group-topics)"]
    GW --> Q
    GW --> ID["identity (user + auth)"]
    GW --> GR["group"]
    GW --> TP["topic"]
    GW --> IDN["ideation"]
    GW --> DS["discussion"]
    GW --> CM["comments"]
    GW --> VT["votes (core + signing)"]

    ACC["access (Shared Kernel: permissions & membership)"]
    EID["shared/eid (Smart-ID, Mobile-ID, Web-eID)"]
    BUS["EventBus + Transactional Outbox"]

    TP --> ACC
    GR --> ACC
    IDN --> ACC
    DS --> ACC
    CM --> ACC
    VT --> ACC

    IDN -->|"public.js: activatePhase / ensureParticipant"| TP
    DS -->|"public.js"| TP
    VT -->|"public.js: getVotingSnapshot / activatePhase"| TP
    CM -->|"TargetAdapter registry (ei impordi Idea/Discussion)"| DS
    CM -->|"TargetAdapter registry"| IDN

    ID --> EID
    VT --> EID

    ID -.->|"events"| BUS
    GR -.->|"events"| BUS
    TP -.->|"events"| BUS
    IDN -.->|"events"| BUS
    CM -.->|"events"| BUS
    VT -.->|"events"| BUS

    BUS --> ACT["activity & notifications & email (Worker)"]
    BUS -->|"topic.reopenedForVoting / statusChanged"| VT
    BUS -->|"activity.recorded -> lastActivityAt"| TP
  end
```

### 3.2 Kiirülevaade leitud ristsõltuvustest

| # | Ristsõltuvus (`Allikas -> Siht`) | Kus koodis | Kriitilisus | Lahtisidumise muster |
|---|---|---|---|---|
| 1 | `topic <-> votes` | `services/topic.js`, `services/vote.js`, `libs/cosSignature.js` | **Kriitiline (tsükkel)** | Ühesuunaline leping (`votes -> topic/public.js`), domeenisündmused allkirjastamisfailidele, lugemispäringute viimine `queries/` kihti |
| 2 | `kõik <-> cosActivities -> notifications -> email` | `libs/cosActivities.js`, `libs/notifications.js`, `libs/email.js` | **Kriitiline (keskpunkt)** | Transactional Outbox + `EventBus`; `lastActivityAt` uuendus asünkroonselt; `shared/mail/` ilma DB mudeliteta |
| 3 | Hajutatud `Topic.status` + `addUserAsMember` | `services/{topic,vote,ideation,discussion,comments}.js` | **Kõrge** | Ühtne olekumasin `topicFacade.activatePhase(...)` ja `topicFacade.ensureParticipant(...)` |
| 4 | `comments -> discussion + ideation + topic` | `services/comments.js` | **Kõrge** | Sõltuvuse pööramine: `CommentTargetAdapter` register |
| 5 | Globaalne `app.set/get` + tähestikuline laadimine | `app.js`, `services/comments.js`, `services/auth.js` | **Kõrge** | Eksplitsiitne DI konteiner (`src/bootstrap/container.js`) + ESLint piirireegel |
| 6 | `auth <-> topic/group` + `authHelpers` | `services/auth.js`, `services/user.js`, `services/vote.js` | **Keskmine-kõrge** | `shared/eid/` + `InviteResolverRegistry` |
| 7 | Paksud route-failid & dubleeritud SQL | `routes/api/group/*`, `routes/api/topic/*`, `routes/api/internal/*` | **Keskmine-kõrge** | Äriloogika teenustesse, lugemiskoostus `queries/`, õigused `access/` |
| 8 | Andmebaasi triggerid, `CASCADE` ja mudelivead | `db/migrations/...`, `VoteOption.js`, `IdeaComment.js` | **Kõrge (DB)** | Skeemi- ja migratsiooniparandused; hilisem skeemieraldus ja triggerite asendus sündmustega |
| 9 | Protsessisisene olek (`cron`, `FILE_ROOT`, `req/res`) | `internal/cron.js`, `cosSignature.js`, `services/{vote,comments}.js` | **Kõrge (skaleerimine)** | `bin/worker.js` + BullMQ/Redis, S3 objektihoidla ajutiste/lõppkonteinerite jaoks, teenused puhtaks HTTP-st |

---

### 3.3 Detailsed ristsõltuvused ja lahtisidumise retseptid

#### 1. Kahesuunaline tsükkel: `topic <-> votes` (kriitiline)
* **Tuvastatud kohad koodis:**
  * `services/topic.js` (L274–299): teema uuendamisel loeb `topicService` otse `VoteUserContainer` ja `VoteOption` tabeleid ning kutsub `cosSignature.createVoteFiles(...)` ja `cosSignature.deleteFinalBdoc(...)`.
  * `services/topic.js` (L840, L1162, L1195, L1532, L1918): teemade lugemisel ja loendamisel kutsub `voteService.getVoteResults(...)`, `voteService.getAllVotesResults(...)` ja `voteService.getBdocURL(...)`.
  * `services/vote.js` (L637, L865, L969, L1568, L1644, L1683, L2022): `voteService` kutsub laisalt `topicService().addUserAsMember(...)`, `topicService().getAllTopicMembers(...)`, `topicService()._hasPermission(...)`, muudab otse `topic.status = Topic.STATUSES.voting` ning kutsub `cosEtherpad.syncTopicWithPad(...)`.
  * `libs/cosSignature.js` (L190–196): allkirjastamisteek loeb ise Etherpadi (`cosEtherpad.readPadTopic`) ja teeb otse `Topic.update(...)`.
* **Kuidas vähendada:**
  1. **Ühesuunaline reegel:** `votes` võib kutsuda `topic/public.js` fassaadi (ja `access/public.js`), aga **`topic` ei tohi kunagi importida `votes` ega `cosSignature` mooduleid**.
  2. Kui teema liigub staatusesse `voting` või `followUp -> voting`, avaldab `topic` domeenisündmuse (`topic.statusChanged` / `topic.reopenedForVoting`). `votes/subscribers/` kuulab seda ning käivitab `createVoteFiles` / `deleteFinalBdoc`.
  3. `cosSignature` ei kutsu enam `cosEtherpad` ega `Topic.update` — `votes` küsib teema teksti ühest lepingumeetodist `topicFacade.getVotingSnapshot(topicId)` (mis sünkroniseerib vajadusel ise Etherpadi).
  4. Teema detaili ja loendi rikastamine hääletustulemustega liigub `queries/topicReadModel.query.js` kihti.

#### 2. Keskpunkt-ämblikuvõrk: `cosActivities` -> `notifications` -> `email` (4 169 rida, 17+ mudelit)
* **Tuvastatud kohad koodis:**
  * `libs/cosActivities.js` (1 172 rida; L155–169): iga domeeni DB-transaktsiooni *sees* käivitatakse `cosActivities.*`, mis teeb **otse `Topic.update({ lastActivityAt })`** (tekitades realuku `Topics` tabelil iga kommentaari/idee/hääle peale) ja kutsub **enne transaktsiooni commit'i** `notifications.sendActivityNotifications(activitySaved)`.
  * `libs/notifications.js` (623 rida; L545–615): pärib otse 17 mudelit (`Topic`, `Group`, `User`, `Request`, `TopicIdeation`, `TopicDiscussion`, `UserNotificationSettings` jm).
  * `libs/email.js` (2 374 rida): pärib otse 16 mudelit kõigist domeenidest ning dubleerib liikmepäringuid (`_getTopicMemberUsers`, `_getGroupMemberUsers`, `_getModerators`).
* **Kuidas vähendada:**
  1. **Transactional Outbox + EventBus:** domeeniteenused ei kutsu otse `notifications`/`email` teeke, vaid kirjutavad transaktsiooni sees struktureeritud domeenisündmuse (`DomainEvents` tabel / `activity`), ning `t.afterCommit` (või Redis/worker) käivitab `activity` ja `notifications` tellijad.
  2. **`Topics.lastActivityAt` lahutamine:** eemalda `Topic.update` `cosActivities._saveActivity` seest; lase `topic/subscribers/` kuulajal uuendada `lastActivityAt` asünkroonselt pärast commit'i.
  3. **`libs/email.js` kaheks jagamine:**
     - `shared/mail/` — puhas Mustache + Campaign/Mailgun transpordikiht (**0 DB mudelit**).
     - `activity/emailComposer` — kasutab saajate ja kontaktandmete saamiseks ainult `accessFacade.getEffectiveTopicMembers(...)` ja `identityFacade.getUsersContactInfo(...)`.

#### 3. Hajutatud `Topic.status` olekumasin ja implitsiitne `addUserAsMember`
* **Tuvastatud kohad koodis:**
  * `topic.status` väärtust muudetakse 4 eraldi teenuses: `services/topic.js` (L228), `services/vote.js` (L1644), `services/ideation.js` (L565), `services/discussion.js` (L111).
  * `topicService().addUserAsMember(...)` kutsutakse implitsiitselt välja kommentaari lisamisel (`services/comments.js` L244, L861), idee loomisel/hääletamisel (`services/ideation.js` L689, L1292) ja hääletamisel (`services/vote.js` L637, L865).
* **Kuidas vähendada:**
  * Koonda kõik staatusesiirded ühte valideeritud olekumasina meetodisse: `topicFacade.activatePhase(topicId, targetStatus, actor, tx)`.
  * Koonda liikmeks lisamine ühe kitsa lepingumeetodi taha: `topicFacade.ensureParticipant(topicId, userId, tx)` (jääb sünkroonseks fassaadikutseks, kuna UI vajab kohest *read-after-write* efekti, kuid ei lekita `TopicMemberUser` mudelit väljapoole `topic` domeeni).

#### 4. `comments` teenuse sidusus `discussion` ja `ideation` domeenidega
* **Tuvastatud kohad koodis:**
  * `services/comments.js` (1 159 rida) teenindab korraga nii arutelusid (`Discussion`, `TopicDiscussion`, `DiscussionComment`) kui ka ideekorjet (`Ideation`, `Idea`, `IdeaComment`), importides mõlema domeeni mudelid ning võttes parameetriteks Expressi `req`/`res` objekte.
* **Kuidas vähendada:**
  * Muuda `comments` puhtaks **target-agnostiliseks alamdomeeniks**: `comments` tunneb ainult `(targetType: 'discussion' | 'idea', targetId, topicId)`.
  * Sõltuvuse pööramine (*Dependency Inversion*): `discussion` ja `ideation` registreerivad käivitusel oma `CommentTargetAdapter` liidese (`verifyTarget(topicId, targetId, tx)`, `getReportContext(targetId)`). Nii ei impordi `comments` enam `Idea`, `Ideation` ega `Discussion` mudeleid.

#### 5. Globaalne Service Locator (`app.set/get`) ja tähestikuline laadimisjärjekord
* **Tuvastatud kohad koodis:**
  * `app.js` (L389–416) laadib `services/*.js` tähestikulises järjekorras (`fs.readdirSync`). Seetõttu kasutab `services/comments.js` (L24–25) laiska sulundit `const topicService = () => app.get('topicService')` ja `services/auth.js` (L568) teeb varjatud kõrvalmõjuna `app.set('authHelpers', authService)`.
  * Iga route ja teenus saab `app.get('models')` kaudu kontrollimatult ligi kõigile 54 mudelile.
* **Kuidas vähendada:**
  * Asenda `fs.readdirSync` eksplitsiitse käivituskonteineriga (`src/bootstrap/container.js`), kus iga domeenimoodul võtab oma sõltuvused vastu eksplitsiitse argumendina (`createVoteModule({ db, accessFacade, topicFacade, eid, storage, eventBus })`).
  * Lisa ESLint reegel (`eslint-plugin-boundaries` või `no-restricted-imports`), mis lubab domeenide vahel importida **ainult** `domains/<nimi>/public.js` faile.

#### 6. `auth <-> topic/group` kutsete sidusus ja `authHelpers` leke `user` / `vote` domeenidesse
* **Tuvastatud kohad koodis:**
  * `services/auth.js` (L229–253, `findValidInvite`) pärib otse `TopicInviteUser` ja `GroupInviteUser` tabeleid.
  * `authHelpers` on imporditud nii `services/user.js` (L24, L329–406) kui `services/vote.js` (L17) sisse (e-ID staatuse kontroll, sessiooniküpsised).
* **Kuidas vähendada:**
  * Tõsta Smart-ID, Mobile-ID, Web-eID ja sertifikaatide valideerimine (`certTrust`, `webEid`) ühisesse taristukihti `shared/eid/`. See lõikab läbi `votes -> auth` sõltuvuse.
  * `findValidInvite` jaoks registreerivad `topic` ja `group` oma kutse-kontrollijad `identity/auth` `inviteResolverRegistry` külge (*Dependency Inversion*).

#### 7. Paksud route-failid, mis lähevad teenustest mööda
* **Tuvastatud kohad koodis:**
  * `routes/api/group/index.js` (1 661 rida): sisaldab suurt `GET /groups/:groupId/members/topics` toorest SQL-i, kutsub `voteService.getAllVotesResults()` (L627) ja `topicService._hasPermission(...)` (L1246, L1409) ning haldab `Request` töövoogu.
  * `routes/api/topic/members.js` (1 026 rida), `routes/api/topic/invites.js` (965 rida), `routes/api/group/invites.js` (766 rida): suured toored SQL-id ja otsesed mudelipäringud route-failides.
  * `routes/api/internal/topic.js` (L27–64) ja `routes/api/internal/cron.js` (L16–86): dubleerivad `permissionsService` liikme- ja õiguste SQL-i.
* **Kuidas vähendada:**
  * Tõsta `GET /groups/:id/members/topics` välja `queries/groupTopics.query.js` lugemismudelisse — `group` domeen ei vaja enam `voteService` ega `topicService` viiteid.
  * Tõsta `topic/members`, `topic/invites`, `group/invites` ja `Request` äriloogika oma domeeni teenustesse; koonda dubleeritud liikme/õiguste SQL `domains/access` sisse.

#### 8. Andmebaasi taseme ristsõltuvused ja skeemianomaaliad
* **Tuvastatud kohad andmebaasis:**
  * **Group -> Topic PostgreSQL triggerid** (`db/migrations/20261201120000-add-indexes-and-membercount-triggers.js`): triggerid tabelitel `GroupMemberUsers` ja `Groups` kirjutavad otse `"Topics"."memberCount"` veergu. Ühises PostgreSQL-is kiire, aga takistab `group` ja `topic` andmebaaside lahutamist.
  * **Vote -> Ideation `ON DELETE CASCADE`** (`db/models/VoteOption.js` L53–63): `VoteOption.ideaId` viitab `Ideas.id` peale `onDelete: 'CASCADE'` — idee kustutamine kustutab kaskaadina hääletusvaliku.
  * **Vigane mudeliviide** (`db/models/IdeaComment.js` L22–24): `ideaId` viitab Sequelize mudelis ekslikult `'Topics'` tabelile, mitte `'Ideas'` tabelile.
  * **Polümorfsed jagatud tabelid:** `Attachments` (`Topic`/`Idea`/`Comment`), `Reports` (`Comment`/`Idea`/`TopicReport`), `UserNotificationSettings` (`User`/`Topic`/`Group`).
* **Kuidas vähendada:**
  * Paranda `IdeaComment.js` viide ja loo migratsioon `VoteOption.ideaId` muutmiseks `ON DELETE SET NULL` (kuna `VoteOption.value` hoiab valiku teksti lokaalselt alles).
  * Kehtesta reegel: **igal tabelil on täpselt üks kirjutusomanik-domeen**.
  * Hilisemas andmebaasi eraldamise faasis asenda `GroupMemberUsers`/`Groups` -> `Topics.memberCount` trigger event-põhise sünkroniseerimisega (`group.memberChanged` -> `topic`).

#### 9. Horisontaalse skaleerimise pudelikaelad (olekupõhisus ühes protsessis)
* **Tuvastatud kohad koodis:**
  * **Protsessisisene cron** (`routes/api/internal/cron.js` L128–137): iga API replika käivitab ise iga-minutise croni ja saadab HTTP-protsessist e-kirju.
  * **Lokaalne kettasalvestus allkirjastamisel** (`libs/cosSignature.js` L122): ajutised ja lõplikud BDOC/ZIP failid kirjutatakse `FILE_ROOT + '/' + topicId` kettale — mitme `votes` replika korral ei leia Pod B faile, mille Pod A lõi.
  * **HTTP `req`/`res` teenuste sees** (`services/vote.js` L134–889, `services/comments.js`): takistab teenuste käivitamist workerist/järjekorrast ja üksuste testimist ilma Expressi mockimata.
  * **Rasked sünkroonsed tööd HTTP-päringus:** 7-zip/BDOC pakkimine, DOCX genereerimine, uudiskirjade mass-saatmine (`routes/api/internal/notification.js` L61).
* **Kuidas vähendada:**
  * Loo eraldi `bin/worker.js` protsess (kasutades olemasolevat Redis 7 instantsi), kuhu liiguvad `cron`, teavitused/e-kirjad ja rasked taustatööd.
  * Vii `cosSignature` lõpp- ja vahefailide hoidmine S3/objektihoidlasse (`shared/storage/`), hoides lokaalset `/tmp` ainult ühe töötlemissammu piires.
  * Eemalda `req`/`res` kõigist teenustest — teenus tagastab domeeniobjekti või viskab tüübitud `DomainError(code, status, message)`, mille route-adapter teisendab `res.ok` / `res.badRequest` vastuseks.

---

## 4. Siht-kaustastruktuur ja domeenilepingute (Contracts) mustrid

### 4.1 Siht-kaustastruktuur (`citizenos-api/`)

Säilitame CommonJS moodulisüsteemi ja jätame `app.js` alles õhukese wrapperina, et olemasolev Mocha testikomplekt (`test/utils/shared.js`) töötaks kogu ülemineku vältel katkematult:

```text
citizenos-api/
├── app.js                          # Õhuke wrapper -> createApp({ enabledDomains: 'all' })
├── bin/
│   ├── www                         # HTTP server (loeb ENABLED_DOMAINS env muutujat)
│   └── worker.js                   # Taustaprotsess: cron, outbox/email/notifications, BDOC/ZIP tööd
├── src/
│   ├── bootstrap/
│   │   ├── createApp.js            # Expressi koostejuur (asendab monoliitse app.js)
│   │   ├── container.js            # Eksplitsiitne DI konteiner (asendab app.set/get)
│   │   ├── eventBus.js             # Domeenisündmused + Transactional Outbox
│   │   └── registerDomains.js      # Domeenimoodulite laadimine ENABLED_DOMAINS alusel
│   ├── shared/                     # Infrastruktuur (0 domeeni äriloogikat)
│   │   ├── db/                     # Sequelize pool, transaction helper, DomainEvent mudel
│   │   ├── redis/
│   │   ├── http/                   # response, error, authTokenParser, loginCheck, rateLimiter
│   │   ├── storage/                # S3 + upload (cosS3, cosUpload, Attachment infra)
│   │   ├── mail/                   # Puhas Campaign/Mailgun/Mustache renderdaja (0 DB mudelit)
│   │   ├── eid/                    # Smart-ID, Mobile-ID, Web-eID, certTrust
│   │   └── utils/                  # crypto, ssrf, url, util, DomainError
│   ├── domains/
│   │   ├── access/                 # public.js + ühtne Topic/Group/Moderator õiguste ja liikmete loogika
│   │   ├── identity/               # public.js + auth/, user/, partner/, models/
│   │   ├── group/                  # public.js + routes/, services/, models/
│   │   ├── topic/                  # public.js + routes/, services/ (sh etherpad, docx), subscribers/, models/
│   │   ├── ideation/               # public.js + routes/, services/, models/
│   │   ├── discussion/             # public.js + routes/, services/, models/
│   │   ├── comments/               # public.js (TargetAdapter registry) + routes/, services/, models/
│   │   ├── votes/                  # public.js + routes/, services/ (core + signing/bdoc), subscribers/, models/
│   │   └── activity/               # public.js + routes/, services/, subscribers/, jobs/ (cron), models/
│   └── queries/                    # Ainult lugemise kompositsioon (CQRS-lite)
│       ├── search.query.js
│       ├── stats.query.js
│       ├── topicReadModel.query.js # Topic + Vote/Ideation/Discussion kokkuvõtted
│       └── groupTopics.query.js    # Group -> Topics nimekiri (routes/api/group/index.js-st)
└── db/migrations/                  # Kõik Sequelize migratsioonid jäävad ühte kohta
```

### 4.2 Peamised domeenidevahelised lepingud (`public.js` ja sündmused)

* **`domains/access/public.js`**:
  - `hasTopicPermission(...)`, `hasTopicVisibility(...)`, `checkTopicPermission(topicId, userId, level, opts)`
  - `hasGroupPermission(...)`, `checkGroupPermission(groupId, userId, level)`
  - `isModerator(...)`, `hasModeratorPermission(...)`
  - `getEffectiveTopicMembers(topicId, opts)` — ühtne liikmete pärimine (kasutavad nii `topic`, `votes` kui `activity/notifications`, sh meeldetuletused)
  - `getEffectiveGroupMembers(groupId, opts)`
* **`domains/topic/public.js`**:
  - `activatePhase(topicId, targetStatus, actor, tx)` — ainus lubatud viis `Topic.status` muutmiseks
  - `ensureParticipant(topicId, userId, tx)` — idempotentne osaleja lisamine (`TopicMemberUser`)
  - `getVotingSnapshot(topicId, tx)` — sünkroniseerib vajadusel Etherpadi ja tagastab hääletuse/allkirjastamise jaoks vajaliku teema teksti + metaandmed
  - `getTopicSummary(topicId)` — põhiandmed ilma teiste domeenide andmebaasiühendusteta
* **`domains/identity/public.js`**:
  - `getUsersContactInfo(userIds)` — tagastab teavituste/e-kirjade jaoks minimaalse profiili (`id`, `name`, `email`, `language`)
  - `registerInviteResolver(type, resolverFn)` — `topic` ja `group` registreerivad oma kutse valideerijad
* **`domains/comments/public.js`**:
  - `registerTargetAdapter(targetType, { verifyTarget, getReportContext })` — `discussion` ja `ideation` registreerivad oma adapterid
* **Domeenisündmused (`eventBus.js` / Outbox)**:
  - `activity.recorded` -> `activity` salvestab/teavitab; `topic/subscribers` uuendab `Topics.lastActivityAt`
  - `topic.statusChanged` / `topic.reopenedForVoting` -> `votes/subscribers` loob või eemaldab allkirjastamiskonteinerid (`createVoteFiles`, `deleteFinalBdoc`)
  - `topic.deleted` / `group.memberChanged` -> järkjärguline sündmuspõhine sünkroniseerimine (vajalik Faas 5 andmebaasi lahutamiseks)

---

## 5. Samm-sammuline teostusplaan (Strangler Fig)

> **Tööpõhimõte:** Iga samm teostatakse väikese, iseseisva muudatusplokina (PR). Iga faasi lõpus peavad läbima nii `npm run eslint` (0 viga) kui ka kogu `npm test` regressioonikomplekt.

### Faas 0 — Piirid, koostejuur ja skeemiparandused (*Foundation & Guardrails*)
- [x] Luua `src/bootstrap/createApp.js` ja `src/bootstrap/container.js`; jätta `app.js` õhukeseks wrapperiks (`module.exports = createApp()`), säilitades olemasolevad `app.get(...)` võtmed üleminekuadapterina.
- [x] Asendada `app.js` dünaamiline `fs.readdirSync('./services/')` eksplitsiitse teenuste laadimisjärjekorraga ja eemaldada `app.set('authHelpers', authService)` varjatud kõrvalmõju `services/auth.js`-st.
- [x] Seadistada ESLint piirireegel (`eslint-plugin-boundaries` või `no-restricted-imports`), mis keelab `src/domains/<A>/*` failidel importida `src/domains/<B>/*` sisemust (lubatud ainult `public.js` ja `src/shared/*`).
- [x] Parandada `db/models/IdeaComment.js` vigane `references.model: 'Topics'` -> `'Ideas'`.
- [x] Lisada Sequelize migratsioon `VoteOption.ideaId` välisvõtme muutmiseks `ON DELETE CASCADE` -> `ON DELETE SET NULL`.
- **Verifitseerimine:** `npm run eslint`, `npm test`, `npm run dbmigrate`.

### Faas 1 — Läbivate sõlmpunktide lahtisidumine (`access`, `eid`, `mail`, `eventBus`)
- [x] Täiendada `src/domains/access/`: koondada sinna kogu dubleeritud õiguste ja efektiivsete liikmete SQL failidest `services/permissions.js`, `routes/api/internal/topic.js`, `routes/api/internal/cron.js`, `libs/email.js`, `libs/notifications.js`, `services/vote.js`.
- [x] Eraldada `src/shared/eid/`: tõsta `smartId`, `mobileId`, `webEid`, `certTrust` ja e-ID staatuskontroll `services/auth.js`-st ühisesse taristumoodulisse (kasutavad nii `identity` kui `votes`).
- [x] Luua `src/bootstrap/eventBus.js` + `DomainEvents` (Transactional Outbox) mudel ja migratsioon (Faas 1-s käivitusega `t.afterCommit` sees).
- [ ] Lahutada `libs/cosActivities.js` -> `libs/notifications.js` -> `libs/email.js` kett:
  - [ ] Eemaldada sünkroonne `Topic.update({ lastActivityAt })` ja `notifications.sendActivityNotifications` kutse `cosActivities._saveActivity` seest; avaldada sündmus läbi `eventBus`-i.
  - [ ] Eraldada `src/shared/mail/` (ainult Mustache + Campaign/Mailgun, 0 DB mudelit) `activity/emailComposer` kihist.
- **Verifitseerimine:** `npm run eslint`, `npm test` (eriti `activity.js`, `auth.js`, `topic-*.js`, `topic-votes.js`, `security-audit.js`, `stability-regression.js`).

### Faas 2 — Paksude route'ide tühjendamine ja Expressi eemaldamine teenustest
- [ ] Võtta kasutusele `src/shared/utils/DomainError.js` ja eemaldada Expressi `req`/`res` sõltuvus failidest `services/vote.js` ja `services/comments.js`.
- [ ] Tõsta järelejäänud DB-päringud ja äriloogika route-failidest teenustesse:
  - [ ] `routes/api/group/index.js`, `invites.js`, `members.js` -> `group` teenus + `queries/groupTopics.query.js`
  - [ ] `routes/api/topic/members.js`, `invites.js`, `attachments.js`, `preferences.js`, `reports.js`, `events.js` -> `topic` teenus
  - [ ] `routes/api/ideation/attachments.js`, `reports.js` -> `ideation` teenus
- [ ] Veenduda, et ükski `routes/**` fail ei impordi enam otse `models` (enumid ja veakoodid liiguvad domeenilepingutesse).
- **Verifitseerimine:** `npm run eslint`, kogu `npm test`.

### Faas 3 — Domeenide järkjärguline migreerimine `src/domains/*` alla
*(Teostatakse lehtdomeenidest tuuma poole, üks domeen korraga:)*
- [ ] **3.1 `identity` (`user` + `auth` + `partner`):** lisada `inviteResolverRegistry`, et `auth` ei impordiks `TopicInviteUser`/`GroupInviteUser` mudeleid.
- [ ] **3.2 `comments` ja `discussion`:** rakendada `CommentTargetAdapter` muster, et `comments` ei sõltuks `Idea`/`Ideation`/`Discussion`/`Topic` mudelitest.
- [ ] **3.3 `ideation`:** suunata `topic.status` ja `addUserAsMember` läbi `topic/public.js` fassaadi.
- [ ] **3.4 `votes` (`core` + `signing`):**
  - [ ] Suunata `topic.status = 'voting'` ja Etherpad snapshot läbi `topic/public.js`.
  - [ ] Liigutada `cosSignature.createVoteFiles` / `deleteFinalBdoc` `votes/subscribers/` kuulajate alla (lõhub `topic <-> votes` tsükli).
  - [ ] Liigutada `cosSignature` ajutised/lõppfailid lokaalselt `FILE_ROOT` kettalt `src/shared/storage/` (S3) peale.
- [ ] **3.5 `group`:** eemaldada otseviited `voteService` ja `topicService` pihta (`access/public.js` + `queries/groupTopics.query.js`).
- [ ] **3.6 `topic`:** koondada teema, Etherpadi ja DOCX-i teenused; liigutada hääletuse/ideekorje kokkuvõtete külgepookimine `queries/topicReadModel.query.js` alla.
- [ ] **3.7 `activity` + `queries/`:** koondada `activity`, `search`, `stats` ja lugemismudelid.
- **Verifitseerimine:** ESLint piirireeglid 0 rikkumisega, `npm test` 100% roheline, tsükliliste sõltuvuste kontroll 0 tsükliga (`npx madge --circular src/`).

### Faas 4 — Taustaprotsess (`worker`) ja domeenipõhine skaleerimine
- [ ] Luua `bin/worker.js` ja tõsta HTTP-serverist välja:
  - [ ] `voteReminder` ajastatud töö (eemaldada `node-cron` käivitamine `routes/api/internal/cron.js`-st HTTP protsessis).
  - [ ] Outbox / Redis järjekorratarbijad: e-kirjad, teavitused, uudiskirjad (`POST /api/newsletter`), asünkroonne `Topics.lastActivityAt` uuendus, rasked BDOC/ZIP konteineritööd.
- [ ] Lisada `ENABLED_DOMAINS` konfiguratsioon (`all` vaikimisi; osalise käivituse korral registreerib ainult määratud domeenide route'id ja subscriber'id).
- [ ] Koostada Nginx / Kubernetes Ingress marsruutimisreeglid (kliendi URL-id jäävad samaks):
  - `/api/auth/*`, `/api/users/:userId` (profiil/nõusolekud/ühendused) -> `identity`
  - `/api/(users/:uid/)?topics/:tid/votes*` -> `votes` *(eraldi skaleeritav valimiste ajal)*
  - `/api/(users/:uid/)?topics/:tid/ideations*` -> `ideation`
  - `/api/(users/:uid/)?topics/:tid/discussions*` -> `discussion` + `comments`
  - `/api/**/activities*`, `/api/search`, `/api/stats` -> `queries` *(suunatav PG read-replicale)*
  - `/api/**/topics*`, `/api/**/groups*` -> `core` (`topic` + `group`)
- [ ] Uuendada `docker-compose.yml` mitmerollilise profiiliga (`api` + `worker` + `db` + `redis`).
- **Verifitseerimine:** `docker-compose` suitsutest + E2E/integratsioonitestid eraldatud API ja `worker` protsessidega.

### Faas 5 — Andmekihi eraldamine *(ainult reaalse skaleerimisvajaduse tekkimisel)*
- [ ] **PostgreSQL skeemid ja DB rollid (ühine klaster):** grupeerida tabelid skeemidesse (`identity`, `topic`, `group`, `ideation`, `comments`, `votes`, `activity`) ja piirata iga teenuserolli kirjutusõigus tema enda skeemiga.
- [ ] **DB-ristsõltuvuste lõplik eemaldamine:** asendada `GroupMemberUsers`/`Groups` -> `Topics.memberCount` trigger sündmuspõhise uuendusega (`group.memberChanged` -> `topic`); lahutada `Attachments` ja `Reports` viited domeenipõhisteks.
- [ ] **Eraldi DB instants:** kui mõni domeen jõuab ühe PostgreSQL-i kirjutuslaeni (nt `activity` JSONB logid või `votes`), eraldada see domeen oma andmebaasi ja asendada vastav `public.js` adapter HTTP/gRPC kliendiga.

---

## 6. Avatud arhitektuurilised otsused enne Faas 0 algust

Enne esimese refaktoreerimisülesande alustamist tuleb meeskonnas/projektis kinnitada 3 valikut:

1. **`user` + `auth` ühendamine vs lahushoidmine:**
   - *Soovitus:* hoida ühe `identity` domeeni sees kahe alammoodulina (`identity/user`, `identity/auth`), kuna need jagavad tihedalt `User`, `UserConnection` ja `TokenRevocation` tabeleid. Alternatiiv: kaks eraldi domeeni, kus `auth` suhtleb `user` tabelitega ainult fassaadi kaudu.
2. **`discussion` vs `comments`:**
   - *Soovitus:* hoida `comments` eraldi geneerilise alamdomeenina (`TargetAdapter` mustriga), sest seda kasutavad võrdselt nii `discussion` kui `ideation`. Alternatiiv: liita `discussion` + `comments` ja lasta `ideation`-il kutsuda `discussion/public.js`.
3. **Andmekihi eraldamise ajastus:**
   - *Soovitus:* kuni PostgreSQL ei ole pudelikael, jääda Faas 1–4 juurde (üks ühine DB + read-replica `queries/` jaoks, eraldi skaleeritavad Node.js protsessid) ning teha Faas 5 alles mõõdetud jõudlusvajaduse korral.
