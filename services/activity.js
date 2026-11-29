'use strict';

/**
 * Activity API-s
 */

module.exports = function (app) {
    const models = app.get('models');
    const db = models.sequelize;
    const _ = app.get('lodash');
    const validator = app.get('validator');
    const cosActivities = app.get('cosActivities');

    const Activity = models.Activity;
    const Group = models.Group;
    const User = models.User;
    const Topic = models.Topic;
    const GroupMemberUser = models.GroupMemberUser;
    const TopicMemberUser = models.TopicMemberUser;
    const TopicMemberGroup = models.TopicMemberGroup;
    const VoteUserContainer = models.VoteUserContainer;

    const ACTIVITY_FEED_ALLOWED_FILTERS = ['Topic', 'Group', 'DiscussionComment', 'Vote', 'User', 'VoteList'];

    const ACTIVITY_DATA_LATERAL_JOINS = `
        LEFT JOIN LATERAL (
            SELECT COALESCE(jsonb_agg(t.*), '[]'::jsonb) AS topics
            FROM "Topics" t
            WHERE ARRAY[t.id::text] <@ a."topicIds"
        ) dt ON true
        LEFT JOIN LATERAL (
            SELECT COALESCE(jsonb_agg(g.*), '[]'::jsonb) AS groups
            FROM "Groups" g
            WHERE ARRAY[g.id::text] <@ a."groupIds"
        ) dg ON true
        LEFT JOIN LATERAL (
            SELECT COALESCE(jsonb_agg(u.*), '[]'::jsonb) AS users
            FROM "Users" u
            WHERE ARRAY[u.id::text] <@ a."userIds"
        ) du ON true
    `;

    const buildUserScopeCtes = function (wherePartnerTopics, wherePartnerGroups) {
        return `
            user_topics AS (
                SELECT t.id AS "topicId"
                FROM "Topics" t
                LEFT JOIN (
                    SELECT "topicId", "userId", level::text AS level
                    FROM "TopicMemberUsers"
                    WHERE "deletedAt" IS NULL
                ) AS tmup ON (tmup."topicId" = t.id AND tmup."userId" = :userId::uuid)
                LEFT JOIN (
                    SELECT tmg."topicId", gm."userId", MAX(tmg.level)::text AS level
                    FROM "TopicMemberGroups" tmg
                    LEFT JOIN "GroupMemberUsers" gm ON (tmg."groupId" = gm."groupId")
                    WHERE tmg."deletedAt" IS NULL
                        AND gm."deletedAt" IS NULL
                    GROUP BY "topicId", "userId"
                ) AS tmgp ON (tmgp."topicId" = t.id AND tmgp."userId" = :userId::uuid)
                WHERE t.title IS NOT NULL
                    ${wherePartnerTopics}
                    AND COALESCE(tmup.level, tmgp.level, 'none')::"enum_TopicMemberUsers_level" > 'none'
                UNION
                SELECT id AS "topicId"
                FROM "Topics"
                WHERE "creatorId" = :userId::uuid
                    ${wherePartnerTopics.replace(/t\."sourcePartnerId"/g, '"sourcePartnerId"')}
            ),
            user_groups AS (
                SELECT g.id AS "groupId"
                FROM "Groups" g
                JOIN "GroupMemberUsers" gm ON (gm."groupId" = g.id)
                WHERE gm."deletedAt" IS NULL
                    AND gm."userId" = :userId::uuid
                    ${wherePartnerGroups}
                GROUP BY g.id
                UNION
                SELECT id AS "groupId"
                FROM "Groups"
                WHERE "creatorId" = :userId::uuid
                    ${wherePartnerGroups.replace(/g\."sourcePartnerId"/g, '"sourcePartnerId"')}
            ),
            user_activities AS (
                SELECT a.id, a.data, a."topicIds", a."groupIds", a."userIds", a."createdAt", a."updatedAt", a."deletedAt"
                FROM "Activities" a
                WHERE ARRAY[:userId::text] <@ a."userIds"
            ),
            user_as_actor_activities AS (
                SELECT a.id, a.data, a."topicIds", a."groupIds", a."userIds", a."createdAt", a."updatedAt", a."deletedAt"
                FROM "Activities" a
                WHERE a."actorType" = 'User' AND a."actorId" = :userId::text
            ),
            user_topic_activities AS (
                SELECT a.id, a.data, a."topicIds", a."groupIds", a."userIds", a."createdAt", a."updatedAt", a."deletedAt"
                FROM "Activities" a
                JOIN user_topics ut ON ARRAY[ut."topicId"::text] <@ a."topicIds"
            ),
            user_group_activities AS (
                SELECT a.id, a.data, a."topicIds", a."groupIds", a."userIds", a."createdAt", a."updatedAt", a."deletedAt"
                FROM "Activities" a
                JOIN user_groups ug ON ARRAY[ug."groupId"::text] <@ a."groupIds"
            )
        `;
    };

    const buildPublicScopeCtes = function (wherePartnerTopics, wherePartnerGroups) {
        return `
            public_topics AS (
                SELECT t.id AS "topicId"
                FROM "Topics" t
                WHERE t.title IS NOT NULL
                    AND t.visibility = 'public'
                    ${wherePartnerTopics}
            ),
            public_groups AS (
                SELECT g.id AS "groupId"
                FROM "Groups" g
                WHERE g."visibility" = 'public'
                    ${wherePartnerGroups}
                GROUP BY g.id
            ),
            public_topic_activities AS (
                SELECT a.id, a.data, a."topicIds", a."groupIds", a."userIds", a."createdAt", a."updatedAt", a."deletedAt"
                FROM "Activities" a
                JOIN public_topics ut ON ARRAY[ut."topicId"::text] <@ a."topicIds"
            ),
            public_group_activities AS (
                SELECT a.id, a.data, a."topicIds", a."groupIds", a."userIds", a."createdAt", a."updatedAt", a."deletedAt"
                FROM "Activities" a
                JOIN public_groups ug ON ARRAY[ug."groupId"::text] <@ a."groupIds"
            )
        `;
    };

    const buildActivityFeedIncludeString = function (req, visibility) {
        let queryInclude = req.query.include || [];

        if (queryInclude && !Array.isArray(queryInclude)) {
            queryInclude = [queryInclude];
        }
        const allowedIncludeAuth = ['userTopics', 'userGroups', 'user', 'self'];
        const allowedInclude = ['publicTopics', 'publicGroups'];

        let include = queryInclude.filter(function (item, key, input) {
            if (visibility && visibility === 'public') {
                return allowedInclude.indexOf(item) > -1 && (input.indexOf(item) === key);
            } else {
                return allowedIncludeAuth.indexOf(item) > -1 && (input.indexOf(item) === key);
            }
        });
        if (!include || !include.length) {
            include = allowedIncludeAuth;
            if (visibility === 'public') {
                include = allowedInclude;
            }
        }

        const includedSql = [];

        if (req.user && req.user.userId && (!visibility || visibility !== 'public')) {
            const viewActivity = `SELECT
                va.id,
                va.data,
                va."topicIds",
                va."groupIds",
                va."userIds",
                va."createdAt",
                va."updatedAt",
                va."deletedAt"
                FROM "Activities" va
                WHERE
                va."actorType" = 'User' AND va."actorId" = :userId::text
                AND va.data@>'{"type": "View"}'
                AND va.data#>>'{object, @type}' = 'Activity'
                `;
            includedSql.push(viewActivity);
        }

        include.forEach(function (item) {
            switch (item) {
                case 'user':
                    includedSql.push(`SELECT id, data, "topicIds", "groupIds", "userIds", "createdAt", "updatedAt", "deletedAt" FROM user_activities`);
                    break;
                case 'self':
                    includedSql.push(`SELECT id, data, "topicIds", "groupIds", "userIds", "createdAt", "updatedAt", "deletedAt" FROM user_as_actor_activities`);
                    break;
                case 'userTopics':
                    includedSql.push(`SELECT id, data, "topicIds", "groupIds", "userIds", "createdAt", "updatedAt", "deletedAt" FROM user_topic_activities`);
                    break;
                case 'userGroups':
                    includedSql.push(`SELECT id, data, "topicIds", "groupIds", "userIds", "createdAt", "updatedAt", "deletedAt" FROM user_group_activities`);
                    break;
                case 'publicTopics':
                    includedSql.push(`SELECT id, data, "topicIds", "groupIds", "userIds", "createdAt", "updatedAt", "deletedAt" FROM public_topic_activities`);
                    break;
                case 'publicGroups':
                    includedSql.push(`SELECT id, data, "topicIds", "groupIds", "userIds", "createdAt", "updatedAt", "deletedAt" FROM public_group_activities`);
                    break;
                default:
                // Do nothing
            }
        });

        return includedSql.join(' UNION ');
    };

    const parseActivitiesResults = function (allActivities) {
        /**
         * @note Since we have no anonymous ideas, there are nullable values about actor.
         * We should be aware of it and filter out the null values.
         *
         * @todo Think of how to handle anonymous ideas.
         * @todo Think of how to move this to the SQL query.
        */
        let activities = allActivities.filter((it) => it.data.actor.id !== null);

        /**
         * Filter out activities with draft status.
         */
        activities = activities.filter((it) => it.data.object.status !== 'draft');

        const returnList = [];
        activities.forEach(function (activity) {
            const returnActivity = _.cloneDeep(activity);

            delete activity.data.actor.ip; // NEVER expose IP

            activity.actor = activity.data.actor;
            if (activity.data.actor.type === 'User') {
                const actor = _.find(activity.users, function (o) {
                    return o.id === activity.data.actor.id;
                });
                if (actor) {
                    activity.actor.company = actor.company;
                    activity.actor.name = actor.name;
                }
            }
            if (activity.data.object[0] && activity.data.object[0]['@type'] === 'VoteList') {
                returnActivity.data.actor = {
                    name: 'User',
                    type: 'User',
                    company: null
                };
            } else {
                if (activity.data.actor && activity.data.actor.level) {
                    activity.actor.level = activity.data.actor.level;
                }
                if (returnActivity.data.actor && returnActivity.data.actor.type === 'Moderator') {
                    activity.actor.type = returnActivity.data.actor.type;
                }
                returnActivity.data.actor = activity.actor;
            }

            const extraFields = ['object', 'origin', 'target'];

            extraFields.forEach(function (field) {
                let object = null;
                let topic;
                let group;
                let user;
                if (activity.data[field]) {
                    switch (activity.data[field]['@type']) {
                        case 'Topic':
                            delete returnActivity.data[field].creator;
                            delete returnActivity.data[field].description;
                            if (field === 'origin' && activity.data.type === 'Update') break;
                            topic = _.find(activity.topics, function (t) {
                                return t.id === activity.data[field].id;
                            });
                            object = Topic.build(topic).toJSON();
                            object['@type'] = activity.data[field]['@type'];
                            object.creatorId = topic.creatorId;
                            delete object.creator;
                            delete object.description;
                            break;
                        case 'Group':
                            delete returnActivity.data[field].creator;
                            if (field === 'origin' && activity.data.type === 'Update') break;
                            group = _.find(activity.groups, function (t) {
                                return t.id === activity.data[field].id;
                            });
                            object = Group.build(group).toJSON();
                            object['@type'] = activity.data[field]['@type'];
                            object.createdAt = activity.data[field].createdAt;
                            object.creatorId = activity.data[field].creatorId;
                            object.updatedAt = activity.data[field].updatedAt;
                            object.deletedAt = activity.data[field].deletedAt;
                            object.sourcePartnerId = activity.data[field].sourcePartnerId;
                            delete object.creator;
                            break;
                        case 'User':
                            delete returnActivity.data[field].language;
                            if (field === 'origin' && activity.data.type === 'Update') break;
                            user = _.find(activity.users, function (t) {
                                return t.id === activity.data[field].id;
                            });
                            object = User.build(user).toJSON();
                            object['@type'] = activity.data[field]['@type'];
                            if (activity.data[field].level) {
                                object.level = activity.data[field].level;
                            }
                            if (activity.data[field].inviteId) {
                                object.inviteId = activity.data[field].inviteId;
                            }

                            delete object.email;
                            delete object.imageUrl;
                            delete object.language;
                            break;
                        case 'VoteUserContainer':
                            object = VoteUserContainer.build(activity.data[field]).toJSON();
                            object['@type'] = activity.data[field]['@type'];
                            break;
                        case 'VoteFinalContainer':
                            delete returnActivity.data[field].creator;
                            delete returnActivity.data[field].description;
                            if (field === 'origin' && activity.data.type === 'Update') break;
                            topic = _.find(activity.topics, function (t) {
                                return t.id === activity.data[field].topicId;
                            });
                            object = Topic.build(topic).toJSON();
                            object['@type'] = activity.data[field]['@type'];
                            object.creatorId = topic.creatorId;
                            delete object.creator;
                            delete object.description;
                            break;
                        case 'TopicMemberUser':
                            object = TopicMemberUser.build(activity.data[field]).toJSON();
                            object['@type'] = activity.data[field]['@type'];
                            break;
                        case 'TopicMemberGroup':
                            object = TopicMemberGroup.build(activity.data[field]).toJSON();
                            object['@type'] = activity.data[field]['@type'];
                            break;
                        case 'GroupMemberUser':
                            object = GroupMemberUser.build(activity.data[field]).toJSON();
                            object['@type'] = activity.data[field]['@type'];
                            break;
                        case 'TopicJoin':
                        case 'GroupJoin':
                            object = activity.data[field];

                            if (object.token) {
                                object.token = object.token.replace(object.token.substr(2, 8), '********');
                            }

                            if (activity.data.result) {
                                for (const obj of activity.data.result) {
                                    if (obj.path && obj.path === '/token') {
                                        obj.value = obj.value.replace(obj.value.substr(2, 8), '********');
                                        break;
                                    }
                                }
                            }

                            returnActivity.data.result = activity.data.result;
                            break;
                        default:
                            object = activity.data[field];
                    }

                    if (object && object.topicId) {
                        const tMatch = returnActivity.topics.find(function (el) {
                            return el.id === object.topicId;
                        });
                        if (tMatch) object.topicTitle = tMatch.title;
                    }

                    if (object && object.groupId) {
                        const gMatch = returnActivity.groups.find(function (el) {
                            return el.id === object.groupId;
                        });
                        if (gMatch) object.groupName = gMatch.name;
                    }

                    if (object && object.userId) {
                        const uMatch = returnActivity.users.find(function (el) {
                            return el.id === object.userId;
                        });
                        if (uMatch) object.userName = uMatch.name;
                    }
                } else if (activity.data.object && activity.data.object.object) {
                    if (activity.data.object.object['@type'] === 'Topic') {
                        delete returnActivity.data.object.object.creator;
                        delete returnActivity.data.object.object.description;
                    }
                }
                if (object) {
                    returnActivity.data[field] = object;
                }
            });

            delete returnActivity.topicids;
            delete returnActivity.topics;
            delete returnActivity.users;
            delete returnActivity.groups;
            delete returnActivity.data.context;

            returnList.push(returnActivity);
        });

        _.sortBy(returnList, function (activity) {
            return activity.updatedAt;
        });

        return returnList;
    };

    const topicActivitiesList = async function (req, res, next, visibility) {
        try {
            const limitMax = 50;
            const limitDefault = 10;
            const topicId = req.params.topicId;
            let userId = null;
            if (req.user && !visibility) {
                userId = req.user.userId;
            }
            const offset = parseInt(req.query.offset, 10) ? parseInt(req.query.offset, 10) : 0;
            let limit = parseInt(req.query.limit, 10) ? parseInt(req.query.limit, 10) : limitDefault;
            if (limit > limitMax || limit < 1) limit = limitDefault;

            let visibilityCondition = '';
            if (visibility) {
                visibilityCondition = 't.visibility = :visibility AND';
            }

            let queryFilters = req.query.filter || [];
            if (queryFilters && !Array.isArray(queryFilters)) {
                queryFilters = [queryFilters];
            }

            const filters = queryFilters.filter(function (item, key, input) {
                return ACTIVITY_FEED_ALLOWED_FILTERS.indexOf(item) > -1 && (input.indexOf(item) === key);
            });

            let filterSql = '';
            if (filters.length) {
                filterSql = `AND (a.data#>>'{object, @type}' IN (:filters) OR a.data#>>'{object, 0, @type}' IN (:filters))`;
            }

            const viewConditionSql = userId ? `
                OR (
                    a.data @> '{"type": "View"}'
                    AND a."actorType" = 'User'
                    AND a."actorId" = :userId::text
                    AND a.data#>>'{object, @type}' = 'Activity'
                )
            ` : '';

            await db.transaction(async function (t) {
                const activity = Activity.build({
                    data: {
                        offset: offset,
                        limit: limit
                    }
                });

                const results = await db.query(
                    `SELECT
                        a.id,
                        a.data,
                        a."createdAt",
                        a."updatedAt",
                        a."deletedAt",
                        a."topicIds",
                        dt.topics,
                        dg.groups,
                        du.users
                    FROM (
                        SELECT a.id, a.data, a."createdAt", a."updatedAt", a."deletedAt", a."topicIds", a."groupIds", a."userIds"
                        FROM "Activities" a
                        JOIN "Topics" t ON t.id = :topicId
                        WHERE (
                            (
                                ${visibilityCondition}
                                ARRAY[:topicId] <@ a."topicIds"
                                AND (
                                    a.data#>>'{object, @type}' <> 'UserNotificationSettings'
                                    OR (a.data#>>'{object, @type}' = 'UserNotificationSettings' AND a.data#>>'{object, "userId"}' = :userId::text)
                                )
                                ${filterSql}
                            )
                            ${viewConditionSql}
                        )
                        ORDER BY a."updatedAt" DESC
                        LIMIT :limit OFFSET :offset
                    ) a
                    ${ACTIVITY_DATA_LATERAL_JOINS}
                    ORDER BY a."updatedAt" DESC;`,
                    {
                        replacements: {
                            topicId: topicId,
                            userId: userId,
                            visibility: visibility,
                            filters: filters,
                            limit: limit,
                            offset: offset
                        },
                        type: db.QueryTypes.SELECT,
                        transaction: t,
                        nest: true,
                        raw: true
                    }
                );

                if (userId && !visibility) {
                    await cosActivities.viewActivityFeedActivity(
                        activity,
                        {
                            type: 'User',
                            id: req.user.userId,
                            ip: req.ip
                        },
                        req.method + ' ' + req.path,
                        t
                    );
                }

                const finalResults = parseActivitiesResults(results);

                t.afterCommit(() => {
                    return res.ok(finalResults);
                });
            });
        } catch (err) {
            return next(err);
        }
    };

    const topicUnreadActivitiesCount = async (req, res, next, visibility) => {
        const userId = req.user?.userId;
        const topicId = req.params.topicId;

        let visibilityCondition = '';
        if (visibility) {
            visibilityCondition = 't.visibility = :visibility AND';
        }
        if (!userId) {
            return res.ok({ count: 0 });
        }
        try {
            const results = await db.query(
                `SELECT COUNT(uac.id) AS count
                FROM (
                    SELECT a.id, a."topicIds", a."groupIds", a."userIds", a."updatedAt", a."createdAt"
                    FROM "Activities" a
                    JOIN "Topics" t ON t.id = :topicId
                    WHERE (
                        (${visibilityCondition} ARRAY[:topicId] <@ a."topicIds")
                        OR (
                            a.data @> '{"type": "View"}'
                            AND a."actorType" = 'User'
                            AND a."actorId" = :userId::text
                            AND a.data#>>'{object, @type}' = 'Activity'
                        )
                    )
                    ORDER BY a."updatedAt" DESC
                ) uac
                JOIN (
                    SELECT va.id, va."updatedAt"
                    FROM "Activities" va
                    WHERE va."actorType" = 'User'
                        AND va."actorId" = :userId::text
                        AND va.data @> '{"type": "View"}'
                        AND va.data#>>'{object, @type}' = 'Activity'
                    UNION
                    SELECT '00000000-0000-0000-0000-000000000000'::uuid AS id, DATE('2000-10-10') AS "updatedAt"
                    ORDER BY "updatedAt" DESC
                    LIMIT 1
                ) ua ON true
                WHERE uac.id <> ua.id
                    AND (uac."createdAt" > ua."updatedAt" OR uac."updatedAt" > ua."updatedAt");`,
                {
                    replacements: {
                        visibility,
                        userId,
                        topicId
                    },
                    type: db.QueryTypes.SELECT,
                    raw: true,
                    nest: true
                }
            );

            return res.ok(results[0]);
        } catch (err) {
            return next(err);
        }
    };

    const userUnreadActivitiesCount = async function (req, res, next) {
        const userId = req.user.userId;
        const sourcePartnerId = req.query.sourcePartnerId;

        if (sourcePartnerId && !validator.isUUID(String(sourcePartnerId), 4)) {
            return res.badRequest('Invalid sourcePartnerId');
        }

        const wherePartnerTopics = sourcePartnerId ? ' AND t."sourcePartnerId" = :sourcePartnerId ' : '';
        const wherePartnerGroups = sourcePartnerId ? ' AND g."sourcePartnerId" = :sourcePartnerId ' : '';

        try {
            const results = await db.query(
                `WITH
                ${buildUserScopeCtes(wherePartnerTopics, wherePartnerGroups)}
                SELECT COUNT(uac.id) AS count
                FROM (
                    SELECT id, data, "createdAt", "updatedAt", "deletedAt" FROM user_activities
                    UNION
                    SELECT id, data, "createdAt", "updatedAt", "deletedAt" FROM user_topic_activities
                    UNION
                    SELECT id, data, "createdAt", "updatedAt", "deletedAt" FROM user_group_activities
                    UNION
                    SELECT id, data, "createdAt", "updatedAt", "deletedAt" FROM user_as_actor_activities
                ) uac
                JOIN (
                    SELECT va.id, va."updatedAt"
                    FROM "Activities" va
                    WHERE va."actorType" = 'User'
                        AND va."actorId" = :userId::text
                        AND va.data @> '{"type": "View"}'
                        AND va.data#>>'{object, @type}' = 'Activity'
                    UNION
                    SELECT '00000000-0000-0000-0000-000000000000'::uuid AS id, DATE('2000-10-10') AS "updatedAt"
                    ORDER BY "updatedAt" DESC
                    LIMIT 1
                ) ua ON true
                WHERE uac.id <> ua.id
                    AND (uac."createdAt" > ua."updatedAt" OR uac."updatedAt" > ua."updatedAt");`,
                {
                    replacements: {
                        userId,
                        sourcePartnerId
                    },
                    type: db.QueryTypes.SELECT,
                    raw: true,
                    nest: true
                }
            );

            return res.ok(results[0]);
        } catch (err) {
            return next(err);
        }
    };

    const activitiesList = async function (req, res, next, visibility) {
        try {
            const limitMax = 50;
            const limitDefault = 10;
            let userId = null;

            if (req.user) {
                userId = req.user.userId;
            }
            const sourcePartnerId = req.query.sourcePartnerId;
            if (sourcePartnerId && !validator.isUUID(String(sourcePartnerId), 4)) {
                return res.badRequest('Invalid sourcePartnerId');
            }

            const page = parseInt(req.query.page, 10);
            let offset = parseInt(req.query.offset, 10) ? parseInt(req.query.offset, 10) : 0;
            let limit = parseInt(req.query.limit, 10) ? parseInt(req.query.limit, 10) : limitDefault;

            const includeSql = buildActivityFeedIncludeString(req, visibility);
            let queryFilters = req.query.filter || [];
            if (queryFilters && !Array.isArray(queryFilters)) {
                queryFilters = [queryFilters];
            }

            const filters = queryFilters.filter(function (item, key, input) {
                return ACTIVITY_FEED_ALLOWED_FILTERS.indexOf(item) > -1 && (input.indexOf(item) === key);
            });

            let where = '';
            if (filters.length) {
                where = `WHERE (a.data#>>'{object, @type}' IN (:filters) OR a.data#>>'{object, 0, @type}' IN (:filters))`;
            } else if (userId) {
                where = `WHERE (a.data#>>'{object, @type}' <> 'UserNotificationSettings' OR (a.data#>>'{object, @type}' = 'UserNotificationSettings' AND a.data#>>'{object, "userId"}' = :userId::text))`;
            }

            if (page && page > 0) {
                offset = page * limitDefault - limitDefault;
                limit = limitDefault;
            }

            if (limit > limitMax || limit < 1) limit = limitDefault;

            const wherePartnerTopics = sourcePartnerId ? ' AND t."sourcePartnerId" = :sourcePartnerId ' : '';
            const wherePartnerGroups = sourcePartnerId ? ' AND g."sourcePartnerId" = :sourcePartnerId ' : '';

            const ctes = visibility === 'public'
                ? buildPublicScopeCtes(wherePartnerTopics, wherePartnerGroups)
                : buildUserScopeCtes(wherePartnerTopics, wherePartnerGroups);

            let activity;

            await db.transaction(async function (t) {
                if (userId) {
                    activity = Activity.build({
                        data: {
                            offset: offset,
                            limit: limit
                        }
                    });
                }

                const results = await db.query(
                    `WITH
                    ${ctes}
                    SELECT
                        uac.id,
                        uac.data,
                        uac."createdAt",
                        uac."updatedAt",
                        uac."deletedAt",
                        uac."topicIds",
                        dt.topics,
                        dg.groups,
                        du.users
                    FROM (
                        SELECT a.*
                        FROM (
                            ${includeSql}
                        ) a
                        ${where}
                        ORDER BY a."updatedAt" DESC
                        LIMIT :limit OFFSET :offset
                    ) uac
                    LEFT JOIN LATERAL (
                        SELECT COALESCE(jsonb_agg(t.*), '[]'::jsonb) AS topics
                        FROM "Topics" t
                        WHERE ARRAY[t.id::text] <@ uac."topicIds"
                    ) dt ON true
                    LEFT JOIN LATERAL (
                        SELECT COALESCE(jsonb_agg(g.*), '[]'::jsonb) AS groups
                        FROM "Groups" g
                        WHERE ARRAY[g.id::text] <@ uac."groupIds"
                    ) dg ON true
                    LEFT JOIN LATERAL (
                        SELECT COALESCE(jsonb_agg(u.*), '[]'::jsonb) AS users
                        FROM "Users" u
                        WHERE ARRAY[u.id::text] <@ uac."userIds"
                    ) du ON true
                    ORDER BY uac."updatedAt" DESC;`,
                    {
                        replacements: {
                            userId,
                            sourcePartnerId,
                            filters,
                            limit,
                            offset
                        },
                        type: db.QueryTypes.SELECT,
                        raw: true,
                        nest: true,
                        transaction: t
                    }
                );

                if (userId) {
                    await cosActivities.viewActivityFeedActivity(
                        activity,
                        {
                            type: 'User',
                            id: req.user.userId,
                            ip: req.ip
                        },
                        req.method + ' ' + req.path,
                        t
                    );
                }

                const finalResults = parseActivitiesResults(results);

                t.afterCommit(() => {
                    return res.ok(finalResults);
                });
            });
        } catch (err) {
            return next(err);
        }
    };

    const groupActivitiesList = async function (req, res, next, visibility) {
        try {
            const limitMax = 50;
            const limitDefault = 10;
            const groupId = req.params.groupId;
            let userId = null;
            if (req.user && !visibility) {
                userId = req.user.userId;
            }
            const offset = parseInt(req.query.offset, 10) ? parseInt(req.query.offset, 10) : 0;
            let limit = parseInt(req.query.limit, 10) ? parseInt(req.query.limit, 10) : limitDefault;
            if (limit > limitMax || limit < 1) limit = limitDefault;

            let visibilityCondition = '';
            if (visibility) {
                visibilityCondition = 'g.visibility = :visibility AND';
            }

            const viewConditionSql = userId ? `
                OR (
                    a.data @> '{"type": "View"}'
                    AND a."actorType" = 'User'
                    AND a."actorId" = :userId::text
                    AND a.data#>>'{object, @type}' = 'Activity'
                )
            ` : '';

            await db.transaction(async function (t) {
                const activity = Activity.build({
                    data: {
                        offset: offset,
                        limit: limit
                    }
                });

                const results = await db.query(
                    `SELECT
                        a.id,
                        a.data,
                        a."createdAt",
                        a."updatedAt",
                        a."deletedAt",
                        a."topicIds",
                        dt.topics,
                        dg.groups,
                        du.users
                    FROM (
                        SELECT a.id, a.data, a."createdAt", a."updatedAt", a."deletedAt", a."topicIds", a."groupIds", a."userIds"
                        FROM "Activities" a
                        JOIN "Groups" g ON g.id = :groupId
                        WHERE (
                            (${visibilityCondition} ARRAY[:groupId] <@ a."groupIds")
                            ${viewConditionSql}
                        )
                        ORDER BY a."updatedAt" DESC
                        LIMIT :limit OFFSET :offset
                    ) a
                    ${ACTIVITY_DATA_LATERAL_JOINS}
                    ORDER BY a."updatedAt" DESC;`,
                    {
                        replacements: {
                            groupId,
                            userId,
                            visibility,
                            limit,
                            offset
                        },
                        type: db.QueryTypes.SELECT,
                        transaction: t,
                        nest: true,
                        raw: true
                    }
                );

                if (userId && !visibility) {
                    await cosActivities.viewActivityFeedActivity(
                        activity,
                        {
                            type: 'User',
                            id: req.user.userId,
                            ip: req.ip
                        },
                        req.method + ' ' + req.path,
                        t
                    );
                }

                const finalResults = parseActivitiesResults(results);

                t.afterCommit(() => {
                    return res.ok(finalResults);
                });
            });
        } catch (err) {
            return next(err);
        }
    };

    const groupUnreadActivitiesCount = async (req, res, next, visibility) => {
        const userId = req.user?.userId;
        const groupId = req.params.groupId;

        let visibilityCondition = '';
        if (visibility) {
            visibilityCondition = 'g.visibility = :visibility AND';
        }
        if (!userId) {
            return res.ok({ count: 0 });
        }
        try {
            const results = await db.query(
                `SELECT COUNT(uac.id) AS count
                FROM (
                    SELECT a.id, a."topicIds", a."groupIds", a."userIds", a."updatedAt", a."createdAt"
                    FROM "Activities" a
                    JOIN "Groups" g ON g.id = :groupId
                    WHERE (
                        (${visibilityCondition} ARRAY[:groupId] <@ a."groupIds")
                        OR (
                            a.data @> '{"type": "View"}'
                            AND a."actorType" = 'User'
                            AND a."actorId" = :userId::text
                            AND a.data#>>'{object, @type}' = 'Activity'
                        )
                    )
                    ORDER BY a."updatedAt" DESC
                ) uac
                JOIN (
                    SELECT va.id, va."updatedAt"
                    FROM "Activities" va
                    WHERE va."actorType" = 'User'
                        AND va."actorId" = :userId::text
                        AND va.data @> '{"type": "View"}'
                        AND va.data#>>'{object, @type}' = 'Activity'
                    UNION
                    SELECT '00000000-0000-0000-0000-000000000000'::uuid AS id, DATE('2000-10-10') AS "updatedAt"
                    ORDER BY "updatedAt" DESC
                    LIMIT 1
                ) ua ON true
                WHERE uac.id <> ua.id
                    AND (uac."createdAt" > ua."updatedAt" OR uac."updatedAt" > ua."updatedAt");`,
                {
                    replacements: {
                        visibility,
                        userId,
                        groupId
                    },
                    type: db.QueryTypes.SELECT,
                    raw: true,
                    nest: true
                }
            );

            return res.ok(results[0]);
        } catch (err) {
            return next(err);
        }
    };

    return {
        buildActivityFeedIncludeString,
        parseActivitiesResults,
        topicActivitiesList,
        topicUnreadActivitiesCount,
        activitiesList,
        userUnreadActivitiesCount,
        groupActivitiesList,
        groupUnreadActivitiesCount
    };
};
