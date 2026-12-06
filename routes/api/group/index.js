'use strict';

/**
 * Group core CRUD + join + favourites + topic-membership requests + topic-member list
 */

module.exports = function (app) {
    const cosUpload = app.get('cosUpload');
    const urlLib = app.get('urlLib');
    const groupService = app.get('groupService');
    const groupTopicsQuery = app.get('groupTopicsQuery');
    const { hasGroupPermission: hasPermission } = app.get('accessService') || app.get('permissionsService');
    const authTokenRestrictedUse = app.get('middleware.authTokenRestrictedUse');

    const loginCheck = app.get('middleware.loginCheck');
    const asyncMiddleware = app.get('middleware.asyncMiddleware');

    const buildActivityContext = (req) => ({
        ip: req.ip,
        method: req.method,
        path: req.path
    });

    /**
     * Create a new Group
     */
    app.post('/api/users/:userId/groups', loginCheck(['partner']), asyncMiddleware(async function (req, res) {
        const resObject = await groupService.createWithJoin(req.body, req.user.userId, req.ip);

        return res.created(resObject);
    }));

    app.post('/api/users/:userId/groups/:groupId/upload', loginCheck(['partner']), hasPermission(groupService.LEVELS.admin, null, null), asyncMiddleware(async function (req, res) {
        const groupId = req.params.groupId;
        const imageUrl = await groupService.uploadGroupImage({
            groupId,
            uploadFile: () => cosUpload.upload(req, 'groups', groupId)
        });

        return res.created(imageUrl);
    }));

    /**
     * Read a Group
     */
    app.get('/api/groups/:groupId', asyncMiddleware(async function (req, res) {
        const group = await groupService.getByIdPublic(req.params.groupId, req.user?.userId);
        if (!group) return res.notFound();
        return res.ok(group);
    }));

    app.get('/api/users/:userId/groups/:groupId', hasPermission(groupService.LEVELS.read, true, null), asyncMiddleware(async function (req, res) {
        const group = await groupService.getById(req.params.groupId, req.user.userId);
        if (!group) return res.notFound();
        return res.ok(group);
    }));

    /**
     * Update Group info
     */
    app.put('/api/users/:userId/groups/:groupId', loginCheck(['partner']), hasPermission(groupService.LEVELS.admin, null, null), asyncMiddleware(async function (req, res) {
        const groupUpdated = await groupService.updateWithDetails({
            groupId: req.params.groupId,
            body: req.body,
            userId: req.user.userId,
            ip: req.ip
        });

        return res.ok(groupUpdated);
    }));

    /**
     * Delete Group
     */
    app.delete('/api/users/:userId/groups/:groupId', loginCheck(['partner']), hasPermission(groupService.LEVELS.admin, null, null), asyncMiddleware(async function (req, res) {
        await groupService.deleteById({
            groupId: req.params.groupId,
            actorId: req.user.userId,
            actorIp: req.ip
        });

        return res.ok();
    }));

    /**
     * Get all Groups User belongs to
     */
    app.get('/api/users/:userId/groups', loginCheck(['partner']), asyncMiddleware(async function (req, res) {
        const limitMax = 100;
        const limitDefault = 26;
        const userId = req.user.id;
        const creatorId = req.query.creatorId;

        if (creatorId && creatorId !== userId) {
            return res.badRequest('No rights!');
        }

        let limit = req.query.limit || limitDefault;
        if (limit > limitMax) limit = limitDefault;

        let include = req.query.include;
        if (include && !Array.isArray(include)) include = [include];

        const results = await groupService.list(userId, {
            include,
            visibility: req.query.visibility,
            search: req.query.search,
            creatorId,
            favourite: req.query.favourite,
            country: req.query.country,
            language: req.query.language,
            orderBy: req.query.orderBy,
            order: req.query.order,
            offset: req.query.offset || 0,
            limit
        });

        return res.ok(results);
    }));

    /**
     * Update (regenerate) Group join token (GroupJoin) with a level
     */
    app.put('/api/users/:userId/groups/:groupId/join', loginCheck(), hasPermission(groupService.LEVELS.admin, null, null), asyncMiddleware(async function (req, res) {
        const groupJoin = await groupService.regenerateJoinToken({
            groupId: req.params.groupId,
            level: req.body.level,
            userId: req.user.userId,
            activityContext: buildActivityContext(req)
        });

        return res.ok(groupJoin);
    }));

    /**
     * Update level of an existing token WITHOUT regenerating the token
     */
    app.put('/api/users/:userId/groups/:groupId/join/:token', loginCheck(), hasPermission(groupService.LEVELS.admin, null, null), asyncMiddleware(async function (req, res) {
        const groupJoin = await groupService.updateJoinTokenLevel({
            groupId: req.params.groupId,
            token: req.params.token,
            level: req.body.level,
            userId: req.user.userId,
            activityContext: buildActivityContext(req)
        });

        return res.ok(groupJoin);
    }));

    app.get('/api/groups/join/:token', asyncMiddleware(async (req, res) => {
        const group = await groupService.getGroupByJoinToken({ token: req.params.token });

        return res.ok(group);
    }));

    /**
     * Join authenticated User to Group with a given token.
     */
    app.post('/api/groups/join/:token', loginCheck(), asyncMiddleware(async function (req, res) {
        const resObject = await groupService.joinByToken({
            token: req.params.token,
            userId: req.user.userId,
            activityContext: buildActivityContext(req)
        });

        return res.ok(resObject);
    }));

    /**
     * Join authenticated User to public Group without token.
     */
    app.post('/api/users/:userId/groups/:groupId/join', loginCheck(), asyncMiddleware(async function (req, res) {
        const resObject = await groupService.joinPublic({
            groupId: req.params.groupId,
            userId: req.user.userId,
            activityContext: buildActivityContext(req)
        });

        return res.ok(resObject);
    }));

    /**
     * Get Group member Topics
     */
    app.get('/api/groups/:groupId/members/topics', asyncMiddleware(async function (req, res) {
        const result = await groupTopicsQuery.listGroupMemberTopics({
            groupId: req.params.groupId,
            userId: req.user?.userId || null,
            visibility: groupService.VISIBILITY.public,
            query: req.query
        });

        return res.ok(result);
    }));

    app.get('/api/users/:userId/groups/:groupId/members/topics', hasPermission(groupService.LEVELS.read, true, null), asyncMiddleware(async function (req, res) {
        const result = await groupTopicsQuery.listGroupMemberTopics({
            groupId: req.params.groupId,
            userId: req.user?.userId || null,
            visibility: req.query.visibility,
            query: req.query
        });

        return res.ok(result);
    }));

    /**
     * Group list
     */
    app.get('/api/groups', asyncMiddleware(async (req, res) => {
        const result = await groupService.listPublic({
            userId: req.user?.userId,
            country: req.query.country,
            language: req.query.language,
            orderBy: req.query.orderBy,
            order: req.query.order,
            offset: req.query.offset,
            limit: req.query.limit,
            name: req.query.name,
            sourcePartnerId: req.query.sourcePartnerId,
            favourite: req.query.favourite
        });

        return res.ok(result);
    }));

    app.post('/api/users/:userId/groups/:groupId/favourite', loginCheck(['partner']), asyncMiddleware(async function (req, res) {
        await groupService.addFavourite({
            groupId: req.params.groupId,
            userId: req.user.userId
        });

        return res.ok();
    }));

    app.delete('/api/users/:userId/groups/:groupId/favourite', loginCheck(['partner']), asyncMiddleware(async function (req, res) {
        await groupService.removeFavourite({
            groupId: req.params.groupId,
            userId: req.user.userId
        });

        return res.ok();
    }));

    app.post('/api/users/:userId/groups/:groupId/requests/topics', loginCheck(['partner']), asyncMiddleware(async (req, res) => {
        const result = await groupService.createTopicRequests({
            groupId: req.params.groupId,
            userId: req.user.userId,
            topics: req.body,
            activityContext: buildActivityContext(req)
        });

        return res.created(result);
    }));

    /* List topic requests*/
    app.get('/api/users/:userId/groups/:groupId/requests/topics', loginCheck(['partner']), hasPermission(groupService.LEVELS.admin, null, null), asyncMiddleware(async (req, res) => {
        const results = await groupService.listTopicRequests({
            groupId: req.params.groupId
        });

        return res.ok(results);
    }));

    /* Get topic request*/
    app.get('/api/users/:userId/groups/:groupId/requests/topics/:requestId', loginCheck(['partner']), asyncMiddleware(async (req, res) => {
        const request = await groupService.getTopicRequest({
            groupId: req.params.groupId,
            requestId: req.params.requestId,
            userId: req.user.id
        });

        return res.ok(request);
    }));

    /* Update topic request*/
    app.put('/api/users/:userId/groups/:groupId/requests/topics/:requestId', loginCheck(['partner']), asyncMiddleware(async (req, res) => {
        const request = await groupService.updateTopicRequest({
            groupId: req.params.groupId,
            requestId: req.params.requestId,
            level: req.body.level,
            userId: req.user.id
        });

        return res.ok(request);
    }));

    /* Delete topic request*/
    app.delete('/api/users/:userId/groups/:groupId/requests/topics/:requestId', loginCheck(['partner']), asyncMiddleware(async (req, res) => {
        await groupService.deleteTopicRequest({
            groupId: req.params.groupId,
            requestId: req.params.requestId,
            userId: req.user.id
        });

        return res.ok();
    }));

    /* Accept request */
    app.get('/api/users/:userId/groups/:groupId/requests/topics/:requestId/accept', authTokenRestrictedUse, asyncMiddleware(async (req, res) => {
        const request = await groupService.acceptTopicRequest({
            groupId: req.params.groupId,
            requestId: req.params.requestId,
            userId: req.locals?.tokenDecoded ? req.locals.tokenDecoded.userId : req.user?.id,
            activityContext: buildActivityContext(req)
        });

        return res.redirect(urlLib.getFe('/groups/:groupId/requests/topics/:requestId/accept', { groupId: request.groupId, requestId: request.id }));
    }));

    app.post('/api/users/:userId/groups/:groupId/requests/topics/:requestId/accept', loginCheck(['partner']), hasPermission(groupService.LEVELS.admin, null, null), asyncMiddleware(async (req, res) => {
        await groupService.acceptTopicRequest({
            groupId: req.params.groupId,
            requestId: req.params.requestId,
            userId: req.locals?.tokenDecoded ? req.locals.tokenDecoded.userId : req.user?.id,
            activityContext: buildActivityContext(req)
        });

        return res.ok();
    }));

    /* Reject request */
    app.get('/api/users/:userId/groups/:groupId/requests/topics/:requestId/reject', authTokenRestrictedUse, asyncMiddleware(async (req, res) => {
        const request = await groupService.rejectTopicRequest({
            groupId: req.params.groupId,
            requestId: req.params.requestId,
            userId: req.locals?.tokenDecoded ? req.locals.tokenDecoded.userId : req.user?.id,
            activityContext: buildActivityContext(req)
        });

        return res.redirect(urlLib.getFe('/groups/:groupId/requests/topics/:requestId/reject', { groupId: request.groupId, requestId: request.id }));
    }));

    app.post('/api/users/:userId/groups/:groupId/requests/topics/:requestId/reject', loginCheck(['partner']), hasPermission(groupService.LEVELS.admin, null, null), asyncMiddleware(async (req, res) => {
        await groupService.rejectTopicRequest({
            groupId: req.params.groupId,
            requestId: req.params.requestId,
            userId: req.locals?.tokenDecoded ? req.locals.tokenDecoded.userId : req.user?.id,
            activityContext: buildActivityContext(req)
        });

        return res.ok();
    }));

    return {
        hasPermission: hasPermission
    };
};
