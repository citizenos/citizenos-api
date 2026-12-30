'use strict';

const { MAX_OFFSET, parseLimit, parseOffset, parsePage } = require('../../../shared/utils/pagination');

/**
 * Activity API-s
 */

module.exports = function createActivityService (app, deps = {}) {
    const models = app.get('models');
    const db = models.sequelize;
    const _ = app.get('lodash');
    const validator = app.get('validator');
    const cosActivities = deps.cosActivities || app.get('cosActivities');
    const getRedisCache = () => app.get('redisCache') || app.get('redis');

    const getUnreadCacheTtlSec = () => {
        if (deps.unreadCacheTtlSec !== undefined) {
            return Number(deps.unreadCacheTtlSec);
        }
        if (app.get('env') === 'test' && process.env.ENABLE_UNREAD_CACHE !== 'true') {
            return 0;
        }
        return Number(process.env.ACTIVITY_UNREAD_CACHE_TTL_SEC) || 20;
    };

    const withUnreadCache = async function (versionKeys, scopeSuffix, computeFn) {
        const ttlSec = getUnreadCacheTtlSec();
        const redisCache = getRedisCache();
        if (ttlSec <= 0 || !redisCache || typeof redisCache.getActivityUnreadCount !== 'function') {
            return computeFn();
        }

        const versions = typeof redisCache.getActivityUnreadVersions === 'function'
            ? await redisCache.getActivityUnreadVersions(versionKeys)
            : [];
        const cacheKey = `${scopeSuffix}:v:${versions.join(':')}`;
        const cached = await redisCache.getActivityUnreadCount(cacheKey);
        if (cached !== null && cached !== undefined) {
            return { count: cached };
        }

        const result = await computeFn();
        if (typeof redisCache.setActivityUnreadCount === 'function') {
            await redisCache.setActivityUnreadCount(cacheKey, result?.count ?? '0', ttlSec);
        }
        return result;
    };

    const Activity = models.Activity;
    const Group = models.Group;
    const User = models.User;
    const Topic = models.Topic;
    const GroupMemberUser = models.GroupMemberUser;
    const TopicMemberUser = models.TopicMemberUser;
    const TopicMemberGroup = models.TopicMemberGroup;
    const VoteUserContainer = models.VoteUserContainer;

    const ACTIVITY_FEED_ALLOWED_FILTERS = ['Topic', 'Group', 'DiscussionComment', 'Vote', 'User', 'VoteList'];
    const UUID_REGEX = '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';
    const DEFAULT_LAST_VIEW = Object.freeze({
        id: '00000000-0000-0000-0000-000000000000',
        updatedAt: '2000-10-10T00:00:00.000Z'
    });

    const ACTIVITY_SELECT_COLUMNS = `a.id, a.data, a."topicIds", a."groupIds", a."userIds", a."createdAt", a."updatedAt", a."deletedAt"`;

    const buildActivityDataLateralJoins = function (alias = 'a') {
        return `
            LEFT JOIN LATERAL (
                SELECT COALESCE(
                    jsonb_agg(jsonb_build_object(
                        'id', t.id,
                        'title', t.title,
                        'status', t.status,
                        'visibility', t.visibility,
                        'imageUrl', t."imageUrl",
                        'categories', t.categories,
                        'country', t.country,
                        'language', t.language,
                        'contact', t.contact,
                        'intro', t.intro,
                        'padUrl', t."padUrl",
                        'sourcePartnerId', t."sourcePartnerId",
                        'sourcePartnerObjectId', t."sourcePartnerObjectId",
                        'endsAt', t."endsAt",
                        'hashtag', t.hashtag,
                        'createdAt', t."createdAt",
                        'updatedAt', t."updatedAt",
                        'memberCount', t."memberCount",
                        'commentCount', t."commentCount",
                        'lastActivityAt', t."lastActivityAt",
                        'creatorId', t."creatorId"
                    )),
                    '[]'::jsonb
                ) AS topics
                FROM "Topics" t
                WHERE t.id = ANY(ARRAY(
                    SELECT x::uuid
                    FROM unnest(COALESCE(${alias}."topicIds", ARRAY[]::text[])) AS x
                    WHERE x ~* '${UUID_REGEX}'
                ))
            ) dt ON true
            LEFT JOIN LATERAL (
                SELECT COALESCE(
                    jsonb_agg(jsonb_build_object(
                        'id', g.id,
                        'parentId', g."parentId",
                        'description', g.description,
                        'imageUrl', g."imageUrl",
                        'country', g.country,
                        'language', g.language,
                        'contact', g.contact,
                        'rules', g.rules,
                        'name', g.name,
                        'visibility', g.visibility,
                        'createdAt', g."createdAt",
                        'updatedAt', g."updatedAt",
                        'creatorId', g."creatorId"
                    )),
                    '[]'::jsonb
                ) AS groups
                FROM "Groups" g
                WHERE g.id = ANY(ARRAY(
                    SELECT x::uuid
                    FROM unnest(COALESCE(${alias}."groupIds", ARRAY[]::text[])) AS x
                    WHERE x ~* '${UUID_REGEX}'
                ))
            ) dg ON true
            LEFT JOIN LATERAL (
                SELECT COALESCE(
                    jsonb_agg(jsonb_build_object(
                        'id', u.id,
                        'name', u.name,
                        'company', u.company
                    )),
                    '[]'::jsonb
                ) AS users
                FROM "Users" u
                WHERE u.id = ANY(ARRAY(
                    SELECT x::uuid
                    FROM unnest(COALESCE(${alias}."userIds", ARRAY[]::text[])) AS x
                    WHERE x ~* '${UUID_REGEX}'
                ))
            ) du ON true
        `;
    };

    const normalizeIncludeList = function (req, visibility) {
        let queryInclude = req.query.include || [];

        if (queryInclude && !Array.isArray(queryInclude)) {
            queryInclude = [queryInclude];
        }
        const allowedIncludeAuth = ['userTopics', 'userGroups', 'user', 'self'];
        const allowedInclude = ['publicTopics', 'publicGroups'];

        let include = queryInclude.filter(function (item, key, input) {
            if (visibility && visibility === 'public') {
                return allowedInclude.indexOf(item) > -1 && (input.indexOf(item) === key);
            }
            return allowedIncludeAuth.indexOf(item) > -1 && (input.indexOf(item) === key);
        });
        if (!include || !include.length) {
            include = visibility === 'public' ? allowedInclude : allowedIncludeAuth;
        }

        return include;
    };

    const normalizeFiltersList = function (req) {
        let queryFilters = req.query.filter || [];
        if (queryFilters && !Array.isArray(queryFilters)) {
            queryFilters = [queryFilters];
        }

        return queryFilters.filter(function (item, key, input) {
            return ACTIVITY_FEED_ALLOWED_FILTERS.indexOf(item) > -1 && (input.indexOf(item) === key);
        });
    };

    /**
     * Rows that parseActivitiesResults() never returns (anonymous actor, draft object).
     * They have to be excluded in SQL, otherwise LIMIT/OFFSET counts them and a page comes back shorter than requested.
     */
    const FEED_VISIBLE_SQL = `AND (a.data#>'{actor, id}') IS DISTINCT FROM 'null'::jsonb AND (
        COALESCE(a.data#>>'{object, status}', '') <> 'draft'
        OR (
            a.data->>'type' = 'Update'
            AND jsonb_typeof(a.data->'result') = 'array'
            AND EXISTS (
                SELECT 1
                FROM jsonb_array_elements(a.data->'result') elem
                WHERE elem->>'path' = '/status'
                  AND COALESCE(elem->>'value', '') <> 'draft'
            )
        )
    )`;

    const EXCLUDE_OWN_REACTIONS_SQL = `AND NOT (a."actorType" = 'User' AND a."actorId" = :userId::text AND COALESCE(a.data#>>'{object, @type}', '') IN ('CommentVote', 'IdeaVote'))`;

    const buildBranchFilterSql = function (filters, userId, excludeOwnReactions = Boolean(userId)) {
        const ownReactionsSql = (userId && excludeOwnReactions) ? ` ${EXCLUDE_OWN_REACTIONS_SQL}` : '';
        if (filters.length) {
            return `AND (a.data#>>'{object, @type}' IN (:filters) OR a.data#>>'{object, 0, @type}' IN (:filters)) ${FEED_VISIBLE_SQL}${ownReactionsSql}`;
        }
        if (userId) {
            return `AND (a.data#>>'{object, @type}' <> 'UserNotificationSettings' OR (a.data#>>'{object, @type}' = 'UserNotificationSettings' AND a.data#>>'{object, "userId"}' = :userId::text)) ${FEED_VISIBLE_SQL}${ownReactionsSql}`;
        }
        return `AND COALESCE(a.data#>>'{object, @type}', '') <> 'UserNotificationSettings' ${FEED_VISIBLE_SQL}`;
    };

    const getUserLastActivityView = async function (userId) {
        if (!userId) {
            return DEFAULT_LAST_VIEW;
        }
        const rows = await db.query(
            `SELECT va.id, va."updatedAt"
            FROM "Activities" va
            WHERE va."actorType" = 'User'
                AND va."actorId" = :userId::text
                AND va.data @> '{"type": "View"}'
                AND (va.data#>>'{object, @type}') = 'Activity'
            ORDER BY va."updatedAt" DESC
            LIMIT 1;`,
            {
                replacements: { userId },
                type: db.QueryTypes.SELECT,
                raw: true
            }
        );

        if (!rows || !rows.length) {
            return DEFAULT_LAST_VIEW;
        }

        const updatedAt = rows[0].updatedAt instanceof Date
            ? rows[0].updatedAt.toISOString()
            : rows[0].updatedAt;

        return {
            id: rows[0].id,
            updatedAt: updatedAt || DEFAULT_LAST_VIEW.updatedAt
        };
    };

    const getUserScopeAndLastView = async function (userId, sourcePartnerId) {
        const wherePartnerTopics = sourcePartnerId ? ' AND t."sourcePartnerId" = :sourcePartnerId::uuid ' : '';
        const wherePartnerGroups = sourcePartnerId ? ' AND g."sourcePartnerId" = :sourcePartnerId::uuid ' : '';

        const rows = await db.query(
            `WITH
            last_view AS (
                SELECT va.id, va."updatedAt"
                FROM "Activities" va
                WHERE va."actorType" = 'User'
                    AND va."actorId" = :userId::text
                    AND va.data @> '{"type": "View"}'
                    AND (va.data#>>'{object, @type}') = 'Activity'
                ORDER BY va."updatedAt" DESC
                LIMIT 1
            ),
            user_direct_topics AS (
                SELECT "topicId", level::text AS level
                FROM "TopicMemberUsers"
                WHERE "userId" = :userId::uuid
                    AND "deletedAt" IS NULL
            ),
            user_group_topics AS (
                SELECT tmg."topicId", MAX(tmg.level)::text AS level
                FROM "GroupMemberUsers" gm
                JOIN "TopicMemberGroups" tmg ON tmg."groupId" = gm."groupId"
                WHERE gm."userId" = :userId::uuid
                    AND gm."deletedAt" IS NULL
                    AND tmg."deletedAt" IS NULL
                GROUP BY tmg."topicId"
            ),
            user_candidate_topic_ids AS (
                SELECT COALESCE(udt."topicId", ugt."topicId") AS id
                FROM user_direct_topics udt
                FULL OUTER JOIN user_group_topics ugt ON ugt."topicId" = udt."topicId"
                WHERE COALESCE(udt.level, ugt.level, 'none')::"enum_TopicMemberUsers_level" > 'none'
            ),
            user_topic_ids AS (
                SELECT t.id::text AS id
                FROM user_candidate_topic_ids uct
                JOIN "Topics" t ON t.id = uct.id
                WHERE t.title IS NOT NULL
                    ${wherePartnerTopics}
                UNION
                SELECT t.id::text AS id
                FROM "Topics" t
                WHERE t."creatorId" = :userId::uuid
                    ${wherePartnerTopics}
            ),
            user_group_ids AS (
                SELECT g.id::text AS id
                FROM "GroupMemberUsers" gm
                JOIN "Groups" g ON g.id = gm."groupId"
                WHERE gm."userId" = :userId::uuid
                    AND gm."deletedAt" IS NULL
                    ${wherePartnerGroups}
                UNION
                SELECT g.id::text AS id
                FROM "Groups" g
                WHERE g."creatorId" = :userId::uuid
                    ${wherePartnerGroups}
            )
            SELECT
                (SELECT id FROM last_view) AS "lastViewId",
                (SELECT "updatedAt" FROM last_view) AS "lastViewedAt",
                ARRAY(SELECT id FROM user_topic_ids) AS "topicIds",
                ARRAY(SELECT id FROM user_group_ids) AS "groupIds";`,
            {
                replacements: { userId, sourcePartnerId },
                type: db.QueryTypes.SELECT,
                raw: true
            }
        );

        const row = rows && rows[0] ? rows[0] : {};
        const rawUpdatedAt = row.lastViewedAt;
        const lastViewedAt = rawUpdatedAt instanceof Date
            ? rawUpdatedAt.toISOString()
            : (rawUpdatedAt || DEFAULT_LAST_VIEW.updatedAt);

        return {
            lastViewId: row.lastViewId || DEFAULT_LAST_VIEW.id,
            lastViewedAt,
            topicIds: Array.isArray(row.topicIds) ? row.topicIds : [],
            groupIds: Array.isArray(row.groupIds) ? row.groupIds : []
        };
    };

    const getPublicPartnerScopeIds = async function (sourcePartnerId) {
        const rows = await db.query(
            `SELECT
                ARRAY(
                    SELECT t.id::text
                    FROM "Topics" t
                    WHERE t.title IS NOT NULL
                        AND t.visibility = 'public'
                        AND t."sourcePartnerId" = :sourcePartnerId::uuid
                ) AS "topicIds",
                ARRAY(
                    SELECT g.id::text
                    FROM "Groups" g
                    WHERE g.visibility = 'public'
                        AND g."sourcePartnerId" = :sourcePartnerId::uuid
                ) AS "groupIds";`,
            {
                replacements: { sourcePartnerId },
                type: db.QueryTypes.SELECT,
                raw: true
            }
        );
        const row = rows && rows[0] ? rows[0] : {};
        return {
            topicIds: Array.isArray(row.topicIds) ? row.topicIds : [],
            groupIds: Array.isArray(row.groupIds) ? row.groupIds : []
        };
    };

    const buildActivityFeedIncludeString = function (req, visibility) {
        const include = normalizeIncludeList(req, visibility);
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
                AND (va.data#>>'{object, @type}') = 'Activity'
                ORDER BY va."updatedAt" DESC
                LIMIT 1`;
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

    const parseActivitiesResults = function (allActivities, viewerUserId = null) {
        /**
         * @note Since we have no anonymous ideas, there are nullable values about actor.
         * We should be aware of it and filter out the null values.
         *
         * @todo Think of how to handle anonymous ideas.
         * @todo Think of how to move this to the SQL query.
        */
        let activities = allActivities.filter((it) => it.data.actor.id !== null);

        /**
         * Filter out activities with draft status (unless transitioning out of draft).
         */
        const isDraftFeedActivity = (it) => {
            if (it.data?.object?.status !== 'draft') return false;
            if (it.data?.type === 'Update' && Array.isArray(it.data.result)) {
                const statusPatch = [...it.data.result].reverse().find((item) => item && item.path === '/status');
                if (statusPatch && statusPatch.value !== undefined) {
                    return statusPatch.value === 'draft';
                }
            }
            return true;
        };
        activities = activities.filter((it) => !isDraftFeedActivity(it));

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
                            delete returnActivity.data[field].inviteId;
                            if (field === 'origin' && activity.data.type === 'Update') break;
                            user = _.find(activity.users, function (t) {
                                return t.id === activity.data[field].id;
                            });
                            object = User.build(user).toJSON();
                            object['@type'] = activity.data[field]['@type'];
                            if (activity.data[field].level) {
                                object.level = activity.data[field].level;
                            }
                            if (activity.data[field].inviteId && viewerUserId && object.id && String(viewerUserId) === String(object.id)) {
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

        return returnList;
    };

    const buildPagedFeedSql = function (branches, alias) {
        return `
            SELECT
                ${alias}.id,
                ${alias}.data,
                ${alias}."createdAt",
                ${alias}."updatedAt",
                ${alias}."deletedAt",
                ${alias}."topicIds",
                dt.topics,
                dg.groups,
                du.users
            FROM (
                SELECT d.id, d.data, d."topicIds", d."groupIds", d."userIds", d."createdAt", d."updatedAt", d."deletedAt"
                FROM (
                    SELECT DISTINCT ON (c.id)
                        c.id, c.data, c."topicIds", c."groupIds", c."userIds", c."createdAt", c."updatedAt", c."deletedAt"
                    FROM (
                        ${branches.join(' UNION ALL ')}
                    ) c
                    ORDER BY c.id, c."updatedAt" DESC
                ) d
                ORDER BY d."updatedAt" DESC
                LIMIT :limit OFFSET :offset
            ) ${alias}
            ${buildActivityDataLateralJoins(alias)}
            ORDER BY ${alias}."updatedAt" DESC;`;
    };

    const recordFeedView = async function (req, limit, offset) {
        if (!req.user || offset > 0) {
            return;
        }
        const activity = Activity.build({
            data: {
                offset,
                limit
            }
        });
        await db.transaction((t) => cosActivities.viewActivityFeedActivity(
            activity,
            {
                type: 'User',
                id: req.user.userId,
                ip: req.ip
            },
            req.method + ' ' + req.path,
            t
        ));

        const redisCache = getRedisCache();
        if (redisCache && typeof redisCache.bumpActivityUnreadVersions === 'function') {
            await redisCache.bumpActivityUnreadVersions([`u:${req.user.userId}`]);
        }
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
            const offset = parseOffset(req.query.offset, 0);
            const limit = parseLimit(req.query.limit, limitDefault, limitMax);
            const branchLimit = limit + offset;

            const visibilityCondition = visibility ? 't.visibility = :visibility AND' : '';
            const filters = normalizeFiltersList(req);
            const branchFilterSql = buildBranchFilterSql(filters, userId);

            const branches = [
                `(
                    SELECT ${ACTIVITY_SELECT_COLUMNS}
                    FROM "Activities" a
                    JOIN "Topics" t ON t.id = :topicId::uuid
                    WHERE ${visibilityCondition}
                        a."topicIds" @> ARRAY[:topicId::text]
                        ${branchFilterSql}
                    ORDER BY a."updatedAt" DESC
                    LIMIT :branchLimit
                )`
            ];

            if (userId && filters.length === 0) {
                branches.push(`(
                    SELECT va.id, va.data, va."topicIds", va."groupIds", va."userIds", va."createdAt", va."updatedAt", va."deletedAt"
                    FROM "Activities" va
                    WHERE va."actorType" = 'User'
                        AND va."actorId" = :userId::text
                        AND va.data @> '{"type": "View"}'
                        AND (va.data#>>'{object, @type}') = 'Activity'
                    ORDER BY va."updatedAt" DESC
                    LIMIT 1
                )`);
            }

            const results = await db.query(
                buildPagedFeedSql(branches, 'a'),
                {
                    replacements: {
                        topicId,
                        userId,
                        visibility,
                        filters,
                        branchLimit,
                        limit,
                        offset
                    },
                    type: db.QueryTypes.SELECT,
                    nest: true,
                    raw: true
                }
            );

            if (userId && !visibility) {
                await recordFeedView(req, limit, offset);
            }

            return res.ok(parseActivitiesResults(results, req.user?.userId || null));
        } catch (err) {
            return next(err);
        }
    };

    const topicUnreadActivitiesCount = async (req, res, next, visibility) => {
        const userId = req.user?.userId;
        const topicId = req.params.topicId;

        if (!userId) {
            return res.ok({ count: 0 });
        }

        const visibilityCondition = visibility ? 't.visibility = :visibility AND' : '';

        try {
            const payload = await withUnreadCache(
                [`u:${userId}`, `t:${topicId}`],
                `u:${userId}:t:${topicId}:${visibility || 'auth'}`,
                async () => {
                    const lastView = await getUserLastActivityView(userId);
                    const results = await db.query(
                        `SELECT COUNT(a.id) AS count
                        FROM "Activities" a
                        JOIN "Topics" t ON t.id = :topicId::uuid
                        WHERE ${visibilityCondition}
                            a."topicIds" @> ARRAY[:topicId::text]
                            AND a.id <> :lastViewId::uuid
                            AND a."updatedAt" > :lastViewedAt::timestamptz
                            ${EXCLUDE_OWN_REACTIONS_SQL};`,
                        {
                            replacements: {
                                visibility,
                                topicId,
                                userId,
                                lastViewId: lastView.id,
                                lastViewedAt: lastView.updatedAt
                            },
                            type: db.QueryTypes.SELECT,
                            raw: true,
                            nest: true
                        }
                    );
                    return results[0];
                }
            );

            return res.ok(payload);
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

        try {
            const payload = await withUnreadCache(
                [`u:${userId}`],
                `u:${userId}:global:${sourcePartnerId || 'all'}`,
                async () => {
                    const scope = await getUserScopeAndLastView(userId, sourcePartnerId);

                    const unreadBranches = [
                        `SELECT a.id
                        FROM "Activities" a
                        WHERE a."userIds" @> ARRAY[:userId::text]
                            AND a.id <> :lastViewId::uuid
                            AND a."updatedAt" > :lastViewedAt::timestamptz
                            ${EXCLUDE_OWN_REACTIONS_SQL}`,
                        `SELECT a.id
                        FROM "Activities" a
                        WHERE a."actorType" = 'User'
                            AND a."actorId" = :userId::text
                            AND a.id <> :lastViewId::uuid
                            AND a."updatedAt" > :lastViewedAt::timestamptz
                            ${EXCLUDE_OWN_REACTIONS_SQL}`
                    ];

                    if (scope.topicIds.length > 0) {
                        unreadBranches.push(
                            `SELECT a.id
                            FROM "Activities" a
                            WHERE a."topicIds" && ARRAY[:topicIds]::text[]
                                AND a.id <> :lastViewId::uuid
                                AND a."updatedAt" > :lastViewedAt::timestamptz
                                ${EXCLUDE_OWN_REACTIONS_SQL}`
                        );
                    }

                    if (scope.groupIds.length > 0) {
                        unreadBranches.push(
                            `SELECT a.id
                            FROM "Activities" a
                            WHERE a."groupIds" && ARRAY[:groupIds]::text[]
                                AND a.id <> :lastViewId::uuid
                                AND a."updatedAt" > :lastViewedAt::timestamptz
                                ${EXCLUDE_OWN_REACTIONS_SQL}`
                        );
                    }

                    const results = await db.query(
                        `SELECT COUNT(uac.id) AS count
                        FROM (
                            ${unreadBranches.join(' UNION ')}
                        ) uac;`,
                        {
                            replacements: {
                                userId,
                                topicIds: scope.topicIds,
                                groupIds: scope.groupIds,
                                lastViewId: scope.lastViewId,
                                lastViewedAt: scope.lastViewedAt
                            },
                            type: db.QueryTypes.SELECT,
                            raw: true,
                            nest: true
                        }
                    );
                    return results[0];
                }
            );

            return res.ok(payload);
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

            const page = parsePage(req.query.page, null);
            let offset = parseOffset(req.query.offset, 0);
            let limit = parseLimit(req.query.limit, limitDefault, limitMax);

            if (page) {
                offset = Math.min((page - 1) * limitDefault, MAX_OFFSET);
                limit = limitDefault;
            }

            const branchLimit = limit + offset;
            const include = normalizeIncludeList(req, visibility);
            const filters = normalizeFiltersList(req);
            const isOnlySelf = include.length === 1 && include[0] === 'self';
            const branchFilterSql = buildBranchFilterSql(filters, userId, Boolean(userId) && !isOnlySelf);

            let topicIds = [];
            let groupIds = [];
            const branches = [];

            if (visibility === 'public') {
                if (sourcePartnerId) {
                    const partnerScope = await getPublicPartnerScopeIds(sourcePartnerId);
                    topicIds = partnerScope.topicIds;
                    groupIds = partnerScope.groupIds;

                    if (include.includes('publicTopics') && topicIds.length > 0) {
                        branches.push(`(
                            SELECT ${ACTIVITY_SELECT_COLUMNS}
                            FROM "Activities" a
                            WHERE a."topicIds" && ARRAY[:topicIds]::text[]
                                ${branchFilterSql}
                            ORDER BY a."updatedAt" DESC
                            LIMIT :branchLimit
                        )`);
                    }
                    if (include.includes('publicGroups') && groupIds.length > 0) {
                        branches.push(`(
                            SELECT ${ACTIVITY_SELECT_COLUMNS}
                            FROM "Activities" a
                            WHERE a."groupIds" && ARRAY[:groupIds]::text[]
                                ${branchFilterSql}
                            ORDER BY a."updatedAt" DESC
                            LIMIT :branchLimit
                        )`);
                    }
                } else {
                    const publicPredicates = [];
                    if (include.includes('publicTopics')) {
                        publicPredicates.push(`EXISTS (
                            SELECT 1 FROM "Topics" t
                            WHERE t.id = ANY(ARRAY(
                                SELECT x::uuid
                                FROM unnest(COALESCE(a."topicIds", ARRAY[]::text[])) AS x
                                WHERE x ~* '${UUID_REGEX}'
                            ))
                            AND t.title IS NOT NULL
                            AND t.visibility = 'public'
                        )`);
                    }
                    if (include.includes('publicGroups')) {
                        publicPredicates.push(`EXISTS (
                            SELECT 1 FROM "Groups" g
                            WHERE g.id = ANY(ARRAY(
                                SELECT x::uuid
                                FROM unnest(COALESCE(a."groupIds", ARRAY[]::text[])) AS x
                                WHERE x ~* '${UUID_REGEX}'
                            ))
                            AND g.visibility = 'public'
                        )`);
                    }
                    if (publicPredicates.length > 0) {
                        branches.push(`(
                            SELECT ${ACTIVITY_SELECT_COLUMNS}
                            FROM "Activities" a
                            WHERE (${publicPredicates.join(' OR ')})
                                ${branchFilterSql}
                            ORDER BY a."updatedAt" DESC
                            LIMIT :branchLimit
                        )`);
                    }
                }
            } else {
                const scope = await getUserScopeAndLastView(userId, sourcePartnerId);
                topicIds = scope.topicIds;
                groupIds = scope.groupIds;

                if (userId && filters.length === 0) {
                    branches.push(`(
                        SELECT va.id, va.data, va."topicIds", va."groupIds", va."userIds", va."createdAt", va."updatedAt", va."deletedAt"
                        FROM "Activities" va
                        WHERE va."actorType" = 'User'
                            AND va."actorId" = :userId::text
                            AND va.data @> '{"type": "View"}'
                            AND (va.data#>>'{object, @type}') = 'Activity'
                        ORDER BY va."updatedAt" DESC
                        LIMIT 1
                    )`);
                }

                include.forEach(function (item) {
                    switch (item) {
                        case 'user':
                            branches.push(`(
                                SELECT ${ACTIVITY_SELECT_COLUMNS}
                                FROM "Activities" a
                                WHERE a."userIds" @> ARRAY[:userId::text]
                                    ${branchFilterSql}
                                ORDER BY a."updatedAt" DESC
                                LIMIT :branchLimit
                            )`);
                            break;
                        case 'self':
                            branches.push(`(
                                SELECT ${ACTIVITY_SELECT_COLUMNS}
                                FROM "Activities" a
                                WHERE a."actorType" = 'User'
                                    AND a."actorId" = :userId::text
                                    ${branchFilterSql}
                                ORDER BY a."updatedAt" DESC
                                LIMIT :branchLimit
                            )`);
                            break;
                        case 'userTopics':
                            if (topicIds.length > 0) {
                                branches.push(`(
                                    SELECT ${ACTIVITY_SELECT_COLUMNS}
                                    FROM "Activities" a
                                    WHERE a."topicIds" && ARRAY[:topicIds]::text[]
                                        ${branchFilterSql}
                                    ORDER BY a."updatedAt" DESC
                                    LIMIT :branchLimit
                                )`);
                            }
                            break;
                        case 'userGroups':
                            if (groupIds.length > 0) {
                                branches.push(`(
                                    SELECT ${ACTIVITY_SELECT_COLUMNS}
                                    FROM "Activities" a
                                    WHERE a."groupIds" && ARRAY[:groupIds]::text[]
                                        ${branchFilterSql}
                                    ORDER BY a."updatedAt" DESC
                                    LIMIT :branchLimit
                                )`);
                            }
                            break;
                        default:
                        // Do nothing
                    }
                });
            }

            let results = [];
            if (branches.length > 0) {
                results = await db.query(
                    buildPagedFeedSql(branches, 'uac'),
                    {
                        replacements: {
                            userId,
                            topicIds,
                            groupIds,
                            filters,
                            branchLimit,
                            limit,
                            offset
                        },
                        type: db.QueryTypes.SELECT,
                        raw: true,
                        nest: true
                    }
                );
            }

            if (userId) {
                await recordFeedView(req, limit, offset);
            }

            return res.ok(parseActivitiesResults(results, req.user?.userId || null));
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
            const offset = parseOffset(req.query.offset, 0);
            const limit = parseLimit(req.query.limit, limitDefault, limitMax);
            const branchLimit = limit + offset;

            const visibilityCondition = visibility ? 'g.visibility = :visibility AND' : '';
            const filters = normalizeFiltersList(req);
            const branchFilterSql = buildBranchFilterSql(filters, userId);

            const branches = [
                `(
                    SELECT ${ACTIVITY_SELECT_COLUMNS}
                    FROM "Activities" a
                    JOIN "Groups" g ON g.id = :groupId::uuid
                    WHERE ${visibilityCondition}
                        a."groupIds" @> ARRAY[:groupId::text]
                        ${branchFilterSql}
                    ORDER BY a."updatedAt" DESC
                    LIMIT :branchLimit
                )`
            ];

            if (userId && filters.length === 0) {
                branches.push(`(
                    SELECT va.id, va.data, va."topicIds", va."groupIds", va."userIds", va."createdAt", va."updatedAt", va."deletedAt"
                    FROM "Activities" va
                    WHERE va."actorType" = 'User'
                        AND va."actorId" = :userId::text
                        AND va.data @> '{"type": "View"}'
                        AND (va.data#>>'{object, @type}') = 'Activity'
                    ORDER BY va."updatedAt" DESC
                    LIMIT 1
                )`);
            }

            const results = await db.query(
                buildPagedFeedSql(branches, 'a'),
                {
                    replacements: {
                        groupId,
                        userId,
                        visibility,
                        filters,
                        branchLimit,
                        limit,
                        offset
                    },
                    type: db.QueryTypes.SELECT,
                    nest: true,
                    raw: true
                }
            );

            if (userId && !visibility) {
                await recordFeedView(req, limit, offset);
            }

            return res.ok(parseActivitiesResults(results, req.user?.userId || null));
        } catch (err) {
            return next(err);
        }
    };

    const groupUnreadActivitiesCount = async (req, res, next, visibility) => {
        const userId = req.user?.userId;
        const groupId = req.params.groupId;

        if (!userId) {
            return res.ok({ count: 0 });
        }

        const visibilityCondition = visibility ? 'g.visibility = :visibility AND' : '';

        try {
            const payload = await withUnreadCache(
                [`u:${userId}`, `g:${groupId}`],
                `u:${userId}:g:${groupId}:${visibility || 'auth'}`,
                async () => {
                    const lastView = await getUserLastActivityView(userId);
                    const results = await db.query(
                        `SELECT COUNT(a.id) AS count
                        FROM "Activities" a
                        JOIN "Groups" g ON g.id = :groupId::uuid
                        WHERE ${visibilityCondition}
                            a."groupIds" @> ARRAY[:groupId::text]
                            AND a.id <> :lastViewId::uuid
                            AND a."updatedAt" > :lastViewedAt::timestamptz
                            ${EXCLUDE_OWN_REACTIONS_SQL};`,
                        {
                            replacements: {
                                visibility,
                                groupId,
                                userId,
                                lastViewId: lastView.id,
                                lastViewedAt: lastView.updatedAt
                            },
                            type: db.QueryTypes.SELECT,
                            raw: true,
                            nest: true
                        }
                    );
                    return results[0];
                }
            );

            return res.ok(payload);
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
