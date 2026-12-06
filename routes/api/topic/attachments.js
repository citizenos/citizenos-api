'use strict';

module.exports = function (app) {
    const https = require('https');
    const loginCheck = app.get('middleware.loginCheck');
    const cosUpload = app.get('cosUpload');
    const topicService = app.get('topicService');

    const editStatuses = [
        topicService.STATUSES.draft,
        topicService.STATUSES.ideation,
        topicService.STATUSES.inProgress,
        topicService.STATUSES.voting,
        topicService.STATUSES.followUp
    ];

    /**
     * Add Topic Attachment (file upload)
     */
    app.post(
        '/api/users/:userId/topics/:topicId/attachments/upload',
        loginCheck(['partner']),
        topicService.hasPermission(topicService.LEVELS.edit, false, editStatuses),
        async function (req, res, next) {
            try {
                const attachment = await topicService.uploadTopicAttachment({
                    topicId: req.params.topicId,
                    userId: req.user.id,
                    ip: req.ip,
                    methodPath: req.method + ' ' + req.path,
                    uploadFile: () => cosUpload.upload(req, req.params.topicId)
                });

                return res.created(attachment);
            } catch (err) {
                return next(err);
            }
        }
    );

    /**
     * Add Topic Attachment (external link)
     */
    app.post(
        '/api/users/:userId/topics/:topicId/attachments',
        loginCheck(['partner']),
        topicService.hasPermission(topicService.LEVELS.edit, false, editStatuses),
        async function (req, res, next) {
            try {
                const attachment = await topicService.createTopicAttachment({
                    topicId: req.params.topicId,
                    userId: req.user.userId,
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
                return next(err);
            }
        }
    );

    /**
     * Update Topic Attachment
     */
    app.put(
        '/api/users/:userId/topics/:topicId/attachments/:attachmentId',
        loginCheck(['partner']),
        topicService.hasPermission(topicService.LEVELS.edit, false, editStatuses),
        async function (req, res, next) {
            try {
                const attachment = await topicService.updateTopicAttachment({
                    topicId: req.params.topicId,
                    attachmentId: req.params.attachmentId,
                    name: req.body.name,
                    userId: req.user.userId,
                    ip: req.ip,
                    methodPath: req.method + ' ' + req.path
                });

                return res.ok(attachment);
            } catch (err) {
                return next(err);
            }
        }
    );

    /**
     * Delete Topic Attachment
     */
    app.delete(
        '/api/users/:userId/topics/:topicId/attachments/:attachmentId',
        loginCheck(['partner']),
        topicService.hasPermission(topicService.LEVELS.edit, false, editStatuses, true),
        async function (req, res, next) {
            try {
                await topicService.deleteTopicAttachment({
                    topicId: req.params.topicId,
                    attachmentId: req.params.attachmentId,
                    userId: req.user.userId,
                    ip: req.ip,
                    methodPath: req.method + ' ' + req.path
                });

                return res.ok();
            } catch (err) {
                return next(err);
            }
        }
    );

    const topicAttachmentsList = async function (req, res, next) {
        try {
            const result = await topicService.listTopicAttachments(req.params.topicId);

            return res.ok(result);
        } catch (err) {
            return next(err);
        }
    };

    app.get(
        '/api/users/:userId/topics/:topicId/attachments',
        loginCheck(['partner']),
        topicService.hasPermission(topicService.LEVELS.read, true),
        topicAttachmentsList
    );
    app.get(
        '/api/topics/:topicId/attachments',
        topicService.hasVisibility(topicService.VISIBILITY.public),
        topicAttachmentsList
    );

    const readAttachment = async function (req, res, next) {
        try {
            const result = await topicService.readTopicAttachment({
                topicId: req.params.topicId,
                attachmentId: req.params.attachmentId,
                download: req.query.download
            });

            if (result.download) {
                https
                    .get(result.requestOptions, function (externalRes) {
                        res.setHeader('content-disposition', 'attachment; filename=' + encodeURIComponent(result.filename));
                        externalRes.pipe(res);
                    })
                    .on('error', function (err) {
                        return next(err);
                    })
                    .end();
            } else {
                return res.ok(result.attachment);
            }
        } catch (err) {
            return next(err);
        }
    };

    app.get(
        '/api/users/:userId/topics/:topicId/attachments/:attachmentId',
        loginCheck(['partner']),
        topicService.hasPermission(topicService.LEVELS.read, true),
        readAttachment
    );
    app.get(
        '/api/topics/:topicId/attachments/:attachmentId',
        topicService.hasVisibility(topicService.VISIBILITY.public),
        readAttachment
    );
};
