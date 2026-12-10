'use strict';

module.exports = function (app) {
    const loginCheck = app.get('middleware.loginCheck');
    const asyncMiddleware = app.get('middleware.asyncMiddleware');
    const topicService = app.get('topicService');

    const topicMentionsList = async function (req, res) {
        return res.ok();
    };

    /**
     * Read (List) Topic Mentions
     */
    app.get(
        '/api/users/:userId/topics/:topicId/mentions',
        loginCheck(['partner']),
        topicService.hasPermission(topicService.LEVELS.read, true),
        topicMentionsList
    );

    /**
     * Read (List) public Topic Mentions
     */
    app.get(
        '/api/topics/:topicId/mentions',
        topicService.hasVisibility(topicService.VISIBILITY.public),
        topicMentionsList
    );

    app.post('/api/users/:userId/topics/:topicId/favourite', loginCheck(['partner']), async function (req, res, next) {
        try {
            await topicService.addTopicFavourite({
                topicId: req.params.topicId,
                userId: req.user.userId
            });

            return res.ok();
        } catch (err) {
            return next(err);
        }
    });

    app.delete('/api/users/:userId/topics/:topicId/favourite', loginCheck(['partner']), async function (req, res, next) {
        try {
            await topicService.removeTopicFavourite({
                topicId: req.params.topicId,
                userId: req.user.userId
            });

            return res.ok();
        } catch (err) {
            return next(err);
        }
    });

    /**
     * Get User preferences LIST
     */
    app.get('/api/users/:userId/notificationsettings/topics', loginCheck(), async function (req, res, next) {
        try {
            const result = await topicService.listUserTopicNotificationSettings({
                userId: req.user.id,
                partnerId: req.user.partnerId,
                orderBy: req.query.orderBy,
                order: req.query.order,
                offset: req.query.offset,
                limit: req.query.limit,
                search: req.query.search
            });

            return res.ok(result);
        } catch (err) {
            return next(err);
        }
    });

    /**
     * Get User Topic preferences
     */
    app.get('/api/users/:userId/topics/:topicId/notificationsettings', loginCheck(), asyncMiddleware(async function (req, res) {
        const userSettings = await topicService.getUserTopicNotificationSettings({
            userId: req.user.id,
            topicId: req.params.topicId
        });

        return res.ok(userSettings);
    }));

    /**
     * Set User preferences
     */
    app.put(
        '/api/users/:userId/topics/:topicId/notificationsettings',
        loginCheck(),
        topicService.hasPermission(topicService.LEVELS.read, true),
        async function (req, res, next) {
            try {
                const userSettings = await topicService.upsertUserTopicNotificationSettings({
                    userId: req.user.id,
                    actorUserId: req.user.userId,
                    topicId: req.params.topicId,
                    settings: req.body,
                    ip: req.ip,
                    methodPath: req.method + ' ' + req.path
                });

                return res.ok(userSettings);
            } catch (err) {
                return next(err);
            }
        }
    );

    /**
     * Delete User Topic preferences
     */
    app.delete('/api/users/:userId/topics/:topicId/notificationsettings', loginCheck(), asyncMiddleware(async function (req, res) {
        await topicService.deleteUserTopicNotificationSettings({
            userId: req.user.id,
            actorUserId: req.user.userId,
            topicId: req.params.topicId,
            ip: req.ip,
            methodPath: req.method + ' ' + req.path
        });

        return res.ok();
    }));
};
