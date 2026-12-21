'use strict';

const DomainError = require('../../../shared/utils/DomainError');
const { parseLimit, parseOffset } = require('../../../shared/utils/pagination');

/**
 * Topic user invitation and join-token workflows.
 *
 * @param {object} app Express/container application instance
 * @param {object} deps Dependencies from topicService
 * @param {Function} deps.getById Topic lookup helper
 * @param {Function} deps._hasPermission Internal permission check helper
 * @returns {object}
 */
module.exports = function createTopicInvitesService (app, { getById, _hasPermission }) {
    const logger = app.get('logger');
    const models = app.get('models');
    const db = models.sequelize;
    const Op = db.Sequelize.Op;
    const validator = app.get('validator');
    const util = app.get('util');
    const urlLib = app.get('urlLib');
    const emailLib = app.get('email');
    const cosActivities = app.get('cosActivities');

    const User = models.User;
    const UserConnection = models.UserConnection;
    const TopicMemberUser = models.TopicMemberUser;
    const TopicJoin = models.TopicJoin;
    const TopicInviteUser = models.TopicInviteUser;

    const getActivityContextStr = (activityContext) => (
        activityContext ? (activityContext.method + ' ' + activityContext.path) : ''
    );

    const createTopicUserInvites = async function ({ topicId, userId, members: rawMembers, activityContext }) {
        let members = rawMembers;
        const MAX_LENGTH = 50;

        if (!Array.isArray(members)) {
            members = [members];
        }
        if (members.length > MAX_LENGTH) {
            throw DomainError.badRequest('Maximum user limit reached');
        }
        if (!members.length) {
            throw DomainError.badRequest('No invites were created. Possibly because no valid userId-s (uuidv4s or emails) were provided.', 1);
        }

        const inviteMessage = members[0].inviteMessage;
        const validEmailMembers = [];
        let validUserIdMembers = [];

        members.forEach((m) => {
            if (m.userId) {
                m.userId = m.userId.trim();
                if (validator.isEmail(m.userId)) {
                    m.userId = m.userId.toLowerCase();
                    validEmailMembers.push(m);
                } else if (validator.isUUID(m.userId)) {
                    validUserIdMembers.push(m);
                } else {
                    logger.warn('Invalid member ID, is not UUID or email thus ignoring', activityContext?.method, activityContext?.path, m, rawMembers);
                }
            } else {
                logger.warn('Missing member id, ignoring', activityContext?.method, activityContext?.path, m, rawMembers);
            }
        });

        const validEmails = validEmailMembers.map((m) => m.userId);
        if (validEmails.length) {
            const usersExistingEmail = await User
                .findAll({
                    where: {
                        email: {
                            [Op.iLike]: {
                                [Op.any]: validEmails
                            }
                        }
                    },
                    attributes: ['id', 'email']
                });

            usersExistingEmail.forEach((u) => {
                const member = validEmailMembers.find((m) => m.userId === u.email);
                if (member) {
                    const index = validEmailMembers.findIndex((m) => m.userId === u.email);
                    member.userId = u.id;
                    validUserIdMembers.push(member);
                    validEmailMembers.splice(index, 1);
                }
            });
        }

        const activityContextStr = getActivityContextStr(activityContext);
        let createdInvites = [];

        await db.transaction(async function (t) {
            let createdUsers;

            if (validEmailMembers.length) {
                const usersToCreate = [];
                validEmailMembers.forEach((m) => {
                    usersToCreate.push({
                        email: m.userId,
                        language: m.language,
                        password: null,
                        name: util.emailToDisplayName(m.userId),
                        source: User.SOURCES.citizenos
                    });
                });

                createdUsers = await User.bulkCreate(usersToCreate, { transaction: t });

                const createdUsersActivitiesCreatePromises = createdUsers.map(async function (user) {
                    return cosActivities.createActivity(
                        user,
                        null,
                        {
                            type: 'System',
                            ip: activityContext?.ip
                        },
                        activityContextStr,
                        t
                    );
                });

                await Promise.all(createdUsersActivitiesCreatePromises);
            }

            if (createdUsers && createdUsers.length) {
                createdUsers.forEach((u) => {
                    const member = {
                        userId: u.id
                    };

                    const level = validEmailMembers.find((m) => m.userId === u.email).level;
                    if (level) {
                        member.level = level;
                    }

                    validUserIdMembers.push(member);
                });
            }

            const topic = await getById(topicId);

            validUserIdMembers = validUserIdMembers.filter(function (member) {
                return member.userId !== userId;
            });
            const currentMembers = await TopicMemberUser.findAll({
                where: {
                    topicId: topicId
                }
            });

            const createInvitePromises = validUserIdMembers.map(async function (member) {
                const addedMember = currentMembers.find(function (cmember) {
                    return cmember.userId === member.userId;
                });
                if (addedMember) {
                    const LEVELS = {
                        none: 0,
                        read: 1,
                        edit: 2,
                        admin: 3
                    };
                    if (addedMember.level !== member.level) {
                        if (LEVELS[member.level] > LEVELS[addedMember.level]) {
                            await addedMember.update({
                                level: member.level
                            });

                            await cosActivities.updateActivity(
                                addedMember,
                                null,
                                {
                                    type: 'User',
                                    id: userId,
                                    ip: activityContext?.ip
                                },
                                activityContextStr,
                                t
                            );

                            return;
                        }

                        return;
                    } else {
                        return;
                    }
                } else {
                    const deletedCount = await TopicInviteUser
                        .destroy(
                            {
                                where: {
                                    userId: member.userId,
                                    topicId: topicId
                                }
                            }
                        );
                    logger.info(`Removed ${deletedCount} invites`);
                    const topicInvite = await TopicInviteUser.create(
                        {
                            topicId: topicId,
                            creatorId: userId,
                            userId: member.userId,
                            level: member.level
                        },
                        {
                            transaction: t
                        }
                    );

                    const userInvited = User.build({ id: topicInvite.userId });
                    userInvited.dataValues.level = topicInvite.level;
                    userInvited.dataValues.inviteId = topicInvite.id;

                    await cosActivities.inviteActivity(
                        topic,
                        userInvited,
                        {
                            type: 'User',
                            id: userId,
                            ip: activityContext?.ip
                        },
                        activityContextStr,
                        t
                    );

                    return topicInvite;
                }
            });

            createdInvites = await Promise.all(createInvitePromises);
            createdInvites = createdInvites.filter(function (invite) {
                return !!invite;
            });

            for (const invite of createdInvites) {
                invite.inviteMessage = inviteMessage;
            }
        });

        if (!createdInvites.length) {
            throw DomainError.badRequest('No invites were created. Possibly because no valid userId-s (uuidv4s or emails) were provided.', 1);
        }

        await emailLib.sendTopicMemberUserInviteCreate(createdInvites);

        return {
            count: createdInvites.length,
            rows: createdInvites
        };
    };

    const listPendingTopicInvites = async function ({ topicId, userId, offset, limit, search, order, sortOrder }) {
        const limitDefault = 10;
        const limitMax = 100;
        const safeOffset = parseOffset(offset, 0);
        const safeLimit = parseLimit(limit, limitDefault, limitMax, { overMaxStrategy: 'clamp' });

        const permissions = await _hasPermission(topicId, userId, TopicMemberUser.LEVELS.read, true);

        let where = '';
        if (search) {
            where = ' AND u.name ILIKE :search ';
        }

        let safeSortOrder = sortOrder || 'ASC';
        if (safeSortOrder && ['asc', 'desc'].indexOf(safeSortOrder.toLowerCase()) === -1) {
            safeSortOrder = 'ASC';
        }

        let sortSql = ' ORDER BY ';
        if (order) {
            switch (order) {
                case 'name':
                    sortSql += ` u.name ${safeSortOrder} `;
                    break;
                case 'level':
                    sortSql += ` tiu."level"::"enum_TopicInviteUsers_level" ${safeSortOrder} `;
                    break;
                default:
                    sortSql += ' u.name ASC ';
            }
        } else {
            sortSql += ' u.name ASC ';
        }

        let dataForTopicAdmin = '';
        const isTopicAdmin = Boolean(permissions && permissions.topic.permissions.level === TopicMemberUser.LEVELS.admin);
        if (isTopicAdmin) {
            dataForTopicAdmin = `
            u.email as "user.email",
            `;
        } else {
            where += ' AND tiu."userId" = :userId ';
        }

        // Raw SQL: Complex query with aggregations/subqueries requiring raw SQL
        const invites = await db
            .query(
                `SELECT
                        tiu.id,
                        tiu."creatorId",
                        tiu.level,
                        tiu."topicId",
                        tiu."userId",
                        tiu."expiresAt",
                        tiu."createdAt",
                        tiu."updatedAt",
                        u.id as "user.id",
                        u.name as "user.name",
                        u."imageUrl" as "user.imageUrl",
                        ${dataForTopicAdmin}
                        count(*) OVER()::integer AS "countTotal"
                    FROM "TopicInviteUsers" tiu
                    JOIN "Users" u ON u.id = tiu."userId"
                    LEFT JOIN "UserConnections" uc ON (uc."userId" = tiu."userId" AND uc."connectionId" = 'esteid')
                    WHERE tiu."topicId" = :topicId AND tiu."deletedAt" IS NULL AND tiu."expiresAt" > NOW()
                    AND NOT EXISTS (
                        SELECT 1 FROM "TopicMemberUsers" tmu
                        WHERE tmu."topicId" = tiu."topicId"
                          AND tmu."userId" = tiu."userId"
                          AND tmu."deletedAt" IS NULL
                    )
                    ${where}
                    ${sortSql}
                    LIMIT :limit
                    OFFSET :offset
                    ;`,
                {
                    replacements: {
                        topicId,
                        limit: safeLimit,
                        offset: safeOffset,
                        userId,
                        search: `%${search}%`
                    },
                    type: db.QueryTypes.SELECT,
                    raw: true,
                    nest: true
                }
            );

        if (!invites) {
            throw DomainError.notFound();
        }

        let countTotal = 0;

        if (invites.length) {
            countTotal = invites[0].countTotal;
        } else if (!permissions) {
            throw DomainError.forbidden('Insufficient permissions');
        }

        invites.forEach(function (invite) {
            if (invite.user.email) {
                invite.user.email = invite.user.email.replace(/^(.).*(?=@)/, '$1*****');
            }
            delete invite.countTotal;
        });

        return {
            countTotal,
            count: invites.length,
            rows: invites
        };
    };

    const getTopicInvite = async function ({ topicId, inviteId }) {
        const invite = await TopicInviteUser
            .findOne({
                where: {
                    id: inviteId,
                    topicId: topicId
                },
                paranoid: false,
                include: [
                    {
                        model: models.Topic,
                        attributes: ['id', 'title', 'visibility', 'creatorId', 'imageUrl', 'intro', 'description'],
                        as: 'topic',
                        required: true
                    },
                    {
                        model: User,
                        attributes: ['id', 'name', 'company', 'imageUrl'],
                        as: 'creator',
                        required: true
                    },
                    {
                        model: User,
                        attributes: ['id', 'email', 'password', 'source'],
                        as: 'user',
                        required: true,
                        include: [UserConnection]
                    }
                ],
                attributes: {
                    include: [
                        [
                            db.literal('EXTRACT(DAY FROM (NOW() - "TopicInviteUser"."createdAt"))'),
                            'createdDaysAgo'
                        ]
                    ]
                }
            });

        if (!invite) {
            throw DomainError.notFound();
        }
        const hasAccess = await _hasPermission(topicId, invite.userId, TopicMemberUser.LEVELS.read, true);

        if (hasAccess) {
            return { invite, statusCode: 1 };
        }

        const invites = await TopicInviteUser
            .findAll(
                {
                    where: {
                        userId: invite.userId,
                        topicId: topicId
                    },
                    include: [
                        {
                            model: models.Topic,
                            attributes: ['id', 'title', 'visibility', 'creatorId', 'imageUrl', 'intro', 'description'],
                            as: 'topic',
                            required: true
                        },
                        {
                            model: User,
                            attributes: ['id', 'name', 'company', 'imageUrl'],
                            as: 'creator',
                            required: true
                        },
                        {
                            model: User,
                            attributes: ['id', 'email', 'password', 'source'],
                            as: 'user',
                            required: true,
                            include: [UserConnection]
                        }
                    ],
                    attributes: {
                        include: [
                            [
                                db.literal('EXTRACT(DAY FROM (NOW() - "TopicInviteUser"."createdAt"))'),
                                'createdDaysAgo'
                            ]
                        ]
                    }
                }
            );

        const levels = Object.keys(TopicMemberUser.LEVELS);
        const finalInvites = invites.filter((item) => {
            if (item.expiresAt > Date.now() && item.deletedAt === null) {
                return item;
            }
        }).sort((a, b) => {
            if (levels.indexOf(a.level) < levels.indexOf(b.level)) return 1;
            if (levels.indexOf(a.level) > levels.indexOf(b.level)) return -1;
            return 0;
        });

        if (!finalInvites.length) {
            if (invite.deletedAt) {
                throw DomainError.gone('The invite has been deleted', 1);
            }

            if (invite.expiresAt < Date.now()) {
                throw DomainError.gone(`The invite has expired. Invites are valid for ${TopicInviteUser.VALID_DAYS} days`, 2);
            }
        }

        if (!invite.user.password && invite.user.source === User.SOURCES.citizenos && !invite.user.UserConnections.length) {
            return { invite: finalInvites[0], statusCode: 2 };
        }

        return { invite: finalInvites[0], statusCode: 0 };
    };

    const updateTopicInviteLevel = async function ({ topicId, inviteId, level, userId, activityContext }) {
        if (!TopicMemberUser.LEVELS[level]) {
            throw DomainError.badRequest(`Invalid level "${level}"`);
        }

        const topicMemberUser = await TopicInviteUser
            .findOne(
                {
                    where: {
                        id: inviteId,
                        topicId: topicId
                    }
                }
            );

        if (!topicMemberUser) {
            throw DomainError.notFound();
        }

        const activityContextStr = getActivityContextStr(activityContext);

        await db.transaction(async function (t) {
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
        });
    };

    const deleteTopicInvite = async function ({ topicId, inviteId }) {
        const invite = await TopicInviteUser.findOne({
            where: {
                id: inviteId
            },
            paranoid: false
        });

        if (!invite) {
            throw DomainError.notFound('Invite not found', 1);
        }

        const deletedCount = await TopicInviteUser
            .destroy(
                {
                    where: {
                        userId: invite.userId,
                        topicId: topicId
                    }
                }
            );

        if (!deletedCount) {
            throw DomainError.notFound('Invite not found', 1);
        }
    };

    const acceptTopicInvite = async function ({ topicId, inviteId, userId, activityContext }) {
        const invite = await TopicInviteUser
            .findOne(
                {
                    where: {
                        id: inviteId,
                        topicId: topicId
                    },
                    attributes: {
                        include: [
                            [
                                db.literal('EXTRACT(DAY FROM (NOW() - "TopicInviteUser"."createdAt"))'),
                                'createdDaysAgo'
                            ]
                        ]
                    },
                    paranoid: false
                }
            );

        if (!invite) {
            throw DomainError.notFound();
        }

        if (invite.userId !== userId) {
            throw DomainError.forbidden();
        }

        const invites = await TopicInviteUser
            .findAll(
                {
                    where: {
                        userId: invite.userId,
                        topicId: topicId
                    },
                    include: [
                        {
                            model: models.Topic,
                            attributes: ['id', 'title', 'visibility', 'creatorId'],
                            as: 'topic',
                            required: true
                        },
                        {
                            model: User,
                            attributes: ['id', 'name', 'company', 'imageUrl'],
                            as: 'creator',
                            required: true
                        },
                        {
                            model: User,
                            attributes: ['id', 'email', 'password', 'source'],
                            as: 'user',
                            required: true,
                            include: [UserConnection]
                        }
                    ],
                    attributes: {
                        include: [
                            [
                                db.literal('EXTRACT(DAY FROM (NOW() - "TopicInviteUser"."createdAt"))'),
                                'createdDaysAgo'
                            ]
                        ]
                    }
                }
            );
        const levelsArray = Object.values(TopicMemberUser.LEVELS);
        const finalInvites = invites.filter((item) => {
            if (item.expiresAt > Date.now() && item.deletedAt === null) {
                return item;
            }
        }).sort((a, b) => {
            if (levelsArray.indexOf(a.level) < levelsArray.indexOf(b.level)) return 1;
            if (levelsArray.indexOf(a.level) > levelsArray.indexOf(b.level)) return -1;
            return 0;
        });

        const memberUserExisting = await TopicMemberUser
            .findOne({
                where: {
                    topicId: topicId,
                    userId: userId
                }
            });
        const isRequestedInviteValid = invite.deletedAt === null && (!invite.expiresAt || new Date(invite.expiresAt).getTime() > Date.now());
        if (memberUserExisting) {
            if (isRequestedInviteValid && finalInvites.length && levelsArray.indexOf(memberUserExisting.level) < levelsArray.indexOf(finalInvites[0].level)) {
                const memberUserUpdated = await memberUserExisting.update({
                    level: finalInvites[0].level
                });
                return { created: false, member: memberUserUpdated };
            }
            return { created: false, member: memberUserExisting };
        }

        if (!isRequestedInviteValid || !finalInvites.length) {
            if (invite.deletedAt !== null) {
                throw DomainError.notFound();
            }
            if (invite.expiresAt < Date.now()) {
                throw DomainError.gone(`The invite has expired. Invites are valid for ${TopicInviteUser.VALID_DAYS} days`, 2);
            }
            throw DomainError.notFound();
        }

        const finalInvite = finalInvites[0];
        const topic = await getById(finalInvite.topicId);
        const activityContextStr = getActivityContextStr(activityContext);
        let createdMember;

        await db.transaction(async function (t) {
            const member = await TopicMemberUser.create(
                {
                    topicId: finalInvite.topicId,
                    userId: finalInvite.userId,
                    level: TopicMemberUser.LEVELS[finalInvite.level]
                },
                {
                    transaction: t
                }
            );

            await TopicInviteUser.destroy({
                where: {
                    topicId: finalInvite.topicId,
                    userId: finalInvite.userId
                },
                transaction: t
            });

            const user = User.build({ id: member.userId });
            user.dataValues.id = member.userId;

            await cosActivities.acceptActivity(
                finalInvite,
                {
                    type: 'User',
                    id: userId,
                    ip: activityContext?.ip
                },
                {
                    type: 'User',
                    id: finalInvite.creatorId
                },
                topic,
                activityContextStr,
                t
            );
            createdMember = member;
        });

        return { created: true, member: createdMember };
    };

    const getTopicByJoinToken = async function ({ token, userId = null }) {
        const topicJoin = await TopicJoin.findOne({
            where: {
                token: token
            }
        });

        if (!topicJoin) {
            throw DomainError.notFound();
        }

        let topicMember;
        if (userId) {
            // Raw SQL: Complex query with aggregations/subqueries requiring raw SQL
            topicMember = await db.query(`
            SELECT
            COALESCE(
                tmup.level,
                tmgp.level,
                    'none'
            ) as "level"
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
            WHERE t.id = :topicId
            `, {
                replacements: {
                    topicId: topicJoin.topicId,
                    userId: userId
                },
                type: db.QueryTypes.SELECT,
                raw: true,
                nest: true
            });
        }

        let topic = await getById(topicJoin.topicId, null, {
            include: [
                {
                    model: User,
                    attributes: ['id', 'name', 'company', 'imageUrl'],
                    as: 'creator',
                    required: true
                }
            ],
            attributes: ['id', 'visibility', 'title', 'intro', 'description', 'imageUrl', 'visibility']
        });

        if (!topic) {
            throw DomainError.notFound();
        }

        topic = topic.toJSON();
        if (topicMember && topicMember.length) {
            topic.permission = { level: topicMember[0].level };
        }

        return topic;
    };

    const joinTopicByToken = async function ({ token, userId, activityContext }) {
        const topicJoin = await TopicJoin.findOne({
            where: {
                token: token
            }
        });

        if (!topicJoin) {
            throw DomainError.badRequest('Matching token not found', 1);
        }

        const topic = await getById(topicJoin.topicId);
        const activityContextStr = getActivityContextStr(activityContext);
        let resObject;

        await db.transaction(async function (t) {
            const [_memberUser, created] = await TopicMemberUser.findOrCreate({
                where: {
                    topicId: topic.id,
                    userId: userId
                },
                defaults: {
                    level: topicJoin.level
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
                    topic,
                    {
                        type: 'User',
                        id: user.id,
                        ip: activityContext?.ip,
                        level: topicJoin.level
                    },
                    activityContextStr,
                    t
                );
            }

            const authorIds = topic.authorIds;
            const authors = await User.findAll({
                where: {
                    id: authorIds
                },
                attributes: ['id', 'name'],
                raw: true
            });

            resObject = topic.toJSON();
            resObject.authors = authors;
            resObject.url = urlLib.getFe('/topics/:topicId', { topicId: topic.id });
        });

        return resObject;
    };

    const joinPublicTopic = async function ({ topicId, userId, activityContext }) {
        const topic = await getById(topicId, null, {
            where: {
                visibility: models.Topic.VISIBILITY.public
            }
        });

        if (!topic) {
            throw DomainError.badRequest('Topic not found', 1);
        }

        const activityContextStr = getActivityContextStr(activityContext);
        let resObject;

        await db.transaction(async function (t) {
            const [_memberUser, created] = await TopicMemberUser.findOrCreate({
                where: {
                    topicId: topic.id,
                    userId: userId
                },
                defaults: {
                    level: TopicMemberUser.LEVELS.read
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
                    topic,
                    {
                        type: 'User',
                        id: user.id,
                        ip: activityContext?.ip,
                        level: TopicMemberUser.LEVELS.read
                    },
                    activityContextStr,
                    t
                );
            }

            const authorIds = topic.authorIds;
            const authors = await User.findAll({
                where: {
                    id: authorIds
                },
                attributes: ['id', 'name'],
                raw: true
            });

            resObject = topic.toJSON();
            resObject.authors = authors;
            resObject.url = urlLib.getFe('/topics/:topicId', { topicId: topic.id });
        });

        return resObject;
    };

    const findValidTopicInvite = async function (inviteId, userId) {
        return await TopicInviteUser.findOne({
            where: {
                id: inviteId,
                userId,
                deletedAt: null,
                expiresAt: { [Op.gt]: new Date() }
            }
        });
    };

    return {
        createTopicUserInvites,
        listPendingTopicInvites,
        getTopicInvite,
        updateTopicInviteLevel,
        deleteTopicInvite,
        acceptTopicInvite,
        getTopicByJoinToken,
        joinTopicByToken,
        joinPublicTopic,
        findValidTopicInvite
    };
};
