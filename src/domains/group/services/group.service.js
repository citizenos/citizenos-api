'use strict';

const fs = require('fs');
const path = require('path');
const validator = require('validator');
const DomainError = require('../../../shared/utils/DomainError');
const { parseLimit, parseOffset } = require('../../../shared/utils/pagination');
const { buildMultiWordIlike } = require('../../../shared/utils/search');
const createGroupMembersService = require('./groupMembers.service');
const createGroupInvitesService = require('./groupInvites.service');
const createGroupRequestsService = require('./groupRequests.service');

module.exports = function (app) {
    const config = app.get('config');
    const logger = app.get('logger');
    const models = app.get('models');
    const db = models.sequelize;
    const cosActivities = app.get('cosActivities');
    const cosUpload = app.get('cosUpload');
    const _ = app.get('lodash');

    const Group = models.Group;
    const GroupJoin = models.GroupJoin;
    const GroupFavourite = models.GroupFavourite;
    const GroupMemberUser = models.GroupMemberUser;
    const User = models.User;

    const getActivityContextStr = (activityContext) => (
        activityContext ? (activityContext.method + ' ' + activityContext.path) : ''
    );

    const groupMembersService = createGroupMembersService(app);
    const groupInvitesService = createGroupInvitesService(app);
    const groupRequestsService = createGroupRequestsService(app);

    /**
     * Fetch a group for an unauthenticated (or optionally authenticated) request.
     * Only returns public groups.
     */
    const getByIdPublic = async function (groupId, userId) {
        let userLevelSql = '';
        let userLevelJoin = '';

        if (userId) {
            userLevelSql = ` COALESCE(gmu.level, null) AS "userLevel",
                CASE
                   WHEN gmu.level = 'admin' THEN gj.token
                   ELSE NULL
                END as "join.token",
                CASE
                   WHEN gmu.level = 'admin' THEN gj.level
                   ELSE NULL
                   END as "join.level",`;
            userLevelJoin = ` LEFT JOIN "GroupMemberUsers" gmu ON gmu."userId"=:userId AND gmu."groupId" = g.id AND gmu."deletedAt" IS NULL `;
        }

        // Raw SQL: Complex query with aggregations/subqueries requiring raw SQL
        const [group] = await db.query(
            `SELECT
                 g.id,
                 g."parentId" AS "parent.id",
                 g.name,
                 g.description,
                 g.visibility,
                 g.rules,
                 g.country,
                 g.language,
                 g.contact,
                 g."imageUrl",
                 g."createdAt",
                 g."updatedAt",
                 c.id as "creator.id",
                 c.name as "creator.name",
                 c."createdAt" as "creator.createdAt",
                 ${userLevelSql}
                 mc.count as "members.users.count",
                 COALESCE(gtc.count, '{"total": 0}') as "members.topics.count"
            FROM "Groups" g
                LEFT JOIN "Users" c ON (c.id = g."creatorId")
                LEFT JOIN (
                    SELECT "groupId", count("userId") AS "count"
                    FROM "GroupMemberUsers"
                    WHERE "deletedAt" IS NULL
                    GROUP BY "groupId"
                ) AS mc ON (mc."groupId" = g.id)
                LEFT JOIN (
                    SELECT tmgtc."groupId", tmgtc.count::jsonb || tmc.count::jsonb as count
                    FROM (
                        SELECT
                            "groupId",
                            jsonb_object_agg('total', total) as count
                        FROM (
                            SELECT
                                tmg."groupId",
                                COUNT(tmg."groupId") AS total
                            FROM "TopicMemberGroups" tmg
                            WHERE tmg."groupId" = :groupId
                            GROUP BY tmg."groupId"
                        ) as tmgtc
                        GROUP BY "groupId"
                    ) as tmgtc
                    LEFT JOIN (
                        SELECT
                            tmc."groupId",
                            jsonb_object_agg(tmc.status, tmc.count) as count
                        FROM
                        (
                            SELECT
                                tmg."groupId",
                                t."status",
                                count(tmg."topicId") AS "count"
                            FROM "TopicMemberGroups" tmg
                            JOIN "Topics" t ON t.id = tmg."topicId"
                            WHERE tmg."deletedAt" IS NULL AND
                            tmg."groupId" = :groupId
                            GROUP BY tmg."groupId", t.status
                        ) as tmc
                        GROUP BY "groupId"
                    ) tmc ON tmgtc."groupId" = tmc."groupId"
                ) AS gtc ON (gtc."groupId" = g.id)
                LEFT JOIN "GroupJoins" gj ON (gj."groupId" = g.id)
                ${userLevelJoin}
            WHERE g.id = :groupId
            AND g."deletedAt" IS NULL
            AND g.visibility = 'public';`,
            {
                replacements: { groupId, userId },
                type: db.QueryTypes.SELECT,
                raw: true,
                nest: true
            }
        );

        if (group && !group.join) {
            group.join = { token: null, level: null };
        }
        return group || null;
    };

    /**
     * Fetch a group for an authenticated member request.
     */
    const getById = async function (groupId, userId) {
        // Raw SQL: Complex query with aggregations/subqueries requiring raw SQL
        const [group] = await db.query(
            `SELECT
                 g.id,
                 g."parentId" AS "parent.id",
                 g.name,
                 g.description,
                 g.rules,
                 g.country,
                 g.language,
                 g.contact,
                 g.visibility,
                 g."imageUrl",
                 g."createdAt",
                 g."updatedAt",
                 CASE
                    WHEN gf."groupId" = g.id THEN true
                    ELSE false
                 END as "favourite",
                 c.id as "creator.id",
                 CASE
                    WHEN gmu.level = 'admin' THEN c.email
                 ELSE NULL
                 END as "creator.email",
                 c.name as "creator.name",
                 c."createdAt" as "creator.createdAt",
                 CASE
                    WHEN gmu.level = 'admin' THEN gj.token
                 ELSE NULL
                 END as "join.token",
                 CASE
                    WHEN gmu.level = 'admin' THEN gj.level
                 ELSE NULL
                 END as "join.level",
                 COALESCE (gmu.level, null) AS "userLevel",
                 mc.count as "members.users.count",
                 COALESCE(gtc.count, '{"total": 0}') as "members.topics.count"
            FROM "Groups" g
                LEFT JOIN "Users" c ON (c.id = g."creatorId")
                LEFT JOIN (
                    SELECT "groupId", count("userId") AS "count"
                    FROM "GroupMemberUsers"
                    WHERE "deletedAt" IS NULL
                    GROUP BY "groupId"
                ) AS mc ON (mc."groupId" = g.id)
                LEFT JOIN (
                    SELECT tmgtc."groupId", tmgtc.count::jsonb || tmc.count::jsonb as count
                    FROM (
                        SELECT
                            "groupId",
                            jsonb_object_agg('total', total) as count
                        FROM (
                            SELECT
                                tmg."groupId",
                                COUNT(tmg."groupId") AS total
                            FROM "TopicMemberGroups" tmg
                            WHERE tmg."groupId" = :groupId
                            GROUP BY tmg."groupId"
                        ) as tmgtc
                        GROUP BY "groupId"
                    ) as tmgtc
                    LEFT JOIN (
                        SELECT
                            tmc."groupId",
                            jsonb_object_agg(tmc.status, tmc.count) as count
                        FROM
                        (
                            SELECT
                                tmg."groupId",
                                t."status",
                                count(tmg."topicId") AS "count"
                            FROM "TopicMemberGroups" tmg
                            JOIN "Topics" t ON t.id = tmg."topicId"
                            WHERE tmg."deletedAt" IS NULL AND
                            tmg."groupId" = :groupId
                            GROUP BY tmg."groupId", t.status
                        ) as tmc
                        GROUP BY "groupId"
                    ) tmc ON tmgtc."groupId" = tmc."groupId"
                ) AS gtc ON (gtc."groupId" = g.id)
                LEFT JOIN "GroupFavourites" gf ON gf."groupId" = g.id AND gf."userId" = :userId
                LEFT JOIN "GroupJoins" gj ON (gj."groupId" = g.id)
                LEFT JOIN "GroupMemberUsers" gmu ON (gmu."groupId" = g.id AND gmu."userId" = :userId AND gmu."deletedAt" IS NULL)
            WHERE g.id = :groupId;`,
            {
                replacements: { groupId, userId },
                type: db.QueryTypes.SELECT,
                raw: true,
                nest: true
            }
        );

        if (!group) return null;
        if (group.creator && group.creator.email === null) delete group.creator.email;
        if (group.join && !group.join.token) delete group.join;
        return group;
    };

    /**
     * List groups a user is a member of, with optional filters.
     */
    const list = async function (userId, filters) {
        const {
            include,
            visibility,
            search,
            creatorId,
            favourite,
            country,
            language,
            orderBy = 'updatedAt',
            order = 'DESC',
            offset = 0,
            limit = 26
        } = filters;

        const safeOffset = parseOffset(offset, 0);
        const safeLimit = parseLimit(limit, 26, 100);
        const safeOrder = (typeof order === 'string' && order.toLowerCase() === 'asc') ? 'ASC' : 'DESC';

        let joinText = '';
        let returnFields = '';
        let where = ` WHERE g."deletedAt" IS NULL AND gmu."deletedAt" is NULL AND gmu."userId" = :userId `;

        const userGroupSearchMatch = buildMultiWordIlike('g.name', search, 'userGroupTok');
        if (userGroupSearchMatch.clause) where += ` AND ${userGroupSearchMatch.clause} `;
        if (creatorId) where += ` AND c.id =:creatorId `;
        if (favourite) where += ` AND gf."groupId" = g.id AND gf."userId" = :userId`;
        if (country) where += ` AND g.country ILIKE :country `;
        if (language) where += ` AND g.language ILIKE :language `;
        if (visibility && Object.values(Group.VISIBILITY).indexOf(visibility) > -1) {
            where += ` AND g.visibility=:visibility `;
        }

        let orderBySql = ' ORDER BY ';
        switch (orderBy) {
            case 'name': orderBySql += ' g.name '; break;
            case 'activityCount': orderBySql += ' ga.count '; break;
            case 'memberCount': orderBySql += ' "members.users.count" '; break;
            case 'topicCount': orderBySql += ' "members.topics.count" '; break;
            case 'createdAt': orderBySql += ' g."createdAt" '; break;
            case 'activity': orderBySql += ' ga."updatedAt" '; break;
            default: orderBySql += ' g."updatedAt" ';
        }
        orderBySql += safeOrder;

        if (include) {
            let union = false;
            joinText = 'LEFT JOIN (';
            if (include.indexOf('member.topic') > -1) {
                joinText += `
                    SELECT tmg."topicId" as "memberId", t.title as "memberName", 'topic' as "type", tmg."groupId" as "groupId", tmg.level::text as "memberLevel"
                    FROM "TopicMemberGroups" tmg
                    LEFT JOIN "Topics" t ON t.id = tmg."topicId"
                    WHERE tmg."deletedAt" IS NULL `;
                union = true;
                returnFields += ' tmgpl.level as "member.levelTopic", ';
            }
            if (include.indexOf('member.user') > -1) {
                if (union) joinText += ' UNION ';
                joinText += `
                    SELECT gmu."userId" as "memberId", u.name as "memberName", 'user' as type, gmu."groupId" as "groupId", gmu.level::text as "memberLevel"
                    FROM "GroupMemberUsers" gmu
                    LEFT JOIN "Users" u ON u.id = gmu."userId"
                    WHERE gmu."deletedAt" IS NULL`;
            }
            joinText += `
                ) as members ON members."groupId" = g.id
                LEFT JOIN (
                SELECT DISTINCT ON (tmgp."topicId") * FROM (
                    SELECT tmg."topicId", gm."userId", tmg.level::text, 2 as "priority"
                    FROM "TopicMemberGroups" tmg LEFT JOIN "GroupMemberUsers" gm ON tmg."groupId" = gm."groupId"
                    WHERE tmg."deletedAt" IS NULL
                    UNION
                    SELECT tmu."topicId", tmu."userId", tmu.level::text, 1 as "priority"
                    FROM "TopicMemberUsers" tmu WHERE tmu."deletedAt" IS NULL
                    ) as tmgp ORDER BY tmgp."topicId", tmgp."priority", tmgp.level::"enum_TopicMemberUsers_level" DESC ) as tmgpl ON tmgpl."topicId" = members."memberId"`;
            returnFields += ` members."memberId" as "member.memberId", members."memberName" as "member.memberName", members."type" as "member.memberType", members."memberLevel" as "member.level", `;
        }

        // Raw SQL: Complex query with aggregations/subqueries requiring raw SQL
        const rows = await db.query(`
            SELECT
                g.id, g."parentId" AS "parent.id", g.name, g.description, g."imageUrl",
                g."createdAt", g."updatedAt", g.rules, g.country, g.language, g.contact,
                CASE WHEN gf."groupId" = g.id THEN true ELSE false END as "favourite",
                g.visibility,
                c.id as "creator.id", CASE WHEN gmu.level = 'admin' THEN c.email ELSE NULL END as "creator.email", c.name as "creator.name",
                CASE WHEN gmu.level = 'admin' THEN gj.token ELSE NULL END as "join.token",
                gj.level as "join.level",
                gmu.level as "permission.level",
                mc.count as "members.users.count",
                gtc.count as "members.topics.count",
                gt."topicId" as "members.topics.latest.id",
                count(*) OVER()::integer AS "countTotal",
                ${returnFields}
                gt.title as "members.topics.latest.title"
            FROM "Groups" g
                JOIN "GroupMemberUsers" gmu ON (gmu."groupId" = g.id)
                JOIN "Users" c ON (c.id = g."creatorId")
                JOIN (
                    SELECT "groupId", count("userId") AS "count"
                    FROM "GroupMemberUsers" WHERE "deletedAt" IS NULL GROUP BY "groupId"
                ) AS mc ON (mc."groupId" = g.id)
                LEFT JOIN (
                    SELECT g.id as "groupId", COALESCE(tmc.count::jsonb, '{"total": 0}'::jsonb) as count
                    FROM "Groups" g LEFT JOIN (
                        SELECT tmc."groupId", jsonb_object_agg(tmc.status, tmc.count) as count
                        FROM (
                            SELECT tmg."groupId", t."status"::text, count(tmg."topicId") AS "count"
                            FROM "TopicMemberGroups" tmg JOIN "Topics" t ON t.id = tmg."topicId"
                            WHERE tmg."deletedAt" IS NULL GROUP BY tmg."groupId", t.status
                            UNION
                            SELECT "groupId", 'total' as status, COUNT("groupId") AS "count"
                            FROM "TopicMemberGroups" GROUP BY "groupId"
                        ) as tmc GROUP BY "groupId"
                    ) tmc ON tmc."groupId" = g.id
                ) AS gtc ON (gtc."groupId" = g.id)
                LEFT JOIN (
                    SELECT tmg."groupId", tmg."topicId", t.title, t."updatedAt"
                    FROM "TopicMemberGroups" tmg JOIN "Topics" t ON (t.id = tmg."topicId")
                    JOIN (
                        SELECT g.id, MAX(tmg."updatedAt") as "updatedAt" FROM "Groups" g JOIN (
                            SELECT tmg."groupId", tmg."topicId", t.title, t."updatedAt"
                            FROM "TopicMemberGroups" tmg JOIN "Topics" t ON (t.id = tmg."topicId")
                            WHERE tmg."deletedAt" IS NULL AND t.title IS NOT NULL AND t.status <> 'draft'
                            ORDER BY t."updatedAt" DESC
                        ) as tmg ON g.id=tmg."groupId" GROUP BY g.id
                    ) tmgtm ON tmgtm."updatedAt" = t."updatedAt" GROUP BY "groupId", "topicId", t.title, t."updatedAt"
                ) AS gt ON (gt."groupId" = g.id)
                LEFT JOIN (
                    SELECT MAX(a."updatedAt") as "updatedAt", ag.count, a."groupIds"
                    FROM "Activities" a
                    LEFT JOIN (
                        SELECT COUNT(*) as "count", "groupIds" FROM "Activities"
                        WHERE array_length("groupIds", 1) > 0 GROUP BY "groupIds"
                    ) ag ON a."groupIds" = ag."groupIds"
                    WHERE array_length(a."groupIds", 1) > 0
                    GROUP BY a."groupIds", ag.count ORDER BY a."groupIds"
                ) ga ON g.id::text = ANY(ga."groupIds")
                LEFT JOIN "GroupFavourites" gf ON (gf."groupId" = g.id AND gf."userId" = :userId)
                LEFT JOIN "GroupJoins" gj ON (gj."groupId" = g.id)
                ${joinText}
                ${where}
            ${orderBySql}
            OFFSET :offset LIMIT :limit;`,
            {
                replacements: { userId, visibility, creatorId, offset: safeOffset, limit: safeLimit, country, language, ...userGroupSearchMatch.replacements },
                type: db.QueryTypes.SELECT,
                raw: true,
                nest: true
            }
        );

        const results = { countTotal: 0, count: 0, rows: [] };
        const memberGroupIds = [];
        rows.forEach(function (groupRow) {
            results.countTotal = groupRow.countTotal;
            delete groupRow.countTotal;
            const group = _.cloneDeep(groupRow);
            const member = _.clone(group.member);

            if (memberGroupIds.indexOf(group.id) < 0) {
                delete group.member;
                group.members.users.rows = [];
                group.members.topics.rows = [];
                results.rows.push(group);
                memberGroupIds.push(group.id);
            }

            if (include && member && member.memberId) {
                results.rows.find(function (g, index) {
                    if (g.id === group.id) {
                        const newMember = { id: member.memberId };
                        if (member.memberType === 'topic') {
                            newMember.title = member.memberName;
                            newMember.level = member.levelTopic;
                            const topicInGroup = results.rows[index].members.topics.rows.find((t) => t.id === newMember.id);
                            if (!topicInGroup) results.rows[index].members.topics.rows.push(newMember);
                            return true;
                        } else if (member.memberType === 'user') {
                            newMember.name = member.memberName;
                            newMember.level = member.level;
                            results.rows[index].members.users.rows.push(newMember);
                            return true;
                        }
                        return true;
                    }
                    return false;
                });
            }
        });

        results.rows.forEach(function (row) {
            if (row.creator && row.creator.email === null) delete row.creator.email;
            if (!row.members.topics.latest.id) delete row.members.topics.latest;
            if (!include || include.indexOf('member.user') < 0) delete row.members.users.rows;
            if (!include || include.indexOf('member.topic') < 0) delete row.members.topics.rows;
        });
        results.count = results.rows.length;
        return results;
    };

    /**
     * Create a group, its GroupJoin record, and log the activity.
     */
    const create = async function (data, actorId, actorIp, t) {
        const group = Group.build({
            name: data.name,
            description: data.description,
            country: data.country,
            language: data.language,
            contact: data.contact,
            rules: data.rules,
            creatorId: actorId,
            parentId: data.parentId,
            visibility: data.visibility || Group.VISIBILITY.private
        });
        await group.save({ transaction: t });

        const groupJoin = await GroupJoin.create({ groupId: group.id }, { transaction: t });

        await cosActivities.createActivity(
            group,
            null,
            { type: 'User', id: actorId, ip: actorIp },
            'POST /api/users/:userId/groups',
            t
        );

        await group.addMember(actorId, {
            through: { level: GroupMemberUser.LEVELS.admin },
            transaction: t
        });

        return { group, groupJoin };
    };

    /**
     * Update group fields and log the activity.
     */
    const update = async function (group, data, actorId, actorIp, t) {
        group.name = data.name;
        group.description = data.description || null;
        group.imageUrl = data.imageUrl || null;
        group.country = data.country || null;
        group.contact = data.contact || null;
        group.language = data.language || null;
        group.rules = data.rules || [];

        await cosActivities.updateActivity(
            group,
            null,
            { type: 'User', id: actorId, ip: actorIp },
            'PUT /api/users/:userId/groups/:groupId',
            t
        );

        await group.save({ transaction: t });
    };

    /**
     * Soft-delete a group and log the activity.
     */
    const remove = async function (group, actorId, actorIp, t) {
        await GroupMemberUser.destroy({ where: { groupId: group.id }, transaction: t });
        await group.destroy({ transaction: t });
        await cosActivities.deleteActivity(
            group,
            null,
            { type: 'User', id: actorId, ip: actorIp },
            'DELETE /api/users/:userId/groups/:groupId',
            t
        );
    };

    /**
     * Update a member's level in a group and log the activity.
     * Throws if it would remove the last admin.
     */
    const updateMemberLevel = async function (groupId, memberId, newLevel, actorId, actorIp, t) {
        const run = async (transaction) => {
            const groupMemberUser = await GroupMemberUser.findOne({
                where: { groupId, userId: memberId },
                transaction
            });
            if (!groupMemberUser) {
                throw DomainError.notFound('User not found', 1);
            }

            const admins = await GroupMemberUser.findAll({
                where: { groupId, level: GroupMemberUser.LEVELS.admin },
                attributes: ['userId'],
                transaction,
                lock: transaction ? transaction.LOCK.UPDATE : undefined,
                raw: true
            });
            if (admins.length === 1 && _.find(admins, { userId: memberId })) {
                throw DomainError.badRequest('Cannot revoke admin permissions from the last admin member.');
            }

            groupMemberUser.level = newLevel;
            await cosActivities.updateActivity(
                groupMemberUser,
                null,
                { type: 'User', id: actorId, ip: actorIp },
                'PUT /api/users/:userId/groups/:groupId/members/users/:memberId',
                transaction
            );
            await groupMemberUser.save({ transaction });
        };

        return t ? run(t) : db.transaction(run);
    };

    /**
     * Remove a member from a group and log the activity.
     * Throws if it would remove the last admin.
     */
    const removeMember = async function (groupId, memberId, actorId, actorIp, t) {
        const run = async (transaction) => {
            const admins = await GroupMemberUser.findAll({
                where: { groupId, level: GroupMemberUser.LEVELS.admin },
                attributes: ['userId'],
                transaction,
                lock: transaction ? transaction.LOCK.UPDATE : undefined,
                raw: true
            });
            if (admins.length === 1 && _.find(admins, { userId: memberId })) {
                throw DomainError.badRequest('Cannot delete the last admin member.');
            }

            const group = Group.build({ id: groupId });
            const user = User.build({ id: memberId });
            group.dataValues.id = groupId;
            user.dataValues.id = memberId;

            await cosActivities.deleteActivity(
                user,
                group,
                { type: 'User', id: actorId, ip: actorIp },
                'DELETE /api/users/:userId/groups/:groupId/members/users/:memberId',
                transaction
            );

            // Raw SQL required: Postgres does not support LIMIT for DELETE; use hidden ctid column
            // Raw SQL: Complex query with aggregations/subqueries requiring raw SQL
            await db.query(
                `DELETE FROM "GroupMemberUsers" WHERE ctid IN (
                    SELECT ctid FROM "GroupMemberUsers"
                    WHERE "groupId" = :groupId AND "userId" = :userId LIMIT 1
                )`,
                { replacements: { groupId, userId: memberId }, type: db.QueryTypes.DELETE, transaction, raw: true }
            );
        };

        return t ? run(t) : db.transaction(run);
    };

    const createWithJoin = async function (data, actorId, actorIp) {
        let resObject;

        await db.transaction(async function (t) {
            const { group, groupJoin } = await create(data, actorId, actorIp, t);
            resObject = group.toJSON();
            resObject.join = groupJoin.toJSON();
        });

        return resObject;
    };

    const uploadGroupImage = async function ({ groupId, uploadFile }) {
        const group = await Group.findOne({
            where: {
                id: groupId
            }
        });

        if (!group) {
            throw DomainError.forbidden();
        }

        let imageUrl;
        try {
            imageUrl = await uploadFile();
        } catch (err) {
            if (err.type && (err.type === 'fileSize' || err.type === 'fileType')) {
                throw DomainError.forbidden(err.message);
            }
            throw err;
        }

        if (imageUrl && imageUrl.link) {
            const sep = imageUrl.link.includes('?') ? '&' : '?';
            imageUrl.link = `${imageUrl.link}${sep}v=${Date.now()}`;
        }

        await Group.update(
            {
                imageUrl: imageUrl.link
            },
            {
                where: {
                    id: groupId
                },
                limit: 1,
                returning: true
            }
        );

        return imageUrl;
    };

    const updateWithDetails = async function ({ groupId, body, userId, ip }) {
        const group = await Group.findOne({ where: { id: groupId } });
        if (!group) {
            throw DomainError.notFound();
        }

        if (typeof body.imageUrl === 'string' && body.imageUrl.length) {
            let incomingUrl;
            try {
                incomingUrl = new URL(body.imageUrl);
            } catch {
                throw DomainError.badRequest('Invalid imageUrl');
            }
            const apiHostname = (new URL(config.url.api)).hostname;
            const s3Host = config.storage?.type?.toLowerCase() === 's3'
                ? `${config.storage.bucket}.s3.${config.storage.region}.amazonaws.com`
                : null;
            if ((incomingUrl.hostname === apiHostname || (s3Host && incomingUrl.hostname === s3Host)) &&
                incomingUrl.pathname.indexOf(`/groups/${groupId}/`) === -1) {
                throw DomainError.forbidden('Invalid imageUrl ownership');
            }
        }

        if (body.imageUrl == null && group.imageUrl) {
            try {
                const currentImageURL = new URL(group.imageUrl);
                if (config.storage?.type?.toLowerCase() === 's3' && currentImageURL.href.indexOf(`https://${config.storage.bucket}.s3.${config.storage.region}.amazonaws.com/groups/${groupId}/`) === 0) {
                    await cosUpload.delete(currentImageURL.pathname);
                } else if (config.storage?.type?.toLowerCase() === 'local' && currentImageURL.hostname === (new URL(config.url.api)).hostname) {
                    const appDir = path.resolve(__dirname, '../../../../public/uploads/groups');
                    const baseFolder = path.resolve(config.storage.baseFolder || appDir);
                    const filePath = path.resolve(baseFolder, path.basename(currentImageURL.pathname));
                    if (filePath.startsWith(baseFolder + path.sep) && currentImageURL.pathname.indexOf(`/groups/${groupId}/`) > -1) {
                        await fs.promises.unlink(filePath).catch((err) => {
                            if (err.code !== 'ENOENT') throw err;
                        });
                    }
                }
            } catch (err) {
                logger.warn('Failed to delete group image', err.message);
            }
        }

        let groupUpdated;

        await db.transaction(async function (t) {
            await update(group, body, userId, ip, t);
            const memberUsersCount = await GroupMemberUser.count({ where: { groupId: group.id }, transaction: t });
            // Raw SQL: Complex query with aggregations/subqueries requiring raw SQL
            const memberTopicsCount = await db.query(`
                SELECT COALESCE(gtc.count, '{"total": 0}') as "count"
                FROM "Groups" g LEFT JOIN (
                SELECT tmgtc."groupId", tmgtc.count::jsonb || tmc.count::jsonb as count
                FROM (
                    SELECT "groupId", jsonb_object_agg('total', total) as count
                    FROM (
                        SELECT tmg."groupId", COUNT(tmg."groupId") AS total
                        FROM "TopicMemberGroups" tmg
                        WHERE tmg."groupId" = :groupId
                        GROUP BY tmg."groupId"
                    ) as tmgtc GROUP BY "groupId"
                ) as tmgtc
                LEFT JOIN (
                    SELECT tmc."groupId", jsonb_object_agg(tmc.status, tmc.count) as count
                    FROM (
                        SELECT tmg."groupId", t."status", count(tmg."topicId") AS "count"
                        FROM "TopicMemberGroups" tmg
                        JOIN "Topics" t ON t.id = tmg."topicId"
                        WHERE tmg."deletedAt" IS NULL AND tmg."groupId" = :groupId
                        GROUP BY tmg."groupId", t.status
                    ) as tmc GROUP BY "groupId"
                ) tmc ON tmgtc."groupId" = tmc."groupId"
                ) gtc ON gtc."groupId" = g.id
                WHERE g.id = :groupId;`,
                { replacements: { groupId: group.id }, type: db.QueryTypes.SELECT, raw: true, transaction: t, nest: true }
            );
            const creator = await User.findOne({ where: { id: group.creatorId }, attributes: ['id', 'name', 'email', 'createdAt'], transaction: t });
            groupUpdated = group.toJSON();
            groupUpdated.userLevel = GroupMemberUser.LEVELS.admin;
            groupUpdated.parent = { id: group.parentId };
            delete groupUpdated.parentId;
            groupUpdated.creator = creator.dataValues;
            groupUpdated.members = { users: { count: memberUsersCount }, topics: memberTopicsCount[0] };
        });

        return groupUpdated;
    };

    const deleteById = async function ({ groupId, actorId, actorIp }) {
        const group = await Group.findByPk(groupId);
        if (!group) {
            throw DomainError.notFound('No such Group found.');
        }

        await db.transaction(async function (t) {
            await remove(group, actorId, actorIp, t);
        });
    };

    const listPublic = async function ({ userId, country, language, orderBy = 'updatedAt', order = 'DESC', offset = 0, limit: rawLimit, name, sourcePartnerId, favourite }) {
        const limitMax = 100;
        const limitDefault = 26;
        const safeOrder = (typeof order === 'string' && order.toLowerCase() === 'asc') ? 'ASC' : 'DESC';
        let orderBySql = ' ORDER BY';

        switch (orderBy) {
            case 'name':
                orderBySql += ' g.name ';
                break;
            case 'activityCount':
                orderBySql += ' ga.count ';
                break;
            case 'memberCount':
                orderBySql += ' "members.users.count" ';
                break;
            case 'topicCount':
                orderBySql += ' "members.topics.count" ';
                break;
            case 'createdAt':
                orderBySql += ' g."createdAt" ';
                break;
            case 'activity':
                orderBySql += ' ga."updatedAt" ';
                break;
            default:
                orderBySql += ' g."updatedAt" ';
        }

        orderBySql += safeOrder;
        const safeOffset = parseOffset(offset, 0);
        const safeLimit = parseLimit(rawLimit, limitDefault, limitMax);

        let where = ` g.visibility = 'public'
        AND g.name IS NOT NULL
        AND g."deletedAt" IS NULL `;
        const publicGroupSearchMatch = buildMultiWordIlike('g.name', name, 'pubGroupTok');
        if (publicGroupSearchMatch.clause) {
            where += ` AND ${publicGroupSearchMatch.clause} `;
        }

        if (sourcePartnerId) {
            if (typeof sourcePartnerId !== 'string' || !validator.isUUID(sourcePartnerId)) {
                throw DomainError.badRequest('Invalid value for property "sourcePartnerId".');
            }
            where += ' AND g."sourcePartnerId" = :sourcePartnerId ';
        }
        let memberJoin = '';
        let memberLevel = '';
        if (userId) {
            memberLevel = ` gmu.level AS "userLevel",
            CASE
            WHEN gf."groupId" = g.id THEN true
                ELSE false
            END as "favourite", `;
            memberJoin = ` LEFT JOIN "GroupMemberUsers" gmu ON gmu."groupId" = g.id AND gmu."userId" = :userId AND gmu."deletedAt" IS NULL
            LEFT JOIN "GroupFavourites" gf ON (gf."groupId" = g.id AND gf."userId" = :userId) `;
            if (favourite) {
                where += ' AND gf."groupId" = g.id AND gf."userId" = :userId ';
            }
        }
        if (country) {
            where += ' AND g.country ILIKE :country ';
        }

        if (language) {
            where += ' AND g.language ILIKE :language ';
        }
        // Raw SQL: Complex query with aggregations/subqueries requiring raw SQL
        const groups = await db
            .query(`
                SELECT
                    g.id,
                    g.name,
                    g.description,
                    g."parentId",
                    g."imageUrl",
                    g.rules,
                    g.country,
                    g.language,
                    g.contact,
                    ga."updatedAt" AS "latestActivity",
                    g.visibility,
                    ${memberLevel}
                    c.id as "creator.id",
                    c.name as "creator.name",
                    c.company as "creator.company",
                    mc.count as "members.users.count",
                    gtc.count as "members.topics.count",
                    gt."topicId" as "members.topics.latest.id",
                    gt.title as "members.topics.latest.title",
                    count(*) OVER()::integer AS "countTotal"
                FROM "Groups" g
                JOIN "Users" c ON c.id = g."creatorId"
                LEFT JOIN (
                    SELECT
                        MAX(a."updatedAt") as "updatedAt",
                        ag.count,
                        a."groupIds"
                    FROM
                    "Activities" a
                    LEFT JOIN (
                        SELECT COUNT(*) as "count",
                        "groupIds"
                        FROM "Activities"
                        WHERE array_length("groupIds", 1) > 0
                        GROUP BY "groupIds"
                    ) ag ON a."groupIds" = ag."groupIds"
                    WHERE array_length(a."groupIds", 1) > 0
                    GROUP BY a."groupIds", ag.count ORDER BY a."groupIds"
                ) ga ON g.id::text = ANY(ga."groupIds")
                JOIN (
                    SELECT "groupId", count("userId") AS "count"
                    FROM "GroupMemberUsers"
                    WHERE "deletedAt" IS NULL
                    GROUP BY "groupId"
                ) AS mc ON (mc."groupId" = g.id)
                LEFT JOIN (
                    SELECT tmgtc."groupId", tmgtc.count::jsonb || tmc.count::jsonb as count
                    FROM (
                        SELECT
                            "groupId",
                            jsonb_object_agg('total', total) as count
                        FROM (
                            SELECT
                                tmg."groupId",
                                COUNT(tmg."groupId") AS total
                            FROM "TopicMemberGroups" tmg
                            GROUP BY tmg."groupId"
                        ) as tmgtc
                        GROUP BY "groupId"
                    ) as tmgtc
                    LEFT JOIN (
                        SELECT
                            tmc."groupId",
                            jsonb_object_agg(tmc.status, tmc.count) as count
                        FROM
                        (
                            SELECT
                                tmg."groupId",
                                t."status",
                                count(tmg."topicId") AS "count"
                            FROM "TopicMemberGroups" tmg
                            JOIN "Topics" t ON t.id = tmg."topicId"
                            WHERE tmg."deletedAt" IS NULL
                            GROUP BY tmg."groupId", t.status
                        ) as tmc
                        GROUP BY "groupId"
                    ) tmc ON tmgtc."groupId" = tmc."groupId"
                ) AS gtc ON (gtc."groupId" = g.id)
                LEFT JOIN (
                    SELECT tmg."groupId",
                        tmg."topicId",
                        t.title,
                        t."updatedAt"
                        FROM "TopicMemberGroups" tmg
                        JOIN "Topics" t ON (t.id = tmg."topicId")
                        JOIN (
                        SELECT g.id, MAX(tmg."updatedAt") as "updatedAt" FROM "Groups" g JOIN (
                            SELECT
                                tmg."groupId",
                                tmg."topicId",
                                t.title,
                                t."updatedAt"
                            FROM "TopicMemberGroups" tmg
                            JOIN "Topics" t ON (t.id = tmg."topicId")
                            WHERE tmg."deletedAt" IS NULL
                                AND t.title IS NOT NULL
                                AND t.status <> 'draft'
                            ORDER BY t."updatedAt" DESC
                        ) as tmg ON g.id=tmg."groupId" GROUP BY g.id
                    ) tmgtm ON tmgtm."updatedAt" = t."updatedAt" GROUP BY "groupId", "topicId", t.title, t."updatedAt"
                ) AS gt ON (gt."groupId" = g.id)
                ${memberJoin}
                WHERE ${where}
                ${orderBySql}
                OFFSET :offset
                LIMIT :limit
            `,
                {
                    replacements: {
                        userId,
                        limit: safeLimit,
                        sourcePartnerId,
                        orderBy,
                        order: safeOrder,
                        country,
                        language,
                        ...publicGroupSearchMatch.replacements,
                        offset: safeOffset
                    },
                    type: db.QueryTypes.SELECT,
                    raw: true,
                    nest: true
                }
            );
        const countTotal = groups[0]?.countTotal || 0;
        groups.forEach((group) => {
            delete group.countTotal;
        });

        return {
            countTotal: countTotal,
            count: groups.length,
            rows: groups
        };
    };

    const regenerateJoinToken = async function ({ groupId, level, userId, activityContext }) {
        if (!Object.values(GroupJoin.LEVELS).includes(level)) {
            throw DomainError.badRequest('Invalid value for property "level". Possible values are ' + Object.values(GroupJoin.LEVELS) + '.', 1);
        }

        const groupJoin = await GroupJoin.findOne({
            where: {
                groupId: groupId
            }
        });

        groupJoin.token = GroupJoin.generateToken();
        groupJoin.level = level;
        const activityContextStr = getActivityContextStr(activityContext);

        await db.transaction(async function (t) {
            await cosActivities
                .updateActivity(
                    groupJoin,
                    null,
                    {
                        type: 'User',
                        id: userId,
                        ip: activityContext?.ip
                    },
                    activityContextStr,
                    t
                );

            await groupJoin.save({ transaction: t });
        });

        return groupJoin;
    };

    const updateJoinTokenLevel = async function ({ groupId, token, level, userId, activityContext }) {
        if (!Object.values(GroupJoin.LEVELS).includes(level)) {
            throw DomainError.badRequest('Invalid value for property "level". Possible values are ' + Object.values(GroupJoin.LEVELS) + '.', 1);
        }

        const groupJoin = await GroupJoin.findOne({
            where: {
                groupId: groupId,
                token: token
            }
        });

        if (!groupJoin) {
            throw DomainError.notFound('Nothing found for groupId and token combination.');
        }

        groupJoin.level = level;
        const activityContextStr = getActivityContextStr(activityContext);

        await db.transaction(async function (t) {
            await cosActivities
                .updateActivity(
                    groupJoin,
                    null,
                    {
                        type: 'User',
                        id: userId,
                        ip: activityContext?.ip
                    },
                    activityContextStr,
                    t
                );

            await groupJoin.save({ transaction: t });
        });

        return groupJoin;
    };

    const getGroupByJoinToken = async function ({ token }) {
        const groupJoin = await GroupJoin.findOne({
            where: {
                token: token
            }
        });

        if (!groupJoin) {
            throw DomainError.badRequest('Matching token not found', 1);
        }
        const group = await Group.findOne({
            where: {
                id: groupJoin.groupId
            },
            include: [
                {
                    model: User,
                    attributes: ['id', 'name', 'company', 'imageUrl'],
                    as: 'creator',
                    required: true
                }
            ]
        });

        return group.toJSON();
    };

    const joinByToken = async function ({ token, userId, activityContext }) {
        const groupJoin = await GroupJoin.findOne({
            where: {
                token: token
            }
        });

        if (!groupJoin) {
            throw DomainError.badRequest('Matching token not found', 1);
        }

        const group = await Group.findOne({
            where: {
                id: groupJoin.groupId
            }
        });

        const activityContextStr = getActivityContextStr(activityContext);

        await db.transaction(async function (t) {
            const [_memberUser, created] = await GroupMemberUser.findOrCreate({
                where: {
                    groupId: group.id,
                    userId: userId
                },
                defaults: {
                    level: groupJoin.level
                },
                transaction: t
            });

            if (created) {
                const user = await User.findOne({
                    where: {
                        id: userId
                    }
                });

                await cosActivities.joinActivity(
                    group,
                    {
                        type: 'User',
                        id: user.id,
                        ip: activityContext?.ip,
                        level: groupJoin.level
                    },
                    activityContextStr,
                    t
                );
            }
        });

        const resObject = group.toJSON();
        resObject.join = groupJoin;
        resObject.userLevel = groupJoin.level;

        return resObject;
    };

    const joinPublic = async function ({ groupId, userId, activityContext }) {
        const group = await Group.findOne({
            where: {
                id: groupId,
                visibility: Group.VISIBILITY.public
            }
        });

        if (!group) {
            throw DomainError.badRequest('Group not found', 1);
        }

        const activityContextStr = getActivityContextStr(activityContext);

        await db.transaction(async function (t) {
            const [_memberUser, created] = await GroupMemberUser.findOrCreate({
                where: {
                    groupId: group.id,
                    userId: userId
                },
                defaults: {
                    level: GroupMemberUser.LEVELS.read
                },
                transaction: t
            });

            if (created) {
                const user = await User.findOne({
                    where: {
                        id: userId
                    }
                });

                await cosActivities.joinActivity(
                    group,
                    {
                        type: 'User',
                        id: user.id,
                        ip: activityContext?.ip,
                        level: GroupMemberUser.LEVELS.read
                    },
                    activityContextStr,
                    t
                );
            }
        });

        const resObject = group.toJSON();
        resObject.join = GroupJoin.build({
            groupId: group.id
        });
        resObject.userLevel = GroupMemberUser.LEVELS.read;

        return resObject;
    };

    const addFavourite = async function ({ groupId, userId }) {
        await db.transaction(async function (t) {
            await GroupFavourite.findOrCreate({
                where: {
                    groupId: groupId,
                    userId: userId
                },
                transaction: t
            });
        });
    };

    const removeFavourite = async function ({ groupId, userId }) {
        const groupFavourite = await GroupFavourite.findOne({
            where: {
                userId: userId,
                groupId: groupId
            }
        });

        if (groupFavourite) {
            await db.transaction(async function (t) {
                await GroupFavourite.destroy({
                    where: {
                        userId: userId,
                        groupId: groupId
                    },
                    transaction: t
                });
            });
        }
    };

    return {
        LEVELS: GroupMemberUser.LEVELS,
        VISIBILITY: Group.VISIBILITY,
        JOIN_LEVELS: GroupJoin.LEVELS,
        getByIdPublic,
        getById,
        list,
        listPublic,
        create,
        createWithJoin,
        uploadGroupImage,
        update,
        updateWithDetails,
        remove,
        deleteById,
        updateMemberLevel,
        removeMember,
        regenerateJoinToken,
        updateJoinTokenLevel,
        getGroupByJoinToken,
        joinByToken,
        joinPublic,
        addFavourite,
        removeFavourite,
        ...groupMembersService,
        ...groupInvitesService,
        ...groupRequestsService
    };
};
