'use strict';

const { MAX_OFFSET, parseLimit, parseOffset, parsePage } = require('../shared/utils/pagination');
const { escapeLike, tokenizeSearch, buildMultiWordIlike } = require('../shared/utils/search');

module.exports = function (app) {
    const models = app.get('models');
    const db = models.sequelize;
    const Op = db.Sequelize.Op;
    const User = models.User;
    const Group = models.Group;
    const Topic = models.Topic;

    const search = async (query, user) => {
        const rawStr = typeof query.str === 'string' ? query.str : ''; // Search string
        const searchTokens = tokenizeSearch(rawStr);
        const limitMax = 100;
        const limitDefault = 10;
        let userId = null;
        let partnerId = null;
        const searchResults = [];
        if (user) {
            userId = user.userId;
            partnerId = user.partnerId;
        }

        let include = query.include;
        const fields = [];
        const limit = parseLimit(query.limit, limitDefault, limitMax);
        const page = parsePage(query.page, 1);
        const offset = (query.offset !== undefined && query.offset !== '')
            ? parseOffset(query.offset, 0)
            : Math.min((page - 1) * limit, MAX_OFFSET);
        const params = Object.keys(query);
        let statuses;
        let queryStatuses = query.statuses;
        const pinned = query.pinned;

        if (queryStatuses) {
            if (!Array.isArray(queryStatuses)) {
                queryStatuses = [queryStatuses];
            }

            statuses = queryStatuses.filter(function (status) {
                return Object.keys(Topic.STATUSES).indexOf(status) > -1;
            });
        }

        if (include && !Array.isArray(include)) {
            include = [include];
        } else if (!include) {
            include = ['public.topic', 'public.group'];
        }
        include = include
            .flatMap((entry) => String(entry).split(','))
            .map((entry) => entry.trim())
            .filter(Boolean);

        params.forEach(function (param) {
            if (['str', 'include', 'limit', 'page'].indexOf(param) === -1) {
                fields.push(param);
            }
        });

        //Iterate through query include params and add querys to search array
        for (let i = 0; i < include.length; i++) {
            const term = include[i];
            const terms = term.split('.');
            let context = null;
            let model = null;

            if (terms.length === 2) {
                context = terms[0];
                model = terms[1];
            } else if (terms.length === 1) {
                context = 'public';
                model = terms[0];
            }

            if (context && model) {
                if (context === 'my') {
                    let levelComparer;
                    let level;

                    if (model === 'topic') {
                        levelComparer = '>';
                        level = 'none';
                        const topicTitleMatch = buildMultiWordIlike('t.title', rawStr, 'myTopicTok');
                        let myTopicWhere = ` t."deletedAt" IS NULL `;
                        if (topicTitleMatch.clause) {
                            myTopicWhere += ` AND ${topicTitleMatch.clause} `;
                        }

                        fields.forEach(function (field) {
                            const fieldBuild = field.split('.');
                            if (fieldBuild[0] === 'my' && fieldBuild[1] === 'topic') {
                                if (fieldBuild[2] === 'level' && query[field] !== 'none') {
                                    levelComparer = '>=';
                                    level = query[field];
                                }
                            }
                        });

                        myTopicWhere += `AND COALESCE(tmup.level, tmgp.level, 'none')::"enum_TopicMemberUsers_level" ${levelComparer} :level `;
                        // All partners should see only Topics created by their site, but our own app sees all.
                        if (partnerId) {
                            myTopicWhere += ` AND t."sourcePartnerId" = :partnerId `;
                        }

                        if (statuses && statuses.length) {
                            myTopicWhere += ` AND t.status IN (:statuses)`;
                        }

                        if (pinned) {
                            myTopicWhere += ` AND tf."topicId" = t.id AND tf."userId" = :userId`;
                        }

                        // TODO: NOT THE MOST EFFICIENT QUERY IN THE WORLD, tune it when time.
                        // TODO: That casting to "enum_TopicMemberUsers_level". Sequelize does not support naming enums, through inheritance I have 2 enums that are the same but with different name thus different type in PG. Feature request - https://github.com/sequelize/sequelize/issues/2577
                        const myTopicQuery = `
                                SELECT
                                    COUNT(t.id) OVER() as count,
                                    t.id,
                                    t.title,
                                    t.status,
                                    t.visibility,
                                    t.hashtag,
                                    CASE
                                    WHEN tf."topicId" = t.id THEN true
                                    ELSE false
                                    END as "pinned",
                                    t.categories,
                                    t."endsAt",
                                    t."createdAt",
                                    COALESCE(tmup.level, tmgp.level, 'none') as "permission.level",
                                    muc.count as "members.users.count",
                                    COALESCE(mgc.count, 0) as "members.groups.count",
                                    tv."voteId" as "voteId"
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
                                            MAX(tmg.level)::text AS level
                                        FROM "TopicMemberGroups" tmg
                                            LEFT JOIN "GroupMemberUsers" gm ON (tmg."groupId" = gm."groupId")
                                        WHERE tmg."deletedAt" IS NULL
                                        AND gm."deletedAt" IS NULL
                                        GROUP BY "topicId", "userId"
                                    ) AS tmgp ON (tmgp."topicId" = t.id AND tmgp."userId" = :userId)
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
                                        SELECT "topicId", count("groupId") AS "count"
                                        FROM "TopicMemberGroups"
                                        WHERE "deletedAt" IS NULL
                                        GROUP BY "topicId"
                                    ) AS mgc ON (mgc."topicId" = t.id)
                                    LEFT JOIN "TopicVotes" tv
                                        ON (tv."topicId" = t.id)
                                    LEFT JOIN "TopicFavourites" tf ON tf."topicId" = t.id AND tf."userId" = :userId
                                WHERE ${myTopicWhere}
                                GROUP BY t.id, tmup.level, tmgp.level, muc.count, mgc.count, tv."voteId", tf."topicId"
                                ORDER BY t."createdAt" DESC, t.title ASC
                                LIMIT :limit
                                OFFSET :offset
                            ;`;

                        const topicsResult = await db
                            .query(
                                myTopicQuery,
                                {
                                    replacements: {
                                        userId: userId,
                                        partnerId: partnerId,
                                        statuses: statuses,
                                        ...topicTitleMatch.replacements,
                                        level: level,
                                        limit: limit,
                                        offset: offset
                                    },
                                    type: db.QueryTypes.SELECT,
                                    raw: true,
                                    nest: true
                                }
                            );
                        const topics = {
                            count: 0,
                            rows: []
                        };

                        topicsResult.forEach(function (row) {
                            topics.count = row.count;
                            delete row.count;
                            topics.rows.push(row);
                        });

                        searchResults.push({
                            context: 'my',
                            topics: topics
                        });

                    } else if (model === 'group') {
                        let whereCondition = '';
                        level = 'read';
                        levelComparer = '>=';

                        fields.forEach(function (field) {
                            const fieldBuild = field.split('.');
                            if (fieldBuild[0] === 'my' && fieldBuild[1] === 'group') {
                                if (fieldBuild[2] === 'level') {
                                    level = query[field];
                                }
                            }
                        });

                        whereCondition += ` AND gm.level::"enum_GroupMemberUsers_level" ${levelComparer} :level `;

                        const groupNameMatch = buildMultiWordIlike('g.name', rawStr, 'myGroupTok');
                        const groupNameWhere = groupNameMatch.clause ? `${groupNameMatch.clause} AND ` : '';

                        const groupsResult = await db
                            .query(
                                `SELECT
                                        COUNT(g.id) OVER() as count,
                                        g.id,
                                        g.name,
                                        gm.level as "permission.level"
                                    FROM "Groups" g
                                        JOIN "GroupMemberUsers" gm ON (gm."groupId" = g.id)
                                    WHERE ${groupNameWhere} g."deletedAt" IS NULL
                                        AND gm."deletedAt" is NULL
                                        AND gm."userId" = :userId
                                        ${whereCondition}
                                            ORDER BY g."createdAt" DESC, g.name ASC
                                            LIMIT :limit
                                            OFFSET :offset
                                            ;`,
                                {
                                    replacements: {
                                        userId: userId,
                                        ...groupNameMatch.replacements,
                                        level: level,
                                        limit: limit,
                                        offset: offset
                                    },
                                    type: db.QueryTypes.SELECT,
                                    raw: true,
                                    nest: true,
                                    limit: limit,
                                    offset: offset
                                }
                            )
                        const groups = {
                            count: 0,
                            rows: []
                        };

                        groupsResult.forEach(function (row) {
                            groups.count = row.count;
                            delete row.count;
                            groups.rows.push(row);
                        });

                        searchResults.push({
                            context: 'my',
                            groups: groups
                        });
                    }
                }

                if (context === 'public') {
                    if (model === 'topic') {
                        const publicTopicWhere = {
                            visibility: Topic.VISIBILITY.public
                        };
                        if (searchTokens.length) {
                            publicTopicWhere[Op.and] = searchTokens.map((token) => ({
                                title: {
                                    [Op.iLike]: `%${escapeLike(token)}%`
                                }
                            }));
                        }
                        const publicTopicsResult = await Topic
                            .findAndCountAll({
                                where: publicTopicWhere,
                                attributes: ['id', 'title', 'status', 'visibility', 'hashtag', 'categories', 'endsAt', 'createdAt'],
                                limit: limit,
                                offset: offset,
                                order: [['createdAt', 'DESC'], ['title', 'ASC']]
                            });

                        searchResults.push({
                            context: 'public',
                            topics: publicTopicsResult,
                            status: statuses
                        });
                    } else if (model === 'group') {
                        const publicGroupWhere = {
                            visibility: Topic.VISIBILITY.public
                        };
                        if (searchTokens.length) {
                            publicGroupWhere[Op.and] = searchTokens.map((token) => ({
                                name: {
                                    [Op.iLike]: `%${escapeLike(token)}%`
                                }
                            }));
                        }
                        const publicGroupsResult = await Group
                            .findAndCountAll({
                                where: publicGroupWhere,
                                attributes: ['id', 'name'],
                                limit: limit,
                                offset: offset,
                                order: [['createdAt', 'DESC'], ['name', 'ASC']]
                            });

                        searchResults.push({
                            context: 'public',
                            groups: publicGroupsResult
                        });
                    }
                }
            }
        }

        const results = {};
        searchResults.forEach(function (row) {
            const keys = Object.keys(row);
            if (!results[row.context]) {
                results[row.context] = {};
            }
            results[row.context][keys[1]] = row[keys[1]];
        });

        return {
            results: results
        };
    };

    const searchUsers = async (str) => {
        let publicUserResult;

        if (str && typeof str === 'string' && str.length >= 5) {
            const escapedStr = escapeLike(str);
            publicUserResult = await User
                .findAndCountAll({
                    where: {
                        [Op.or]: [
                            {
                                name: {
                                    [Op.iLike]: escapedStr + '%'
                                }
                            },
                            {
                                email: {
                                    [Op.iLike]: escapedStr + '%'
                                }
                            }
                        ],
                        [Op.and]: [
                            {
                                preferences: {
                                    showInSearch: true
                                }
                            }
                        ]
                    },
                    attributes: ['id', 'name', 'email', 'company', 'imageUrl'],
                    limit: 5
                });
        }

        if (!publicUserResult) {
            publicUserResult = {
                rows: [],
                count: 0
            }
        }

        return {
            results: {
                public: {
                    users: publicUserResult
                }
            }
        };
    };

    return {
        search,
        searchUsers
    };
};
