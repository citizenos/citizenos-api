'use strict';

const DomainError = require('../../../shared/utils/DomainError');
const { parseLimit, parseOffset } = require('../../../shared/utils/pagination');

/**
 * Topic membership (users & groups) workflows.
 *
 * @param {object} app Express/container application instance
 * @param {object} deps Dependencies from topicService
 * @param {Function} deps.getById Topic lookup helper
 * @returns {object}
 */
module.exports = function createTopicMembersService (app, { getById }) {
    const logger = app.get('logger');
    const models = app.get('models');
    const db = models.sequelize;
    const Op = db.Sequelize.Op;
    const emailLib = app.get('email');
    const cosActivities = app.get('cosActivities');

    const User = models.User;
    const Group = models.Group;
    const Topic = models.Topic;
    const TopicMemberUser = models.TopicMemberUser;
    const TopicMemberGroup = models.TopicMemberGroup;

    const getActivityContextStr = (activityContext) => (
        activityContext ? (activityContext.method + ' ' + activityContext.path) : ''
    );

    const listTopicMemberUsers = async function ({
        topicId,
        userId = null,
        isModerator = false,
        requirePublic = false,
        offset,
        limit,
        search,
        orderBy,
        order
    }) {
        if (requirePublic) {
            const topic = await getById(topicId, null, {
                where: {
                    visibility: Topic.VISIBILITY.public
                }
            });
            if (!topic) {
                throw DomainError.notFound();
            }
        }

        const limitDefault = 10;
        const limitMax = 100;
        const safeOffset = parseOffset(offset, 0);
        const safeLimit = parseLimit(limit, limitDefault, limitMax, { overMaxStrategy: 'clamp' });

        let sortOrder = order || 'ASC';
        if (sortOrder && ['asc', 'desc'].indexOf(sortOrder.trim().toLowerCase()) === -1) {
            sortOrder = 'ASC';
        }

        let sortSql = ' ORDER BY ';
        if (orderBy) {
            switch (orderBy) {
                case 'name':
                    sortSql += ` tm.name ${sortOrder} `;
                    break;
                case 'level':
                    sortSql += ` tm."level"::"enum_TopicMemberUsers_level" ${sortOrder} `;
                    break;
                default:
                    sortSql += ' tm.name ASC ';
            }
        } else {
            sortSql += ' tm.name ASC ';
        }

        const escapedSearch = search ? search.replace(/[\\%_]/g, '\\$&') : null;
        let where = '';
        if (escapedSearch) {
            if (isModerator) {
                where = ' WHERE tm.name ILIKE :search ESCAPE \'\\\' OR tm.email ILIKE :search ESCAPE \'\\\' ';
            } else {
                where = ' WHERE tm.name ILIKE :search ESCAPE \'\\\' ';
            }
        }

        let dataForModeratorAndAdmin = '';
        let joinForAdmin = '';
        let groupForAdmin = '';
        if (isModerator) {
            dataForModeratorAndAdmin = `
            tm.email,
            `;
            joinForAdmin = ' LEFT JOIN "UserConnections" uc ON (uc."userId" = tm.id AND uc."connectionId" = \'esteid\') ';
            groupForAdmin = ', uc."connectionData"::jsonb ';
        }

        // Raw SQL: Complex query with aggregations/subqueries requiring raw SQL
        const users = await db
            .query(
                `SELECT
                tm.id,
                tm.level,
                tmu.level AS "levelUser",
                tm.name,
                tm.company,
                tm."imageUrl",
                ${dataForModeratorAndAdmin}
                json_agg(
                    json_build_object('id', tmg."groupId",
                    'name', tmg.name,
                    'level', tmg."level"
                    )
                ) as "groups.rows",
                count(*) OVER()::integer AS "countTotal"
            FROM (
                SELECT DISTINCT ON(id)
                    tm."memberId" as id,
                    tm."level",
                    u.name,
                    u.company,
                    u."imageUrl",
                    u.email
                FROM "Topics" t
                JOIN (
                    SELECT
                        tmu."topicId",
                        tmu."userId" AS "memberId",
                        tmu."level"::text,
                        1 as "priority"
                    FROM "TopicMemberUsers" tmu
                    WHERE tmu."deletedAt" IS NULL
                    UNION
                    SELECT
                        tmg."topicId",
                        gm."userId" AS "memberId",
                        tmg."level"::text,
                        2 as "priority"
                    FROM "TopicMemberGroups" tmg
                    LEFT JOIN "GroupMemberUsers" gm ON (tmg."groupId" = gm."groupId")
                    WHERE tmg."deletedAt" IS NULL
                    AND gm."deletedAt" IS NULL
                ) AS tm ON (tm."topicId" = t.id)
                JOIN "Users" u ON (u.id = tm."memberId")
                WHERE t.id = :topicId
                ORDER BY id, tm.priority, tm."level"::"enum_TopicMemberUsers_level" DESC
            ) tm
            LEFT JOIN "TopicMemberUsers" tmu ON (tmu."userId" = tm.id AND tmu."topicId" = :topicId)
            LEFT JOIN (
                SELECT
                    gm."userId",
                    tmg."groupId",
                    tmg."topicId",
                    tmg.level,
                    CASE
                        WHEN g.visibility = 'public' OR viewer_gmu.level IS NOT NULL THEN g.name
                        ELSE NULL
                    END AS name
                FROM "GroupMemberUsers" gm
                JOIN "TopicMemberGroups" tmg ON tmg."groupId" = gm."groupId" AND tmg."deletedAt" IS NULL
                JOIN "Groups" g ON g.id = tmg."groupId" AND g."deletedAt" IS NULL
                LEFT JOIN "GroupMemberUsers" viewer_gmu ON viewer_gmu."groupId" = g.id AND viewer_gmu."userId" = :userId AND viewer_gmu."deletedAt" IS NULL
                WHERE gm."deletedAt" IS NULL
            ) tmg ON tmg."topicId" = :topicId AND (tmg."userId" = tm.id)
            ${joinForAdmin}
            ${where}
            GROUP BY tm.id, tm.level, tmu.level, tm.name, tm.company, tm."imageUrl", tm.email ${groupForAdmin}
            ${sortSql}
            LIMIT :limit
            OFFSET :offset
            ;`,
                {
                    replacements: {
                        topicId,
                        userId,
                        search: escapedSearch ? `%${escapedSearch}%` : undefined,
                        limit: safeLimit,
                        offset: safeOffset
                    },
                    type: db.QueryTypes.SELECT,
                    raw: true,
                    nest: true
                }
            );

        let countTotal = 0;
        if (users?.length) {
            countTotal = users[0].countTotal;
        }
        users.forEach(function (userRow) {
            delete userRow.countTotal;

            userRow.groups.rows.forEach(function (group, index) {
                if (group.id === null) {
                    userRow.groups.rows.splice(index, 1);
                } else if (group.level === null) {
                    group.name = null;
                }
            });
            userRow.groups.count = userRow.groups.rows.length;
        });

        return {
            countTotal,
            count: users.length,
            rows: users
        };
    };

    const listPublicTopicMemberGroups = async function ({ topicId, userId = null, offset, limit, search, order, sortOrder }) {
        const publicTopic = await Topic.findOne({
            where: {
                id: topicId,
                visibility: Topic.VISIBILITY.public,
                status: {
                    [Op.ne]: Topic.STATUSES.draft
                }
            },
            attributes: ['id']
        });
        if (!publicTopic) {
            throw DomainError.notFound();
        }

        const limitDefault = 10;
        const limitMax = 100;
        const safeOffset = parseOffset(offset, 0);
        const safeLimit = parseLimit(limit, limitDefault, limitMax, { overMaxStrategy: 'clamp' });

        let safeSortOrder = sortOrder || 'ASC';
        if (safeSortOrder && ['asc', 'desc'].indexOf(safeSortOrder.toLowerCase()) === -1) {
            safeSortOrder = 'ASC';
        }

        let sortSql = ' ORDER BY ';
        if (order) {
            switch (order) {
                case 'name':
                    sortSql += ` mg.name ${safeSortOrder} `;
                    break;
                case 'level':
                    sortSql += ` mg."level"::"enum_TopicMemberGroups_level" ${safeSortOrder} `;
                    break;
                case 'members.users.count':
                    sortSql += ` mg."members.users.count" ${safeSortOrder} `;
                    break;
                default:
                    sortSql = ' ';
            }
        } else {
            sortSql = ' ';
        }

        let where = '';
        if (search) {
            where = 'WHERE mg.name ILIKE :search';
        }
        let userLevelField = '';
        let userLevelJoin = '';
        if (userId) {
            userLevelField = ' gmu.level as "permission.level", ';
            userLevelJoin = ' LEFT JOIN "GroupMemberUsers" gmu ON (gmu."groupId" = g.id AND gmu."userId" = :userId AND gmu."deletedAt" IS NULL) ';
        }

        // Raw SQL: Complex query with aggregations/subqueries requiring raw SQL
        const groups = await db
            .query(
                `
                SELECT mg.*,count(*) OVER()::integer AS "countTotal" FROM (
                    SELECT
                        g.id,
                        g.name,
                        g."createdAt",
                        g."updatedAt",
                        tmg.level,
                        ${userLevelField}
                        g.visibility,
                        gmuc.count as "members.users.count"
                    FROM "TopicMemberGroups" tmg
                        JOIN "Groups" g ON (tmg."groupId" = g.id)
                        JOIN (
                            SELECT
                                "groupId",
                                COUNT(*) as count
                            FROM "GroupMemberUsers"
                            WHERE "deletedAt" IS NULL
                            GROUP BY 1
                        ) as gmuc ON (gmuc."groupId" = g.id)
                        ${userLevelJoin}
                    WHERE tmg."topicId" = :topicId AND g."visibility" = 'public'
                    AND tmg."deletedAt" IS NULL
                    AND g."deletedAt" IS NULL
                    ORDER BY level DESC
                ) mg
                ${where}
                ${sortSql}
                LIMIT :limit
                OFFSET :offset;`,
                {
                    replacements: {
                        topicId,
                        userId,
                        search: `%${search}%`,
                        limit: safeLimit,
                        offset: safeOffset
                    },
                    type: db.QueryTypes.SELECT,
                    raw: true,
                    nest: true
                }
            );

        let countTotal = 0;
        if (groups && groups.length) {
            countTotal = groups[0].countTotal;
        }
        groups.forEach(function (group) {
            delete group.countTotal;
        });

        return {
            countTotal,
            count: groups.length,
            rows: groups
        };
    };

    const listAuthTopicMemberGroups = async function ({ topicId, userId, offset, limit, search, order, sortOrder }) {
        const limitDefault = 10;
        const limitMax = 100;
        const safeOffset = parseOffset(offset, 0);
        const safeLimit = parseLimit(limit, limitDefault, limitMax, { overMaxStrategy: 'clamp' });

        let safeSortOrder = sortOrder || 'ASC';
        if (safeSortOrder && ['asc', 'desc'].indexOf(safeSortOrder.toLowerCase()) === -1) {
            safeSortOrder = 'ASC';
        }

        let sortSql = ' ORDER BY ';
        if (order) {
            switch (order) {
                case 'name':
                    sortSql += ` mg.name ${safeSortOrder} `;
                    break;
                case 'level':
                    sortSql += ` mg."level"::"enum_TopicMemberGroups_level" ${safeSortOrder} `;
                    break;
                case 'members.users.count':
                    sortSql += ` mg."members.users.count" ${safeSortOrder} `;
                    break;
                default:
                    sortSql = ' ';
            }
        } else {
            sortSql = ' ';
        }

        let where = '';
        if (search) {
            where = 'WHERE mg.name ILIKE :search';
        }

        // Raw SQL: Complex query with aggregations/subqueries requiring raw SQL
        const groups = await db
            .query(
                `
                SELECT mg.*,count(*) OVER()::integer AS "countTotal" FROM (
                    SELECT
                        g.id,
                        CASE
                            WHEN gmu.level IS NOT NULL OR g.visibility = 'public' THEN g.name
                            ELSE NULL
                        END as "name",
                        g."createdAt",
                        g."updatedAt",
                        tmg.level,
                        gmu.level as "permission.level",
                        g.visibility,
                        gmuc.count as "members.users.count"
                    FROM "TopicMemberGroups" tmg
                        JOIN "Groups" g ON (tmg."groupId" = g.id)
                        JOIN (
                            SELECT
                                "groupId",
                                COUNT(*) as count
                            FROM "GroupMemberUsers"
                            WHERE "deletedAt" IS NULL
                            GROUP BY 1
                        ) as gmuc ON (gmuc."groupId" = g.id)
                        LEFT JOIN "GroupMemberUsers" gmu ON (gmu."groupId" = g.id AND gmu."userId" = :userId AND gmu."deletedAt" IS NULL)
                    WHERE tmg."topicId" = :topicId
                    AND tmg."deletedAt" IS NULL
                    AND g."deletedAt" IS NULL
                    ORDER BY level DESC
                ) mg
                ${where}
                ${sortSql}
                LIMIT :limit
                OFFSET :offset;`,
                {
                    replacements: {
                        topicId,
                        userId,
                        search: `%${search}%`,
                        limit: safeLimit,
                        offset: safeOffset
                    },
                    type: db.QueryTypes.SELECT,
                    raw: true,
                    nest: true
                }
            );

        let countTotal = 0;
        if (groups && groups.length) {
            countTotal = groups[0].countTotal;
        }
        groups.forEach(function (group) {
            delete group.countTotal;
        });

        return {
            countTotal,
            count: groups.length,
            rows: groups
        };
    };

    const checkPermissionsForGroups = async function (groupIds, userId, level) {
        let groupIdsArr = groupIds;
        if (!Array.isArray(groupIdsArr)) {
            groupIdsArr = [groupIdsArr];
        }
        const uniqueGroupIds = [...new Set(groupIdsArr.filter(Boolean))];
        if (!uniqueGroupIds.length) {
            throw DomainError.forbidden();
        }

        const LEVELS = {
            none: 0,
            read: 1,
            edit: 2,
            admin: 3
        };

        const minRequiredLevel = level || 'read';

        // Raw SQL: Complex query with aggregations/subqueries requiring raw SQL
        const result = await db
            .query(
                `
                SELECT
                    g.visibility = 'public' AS "isPublic",
                    gm."userId" AS "allowed",
                    gm."userId" AS uid,
                    gm."level" AS level,
                    g.id
                FROM "Groups" g
                LEFT JOIN "GroupMemberUsers" gm
                    ON(gm."groupId" = g.id)
                WHERE g.id IN (:groupIds)
                    AND gm."userId" = :userId
                    AND gm."deletedAt" IS NULL
                    AND g."deletedAt" IS NULL
                GROUP BY id, uid, level;`,
                {
                    replacements: {
                        groupIds: uniqueGroupIds,
                        userId: userId,
                        level: minRequiredLevel
                    },
                    type: db.QueryTypes.SELECT,
                    raw: true
                }
            );

        if (!result || result.length < uniqueGroupIds.length) {
            throw DomainError.forbidden();
        }

        for (const row of result) {
            const blevel = row.level;
            if (!blevel || LEVELS[minRequiredLevel] > LEVELS[blevel]) {
                logger.warn('Access denied to topic due to member without permissions trying to use group! ', 'userId:', userId);
                throw DomainError.forbidden();
            }
        }

        return result;
    };

    const addTopicMemberGroups = async function ({ topicId, userId, members: rawMembers, activityContext }) {
        let members = rawMembers;
        if (!Array.isArray(members)) {
            members = [members];
        }

        const groupIds = [];
        members.forEach(function (member) {
            groupIds.push(member.groupId);
        });

        const allowedGroups = await checkPermissionsForGroups(groupIds, userId, 'admin');
        if (!allowedGroups || !allowedGroups[0]) {
            throw DomainError.forbidden();
        }

        const groupIdsToInvite = [];
        let topicStatus = null;
        const activityContextStr = getActivityContextStr(activityContext);

        await db.transaction(async function (t) {
            const topic = await getById(topicId, null, { transaction: t });
            topicStatus = topic?.status || null;
            const existingMembers = await TopicMemberGroup.findAll({
                where: {
                    topicId: topicId,
                    groupId: {
                        [Op.in]: groupIds
                    }
                },
                paranoid: false,
                transaction: t
            });
            const findOrCreateTopicMemberGroups = allowedGroups.map(async function (group) {
                const member = members.find((o) => o.groupId === group.id);
                const level = member.level || TopicMemberUser.LEVELS.read;
                const existing = existingMembers.find((item) => item.groupId === member.groupId);
                if (existing) {
                    if (existing.deletedAt) {
                        await existing.restore({ transaction: t });
                    }
                    existing.level = level;
                    await existing.save({ transaction: t });
                    return [existing, false];
                }
                const created = await TopicMemberGroup.create({
                    topicId: topicId,
                    groupId: member.groupId,
                    level
                }, { transaction: t });
                return [created, true];
            });

            const memberGroupActivities = [];
            const results = await Promise.allSettled(findOrCreateTopicMemberGroups);
            results.forEach((inspection) => {
                if (inspection.status === 'fulfilled') {
                    const member = inspection.value[0];
                    const exists = existingMembers.find((item) => item.groupId === member.groupId && !item.deletedAt);
                    const memberGroup = member.toJSON();
                    if (!exists) {
                        groupIdsToInvite.push(memberGroup.groupId);
                        const groupData = allowedGroups.find((item) => item.id === memberGroup.groupId);
                        const group = Group.build(groupData);

                        const addActivity = cosActivities.addActivity(
                            topic,
                            {
                                type: 'User',
                                id: userId,
                                ip: activityContext?.ip
                            },
                            null,
                            group,
                            activityContextStr,
                            t
                        );
                        memberGroupActivities.push(addActivity);
                    }
                } else {
                    logger.error('Adding Group failed', inspection.reason);
                }
            });
            await Promise.all(memberGroupActivities);
        });

        if (groupIdsToInvite.length && topicStatus !== Topic.STATUSES.draft) {
            try {
                const emailResult = await emailLib.sendTopicMemberGroupCreate(groupIdsToInvite, userId, topicId);
                if (emailResult && emailResult.errors) {
                    logger.error('ERRORS', emailResult.errors);
                }
            } catch (emailErr) {
                logger.error('Sending Topic member group email failed', emailErr);
            }
        }
    };

    const updateTopicMemberUser = async function ({ topicId, memberId, level, userId, activityContext }) {
        const activityContextStr = getActivityContextStr(activityContext);

        await db.transaction(async function (t) {
            const topicAdminMembers = await TopicMemberUser.findAll({
                where: {
                    topicId: topicId,
                    level: TopicMemberUser.LEVELS.admin
                },
                attributes: ['userId'],
                transaction: t,
                lock: t.LOCK.UPDATE,
                raw: true
            });
            const topicMemberUser = await TopicMemberUser.findOne({
                where: {
                    topicId: topicId,
                    userId: memberId
                },
                transaction: t
            });

            if (topicAdminMembers && topicAdminMembers.length === 1 && topicAdminMembers.find((m) => m.userId === memberId)) {
                throw DomainError.badRequest('Cannot revoke admin permissions from the last admin member.');
            }

            if (topicMemberUser) {
                topicMemberUser.level = level;

                await cosActivities.updateActivity(
                    topicMemberUser,
                    null,
                    {
                        type: 'User',
                        id: userId,
                        ip: activityContext?.ip
                    },
                    activityContextStr,
                    t
                );

                await topicMemberUser.save({
                    transaction: t
                });
            } else {
                await TopicMemberUser.create({
                    topicId: topicId,
                    userId: memberId,
                    level: level
                }, { transaction: t });
            }
        });
    };

    const updateTopicMemberGroup = async function ({ topicId, memberId, level, userId, activityContext }) {
        const topicMemberGroup = await TopicMemberGroup.findOne({
            where: {
                topicId: topicId,
                groupId: memberId
            }
        });
        if (!topicMemberGroup) {
            throw DomainError.notFound('Group member not found');
        }

        const activityContextStr = getActivityContextStr(activityContext);

        await db.transaction(async function (t) {
            topicMemberGroup.level = level;

            await cosActivities.updateActivity(
                topicMemberGroup,
                null,
                {
                    type: 'User',
                    id: userId,
                    ip: activityContext?.ip
                },
                activityContextStr,
                t
            );

            await topicMemberGroup.save({ transaction: t });
        });
    };

    const removeTopicMemberUser = async function ({ topicId, memberId, userId, activityContext }) {
        // Raw SQL: Complex query with aggregations/subqueries requiring raw SQL
        const topicMemberUsers = await db
            .query(
                `SELECT
                    t.id as "Topic.id",
                    t.title as "Topic.title",
                    t.description as "Topic.description",
                    t.status as "Topic.status",
                    t.visibility as "Topic.visibility",
                    tj."token" as "Topic.join.token",
                    tj."level" as "Topic.join.level",
                    t.categories as "Topic.categories",
                    t."padUrl" as "Topic.padUrl",
                    t."sourcePartnerId" as "Topic.sourcePartnerId",
                    t."endsAt" as "Topic.endsAt",
                    t.hashtag as "Topic.hashtag",
                    t."createdAt" as "Topic.createdAt",
                    t."updatedAt" as "Topic.updatedAt",
                    u.id as "User.id",
                    u.name as "User.name",
                    u.company as "User.company",
                    u.language as "User.language",
                    u.email as "User.email",
                    u."imageUrl" as "User.imageUrl"
                FROM
                    "TopicMemberUsers" tmu
                JOIN "Topics" t
                    ON t.id = tmu."topicId"
                JOIN "TopicJoins" tj
                    ON (tj."topicId" = t.id AND tj."deletedAt" IS NULL)
                JOIN "Users" u
                    ON u.id = tmu."userId"
                    WHERE
                    tmu."userId" = :userId
                    AND
                    tmu."topicId" = :topicId
                ;`,
                {
                    replacements: {
                        topicId: topicId,
                        userId: memberId
                    },
                    type: db.QueryTypes.SELECT,
                    raw: true,
                    nest: true
                }
            );

        const row = topicMemberUsers && topicMemberUsers[0];
        if (!row) {
            const inheritedRows = await db.query(
                `
                SELECT gmu."groupId"
                FROM "TopicMemberGroups" tmg
                JOIN "GroupMemberUsers" gmu ON gmu."groupId" = tmg."groupId"
                WHERE tmg."topicId" = :topicId
                    AND gmu."userId" = :userId
                    AND tmg."deletedAt" IS NULL
                    AND gmu."deletedAt" IS NULL
                LIMIT 1
                `,
                {
                    replacements: { topicId, userId: memberId },
                    type: db.QueryTypes.SELECT,
                    raw: true
                }
            );
            if (inheritedRows && inheritedRows.length > 0) {
                throw DomainError.badRequest('Cannot remove a member inherited via a group.');
            }
            throw DomainError.notFound('Topic member not found.');
        }
        const topic = Topic.build(row.Topic);
        if (topic.status === Topic.STATUSES.closed && userId !== memberId) {
            throw DomainError.forbidden();
        }
        const user = User.build(row.User);
        topic.dataValues.id = topicId;
        user.dataValues.id = memberId;
        const activityContextStr = getActivityContextStr(activityContext);

        await db
            .transaction(async function (t) {
                const result = await TopicMemberUser.findAll({
                    where: {
                        topicId: topicId,
                        level: TopicMemberUser.LEVELS.admin
                    },
                    attributes: ['userId'],
                    transaction: t,
                    lock: t.LOCK.UPDATE,
                    raw: true
                });

                // At least 1 admin member has to remain at all times..
                if (result.length === 1 && result.find((r) => r.userId === memberId)) {
                    throw DomainError.badRequest('Cannot delete the last admin member.', 10);
                }

                if (memberId === userId) {
                    logger.debug('Member is leaving the Topic', {
                        memberId: memberId,
                        topicId: topicId
                    });
                    await cosActivities
                        .leaveActivity(topic, {
                            type: 'User',
                            id: userId,
                            ip: activityContext?.ip
                        }, activityContextStr, t);
                } else {
                    await cosActivities
                        .deleteActivity(user, topic, {
                            type: 'User',
                            id: userId,
                            ip: activityContext?.ip
                        }, activityContextStr, t);
                }

                // Raw SQL: Postgres does not support LIMIT for DELETE; use hidden ctid column
                await db
                    .query(
                        `
                        DELETE FROM
                            "TopicMemberUsers"
                        WHERE ctid IN (
                            SELECT
                                ctid
                            FROM "TopicMemberUsers"
                            WHERE "topicId" = :topicId
                                AND "userId" = :userId
                            LIMIT 1
                        )
                        `,
                        {
                            replacements: {
                                topicId: topicId,
                                userId: memberId
                            },
                            type: db.QueryTypes.DELETE,
                            transaction: t,
                            raw: true
                        }
                    );
            });
    };

    const removeTopicMemberGroup = async function ({ topicId, memberId, userId, activityContext }) {
        // Raw SQL: Complex query with aggregations/subqueries requiring raw SQL
        const topicMemberGroup = await db
            .query(
                `
                SELECT
                    t.id as "Topic.id",
                    t.title as "Topic.title",
                    t.description as "Topic.description",
                    t.status as "Topic.status",
                    t.visibility as "Topic.visibility",
                    t.intro as "Topic.intro",
                    t.country as "Topic.country",
                    t.language as "Topic.language",
                    t.contact as "Topic.contact",
                    tj."token" as "Topic.join.token",
                    tj."level" as "Topic.join.level",
                    t.categories as "Topic.categories",
                    t."padUrl" as "Topic.padUrl",
                    t."sourcePartnerId" as "Topic.sourcePartnerId",
                    t."endsAt" as "Topic.endsAt",
                    t.hashtag as "Topic.hashtag",
                    t."createdAt" as "Topic.createdAt",
                    t."updatedAt" as "Topic.updatedAt",
                    g.id as "Group.id",
                    g."parentId" as "Group.parentId",
                    g.name as "Group.name",
                    g."creatorId" as "Group.creator.id",
                    g.visibility as "Group.visibility",
                    g.contact as "Group.contact",
                    g.country as "Group.country",
                    g.language as "Group.language",
                    g.rules as "Group.rules"
                FROM
                    "TopicMemberGroups" tmg
                JOIN "Topics" t
                    ON t.id = tmg."topicId"
                LEFT JOIN "TopicJoins" tj
                    ON (tj."topicId" = t.id AND tj."deletedAt" IS NULL)
                JOIN "Groups" g
                    ON g.id = tmg."groupId"
                    WHERE
                    tmg."groupId" = :groupId
                    AND
                    tmg."topicId" = :topicId
                ;`,
                {
                    replacements: {
                        topicId: topicId,
                        groupId: memberId
                    },
                    type: db.QueryTypes.SELECT,
                    raw: true,
                    nest: true
                }
            );
        const row = topicMemberGroup && topicMemberGroup[0];
        if (!row) {
            throw DomainError.notFound('Group member not found');
        }
        const topic = Topic.build(row.Topic);
        topic.dataValues.id = topicId;
        const group = Group.build(row ? row.Group : {});
        group.dataValues.id = memberId;
        const activityContextStr = getActivityContextStr(activityContext);

        await db.transaction(async function (t) {
            await cosActivities.deleteActivity(
                group,
                topic,
                {
                    type: 'User',
                    id: userId,
                    ip: activityContext?.ip
                },
                activityContextStr,
                t
            );

            // Raw SQL: Postgres does not support LIMIT for DELETE; use hidden ctid column
            await db
                .query(
                    `
                        DELETE FROM
                            "TopicMemberGroups"
                        WHERE ctid IN (
                            SELECT
                                ctid
                            FROM "TopicMemberGroups"
                            WHERE "topicId" = :topicId
                            AND "groupId" = :groupId
                            LIMIT 1
                        )
                        `,
                    {
                        replacements: {
                            topicId: topicId,
                            groupId: memberId
                        },
                        type: db.QueryTypes.DELETE,
                        transaction: t,
                        raw: true
                    }
                );
        });
    };

    return {
        listTopicMemberUsers,
        listPublicTopicMemberGroups,
        listAuthTopicMemberGroups,
        addTopicMemberGroups,
        updateTopicMemberUser,
        updateTopicMemberGroup,
        removeTopicMemberUser,
        removeTopicMemberGroup
    };
};
