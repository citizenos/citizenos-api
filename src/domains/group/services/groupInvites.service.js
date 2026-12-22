'use strict';

const DomainError = require('../../../shared/utils/DomainError');
const { parseLimit, parseOffset } = require('../../../shared/utils/pagination');

/**
 * Group user invitation workflows.
 *
 * @param {object} app Express/container application instance
 * @returns {object}
 */
module.exports = function createGroupInvitesService (app) {
    const logger = app.get('logger');
    const models = app.get('models');
    const db = models.sequelize;
    const Op = db.Sequelize.Op;
    const _ = app.get('lodash');
    const cosActivities = app.get('cosActivities');
    const validator = app.get('validator');
    const emailLib = app.get('email');
    const util = app.get('util');
    const getAccessService = () => app.get('accessService') || app.get('permissionsService');

    const Group = models.Group;
    const GroupInviteUser = models.GroupInviteUser;
    const GroupMemberUser = models.GroupMemberUser;
    const User = models.User;
    const UserConnection = models.UserConnection;

    const getActivityContextStr = (activityContext) => (
        activityContext ? (activityContext.method + ' ' + activityContext.path) : ''
    );

    const createUserInvites = async function ({ groupId, userId, members: rawMembers, activityContext }) {
        const MAX_LENGTH = 50;
        let members = rawMembers;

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

        const group = await Group.findOne({
            where: {
                id: groupId
            }
        });
        if (!group) {
            throw DomainError.notFound();
        }
        const creator = await GroupMemberUser.findOne({
            where: {
                groupId: groupId,
                userId: userId
            }
        });
        if (!creator) {
            throw DomainError.forbidden('Insufficient permissions');
        }

        const activityContextStr = getActivityContextStr(activityContext);

        _(members).forEach(function (m) {
            if (group.visibility === Group.VISIBILITY.public && creator.level === GroupMemberUser.LEVELS.read) {
                m.level = GroupMemberUser.LEVELS.read;
            }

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

        const validEmails = _.map(validEmailMembers, 'userId');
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

            _(usersExistingEmail).forEach(function (u) {
                const member = _.find(validEmailMembers, { userId: u.email });
                if (member) {
                    member.userId = u.id;
                    validUserIdMembers.push(member);
                    _.remove(validEmailMembers, member);
                }
            });
        }

        let createdInvites = [];

        await db.transaction(async function (t) {
            let createdUsers;

            if (validEmailMembers.length) {
                const usersToCreate = [];
                _(validEmailMembers).forEach(function (m) {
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

            if (createdUsers?.length) {
                _(createdUsers).forEach(function (u) {
                    const member = {
                        userId: u.id
                    };

                    const level = _.find(validEmailMembers, { userId: u.email }).level;
                    if (level) {
                        member.level = level;
                    }

                    validUserIdMembers.push(member);
                });
            }

            validUserIdMembers = validUserIdMembers.filter(function (member) {
                return member.userId !== userId;
            });
            const currentMembers = await GroupMemberUser.findAll({
                where: {
                    groupId: groupId
                }
            });

            const createInvitePromises = validUserIdMembers.map(async function (member) {
                const existingMember = currentMembers.find(function (cmember) {
                    return cmember.userId === member.userId;
                });
                if (existingMember) {
                    const levelsArray = Object.keys(GroupMemberUser.LEVELS);
                    if (existingMember.level !== member.level) {
                        if (levelsArray.indexOf(member.level) > levelsArray.indexOf(existingMember.level)) {
                            await existingMember.update({
                                level: member.level
                            });

                            await cosActivities
                                .updateActivity(
                                    existingMember,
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
                    const deletedCount = await GroupInviteUser
                        .destroy(
                            {
                                where: {
                                    userId: member.userId,
                                    groupId: groupId
                                }
                            }
                        );
                    logger.info(`Removed ${deletedCount} invites`);
                    const groupInvite = await GroupInviteUser.create(
                        {
                            groupId: groupId,
                            creatorId: userId,
                            userId: member.userId,
                            level: member.level
                        },
                        {
                            transaction: t
                        }
                    );

                    const userInvited = User.build({ id: groupInvite.userId });
                    userInvited.dataValues.level = groupInvite.level;
                    userInvited.dataValues.inviteId = groupInvite.id;

                    await cosActivities.inviteActivity(
                        group,
                        userInvited,
                        {
                            type: 'User',
                            id: userId,
                            ip: activityContext?.ip
                        },
                        activityContextStr,
                        t
                    );

                    return groupInvite;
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

        await emailLib.sendGroupMemberUserInviteCreate(createdInvites);

        return {
            count: createdInvites.length,
            rows: createdInvites
        };
    };

    const listPendingInvites = async function ({ groupId, userId, offset, limit, search }) {
        const limitDefault = 10;
        const limitMax = 100;
        const safeOffset = parseOffset(offset, 0);
        const safeLimit = parseLimit(limit, limitDefault, limitMax, { overMaxStrategy: 'clamp' });

        let where = '';
        if (search) {
            where = ' AND u.name ILIKE :search ';
        }

        const { _groupPermission: _hasPermission } = getAccessService();
        const permissions = await _hasPermission(groupId, userId, GroupMemberUser.LEVELS.read, null, null);

        let dataForTopicAdminAndModerator = '';
        const isGroupAdminOrModerator = Boolean(permissions && (permissions.group.level === GroupMemberUser.LEVELS.admin || permissions.group.isModerator));

        if (isGroupAdminOrModerator) {
            dataForTopicAdminAndModerator = `
            u.email as "user.email",
            `;
        } else {
            where += ' AND giu."userId" = :userId ';
        }

        // Raw SQL: Complex query with aggregations/subqueries requiring raw SQL
        const invites = await db
            .query(
                `SELECT
                    giu.id,
                    giu."creatorId",
                    giu.level,
                    giu."groupId",
                    giu."userId",
                    giu."expiresAt",
                    giu."createdAt",
                    giu."updatedAt",
                    u.id as "user.id",
                    u.name as "user.name",
                    u."imageUrl" as "user.imageUrl",
                    ${dataForTopicAdminAndModerator}
                    count(*) OVER()::integer AS "countTotal"
                FROM "GroupInviteUsers" giu
                JOIN "Users" u ON u.id = giu."userId"
                LEFT JOIN "UserConnections" uc ON (uc."userId" = giu."userId" AND uc."connectionId" = 'esteid')
                WHERE giu."groupId" = :groupId AND giu."deletedAt" IS NULL AND giu."expiresAt" > NOW()
                AND NOT EXISTS (
                    SELECT 1 FROM "GroupMemberUsers" gmu
                    WHERE gmu."groupId" = giu."groupId"
                      AND gmu."userId" = giu."userId"
                      AND gmu."deletedAt" IS NULL
                )
                ${where}
                ORDER BY u.name ASC
                LIMIT :limit
                OFFSET :offset
                ;`,
                {
                    replacements: {
                        groupId: groupId,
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
            if (invite.user?.email) {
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

    const getInvite = async function ({ groupId, inviteId }) {
        const invite = await GroupInviteUser
            .findOne(
                {
                    where: {
                        id: inviteId,
                        groupId: groupId
                    },
                    paranoid: false, // return deleted!
                    include: [
                        {
                            model: Group,
                            attributes: ['id', 'name', 'creatorId', 'visibility'],
                            as: 'group',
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
                                db.literal('EXTRACT(DAY FROM (NOW() - "GroupInviteUser"."createdAt"))'),
                                'createdDaysAgo'
                            ]
                        ]
                    }
                }
            );

        if (!invite) {
            throw DomainError.notFound();
        }

        const { _groupPermission: _hasPermission } = getAccessService();
        let hasAccess;
        try {
            hasAccess = await _hasPermission(groupId, invite.userId, GroupMemberUser.LEVELS.read, null, null);
        } catch (e) {
            logger.debug(e);
            hasAccess = false;
        }

        if (hasAccess) {
            return { invite, statusCode: 1 };
        }

        const invites = await GroupInviteUser
            .findAll(
                {
                    where: {
                        userId: invite.userId,
                        groupId: invite.groupId
                    },
                    paranoid: false, // return deleted!
                    include: [
                        {
                            model: Group,
                            attributes: ['id', 'name', 'creatorId', 'visibility', 'description', 'imageUrl'],
                            as: 'group',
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
                                db.literal('EXTRACT(DAY FROM (NOW() - "GroupInviteUser"."createdAt"))'),
                                'createdDaysAgo'
                            ]
                        ]
                    }
                }
            );
        const levels = Object.keys(GroupMemberUser.LEVELS);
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
                throw DomainError.gone(`The invite has expired. Invites are valid for ${GroupInviteUser.VALID_DAYS} days`, 2);
            }
        }

        if (!invite.user.password && invite.user.source === User.SOURCES.citizenos && !invite.user.UserConnections.length) {
            return { invite: finalInvites[0], statusCode: 2 };
        }

        return { invite: finalInvites[0] };
    };

    const updateInviteLevel = async function ({ groupId, inviteId, level, userId, activityContext }) {
        if (!GroupMemberUser.LEVELS[level]) {
            throw DomainError.badRequest(`Invalid level "${level}"`);
        }

        const groupInviteUser = await GroupInviteUser
            .findOne(
                {
                    where: {
                        id: inviteId,
                        groupId: groupId
                    }
                }
            );

        if (!groupInviteUser) {
            throw DomainError.notFound();
        }

        const activityContextStr = getActivityContextStr(activityContext);

        await db.transaction(async function (t) {
            groupInviteUser.level = level;

            await cosActivities.updateActivity(
                groupInviteUser,
                null,
                {
                    type: 'User',
                    id: userId,
                    ip: activityContext?.ip
                },
                activityContextStr,
                t
            );

            await groupInviteUser.save({
                transaction: t
            });
        });
    };

    const deleteInvite = async function ({ groupId, inviteId }) {
        const invite = await GroupInviteUser.findOne({
            where: {
                id: inviteId
            },
            paranoid: false
        });

        if (!invite) {
            throw DomainError.notFound('Invite not found', 1);
        }

        const deletedCount = await GroupInviteUser
            .destroy(
                {
                    where: {
                        userId: invite.userId,
                        groupId: groupId
                    }
                }
            );

        if (!deletedCount) {
            throw DomainError.notFound('Invite not found', 1);
        }
    };

    const acceptInvite = async function ({ groupId, inviteId, userId, activityContext }) {
        const invite = await GroupInviteUser
            .findOne(
                {
                    where: {
                        id: inviteId,
                        groupId: groupId
                    },
                    attributes: {
                        include: [
                            [
                                db.literal('EXTRACT(DAY FROM (NOW() - "GroupInviteUser"."createdAt"))'),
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

        const invites = await GroupInviteUser
            .findAll(
                {
                    where: {
                        userId: invite.userId,
                        groupId: groupId
                    },
                    include: [
                        {
                            model: Group,
                            attributes: ['id', 'name', 'creatorId'],
                            as: 'group',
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
                                db.literal('EXTRACT(DAY FROM (NOW() - "GroupInviteUser"."createdAt"))'),
                                'createdDaysAgo'
                            ]
                        ]
                    }
                }
            );
        const levelsArray = Object.values(GroupMemberUser.LEVELS);
        const finalInvites = invites.filter((item) => {
            if (item.expiresAt > Date.now() && item.deletedAt === null) {
                return item;
            }
        }).sort((a, b) => {
            if (levelsArray.indexOf(a.level) < levelsArray.indexOf(b.level)) return 1;
            if (levelsArray.indexOf(a.level) > levelsArray.indexOf(b.level)) return -1;
            return 0;
        });

        const memberUserExisting = await GroupMemberUser
            .findOne({
                where: {
                    groupId: groupId,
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
                throw DomainError.gone(`The invite has expired. Invites are valid for ${GroupInviteUser.VALID_DAYS} days`, 2);
            }
            throw DomainError.notFound();
        }

        const finalInvite = finalInvites[0];
        const group = await Group.findOne({
            where: {
                id: finalInvite.groupId
            }
        });
        const activityContextStr = getActivityContextStr(activityContext);
        let createdMember;

        await db.transaction(async function (t) {
            const member = await GroupMemberUser.create(
                {
                    groupId: finalInvite.groupId,
                    userId: finalInvite.userId,
                    level: GroupMemberUser.LEVELS[finalInvite.level]
                },
                {
                    transaction: t
                }
            );

            await GroupInviteUser.destroy({
                where: {
                    groupId: finalInvite.groupId,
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
                group,
                activityContextStr,
                t
            );
            createdMember = member;
        });

        return { created: true, member: createdMember };
    };

    const findValidGroupInvite = async function (inviteId, userId) {
        return await GroupInviteUser.findOne({
            where: {
                id: inviteId,
                userId,
                deletedAt: null,
                expiresAt: { [Op.gt]: new Date() }
            }
        });
    };

    return {
        createUserInvites,
        listPendingInvites,
        getInvite,
        updateInviteLevel,
        deleteInvite,
        acceptInvite,
        findValidGroupInvite
    };
};
