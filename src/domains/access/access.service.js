'use strict';

const { injectReplacements } = require('sequelize/lib/utils/sql');

/**
 * Access domain service — unified authorization checks and effective member queries
 * for Topics, Groups, and Moderators.
 *
 * Phase 1 of docs/DOMAIN_MODULARIZATION_PLAN.md.
 *
 * @param {object} app Express app
 * @returns {object} Access service methods
 */
module.exports = function createAccessService(app) {
    const models = app.get('models');
    const db = models.sequelize;
    const Op = db.Sequelize.Op;
    const logger = app.get('logger');
    const Topic = models.Topic;
    const TopicMemberUser = models.TopicMemberUser;
    const GroupMemberUser = models.GroupMemberUser;

    const TOPIC_LEVELS = {
        none: 0,
        read: 1,
        edit: 2,
        admin: 3
    };

    // ─── Topic permissions ────────────────────────────────────────────────────────

    // TODO: The cast to "enum_TopicMemberUsers_level" is needed because Sequelize
    // does not support naming enums — two structurally identical enums end up with
    // different PG type names. See https://github.com/sequelize/sequelize/issues/2577
    const _topicPermission = async function (topicId, userId, level, allowPublic, topicStatusesAllowed, allowSelf, partnerId) {
        const minRequiredLevel = level;

        // Raw SQL: Complex query with aggregations/subqueries requiring raw SQL
        const result = await db.query(
            `SELECT
                t.visibility = 'public' AS "isPublic",
                t.status,
                COALESCE(
                    tmup.level,
                    tmgp.level,
                    CASE WHEN t.visibility = 'public' THEN 'read' ELSE NULL END,
                    'none'
                ) as level,
                COALESCE(tmup.level, tmgp.level, 'none')::"enum_TopicMemberUsers_level" >= :level AS "hasDirectAccess",
                t."sourcePartnerId"
            FROM "Topics" t
                LEFT JOIN (
                    SELECT tmu."topicId", tmu."userId", tmu.level::text AS level
                    FROM "TopicMemberUsers" tmu
                    WHERE tmu."deletedAt" IS NULL
                ) AS tmup ON (tmup."topicId" = t.id AND tmup."userId" = :userId)
                LEFT JOIN (
                    SELECT tmg."topicId", gm."userId",
                        CASE WHEN t.status = 'draft' AND MAX(tmg.level) < 'edit' THEN 'none'
                        ELSE MAX(tmg.level)::text END AS level
                    FROM "TopicMemberGroups" tmg
                        JOIN "GroupMemberUsers" gm ON (tmg."groupId" = gm."groupId")
                        JOIN "Topics" t ON t.id = tmg."topicId"
                    WHERE tmg."deletedAt" IS NULL AND gm."deletedAt" IS NULL
                    GROUP BY "topicId", "userId", t.status
                ) AS tmgp ON (tmgp."topicId" = t.id AND tmgp."userId" = :userId)
            WHERE t.id = :topicId AND t."deletedAt" IS NULL;`,
            {
                replacements: { topicId, userId, level },
                type: db.QueryTypes.SELECT,
                raw: true
            }
        );

        if (!result?.[0]) return false;

        const { isPublic, status, hasDirectAccess, level: userLevel, sourcePartnerId } = result[0];

        if (!hasDirectAccess && !(allowPublic && isPublic) && !allowSelf) return false;

        if (topicStatusesAllowed && !topicStatusesAllowed.includes(status)) {
            logger.warn('Access denied to topic due to status mismatch!', 'topicStatusesAllowed:', topicStatusesAllowed, 'status:', status);
            return false;
        }

        if (!isPublic && partnerId && sourcePartnerId && partnerId !== sourcePartnerId) {
            logger.warn('Access denied to topic due to Partner mismatch!', 'partnerId:', partnerId, 'sourcePartnerId:', sourcePartnerId);
            return false;
        }

        if (!allowSelf && TOPIC_LEVELS[minRequiredLevel] > TOPIC_LEVELS[userLevel]) {
            logger.warn('Access denied to topic due to insufficient level', 'userId:', userId);
            return false;
        }

        return {
            topic: {
                id: topicId,
                isPublic,
                sourcePartnerId,
                status,
                permissions: { level: userLevel, hasDirectAccess }
            }
        };
    };

    const hasTopicPermission = function (level, allowPublic, topicStatusesAllowed, allowSelf) {
        return async function (req, res, next) {
            const userId = req.user?.userId || req.user?.id || null;
            const partnerId = req.user?.partnerId || null;
            const topicId = req.params.topicId;

            let effectiveAllowPublic = allowPublic || false;
            if (req.user?.moderator) effectiveAllowPublic = true;

            const effectiveStatusesAllowed = topicStatusesAllowed || null;
            if (effectiveStatusesAllowed && !Array.isArray(effectiveStatusesAllowed)) {
                throw new Error('topicStatusesAllowed must be an array but was ' + topicStatusesAllowed);
            }

            let allowSelfDelete = allowSelf || null;
            if (allowSelfDelete && req.user?.userId !== req.params.memberId) {
                allowSelfDelete = false;
            }

            try {
                const authorizationResult = await _topicPermission(topicId, userId, level, effectiveAllowPublic, effectiveStatusesAllowed, allowSelfDelete, partnerId);
                if (authorizationResult) {
                    req.locals = authorizationResult;
                    return next(null, req, res);
                }
                return res.forbidden('Insufficient permissions');
            } catch (err) {
                return next(err);
            }
        };
    };

    const hasTopicVisibility = function (visibility) {
        return async function (req, res, next) {
            try {
                const count = await Topic.count({ where: { id: req.params.topicId, visibility } });
                if (!count) return res.notFound();
                return next();
            } catch (err) {
                return next(err);
            }
        };
    };

    const _isModerator = async function (topicId, userId) {
        // Raw SQL: Complex query with aggregations/subqueries requiring raw SQL
        const result = await db.query(
            `SELECT t."id" as "topicId", m."userId", m."partnerId"
            FROM "Topics" t
            JOIN "Moderators" m
                ON (m."partnerId" = t."sourcePartnerId" OR m."partnerId" IS NULL)
                AND m."userId" = :userId
            WHERE t.id = :topicId AND t."deletedAt" IS NULL AND m."deletedAt" IS NULL;`,
            { replacements: { topicId, userId }, type: db.QueryTypes.SELECT, raw: true }
        );

        if (result?.[0] && result[0].userId === userId && result[0].topicId === topicId) {
            return { isModerator: result[0].partnerId ? result[0].partnerId : true };
        }
        return false;
    };

    /**
     * Middleware — adds req.user.moderator flag; does NOT block access.
     */
    const isModerator = function () {
        return async function (req, res, next) {
            const topicId = req.params.topicId;
            const userId = req.user?.userId || req.user?.id;
            if (!topicId || !userId) return next(null, req, res);

            const result = await _isModerator(topicId, userId);
            if (result) req.user.moderator = result.isModerator;
            return next(null, req, res);
        };
    };

    /**
     * Middleware — blocks access if caller is not a Moderator.
     */
    const hasModeratorPermission = function () {
        return async function (req, res, next) {
            const topicId = req.params.topicId;
            const userId = req.user?.userId;
            if (!topicId || !userId || req.user?.scope === 'partner') return res.unauthorised();

            try {
                const result = await _isModerator(topicId, userId);
                if (result) {
                    req.user.moderator = result.isModerator;
                    return next(null, req, res);
                }
                return res.unauthorised();
            } catch (err) {
                return next(err);
            }
        };
    };

    // ─── Group permissions ────────────────────────────────────────────────────────

    const _groupPermission = async function (groupId, userId, level, allowPublic, allowSelf) {
        // Raw SQL: Complex query with aggregations/subqueries requiring raw SQL
        const result = await db.query(
            `SELECT
                g.visibility = 'public' AS "isPublic",
                gm.level::"enum_GroupMemberUsers_level" >= :level AS "allowed",
                gm."userId" AS uid,
                gm."level" AS level,
                CASE WHEN m."userId" IS NOT NULL THEN TRUE ELSE FALSE END as "isModerator",
                g.id
            FROM "Groups" g
            LEFT JOIN "GroupMemberUsers" gm
                ON (gm."groupId" = g.id AND gm."userId" = :userId AND gm."deletedAt" IS NULL)
            LEFT JOIN "Moderators" m
                ON (m."partnerId" IS NULL AND m."deletedAt" IS NULL) AND m."userId" = gm."userId"
            WHERE g.id = :groupId AND g."deletedAt" IS NULL
            GROUP BY g.id, uid, gm.level, m."userId";`,
            {
                replacements: { groupId, userId, level },
                type: db.QueryTypes.SELECT,
                raw: true
            }
        );

        if (!result?.[0]) return false;

        const { isPublic, allowed } = result[0];
        if (allowed || (allowPublic && isPublic) || allowSelf) {
            return { group: result[0] };
        }
        return false;
    };

    const hasGroupPermission = function (level, allowPublic, allowSelf) {
        return async function (req, res, next) {
            const groupId = req.params.groupId;
            const userId = req.user?.userId;
            let allowDeleteSelf = allowSelf;

            if (allowSelf && userId !== req.params.memberId) {
                allowDeleteSelf = false;
            }

            try {
                const authorizationResult = await _groupPermission(groupId, userId, level, allowPublic, allowDeleteSelf);
                if (authorizationResult) {
                    req.locals = authorizationResult;
                    return next(null, req, res);
                }
                return res.forbidden('Insufficient permissions');
            } catch (err) {
                return next(err);
            }
        };
    };

    // ─── Consolidated access & effective member queries ───────────────────────────

    /**
     * Resolve effective Topic permission for internal integrations (e.g. Etherpad).
     * Preserves SEC-09 rules for public non-draft topics and non-editable statuses.
     *
     * @param {string} topicId Topic UUID
     * @param {string|null|undefined} userId User UUID
     * @returns {Promise<object>} Permission summary { level, isPublic?, status? }
     */
    const getInternalTopicPermission = async function (topicId, userId) {
        if (userId) {
            // Raw SQL: Aggregates direct user and group-inherited topic access levels
            const results = await db.query(
                `SELECT
                    t.visibility = 'public' AS "isPublic",
                    t.status,
                    COALESCE(tmup.level, tmgp.level, 'none') as level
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
                            JOIN "GroupMemberUsers" gm ON (tmg."groupId" = gm."groupId")
                        WHERE tmg."deletedAt" IS NULL
                        AND gm."deletedAt" IS NULL
                        GROUP BY "topicId", "userId"
                    ) AS tmgp ON (tmgp."topicId" = t.id AND tmgp."userId" = :userId)
                WHERE t.id = :topicId
                    AND t."deletedAt" IS NULL;`,
                {
                    replacements: {
                        topicId,
                        userId
                    },
                    type: db.QueryTypes.SELECT,
                    raw: true
                }
            );

            if (results && results[0]) {
                const permissions = results[0];
                // If it's a public non-draft topic, allow anyone to read.
                if (permissions.level === TopicMemberUser.LEVELS.none && permissions.isPublic && permissions.status !== Topic.STATUSES.draft) {
                    permissions.level = TopicMemberUser.LEVELS.read;
                } else if (permissions.level !== TopicMemberUser.LEVELS.none && ![Topic.STATUSES.inProgress, Topic.STATUSES.draft, Topic.STATUSES.ideation].includes(permissions.status)) {
                    permissions.level = TopicMemberUser.LEVELS.read;
                }

                return permissions;
            }

            return { level: TopicMemberUser.LEVELS.none };
        }

        const count = await Topic.count({
            where: {
                id: topicId,
                visibility: Topic.VISIBILITY.public,
                status: {
                    [Op.ne]: Topic.STATUSES.draft
                }
            }
        });

        return { level: count ? TopicMemberUser.LEVELS.read : TopicMemberUser.LEVELS.none };
    };

    /**
     * Get effective Topic member users (direct + via groups, deduplicated with direct priority).
     *
     * @param {string} topicId Topic UUID
     * @param {object} [options] Query options
     * @param {string|null} [options.levelMin=null] Minimum TopicMemberUser level
     * @param {boolean} [options.requireEmail=false] Exclude users without email
     * @returns {Promise<Array>} Array of { id, name, email, language }
     */
    const getEffectiveTopicMembers = async function (topicId, options = {}) {
        const { levelMin = null, requireEmail = false } = options;
        const resolvedLevelMin = (levelMin && TopicMemberUser.LEVELS[levelMin]) ? levelMin : null;

        const replacements = { topicId };
        const filters = ['1 = 1'];
        if (resolvedLevelMin) {
            filters.push('tm.level::"enum_TopicMemberUsers_level" >= :levelMin');
            replacements.levelMin = resolvedLevelMin;
        }
        if (requireEmail) {
            filters.push('tm.email IS NOT NULL');
        }

        // Raw SQL: Resolves direct vs group-inherited member priority using DISTINCT ON
        return db.query(
            `SELECT
                tm.id,
                tm.name,
                tm.email,
                tm.language
            FROM (
                SELECT DISTINCT ON (tm."memberId")
                    tm."memberId" AS id,
                    tm."level",
                    u.name,
                    u.email,
                    u.language
                FROM "Topics" t
                JOIN (
                    SELECT
                        tmu."topicId",
                        tmu."userId" AS "memberId",
                        tmu."level"::text AS level,
                        1 AS "priority"
                    FROM "TopicMemberUsers" tmu
                    WHERE tmu."deletedAt" IS NULL
                    UNION
                    SELECT
                        tmg."topicId",
                        gm."userId" AS "memberId",
                        tmg."level"::text AS level,
                        2 AS "priority"
                    FROM "TopicMemberGroups" tmg
                    JOIN "GroupMemberUsers" gm ON (tmg."groupId" = gm."groupId")
                    JOIN "Groups" g ON (g.id = tmg."groupId")
                    WHERE tmg."deletedAt" IS NULL
                      AND gm."deletedAt" IS NULL
                      AND g."deletedAt" IS NULL
                ) AS tm ON (tm."topicId" = t.id)
                JOIN "Users" u ON (u.id = tm."memberId")
                WHERE t.id = :topicId
                  AND t."deletedAt" IS NULL
                ORDER BY tm."memberId", tm.priority, tm."level"::"enum_TopicMemberUsers_level" DESC
            ) tm
            WHERE ${filters.join(' AND ')}
            ORDER BY tm.name ASC;`,
            {
                replacements,
                type: db.QueryTypes.SELECT,
                raw: true,
                nest: true
            }
        );
    };

    /**
     * Get effective Group member users meeting at least `levelMin`.
     *
     * @param {string} groupId Group UUID
     * @param {object} [options] Query options
     * @param {string} [options.levelMin='admin'] Minimum GroupMemberUser level
     * @returns {Promise<Array>} Array of { id, name, email, level }
     */
    const getEffectiveGroupMembers = async function (groupId, options = {}) {
        const { levelMin = GroupMemberUser.LEVELS.admin } = options;
        const resolvedLevel = (levelMin && GroupMemberUser.LEVELS[levelMin]) ? levelMin : GroupMemberUser.LEVELS.admin;

        // Raw SQL: Enum cast comparison on GroupMemberUsers.level
        return db.query(
            `SELECT
                u.id,
                u.name,
                u.email,
                gm."level" AS level
            FROM "Groups" g
            JOIN "GroupMemberUsers" gm
                ON (gm."groupId" = g.id
                AND gm."deletedAt" IS NULL)
            JOIN "Users" u ON u.id = gm."userId"
            WHERE g.id = :groupId
                AND g."deletedAt" IS NULL
                AND gm.level::"enum_GroupMemberUsers_level" >= :level
            GROUP BY g.id, gm.level, u.id;`,
            {
                replacements: {
                    groupId,
                    level: resolvedLevel
                },
                type: db.QueryTypes.SELECT,
                raw: true,
                nest: true
            }
        );
    };

    /**
     * Get Moderator users (global and optionally partner-scoped).
     *
     * @param {string|null} [sourcePartnerId=null] Source partner UUID
     * @returns {Promise<Array>} Array of { id, email, name, language }
     */
    const getModerators = async function (sourcePartnerId = null) {
        return db.query(
            `SELECT
                u.id,
                u."email",
                u."name",
                u."language"
            FROM "Moderators" m
                JOIN "Users" u ON (u.id = m."userId")
            WHERE u."email" IS NOT NULL
                AND m."deletedAt" IS NULL
                AND (m."partnerId" = :partnerId OR m."partnerId" IS NULL);`,
            {
                replacements: {
                    partnerId: sourcePartnerId || null
                },
                type: db.QueryTypes.SELECT,
                raw: true,
                nest: true
            }
        );
    };

    /**
     * Get distinct user IDs of effective members across one or more Topics.
     *
     * @param {string[]} topicIds Topic UUIDs
     * @returns {Promise<string[]>} Distinct user UUIDs
     */
    const getTopicMemberUserIds = async function (topicIds) {
        if (!Array.isArray(topicIds) || !topicIds.length) {
            return [];
        }

        const rows = await db.query(
            `SELECT DISTINCT member_id AS "userId"
            FROM (
                SELECT tmu."userId" AS member_id
                FROM "TopicMemberUsers" tmu
                WHERE tmu."topicId" IN (:topicIds)
                  AND tmu."deletedAt" IS NULL
                UNION
                SELECT gm."userId" AS member_id
                FROM "TopicMemberGroups" tmg
                JOIN "GroupMemberUsers" gm ON (tmg."groupId" = gm."groupId")
                JOIN "Groups" g ON (g.id = tmg."groupId")
                WHERE tmg."topicId" IN (:topicIds)
                  AND tmg."deletedAt" IS NULL
                  AND gm."deletedAt" IS NULL
                  AND g."deletedAt" IS NULL
            ) members;`,
            {
                replacements: { topicIds },
                type: db.QueryTypes.SELECT,
                raw: true
            }
        );

        return rows.map((r) => r.userId);
    };

    /**
     * Get distinct user IDs of members across one or more Groups.
     *
     * @param {string[]} groupIds Group UUIDs
     * @returns {Promise<string[]>} Distinct user UUIDs
     */
    const getGroupMemberUserIds = async function (groupIds) {
        if (!Array.isArray(groupIds) || !groupIds.length) {
            return [];
        }

        const rows = await db.query(
            `SELECT DISTINCT gm."userId"
            FROM "GroupMemberUsers" gm
            WHERE gm."groupId" IN (:groupIds)
              AND gm."deletedAt" IS NULL;`,
            {
                replacements: { groupIds },
                type: db.QueryTypes.SELECT,
                raw: true
            }
        );

        return rows.map((r) => r.userId);
    };

    /**
     * Build SQL JOIN and WHERE fragments restricting a Topics table alias to topics accessible by userId.
     *
     * @param {string} topicAlias SQL alias for Topics table
     * @param {string|null|undefined} userId User UUID
     * @returns {{ join: string, where: string }} SQL fragments
     */
    const buildUserTopicAccessFilter = function (topicAlias, userId) {
        if (typeof topicAlias !== 'string' || !/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(topicAlias)) {
            throw new Error('Invalid topicAlias');
        }

        if (!userId) {
            return {
                join: '',
                where: ` AND ${topicAlias}.visibility = '${Topic.VISIBILITY.public}'`
            };
        }

        const where = `AND COALESCE(tmup.level, tmgp.level, 'none')::"enum_TopicMemberUsers_level" > 'none'`;
        const join = injectReplacements(`LEFT JOIN (
                    SELECT
                        tmu."topicId",
                        tmu."userId",
                        tmu.level::text AS level
                    FROM "TopicMemberUsers" tmu
                    WHERE tmu."deletedAt" IS NULL
                ) AS tmup ON (tmup."topicId" = ${topicAlias}.id AND tmup."userId" = :userId)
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
                ) AS tmgp ON (tmgp."topicId" = ${topicAlias}.id AND tmgp."userId" = :userId)
        `, db.dialect, { userId });

        return { join, where };
    };

    return {
        _topicPermission,
        hasTopicPermission,
        hasTopicVisibility,
        isModerator,
        hasModeratorPermission,
        _groupPermission,
        hasGroupPermission,
        getInternalTopicPermission,
        getEffectiveTopicMembers,
        getEffectiveGroupMembers,
        getModerators,
        getTopicMemberUserIds,
        getGroupMemberUserIds,
        buildUserTopicAccessFilter
    };
};
