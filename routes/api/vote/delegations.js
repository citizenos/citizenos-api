'use strict';

module.exports = function (app) {
    const models = app.get('models');
    const TopicMemberUser = models.TopicMemberUser;
    const Topic = models.Topic;

    const loginCheck = app.get('middleware.loginCheck');
    const voteService = app.get('voteService');
    const topicService = app.get('topicService');

    /**
     * Delegate a Vote
     */
    app.post('/api/users/:userId/topics/:topicId/votes/:voteId/delegations', loginCheck(['partner']), topicService.hasPermission(TopicMemberUser.LEVELS.read, null, [Topic.STATUSES.voting]), async function (req, res, next) {
        try {
            const topicId = req.params.topicId;
            const voteId = req.params.voteId;
            const toUserId = req.body.userId;
            const byUserId = req.user.userId;
            const partnerId = req.user.partnerId;
            const activityContext = {
                ip: req.ip,
                method: req.method,
                path: req.path
            };

            await voteService.createDelegation(topicId, voteId, byUserId, toUserId, partnerId, activityContext);
            return res.ok();
        } catch (e) {
            if (e.validationError) {
                return res.badRequest(e.message, e.code);
            }
            if (e.status === 404) {
                return res.notFound();
            }
            next(e);
        }
    });

    /**
     * Delete Vote delegation
     */
    app.delete('/api/users/:userId/topics/:topicId/votes/:voteId/delegations', loginCheck(['partner']), topicService.hasPermission(TopicMemberUser.LEVELS.read, null, [Topic.STATUSES.voting]), async function (req, res, next) {
        try {
            const topicId = req.params.topicId;
            const voteId = req.params.voteId;
            const userId = req.user.userId;
            const activityContext = {
                ip: req.ip,
                method: req.method,
                path: req.path
            };

            await voteService.deleteDelegation(topicId, voteId, userId, activityContext);
            return res.ok();
        } catch (e) {
            if (e.validationError) {
                return res.badRequest(e.message, e.code);
            }
            if (e.status === 404) {
                return res.notFound(e.message, e.code);
            }
            next(e);
        }
    });
};
