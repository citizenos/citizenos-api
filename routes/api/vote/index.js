'use strict';

module.exports = function (app) {
    const models = app.get('models');
    const TopicMemberUser = models.TopicMemberUser;
    const Topic = models.Topic;

    const loginCheck = app.get('middleware.loginCheck');
    const voteService = app.get('voteService');
    const topicService = app.get('topicService');

    /**
     * Create a Vote
     */
    app.post('/api/users/:userId/topics/:topicId/votes', loginCheck(['partner']), topicService.hasPermission(TopicMemberUser.LEVELS.admin, null, [Topic.STATUSES.draft, Topic.STATUSES.ideation, Topic.STATUSES.inProgress]), async function (req, res, next) {
        try {
            const topicId = req.params.topicId;
            const userId = req.user.userId;
            const voteData = {
                minChoices: req.body.minChoices,
                maxChoices: req.body.maxChoices,
                delegationIsAllowed: req.body.delegationIsAllowed,
                endsAt: req.body.endsAt,
                description: req.body.description,
                type: req.body.type,
                authType: req.body.authType,
                autoClose: req.body.autoClose,
                reminderTime: req.body.reminderTime
            };
            const voteOptions = req.body.options;
            const activityContext = {
                ip: req.ip,
                method: req.method,
                path: req.path
            };

            const vote = await voteService.createTopicVote(topicId, userId, voteData, voteOptions, activityContext);
            return res.created(vote.toJSON());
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
     * Read a Vote
     */
    app.get('/api/users/:userId/topics/:topicId/votes/:voteId', loginCheck(['partner']), topicService.hasPermission(TopicMemberUser.LEVELS.read, true), async function (req, res, next) {
        try {
            const voteInfo = await voteService.readTopicVote(
                req.params.topicId,
                req.params.voteId,
                req.user.userId,
                req.locals.topic
            );

            if (!voteInfo) {
                return res.notFound();
            }

            return res.ok(voteInfo);
        } catch (e) {
            next(e);
        }
    });

    /**
     * Update a Vote
     */
    app.put('/api/users/:userId/topics/:topicId/votes/:voteId', loginCheck(['partner']), topicService.hasPermission(TopicMemberUser.LEVELS.admin), async function (req, res, next) {
        try {
            const voteInfo = await voteService.updateTopicVote(
                req.params.topicId,
                req.params.voteId,
                req.body,
                req.user.userId,
                {
                    ip: req.ip,
                    method: req.method,
                    path: req.path
                }
            );

            return res.ok(voteInfo);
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
     * Read a public Topic's Vote
     */
    app.get('/api/topics/:topicId/votes/:voteId', topicService.hasVisibility(Topic.VISIBILITY.public), async function (req, res, next) {
        try {
            const voteInfo = await voteService.readPublicTopicVote(req.params.topicId, req.params.voteId);

            if (!voteInfo) {
                return res.notFound();
            }

            return res.ok(voteInfo);
        } catch (e) {
            next(e);
        }
    });
};
