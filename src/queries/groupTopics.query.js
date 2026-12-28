'use strict';

const DomainError = require('../shared/utils/DomainError');
const { parseLimit, parseOffset } = require('../shared/utils/pagination');

/**
 * Query model for listing Topics belonging to a Group.
 * Separated from group write services so Group does not couple directly to Vote internals.
 *
 * @param {object} app Express/container application instance
 * @returns {object}
 */
module.exports = function createGroupTopicsQuery (app) {
    const logger = app.get('logger');
    const models = app.get('models');
    const db = models.sequelize;
    const _ = app.get('lodash');
    const urlLib = app.get('urlLib');
    const getVotesFacade = () => app.get('votesFacade') || app.get('voteService');

    const Group = models.Group;
    const TopicMemberGroup = models.TopicMemberGroup;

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

    const listGroupMemberTopics = async function ({ groupId, userId = null, visibility, query = {} }) {
        const limitDefault = 8;
        const limitMax = 100;

        const group = await Group.findOne({
            where: {
                id: groupId
            }
        });
        if (!group) {
            throw DomainError.notFound();
        }
        if (!userId && group.visibility !== Group.VISIBILITY.public) {
            throw DomainError.notFound();
        }

        const offset = parseOffset(query.offset, 0);
        const search = query.search;
        const limit = parseLimit(query.limit, limitDefault, limitMax, { overMaxStrategy: 'clamp' });

        let where = '';
        let join = '';
        let returncolumns = '';
        if (search) {
            where = ' AND t.title ILIKE :search ';
        }

        const creatorId = query.creatorId;
        let statuses = query.statuses;
        const favourite = query.favourite;
        const country = query.country;
        const language = query.language;
        const hasVoted = query.hasVoted; // Filter out Topics where User has participated in the voting process.
        const showModerated = query.showModerated || false;
        const orderBy = query.orderBy;
        let sortOrder = query.order || 'ASC';
        if (sortOrder && ['asc', 'desc'].indexOf(sortOrder.toLowerCase()) === -1) {
            sortOrder = 'ASC';
        }

        let sortSql = ' ORDER BY ';
        let groupBy = '';

        if (orderBy) {
            switch (orderBy) {
                case 'title':
                    sortSql += ` t.title ${sortOrder}`;
                    break;
                case 'status':
                    sortSql += ` t.status ${sortOrder} `;
                    break;
                case 'favourite':
                    sortSql += ` favourite ${sortOrder} `;
                    break;
                case 'lastActivity':
                    sortSql += ` "lastActivity" ${sortOrder}`;
                    break;
                case 'membersCount':
                    sortSql += ` muc.count ${sortOrder} `;
                    break;
                case 'created':
                    sortSql += ` t."createdAt" ${sortOrder} `;
                    break;
                default:
                    sortSql += ' "order" ASC, t."updatedAt" DESC ';
            }
        } else {
            if (userId) {
                sortSql += 'favourite DESC, ';
            }
            sortSql += 't."updatedAt" DESC';
        }

        if (statuses) {
            if (!Array.isArray(statuses)) {
                statuses = [statuses];
            }

            if (statuses.length) {
                where += ' AND t.status IN (:statuses) ';
            }
        }

        const include = normalizeInclude(query.include);
        if (include.indexOf('vote') > -1) {
            returncolumns += `
            , (
                SELECT to_json(
                    array (
                        SELECT concat(id, ':', value)
                        FROM   "VoteOptions"
                        WHERE  "deletedAt" IS NULL
                        AND    "voteId" = tv."voteId"
                    )
                )
            ) as "vote.options"
            , tv."voteId" as "vote.id"
            , tv."authType" as "vote.authType"
            , tv."createdAt" as "vote.createdAt"
            , tv."delegationIsAllowed" as "vote.delegationIsAllowed"
            , tv."description" as "vote.description"
            , tv."endsAt" as "vote.endsAt"
            , tv."maxChoices" as "vote.maxChoices"
            , tv."minChoices" as "vote.minChoices"
            , tv."type" as "vote.type"
            `;
            groupBy += 'tv."authType", tv."createdAt", tv."delegationIsAllowed", tv."description", tv."endsAt", tv."maxChoices", tv."minChoices", tv."type", ';
        } else {
            returncolumns += ', tv."voteId"';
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
            groupBy += 'te."count", ';
        }

        let resolvedVisibility = visibility;
        if (!userId && resolvedVisibility) {
            resolvedVisibility = Group.VISIBILITY.public;
            where += ' AND t.status <> \'draft\' ';
        }
        if (resolvedVisibility) {
            where += ' AND t.visibility=:visibility ';
        }
        if (country) {
            where += ' AND t.country=:country ';
        }
        if (language) {
            where += ' AND t.language=:language ';
        }
        let defaultPermission = TopicMemberGroup.LEVELS.none;

        if (group.visibility === Group.VISIBILITY.public) {
            defaultPermission = TopicMemberGroup.LEVELS.read;
        }
        if (userId && ['true', '1'].includes(hasVoted)) {
            where += ' AND EXISTS (SELECT TRUE FROM "VoteLists" vl WHERE vl."voteId" = tv."voteId" AND vl."userId" = :userId LIMIT 1)';
        } else if (userId && ['false', '0'].includes(hasVoted)) {
            where += ' AND tv."voteId" IS NOT NULL AND t.status = \'voting\'::"enum_Topics_status" AND NOT EXISTS (SELECT TRUE FROM "VoteLists" vl WHERE vl."voteId" = tv."voteId" AND vl."userId" = :userId LIMIT 1)';
        } else {
            logger.warn(`Ignored parameter "voted" as invalid value "${hasVoted}" was provided`);
        }

        if (!showModerated || showModerated == 'false') {
            where += ' AND (tr."moderatedAt" IS NULL OR tr."resolvedAt" IS NOT NULL) ';
        } else {
            where += ' AND (tr."moderatedAt" IS NOT NULL AND tr."resolvedAt" IS NULL) ';
        }

        const replacements = {
            groupId: groupId,
            limit,
            offset,
            country,
            language,
            search: `%${search || ''}%`,
            statuses,
            visibility: resolvedVisibility,
            defaultPermission
        };
        let userSql = '';
        let fields = '';
        if (userId) {
            if (favourite) {
                where += ' AND tf."topicId" = t.id AND tf."userId" = :userId ';
            }
            if (creatorId) {
                if (creatorId === userId) {
                    where += ' AND u.id = :userId ';
                }
            }
            replacements.userId = userId;
            fields = ` CASE
                WHEN tf."topicId" = t.id THEN true
                ELSE false
            END as "favourite",
                lvl."permission.level",
                lvl."permission.levelGroup",`;
            where += 'AND COALESCE(lvl."permission.level", lvl."permission.levelGroup", :defaultPermission)::"enum_TopicMemberUsers_level" > \'none\'';
            userSql = `
            LEFT JOIN (
                SELECT
                    t.id as "topicId",
                    CASE WHEN t.status = 'draft' AND COALESCE(tmup.level, tmgp.level, 'read')::"enum_TopicMemberUsers_level" < 'edit' THEN 'none'
                    WHEN t.visibility = 'private' THEN COALESCE(tmup.level, tmgp.level, 'none')::text
                    ELSE COALESCE(tmup.level, tmgp.level, 'read')::text
                    END AS "permission.level",
                    CASE WHEN t.status = 'draft' AND COALESCE(tmgp.level, 'read')::"enum_TopicMemberUsers_level" < 'edit' THEN 'none'
                    ELSE COALESCE(tmgp.level, 'read')::text
                    END AS "permission.levelGroup"
                FROM "TopicMemberGroups" gt
                JOIN "Topics" t ON (t.id = gt."topicId")
                LEFT JOIN (
                    SELECT
                        tmu."topicId",
                        tmu."userId",
                        CASE WHEN t.status = 'draft' AND MAX(tmu.level)::"enum_TopicMemberUsers_level" < 'edit' THEN 'none'
                        ELSE MAX(tmu.level)::text END AS level
                    FROM "TopicMemberUsers" tmu
                    JOIN "Topics" t ON t.id=tmu."topicId"
                    WHERE tmu."deletedAt" IS NULL
                    GROUP BY "topicId", "userId", t.status
                 ) AS tmup ON (tmup."topicId" = t.id AND tmup."userId" = :userId)
                LEFT JOIN (
                     SELECT
                         tmg."topicId",
                         gm."userId",
                         CASE WHEN t.status = 'draft' AND MAX(gm.level) = 'admin' THEN 'admin'
                         WHEN t.status = 'draft' AND MAX(tmg.level) < 'edit' THEN 'none'
                         ELSE MAX(tmg.level)::text END AS level
                     FROM "TopicMemberGroups" tmg
                         LEFT JOIN "GroupMemberUsers" gm ON (tmg."groupId" = gm."groupId")
                         JOIN "Topics" t ON t.id=tmg."topicId"
                     WHERE tmg."deletedAt" IS NULL
                     AND gm."deletedAt" IS NULL
                     GROUP BY "topicId", "userId", t.status
                ) AS tmgp ON (tmgp."topicId" = t.id AND tmgp."userId" = :userId)
                WHERE gt."groupId" = :groupId
                    AND gt."deletedAt" IS NULL
                    AND t."deletedAt" IS NULL
                ) lvl ON lvl."topicId" = gt."topicId"
            LEFT JOIN "TopicFavourites" tf ON tf."topicId" = t.id AND tf."userId" = :userId `;
            groupBy += 'lvl."permission.level", lvl."permission.levelGroup", tf."topicId", ';
        }
        const topics = await db
            .query(
                `SELECT
                        t.id,
                        t.title,
                        t.visibility,
                        t.status,
                        t."imageUrl",
                        t.intro,
                        t.categories,
                        t.country,
                        t.language,
                        t.contact,
                        t."endsAt",
                        ${fields}
                        t.hashtag,
                        t."createdAt",
                        t."updatedAt",
                        CASE WHEN t.status = 'ideation' THEN 1
                            WHEN t.status = 'inProgress' THEN 2
                            WHEN t.status = 'voting' THEN 3
                            WHEN t.status = 'followUp' THEN 4
                        ELSE 5
                        END AS "order",
                        COALESCE(MAX(a."updatedAt"), t."updatedAt") as "lastActivity",
                        u.id as "creator.id",
                        u.name as "creator.name",
                        u.company as "creator.company",
                        u."imageUrl" as "creator.imageUrl",
                        muc.count as "members.users.count",
                        COALESCE(mgc.count, 0) as "members.groups.count",
                        ti."ideationId" as "ideationId",
                        ti."ideationId" as "ideation.id",
                        ti."ideaCount"::integer as "ideation.ideas.count",
                        count(*) OVER()::integer AS "countTotal"
                        ${returncolumns}
                    FROM "TopicMemberGroups" gt
                        JOIN "Topics" t ON (t.id = gt."topicId")
                        LEFT JOIN "TopicReports" tr ON  tr."topicId" = t.id
                        LEFT JOIN "Users" u ON (u.id = t."creatorId")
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
                                    JOIN "GroupMemberUsers" gm ON (tmg."groupId" = gm."groupId")
                                WHERE tmg."deletedAt" IS NULL
                                AND gm."deletedAt" IS NULL
                            ) AS tmu GROUP BY "topicId"
                        ) AS muc ON (muc."topicId" = t.id)
                        LEFT JOIN (
                            SELECT "topicId", count("groupId")::integer AS "count"
                            FROM "TopicMemberGroups"
                            WHERE "deletedAt" IS NULL
                            GROUP BY "topicId"
                        ) AS mgc ON (mgc."topicId" = t.id)
                        ${userSql}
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
                        LEFT JOIN "Activities" a ON ARRAY[t.id::text] <@ a."topicIds"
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
                    WHERE gt."groupId" = :groupId
                        AND gt."deletedAt" IS NULL
                        AND t."deletedAt" IS NULL
                        ${where}
                    GROUP BY t.id, u.id, tv."voteId", ${groupBy} muc.count, ti."ideationId", ti."ideaCount", mgc.count
                    ${sortSql}
                    LIMIT :limit
                    OFFSET :offset
                    ;`,
                {
                    replacements,
                    type: db.QueryTypes.SELECT,
                    raw: true,
                    nest: true
                }
            );
        let countTotal = 0;
        if (topics && topics.length) {
            const topicIds = topics.map((t) => t.id);
            const voteIds = include.indexOf('vote') > -1
                ? topics.map((t) => t.vote?.id).filter(Boolean)
                : [];
            const [commentCountsByTopicId, voteResultsByVoteId] = await Promise.all([
                getDiscussionCommentCountsByTopicIds(topicIds),
                include.indexOf('vote') > -1
                    ? getVotesFacade().getVotesResultsByVoteIds(voteIds, userId)
                    : Promise.resolve(new Map())
            ]);

            countTotal = topics[0].countTotal;
            topics.forEach(function (topic) {
                topic.url = urlLib.getFe('/topics/:topicId', { topicId: topic.id });

                delete topic.countTotal;
                topic.comments = {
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
                            if (topicVoteResults.length) {
                                const result = _.find(topicVoteResults, { optionId: optText[0] });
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
            countTotal,
            count: topics.length,
            rows: topics
        };
    };

    return {
        listGroupMemberTopics
    };
};
