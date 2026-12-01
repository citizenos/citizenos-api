'use strict';

module.exports = function (app) {
    const models = app.get('models');
    const TopicMemberUser = models.TopicMemberUser;
    const Topic = models.Topic;
    const Vote = models.Vote;

    const logger = app.get('logger');
    const loginCheck = app.get('middleware.loginCheck');
    const authTokenRestrictedUse = app.get('middleware.authTokenRestrictedUse');
    const voteService = app.get('voteService');
    const topicService = app.get('topicService');

    /**
     * Vote (Authenticated)
     */
    app.post('/api/users/:userId/topics/:topicId/votes/:voteId', loginCheck(['partner']), topicService.hasPermission(TopicMemberUser.LEVELS.read, true, [Topic.STATUSES.voting]), async function (req, res, next) {
        try {
            const vote = await voteService.handleTopicVotePreconditions(req, res);
            if (!vote || res.headersSent) return;
            if (vote.authType === Vote.AUTH_TYPES.soft) {
                return voteService.handleTopicVoteSoft(vote, req, res, next);
            }
            await voteService.handleTopicVoteHard(vote, req, res);
        } catch (err) {
            return next(err);
        }
    });

    /**
     * Sign a Vote (Authenticated)
     */
    app.post('/api/users/:userId/topics/:topicId/votes/:voteId/sign', loginCheck(['partner']), topicService.hasPermission(TopicMemberUser.LEVELS.read, true, [Topic.STATUSES.voting]), voteService.handleTopicVoteSign);

    /**
     * Get Vote signing status (Authenticated)
     */
    app.get('/api/users/:userId/topics/:topicId/votes/:voteId/status', loginCheck(['partner']), topicService.hasPermission(TopicMemberUser.LEVELS.read, true, [Topic.STATUSES.voting]), voteService.handleTopicVoteStatus);

    /**
     * Vote (Un-authenticated)
     */
    app.post('/api/topics/:topicId/votes/:voteId', async function (req, res, next) {
        try {
            const topic = await Topic.findOne({
                where: { id: req.params.topicId },
                attributes: ['id', 'visibility', 'status']
            });
            if (!topic || topic.visibility !== Topic.VISIBILITY.public) {
                return res.unauthorised();
            }
            if (topic.status !== Topic.STATUSES.voting) {
                return res.forbidden('Voting is not allowed in current topic status.');
            }

            const vote = await voteService.handleTopicVotePreconditions(req, res);
            if (!vote || res.headersSent) return;

            if (vote.authType === Vote.AUTH_TYPES.soft) {
                logger.warn('Un-authenticated Voting is not supported for Votes with authType === soft.');

                return res.badRequest('Un-authenticated Voting is not supported for Votes with authType === soft.');
            } else {
                await voteService.handleTopicVoteHard(vote, req, res);
            }
        } catch (e) {
            next(e);
        }
    });

    /**
     * Sign a Vote (Un-authenticated)
     */
    app.post('/api/topics/:topicId/votes/:voteId/sign', voteService.handleTopicVoteSign);

    /**
     * Get Vote signing status (Un-authenticated)
     */
    app.get('/api/topics/:topicId/votes/:voteId/status', voteService.handleTopicVoteStatus);

    /**
     * Download User's vote BDOC container
     */
    app.get(['/api/users/:userId/topics/:topicId/votes/:voteId/downloads/bdocs/user', '/api/topics/:topicId/votes/:voteId/downloads/bdocs/user'], authTokenRestrictedUse, async function (req, res, next) {
        const voteId = req.params.voteId;
        const downloadTokenData = req.locals.tokenDecoded;
        const userId = downloadTokenData.userId;

        try {
            const voteUserContainer = await voteService.getUserVoteContainer(voteId, userId);

            if (!voteUserContainer) {
                return res.notFound();
            }

            res.set('Content-disposition', 'attachment; filename=vote.bdoc');
            res.set('Content-type', 'application/vnd.etsi.asic-e+zip');

            return res.send(voteUserContainer.container);
        } catch (err) {
            return next(err);
        }
    });

    /**
     * Download final vote BDOC / ZIP containers
     */
    app.get('/api/users/:userId/topics/:topicId/votes/:voteId/downloads/bdocs/final', authTokenRestrictedUse, voteService.topicDownloadBdocFinal);
    app.get('/api/users/:userId/topics/:topicId/votes/:voteId/downloads/zip/final', authTokenRestrictedUse, voteService.topicDownloadZipFinal);

    app.get('/api/topics/:topicId/votes/:voteId/downloads/bdocs/final', authTokenRestrictedUse, voteService.topicDownloadBdocFinal);
    app.get('/api/topics/:topicId/votes/:voteId/downloads/zip/final', authTokenRestrictedUse, voteService.topicDownloadZipFinal);
};
