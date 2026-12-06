'use strict';

const _ = require('lodash');
const DomainError = require('../src/shared/utils/DomainError');
const createTopicMembersService = require('../src/domains/topic/services/topicMembers.service');
const createTopicInvitesService = require('../src/domains/topic/services/topicInvites.service');
const createTopicAttachmentsService = require('../src/domains/topic/services/topicAttachments.service');
const createTopicPreferencesService = require('../src/domains/topic/services/topicPreferences.service');
const createTopicReportsService = require('../src/domains/topic/services/topicReports.service');
const createTopicEventsService = require('../src/domains/topic/services/topicEvents.service');

module.exports = function (app) {
    try {
        const models = app.get('models');
        const {
            Topic, TopicMemberUser, TopicMemberGroup, User, Vote, Ideation,
            Discussion, TopicJoin, TopicEvent, TopicAttachment, Attachment
        } = models;
        const db = models.sequelize;
        const logger = app.get('logger');
        const urlLib = app.get('urlLib');
        const cosEtherpad = app.get('cosEtherpad');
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
                await topic.save({ transaction: t });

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

                // Activity log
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

                // Sync with pad if description changed
                if (data.description) {
                    t.afterCommit(async () => {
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

                // Etherpad delete
                try {
                    await cosEtherpad.deleteTopic(topicId);
                } catch (err) {
                    if (!err.message || err.message !== 'padID does not exist') {
                        logger.error('Failed to delete Etherpad for topic', err);
                        throw err;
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
            let authorIds = [];
            try {
                authorIds = await cosEtherpad.getTopicPadAuthors(topicId);
                if (!authorIds) authorIds = [];
            } catch (err) {
                authorIds = [];
                logger.error('Failed to sync authors from etherpad', err);
            }

            const topicData = await Topic.findOne({
                where: {
                    id: topicId
                },
                attributes: ['authorIds'],
                include: [{ model: User, as: 'creator' }]
            })
            if (!authorIds.length && topicData?.creator) {
                authorIds.push(topicData.creator.id);
            }
            const compareArrays = (a, b) => a.length === b.length && a.every((element, index) => element === b[index]);
            if (topicData && !compareArrays(authorIds.sort(), topicData.authorIds.sort())) {
                await Topic.update({
                    authorIds
                }, {
                    where: {
                        id: topicId
                    }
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
                            WHEN gmu.level IS NOT NULL THEN g.name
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

        const readPublicTopic = async (topicId, include) => {
            const voteService = app.get('voteService');
            await syncTopicAuthors(topicId); // TODO: On every public topic read we sync authors with EP, can we do better?

            if (include && !Array.isArray(include)) {
                include = [include];
            }

            let join = '';
            let returncolumns = '';
            if (include) {
                if (include.indexOf('ideation') > -1) {
                    returncolumns += `
                        , ti."question" as "ideation.question"
                        , ti."deadline" as "ideation.deadline"
                        , ti."creatorId" as "ideation.creatorId"
                        , ti."createdAt" as "ideation.createdAt"
                    `;
                }
                if (include.indexOf('vote') > -1) {
                    join += `
                    LEFT JOIN (
                        SELECT "voteId", to_json(array(
                            SELECT CONCAT(id, ':', value, ':', "ideaId")
                            FROM "VoteOptions"
                            WHERE "deletedAt" IS NULL AND vo."voteId"="voteId"
                        )) as "optionIds"
                        FROM "VoteOptions" vo
                        WHERE vo."deletedAt" IS NULL
                        GROUP BY "voteId"
                    ) AS vo ON vo."voteId"=tv."voteId" `;

                    returncolumns += `
                        , vo."optionIds" as "vote.options"
                        , tv."voteId" as "vote.id"
                        , tv."authType" as "vote.authType"
                        , tv."createdAt" as "vote.createdAt"
                        , tv."delegationIsAllowed" as "vote.delegationIsAllowed"
                        , tv."description" as "vote.description"
                        , tv."endsAt" as "vote.endsAt"
                        , tv."reminderSent" AS "vote.reminderSent"
                        , tv."reminderTime" AS "vote.reminderTime"
                        , tv."maxChoices" as "vote.maxChoices"
                        , tv."minChoices" as "vote.minChoices"
                        , tv."type" as "vote.type"
                        , tv."autoClose" as "vote.autoClose"
                    `;
                }
                if (include.indexOf('event') > -1) {
                    join += `
                        LEFT JOIN (
                            SELECT COUNT(events.id) as count,
                            events."topicId"
                            FROM "TopicEvents" events
                            WHERE events."topicId" = :topicId
                            AND events."deletedAt" IS NULL
                            GROUP BY events."topicId"
                        ) as te ON te."topicId" = t.id
                        `;
                    returncolumns += `
                        , COALESCE(te.count, 0) AS "events.count"
                        `;
                }
            }

            // Raw SQL: aggregates topic, member counts, authors JSON, latest vote/ideation/discussion/report for public view
            const [topic] = await db
                .query(
                    `SELECT
                         t.id,
                         t.title,
                         t.intro,
                         t.description,
                         t.status,
                         t.visibility,
                         t.categories,
                         t.contact,
                         t.country,
                         t."imageUrl",
                         t.language,
                         t."endsAt",
                         t."padUrl",
                         t."sourcePartnerId",
                         t."sourcePartnerObjectId",
                         t."updatedAt",
                         t."createdAt",
                         t."hashtag",
                         c.id as "creator.id",
                         c.name as "creator.name",
                         c.company as "creator.company",
                         'none' as "permission.level",
                         muc.count as "members.users.count",
                         COALESCE(mgc.count, 0) as "members.groups.count",
                         tv."voteId",
                         td."discussionId",
                         ti."ideationId",
                         tr."id" AS "report.id",
                         tr."moderatedReasonType" AS "report.moderatedReasonType",
                         tr."moderatedReasonText" AS "report.moderatedReasonText",
                         au.authors
                         ${returncolumns}
                    FROM "Topics" t
                        LEFT JOIN "Users" c ON (c.id = t."creatorId")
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
                                    LEFT JOIN "GroupMemberUsers" gm ON (tmg."groupId" = gm."groupId")
                                    JOIN "Groups" gr on gr.id = tmg."groupId"
                                WHERE tmg."deletedAt" IS NULL
                                AND gm."deletedAt" IS NULL
                                AND gr."deletedAt" IS NULL
                            ) AS tmu GROUP BY "topicId"
                        ) AS muc ON (muc."topicId" = t.id)
                        LEFT JOIN (
                            SELECT tmgc."topicId", count(tmgc."groupId") AS "count"
                            FROM "TopicMemberGroups" tmgc
                            JOIN "Groups" gc
                                ON gc.id = tmgc."groupId"
                            WHERE tmgc."deletedAt" IS NULL
                            AND gc."deletedAt" IS NULL
                            GROUP BY tmgc."topicId"
                        ) AS mgc ON (mgc."topicId" = t.id)
                        LEFT JOIN (
                            SELECT
                                t.id as "topicId",
                                json_agg(u) as authors
                            FROM
                            "Topics" t
                            LEFT JOIN (SELECT id,  name FROM "Users") AS u
                            ON
                            u.id IN (SELECT unnest(t."authorIds"))
                            GROUP BY t.id
                        ) AS au ON au."topicId" = t.id
                        LEFT JOIN (
                            SELECT
                                tv."topicId",
                                tv."voteId",
                                v."authType",
                                v."createdAt",
                                v."delegationIsAllowed",
                                v."description",
                                v."endsAt",
                                v."reminderSent",
                                v."reminderTime",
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
                        LEFT JOIN "TopicDiscussions" td ON td."topicId"=t.id
                        LEFT JOIN (
                            SELECT
                                ti."topicId",
                                ti."ideationId",
                                i."question",
                                i."createdAt",
                                i."deadline",
                                i."creatorId"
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
                        ) AS ti ON (ti."topicId" = t.id)
                        LEFT JOIN "TopicReports" tr ON (tr."topicId" = t.id AND tr."resolvedById" IS NULL AND tr."deletedAt" IS NULL)
                        ${join}
                    WHERE t.id = :topicId
                      AND t.visibility = 'public'
                      AND t."deletedAt" IS NULL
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

            if (!topic || (topic.visibility !== 'public' && topic.permission.level === TopicMemberUser.LEVELS.none)) {
                return;
            }

            topic.url = urlLib.getFe('/topics/:topicId', { topicId: topic.id });
            try {
                topic.revision = (await cosEtherpad.topicPadRevisions(topicId)).revisions;
            } catch {
                logger.error('Failed to get topic pad revisions');
                topic.revision = [];
            }
            if (include && include.indexOf('vote') > -1 && topic.vote?.id) {
                const voteResults = await voteService.getVoteResults(topic.vote.id);
                const options = [];

                topic.vote.options.forEach((option) => {
                    option = option.split(':');
                    const o = {
                        id: option[0],
                        value: option[1],
                        ideaId: option[2] || null
                    };
                    if (voteResults?.length) {
                        const res = voteResults.find(opt => opt.optionId === o.id);
                        if (res) {
                            o.voteCount = res.voteCount;
                        }
                    }
                    options.push(o);
                });

                if (voteResults?.length) {
                    topic.vote.votersCount = voteResults[0].votersCount;
                }

                topic.vote.options = {
                    count: options.length,
                    rows: options
                };

                if (!topic.report.id) {
                    delete topic.report;
                }
            } else {
                delete topic.vote;

                if (!topic.report.id) {
                    delete topic.report;
                }
            }

            return topic;
        };

        const readAuthTopic = async (topicId, include, user, partner) => {
            const voteService = app.get('voteService');
            await syncTopicAuthors(topicId);

            let join = '';
            let returncolumns = '';
            let authorColumns = ' u.id, u.name ';

            if (include && !Array.isArray(include)) {
                include = [include];
            }

            if (include) {
                if (include.indexOf('ideation') > -1) {
                    returncolumns += `
                        , ti."question" as "ideation.question"
                        , ti."deadline" as "ideation.deadline"
                        , ti."creatorId" as "ideation.creatorId"
                        , ti."createdAt" as "ideation.createdAt"
                    `;
                }
                if (include.indexOf('vote') > -1) {
                    join += `
                        LEFT JOIN (
                            SELECT "voteId", to_json(array(
                                SELECT CONCAT(id, ':', value, ':', "ideaId")
                                FROM "VoteOptions"
                                WHERE "deletedAt" IS NULL AND vo."voteId"="voteId"
                            )) as "optionIds"
                            FROM "VoteOptions" vo
                            WHERE vo."deletedAt" IS NULL
                            GROUP BY "voteId"
                        ) AS vo ON vo."voteId"=tv."voteId" `;
                    returncolumns += `
                        , vo."optionIds" as "vote.options"
                        , tv."voteId" as "vote.id"
                        , tv."authType" as "vote.authType"
                        , tv."createdAt" as "vote.createdAt"
                        , tv."reminderSent" AS "vote.reminderSent"
                        , tv."reminderTime" AS "vote.reminderTime"
                        , tv."delegationIsAllowed" as "vote.delegationIsAllowed"
                        , tv."description" as "vote.description"
                        , tv."endsAt" as "vote.endsAt"
                        , tv."maxChoices" as "vote.maxChoices"
                        , tv."minChoices" as "vote.minChoices"
                        , tv."type" as "vote.type"
                        , tv."autoClose" as "vote.autoClose"
                        `;
                }

                if (include.indexOf('event') > -1) {
                    join += `
                        LEFT JOIN (
                            SELECT COUNT(events.id) as count,
                            events."topicId"
                            FROM "TopicEvents" events
                            WHERE events."topicId" = :topicId
                            AND events."deletedAt" IS NULL
                            GROUP BY events."topicId"
                        ) as te ON te."topicId" = t.id
                    `;
                    returncolumns += `
                        , COALESCE(te.count, 0) AS "events.count"
                    `;
                }
            }

            if (user.moderator) {
                returncolumns += `
                , c.email as "creator.email"
                , uc."connectionData"::jsonb->'phoneNumber' AS "creator.phoneNumber"
                `;

                returncolumns += `
                , tr."type" AS "report.type"
                , tr."text" AS "report.text"
                `;
                authorColumns += `
                , u.email
                `;
            }

            // Raw SQL: computes effective user/group permissions, authors JSON, join token, favourite, vote/ideation/discussion/report
            const result = await db.query(
                `SELECT
                        t.id,
                        t.title,
                        t.description,
                        t.intro,
                        t.status,
                        t.visibility,
                        t."imageUrl",
                        t.hashtag,
                        t.country,
                        t.contact,
                        t.language,
                        tj.token as "join.token",
                        tj.level as "join.level",
                        CASE
                        WHEN tf."topicId" = t.id THEN true
                        ELSE false
                        END as "favourite",
                        t.categories,
                        t."endsAt",
                        t."padUrl",
                        t."sourcePartnerId",
                        t."sourcePartnerObjectId",
                        t."createdAt",
                        t."updatedAt",
                        c.id as "creator.id",
                        c.name as "creator.name",
                        c.company as "creator.company",
                        COALESCE(
                            tmup.level,
                            tmgp.level,
                                'none'
                        ) as "permission.level",
                        muc.count as "members.users.count",
                        COALESCE(mgc.count, 0) as "members.groups.count",
                        tv."voteId",
                        td."discussionId",
                        ti."ideationId",
                        u.id as "user.id",
                        u.name as "user.name",
                        u.language as "user.language",
                        tr.id AS "report.id",
                        tr."moderatedReasonType" AS "report.moderatedReasonType",
                        tr."moderatedReasonText" AS "report.moderatedReasonText",
                        au.authors
                        ${returncolumns}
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
                            CASE WHEN t.status= 'draft' AND MAX(tmg.level) < 'edit' THEN 'none'
                            ELSE MAX(tmg.level)::text END AS level
                        FROM "TopicMemberGroups" tmg
                            LEFT JOIN "GroupMemberUsers" gm ON (tmg."groupId" = gm."groupId")
                            JOIN "Topics" t ON t.id=tmg."topicId"
                        WHERE tmg."deletedAt" IS NULL
                        AND gm."deletedAt" IS NULL
                        GROUP BY "topicId", "userId", t.status
                    ) AS tmgp ON (tmgp."topicId" = t.id AND tmgp."userId" = :userId)
                    LEFT JOIN "Users" c ON (c.id = t."creatorId")
                    LEFT JOIN "UserConnections" uc ON (uc."userId" = t."creatorId")
                    LEFT JOIN (
                        SELECT
                            t.id AS "topicId",
                            json_agg(u) as authors
                        FROM
                        "Topics" t
                        LEFT JOIN (SELECT ${authorColumns} FROM "Users" u ) u
                        ON
                        u.id IN (SELECT unnest(t."authorIds"))
                        GROUP BY t.id
                    ) AS au ON au."topicId" = t.id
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
                                LEFT JOIN "GroupMemberUsers" gm ON (tmg."groupId" = gm."groupId")
                                JOIN "Groups" gr ON gr.id = tmg."groupId"
                            WHERE tmg."deletedAt" IS NULL
                            AND gm."deletedAt" IS NULL
                            AND gr."deletedAt" IS NULL
                        ) AS tmu GROUP BY "topicId"
                    ) AS muc ON (muc."topicId" = t.id)
                    LEFT JOIN (
                        SELECT "topicId", count("groupId") AS "count"
                        FROM "TopicMemberGroups" tmg
                        JOIN "Groups" g ON tmg."groupId" = g.id
                        WHERE tmg."deletedAt" IS NULL
                        AND g."deletedAt" IS NULL
                        GROUP BY "topicId"
                    ) AS mgc ON (mgc."topicId" = t.id)
                    LEFT JOIN "Users" u ON (u.id = :userId)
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
                            v."reminderSent",
                            v."reminderTime",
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
                    LEFT JOIN (
                        SELECT
                            ti."topicId",
                            ti."ideationId",
                            i."question",
                            i."createdAt",
                            i."deadline",
                            i."creatorId",
                            COALESCE(id."ideaCount", 0) as "ideaCount"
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
                            COUNT("ideationId") as "ideaCount"
                            FROM "Ideas"
                            GROUP BY "ideationId"
                        ) id ON ti."ideationId" = id."ideationId"
                    ) AS ti ON (ti."topicId" = t.id)
                    LEFT JOIN "TopicDiscussions" td ON td."topicId" = t.id
                    LEFT JOIN "TopicFavourites" tf ON tf."topicId" = t.id AND tf."userId" = :userId
                    LEFT JOIN "TopicReports" tr ON (tr."topicId" = t.id AND tr."resolvedById" IS NULL AND tr."deletedAt" IS NULL)
                    LEFT JOIN "TopicJoins" tj ON (tj."topicId" = t.id AND tj."deletedAt" IS NULL)
                    ${join}
                WHERE t.id = :topicId
                    AND t."deletedAt" IS NULL
                `,
                {
                    replacements: {
                        topicId: topicId,
                        userId: user.id
                    },
                    type: db.QueryTypes.SELECT,
                    raw: true,
                    nest: true
                }
            );
            let topic;
            if (result && result.length && result[0] && (result[0].visibility === 'public' || result[0]?.permission?.level !== TopicMemberUser.LEVELS.none)) {
                topic = result[0];
            } else {
                logger.warn('Topic not found', topicId);
                return;
            }
            topic.padUrl = cosEtherpad.getUserAccessUrl(topic, topic.user.id, topic.user.name, topic.user.language, partner);
            topic.url = urlLib.getFe('/topics/:topicId', { topicId: topic.id });

            if (topic.permission.level !== TopicMemberUser.LEVELS.admin) {
                topic.join.token = null;
                topic.join.level = null;
            }
            delete topic.user;

            if (include && include.indexOf('vote') > -1 && topic.vote && topic.vote.id) {
                const voteResult = await voteService.getVoteResults(topic.vote.id, user.id);
                const options = [];
                let hasVoted = false;

                topic.vote.options.forEach((option) => {
                    option = option.split(':');
                    const o = {
                        id: option[0],
                        value: option[1],
                        ideaId: option[2] || null
                    };
                    if (voteResult) {
                        const res = voteResult.find(opt => opt.optionId === o.id);
                        if (res) {
                            const count = parseInt(res.voteCount, 10);
                            if (count) {
                                o.voteCount = count;
                            }
                            if (res.selected) {
                                o.selected = res.selected;
                                hasVoted = true;
                            }
                        }
                    }
                    options.push(o);
                });

                if (voteResult && voteResult.length) {
                    topic.vote.votersCount = voteResult[0].votersCount;
                }

                if (topic.vote.authType === Vote.AUTH_TYPES.hard && hasVoted) {
                    topic.vote.downloads = {
                        bdocVote: voteService.getBdocURL({
                            userId: user.id,
                            topicId: topicId,
                            voteId: topic.vote.id,
                            type: 'user'
                        })
                    };
                }

                topic.vote.options = {
                    count: options.length,
                    rows: options
                };
            } else {
                delete topic.vote;
            }

            if (!topic.report.id) {
                delete topic.report;
            }

            return topic;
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

        const listUserTopics = async (userId, partnerId, queryParams) => {
            const voteService = app.get('voteService');
            const limitDefault = 26;
            const limitMax = 500;
            const offset = parseInt(queryParams.offset, 10) ? parseInt(queryParams.offset, 10) : 0;
            let limit = parseInt(queryParams.limit, 10) ? parseInt(queryParams.limit, 10) : limitDefault;

            if (limit > limitMax) limit = limitDefault;

            let include = queryParams.include;

            const visibility = queryParams.visibility;
            const creatorId = queryParams.creatorId;
            let statuses = queryParams.statuses;
            const favourite = queryParams.favourite;
            const country = queryParams.country;
            const language = queryParams.language;
            const hasVoted = queryParams.hasVoted;
            const showModerated = queryParams.showModerated || false;
            if (statuses && !Array.isArray(statuses)) {
                statuses = [statuses];
            }

            let voteResults = false;
            let join = '';
            let returncolumns = '';

            if (!Array.isArray(include)) {
                include = [include];
            }

            let groupBy = '';
            if (include.indexOf('vote') > -1) {
                returncolumns += `
                , (
                    SELECT to_json(
                        array (
                            SELECT concat(id, ':', value, ':', "ideaId")
                            FROM   "VoteOptions"
                            WHERE  "deletedAt" IS NULL
                            AND    "voteId" = tv."voteId"
                        )
                    )
                ) as "vote.options"
                , tv."voteId" as "vote.id"
                , tv."authType" as "vote.authType"
                , tv."autoClose" as "vote.autoClose"
                , tv."createdAt" as "vote.createdAt"
                , tv."delegationIsAllowed" as "vote.delegationIsAllowed"
                , tv."description" as "vote.description"
                , tv."endsAt" as "vote.endsAt"
                , tv."reminderSent" as "vote.reminderSent"
                , tv."reminderTime" as "vote.reminderTime"
                , tv."maxChoices" as "vote.maxChoices"
                , tv."minChoices" as "vote.minChoices"
                , tv."type" as "vote.type"
                `;
                voteResults = voteService.getAllVotesResults(userId);
                groupBy += `, tv."authType", tv."createdAt", tv."delegationIsAllowed", tv."description", tv."endsAt", tv."reminderSent", tv."reminderTime", tv."maxChoices", tv."minChoices", tv."type", tv."autoClose"`;
            }

            if (include.indexOf('event') > -1) {
                join += ` LEFT JOIN (
                            SELECT
                                COUNT(events.id) as count,
                                events."topicId"
                            FROM "TopicEvents" events
                            WHERE events."deletedAt" IS NULL
                            GROUP BY events."topicId"
                        ) AS te ON te."topicId" = t.id
                `;
                returncolumns += `
                , COALESCE(te.count, 0) AS "events.count"
                `;
                groupBy += `, te.count`;
            }

            let where = ` t."deletedAt" IS NULL
                        AND t.title IS NOT NULL
                        AND COALESCE(tmup.level, tmgp.level, 'none')::"enum_TopicMemberUsers_level" > 'none' `;

            let categories = queryParams.categories;
            if (categories && !Array.isArray(categories)) {
                categories = [categories];
            }

            if (categories && categories.length) {
                where += `AND t."categories" @> ARRAY[:categories]::VARCHAR(255)[] `;
            }
            if (partnerId) {
                where += ` AND t."sourcePartnerId" = :partnerId `;
            }

            if (visibility) {
                where += ` AND t.visibility=:visibility `;
            }

            if (statuses && statuses.length) {
                where += ` AND t.status IN (:statuses) `;
            }

            if (favourite) {
                where += ` AND tf."topicId" = t.id AND tf."userId" = :userId`;
            }

            if (country) {
                where += ` AND t.country ILIKE :country `;
            }

            if (language) {
                where += ` AND t.language ILIKE :language `;
            }

            if (['true', '1'].includes(hasVoted)) {
                where += ` AND EXISTS (SELECT TRUE FROM "VoteLists" vl WHERE vl."voteId" = tv."voteId" AND vl."userId" = :userId LIMIT 1)`;
            } else if (['false', '0'].includes(hasVoted)) {
                where += ` AND tv."voteId" IS NOT NULL AND t.status = 'voting'::"enum_Topics_status" AND (tv."endsAt" IS NULL OR tv."endsAt" > NOW()) AND NOT EXISTS (SELECT TRUE FROM "VoteLists" vl WHERE vl."voteId" = tv."voteId" AND vl."userId" = :userId LIMIT 1)`;
            } else {
                logger.warn(`Ignored parameter "voted" as invalid value "${hasVoted}" was provided`);
            }

            if (!showModerated || showModerated === 'false') {
                where += ` AND (tr."moderatedAt" IS NULL OR tr."resolvedAt" IS NOT NULL) `;
            } else {
                where += ` AND (tr."moderatedAt" IS NOT NULL AND tr."resolvedAt" IS NULL) `;
                returncolumns += `
                ,tr.id AS "report.id"
                ,tr."moderatedReasonType" AS "report.moderatedReasonType"
                ,tr."moderatedReasonText" AS "report.moderatedReasonText"
                `;
            }

            if (creatorId) {
                if (creatorId === userId) {
                    where += ` AND c.id =:creatorId `;
                } else {
                    const err = new Error('No rights!');
                    err.validationError = true;
                    throw err;
                }
            }

            let title = queryParams.title || queryParams.search;
            if (title) {
                title = `%${title}%`;
                where += ` AND t.title ILIKE :title `;
            }

            const orderBy = queryParams.orderBy;
            const order = (queryParams.order?.toLowerCase() === 'desc') ? 'DESC' : 'ASC';
            let orderSql = ` ORDER BY `;
            if (orderBy) {
                switch (orderBy) {
                    case 'membersCount':
                        orderSql += ` t."memberCount" ${order} `;
                        break;
                    case 'created':
                        orderSql += ` t."createdAt" ${order} `;
                        break;
                    default:
                        orderSql += ` t."updatedAt" DESC `;
                }
            } else {
                orderSql += ` t."updatedAt" DESC `;
            }

            // Raw SQL: paginated user topics with permission-gated join tokens, group membership aggregation, and window countTotal
            const query = `
                    SELECT
                         t.id,
                         t.title,
                         t.description,
                         t.status,
                         t.visibility,
                         t.hashtag,
                         t."imageUrl",
                         t.contact,
                         t.intro,
                         t.country,
                         t.language,
                         CASE
                         WHEN COALESCE(tmup.level, tmgp.level, 'none') = 'admin' THEN tj.token
                         ELSE NULL
                         END as "join.token",
                         CASE
                         WHEN COALESCE(tmup.level, tmgp.level, 'none') = 'admin' THEN tj.level
                         ELSE NULL
                         END as "join.level",
                         CASE
                            WHEN tf."topicId" = t.id THEN true
                            ELSE false
                         END as "favourite",
                         t.categories,
                         t."sourcePartnerId",
                         t."sourcePartnerObjectId",
                         t."endsAt",
                         t."createdAt",
                         t."updatedAt",
                         c.id as "creator.id",
                         c.name as "creator.name",
                         c.company as "creator.company",
                         COALESCE(tmup.level, tmgp.level, 'none') as "permission.level",
                         t."memberCount" as "members.users.count",
                         COALESCE(mgc.count, 0) as "members.groups.count",
                         tv."voteId" as "voteId",
                         tv."voteId" as "vote.id",
                         ti."ideationId" as "ideationId",
                         ti."ideationId" as "ideation.id",
                         ti."ideaCount" as "ideation.ideas.count",
                         COALESCE(t."lastActivityAt", t."updatedAt") as "lastActivity",
                         CASE WHEN t.status = 'voting' THEN 1
                            WHEN t.status = 'inProgress' THEN 2
                            WHEN t.status = 'followUp' THEN 3
                         ELSE 4
                         END AS "order",
                         t."commentCount" AS "comments.count",
                         count(*) OVER()::integer AS "countTotal",
                         NULL AS "comments.lastCreatedAt"
                        ${returncolumns}
                    FROM "Topics" t
                        LEFT JOIN (
                            SELECT
                                tmu."topicId",
                                tmu."userId",
                                tmu.level::text AS level
                            FROM "TopicMemberUsers" tmu
                            WHERE tmu."deletedAt" IS NULL
                        ) AS tmup ON (tmup."topicId" = t.id AND tmup."userId" = :userId)
                        LEFT JOIN "TopicReports" tr ON (tr."topicId" = t.id AND tr."resolvedById" IS NULL AND tr."deletedAt" IS NULL)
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
                        LEFT JOIN "Users" c ON (c.id = t."creatorId")
                        LEFT JOIN (
                            SELECT
                                tmg."topicId",
                                count(tmg."groupId") AS "count"
                            FROM "TopicMemberGroups" tmg
                            JOIN "Groups" g ON (g.id = tmg."groupId")
                            WHERE tmg."deletedAt" IS NULL
                            AND g."deletedAt" IS NULL
                            GROUP BY tmg."topicId"
                        ) AS mgc ON (mgc."topicId" = t.id)
                        LEFT JOIN (
                            SELECT
                                tv."topicId",
                                tv."voteId",
                                v."authType",
                                v."createdAt",
                                v."delegationIsAllowed",
                                v."description",
                                v."endsAt",
                                v."reminderSent",
                                v."reminderTime",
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
                        LEFT JOIN (
                        SELECT
                            ti."topicId",
                            ti."ideationId",
                            i."question",
                            i."createdAt",
                            i."deadline",
                            i."creatorId",
                            COALESCE(id."ideaCount", 0) as "ideaCount"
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
                            COUNT("ideationId") as "ideaCount"
                            FROM "Ideas"
                            GROUP BY "ideationId"
                        ) id ON ti."ideationId" = id."ideationId"
                        ) AS ti ON (ti."topicId" = t.id)
                        LEFT JOIN "TopicFavourites" tf ON (tf."topicId" = t.id AND tf."userId" = :userId)
                        LEFT JOIN "TopicJoins" tj ON (tj."topicId" = t.id AND tj."deletedAt" IS NULL)
                        ${join}
                    WHERE ${where}
                    GROUP BY t.id, tr.id, tr."moderatedReasonType", tr."moderatedReasonText", ti."ideationId", ti."ideaCount", tj."token", tj.level, c.id, mgc.count, tv."voteId", tmup.level, tmgp.level, tf."topicId"
                    ${groupBy}
                    ${orderSql}
                    OFFSET :offset LIMIT :limit
                ;`;

            let rows;
            const rowsquery = db
                .query(
                    query,
                    {
                        replacements: {
                            categories: categories,
                            userId: userId,
                            partnerId: partnerId,
                            visibility: visibility,
                            statuses: statuses,
                            creatorId: creatorId,
                            title: title,
                            language: language,
                            country: country,
                            offset: offset,
                            limit: limit
                        },
                        type: db.QueryTypes.SELECT,
                        raw: true,
                        nest: true
                    }
                );
            [rows, voteResults] = await Promise.all([rowsquery, voteResults]);
            const rowCount = rows.length;

            const result = {
                count: rowCount,
                countTotal: rowCount,
                rows: []
            };

            if (rowCount > 0) {
                rows.forEach((topic) => {
                    result.countTotal = topic.countTotal;
                    delete topic.countTotal;
                    topic.url = urlLib.getFe('/topics/:topicId', { topicId: topic.id });

                    if (include.indexOf('vote') > -1) {
                        if (topic.vote.id) {
                            const options = [];
                            if (topic.vote.options) {
                                topic.vote.options.forEach(function (voteOption) {
                                    const o = {};
                                    const optText = voteOption.split(':');
                                    o.id = optText[0];
                                    o.value = optText[1];
                                    o.ideaId = optText[2] || null;
                                    let voteResult = 0;
                                    if (voteResults && voteResults.length) {
                                        voteResult = voteResults.find(opt => opt.optionId === optText[0]);
                                        if (voteResult) {
                                            o.voteCount = parseInt(voteResult.voteCount, 10);
                                            if (voteResult.selected) {
                                                o.selected = voteResult.selected;
                                            }
                                        }
                                        topic.vote.votersCount = voteResults[0].votersCount;
                                    }

                                    options.push(o);
                                });
                            }
                            topic.vote.options = {
                                count: options.length,
                                rows: options
                            };
                        } else {
                            delete topic.vote;
                        }
                    }
                });
                result.rows = rows;
            }

            return result;
        };

        const listPublicTopics = async (queryParams) => {
            const voteService = app.get('voteService');
            const limitMax = 500;
            const limitDefault = 26;
            let join = '';
            let groupBy = '';
            let returncolumns = '';
            let voteResults = false;
            const showModerated = queryParams.showModerated || false;
            const country = queryParams.country;
            const language = queryParams.language;

            const offset = parseInt(queryParams.offset, 10) ? parseInt(queryParams.offset, 10) : 0;
            let limit = parseInt(queryParams.limit, 10) ? parseInt(queryParams.limit, 10) : limitDefault;

            if (limit > limitMax) limit = limitDefault;

            let statuses = queryParams.statuses;
            if (statuses && !Array.isArray(statuses)) {
                statuses = [statuses];
            }

            let include = queryParams.include;
            if (!Array.isArray(include)) {
                include = [include];
            }

            if (include) {
                if (include.indexOf('vote') > -1) {
                    returncolumns += `
                    , (
                        SELECT to_json(
                            array (
                                SELECT concat(id, ':', value, ':', "ideaId")
                                FROM   "VoteOptions"
                                WHERE  "deletedAt" IS NULL
                                AND    "voteId" = tv."voteId"
                            )
                        )
                    ) as "vote.options"
                    , tv."voteId" as "vote.id"
                    , tv."authType" as "vote.authType"
                    , tv."createdAt" as "vote.createdAt"
                    , tv."autoClose" as "vote.autoClose"
                    , tv."delegationIsAllowed" as "vote.delegationIsAllowed"
                    , tv."description" as "vote.description"
                    , tv."endsAt" as "vote.endsAt"
                    , tv."maxChoices" as "vote.maxChoices"
                    , tv."minChoices" as "vote.minChoices"
                    , tv."type" as "vote.type"
                    `;
                    groupBy += `,tv."authType", tv."createdAt", tv."delegationIsAllowed", tv."description", tv."endsAt", tv."maxChoices", tv."minChoices", tv."type", tv."autoClose" `;
                    voteResults = voteService.getAllVotesResults();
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
                    , COALESCE(te.count, 0) AS "events.count"
                    `;
                    groupBy += `,te."count" `;
                }
            }

            let categories = queryParams.categories;
            if (categories && !Array.isArray(categories)) {
                categories = [categories];
            }

            let where = ` t.visibility = '${Topic.VISIBILITY.public}'
                AND t.title IS NOT NULL
                AND t.status !='${Topic.STATUSES.draft}'
                AND t."deletedAt" IS NULL `;

            if (categories && categories.length) {
                where += ' AND t."categories" @> ARRAY[:categories]::VARCHAR(255)[] ';
            }

            if (!showModerated || showModerated === 'false') {
                where += 'AND (tr."moderatedAt" IS NULL OR tr."resolvedAt" IS NOT NULL OR tr."deletedAt" IS NOT NULL) ';
            } else {
                where += 'AND tr."moderatedAt" IS NOT NULL AND tr."resolvedAt" IS NULL AND tr."deletedAt" IS NULL ';
                returncolumns += `
                ,tr.id AS "report.id"
                ,tr."moderatedReasonType" AS "report.moderatedReasonType"
                ,tr."moderatedReasonText" AS "report.moderatedReasonText"
                `;
            }

            if (statuses && statuses.length) {
                where += ' AND t.status IN (:statuses)';
            }

            if (country) {
                where += ` AND t.country ILIKE :country `;
            }

            if (language) {
                where += ` AND t.language ILIKE :language `;
            }

            let sourcePartnerId = queryParams.sourcePartnerId;
            if (sourcePartnerId) {
                if (!Array.isArray(sourcePartnerId)) {
                    sourcePartnerId = [sourcePartnerId];
                }
                where += ' AND t."sourcePartnerId" IN (:partnerId)';
            }

            let title = queryParams.title || queryParams.search;
            if (title) {
                title = `%${title}%`;
                where += ` AND t.title ILIKE :title `;
            }

            // Raw SQL: paginated public topics without exposing private join tokens, with latest vote/ideation and window countTotal
            const query = `
                    SELECT
                        t.id,
                        t.title,
                        t.description,
                        t.status,
                        t.visibility,
                        t.hashtag,
                        t.categories,
                        t."endsAt",
                        t.contact,
                        t.country,
                        t.language,
                        t.intro,
                        t."imageUrl",
                        t."createdAt",
                        t."updatedAt",
                        t."sourcePartnerId",
                        t."sourcePartnerObjectId",
                        c.id as "creator.id",
                        c.name as "creator.name",
                        COALESCE(t."lastActivityAt", t."updatedAt") as "lastActivity",
                        c.company as "creator.company",
                        t."memberCount" as "members.users.count",
                        COALESCE(mgc.count, 0) as "members.groups.count",
                        CASE WHEN t.status = 'voting' THEN 1
                            WHEN t.status = 'inProgress' THEN 2
                            WHEN t.status = 'followUp' THEN 3
                        ELSE 4
                        END AS "order",
                        tv."voteId",
                        t."commentCount" AS "comments.count",
                        NULL AS "comments.lastCreatedAt",
                        ti."ideationId" as "ideationId",
                        ti."ideationId" as "ideation.id",
                        ti."ideaCount" as "ideation.ideas.count",
                        count(*) OVER()::integer AS "countTotal"
                        ${returncolumns}
                    FROM "Topics" t
                        LEFT JOIN "Users" c ON (c.id = t."creatorId")
                        LEFT JOIN "TopicReports" tr ON (tr."topicId" = t.id AND tr."resolvedById" IS NULL AND tr."deletedAt" IS NULL)
                        LEFT JOIN (
                            SELECT tmg."topicId", count(tmg."groupId")::integer AS "count"
                            FROM "TopicMemberGroups" tmg
                            JOIN "Groups" g
                                ON g.id = tmg."groupId"
                            WHERE tmg."deletedAt" IS NULL
                            AND g."deletedAt" IS NULL
                            GROUP BY tmg."topicId"
                        ) AS mgc ON (mgc."topicId" = t.id)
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
                        LEFT JOIN (
                            SELECT
                                ti."topicId",
                                ti."ideationId",
                                i."createdAt",
                                i."deadline",
                                i."creatorId",
                                COALESCE(id."ideaCount", 0) as "ideaCount"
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
                                COUNT("ideationId") as "ideaCount"
                                FROM "Ideas"
                                GROUP BY "ideationId"
                            ) id ON ti."ideationId" = id."ideationId"
                        ) AS ti ON (ti."topicId" = t.id)
                        ${join}
                    WHERE ${where}
                    GROUP BY t.id, tr.id, tr."moderatedReasonType", tr."moderatedReasonText", ti."ideationId", ti."ideaCount", c.id, mgc.count, tv."voteId"
                    ${groupBy}
                    ORDER BY "lastActivity" DESC
                    LIMIT :limit OFFSET :offset
                ;`;
            let topics;
            const topicsquery = db
                .query(
                    query,
                    {
                        replacements: {
                            partnerId: sourcePartnerId,
                            categories: categories,
                            statuses: statuses,
                            limit: limit,
                            title: title,
                            offset: offset,
                            country: country,
                            language: language
                        },
                        type: db.QueryTypes.SELECT,
                        raw: true,
                        nest: true
                    }
                );
            [topics, voteResults] = await Promise.all([topicsquery, voteResults]);
            if (!topics) {
                return null;
            }

            let countTotal = 0;
            if (topics && topics.length) {
                countTotal = topics[0].countTotal;
                topics.forEach(function (topic) {
                    topic.url = urlLib.getFe('/topics/:topicId', { topicId: topic.id });

                    delete topic.countTotal;

                    if (include && include.indexOf('vote') > -1 && topic.vote.id) {
                        const options = [];
                        if (topic.vote.options) {
                            topic.vote.options.forEach(function (voteOption) {
                                const o = {};
                                const optText = voteOption.split(':');
                                o.id = optText[0];
                                o.value = optText[1];
                                o.ideaId = optText[2];
                                if (voteResults && voteResults.length) {
                                    const result = voteResults.find(opt => opt.optionId === optText[0]);
                                    if (result) {
                                        o.voteCount = parseInt(result.voteCount, 10);
                                    }
                                    topic.vote.votersCount = voteResults[0].votersCount;
                                }
                                options.push(o);
                            });
                        }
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
                countTotal: countTotal,
                count: topics.length,
                rows: topics
            };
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

            await topic.save({ returning: true, transaction });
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
            readPublicTopic,
            readAuthTopic,
            duplicateTopic,
            countUserTopicsByStatus,
            updateTopicJoinToken,
            updateTopicJoinLevel,
            incrementCommentCount,
            getTopicSummary,
            activatePhase,
            getVotingSnapshot,
            listUserTopics,
            listPublicTopics,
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
