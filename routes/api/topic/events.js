'use strict';

module.exports = function (app) {
    const loginCheck = app.get('middleware.loginCheck');
    const authTokenRestrictedUse = app.get('middleware.authTokenRestrictedUse');
    const topicService = app.get('topicService');

    const topicEventsCreate = async function (req, res, next) {
        try {
            const event = await topicService.createTopicEvent({
                topicId: req.params.topicId,
                subject: req.body.subject,
                text: req.body.text,
                userId: req.user && req.user.userId,
                ip: req.ip,
                methodPath: req.method + ' ' + req.path
            });

            return res.created(event);
        } catch (err) {
            return next(err);
        }
    };

    /** Create an Event **/
    app.post(
        '/api/users/:userId/topics/:topicId/events',
        loginCheck(['partner']),
        topicService.hasPermission(topicService.LEVELS.admin, null, [topicService.STATUSES.followUp]),
        topicEventsCreate
    );

    /** Update an Event */
    app.put(
        '/api/users/:userId/topics/:topicId/events/:eventId',
        loginCheck(['partner']),
        topicService.hasPermission(topicService.LEVELS.admin, null, [topicService.STATUSES.followUp]),
        async function (req, res, next) {
            try {
                const event = await topicService.updateTopicEvent({
                    topicId: req.params.topicId,
                    eventId: req.params.eventId,
                    subject: req.body.subject,
                    text: req.body.text,
                    userId: req.user.userId,
                    ip: req.ip,
                    methodPath: req.method + ' ' + req.path
                });

                return res.ok(event);
            } catch (err) {
                return next(err);
            }
        }
    );

    /**
     * Create an Event with a token issued to a 3rd party
     */
    app.post('/api/topics/:topicId/events', authTokenRestrictedUse, topicEventsCreate);

    const topicEventsList = async function (req, res, next) {
        try {
            const result = await topicService.listTopicEvents(req.params.topicId);

            return res.ok(result);
        } catch (err) {
            return next(err);
        }
    };

    /** List Events **/
    app.get(
        '/api/users/:userId/topics/:topicId/events',
        loginCheck(['partner']),
        topicService.hasPermission(topicService.LEVELS.read, true, [topicService.STATUSES.followUp, topicService.STATUSES.closed]),
        topicEventsList
    );

    /**
     * Read (List) public Topic Events
     */
    app.get(
        '/api/topics/:topicId/events',
        topicService.hasVisibility(topicService.VISIBILITY.public),
        topicEventsList
    );

    /**
     * Delete event
     */
    app.delete(
        '/api/users/:userId/topics/:topicId/events/:eventId',
        loginCheck(['partner']),
        topicService.hasPermission(topicService.LEVELS.admin, null, [topicService.STATUSES.followUp]),
        async function (req, res, next) {
            try {
                await topicService.deleteTopicEvent({
                    topicId: req.params.topicId,
                    eventId: req.params.eventId,
                    userId: req.user.userId,
                    ip: req.ip,
                    methodPath: req.method + ' ' + req.path
                });

                return res.ok();
            } catch (err) {
                return next(err);
            }
        }
    );
};
