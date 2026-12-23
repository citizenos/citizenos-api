'use strict';

module.exports = function (app) {
    const logger = app.get('logger');
    const cosEtherpad = app.get('cosEtherpad');
    const CosHtmlToDocx = app.get('cosHtmlToDocx');
    const fsExtra = app.get('fsExtra');
    const os = require('os');
    const path = require('path');
    const stream = require('stream');

    const loginCheck = app.get('middleware.loginCheck');
    const asyncMiddleware = app.get('middleware.asyncMiddleware');
    const partnerParser = app.get('middleware.partnerParser');

    const cosUpload = app.get('cosUpload');

    const topicService = app.get('topicService');
    const topicReadModelQuery = app.get('topicReadModelQuery');

    /**
     * Create a new Topic
     */
    app.post('/api/users/:userId/topics', loginCheck(['partner']), partnerParser, async function (req, res, next) {
        try {
            const data = {
                title: req.body.title,
                visibility: req.body.visibility || topicService.VISIBILITY.private,
                status: req.body.status || topicService.STATUSES.draft,
                categories: req.body.categories,
                imageUrl: req.body.imageUrl,
                hashtag: req.body.hashtag,
                intro: req.body.intro,
                country: req.body.country,
                contact: req.body.contact,
                language: req.body.language,
                endsAt: req.body.endsAt,
                sourcePartnerObjectId: req.body.sourcePartnerObjectId,
                description: req.body.description,
                sourcePartnerId: req.locals.partner ? req.locals.partner.id : null
            };

            const activityContext = {
                ip: req.ip,
                path: req.method + ' ' + req.path
            };

            const resObject = await topicService.createWithMeta(data, req.user.userId, req.locals.partner, activityContext);

            return res.created(resObject);
        } catch (err) {
            return next(err);
        }
    });

    /**
     * Duplicate a Topic
     */
    app.post('/api/users/:userId/topics/:topicId/duplicate', loginCheck(['partner']), partnerParser, topicService.hasPermission(topicService.LEVELS.admin), async function (req, res, next) {
        try {
            const resObject = await topicService.duplicateTopic(
                req.params.topicId,
                req.user.userId,
                req.locals.partner,
                {
                    ip: req.ip,
                    path: req.method + ' ' + req.path
                }
            );

            return res.created(resObject);
        } catch (err) {
            if (err.status === 404) {
                return res.notFound();
            }
            return next(err);
        }
    });

    /**
     * Count user topics by status
     */
    app.get('/api/users/:userId/topics/count', loginCheck(['partner']), async function (req, res, next) {
        try {
            const finalResults = await topicService.countUserTopicsByStatus(req.user.userId, req.user.partnerId);

            return res.ok(finalResults);
        } catch (err) {
            return next(err);
        }
    });

    /**
     * Read a Topic
     */
    app.get('/api/users/:userId/topics/:topicId', loginCheck(['partner']), partnerParser, topicService.hasPermission(topicService.LEVELS.read, true), topicService.isModerator(), async function (req, res, next) {
        try {
            const include = req.query.include;
            const topicId = req.params.topicId;
            const user = req.user;
            const partner = req.locals.partner;
            try {
                await cosEtherpad.syncTopicWithPad(topicId);
            } catch (err) {
                logger.error('Failed to sync topic with pad', err);
            }
            const topic = await topicReadModelQuery.readAuthTopic(topicId, include, user, partner);
            if (!topic) {
                return res.notFound();
            }
            try {
                const revision = await cosEtherpad.topicPadRevisions(topicId);
                topic.revision = revision.revisions;
            } catch (err) {
                topic.revision = [];
                logger.error('Failed to get topic pad revisions', err);
            }

            return res.ok(topic);
        } catch (err) {
            return next(err);
        }
    });

    app.get('/api/users/self/topics/:topicId/description', loginCheck(['partner']), partnerParser, topicService.hasPermission(topicService.LEVELS.edit, true), async (req, res, next) => {
        try {
            const topicId = req.params.topicId;
            const rev = req.query.rev;
            const description = await cosEtherpad.readPadTopic(topicId, rev);
            const revision = await cosEtherpad.topicPadRevisions(topicId);
            return res.ok({
                id: topicId,
                description,
                revision: revision.revisions
            });
        } catch (err) {
            return next(err);
        }
    });

    app.post('/api/users/self/topics/:topicId/revert', loginCheck(['partner']), partnerParser, topicService.hasPermission(topicService.LEVELS.edit, false), async (req, res, next) => {
        try {
            const topicId = req.params.topicId;
            const rev = req.body.rev;
            const isValidRev =
                (typeof rev === 'number' && Number.isInteger(rev) && rev >= 0) ||
                (typeof rev === 'string' && /^\d+$/.test(rev.trim()));
            if (!isValidRev) {
                return res.badRequest('Invalid revision');
            }
            const result = await cosEtherpad.restoreRevision(topicId, Number(rev));
            return res.ok(result);
        } catch (err) {
            return next(err);
        }
    });

    app.get('/api/topics/:topicId', async function (req, res, next) {
        let include = req.query.include;
        const topicId = req.params.topicId;

        if (include && !Array.isArray(include)) {
            include = [include];
        }
        try {
            await cosEtherpad.syncTopicWithPad(topicId);
        } catch (err) {
            logger.error('Failed to sync topic with pad', err);
        }

        try {
            const topic = await topicReadModelQuery.readPublicTopic(topicId, include);

            if (!topic) {
                return res.notFound();
            }

            return res.ok(topic);
        } catch (err) {
            return next(err);
        }
    });

    const _downloadTopicDocx = async (req, res, next, requirePublic = false) => {
        const topicId = req.params.topicId;
        const destinationDir = path.join(os.tmpdir(), `cos-docx-${topicId}-${Date.now()}`);
        try {
            const topic = await topicService.getById(topicId);
            if (!topic || (requirePublic && (topic.visibility !== topicService.VISIBILITY.public || topic.status === topicService.STATUSES.draft))) {
                return res.notFound();
            }

            let descriptionHtml = topic.description;
            if ([topicService.STATUSES.draft, topicService.STATUSES.inProgress, topicService.STATUSES.ideation].includes(topic.status)) {
                try {
                    const synced = await cosEtherpad.syncTopicWithPad(topicId);
                    if (synced && cosEtherpad.hasVisibleHtmlContent(synced.description)) {
                        descriptionHtml = synced.description;
                    }
                } catch (err) {
                    logger.warn('Failed to sync topic with Etherpad before DOCX download', topicId, err.message);
                }
            } else if (!cosEtherpad.hasVisibleHtmlContent(descriptionHtml)) {
                try {
                    const padHtml = await cosEtherpad.readPadTopic(topicId);
                    if (cosEtherpad.hasVisibleHtmlContent(padHtml)) {
                        descriptionHtml = padHtml;
                    }
                } catch (err) {
                    logger.warn('Failed to read Etherpad fallback before DOCX download', topicId, err.message);
                }
            }

            const filePath = path.join(destinationDir, `${topicId}.docx`);
            const doc = new CosHtmlToDocx(descriptionHtml, topic.title, topic.intro, filePath);

            const docxBuffer = await doc.processHTML();
            const readStream = new stream.PassThrough();
            readStream.end(docxBuffer);

            res.set('Content-disposition', `attachment; filename=${topicId}.docx`);
            res.set('Content-Type', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');

            readStream.pipe(res);
        } catch (err) {
            return next(err);
        } finally {
            fsExtra.remove(destinationDir).catch(() => {});
        }
    };

    app.get('/api/topics/:topicId/download', async (req, res, next) => {
        return _downloadTopicDocx(req, res, next, true);
    });

    app.get('/api/users/:userId/topics/:topicId/download', loginCheck(['partner']), topicService.hasPermission(topicService.LEVELS.read, true), async (req, res, next) => {
        return _downloadTopicDocx(req, res, next, false);
    });

    app.get('/api/users/:userId/topics/:topicId/inlinecomments', loginCheck(['partner']), topicService.hasPermission(topicService.LEVELS.read, true), async (req, res, next) => {
        const topicId = req.params.topicId;
        const user = req.user;

        try {
            const commentRequest = await cosEtherpad.getTopicInlineComments(topicId, user.id, user.name);
            const replyRequest = await cosEtherpad.getTopicInlineCommentReplies(topicId, user.id, user.name);
            const replies = Object.values(replyRequest.replies);
            const result = commentRequest.comments;
            replies.forEach(function (reply) {
                if (!result[reply.commentId]) return;
                if (!result[reply.commentId].replies) {
                    result[reply.commentId].replies = [];
                }
                result[reply.commentId].replies.push(reply);
            });

            return res.ok(result);
        } catch (err) {
            return next(err);
        }
    });

    const _topicUpdate = async function (req) {
        const topicId = req.params.topicId;
        const activityContext = {
            ip: req.ip,
            path: req.method + ' ' + req.path
        };

        const fieldsAllowedToUpdate = ['title', 'categories', 'endsAt', 'hashtag', 'imageUrl', 'contact', 'country', 'language', 'intro', 'sourcePartnerObjectId'];
        if (req.locals.topic.permissions.level === topicService.LEVELS.admin) {
            fieldsAllowedToUpdate.push('visibility');
            fieldsAllowedToUpdate.push('status');
        }

        const data = {};
        Object.keys(req.body).forEach(function (key) {
            if (fieldsAllowedToUpdate.indexOf(key) >= 0) {
                data[key] = req.body[key];
            }
        });
        if (req.body.description) {
            data.description = req.body.description;
        }

        await topicService.update(topicId, data, req.user.userId, activityContext);
    };

    app.post('/api/users/:userId/topics/:topicId/upload', loginCheck(['partner']), topicService.hasPermission(topicService.LEVELS.edit, null, [topicService.STATUSES.draft, topicService.STATUSES.ideation, topicService.STATUSES.inProgress, topicService.STATUSES.voting, topicService.STATUSES.followUp]), asyncMiddleware(async function (req, res) {
        const topicId = req.params.topicId;
        const topic = await topicService.getById(topicId);

        if (topic) {
            let imageUrl;

            try {
                imageUrl = await cosUpload.upload(req, 'topics', topicId);
            } catch (err) {
                if (err.type && (err.type === 'fileSize' || err.type === 'fileType')) {
                    return res.forbidden(err.message);
                } else {
                    throw err;
                }
            }

            if (imageUrl && imageUrl.link) {
                const sep = imageUrl.link.includes('?') ? '&' : '?';
                imageUrl.link = `${imageUrl.link}${sep}v=${Date.now()}`;
            }

            await topicService.update(topicId, { imageUrl: imageUrl.link }, req.user.userId, { ip: req.ip, path: req.method + ' ' + req.path });

            return res.created(imageUrl);
        } else {
            return res.forbidden();
        }
    }));

    /**
     * Update Topic info
     */
    app.put('/api/users/:userId/topics/:topicId', loginCheck(['partner']), topicService.hasPermission(topicService.LEVELS.edit, null, [topicService.STATUSES.draft, topicService.STATUSES.ideation, topicService.STATUSES.inProgress, topicService.STATUSES.voting, topicService.STATUSES.followUp]), async function (req, res, next) {
        try {
            await _topicUpdate(req);

            return res.ok();
        } catch (err) {
            return next(err);
        }
    });

    app.patch('/api/users/:userId/topics/:topicId', loginCheck(['partner']), topicService.hasPermission(topicService.LEVELS.edit, null, [topicService.STATUSES.draft, topicService.STATUSES.ideation, topicService.STATUSES.inProgress, topicService.STATUSES.voting, topicService.STATUSES.followUp]), async function (req, res, next) {
        try {
            await _topicUpdate(req);

            return res.noContent();
        } catch (err) {
            return next(err);
        }
    });

    /**
     * Update (regenerate) Topic join token (TopicJoin) with a level
     *
     * @see https://github.com/citizenos/citizenos-fe/issues/311
     */
    app.put('/api/users/:userId/topics/:topicId/join', loginCheck(['partner']), topicService.hasPermission(topicService.LEVELS.admin, null, [topicService.STATUSES.draft, topicService.STATUSES.ideation, topicService.STATUSES.inProgress, topicService.STATUSES.voting, topicService.STATUSES.followUp]), asyncMiddleware(async function (req, res) {
        const level = req.body.level;
        if (!Object.values(topicService.JOIN_LEVELS).includes(level)) {
            return res.badRequest('Invalid value for property "level". Possible values are ' + Object.values(topicService.JOIN_LEVELS) + '.', 1);
        }

        const topicJoin = await topicService.updateTopicJoinToken(
            req.params.topicId,
            level,
            req.user.userId,
            {
                ip: req.ip,
                path: req.method + ' ' + req.path
            }
        );

        return res.ok(topicJoin);
    }));

    /**
     * Update level of an existing token WITHOUT regenerating the token
     *
     * @see https://github.com/citizenos/citizenos-fe/issues/311
     */
    app.put('/api/users/:userId/topics/:topicId/join/:token', loginCheck(['partner']), topicService.hasPermission(topicService.LEVELS.admin, null, [topicService.STATUSES.draft, topicService.STATUSES.ideation, topicService.STATUSES.inProgress, topicService.STATUSES.voting, topicService.STATUSES.followUp]), asyncMiddleware(async function (req, res) {
        const level = req.body.level;
        if (!Object.values(topicService.JOIN_LEVELS).includes(level)) {
            return res.badRequest('Invalid value for property "level". Possible values are ' + Object.values(topicService.JOIN_LEVELS) + '.', 1);
        }

        const topicJoin = await topicService.updateTopicJoinLevel(
            req.params.topicId,
            req.params.token,
            level,
            req.user.userId,
            {
                ip: req.ip,
                path: req.method + ' ' + req.path
            }
        );

        if (!topicJoin) {
            return res.notFound('Nothing found for topicId and token combination.');
        }

        return res.ok(topicJoin);
    }));

    /**
     * Delete Topic
     */
    app.delete('/api/users/:userId/topics/:topicId', loginCheck(['partner']), topicService.hasPermission(topicService.LEVELS.admin), async function (req, res, next) {
        try {
            const activityContext = {
                ip: req.ip,
                path: req.method + ' ' + req.path
            };

            await topicService.destroy(req.params.topicId, req.user.userId, activityContext);

            return res.ok();
        } catch (err) {
            return next(err);
        }
    });

    /**
     * Get all Topics User belongs to
     */
    app.get('/api/users/:userId/topics', loginCheck(['partner']), async function (req, res, next) {
        try {
            const result = await topicReadModelQuery.listUserTopics(req.user.userId, req.user.partnerId, req.query);

            return res.ok(result);
        } catch (e) {
            if (e.validationError) {
                return res.badRequest(e.message);
            }
            return next(e);
        }
    });

    /**
     * Topic list
     */
    app.get('/api/topics', async function (req, res, next) {
        try {
            const result = await topicReadModelQuery.listPublicTopics(req.query);

            if (!result) {
                return res.notFound();
            }

            return res.ok(result);
        } catch (e) {
            return next(e);
        }
    });
};
