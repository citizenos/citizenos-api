'use strict';

/**
 * Group invite endpoints
 */

module.exports = function (app) {
    const { hasGroupPermission: hasPermission } = app.get('accessService') || app.get('permissionsService');

    const loginCheck = app.get('middleware.loginCheck');
    const asyncMiddleware = app.get('middleware.asyncMiddleware');
    const rateLimiter = app.get('rateLimiter');

    const groupService = app.get('groupService');

    const buildActivityContext = (req) => ({
        ip: req.ip,
        method: req.method,
        path: req.path
    });

    /**
     * Invite new Members to the Group
     *
     * Does NOT add a Member automatically, but will send an invite, which has to accept in order to become a Member of the Group
     *
     * @see https://github.com/citizenos/citizenos-fe/issues/348
     */
    app.post('/api/users/:userId/groups/:groupId/invites/users', loginCheck(), hasPermission(groupService.LEVELS.admin, false, null), rateLimiter(50), asyncMiddleware(async function (req, res) {
        const result = await groupService.createUserInvites({
            groupId: req.params.groupId,
            userId: req.user.userId || req.user.id,
            members: req.body,
            activityContext: buildActivityContext(req)
        });

        return res.created(result);
    }));

    /**
     * Get all pending User invites for a Group
     *
     * @see https://github.com/citizenos/citizenos-fe/issues/348
     */
    app.get('/api/users/:userId/groups/:groupId/invites/users', loginCheck(), asyncMiddleware(async function (req, res) {
        const result = await groupService.listPendingInvites({
            groupId: req.params.groupId,
            userId: req.user.userId,
            offset: req.query.offset,
            limit: req.query.limit,
            search: req.query.search
        });

        return res.ok(result);
    }));

    /**
     * Get specific invite for a Group
     *
     * @see https://github.com/citizenos/citizenos-fe/issues/348
     */
    app.get(['/api/groups/:groupId/invites/users/:inviteId', '/api/users/:userId/groups/:groupId/invites/users/:inviteId'], asyncMiddleware(async function (req, res) {
        const result = await groupService.getInvite({
            groupId: req.params.groupId,
            inviteId: req.params.inviteId
        });

        if (result.statusCode) {
            return res.ok(result.invite, result.statusCode);
        }

        return res.ok(result.invite);
    }));

    app.put(['/api/groups/:groupId/invites/users/:inviteId', '/api/users/:userId/groups/:groupId/invites/users/:inviteId'], loginCheck(), hasPermission(groupService.LEVELS.admin), asyncMiddleware(async function (req, res) {
        await groupService.updateInviteLevel({
            groupId: req.params.groupId,
            inviteId: req.params.inviteId,
            level: req.body.level,
            userId: req.user.userId,
            activityContext: buildActivityContext(req)
        });

        return res.ok();
    }));

    /**
     * Delete Group invite
     *
     * @see https://github.com/citizenos/citizenos-fe/issues/348
     */
    app.delete(['/api/groups/:groupId/invites/users/:inviteId', '/api/users/:userId/groups/:groupId/invites/users/:inviteId'], loginCheck(), hasPermission(groupService.LEVELS.admin), asyncMiddleware(async function (req, res) {
        await groupService.deleteInvite({
            groupId: req.params.groupId,
            inviteId: req.params.inviteId
        });

        return res.ok();
    }));

    /**
     * Accept a group invite
     */
    app.post(['/api/users/:userId/groups/:groupId/invites/users/:inviteId/accept', '/api/groups/:groupId/invites/users/:inviteId/accept'], loginCheck(), asyncMiddleware(async function (req, res) {
        const result = await groupService.acceptInvite({
            groupId: req.params.groupId,
            inviteId: req.params.inviteId,
            userId: req.user.userId,
            activityContext: buildActivityContext(req)
        });

        if (result.created) {
            return res.created(result.member);
        }

        return res.ok(result.member);
    }));
};
