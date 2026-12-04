'use strict';

module.exports = function (app) {
    const models = app.get('models');
    const db = models.sequelize;
    const Topic = models.Topic;
    const TopicMemberUser = models.TopicMemberUser;
    const TopicFavourite = models.TopicFavourite;
    const UserNotificationSettings = models.UserNotificationSettings;

    const cosActivities = app.get('cosActivities');
    const loginCheck = app.get('middleware.loginCheck');
    const asyncMiddleware = app.get('middleware.asyncMiddleware');
    const topicService = app.get('topicService');

    const topicMentionsList = async function (req, res) {
        return res.ok();
    };

    /**
     * Read (List) Topic Mentions
     */
    app.get('/api/users/:userId/topics/:topicId/mentions', loginCheck(['partner']), topicService.hasPermission(TopicMemberUser.LEVELS.read, true), topicMentionsList);

    /**
     * Read (List) public Topic Mentions
     */
    app.get('/api/topics/:topicId/mentions', topicService.hasVisibility(Topic.VISIBILITY.public), topicMentionsList);

    app.post('/api/users/:userId/topics/:topicId/favourite', loginCheck(['partner']), async function (req, res, next) {
        const userId = req.user.userId;
        const topicId = req.params.topicId;

        try {
            await db
                .transaction(async function (t) {
                    await TopicFavourite.findOrCreate({
                        where: {
                            topicId: topicId,
                            userId: userId
                        },
                        transaction: t
                    });

                    t.afterCommit(() => {
                        return res.ok();
                    });
                });
        } catch (err) {
            return next(err);
        }
    });

    app.delete('/api/users/:userId/topics/:topicId/favourite', loginCheck(['partner']), async function (req, res, next) {
        const userId = req.user.userId;
        const topicId = req.params.topicId;

        try {
            const topicFavourite = await TopicFavourite.findOne({
                where: {
                    userId: userId,
                    topicId: topicId
                }
            });

            if (topicFavourite) {
                await db
                    .transaction(async function (t) {
                        await TopicFavourite.destroy({
                            where: {
                                userId: userId,
                                topicId: topicId
                            },
                            transaction: t
                        });

                        t.afterCommit(() => {
                            return res.ok();
                        });
                    });
            } else {
                return res.ok();
            }
        } catch (err) {
            return next(err);
        }
    });

    /**
     * Get User preferences LIST
     */
    app.get('/api/users/:userId/notificationsettings/topics', loginCheck(), async function (req, res, next) {
        try {
            const order = req.query.orderBy;
            let sortOrder = req.query.order || 'ASC';

            if (sortOrder && ['asc', 'desc'].indexOf(sortOrder.toLowerCase()) === -1) {
                sortOrder = 'ASC';
            }
            let sortSql = ` ORDER BY `;
            if (order) {
                switch (order) {
                    case 'title':
                        sortSql += ` t.title ${sortOrder} `;
                        break;
                    default:
                        sortSql += ` t.title ASC `;
                }
            } else {
                sortSql = ``;
            }
            const limitDefault = 10;
            const limitMax = 100;
            const offset = parseInt(req.query.offset, 10) ? parseInt(req.query.offset, 10) : 0;
            let limit = parseInt(req.query.limit, 10) ? parseInt(req.query.limit, 10) : limitDefault;
            if (limit > limitMax) limit = limitMax;
            if (limit < 1) limit = limitDefault;
            const partnerId = req.user.partnerId;

            let title = req.query.search;
            let where = `t."deletedAt" IS NULL
                        AND t.title IS NOT NULL
                        AND COALESCE(tmup.level, tmgp.level, 'none')::"enum_TopicMemberUsers_level" > 'none' `;
            if (title) {
                title = `%${req.query.search}%`;
                where += ` AND t.title ILIKE :title `;
            }

            if (partnerId) {
                where += ` AND t."sourcePartnerId" = :partnerId `;
            }

            // Raw SQL: aggregates direct and group topic permissions alongside notification settings and window count
            const query = `
                    SELECT
                         t.id AS "topicId",
                         t.title,
                         t."sourcePartnerId",
                         t."sourcePartnerObjectId",
                         usn."allowNotifications",
                         usn."preferences",
                         count(*) OVER()::integer AS "countTotal"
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
                    LEFT JOIN "UserNotificationSettings" usn ON usn."userId" = :userId AND usn."topicId" = t.id
                    WHERE ${where}
                    ${sortSql}
                    LIMIT :limit
                    OFFSET :offset
                ;`;
            const userSettings = await db
                .query(
                    query,
                    {
                        replacements: {
                            userId: req.user.id,
                            title: title,
                            partnerId,
                            offset,
                            limit
                        },
                        type: db.QueryTypes.SELECT,
                        raw: true,
                        nest: true
                    }
                );
            let result = {
                count: 0,
                rows: []
            };
            if (userSettings.length) {
                result = {
                    count: userSettings[0].countTotal,
                    rows: userSettings
                };
            }

            return res.ok(result);
        } catch (err) {
            return next(err);
        }
    });

    /**
     * Get User Topic preferences
     */
    app.get('/api/users/:userId/topics/:topicId/notificationsettings', loginCheck(), asyncMiddleware(async function (req, res) {
        const userSettings = await UserNotificationSettings.findOne({
            where: {
                userId: req.user.id,
                topicId: req.params.topicId
            }
        });

        return res.ok(userSettings || {});
    }));

    /**
     * Set User preferences
     */
    app.put('/api/users/:userId/topics/:topicId/notificationsettings', loginCheck(), topicService.hasPermission(TopicMemberUser.LEVELS.read, true), async function (req, res, next) {
        const settings = req.body;
        const allowedFields = ['topicId', 'allowNotifications', 'preferences'];
        const finalSettings = {};
        const topicId = req.params.topicId;
        const userId = req.user.id;

        Object.keys(settings).forEach((key) => {
            if (allowedFields.indexOf(key) > -1) finalSettings[key] = settings[key];
        });
        finalSettings.userId = userId;
        finalSettings.topicId = topicId;
        try {
            await db
                .transaction(async function (t) {
                    const topic = await topicService.getById(topicId);
                    if (!topic) {
                        return res.notFound();
                    }

                    if (topic.visibility === Topic.VISIBILITY.public && topic.status !== Topic.STATUSES.draft) {
                        await topicService.addUserAsMember(userId, topicId, t);
                    }

                    let userSettings = await UserNotificationSettings.findOne({
                        where: {
                            userId,
                            topicId
                        }
                    });
                    if (!userSettings) {
                        const savedSettings = await UserNotificationSettings.create(
                            finalSettings,
                            {
                                transaction: t
                            }
                        );
                        await cosActivities
                            .createActivity(savedSettings, topic, {
                                type: 'User',
                                id: req.user.userId,
                                ip: req.ip
                            }, req.method + ' ' + req.path, t);
                        userSettings = savedSettings;
                    } else {
                        userSettings.set(finalSettings);

                        await cosActivities
                            .updateActivity(userSettings, topic, {
                                type: 'User',
                                id: req.user.userId,
                                ip: req.ip
                            }, req.method + ' ' + req.path, t);

                        await userSettings.save({ transaction: t });
                    }
                    t.afterCommit(() => {
                        return res.ok(userSettings);
                    });
                });
        } catch (err) {
            return next(err);
        }
    });

    /**
     * Delete User Topic preferences
     */
    app.delete('/api/users/:userId/topics/:topicId/notificationsettings', loginCheck(), asyncMiddleware(async function (req, res) {
        const topicPromise = topicService.getById(req.params.topicId);
        const userSettingsPromise = UserNotificationSettings.findOne({
            where: {
                userId: req.user.id,
                topicId: req.params.topicId
            }
        });
        const [userSettings, topic] = await Promise.all([userSettingsPromise, topicPromise]);

        await UserNotificationSettings.destroy({
            where: {
                userId: req.user.id,
                topicId: req.params.topicId
            },
            force: true
        });
        if (userSettings && topic) {
            await cosActivities.deleteActivity(userSettings, topic, {
                type: 'User',
                id: req.user.userId,
                ip: req.ip
            }, req.method + ' ' + req.path);
        }

        return res.ok();
    }));
};
