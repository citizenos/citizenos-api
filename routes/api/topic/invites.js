'use strict';

module.exports = function (app) {
    const loginCheck = app.get('middleware.loginCheck');
    const asyncMiddleware = app.get('middleware.asyncMiddleware');
    const speedLimiter = app.get('speedLimiter');
    const rateLimiter = app.get('rateLimiter');

    const topicService = app.get('topicService');

    const buildActivityContext = (req) => ({
        ip: req.ip,
        method: req.method,
        path: req.path
    });

    /**
     * Invite new Members to the Topic
     *
     * Does NOT add a Member automatically, but will send an invite, which has to accept in order to become a Member of the Topic
     *
     * @see /api/users/:userId/topics/:topicId/members/users "Auto accept" - Adds a Member to the Topic instantly and sends a notification to the User.
     */
    app.post('/api/users/:userId/topics/:topicId/invites/users', loginCheck(), topicService.hasPermission(topicService.LEVELS.admin, false, [topicService.STATUSES.draft, topicService.STATUSES.ideation, topicService.STATUSES.inProgress, topicService.STATUSES.voting, topicService.STATUSES.followUp]), rateLimiter(50, undefined, false), speedLimiter(1, false), asyncMiddleware(async function (req, res) {
        const result = await topicService.createTopicUserInvites({
            topicId: req.params.topicId,
            userId: req.user.userId,
            members: req.body,
            activityContext: buildActivityContext(req)
        });

        return res.created(result);
    }));

    app.get('/api/users/:userId/topics/:topicId/invites/users', loginCheck(), asyncMiddleware(async function (req, res) {
        const result = await topicService.listPendingTopicInvites({
            topicId: req.params.topicId,
            userId: req.user.userId,
            offset: req.query.offset,
            limit: req.query.limit,
            search: req.query.search,
            order: req.query.order,
            sortOrder: req.query.sortOrder
        });

        return res.ok(result);
    }));

    app.get(['/api/topics/:topicId/invites/users/:inviteId', '/api/users/:userId/topics/:topicId/invites/users/:inviteId'], asyncMiddleware(async function (req, res) {
        const result = await topicService.getTopicInvite({
            topicId: req.params.topicId,
            inviteId: req.params.inviteId
        });

        return res.ok(result.invite, result.statusCode);
    }));

    app.put(['/api/topics/:topicId/invites/users/:inviteId', '/api/users/:userId/topics/:topicId/invites/users/:inviteId'], loginCheck(), topicService.hasPermission(topicService.LEVELS.admin), asyncMiddleware(async function (req, res) {
        await topicService.updateTopicInviteLevel({
            topicId: req.params.topicId,
            inviteId: req.params.inviteId,
            level: req.body.level,
            userId: req.user.userId,
            activityContext: buildActivityContext(req)
        });

        return res.ok();
    }));

    app.delete(['/api/topics/:topicId/invites/users/:inviteId', '/api/users/:userId/topics/:topicId/invites/users/:inviteId'], loginCheck(), topicService.hasPermission(topicService.LEVELS.admin), asyncMiddleware(async function (req, res) {
        await topicService.deleteTopicInvite({
            topicId: req.params.topicId,
            inviteId: req.params.inviteId
        });

        return res.ok();
    }));

    app.post(['/api/users/:userId/topics/:topicId/invites/users/:inviteId/accept', '/api/topics/:topicId/invites/users/:inviteId/accept'], loginCheck(), asyncMiddleware(async function (req, res) {
        const result = await topicService.acceptTopicInvite({
            topicId: req.params.topicId,
            inviteId: req.params.inviteId,
            userId: req.user.userId,
            activityContext: buildActivityContext(req)
        });

        if (result.created) {
            return res.created(result.member);
        }

        return res.ok(result.member);
    }));

    /**
     * Get PUBLIC Topic information for given token.
     * Returns 404 for PRIVATE Topic even if it exists.
     */
    app.get('/api/topics/join/:token', asyncMiddleware(async function (req, res) {
        const topic = await topicService.getTopicByJoinToken({
            token: req.params.token,
            userId: req.user ? req.user.id : null
        });

        return res.ok(topic);
    }));

    /**
     * Join authenticated User to Topic with a given token.
     *
     * Allows sharing of private join urls for example in forums, on conference screen...
     */
    app.post('/api/topics/join/:token', loginCheck(['partner']), asyncMiddleware(async function (req, res) {
        const resObject = await topicService.joinTopicByToken({
            token: req.params.token,
            userId: req.user.userId,
            activityContext: buildActivityContext(req)
        });

        return res.ok(resObject);
    }));

    /**
     * Join authenticated User to public Topic without token.
     */
    app.post('/api/users/:userId/topics/:topicId/join', loginCheck(['partner']), asyncMiddleware(async function (req, res) {
        const resObject = await topicService.joinPublicTopic({
            topicId: req.params.topicId,
            userId: req.user.userId,
            activityContext: buildActivityContext(req)
        });

        return res.ok(resObject);
    }));
};
