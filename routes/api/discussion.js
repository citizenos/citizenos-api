'use strict';

/**
 * Discussion API-s
 */

module.exports = function (app) {
    const loginCheck = app.get('middleware.loginCheck');
    const authTokenRestrictedUse = app.get('middleware.authTokenRestrictedUse');

    const topicService = app.get('topicService');
    const discussionService = app.get('discussionService');

    const createCommentHandlers = require('./lib/commentsHandlers');

    const commentsService = app.get('commentsService');
    const commentsLib = commentsService({
        parentIdParam: 'discussionId',
        joinParentIdField: 'discussionId',
        contextName: 'Discussion',
        listByTopic: true
    });
    const commentHandlers = createCommentHandlers(app, commentsLib);

    const isCommentCreator = commentHandlers.isCommentCreator();

    /**
     * Create a Discussion
     */
    app.post('/api/users/:userId/topics/:topicId/discussions', loginCheck(['partner']), topicService.hasPermission(topicService.LEVELS.admin, null, [topicService.STATUSES.draft, topicService.STATUSES.ideation, topicService.STATUSES.inProgress]), async (req, res, next) => {
        const { question, deadline } = req.body;
        const topicId = req.params.topicId;

        if (!question) return res.badRequest('Discussion question is missing', 1);

        const actor = { type: 'User', id: req.user.id, ip: req.ip, context: req.method + ' ' + req.path };

        try {
            const result = await discussionService.createInTransaction(
                { question, deadline, creatorId: req.user.id },
                topicId,
                actor
            );

            return res.created(result);
        } catch (err) {
            if (err.statusCode === 403) return res.forbidden();
            next(err);
        }
    });

    /**
     * Read a discussion — shared handler for authenticated and public routes
     */
    const _readDiscussion = async (req, res, next) => {
        try {
            const discussion = await discussionService.getById(req.params.discussionId);
            if (!discussion) return res.notFound();
            return res.ok(discussion);
        } catch (err) {
            next(err);
        }
    };

    /**
     * Read discussion participants — shared handler
     */
    const _readDiscussionParticipants = async (req, res, next) => {
        try {
            const result = await discussionService.getParticipants(req.params.discussionId);
            return res.ok(result);
        } catch (err) {
            next(err);
        }
    };

    const _checkDiscussionVisible = async (req, res, next) => {
        try {
            const isVisible = await discussionService.verifyVisibleDiscussion(req.params.topicId, req.params.discussionId);
            if (!isVisible) {
                return res.notFound();
            }
            return next();
        } catch (err) {
            next(err);
        }
    };

    const _verifyTopicDiscussion = async (req, res, next) => {
        try {
            const exists = await discussionService.verifyTopicDiscussion(req.params.topicId, req.params.discussionId);
            if (!exists) {
                return res.notFound();
            }
            return next();
        } catch (err) {
            next(err);
        }
    };

    app.get('/api/topics/:topicId/discussions/:discussionId', _checkDiscussionVisible, _readDiscussion);
    app.get('/api/users/:userId/topics/:topicId/discussions/:discussionId', loginCheck(['partner']), topicService.hasPermission(topicService.LEVELS.read, true), _verifyTopicDiscussion, _readDiscussion);

    app.get('/api/topics/:topicId/discussions/:discussionId/participants', _checkDiscussionVisible, _readDiscussionParticipants);
    app.get('/api/users/:userId/topics/:topicId/discussions/:discussionId/participants', loginCheck(['partner']), topicService.hasPermission(topicService.LEVELS.read, true), _verifyTopicDiscussion, _readDiscussionParticipants);

    /**
     * Update a Discussion
     */
    app.put('/api/users/:userId/topics/:topicId/discussions/:discussionId', loginCheck(['partner']), topicService.hasPermission(topicService.LEVELS.admin, null, [topicService.STATUSES.draft, topicService.STATUSES.inProgress]), async (req, res, next) => {
        const { topicId, discussionId } = req.params;
        const actor = { type: 'User', id: req.user.id, ip: req.ip, context: req.method + ' ' + req.path };

        try {
            const updated = await discussionService.updateByTopic(topicId, discussionId, req.body, actor);
            return res.ok(updated);
        } catch (err) {
            next(err);
        }
    });

    /**
     * Delete a Discussion
     */
    app.delete('/api/users/:userId/topics/:topicId/discussions/:discussionId', loginCheck(['partner']), topicService.hasPermission(topicService.LEVELS.admin), async (req, res, next) => {
        const actor = { type: 'User', id: req.user.id, ip: req.ip, context: req.method + ' ' + req.path };

        try {
            await discussionService.deleteByTopic(req.params.topicId, req.params.discussionId, actor);
            return res.ok();
        } catch (err) {
            next(err);
        }
    });

    // ─── Comment routes (delegated entirely to commentHandlers) ─────────────────

    app.post('/api/users/:userId/topics/:topicId/discussions/:discussionId/comments', loginCheck(['partner']), topicService.hasPermission(topicService.LEVELS.read, true, [topicService.STATUSES.inProgress, topicService.STATUSES.voting, topicService.STATUSES.followUp]), commentHandlers.createComment);

    app.get('/api/users/:userId/topics/:topicId/discussions/:discussionId/comments', loginCheck(['partner']), topicService.hasPermission(topicService.LEVELS.read, true), _verifyTopicDiscussion, topicService.isModerator(), commentHandlers.listComments);
    app.get('/api/topics/:topicId/discussions/:discussionId/comments', topicService.hasPermission(topicService.LEVELS.read, true), _verifyTopicDiscussion, topicService.isModerator(), commentHandlers.listComments);

    app.delete('/api/users/:userId/topics/:topicId/discussions/:discussionId/comments/:commentId', loginCheck(['partner']), commentHandlers.isCommentCreator(), topicService.hasPermission(topicService.LEVELS.read, false, null, true), commentHandlers.deleteComment);

    app.put('/api/users/:userId/topics/:topicId/discussions/:discussionId/comments/:commentId', loginCheck(['partner']), commentHandlers.isCommentCreator(), topicService.hasPermission(topicService.LEVELS.read, true, [topicService.STATUSES.inProgress, topicService.STATUSES.voting, topicService.STATUSES.followUp]), commentHandlers.updateComment);

    app.post(['/api/users/:userId/topics/:topicId/discussions/:discussionId/comments/:commentId/reports', '/api/topics/:topicId/discussions/:discussionId/comments/:commentId/reports'], loginCheck(['partner']), topicService.hasPermission(topicService.LEVELS.read, true), commentHandlers.createReport);

    app.get(['/api/topics/:topicId/comments/:commentId/reports/:reportId', '/api/topics/:topicId/discussions/:discussionId/comments/:commentId/reports/:reportId', '/api/users/:userId/topics/:topicId/comments/:commentId/reports/:reportId', '/api/users/:userId/topics/:topicId/discussions/:discussionId/comments/:commentId/reports/:reportId'], authTokenRestrictedUse, commentHandlers.readReport);

    app.post('/api/topics/:topicId/discussions/:discussionId/comments/:commentId/reports/:reportId/moderate', authTokenRestrictedUse, commentHandlers.moderateReport);

    app.post(['/api/users/:userId/topics/:topicId/discussions/:discussionId/comments/:commentId/votes', '/api/topics/:topicId/discussions/:discussionId/comments/:commentId/votes'], loginCheck(['partner']), topicService.hasPermission(topicService.LEVELS.read, true), commentHandlers.createVote);

    app.get(['/api/users/:userId/topics/:topicId/discussions/:discussionId/comments/:commentId/votes', '/api/topics/:topicId/discussions/:discussionId/comments/:commentId/votes'], loginCheck(['partner']), topicService.hasPermission(topicService.LEVELS.read, true), commentHandlers.listVotes);

    app.post('/api/users/:userId/topics/:topicId/discussions/:discussionId/comments/:commentId/attachments/upload', loginCheck(['partner']), commentHandlers.isCommentCreator(), topicService.hasPermission(topicService.LEVELS.admin, false, null, true), commentHandlers.uploadCommentAttachment);

    app.post('/api/users/:userId/topics/:topicId/discussions/:discussionId/comments/:commentId/image/upload', loginCheck(['partner']), commentHandlers.isCommentCreator(), topicService.hasPermission(topicService.LEVELS.read, true, [topicService.STATUSES.inProgress, topicService.STATUSES.voting, topicService.STATUSES.followUp]), commentHandlers.uploadCommentImage);

    app.post('/api/users/:userId/topics/:topicId/discussions/:discussionId/comments/:commentId/attachments', loginCheck(['partner']), commentHandlers.isCommentCreator(), topicService.hasPermission(topicService.LEVELS.read, true, [topicService.STATUSES.inProgress, topicService.STATUSES.voting, topicService.STATUSES.followUp]), commentHandlers.createCommentAttachment);

    app.put('/api/users/:userId/topics/:topicId/discussions/:discussionId/comments/:commentId/attachments/:attachmentId', loginCheck(['partner']), commentHandlers.isCommentCreator(), topicService.hasPermission(topicService.LEVELS.read, true, [topicService.STATUSES.inProgress, topicService.STATUSES.voting, topicService.STATUSES.followUp]), commentHandlers.updateCommentAttachment);

    app.delete('/api/users/:userId/topics/:topicId/discussions/:discussionId/comments/:commentId/attachments/:attachmentId', loginCheck(['partner']), commentHandlers.isCommentCreator(), topicService.hasPermission(topicService.LEVELS.read, true, [topicService.STATUSES.inProgress, topicService.STATUSES.voting, topicService.STATUSES.followUp]), commentHandlers.deleteCommentAttachment);

    app.get('/api/users/:userId/topics/:topicId/discussions/:discussionId/comments/:commentId/attachments', loginCheck(['partner']), topicService.hasPermission(topicService.LEVELS.read, true), commentHandlers.commentAttachmentsList);

    app.get('/api/topics/:topicId/discussions/:discussionId/comments/:commentId/attachments', topicService.hasPermission(topicService.LEVELS.read, true), commentHandlers.commentAttachmentsList);

    app.get('/api/users/:userId/topics/:topicId/discussions/:discussionId/comments/:commentId/attachments/:attachmentId', loginCheck(['partner']), topicService.hasPermission(topicService.LEVELS.read, true), commentHandlers.readAttachment);

    app.get('/api/topics/:topicId/discussions/:discussionId/comments/:commentId/attachments/:attachmentId', topicService.hasPermission(topicService.LEVELS.read, true), commentHandlers.readAttachment);

    return { isCommentCreator };
};
