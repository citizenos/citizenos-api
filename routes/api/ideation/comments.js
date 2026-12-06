'use strict';

module.exports = function (app) {
    const loginCheck = app.get('middleware.loginCheck');
    const models = app.get('models');

    const Idea = models.Idea;
    const TopicMemberUser = models.TopicMemberUser;
    const Topic = models.Topic;
    const IdeaComment = models.IdeaComment;

    const createCommentHandlers = require('../lib/commentsHandlers');

    const topicService = app.get('topicService');
    const commentsService = app.get('commentsService');

    const commentsLib = commentsService({
        parentModel: Idea,
        parentIdParam: 'ideaId',
        joinModel: IdeaComment,
        joinParentIdField: 'ideaId',
        contextName: 'Idea',
        listByTopic: false
    });
    const commentHandlers = createCommentHandlers(app, commentsLib);

    /**
     * Idea Comments
     */
    app.post('/api/users/:userId/topics/:topicId/ideations/:ideationId/ideas/:ideaId/comments', loginCheck(['partner']), topicService.hasPermission(TopicMemberUser.LEVELS.read, true), commentHandlers.createComment);

    app.get('/api/users/:userId/topics/:topicId/ideations/:ideationId/ideas/:ideaId/comments', loginCheck(['partner']), topicService.hasPermission(TopicMemberUser.LEVELS.read, true), topicService.isModerator(), async (req, res, next) => {
        return commentHandlers.listComments(req, res, next);
    });

    app.get('/api/topics/:topicId/ideations/:ideationId/ideas/:ideaId/comments', async (req, res, next) => {
        try {
            const topic = await topicService.getById(req.params.topicId, null, { where: { visibility: Topic.VISIBILITY.public } });
            if (!topic) return res.forbidden();
            return commentHandlers.listComments(req, res, next);
        } catch (err) {
            next(err);
        }
    });

    app.delete('/api/users/:userId/topics/:topicId/ideations/:ideationId/ideas/:ideaId/comments/:commentId', loginCheck(['partner']), commentHandlers.isCommentCreator(), topicService.hasPermission(TopicMemberUser.LEVELS.read, false, null, true), commentHandlers.deleteComment);
    app.put('/api/users/:userId/topics/:topicId/ideations/:ideationId/ideas/:ideaId/comments/:commentId', loginCheck(['partner']), commentHandlers.isCommentCreator(), topicService.hasPermission(TopicMemberUser.LEVELS.read, true, [Topic.STATUSES.ideation, Topic.STATUSES.inProgress, Topic.STATUSES.voting, Topic.STATUSES.followUp]), commentHandlers.updateComment);

    /**
     * Idea Comment Votes
     */
    app.get('/api/users/:userId/topics/:topicId/ideations/:ideationId/ideas/:ideaId/comments/:commentId/votes', loginCheck(['partner']), topicService.hasPermission(TopicMemberUser.LEVELS.read, true), commentHandlers.listVotes);
    app.get('/api/topics/:topicId/ideations/:ideationId/ideas/:ideaId/comments/:commentId/votes', topicService.hasPermission(TopicMemberUser.LEVELS.read, true), commentHandlers.listVotes);

    app.post('/api/users/:userId/topics/:topicId/ideations/:ideationId/ideas/:ideaId/comments/:commentId/votes', loginCheck(['partner']), topicService.hasPermission(TopicMemberUser.LEVELS.read, true), commentHandlers.createVote);
    app.post('/api/topics/:topicId/ideations/:ideationId/ideas/:ideaId/comments/:commentId/votes', loginCheck(['partner']), topicService.hasPermission(TopicMemberUser.LEVELS.read, true), commentHandlers.createVote);

    /**
     * Idea Comment Attachments
     */
    app.post('/api/users/:userId/topics/:topicId/ideations/:ideationId/ideas/:ideaId/comments/:commentId/attachments/upload', loginCheck(['partner']), commentHandlers.isCommentCreator(), topicService.hasPermission(TopicMemberUser.LEVELS.read, null, [Topic.STATUSES.ideation]), commentHandlers.uploadCommentAttachment);
    app.post('/api/users/:userId/topics/:topicId/ideations/:ideationId/ideas/:ideaId/comments/:commentId/image/upload', loginCheck(['partner']), commentHandlers.isCommentCreator(), topicService.hasPermission(TopicMemberUser.LEVELS.read, null, [Topic.STATUSES.ideation]), commentHandlers.uploadCommentImage);
    app.post('/api/users/:userId/topics/:topicId/ideations/:ideationId/ideas/:ideaId/comments/:commentId/attachments', loginCheck(['partner']), commentHandlers.isCommentCreator(), topicService.hasPermission(TopicMemberUser.LEVELS.read, null, [Topic.STATUSES.ideation]), commentHandlers.createCommentAttachment);
    app.put('/api/users/:userId/topics/:topicId/ideations/:ideationId/ideas/:ideaId/comments/:commentId/attachments/:attachmentId', loginCheck(['partner']), commentHandlers.isCommentCreator(), topicService.hasPermission(TopicMemberUser.LEVELS.read, null, [Topic.STATUSES.ideation]), commentHandlers.updateCommentAttachment);
    app.delete('/api/users/:userId/topics/:topicId/ideations/:ideationId/ideas/:ideaId/comments/:commentId/attachments/:attachmentId', loginCheck(['partner']), commentHandlers.isCommentCreator(), topicService.hasPermission(TopicMemberUser.LEVELS.read, null, [Topic.STATUSES.ideation]), commentHandlers.deleteCommentAttachment);

    app.get('/api/users/:userId/topics/:topicId/ideations/:ideationId/ideas/:ideaId/comments/:commentId/attachments', loginCheck(['partner']), topicService.hasPermission(TopicMemberUser.LEVELS.read, true), commentHandlers.commentAttachmentsList);
    app.get('/api/topics/:topicId/ideations/:ideationId/ideas/:ideaId/comments/:commentId/attachments', topicService.hasPermission(TopicMemberUser.LEVELS.read, true), commentHandlers.commentAttachmentsList);

    app.get('/api/users/:userId/topics/:topicId/ideations/:ideationId/ideas/:ideaId/comments/:commentId/attachments/:attachmentId', loginCheck(['partner']), topicService.hasPermission(TopicMemberUser.LEVELS.read, true), commentHandlers.readAttachment);
    app.get('/api/topics/:topicId/ideations/:ideationId/ideas/:ideaId/comments/:commentId/attachments/:attachmentId', topicService.hasPermission(TopicMemberUser.LEVELS.read, true), commentHandlers.readAttachment);
};
