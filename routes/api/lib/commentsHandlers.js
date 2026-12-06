'use strict';

const https = require('https');

/**
 * Thin Express HTTP adapter around Express-free commentsService instance.
 *
 * @param {object} app Express application instance
 * @param {object} commentsLib Instance returned by app.get('commentsService')(contextOptions)
 * @returns {object} Express route handlers and middleware factories
 */
module.exports = function createCommentHandlers (app, commentsLib) {
    const cosUpload = app.get('cosUpload');

    const buildParentRef = (req) => ({
        topicId: req.params.topicId,
        discussionId: req.params.discussionId,
        ideationId: req.params.ideationId,
        ideaId: req.params.ideaId
    });

    const buildActivityContext = (req) => ({
        ip: req.ip,
        method: req.method,
        path: req.path
    });

    const getUserId = (req) => (req.user ? (req.user.userId || req.user.id || null) : null);

    const isCommentCreator = function () {
        return async function (req, res, next) {
            try {
                await commentsLib.verifyCommentCreator({
                    commentId: req.params.commentId,
                    userId: getUserId(req),
                    parentRef: buildParentRef(req)
                });
                return next();
            } catch (err) {
                return next(err);
            }
        };
    };

    const createComment = async function (req, res, next) {
        try {
            const comment = await commentsLib.createComment({
                parentRef: buildParentRef(req),
                parentId: req.body.parentId,
                parentVersion: req.body.parentVersion,
                type: req.body.type,
                subject: req.body.subject,
                text: req.body.text,
                userId: getUserId(req),
                activityContext: buildActivityContext(req)
            });

            return res.created(comment);
        } catch (err) {
            return next(err);
        }
    };

    const listComments = async function (req, res, next) {
        try {
            const result = await commentsLib.listComments({
                parentRef: buildParentRef(req),
                limit: req.query.limit,
                offset: req.query.offset,
                types: req.query.types,
                orderBy: req.query.orderBy,
                userId: getUserId(req),
                isModerator: Boolean(req.user && req.user.moderator)
            });

            return res.ok(result);
        } catch (err) {
            return next(err);
        }
    };

    const deleteComment = async function (req, res, next) {
        try {
            await commentsLib.deleteComment({
                parentRef: buildParentRef(req),
                commentId: req.params.commentId,
                userId: getUserId(req),
                activityContext: buildActivityContext(req)
            });

            return res.ok();
        } catch (err) {
            return next(err);
        }
    };

    const updateComment = async function (req, res, next) {
        try {
            await commentsLib.updateComment({
                parentRef: buildParentRef(req),
                commentId: req.params.commentId,
                subject: req.body.subject,
                text: req.body.text,
                type: req.body.type,
                userId: getUserId(req),
                activityContext: buildActivityContext(req)
            });

            return res.ok();
        } catch (err) {
            return next(err);
        }
    };

    const createReport = async function (req, res, next) {
        try {
            const report = await commentsLib.createReport({
                parentRef: buildParentRef(req),
                commentId: req.params.commentId,
                type: req.body.type,
                text: req.body.text,
                userId: getUserId(req),
                activityContext: buildActivityContext(req)
            });

            return res.ok(report);
        } catch (err) {
            return next(err);
        }
    };

    const readReport = async function (req, res, next) {
        try {
            const report = await commentsLib.readReport({
                parentRef: buildParentRef(req),
                commentId: req.params.commentId,
                reportId: req.params.reportId
            });

            return res.ok(report);
        } catch (err) {
            return next(err);
        }
    };

    const moderateReport = async function (req, res, next) {
        try {
            const eventTokenData = req.locals.tokenDecoded;
            await commentsLib.moderateReport({
                parentRef: buildParentRef(req),
                commentId: req.params.commentId,
                reportId: req.params.reportId,
                type: req.body.type,
                text: req.body.text,
                moderatorUserId: eventTokenData.userId,
                activityContext: buildActivityContext(req)
            });

            return res.ok();
        } catch (err) {
            return next(err);
        }
    };

    const createVote = async function (req, res, next) {
        try {
            const vote = await commentsLib.createVote({
                parentRef: buildParentRef(req),
                commentId: req.params.commentId,
                value: req.body.value,
                userId: getUserId(req),
                activityContext: buildActivityContext(req)
            });

            return res.ok(vote);
        } catch (err) {
            return next(err);
        }
    };

    const listVotes = async function (req, res, next) {
        try {
            const votes = await commentsLib.listVotes({
                parentRef: buildParentRef(req),
                commentId: req.params.commentId
            });

            return res.ok(votes);
        } catch (err) {
            return next(err);
        }
    };

    const uploadCommentAttachment = async function (req, res, next) {
        try {
            const attachment = await commentsLib.uploadCommentAttachment({
                parentRef: buildParentRef(req),
                commentId: req.params.commentId,
                userId: getUserId(req),
                uploadFile: (folderName) => cosUpload.upload(req, folderName),
                activityContext: buildActivityContext(req)
            });

            return res.created(attachment);
        } catch (err) {
            return next(err);
        }
    };

    const uploadCommentImage = async function (req, res, next) {
        try {
            const attachment = await commentsLib.uploadCommentImage({
                parentRef: buildParentRef(req),
                commentId: req.params.commentId,
                userId: getUserId(req),
                uploadFile: (folderName) => cosUpload.upload(req, folderName),
                activityContext: buildActivityContext(req)
            });

            return res.created(attachment);
        } catch (err) {
            return next(err);
        }
    };

    const createCommentAttachment = async function (req, res, next) {
        try {
            const { name, type, source, size, link } = req.body;
            const attachment = await commentsLib.createCommentAttachment({
                parentRef: buildParentRef(req),
                commentId: req.params.commentId,
                userId: getUserId(req),
                name,
                type,
                source,
                size,
                link,
                activityContext: buildActivityContext(req)
            });

            return res.ok(attachment);
        } catch (err) {
            return next(err);
        }
    };

    const updateCommentAttachment = async function (req, res, next) {
        try {
            const attachment = await commentsLib.updateCommentAttachment({
                parentRef: buildParentRef(req),
                commentId: req.params.commentId,
                attachmentId: req.params.attachmentId,
                userId: getUserId(req),
                name: req.body.name,
                activityContext: buildActivityContext(req)
            });

            return res.ok(attachment);
        } catch (err) {
            return next(err);
        }
    };

    const deleteCommentAttachment = async function (req, res, next) {
        try {
            await commentsLib.deleteCommentAttachment({
                parentRef: buildParentRef(req),
                commentId: req.params.commentId,
                attachmentId: req.params.attachmentId,
                userId: getUserId(req),
                activityContext: buildActivityContext(req)
            });

            return res.ok();
        } catch (err) {
            return next(err);
        }
    };

    const commentAttachmentsList = async function (req, res, next) {
        try {
            const list = await commentsLib.commentAttachmentsList({
                parentRef: buildParentRef(req),
                commentId: req.params.commentId,
                type: req.query?.type
            });

            return res.ok(list);
        } catch (err) {
            return next(err);
        }
    };

    const readAttachment = async function (req, res, next) {
        try {
            const result = await commentsLib.readAttachment({
                parentRef: buildParentRef(req),
                commentId: req.params.commentId,
                attachmentId: req.params.attachmentId,
                download: req.query.download
            });

            if (result.download) {
                return https.get(result.requestOptions, function (externalRes) {
                    res.setHeader('content-disposition', 'attachment; filename=' + encodeURIComponent(result.filename));
                    externalRes.pipe(res);
                }).on('error', function (err) {
                    return next(err);
                }).end();
            }

            return res.ok(result.attachment);
        } catch (err) {
            return next(err);
        }
    };

    return {
        isCommentCreator,
        createComment,
        listComments,
        deleteComment,
        updateComment,
        createReport,
        readReport,
        moderateReport,
        createVote,
        listVotes,
        uploadCommentAttachment,
        uploadCommentImage,
        createCommentAttachment,
        updateCommentAttachment,
        deleteCommentAttachment,
        commentAttachmentsList,
        readAttachment
    };
};
