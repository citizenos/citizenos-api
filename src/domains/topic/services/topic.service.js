'use strict';

const _ = require('lodash');
const DomainError = require('../../../shared/utils/DomainError');
const createTopicMembersService = require('./topicMembers.service');
const createTopicInvitesService = require('./topicInvites.service');
const createTopicAttachmentsService = require('./topicAttachments.service');
const createTopicPreferencesService = require('./topicPreferences.service');
const createTopicReportsService = require('./topicReports.service');
const createTopicEventsService = require('./topicEvents.service');

module.exports = function createTopicService (app, deps = {}) {
    try {
        const models = app.get('models');
        const {
            Topic, TopicMemberUser, TopicMemberGroup, User, Vote, Ideation,
            Discussion, TopicJoin, TopicEvent, TopicAttachment, Attachment
        } = models;
        const db = models.sequelize;
        const logger = app.get('logger');
        const urlLib = app.get('urlLib');
        const cosEtherpad = deps.etherpadService || app.get('cosEtherpad');
        const cosActivities = app.get('cosActivities');
        const cosUpload = app.get('cosUpload');

        /**
         * Helper to enforce permissions on topic access
         */
        const _checkPermission = async (topicId, userId, level = TopicMemberUser.LEVELS.read) => {
            const permissionsService = app.get('permissionsService');
            const authorizationResult = await permissionsService._topicPermission(topicId, userId, level, true);
            if (!authorizationResult) {
                const err = new Error('Insufficient permissions');
                err.status = 403;
                throw err;
            }
            return authorizationResult;
        };

        /**
         * Get Topic by ID with optional permission check
         */
        const getById = async (topicId, userId = null, options = {}) => {
            let permissions;
            if (userId) {
                permissions = await _checkPermission(topicId, userId);
            }

            const query = _.merge({
                where: {
                    id: topicId
                }
            }, options);

            const topic = await Topic.findOne(query);

            if (topic && permissions) {
                topic.setDataValue('permissions', permissions.topic.permissions);
            }

            return topic;
        };

        /**
         * Get Topic with Members
         */
        const getWithMembers = async (topicId, userId = null) => {
            return await getById(topicId, userId, {
                include: [
                    {
                        model: User,
                        as: 'memberUsers',
                        attributes: ['id', 'name', 'company', 'imageUrl'],
                        through: { attributes: ['level'] }
                    },
                    {
                        model: models.Group,
                        as: 'memberGroups',
                        through: { attributes: ['level'] }
                    }
                ]
            });
        };

        /**
         * Get Topic with Vote
         */
        const getWithVote = async (topicId, userId = null) => {
            return await getById(topicId, userId, {
                include: [
                    {
                        model: Vote,
                        include: [models.VoteOption]
                    }
                ]
            });
        };

        /**
         * Get Topic with Ideation
         */
        const getWithIdeation = async (topicId, userId = null) => {
            return await getById(topicId, userId, {
                include: [Ideation]
            });
        };

        /**
         * Create a Topic
         */
        const create = async (data, creatorId, activityContext, transaction = null) => {
            const activityLogService = app.get('activityLogService');
            const topic = Topic.build({
                ...data,
                creatorId: creatorId,
                authorIds: [creatorId]
            });

            const persistTopic = async (t, etherpadReady = false) => {
                if (!etherpadReady) {
                    const user = await User.findByPk(creatorId, { attributes: ['id', 'language'], transaction: t });
                    await cosEtherpad.createTopic(topic.id, user.language, data.description);
                }

                topic.padUrl = cosEtherpad.getTopicPadUrl(topic.id);
                await topic.save({ transaction: t });

                await TopicJoin.create({ topicId: topic.id }, { transaction: t });

                // Add creator as admin member
                await topic.addMemberUser(creatorId, {
                    through: {
                        level: TopicMemberUser.LEVELS.admin
                    },
                    transaction: t
                });

                // Activity log
                await cosActivities.createActivity(
                    topic,
                    null,
                    {
                        type: 'User',
                        id: creatorId,
                        ip: activityContext?.ip
                    },
                    activityContext?.path,
                    t
                );

                t.afterCommit(async () => {
                    try {
                        await cosEtherpad.syncTopicWithPad(
                            topic.id,
                            activityContext?.path,
                            {
                                type: 'User',
                                id: creatorId,
                                ip: activityContext?.ip
                            },
                            null,
                            true
                        );
                    } catch (err) {
                        logger.warn('Failed to sync newly created topic with Etherpad', topic.id, err.message);
                    }
                });

                return topic;
            };

            if (transaction) {
                return await persistTopic(transaction, false);
            }

            const user = await User.findByPk(creatorId, { attributes: ['id', 'language'] });
            await cosEtherpad.createTopic(topic.id, user.language, data.description);

            try {
                return await activityLogService.withTransaction((t) => persistTopic(t, true));
            } catch (err) {
                await cosEtherpad.deleteTopic(topic.id).catch(() => {});
                throw err;
            }
        };

        /**
         * Update a Topic
         */
        const update = async (topicId, data, actorId, activityContext, transaction = null) => {
            const activityLogService = app.get('activityLogService');

            const work = async (t) => {
                const topic = await Topic.findOne({
                    where: { id: topicId },
                    include: [Vote, Ideation, Discussion],
                    transaction: t
                });

                if (!topic) {
                    const err = new Error('Topic not found');
                    err.status = 404;
                    throw err;
                }

                // Business rule validation: Status flow
                if (data.status && data.status !== topic.status && topic.status !== Topic.STATUSES.draft) {
                    const statuses = Object.values(Topic.STATUSES);
                    const vote = topic.Votes?.[0];
                    const ideation = topic.Ideations?.[0];
                    const discussion = topic.Discussions?.[0];

                    if (data.status === Topic.STATUSES.voting && !vote) {
                        const err = new Error('Cannot change to voting without a Vote');
                        err.status = 400;
                        throw err;
                    }
                    if (data.status === Topic.STATUSES.ideation && !ideation) {
                        const err = new Error('Cannot change to ideation without an Ideation');
                        err.status = 400;
                        throw err;
                    }
                    if (data.status === Topic.STATUSES.inProgress && !discussion) {
                        const err = new Error('Cannot change to inProgress without a Discussion');
                        err.status = 400;
                        throw err;
                    }

                    if (statuses.indexOf(topic.status) > statuses.indexOf(data.status) && data.status !== Topic.STATUSES.voting) {
                        const err = new Error('Invalid status flow');
                        err.status = 400;
                        throw err;
                    }
                }

                // Reverting back to voting (special logic from _topicUpdate)
                let isBackToVoting = false;
                if (data.status === Topic.STATUSES.voting && topic.status === Topic.STATUSES.followUp) {
                    isBackToVoting = true;
                }

                const previousStatus = topic.status;
                const editableStatuses = [Topic.STATUSES.draft, Topic.STATUSES.inProgress, Topic.STATUSES.ideation];
                const isTransitioningToVoting = data.status === Topic.STATUSES.voting && editableStatuses.includes(previousStatus);
                const isPublishingFromEditable = Boolean(
                    data.status &&
                    data.status !== previousStatus &&
                    editableStatuses.includes(previousStatus) &&
                    [Topic.STATUSES.inProgress, Topic.STATUSES.ideation, Topic.STATUSES.voting].includes(data.status)
                );

                // Handle Etherpad
                if (data.description) {
                    if (editableStatuses.includes(topic.status)) {
                        await cosEtherpad.updateTopic(topicId, data.description);
                    } else {
                        const err = new Error('Cannot update content in current status');
                        err.status = 400;
                        throw err;
                    }
                } else if (isPublishingFromEditable) {
                    try {
                        const syncedTopic = await cosEtherpad.syncTopicWithPad(topicId, null, null, null, null, t, { force: true });
                        if (syncedTopic && cosEtherpad.hasVisibleHtmlContent(syncedTopic.description)) {
                            topic.description = syncedTopic.description;
                        }
                    } catch (err) {
                        logger.warn('Failed to sync topic with Etherpad during status transition', topicId, err.message);
                    }
                }

                // Handle image deletion if requested
                const config = app.get('config');
                if (Object.keys(data).indexOf('imageUrl') > -1 && !data.imageUrl && topic.imageUrl) {
                    const currentImageURL = new URL(topic.imageUrl);
                    if (config.storage?.type.toLowerCase() === 's3' && currentImageURL.href.indexOf(`https://${config.storage.bucket}.s3.${config.storage.region}.amazonaws.com/users/${actorId}`) === 0) {
                        await cosUpload.delete(currentImageURL.pathname);
                    }
                }

                Object.assign(topic, data);

                // Activity log (before save so Sequelize previous()/changed() reflects diffs)
                await cosActivities.updateActivity(
                    topic,
                    null,
                    {
                        type: 'User',
                        id: actorId,
                        ip: activityContext?.ip
                    },
                    activityContext?.path,
                    t
                );

                await topic.save({ transaction: t });

                if (previousStatus === Topic.STATUSES.draft && topic.status !== Topic.STATUSES.draft) {
                    const memberGroups = await TopicMemberGroup.findAll({
                        where: { topicId: topic.id },
                        attributes: ['groupId'],
                        raw: true,
                        transaction: t
                    });
                    const draftGroupIdsToNotify = memberGroups.map((mg) => mg.groupId).filter(Boolean);
                    if (draftGroupIdsToNotify.length) {
                        t.afterCommit(async () => {
                            try {
                                const emailLib = app.get('email');
                                if (emailLib && typeof emailLib.sendTopicMemberGroupCreate === 'function') {
                                    const emailResult = await emailLib.sendTopicMemberGroupCreate(draftGroupIdsToNotify, actorId, topic.id);
                                    if (emailResult && emailResult.errors) {
                                        logger.error('ERRORS', emailResult.errors);
                                    }
                                }
                            } catch (emailErr) {
                                logger.error('Sending Topic member group email on publish failed', topic.id, emailErr);
                            }
                        });
                    }
                }

                if (isBackToVoting) {
                    await TopicEvent.destroy({
                        where: { topicId: topicId },
                        force: true,
                        transaction: t
                    });
                }

                const eventBus = app.get('eventBus');
                if (eventBus) {
                    const voteId = topic.Votes && topic.Votes.length > 0 ? topic.Votes[0].id : null;
                    if (data.status && data.status !== previousStatus) {
                        await eventBus.publish(
                            'topic.statusChanged',
                            {
                                topicId: topic.id,
                                previousStatus,
                                status: topic.status,
                                isTransitioningToVoting,
                                voteId
                            },
                            { transaction: t }
                        );
                    }

                    if (isBackToVoting) {
                        await eventBus.publish(
                            'topic.reopenedForVoting',
                            {
                                topicId: topic.id,
                                voteId
                            },
                            { transaction: t }
                        );
                    }
                }

                // Sync with pad if description changed
                if (data.description) {
                    t.afterCommit(async () => {
                        try {
                            await cosEtherpad.syncTopicWithPad(
                                topicId,
                                activityContext?.path,
                                {
                                    type: 'User',
                                    id: actorId,
                                    ip: activityContext?.ip
                                },
                                null,
                                true
                            );
                        } catch (err) {
                            logger.warn('Failed to sync updated topic with Etherpad', topicId, err.message);
                        }
                    });
                }

                return topic;
            };

            if (transaction) {
                return await work(transaction);
            } else {
                return await activityLogService.withTransaction(work);
            }
        };

        /**
         * Delete a Topic
         */
        const destroy = async (topicId, actorId, activityContext, transaction = null) => {
            const activityLogService = app.get('activityLogService');

            const work = async (t) => {
                const topic = await Topic.findByPk(topicId, { transaction: t });
                if (!topic) {
                    const err = new Error('Topic not found');
                    err.status = 404;
                    throw err;
                }

                // Etherpad delete — best-effort so Etherpad outage does not block topic deletion (#371)
                try {
                    await cosEtherpad.deleteTopic(topicId);
                } catch (err) {
                    if (!err.message || err.message !== 'padID does not exist') {
                        logger.error('Failed to delete Etherpad for topic, continuing topic deletion', topicId, err);
                    }
                }

                // Delete TopicMembers beforehand. Sequelize does not cascade and set "deletedAt" for related objects if "paranoid: true".
                await TopicMemberUser.destroy({
                    where: {
                        topicId: topic.id
                    },
                    force: true,
                    transaction: t
                });

                await TopicMemberGroup.destroy({
                    where: {
                        topicId: topic.id
                    },
                    force: true,
                    transaction: t
                });

                await topic.destroy({ transaction: t });

                // Activity log
                await cosActivities.deleteActivity(
                    topic,
                    null,
                    {
                        type: 'User',
                        id: actorId,
                        ip: activityContext?.ip
                    },
                    activityContext?.path,
                    t
                );

                return true;
            };

            if (transaction) {
                return await work(transaction);
            } else {
                return await activityLogService.withTransaction(work);
            }
        };

        const syncTopicAuthors = async (topicId) => {
            let authorIds = null;
            try {
                authorIds = await cosEtherpad.getTopicPadAuthors(topicId);
            } catch (err) {
                logger.error('Failed to sync authors from etherpad', err);
                return;
            }
            if (!Array.isArray(authorIds)) {
                return;
            }

            const topicData = await Topic.findOne({
                where: {
                    id: topicId
                },
                attributes: ['authorIds'],
                include: [{ model: User, as: 'creator' }]
            });
            if (!authorIds.length && topicData?.creator) {
                authorIds = [topicData.creator.id];
            }
            const compareArrays = (a, b) => a.length === b.length && a.every((element, index) => element === b[index]);
            const existingAuthorIds = Array.isArray(topicData?.authorIds) ? topicData.authorIds : [];
            if (topicData && !compareArrays(authorIds.slice().sort(), existingAuthorIds.slice().sort())) {
                await Topic.update({
                    authorIds
                }, {
                    where: {
                        id: topicId
                    },
                    silent: true
                });
            }
        };

        const addUserAsMember = async (userId, topicId, t) => {
            const isMember = await TopicMemberUser.findOne({
                where: {
                    userId,
                    topicId
                },
                transaction: t
            });
            if (!isMember) {
                await TopicMemberUser.create({
                    userId,
                    topicId,
                    level: TopicMemberUser.LEVELS.read
                }, { transaction: t });
            }
        };

        const getAllTopicMembers = async (topicId, userId, showExtraUserInfo) => {
            const response = {
                groups: {
                    count: 0,
                    rows: []
                },
                users: {
                    count: 0,
                    rows: []
                }
            };

            const groups = await db
                .query(
                    `
                    SELECT
                        g.id,
                        CASE
                            WHEN gmu.level IS NOT NULL OR g.visibility = 'public' THEN g.name
                            ELSE NULL
                        END as "name",
                        tmg.level,
                        gmu.level as "permission.level",
                        g.visibility,
                        g."createdAt",
                        g."updatedAt",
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
                    ORDER BY level DESC;`,
                    {
                        replacements: {
                            topicId: topicId,
                            userId: userId
                        },
                        type: db.QueryTypes.SELECT,
                        raw: true,
                        nest: true
                    }
                );

            let extraUserInfo = '';
            if (showExtraUserInfo) {
                extraUserInfo = `
                u.email,
                `;
            }

            const users = await db
                .query(
                    `
                    SELECT
                        tm.*
                FROM (
                    SELECT DISTINCT ON(id)
                        tm."memberId" as id,
                        tm."level",
                        tmu."level" as "levelUser",
                        u.name,
                        u.company,
                        ${extraUserInfo}
                        u."imageUrl"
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
                        (
                            SELECT
                                tmg."topicId",
                                gm."userId" AS "memberId",
                                tmg."level"::text,
                                2 as "priority"
                            FROM "TopicMemberGroups" tmg
                            LEFT JOIN "GroupMemberUsers" gm ON (tmg."groupId" = gm."groupId")
                            WHERE tmg."deletedAt" IS NULL
                            AND gm."deletedAt" IS NULL
                            ORDER BY tmg."level"::"enum_TopicMemberGroups_level" DESC
                        )
                    ) AS tm ON (tm."topicId" = t.id)
                    JOIN "Users" u ON (u.id = tm."memberId")
                    LEFT JOIN "TopicMemberUsers" tmu ON (tmu."userId" = tm."memberId" AND tmu."topicId" = t.id)
                    LEFT JOIN "UserConnections" uc ON (uc."userId" = tm."memberId" AND uc."connectionId" = 'esteid')
                    WHERE t.id = :topicId
                    ORDER BY id, tm.priority
                ) tm
                ORDER BY name ASC
                ;`,
                    {
                        replacements: {
                            topicId: topicId
                        },
                        type: db.QueryTypes.SELECT,
                        raw: true
                    }
                );

            if (groups?.length) {
                response.groups.count = groups.length;
                response.groups.rows = groups;
            }

            if (users?.length) {
                response.users.count = users.length;
                response.users.rows = users;
            }

            return response;
        };

        // Permission middleware — lazy wrappers so permissionsService is resolved at call time,
        // not at factory init time (avoids service loading-order issues with comments.js)
        const hasPermission = (...args) => app.get('permissionsService').hasTopicPermission(...args);
        const hasVisibility = (...args) => app.get('permissionsService').hasTopicVisibility(...args);
        const isModerator = (...args) => app.get('permissionsService').isModerator(...args);
        const hasPermissionModerator = (...args) => app.get('permissionsService').hasModeratorPermission(...args);
        const _hasPermission = (...args) => app.get('permissionsService')._topicPermission(...args);

        const getTopicAttachments = async (topicId) => {
            // Raw SQL: joins TopicAttachments, Attachments, and creator User with nested creator fields
            return await db
                .query(
                    `
                    SELECT
                        a.id,
                        a.name,
                        a.size,
                        a.source,
                        a.type,
                        a.link,
                        a."createdAt",
                        c.id as "creator.id",
                        c.name as "creator.name"
                    FROM "TopicAttachments" ta
                    JOIN "Attachments" a ON a.id = ta."attachmentId"
                    JOIN "Users" c ON c.id = a."creatorId"
                    WHERE ta."topicId" = :topicId
                    AND a."deletedAt" IS NULL
                    ;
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
        };

        const duplicateTopic = async (sourceTopicId, userId, partner, activityContext) => {
            const sourceTopic = await getById(sourceTopicId);
            if (!sourceTopic) {
                const err = new Error('Topic not found');
                err.status = 404;
                throw err;
            }

            let topic = Topic.build({
                title: sourceTopic.title,
                imageUrl: sourceTopic.imageUrl,
                intro: sourceTopic.intro,
                language: sourceTopic.language,
                country: sourceTopic.country,
                visibility: Topic.VISIBILITY.private,
                creatorId: userId,
                authorIds: [userId]
            });

            topic.padUrl = cosEtherpad.getTopicPadUrl(topic.id);
            if (partner) {
                topic.sourcePartnerId = partner.id;
            }

            const user = await User.findOne({
                where: {
                    id: userId
                },
                attributes: ['id', 'name', 'language']
            });

            await cosEtherpad.createPadCopy(sourceTopicId, topic.id);
            const attachments = await getTopicAttachments(sourceTopicId);

            let topicJoin;
            try {
                await db.transaction(async function (t) {
                    await topic.save({ transaction: t });
                    await topic.addMemberUser(
                        user.id,
                        {
                            through: {
                                level: TopicMemberUser.LEVELS.admin
                            },
                            transaction: t
                        }
                    );

                    topicJoin = await TopicJoin.create(
                        {
                            topicId: topic.id
                        },
                        {
                            transaction: t
                        }
                    );
                    for (const attachment of attachments) {
                        const attachmentClone = await Attachment.create(
                            {
                                name: attachment.name,
                                size: attachment.size,
                                source: attachment.source,
                                type: attachment.type,
                                link: attachment.link,
                                creatorId: attachment.creator.id
                            },
                            {
                                transaction: t
                            }
                        );

                        await TopicAttachment.create(
                            {
                                topicId: topic.id,
                                attachmentId: attachmentClone.id
                            },
                            {
                                transaction: t
                            }
                        );
                    }

                    await cosActivities.createActivity(
                        topic,
                        null,
                        {
                            type: 'User',
                            id: userId,
                            ip: activityContext?.ip
                        },
                        activityContext?.path,
                        t
                    );
                });
            } catch (err) {
                await cosEtherpad.deleteTopic(topic.id).catch(() => {});
                throw err;
            }

            topic = await cosEtherpad.syncTopicWithPad(
                topic.id,
                activityContext?.path,
                {
                    type: 'User',
                    id: userId,
                    ip: activityContext?.ip
                }
            );
            const authorIds = topic.authorIds;
            const authors = await User.findAll({
                where: {
                    id: authorIds
                },
                attributes: ['id', 'name'],
                raw: true
            });

            const resObject = topic.toJSON();
            resObject.authors = authors;
            resObject.padUrl = cosEtherpad.getUserAccessUrl(topic, user.id, user.name, user.language, partner);
            resObject.url = urlLib.getFe('/topics/:topicId', { topicId: topic.id });
            resObject.sourcePartnerId = partner ? partner.id : null;
            resObject.favourite = false;
            resObject.permission = {
                level: TopicMemberUser.LEVELS.admin
            };
            resObject.join = topicJoin;

            return resObject;
        };

        const countUserTopicsByStatus = async (userId, partnerId) => {
            let where = ` t."deletedAt" IS NULL
                    AND t.title IS NOT NULL
                    AND COALESCE(tmup.level, tmgp.level, 'none')::"enum_TopicMemberUsers_level" > 'none' `;

            if (partnerId) {
                where += ` AND t."sourcePartnerId" = :partnerId `;
            }
            // Raw SQL: aggregates topic counts grouped by status across direct and group memberships
            const query = `
                SELECT
                    COUNT(t.id),
                    t.status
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
                WHERE ${where}
                GROUP BY t.status
            ;`;

            const rows = await db
                .query(
                    query,
                    {
                        replacements: {
                            userId: userId,
                            partnerId: partnerId
                        },
                        type: db.QueryTypes.SELECT,
                        raw: true,
                        nest: true
                    }
                );
            const finalResults = {};
            Object.keys(Topic.STATUSES).forEach((status) => {
                const item = rows.find(i => i.status === status);
                finalResults[status] = item?.count || 0;
            });

            return finalResults;
        };

        const updateTopicJoinToken = async (topicId, level, userId, activityContext) => {
            const topicJoin = await TopicJoin.findOne({
                where: {
                    topicId: topicId
                }
            });

            topicJoin.token = TopicJoin.generateToken();
            topicJoin.level = level;

            await db
                .transaction(async (t) => {
                    await cosActivities
                        .updateActivity(
                            topicJoin,
                            null,
                            {
                                type: 'User',
                                id: userId,
                                ip: activityContext?.ip
                            },
                            activityContext?.path,
                            t
                        );

                    await topicJoin.save({ transaction: t });
                });

            return topicJoin;
        };

        const updateTopicJoinLevel = async (topicId, token, level, userId, activityContext) => {
            const topicJoin = await TopicJoin.findOne({
                where: {
                    topicId: topicId,
                    token: token
                }
            });

            if (!topicJoin) {
                return null;
            }

            topicJoin.level = level;

            await db
                .transaction(async function (t) {
                    await cosActivities
                        .updateActivity(
                            topicJoin,
                            null,
                            {
                                type: 'User',
                                id: userId,
                                ip: activityContext?.ip
                            },
                            activityContext?.path,
                            t
                        );

                    await topicJoin.save({ transaction: t });
                });

            return topicJoin;
        };

        const createWithMeta = async (data, userId, partner, activityContext) => {
            const topic = await create(data, userId, activityContext);

            const user = await User.findOne({
                where: {
                    id: userId
                },
                attributes: ['id', 'name', 'language']
            });

            const authors = await User.findAll({
                where: {
                    id: topic.authorIds
                },
                attributes: ['id', 'name'],
                raw: true
            });

            const resObject = topic.toJSON();
            resObject.authors = authors;
            resObject.padUrl = cosEtherpad.getUserAccessUrl(topic, user.id, user.name, user.language, partner);
            resObject.url = urlLib.getFe('/topics/:topicId', { topicId: topic.id });

            resObject.sourcePartnerId = partner ? partner.id : null;
            resObject.favourite = false;
            resObject.permission = {
                level: TopicMemberUser.LEVELS.admin
            };

            const topicJoin = await TopicJoin.findOne({ where: { topicId: topic.id } });
            resObject.join = topicJoin.toJSON();

            return resObject;
        };

        const findByPartnerObjectId = async (partnerId, sourcePartnerObjectId) => {
            const topic = await Topic.findOne({
                where: {
                    sourcePartnerId: partnerId,
                    sourcePartnerObjectId: sourcePartnerObjectId
                }
            });

            if (!topic) {
                return null;
            }

            return {
                id: topic.id,
                sourcePartnerObjectId: topic.sourcePartnerObjectId
            };
        };

        const incrementCommentCount = async (topicId, transaction) => {
            await Topic.increment('commentCount', {
                where: { id: topicId },
                transaction
            });
        };

        const getTopicSummary = async (topicId, transaction = null) => {
            return await Topic.findByPk(topicId, { transaction });
        };

        const activatePhase = async (topicId, targetStatus, actor, transaction = null, options = {}) => {
            const validStatuses = Object.values(Topic.STATUSES);
            if (!validStatuses.includes(targetStatus)) {
                throw DomainError.badRequest(`Invalid topic status: ${targetStatus}`);
            }

            const topic = options.topic || await Topic.findByPk(topicId, { transaction });
            if (!topic) {
                throw DomainError.notFound('Topic not found');
            }

            if (topic.status === Topic.STATUSES.draft) {
                return topic;
            }

            const target = options.includeOldTopicAsTarget ? Topic.build(topic.toJSON()) : null;
            topic.status = targetStatus;

            const activityActor = actor
                ? { type: actor.type || 'User', id: actor.id, ip: actor.ip }
                : null;
            const activityContext = options.context ?? actor?.context;

            await cosActivities.updateActivity(
                topic,
                target,
                activityActor,
                activityContext,
                transaction
            );

            await topic.save({ fields: ['status'], returning: true, transaction });
            return topic;
        };

        const getVotingSnapshot = async (topicId, transaction = null, options = {}) => {
            const topic = options.topic || await Topic.findByPk(topicId, { transaction });
            if (!topic) {
                return null;
            }

            if (options.onlyIfEmpty) {
                if (cosEtherpad && !cosEtherpad.hasVisibleHtmlContent(topic.description) && topic.id) {
                    try {
                        const padHtml = await cosEtherpad.readPadTopic(topic.id);
                        if (cosEtherpad.hasVisibleHtmlContent(padHtml)) {
                            topic.description = padHtml;
                            await Topic.update(
                                { description: padHtml },
                                {
                                    where: { id: topic.id },
                                    transaction
                                }
                            );
                        }
                    } catch (err) {
                        logger.warn('Failed to backfill empty topic description from Etherpad during voting snapshot', topic.id, err.message);
                    }
                }
                return topic;
            }

            if (cosEtherpad) {
                try {
                    const syncedTopic = await cosEtherpad.syncTopicWithPad(topic.id);
                    if (syncedTopic && cosEtherpad.hasVisibleHtmlContent(syncedTopic.description)) {
                        topic.description = syncedTopic.description;
                    }
                } catch (err) {
                    logger.warn('Failed to sync topic with Etherpad for voting snapshot, falling back to DB topic', topic.id, err.message);
                }
            }

            return topic;
        };

        const topicMembersService = createTopicMembersService(app, { getById });
        const topicInvitesService = createTopicInvitesService(app, { getById, _hasPermission });
        const topicAttachmentsService = createTopicAttachmentsService(app, { getById, getTopicAttachments });
        const topicPreferencesService = createTopicPreferencesService(app, { getById, addUserAsMember });
        const topicReportsService = createTopicReportsService(app, { getById });
        const topicEventsService = createTopicEventsService(app);

        return {
            LEVELS: TopicMemberUser.LEVELS,
            GROUP_LEVELS: TopicMemberGroup.LEVELS,
            JOIN_LEVELS: TopicJoin.LEVELS,
            STATUSES: Topic.STATUSES,
            VISIBILITY: Topic.VISIBILITY,
            getById,
            getWithMembers,
            getWithVote,
            getWithIdeation,
            create,
            createWithMeta,
            findByPartnerObjectId,
            update,
            destroy,
            syncTopicAuthors,
            addUserAsMember,
            getAllTopicMembers,
            getTopicAttachments,
            duplicateTopic,
            countUserTopicsByStatus,
            updateTopicJoinToken,
            updateTopicJoinLevel,
            incrementCommentCount,
            getTopicSummary,
            activatePhase,
            getVotingSnapshot,
            hasPermission,
            hasVisibility,
            isModerator,
            hasPermissionModerator,
            _hasPermission,
            ...topicMembersService,
            ...topicInvitesService,
            ...topicAttachmentsService,
            ...topicPreferencesService,
            ...topicReportsService,
            ...topicEventsService
        };
    } catch (err) {
        console.error('Error initializing TopicService:', err);
        throw err;
    }
};
