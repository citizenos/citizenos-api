'use strict';

module.exports = function (app) {
    const loginCheck = app.get('middleware.loginCheck');
    const asyncMiddleware = app.get('middleware.asyncMiddleware');
    const topicService = app.get('topicService');

    const buildActivityContext = (req) => ({
        ip: req.ip,
        method: req.method,
        path: req.path
    });

    /**
     * Get all members of the Topic
     */
    app.get('/api/users/:userId/topics/:topicId/members', loginCheck(['partner']), topicService.hasPermission(topicService.LEVELS.read), asyncMiddleware(async function (req, res) {
        const showExtraUserInfo = req.user?.moderator;
        const response = await topicService.getAllTopicMembers(req.params.topicId, req.user.userId, showExtraUserInfo);

        return res.ok(response);
    }));

    /**
     * Get all member Users of the Topic
     */
    app.get('/api/topics/:topicId/members/users', asyncMiddleware(async function (req, res) {
        const result = await topicService.listTopicMemberUsers({
            topicId: req.params.topicId,
            userId: req.user?.userId || null,
            isModerator: Boolean(req.user?.moderator),
            requirePublic: true,
            offset: req.query.offset,
            limit: req.query.limit,
            search: req.query.search,
            orderBy: req.query.orderBy,
            order: req.query.order
        });

        return res.ok(result);
    }));

    app.get('/api/users/:userId/topics/:topicId/members/users', loginCheck(['partner']), topicService.isModerator(), topicService.hasPermission(topicService.LEVELS.read, true), asyncMiddleware(async function (req, res) {
        const result = await topicService.listTopicMemberUsers({
            topicId: req.params.topicId,
            userId: req.user?.userId || null,
            isModerator: Boolean(req.user?.moderator),
            requirePublic: false,
            offset: req.query.offset,
            limit: req.query.limit,
            search: req.query.search,
            orderBy: req.query.orderBy,
            order: req.query.order
        });

        return res.ok(result);
    }));

    /**
     * Get all member Groups of the Topic
     */
    app.get('/api/topics/:topicId/members/groups', asyncMiddleware(async function (req, res) {
        const result = await topicService.listPublicTopicMemberGroups({
            topicId: req.params.topicId,
            userId: req.user?.id ? req.user.userId : null,
            offset: req.query.offset,
            limit: req.query.limit,
            search: req.query.search,
            order: req.query.order,
            sortOrder: req.query.sortOrder
        });

        return res.ok(result);
    }));

    app.get('/api/users/:userId/topics/:topicId/members/groups', loginCheck(['partner']), topicService.hasPermission(topicService.LEVELS.read, true), asyncMiddleware(async function (req, res) {
        const result = await topicService.listAuthTopicMemberGroups({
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

    /**
     * Create new member Groups to a Topic
     */
    app.post('/api/users/:userId/topics/:topicId/members/groups', loginCheck(['partner']), topicService.hasPermission(topicService.LEVELS.admin, null, [topicService.STATUSES.draft, topicService.STATUSES.ideation, topicService.STATUSES.inProgress, topicService.STATUSES.voting, topicService.STATUSES.followUp]), asyncMiddleware(async function (req, res) {
        await topicService.addTopicMemberGroups({
            topicId: req.params.topicId,
            userId: req.user.userId,
            members: req.body,
            activityContext: buildActivityContext(req)
        });

        return res.created();
    }));

    /**
     * Update User membership information
     */
    app.put('/api/users/:userId/topics/:topicId/members/users/:memberId', loginCheck(['partner']), topicService.hasPermission(topicService.LEVELS.admin, null, [topicService.STATUSES.draft, topicService.STATUSES.ideation, topicService.STATUSES.inProgress, topicService.STATUSES.voting, topicService.STATUSES.followUp]), asyncMiddleware(async function (req, res) {
        await topicService.updateTopicMemberUser({
            topicId: req.params.topicId,
            memberId: req.params.memberId,
            level: req.body.level,
            userId: req.user.userId,
            activityContext: buildActivityContext(req)
        });

        return res.ok();
    }));

    /**
     * Update Group membership information
     */
    app.put('/api/users/:userId/topics/:topicId/members/groups/:memberId', loginCheck(['partner']), topicService.hasPermission(topicService.LEVELS.admin, null, [topicService.STATUSES.draft, topicService.STATUSES.ideation, topicService.STATUSES.inProgress, topicService.STATUSES.voting, topicService.STATUSES.followUp]), asyncMiddleware(async function (req, res) {
        await topicService.updateTopicMemberGroup({
            topicId: req.params.topicId,
            memberId: req.params.memberId,
            level: req.body.level,
            userId: req.user.userId,
            activityContext: buildActivityContext(req)
        });

        return res.ok();
    }));

    /**
     * Delete User membership information
     */
    app.delete('/api/users/:userId/topics/:topicId/members/users/:memberId', loginCheck(['partner']), topicService.hasPermission(topicService.LEVELS.admin, null, null, true), asyncMiddleware(async function (req, res) {
        await topicService.removeTopicMemberUser({
            topicId: req.params.topicId,
            memberId: req.params.memberId,
            userId: req.user.userId,
            activityContext: buildActivityContext(req)
        });

        return res.ok();
    }));

    /**
     * Delete Group membership information
     */
    app.delete('/api/users/:userId/topics/:topicId/members/groups/:memberId', loginCheck(['partner']), topicService.hasPermission(topicService.LEVELS.admin), asyncMiddleware(async function (req, res) {
        await topicService.removeTopicMemberGroup({
            topicId: req.params.topicId,
            memberId: req.params.memberId,
            userId: req.user.userId,
            activityContext: buildActivityContext(req)
        });

        return res.ok();
    }));
};
