'use strict';

const validator = require('validator');
const DomainError = require('../shared/utils/DomainError');
const { parseLimit, parseOffset } = require('../shared/utils/pagination');
const { buildMultiWordIlike } = require('../shared/utils/search');

/**
 * Query model for Topic read views (`readPublicTopic`, `readAuthTopic`) and topic listings
 * (`listUserTopics`, `listPublicTopics`), keeping vote/ideation/discussion read-model
 * composition separate from the `topic` write domain.
 *
 * @param {object} app Express/container application instance
 * @returns {object}
 */
module.exports = function createTopicReadModelQuery (app) {
    const models = app.get('models');
    const { Topic, TopicMemberUser, Vote } = models;
    const db = models.sequelize;
    const logger = app.get('logger');
    const urlLib = app.get('urlLib');
    const getCosEtherpad = () => app.get('cosEtherpad');
    const getVotesFacade = () => app.get('votesFacade') || app.get('voteService');
    const getTopicFacade = () => app.get('topicFacade') || app.get('topicService');

    const validateStatuses = (statuses) => {
        if (!statuses || !statuses.length) return;
        const allowed = Object.values(Topic.STATUSES);
        const invalid = statuses.filter((s) => !allowed.includes(s));
        if (invalid.length) {
            throw DomainError.badRequest(`Invalid value for property "statuses". Possible values are ${allowed.join(', ')}.`);
        }
    };

    const validateVisibility = (visibility) => {
        if (!visibility) return;
        const allowed = Object.values(Topic.VISIBILITY);
        if (!allowed.includes(visibility)) {
            throw DomainError.badRequest(`Invalid value for property "visibility". Possible values are ${allowed.join(', ')}.`);
        }
    };

    const normalizeInclude = (include) => {
        if (!include) return [];
        const raw = Array.isArray(include) ? include : [include];
        return raw
            .flatMap((entry) => (typeof entry === 'string' ? entry.split(',') : []))
            .map((entry) => entry.trim())
            .filter(Boolean);
    };

    const getDiscussionCommentCountsByTopicIds = async (topicIds) => {
        const uniqueTopicIds = [...new Set((topicIds || []).filter(Boolean))];
        if (!uniqueTopicIds.length) {
            return new Map();
        }
        const rows = await db.query(
            `SELECT td."topicId", COUNT(dc."commentId")::integer AS "count"
             FROM "TopicDiscussions" td
             JOIN "DiscussionComments" dc ON dc."discussionId" = td."discussionId"
             WHERE td."topicId" IN (:topicIds)
             GROUP BY td."topicId"`,
            {
                replacements: { topicIds: uniqueTopicIds },
                type: db.QueryTypes.SELECT,
                raw: true
            }
        );
        return new Map(rows.map((r) => [r.topicId, parseInt(r.count, 10) || 0]));
    };

    const readPublicTopic = async (topicId, include) => {
        const votesFacade = getVotesFacade();
        try {
            await getTopicFacade().syncTopicAuthors(topicId); // TODO: On every public topic read we sync authors with EP, can we do better?
        } catch (err) {
            logger.error('Failed to sync topic authors on public read', topicId, err);
        }

        include = normalizeInclude(include);

        let join = '';
        let returncolumns = '';
        if (include) {
            if (include.indexOf('ideation') > -1) {
                returncolumns += `
                    , ti."question" as "ideation.question"
                    , ti."deadline" as "ideation.deadline"
                    , ti."creatorId" as "ideation.creatorId"
                    , ti."createdAt" as "ideation.createdAt"
                `;
            }
            if (include.indexOf('vote') > -1) {
                join += `
                LEFT JOIN (
                    SELECT "voteId", to_json(array(
                        SELECT CONCAT(id, ':', value, ':', "ideaId")
                        FROM "VoteOptions"
                        WHERE "deletedAt" IS NULL AND vo."voteId"="voteId"
                    )) as "optionIds"
                    FROM "VoteOptions" vo
                    WHERE vo."deletedAt" IS NULL
                    GROUP BY "voteId"
                ) AS vo ON vo."voteId"=tv."voteId" `;

                returncolumns += `
                    , vo."optionIds" as "vote.options"
                    , tv."voteId" as "vote.id"
                    , tv."authType" as "vote.authType"
                    , tv."createdAt" as "vote.createdAt"
                    , tv."delegationIsAllowed" as "vote.delegationIsAllowed"
                    , tv."description" as "vote.description"
                    , tv."endsAt" as "vote.endsAt"
                    , tv."reminderSent" AS "vote.reminderSent"
                    , tv."reminderTime" AS "vote.reminderTime"
                    , tv."maxChoices" as "vote.maxChoices"
                    , tv."minChoices" as "vote.minChoices"
                    , tv."type" as "vote.type"
                    , tv."autoClose" as "vote.autoClose"
                `;
            }
            if (include.indexOf('event') > -1) {
                join += `
                    LEFT JOIN (
                        SELECT COUNT(events.id) as count,
                        events."topicId"
                        FROM "TopicEvents" events
                        WHERE events."topicId" = :topicId
                        AND events."deletedAt" IS NULL
                        GROUP BY events."topicId"
                    ) as te ON te."topicId" = t.id
                    `;
                returncolumns += `
                    , COALESCE(te.count, 0)::integer AS "events.count"
                    `;
            }
        }

        // Raw SQL: aggregates topic, member counts, authors JSON, latest vote/ideation/discussion/report for public view
        const [topic] = await db
            .query(
                `SELECT
                     t.id,
                     t.title,
                     t.intro,
                     t.description,
                     t.status,
                     t.visibility,
                     t.categories,
                     t.contact,
                     t.country,
                     t."imageUrl",
                     t.language,
                     t."endsAt",
                     t."padUrl",
                     t."sourcePartnerId",
                     t."sourcePartnerObjectId",
                     t."updatedAt",
                     t."createdAt",
                     t."hashtag",
                     c.id as "creator.id",
                     c.name as "creator.name",
                     c.company as "creator.company",
                     'none' as "permission.level",
                     muc.count as "members.users.count",
                     COALESCE(mgc.count, 0) as "members.groups.count",
                     tv."voteId",
                     td."discussionId",
                     ti."ideationId",
                     tr."id" AS "report.id",
                     tr."moderatedReasonType" AS "report.moderatedReasonType",
                     tr."moderatedReasonText" AS "report.moderatedReasonText",
                     au.authors
                     ${returncolumns}
                FROM "Topics" t
                    LEFT JOIN "Users" c ON (c.id = t."creatorId")
                    LEFT JOIN (
                        SELECT tmu."topicId", COUNT(tmu."memberId") AS "count" FROM (
                            SELECT
                                tmuu."topicId",
                                tmuu."userId" AS "memberId"
                            FROM "TopicMemberUsers" tmuu
                            WHERE tmuu."deletedAt" IS NULL
                            UNION
                            SELECT
                                tmg."topicId",
                                gm."userId" AS "memberId"
                            FROM "TopicMemberGroups" tmg
                                LEFT JOIN "GroupMemberUsers" gm ON (tmg."groupId" = gm."groupId")
                                JOIN "Groups" gr on gr.id = tmg."groupId"
                            WHERE tmg."deletedAt" IS NULL
                            AND gm."deletedAt" IS NULL
                            AND gr."deletedAt" IS NULL
                        ) AS tmu GROUP BY "topicId"
                    ) AS muc ON (muc."topicId" = t.id)
                    LEFT JOIN (
                        SELECT tmgc."topicId", count(tmgc."groupId") AS "count"
                        FROM "TopicMemberGroups" tmgc
                        JOIN "Groups" gc
                            ON gc.id = tmgc."groupId"
                        WHERE tmgc."deletedAt" IS NULL
                        AND gc."deletedAt" IS NULL
                        GROUP BY tmgc."topicId"
                    ) AS mgc ON (mgc."topicId" = t.id)
                    LEFT JOIN (
                        SELECT
                            t.id as "topicId",
                            json_agg(u) as authors
                        FROM
                        "Topics" t
                        LEFT JOIN (SELECT id,  name FROM "Users") AS u
                        ON
                        u.id IN (SELECT unnest(t."authorIds"))
                        GROUP BY t.id
                    ) AS au ON au."topicId" = t.id
                    LEFT JOIN (
                        SELECT
                            tv."topicId",
                            tv."voteId",
                            v."authType",
                            v."createdAt",
                            v."delegationIsAllowed",
                            v."description",
                            v."endsAt",
                            v."reminderSent",
                            v."reminderTime",
                            v."maxChoices",
                            v."minChoices",
                            v."type",
                            v."autoClose"
                        FROM "TopicVotes" tv INNER JOIN
                            (
                                SELECT
                                    MAX("createdAt") as "createdAt",
                                    "topicId"
                                FROM "TopicVotes"
                                GROUP BY "topicId"
                            ) AS _tv ON (_tv."topicId" = tv."topicId" AND _tv."createdAt" = tv."createdAt")
                        LEFT JOIN "Votes" v
                                ON v.id = tv."voteId"
                    ) AS tv ON (tv."topicId" = t.id)
                    LEFT JOIN "TopicDiscussions" td ON td."topicId"=t.id
                    LEFT JOIN (
                        SELECT
                            ti."topicId",
                            ti."ideationId",
                            i."question",
                            i."createdAt",
                            i."deadline",
                            i."creatorId"
                        FROM "TopicIdeations" ti INNER JOIN
                            (
                                SELECT
                                    MAX("createdAt") as "createdAt",
                                    "topicId"
                                FROM "TopicIdeations"
                                GROUP BY "topicId"
                            ) AS _ti ON (_ti."topicId" = ti."topicId" AND _ti."createdAt" = ti."createdAt")
                        LEFT JOIN "Ideations" i
                                ON i.id = ti."ideationId"
                    ) AS ti ON (ti."topicId" = t.id)
                    LEFT JOIN "TopicReports" tr ON (tr."topicId" = t.id AND tr."resolvedById" IS NULL AND tr."deletedAt" IS NULL)
                    ${join}
                WHERE t.id = :topicId
                  AND t.visibility = 'public'
                  AND t."deletedAt" IS NULL
                  `,
                {
                    replacements: {
                        topicId: topicId
                    },
                    type: db.QueryTypes.SELECT,
                    raw: true,
                    nest: true
                }
            );

        if (!topic || (topic.visibility !== 'public' && topic.permission.level === TopicMemberUser.LEVELS.none)) {
            return;
        }

        topic.url = urlLib.getFe('/topics/:topicId', { topicId: topic.id });
        try {
            topic.revision = (await getCosEtherpad().topicPadRevisions(topicId)).revisions;
        } catch {
            logger.error('Failed to get topic pad revisions');
            topic.revision = [];
        }
        if (include && include.indexOf('vote') > -1 && topic.vote?.id) {
            const voteResults = await votesFacade.getVoteResults(topic.vote.id);
            const options = [];

            topic.vote.options.forEach((option) => {
                option = option.split(':');
                const o = {
                    id: option[0],
                    value: option[1],
                    ideaId: option[2] || null
                };
                if (voteResults?.length) {
                    const res = voteResults.find(opt => opt.optionId === o.id);
                    if (res) {
                        o.voteCount = res.voteCount;
                    }
                }
                options.push(o);
            });

            if (voteResults?.length) {
                topic.vote.votersCount = voteResults[0].votersCount;
            }

            topic.vote.options = {
                count: options.length,
                rows: options
            };

            if (!topic.report.id) {
                delete topic.report;
            }
        } else {
            delete topic.vote;

            if (!topic.report.id) {
                delete topic.report;
            }
        }

        return topic;
    };

    const readAuthTopic = async (topicId, include, user, partner) => {
        const votesFacade = getVotesFacade();
        try {
            await getTopicFacade().syncTopicAuthors(topicId);
        } catch (err) {
            logger.error('Failed to sync topic authors on auth read', topicId, err);
        }

        let join = '';
        let returncolumns = '';
        let authorColumns = ' u.id, u.name ';

        include = normalizeInclude(include);

        if (include.length) {
            if (include.indexOf('ideation') > -1) {
                returncolumns += `
                    , ti."question" as "ideation.question"
                    , ti."deadline" as "ideation.deadline"
                    , ti."creatorId" as "ideation.creatorId"
                    , ti."createdAt" as "ideation.createdAt"
                `;
            }
            if (include.indexOf('vote') > -1) {
                join += `
                    LEFT JOIN (
                        SELECT "voteId", to_json(array(
                            SELECT CONCAT(id, ':', value, ':', "ideaId")
                            FROM "VoteOptions"
                            WHERE "deletedAt" IS NULL AND vo."voteId"="voteId"
                        )) as "optionIds"
                        FROM "VoteOptions" vo
                        WHERE vo."deletedAt" IS NULL
                        GROUP BY "voteId"
                    ) AS vo ON vo."voteId"=tv."voteId" `;
                returncolumns += `
                    , vo."optionIds" as "vote.options"
                    , tv."voteId" as "vote.id"
                    , tv."authType" as "vote.authType"
                    , tv."createdAt" as "vote.createdAt"
                    , tv."reminderSent" AS "vote.reminderSent"
                    , tv."reminderTime" AS "vote.reminderTime"
                    , tv."delegationIsAllowed" as "vote.delegationIsAllowed"
                    , tv."description" as "vote.description"
                    , tv."endsAt" as "vote.endsAt"
                    , tv."maxChoices" as "vote.maxChoices"
                    , tv."minChoices" as "vote.minChoices"
                    , tv."type" as "vote.type"
                    , tv."autoClose" as "vote.autoClose"
                    `;
            }

            if (include.indexOf('event') > -1) {
                join += `
                    LEFT JOIN (
                        SELECT COUNT(events.id) as count,
                        events."topicId"
                        FROM "TopicEvents" events
                        WHERE events."topicId" = :topicId
                        AND events."deletedAt" IS NULL
                        GROUP BY events."topicId"
                    ) as te ON te."topicId" = t.id
                `;
                returncolumns += `
                    , COALESCE(te.count, 0)::integer AS "events.count"
                `;
            }
        }

        if (user.moderator) {
            returncolumns += `
            , c.email as "creator.email"
            , uc."connectionData"::jsonb->'phoneNumber' AS "creator.phoneNumber"
            `;

            returncolumns += `
            , tr."type" AS "report.type"
            , tr."text" AS "report.text"
            `;
            authorColumns += `
            , u.email
            `;
        }

        // Raw SQL: computes effective user/group permissions, authors JSON, join token, favourite, vote/ideation/discussion/report
        const result = await db.query(
            `SELECT
                    t.id,
                    t.title,
                    t.description,
                    t.intro,
                    t.status,
                    t.visibility,
                    t."imageUrl",
                    t.hashtag,
                    t.country,
                    t.contact,
                    t.language,
                    tj.token as "join.token",
                    tj.level as "join.level",
                    CASE
                    WHEN tf."topicId" = t.id THEN true
                    ELSE false
                    END as "favourite",
                    t.categories,
                    t."endsAt",
                    t."padUrl",
                    t."sourcePartnerId",
                    t."sourcePartnerObjectId",
                    t."createdAt",
                    t."updatedAt",
                    c.id as "creator.id",
                    c.name as "creator.name",
                    c.company as "creator.company",
                    COALESCE(
                        tmup.level,
                        tmgp.level,
                            'none'
                    ) as "permission.level",
                    muc.count as "members.users.count",
                    COALESCE(mgc.count, 0) as "members.groups.count",
                    tv."voteId",
                    td."discussionId",
                    ti."ideationId",
                    u.id as "user.id",
                    u.name as "user.name",
                    u.language as "user.language",
                    tr.id AS "report.id",
                    tr."moderatedReasonType" AS "report.moderatedReasonType",
                    tr."moderatedReasonText" AS "report.moderatedReasonText",
                    au.authors
                    ${returncolumns}
                FROM "Topics" t
                    LEFT JOIN (
                    SELECT
                        tmu."topicId",
                        tmu."userId",
                        tmu.level::text AS level
                    FROM "TopicMemberUsers" tmu
                    WHERE tmu."deletedAt" IS NULL
                ) AS tmup ON (tmup."topicId" = t.id AND tmup."userId" = :userId)
                LEFT JOIN (
                    SELECT
                        tmg."topicId",
                        gm."userId",
                        CASE WHEN t.status= 'draft' AND MAX(tmg.level) < 'edit' THEN 'none'
                        ELSE MAX(tmg.level)::text END AS level
                    FROM "TopicMemberGroups" tmg
                        LEFT JOIN "GroupMemberUsers" gm ON (tmg."groupId" = gm."groupId")
                        JOIN "Topics" t ON t.id=tmg."topicId"
                    WHERE tmg."deletedAt" IS NULL
                    AND gm."deletedAt" IS NULL
                    GROUP BY "topicId", "userId", t.status
                ) AS tmgp ON (tmgp."topicId" = t.id AND tmgp."userId" = :userId)
                LEFT JOIN "Users" c ON (c.id = t."creatorId")
                LEFT JOIN "UserConnections" uc ON (uc."userId" = t."creatorId")
                LEFT JOIN (
                    SELECT
                        t.id AS "topicId",
                        json_agg(u) as authors
                    FROM
                    "Topics" t
                    LEFT JOIN (SELECT ${authorColumns} FROM "Users" u ) u
                    ON
                    u.id IN (SELECT unnest(t."authorIds"))
                    GROUP BY t.id
                ) AS au ON au."topicId" = t.id
                LEFT JOIN (
                    SELECT tmu."topicId", COUNT(tmu."memberId") AS "count" FROM (
                        SELECT
                            tmuu."topicId",
                            tmuu."userId" AS "memberId"
                        FROM "TopicMemberUsers" tmuu
                        WHERE tmuu."deletedAt" IS NULL
                        UNION
                        SELECT
                            tmg."topicId",
                            gm."userId" AS "memberId"
                        FROM "TopicMemberGroups" tmg
                            LEFT JOIN "GroupMemberUsers" gm ON (tmg."groupId" = gm."groupId")
                            JOIN "Groups" gr ON gr.id = tmg."groupId"
                        WHERE tmg."deletedAt" IS NULL
                        AND gm."deletedAt" IS NULL
                        AND gr."deletedAt" IS NULL
                    ) AS tmu GROUP BY "topicId"
                ) AS muc ON (muc."topicId" = t.id)
                LEFT JOIN (
                    SELECT "topicId", count("groupId") AS "count"
                    FROM "TopicMemberGroups" tmg
                    JOIN "Groups" g ON tmg."groupId" = g.id
                    WHERE tmg."deletedAt" IS NULL
                    AND g."deletedAt" IS NULL
                    GROUP BY "topicId"
                ) AS mgc ON (mgc."topicId" = t.id)
                LEFT JOIN "Users" u ON (u.id = :userId)
                LEFT JOIN (
                    SELECT
                        tv."topicId",
                        tv."voteId",
                        v."authType",
                        v."createdAt",
                        v."delegationIsAllowed",
                        v."description",
                        v."endsAt",
                        v."maxChoices",
                        v."minChoices",
                        v."reminderSent",
                        v."reminderTime",
                        v."type",
                        v."autoClose"
                    FROM "TopicVotes" tv INNER JOIN
                        (
                            SELECT
                                MAX("createdAt") as "createdAt",
                                "topicId"
                            FROM "TopicVotes"
                            GROUP BY "topicId"
                        ) AS _tv ON (_tv."topicId" = tv."topicId" AND _tv."createdAt" = tv."createdAt")
                    LEFT JOIN "Votes" v
                            ON v.id = tv."voteId"
                ) AS tv ON (tv."topicId" = t.id)
                LEFT JOIN (
                    SELECT
                        ti."topicId",
                        ti."ideationId",
                        i."question",
                        i."createdAt",
                        i."deadline",
                        i."creatorId",
                        COALESCE(id."ideaCount", 0)::integer as "ideaCount"
                    FROM "TopicIdeations" ti INNER JOIN
                        (
                            SELECT
                                MAX("createdAt") as "createdAt",
                                "topicId"
                            FROM "TopicIdeations"
                            GROUP BY "topicId"
                        ) AS _ti ON (_ti."topicId" = ti."topicId" AND _ti."createdAt" = ti."createdAt")
                    LEFT JOIN "Ideations" i
                            ON i.id = ti."ideationId"
                    LEFT JOIN (
                        SELECT "ideationId",
                        COUNT("ideationId")::integer as "ideaCount"
                        FROM "Ideas"
                        WHERE "deletedAt" IS NULL AND status = 'published'
                        GROUP BY "ideationId"
                    ) id ON ti."ideationId" = id."ideationId"
                ) AS ti ON (ti."topicId" = t.id)
                LEFT JOIN "TopicDiscussions" td ON td."topicId" = t.id
                LEFT JOIN "TopicFavourites" tf ON tf."topicId" = t.id AND tf."userId" = :userId
                LEFT JOIN "TopicReports" tr ON (tr."topicId" = t.id AND tr."resolvedById" IS NULL AND tr."deletedAt" IS NULL)
                LEFT JOIN "TopicJoins" tj ON (tj."topicId" = t.id AND tj."deletedAt" IS NULL)
                ${join}
            WHERE t.id = :topicId
                AND t."deletedAt" IS NULL
            `,
            {
                replacements: {
                    topicId: topicId,
                    userId: user.id
                },
                type: db.QueryTypes.SELECT,
                raw: true,
                nest: true
            }
        );
        let topic;
        if (result && result.length && result[0] && (result[0].visibility === 'public' || result[0]?.permission?.level !== TopicMemberUser.LEVELS.none)) {
            topic = result[0];
        } else {
            logger.warn('Topic not found', topicId);
            return;
        }
        topic.padUrl = getCosEtherpad().getUserAccessUrl(topic, topic.user.id, topic.user.name, topic.user.language, partner);
        topic.url = urlLib.getFe('/topics/:topicId', { topicId: topic.id });

        if (topic.permission.level !== TopicMemberUser.LEVELS.admin) {
            topic.join.token = null;
            topic.join.level = null;
        }
        delete topic.user;

        if (include && include.indexOf('vote') > -1 && topic.vote && topic.vote.id) {
            const voteResult = await votesFacade.getVoteResults(topic.vote.id, user.id);
            const options = [];
            let hasVoted = false;

            topic.vote.options.forEach((option) => {
                option = option.split(':');
                const o = {
                    id: option[0],
                    value: option[1],
                    ideaId: option[2] || null
                };
                if (voteResult) {
                    const res = voteResult.find(opt => opt.optionId === o.id);
                    if (res) {
                        const count = parseInt(res.voteCount, 10);
                        if (count) {
                            o.voteCount = count;
                        }
                        if (res.selected) {
                            o.selected = res.selected;
                            hasVoted = true;
                        }
                    }
                }
                options.push(o);
            });

            if (voteResult && voteResult.length) {
                topic.vote.votersCount = voteResult[0].votersCount;
            }

            if (topic.vote.authType === Vote.AUTH_TYPES.hard && hasVoted) {
                topic.vote.downloads = {
                    bdocVote: votesFacade.getBdocURL({
                        userId: user.id,
                        topicId: topicId,
                        voteId: topic.vote.id,
                        type: 'user'
                    })
                };
            }

            topic.vote.options = {
                count: options.length,
                rows: options
            };
        } else {
            delete topic.vote;
        }

        if (!topic.report.id) {
            delete topic.report;
        }

        return topic;
    };

    const listUserTopics = async (userId, partnerId, queryParams) => {
        const votesFacade = getVotesFacade();
        const limitDefault = 26;
        const limitMax = 500;
        const offset = parseOffset(queryParams.offset, 0);
        const limit = parseLimit(queryParams.limit, limitDefault, limitMax);

        let include = normalizeInclude(queryParams.include);

        const visibility = queryParams.visibility;
        const creatorId = queryParams.creatorId;
        let statuses = queryParams.statuses;
        const favourite = queryParams.favourite;
        const country = queryParams.country;
        const language = queryParams.language;
        const hasVoted = queryParams.hasVoted;
        const showModerated = queryParams.showModerated || false;
        if (statuses && !Array.isArray(statuses)) {
            statuses = [statuses];
        }
        validateStatuses(statuses);
        validateVisibility(visibility);

        let join = '';
        let returncolumns = '';

        let groupBy = '';
        if (include.indexOf('vote') > -1) {
            returncolumns += `
            , (
                SELECT to_json(
                    array (
                        SELECT concat(id, ':', value, ':', "ideaId")
                        FROM   "VoteOptions"
                        WHERE  "deletedAt" IS NULL
                        AND    "voteId" = tv."voteId"
                    )
                )
            ) as "vote.options"
            , tv."voteId" as "vote.id"
            , tv."authType" as "vote.authType"
            , tv."autoClose" as "vote.autoClose"
            , tv."createdAt" as "vote.createdAt"
            , tv."delegationIsAllowed" as "vote.delegationIsAllowed"
            , tv."description" as "vote.description"
            , tv."endsAt" as "vote.endsAt"
            , tv."reminderSent" as "vote.reminderSent"
            , tv."reminderTime" as "vote.reminderTime"
            , tv."maxChoices" as "vote.maxChoices"
            , tv."minChoices" as "vote.minChoices"
            , tv."type" as "vote.type"
            `;
            groupBy += `, tv."authType", tv."createdAt", tv."delegationIsAllowed", tv."description", tv."endsAt", tv."reminderSent", tv."reminderTime", tv."maxChoices", tv."minChoices", tv."type", tv."autoClose"`;
        }

        if (include.indexOf('event') > -1) {
            join += ` LEFT JOIN (
                        SELECT
                            COUNT(events.id) as count,
                            events."topicId"
                        FROM "TopicEvents" events
                        WHERE events."deletedAt" IS NULL
                        GROUP BY events."topicId"
                    ) AS te ON te."topicId" = t.id
            `;
            returncolumns += `
            , COALESCE(te.count, 0)::integer AS "events.count"
            `;
            groupBy += `, te.count`;
        }

        let where = ` t."deletedAt" IS NULL
                    AND t.title IS NOT NULL
                    AND COALESCE(tmup.level, tmgp.level, 'none')::"enum_TopicMemberUsers_level" > 'none'
                    AND (t.status <> 'draft' OR tmup.level IS NOT NULL OR COALESCE(tmgp.level, 'none')::"enum_TopicMemberUsers_level" >= 'edit') `;

        let categories = queryParams.categories;
        if (categories && !Array.isArray(categories)) {
            categories = [categories];
        }

        if (categories && categories.length) {
            where += `AND t."categories" @> ARRAY[:categories]::VARCHAR(255)[] `;
        }
        if (partnerId) {
            where += ` AND t."sourcePartnerId" = :partnerId `;
        }

        if (visibility) {
            where += ` AND t.visibility=:visibility `;
        }

        if (statuses && statuses.length) {
            where += ` AND t.status IN (:statuses) `;
        }

        if (favourite) {
            where += ` AND tf."topicId" = t.id AND tf."userId" = :userId`;
        }

        if (country) {
            where += ` AND t.country ILIKE :country `;
        }

        if (language) {
            where += ` AND t.language ILIKE :language `;
        }

        if (['true', '1'].includes(hasVoted)) {
            where += ` AND EXISTS (SELECT TRUE FROM "VoteLists" vl WHERE vl."voteId" = tv."voteId" AND vl."userId" = :userId LIMIT 1)`;
        } else if (['false', '0'].includes(hasVoted)) {
            where += ` AND tv."voteId" IS NOT NULL AND t.status = 'voting'::"enum_Topics_status" AND (tv."endsAt" IS NULL OR tv."endsAt" > NOW()) AND NOT EXISTS (SELECT TRUE FROM "VoteLists" vl WHERE vl."voteId" = tv."voteId" AND vl."userId" = :userId LIMIT 1)`;
        } else {
            logger.warn(`Ignored parameter "voted" as invalid value "${hasVoted}" was provided`);
        }

        if (!showModerated || showModerated === 'false') {
            where += ` AND (tr."moderatedAt" IS NULL OR tr."resolvedAt" IS NOT NULL) `;
        } else {
            where += ` AND (tr."moderatedAt" IS NOT NULL AND tr."resolvedAt" IS NULL) `;
            returncolumns += `
            ,tr.id AS "report.id"
            ,tr."moderatedReasonType" AS "report.moderatedReasonType"
            ,tr."moderatedReasonText" AS "report.moderatedReasonText"
            `;
        }

        if (creatorId) {
            if (creatorId === userId) {
                where += ` AND c.id =:creatorId `;
            } else {
                const err = new Error('No rights!');
                err.validationError = true;
                throw err;
            }
        }

        const rawTitle = queryParams.title || queryParams.search;
        const userTitleMatch = buildMultiWordIlike('t.title', rawTitle, 'userTitleTok');
        if (userTitleMatch.clause) {
            where += ` AND ${userTitleMatch.clause} `;
        }

        const orderBy = queryParams.orderBy;
        const order = (queryParams.order?.toLowerCase() === 'desc') ? 'DESC' : 'ASC';
        let orderSql = ` ORDER BY `;
        if (orderBy) {
            switch (orderBy) {
                case 'membersCount':
                    orderSql += ` t."memberCount" ${order} `;
                    break;
                case 'created':
                    orderSql += ` t."createdAt" ${order} `;
                    break;
                default:
                    orderSql += ` t."updatedAt" DESC `;
            }
        } else {
            orderSql += ` CASE WHEN t.status = 'ideation' THEN 1
                WHEN t.status = 'inProgress' THEN 2
                WHEN t.status = 'voting' THEN 3
                WHEN t.status = 'followUp' THEN 4
                WHEN t.status = 'draft' THEN 5
                ELSE 6
            END ASC, t."updatedAt" DESC `;
        }

        // Raw SQL: paginated user topics with permission-gated join tokens, group membership aggregation, and window countTotal
        const query = `
                SELECT
                     t.id,
                     t.title,
                     t.description,
                     t.status,
                     t.visibility,
                     t.hashtag,
                     t."imageUrl",
                     t.contact,
                     t.intro,
                     t.country,
                     t.language,
                     CASE
                     WHEN COALESCE(tmup.level, tmgp.level, 'none') = 'admin' THEN tj.token
                     ELSE NULL
                     END as "join.token",
                     CASE
                     WHEN COALESCE(tmup.level, tmgp.level, 'none') = 'admin' THEN tj.level
                     ELSE NULL
                     END as "join.level",
                     CASE
                        WHEN tf."topicId" = t.id THEN true
                        ELSE false
                     END as "favourite",
                     t.categories,
                     t."sourcePartnerId",
                     t."sourcePartnerObjectId",
                     t."endsAt",
                     t."createdAt",
                     t."updatedAt",
                     c.id as "creator.id",
                     c.name as "creator.name",
                     c.company as "creator.company",
                     COALESCE(tmup.level, tmgp.level, 'none') as "permission.level",
                     t."memberCount" as "members.users.count",
                     COALESCE(mgc.count, 0) as "members.groups.count",
                     tv."voteId" as "voteId",
                     tv."voteId" as "vote.id",
                     ti."ideationId" as "ideationId",
                     ti."ideationId" as "ideation.id",
                     ti."ideaCount"::integer as "ideation.ideas.count",
                     COALESCE(t."lastActivityAt", t."updatedAt") as "lastActivity",
                     CASE WHEN t.status = 'voting' THEN 1
                        WHEN t.status = 'inProgress' THEN 2
                        WHEN t.status = 'followUp' THEN 3
                     ELSE 4
                     END AS "order",
                     t."commentCount" AS "comments.count",
                     count(*) OVER()::integer AS "countTotal",
                     NULL AS "comments.lastCreatedAt"
                    ${returncolumns}
                FROM "Topics" t
                    LEFT JOIN (
                        SELECT
                            tmu."topicId",
                            tmu."userId",
                            tmu.level::text AS level
                        FROM "TopicMemberUsers" tmu
                        WHERE tmu."deletedAt" IS NULL
                    ) AS tmup ON (tmup."topicId" = t.id AND tmup."userId" = :userId)
                    LEFT JOIN "TopicReports" tr ON (tr."topicId" = t.id AND tr."resolvedById" IS NULL AND tr."deletedAt" IS NULL)
                    LEFT JOIN (
                        SELECT
                            tmg."topicId",
                            gm."userId",
                            MAX(tmg.level)::text AS level
                        FROM "TopicMemberGroups" tmg
                            LEFT JOIN "GroupMemberUsers" gm ON (tmg."groupId" = gm."groupId")
                        WHERE tmg."deletedAt" IS NULL
                        AND gm."deletedAt" IS NULL
                        GROUP BY "topicId", "userId"
                    ) AS tmgp ON (tmgp."topicId" = t.id AND tmgp."userId" = :userId)
                    LEFT JOIN "Users" c ON (c.id = t."creatorId")
                    LEFT JOIN (
                        SELECT
                            tmg."topicId",
                            count(tmg."groupId") AS "count"
                        FROM "TopicMemberGroups" tmg
                        JOIN "Groups" g ON (g.id = tmg."groupId")
                        WHERE tmg."deletedAt" IS NULL
                        AND g."deletedAt" IS NULL
                        GROUP BY tmg."topicId"
                    ) AS mgc ON (mgc."topicId" = t.id)
                    LEFT JOIN (
                        SELECT
                            tv."topicId",
                            tv."voteId",
                            v."authType",
                            v."createdAt",
                            v."delegationIsAllowed",
                            v."description",
                            v."endsAt",
                            v."reminderSent",
                            v."reminderTime",
                            v."maxChoices",
                            v."minChoices",
                            v."type",
                            v."autoClose"
                        FROM "TopicVotes" tv INNER JOIN
                            (
                                SELECT
                                    MAX("createdAt") as "createdAt",
                                    "topicId"
                                FROM "TopicVotes"
                                GROUP BY "topicId"
                            ) AS _tv ON (_tv."topicId" = tv."topicId" AND _tv."createdAt" = tv."createdAt")
                        LEFT JOIN "Votes" v
                                ON v.id = tv."voteId"
                    ) AS tv ON (tv."topicId" = t.id)
                    LEFT JOIN (
                    SELECT
                        ti."topicId",
                        ti."ideationId",
                        i."question",
                        i."createdAt",
                        i."deadline",
                        i."creatorId",
                        COALESCE(id."ideaCount", 0)::integer as "ideaCount"
                    FROM "TopicIdeations" ti INNER JOIN
                        (
                            SELECT
                                MAX("createdAt") as "createdAt",
                                "topicId"
                            FROM "TopicIdeations"
                            GROUP BY "topicId"
                        ) AS _ti ON (_ti."topicId" = ti."topicId" AND _ti."createdAt" = ti."createdAt")
                    LEFT JOIN "Ideations" i
                            ON i.id = ti."ideationId"
                    LEFT JOIN (
                        SELECT "ideationId",
                        COUNT("ideationId")::integer as "ideaCount"
                        FROM "Ideas"
                        WHERE "deletedAt" IS NULL AND status = 'published'
                        GROUP BY "ideationId"
                    ) id ON ti."ideationId" = id."ideationId"
                    ) AS ti ON (ti."topicId" = t.id)
                    LEFT JOIN "TopicFavourites" tf ON (tf."topicId" = t.id AND tf."userId" = :userId)
                    LEFT JOIN "TopicJoins" tj ON (tj."topicId" = t.id AND tj."deletedAt" IS NULL)
                    ${join}
                WHERE ${where}
                GROUP BY t.id, tr.id, tr."moderatedReasonType", tr."moderatedReasonText", ti."ideationId", ti."ideaCount", tj."token", tj.level, c.id, mgc.count, tv."voteId", tmup.level, tmgp.level, tf."topicId"
                ${groupBy}
                ${orderSql}
                OFFSET :offset LIMIT :limit
            ;`;

        const rows = await db
            .query(
                query,
                {
                    replacements: {
                        categories: categories,
                        userId: userId,
                        partnerId: partnerId,
                        visibility: visibility,
                        statuses: statuses,
                        creatorId: creatorId,
                        ...userTitleMatch.replacements,
                        language: language,
                        country: country,
                        offset: offset,
                        limit: limit
                    },
                    type: db.QueryTypes.SELECT,
                    raw: true,
                    nest: true
                }
            );
        const rowCount = rows.length;

        const result = {
            count: rowCount,
            countTotal: rowCount,
            rows: []
        };

        if (rowCount > 0) {
            const topicIds = rows.map((t) => t.id);
            const voteIds = include.indexOf('vote') > -1
                ? rows.map((t) => t.vote?.id).filter(Boolean)
                : [];
            const [commentCountsByTopicId, voteResultsByVoteId] = await Promise.all([
                getDiscussionCommentCountsByTopicIds(topicIds),
                include.indexOf('vote') > -1
                    ? votesFacade.getVotesResultsByVoteIds(voteIds, userId)
                    : Promise.resolve(new Map())
            ]);

            rows.forEach((topic) => {
                result.countTotal = topic.countTotal;
                delete topic.countTotal;
                topic.url = urlLib.getFe('/topics/:topicId', { topicId: topic.id });
                topic.comments = {
                    ...(topic.comments || {}),
                    count: commentCountsByTopicId.get(topic.id) ?? 0
                };

                if (!topic.vote || !topic.vote.id) {
                    delete topic.vote;
                } else if (include.indexOf('vote') > -1) {
                    const topicVoteResults = voteResultsByVoteId.get(topic.vote.id) || [];
                    const options = [];
                    if (topic.vote.options) {
                        topic.vote.options.forEach(function (voteOption) {
                            const o = {};
                            const optText = voteOption.split(':');
                            o.id = optText[0];
                            o.value = optText[1];
                            o.ideaId = optText[2] || null;
                            if (topicVoteResults.length) {
                                const voteResult = topicVoteResults.find(opt => opt.optionId === optText[0]);
                                if (voteResult) {
                                    o.voteCount = parseInt(voteResult.voteCount, 10);
                                    if (voteResult.selected) {
                                        o.selected = voteResult.selected;
                                    }
                                }
                            }

                            options.push(o);
                        });
                    }
                    topic.vote.votersCount = topicVoteResults.length
                        ? parseInt(topicVoteResults[0].votersCount, 10)
                        : 0;
                    topic.vote.options = {
                        count: options.length,
                        rows: options
                    };
                }
            });
            result.rows = rows;
        }

        return result;
    };

    const listPublicTopics = async (queryParams) => {
        const votesFacade = getVotesFacade();
        const limitMax = 500;
        const limitDefault = 26;
        let join = '';
        let groupBy = '';
        let returncolumns = '';
        const showModerated = queryParams.showModerated || false;
        const country = queryParams.country;
        const language = queryParams.language;

        const offset = parseOffset(queryParams.offset, 0);
        const limit = parseLimit(queryParams.limit, limitDefault, limitMax);
        const orderBy = queryParams.orderBy;
        const order = (queryParams.order?.toLowerCase() === 'asc') ? 'ASC' : 'DESC';
        let orderSql = ` ORDER BY `;
        switch (orderBy) {
            case 'membersCount':
                orderSql += ` t."memberCount" ${order} `;
                break;
            case 'created':
                orderSql += ` t."createdAt" ${order} `;
                break;
            default:
                orderSql += ` "lastActivity" ${order} `;
        }

        let statuses = queryParams.statuses;
        if (statuses && !Array.isArray(statuses)) {
            statuses = [statuses];
        }
        validateStatuses(statuses);

        const include = normalizeInclude(queryParams.include);

        if (include.length) {
            if (include.indexOf('vote') > -1) {
                returncolumns += `
                , (
                    SELECT to_json(
                        array (
                            SELECT concat(id, ':', value, ':', "ideaId")
                            FROM   "VoteOptions"
                            WHERE  "deletedAt" IS NULL
                            AND    "voteId" = tv."voteId"
                        )
                    )
                ) as "vote.options"
                , tv."voteId" as "vote.id"
                , tv."authType" as "vote.authType"
                , tv."createdAt" as "vote.createdAt"
                , tv."autoClose" as "vote.autoClose"
                , tv."delegationIsAllowed" as "vote.delegationIsAllowed"
                , tv."description" as "vote.description"
                , tv."endsAt" as "vote.endsAt"
                , tv."maxChoices" as "vote.maxChoices"
                , tv."minChoices" as "vote.minChoices"
                , tv."type" as "vote.type"
                `;
                groupBy += `,tv."authType", tv."createdAt", tv."delegationIsAllowed", tv."description", tv."endsAt", tv."maxChoices", tv."minChoices", tv."type", tv."autoClose" `;
            }
            if (include.indexOf('event') > -1) {
                join += `LEFT JOIN (
                            SELECT
                                COUNT(events.id) as count,
                                events."topicId"
                            FROM "TopicEvents" events
                            WHERE events."deletedAt" IS NULL
                            GROUP BY events."topicId"
                        ) AS te ON te."topicId" = t.id
                `;
                returncolumns += `
                , COALESCE(te.count, 0)::integer AS "events.count"
                `;
                groupBy += `,te."count" `;
            }
        }

        let categories = queryParams.categories;
        if (categories && !Array.isArray(categories)) {
            categories = [categories];
        }

        let where = ` t.visibility = '${Topic.VISIBILITY.public}'
            AND t.title IS NOT NULL
            AND t.status !='${Topic.STATUSES.draft}'
            AND t."deletedAt" IS NULL `;

        if (categories && categories.length) {
            where += ' AND t."categories" @> ARRAY[:categories]::VARCHAR(255)[] ';
        }

        if (!showModerated || showModerated === 'false') {
            where += 'AND (tr."moderatedAt" IS NULL OR tr."resolvedAt" IS NOT NULL OR tr."deletedAt" IS NOT NULL) ';
        } else {
            where += 'AND tr."moderatedAt" IS NOT NULL AND tr."resolvedAt" IS NULL AND tr."deletedAt" IS NULL ';
            returncolumns += `
            ,tr.id AS "report.id"
            ,tr."moderatedReasonType" AS "report.moderatedReasonType"
            ,tr."moderatedReasonText" AS "report.moderatedReasonText"
            `;
        }

        if (statuses && statuses.length) {
            where += ' AND t.status IN (:statuses)';
        }

        if (country) {
            where += ` AND t.country ILIKE :country `;
        }

        if (language) {
            where += ` AND t.language ILIKE :language `;
        }

        let sourcePartnerId = queryParams.sourcePartnerId;
        if (sourcePartnerId) {
            if (!Array.isArray(sourcePartnerId)) {
                sourcePartnerId = [sourcePartnerId];
            }
            if (sourcePartnerId.some((id) => typeof id !== 'string' || !validator.isUUID(id))) {
                throw DomainError.badRequest('Invalid value for property "sourcePartnerId".');
            }
            where += ' AND t."sourcePartnerId" IN (:partnerId)';
        }

        const rawPublicTitle = queryParams.title || queryParams.search;
        const publicTitleMatch = buildMultiWordIlike('t.title', rawPublicTitle, 'pubTitleTok');
        if (publicTitleMatch.clause) {
            where += ` AND ${publicTitleMatch.clause} `;
        }

        // Raw SQL: paginated public topics without exposing private join tokens, with latest vote/ideation and window countTotal
        const query = `
                SELECT
                    t.id,
                    t.title,
                    t.description,
                    t.status,
                    t.visibility,
                    t.hashtag,
                    t.categories,
                    t."endsAt",
                    t.contact,
                    t.country,
                    t.language,
                    t.intro,
                    t."imageUrl",
                    t."createdAt",
                    t."updatedAt",
                    t."sourcePartnerId",
                    t."sourcePartnerObjectId",
                    c.id as "creator.id",
                    c.name as "creator.name",
                    COALESCE(t."lastActivityAt", t."updatedAt") as "lastActivity",
                    c.company as "creator.company",
                    t."memberCount" as "members.users.count",
                    COALESCE(mgc.count, 0) as "members.groups.count",
                    CASE WHEN t.status = 'ideation' THEN 1
                        WHEN t.status = 'inProgress' THEN 2
                        WHEN t.status = 'voting' THEN 3
                        WHEN t.status = 'followUp' THEN 4
                    ELSE 5
                    END AS "order",
                    tv."voteId",
                    t."commentCount" AS "comments.count",
                    NULL AS "comments.lastCreatedAt",
                    ti."ideationId" as "ideationId",
                    ti."ideationId" as "ideation.id",
                    ti."ideaCount"::integer as "ideation.ideas.count",
                    count(*) OVER()::integer AS "countTotal"
                    ${returncolumns}
                FROM "Topics" t
                    LEFT JOIN "Users" c ON (c.id = t."creatorId")
                    LEFT JOIN "TopicReports" tr ON (tr."topicId" = t.id AND tr."resolvedById" IS NULL AND tr."deletedAt" IS NULL)
                    LEFT JOIN (
                        SELECT tmg."topicId", count(tmg."groupId")::integer AS "count"
                        FROM "TopicMemberGroups" tmg
                        JOIN "Groups" g
                            ON g.id = tmg."groupId"
                        WHERE tmg."deletedAt" IS NULL
                        AND g."deletedAt" IS NULL
                        GROUP BY tmg."topicId"
                    ) AS mgc ON (mgc."topicId" = t.id)
                    LEFT JOIN (
                        SELECT
                            tv."topicId",
                            tv."voteId",
                            v."authType",
                            v."createdAt",
                            v."delegationIsAllowed",
                            v."description",
                            v."endsAt",
                            v."maxChoices",
                            v."minChoices",
                            v."type",
                            v."autoClose"
                        FROM "TopicVotes" tv INNER JOIN
                            (
                                SELECT
                                    MAX("createdAt") as "createdAt",
                                    "topicId"
                                FROM "TopicVotes"
                                GROUP BY "topicId"
                            ) AS _tv ON (_tv."topicId" = tv."topicId" AND _tv."createdAt" = tv."createdAt")
                        LEFT JOIN "Votes" v
                                ON v.id = tv."voteId"
                    ) AS tv ON (tv."topicId" = t.id)
                    LEFT JOIN (
                        SELECT
                            ti."topicId",
                            ti."ideationId",
                            i."createdAt",
                            i."deadline",
                            i."creatorId",
                            COALESCE(id."ideaCount", 0)::integer as "ideaCount"
                        FROM "TopicIdeations" ti INNER JOIN
                            (
                                SELECT
                                    MAX("createdAt") as "createdAt",
                                    "topicId"
                                FROM "TopicIdeations"
                                GROUP BY "topicId"
                            ) AS _ti ON (_ti."topicId" = ti."topicId" AND _ti."createdAt" = ti."createdAt")
                        LEFT JOIN "Ideations" i
                                ON i.id = ti."ideationId"
                        LEFT JOIN (
                            SELECT "ideationId",
                            COUNT("ideationId")::integer as "ideaCount"
                            FROM "Ideas"
                            WHERE "deletedAt" IS NULL AND status = 'published'
                            GROUP BY "ideationId"
                        ) id ON ti."ideationId" = id."ideationId"
                    ) AS ti ON (ti."topicId" = t.id)
                    ${join}
                WHERE ${where}
                GROUP BY t.id, tr.id, tr."moderatedReasonType", tr."moderatedReasonText", ti."ideationId", ti."ideaCount", c.id, mgc.count, tv."voteId"
                ${groupBy}
                ${orderSql}
                LIMIT :limit OFFSET :offset
            ;`;
        const topics = await db
            .query(
                query,
                {
                    replacements: {
                        partnerId: sourcePartnerId,
                        categories: categories,
                        statuses: statuses,
                        limit: limit,
                        ...publicTitleMatch.replacements,
                        offset: offset,
                        country: country,
                        language: language
                    },
                    type: db.QueryTypes.SELECT,
                    raw: true,
                    nest: true
                }
            );
        if (!topics) {
            return null;
        }

        let countTotal = 0;
        if (topics && topics.length) {
            const topicIds = topics.map((t) => t.id);
            const voteIds = include.indexOf('vote') > -1
                ? topics.map((t) => t.vote?.id).filter(Boolean)
                : [];
            const [commentCountsByTopicId, voteResultsByVoteId] = await Promise.all([
                getDiscussionCommentCountsByTopicIds(topicIds),
                include.indexOf('vote') > -1
                    ? votesFacade.getVotesResultsByVoteIds(voteIds, null)
                    : Promise.resolve(new Map())
            ]);

            countTotal = topics[0].countTotal;
            topics.forEach(function (topic) {
                topic.url = urlLib.getFe('/topics/:topicId', { topicId: topic.id });

                delete topic.countTotal;
                topic.comments = {
                    ...(topic.comments || {}),
                    count: commentCountsByTopicId.get(topic.id) ?? 0
                };

                if (include.indexOf('vote') > -1 && topic.vote && topic.vote.id) {
                    const topicVoteResults = voteResultsByVoteId.get(topic.vote.id) || [];
                    const options = [];
                    if (topic.vote.options) {
                        topic.vote.options.forEach(function (voteOption) {
                            const o = {};
                            const optText = voteOption.split(':');
                            o.id = optText[0];
                            o.value = optText[1];
                            o.ideaId = optText[2];
                            if (topicVoteResults.length) {
                                const result = topicVoteResults.find(opt => opt.optionId === optText[0]);
                                if (result) {
                                    o.voteCount = parseInt(result.voteCount, 10);
                                }
                            }
                            options.push(o);
                        });
                    }
                    topic.vote.votersCount = topicVoteResults.length
                        ? parseInt(topicVoteResults[0].votersCount, 10)
                        : 0;
                    topic.vote.options = {
                        count: options.length,
                        rows: options
                    };
                } else {
                    delete topic.vote;
                }
            });
        }

        return {
            countTotal: countTotal,
            count: topics.length,
            rows: topics
        };
    };

    return {
        readPublicTopic,
        readAuthTopic,
        listUserTopics,
        listPublicTopics
    };
};
