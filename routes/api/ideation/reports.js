'use strict';

module.exports = function (app) {
    const loginCheck = app.get('middleware.loginCheck');
    const authTokenRestrictedUse = app.get('middleware.authTokenRestrictedUse');

    const createCommentHandlers = require('../lib/commentsHandlers');

    const topicService = app.get('topicService');
    const ideationService = app.get('ideationService');
    const commentsService = app.get('commentsService');

    const commentsLib = commentsService({
        parentIdParam: 'ideaId',
        joinParentIdField: 'ideaId',
        contextName: 'Idea',
        listByTopic: false
    });
    const commentHandlers = createCommentHandlers(app, commentsLib);

    /**
     * Idea Reports
     */
    const ideaReportsCreate = async (req, res, next) => {
        try {
            const report = await ideationService.createIdeaReport({
                topicId: req.params.topicId,
                ideationId: req.params.ideationId,
                ideaId: req.params.ideaId,
                type: req.body.type,
                text: req.body.text,
                userId: req.user.userId || req.user.id,
                ip: req.ip,
                methodPath: req.method + ' ' + req.path
            });

            return res.ok(report);
        } catch (err) {
            next(err);
        }
    };

    app.post('/api/users/:userId/topics/:topicId/ideations/:ideationId/ideas/:ideaId/reports', loginCheck(['partner']), topicService.hasPermission(topicService.LEVELS.read, true), ideaReportsCreate);
    app.post('/api/topics/:topicId/ideations/:ideationId/ideas/:ideaId/reports', loginCheck(['partner']), topicService.hasPermission(topicService.LEVELS.read, true), ideaReportsCreate);

    app.get('/api/topics/:topicId/ideations/:ideationId/ideas/:ideaId/reports/:reportId', authTokenRestrictedUse, async (req, res, next) => {
        try {
            const ideaReport = await ideationService.getReportById(req.params.reportId, req.params.ideaId, req.params.ideationId, req.params.topicId);
            if (!ideaReport) return res.notFound();
            return res.ok(ideaReport);
        } catch (err) {
            next(err);
        }
    });
    app.get('/api/users/:userId/topics/:topicId/ideations/:ideationId/ideas/:ideaId/reports/:reportId', authTokenRestrictedUse, async (req, res, next) => {
        try {
            const ideaReport = await ideationService.getReportById(req.params.reportId, req.params.ideaId, req.params.ideationId, req.params.topicId);
            if (!ideaReport) return res.notFound();
            return res.ok(ideaReport);
        } catch (err) {
            next(err);
        }
    });

    app.post('/api/topics/:topicId/ideations/:ideationId/ideas/:ideaId/reports/:reportId/moderate', authTokenRestrictedUse, async (req, res, next) => {
        try {
            if (!req.body.type) return res.badRequest({ type: 'Property type is required' });
            await ideationService.moderateIdeaReport(req.params.reportId, req.params.ideaId, req.params.topicId, req.body, req.locals.tokenDecoded.userId, { ip: req.ip, path: req.method + ' ' + req.path }, null, req.params.ideationId);
            return res.ok();
        } catch (err) {
            next(err);
        }
    });

    app.post('/api/users/:userId/topics/:topicId/ideations/:ideationId/ideas/:ideaId/comments/:commentId/reports', loginCheck(['partner']), topicService.hasPermission(topicService.LEVELS.read, true), commentHandlers.createReport);
    app.post('/api/topics/:topicId/ideations/:ideationId/ideas/:ideaId/comments/:commentId/reports', loginCheck(['partner']), topicService.hasPermission(topicService.LEVELS.read, true), commentHandlers.createReport);

    app.get('/api/topics/:topicId/ideations/:ideationId/ideas/:ideaId/comments/:commentId/reports/:reportId', authTokenRestrictedUse, commentHandlers.readReport);
    app.get('/api/users/:userId/topics/:topicId/ideations/:ideationId/ideas/:ideaId/comments/:commentId/reports/:reportId', authTokenRestrictedUse, commentHandlers.readReport);

    app.post('/api/topics/:topicId/ideations/:ideationId/ideas/:ideaId/comments/:commentId/reports/:reportId/moderate', authTokenRestrictedUse, commentHandlers.moderateReport);
};
