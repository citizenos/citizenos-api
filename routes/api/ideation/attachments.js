'use strict';

const { createHash } = require('crypto');
const https = require('https');

module.exports = function (app) {
    const config = app.get('config');
    const loginCheck = app.get('middleware.loginCheck');
    const cosUpload = app.get('cosUpload');

    const topicService = app.get('topicService');
    const ideationService = app.get('ideationService');

    const getSessToken = (req) => {
        const cookieVal = req.cookies?.[config.session.name];
        return cookieVal ? createHash('sha256').update(cookieVal).digest('base64') : null;
    };

    /**
     * Attachments
     */
    const ideaAttachmentsList = async (req, res, next) => {
        try {
            const result = await ideationService.listIdeaAttachments({
                topicId: req.params.topicId,
                ideationId: req.params.ideationId,
                ideaId: req.params.ideaId,
                userId: req.user?.userId || req.user?.id,
                type: req.query?.type
            });

            return res.ok(result);
        } catch (err) {
            next(err);
        }
    };

    app.get(
        '/api/users/:userId/topics/:topicId/ideations/:ideationId/ideas/:ideaId/attachments',
        loginCheck(['partner']),
        topicService.hasPermission(topicService.LEVELS.read, true),
        async (req, res, next) => {
            return ideaAttachmentsList(req, res, next);
        }
    );

    app.get(
        '/api/topics/:topicId/ideations/:ideationId/ideas/:ideaId/attachments',
        async (req, res, next) => {
            try {
                const topic = await topicService.getById(req.params.topicId, null, {
                    where: { visibility: topicService.VISIBILITY.public }
                });
                if (!topic) return res.forbidden();
                return ideaAttachmentsList(req, res, next);
            } catch (err) {
                next(err);
            }
        }
    );

    const addIdeaAttachment = async (req, res, next, attachmentType) => {
        try {
            const attachment = await ideationService.uploadIdeaAttachment({
                topicId: req.params.topicId,
                ideationId: req.params.ideationId,
                ideaId: req.params.ideaId,
                userId: req.user.userId || req.user.id,
                sessToken: getSessToken(req),
                attachmentType,
                ip: req.ip,
                methodPath: req.method + ' ' + req.path,
                uploadFile: () => cosUpload.upload(req, `${req.params.topicId}_${req.params.ideaId}`)
            });

            return res.created(attachment);
        } catch (err) {
            next(err);
        }
    };

    app.post(
        '/api/users/:userId/topics/:topicId/ideations/:ideationId/ideas/:ideaId/attachments/upload',
        loginCheck(['partner']),
        topicService.hasPermission(topicService.LEVELS.read, null, [topicService.STATUSES.ideation]),
        (req, res, next) => addIdeaAttachment(req, res, next)
    );
    app.post(
        '/api/users/:userId/topics/:topicId/ideations/:ideationId/ideas/:ideaId/image/upload',
        loginCheck(['partner']),
        topicService.hasPermission(topicService.LEVELS.read, null, [topicService.STATUSES.ideation]),
        (req, res, next) => addIdeaAttachment(req, res, next, ideationService.ATTACHMENT_TYPES.image)
    );

    app.post(
        '/api/users/:userId/topics/:topicId/ideations/:ideationId/ideas/:ideaId/attachments',
        loginCheck(['partner']),
        topicService.hasPermission(topicService.LEVELS.read, null, [topicService.STATUSES.ideation]),
        async (req, res, next) => {
            try {
                const attachment = await ideationService.createIdeaAttachment({
                    topicId: req.params.topicId,
                    ideationId: req.params.ideationId,
                    ideaId: req.params.ideaId,
                    userId: req.user.userId || req.user.id,
                    sessToken: getSessToken(req),
                    name: req.body.name,
                    type: req.body.type,
                    source: req.body.source,
                    size: req.body.size,
                    link: req.body.link,
                    ip: req.ip,
                    methodPath: req.method + ' ' + req.path
                });

                return res.ok(attachment);
            } catch (err) {
                next(err);
            }
        }
    );

    app.put(
        '/api/users/:userId/topics/:topicId/ideations/:ideationId/ideas/:ideaId/attachments/:attachmentId',
        loginCheck(['partner']),
        topicService.hasPermission(topicService.LEVELS.read, null, [topicService.STATUSES.ideation]),
        async (req, res, next) => {
            try {
                const attachment = await ideationService.updateIdeaAttachment({
                    topicId: req.params.topicId,
                    ideationId: req.params.ideationId,
                    ideaId: req.params.ideaId,
                    attachmentId: req.params.attachmentId,
                    name: req.body.name,
                    userId: req.user.userId || req.user.id,
                    sessToken: getSessToken(req),
                    ip: req.ip,
                    methodPath: req.method + ' ' + req.path
                });

                return res.ok(attachment);
            } catch (err) {
                next(err);
            }
        }
    );

    /**
     * Delete Idea Attachment
     */
    app.delete(
        '/api/users/:userId/topics/:topicId/ideations/:ideationId/ideas/:ideaId/attachments/:attachmentId',
        loginCheck(['partner']),
        topicService.hasPermission(topicService.LEVELS.read, null, [topicService.STATUSES.ideation]),
        async (req, res, next) => {
            try {
                await ideationService.deleteIdeaAttachment({
                    topicId: req.params.topicId,
                    ideationId: req.params.ideationId,
                    ideaId: req.params.ideaId,
                    attachmentId: req.params.attachmentId,
                    userId: req.user.userId || req.user.id,
                    sessToken: getSessToken(req),
                    ip: req.ip,
                    methodPath: req.method + ' ' + req.path
                });

                return res.ok();
            } catch (err) {
                next(err);
            }
        }
    );

    const readAttachment = async (req, res, next) => {
        try {
            const result = await ideationService.readIdeaAttachment({
                topicId: req.params.topicId,
                ideationId: req.params.ideationId,
                ideaId: req.params.ideaId,
                attachmentId: req.params.attachmentId,
                userId: req.user?.userId || req.user?.id,
                download: req.query.download
            });

            if (result.download) {
                https
                    .get(result.requestOptions, (externalRes) => {
                        res.setHeader('content-disposition', 'attachment; filename=' + encodeURIComponent(result.filename));
                        externalRes.pipe(res);
                    })
                    .on('error', (err) => next(err))
                    .end();
            } else {
                return res.ok(result.attachment);
            }
        } catch (err) {
            next(err);
        }
    };

    const readIdeaAttachmentWithVisibility = async (req, res, next) => {
        try {
            const topic = await topicService.getById(req.params.topicId, null, {
                where: { visibility: topicService.VISIBILITY.public }
            });
            if (!topic) {
                if (!req.user?.userId && !req.user?.id) return res.notFound();
                const userId = req.user.userId || req.user.id;
                const hasPermission = await topicService._hasPermission(req.params.topicId, userId, topicService.LEVELS.read, true);
                if (!hasPermission) return res.notFound();
            }
            return readAttachment(req, res, next);
        } catch (err) {
            next(err);
        }
    };

    app.get(
        '/api/users/:userId/topics/:topicId/ideations/:ideationId/ideas/:ideaId/attachments/:attachmentId',
        readIdeaAttachmentWithVisibility
    );

    app.get(
        '/api/topics/:topicId/ideations/:ideationId/ideas/:ideaId/attachments/:attachmentId',
        readIdeaAttachmentWithVisibility
    );
};
