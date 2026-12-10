'use strict';

/**
 * Group member CRUD endpoints
 */

module.exports = function (app) {
    const { hasGroupPermission: hasPermission } = app.get('accessService') || app.get('permissionsService');

    const loginCheck = app.get('middleware.loginCheck');
    const asyncMiddleware = app.get('middleware.asyncMiddleware');

    const groupService = app.get('groupService');

    /**
     * Get Group member Users
     */
    app.get('/api/groups/:groupId/members/users', asyncMiddleware(async function (req, res) {
        const result = await groupService.listPublicMemberUsers({
            groupId: req.params.groupId,
            offset: req.query.offset,
            limit: req.query.limit,
            search: req.query.search,
            order: req.query.order,
            sortOrder: req.query.sortOrder
        });

        return res.ok(result);
    }));

    app.get('/api/users/:userId/groups/:groupId/members/users', hasPermission(groupService.LEVELS.read, true, null), asyncMiddleware(async function (req, res) {
        const result = await groupService.listAuthMemberUsers({
            groupId: req.params.groupId,
            isAdmin: req.locals?.group?.level === groupService.LEVELS.admin,
            offset: req.query.offset,
            limit: req.query.limit,
            search: req.query.search,
            orderBy: req.query.orderBy,
            order: req.query.order,
            include: req.query.include
        });

        return res.ok(result);
    }));

    /**
     * Update membership information
     */
    app.put('/api/users/:userId/groups/:groupId/members/users/:memberId', loginCheck(['partner']), hasPermission(groupService.LEVELS.admin, null, null), asyncMiddleware(async function (req, res) {
        const { groupId, memberId } = req.params;
        await groupService.updateMemberLevel(groupId, memberId, req.body.level, req.user.userId, req.ip);

        return res.ok();
    }));

    /**
     * Delete membership information
     */
    app.delete('/api/users/:userId/groups/:groupId/members/users/:memberId', loginCheck(['partner']), hasPermission(groupService.LEVELS.admin, null, true), asyncMiddleware(async function (req, res) {
        const { groupId, memberId } = req.params;
        await groupService.removeMember(groupId, memberId, req.user.userId, req.ip);

        return res.ok();
    }));
};
