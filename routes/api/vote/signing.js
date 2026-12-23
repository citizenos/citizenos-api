'use strict';

module.exports = function (app) {
    const logger = app.get('logger');
    const loginCheck = app.get('middleware.loginCheck');
    const authTokenRestrictedUse = app.get('middleware.authTokenRestrictedUse');
    const voteService = app.get('voteService');
    const topicService = app.get('topicService');

    const buildActivityContext = (req) => ({
        ip: req.ip,
        method: req.method,
        path: req.path
    });

    const handleVoteSign = async function (req, res, next) {
        try {
            const result = await voteService.handleTopicVoteSign({
                topicId: req.params.topicId,
                voteId: req.params.voteId,
                token: req.body.token,
                signatureValue: req.body.signatureValue,
                authenticatedUserId: req.user ? req.user.userId : null,
                activityContext: buildActivityContext(req)
            });

            return res.ok(result);
        } catch (err) {
            return next(err);
        }
    };

    const handleVoteStatus = async function (req, res, next) {
        try {
            const result = await voteService.handleTopicVoteStatus({
                topicId: req.params.topicId,
                voteId: req.params.voteId,
                token: req.query.token,
                timeoutMs: req.query.timeoutMs || 5000,
                authenticatedUserId: req.user ? req.user.userId : null,
                activityContext: buildActivityContext(req)
            });

            if (result.isClosed) {
                return res.reload(result.message, result.statusCode, result.data);
            }

            return res.ok(result.message, result.statusCode, result.data);
        } catch (err) {
            return next(err);
        }
    };

    const pipeDownloadStream = function (req, res, stream) {
        const onResClose = () => {
            if (!res.writableEnded && typeof stream.destroy === 'function') {
                stream.destroy();
            }
        };
        res.on('close', onResClose);

        stream.on('error', (streamErr) => {
            logger.error('Download stream error', req.method, req.path, streamErr);
            res.removeListener('close', onResClose);
            if (!res.headersSent) {
                return res.status(500).end();
            }
            if (!res.writableEnded) {
                res.destroy(streamErr);
            }
        });

        return stream.pipe(res);
    };

    const handleDownloadBdocFinal = async function (req, res, next) {
        try {
            const { stream, filename, contentType } = await voteService.topicDownloadBdocFinal({
                topicId: req.params.topicId,
                voteId: req.params.voteId,
                include: req.query.include,
                accept: req.query.accept,
                userId: req.user ? req.user.userId : null,
                activityContext: buildActivityContext(req)
            });

            res.set('Content-disposition', `attachment; filename=${filename}`);
            res.set('Content-type', contentType);

            return pipeDownloadStream(req, res, stream);
        } catch (err) {
            return next(err);
        }
    };

    const handleDownloadZipFinal = async function (req, res, next) {
        try {
            const { stream, filename, contentType } = await voteService.topicDownloadZipFinal({
                topicId: req.params.topicId,
                voteId: req.params.voteId
            });

            res.set('Content-disposition', `attachment; filename=${filename}`);
            res.set('Content-type', contentType);

            return pipeDownloadStream(req, res, stream);
        } catch (err) {
            return next(err);
        }
    };

    /**
     * Vote (Authenticated)
     */
    app.post('/api/users/:userId/topics/:topicId/votes/:voteId', loginCheck(['partner']), topicService.hasPermission(topicService.LEVELS.read, true, [topicService.STATUSES.voting]), async function (req, res, next) {
        try {
            const { vote, options } = await voteService.handleTopicVotePreconditions({
                topicId: req.params.topicId,
                voteId: req.params.voteId,
                options: req.body.options
            });
            const activityContext = buildActivityContext(req);

            if (vote.authType === voteService.AUTH_TYPES.soft) {
                const { isClosed } = await voteService.handleTopicVoteSoft(vote, {
                    topicId: req.params.topicId,
                    userId: req.user.userId,
                    options,
                    activityContext
                });

                if (isClosed) {
                    return res.reload();
                }

                return res.ok();
            }

            const result = await voteService.handleTopicVoteHard(vote, {
                topicId: req.params.topicId,
                userId: req.user ? req.user.userId : null,
                certificate: req.body.certificate,
                pid: req.body.pid,
                phoneNumber: req.body.phoneNumber,
                countryCode: req.body.countryCode,
                activityContext
            });

            return res.ok(result.data, result.statusCode);
        } catch (err) {
            return next(err);
        }
    });

    /**
     * Sign a Vote (Authenticated)
     */
    app.post('/api/users/:userId/topics/:topicId/votes/:voteId/sign', loginCheck(['partner']), topicService.hasPermission(topicService.LEVELS.read, true, [topicService.STATUSES.voting]), handleVoteSign);

    /**
     * Get Vote signing status (Authenticated)
     */
    app.get('/api/users/:userId/topics/:topicId/votes/:voteId/status', loginCheck(['partner']), topicService.hasPermission(topicService.LEVELS.read, true, [topicService.STATUSES.voting]), handleVoteStatus);

    /**
     * Vote (Un-authenticated)
     */
    app.post('/api/topics/:topicId/votes/:voteId', async function (req, res, next) {
        try {
            const topic = await topicService.getById(req.params.topicId, null, {
                attributes: ['id', 'visibility', 'status']
            });
            if (!topic || topic.visibility !== topicService.VISIBILITY.public) {
                return res.unauthorised();
            }
            if (topic.status !== topicService.STATUSES.voting) {
                return res.forbidden('Voting is not allowed in current topic status.');
            }

            const { vote } = await voteService.handleTopicVotePreconditions({
                topicId: req.params.topicId,
                voteId: req.params.voteId,
                options: req.body.options
            });

            if (vote.authType === voteService.AUTH_TYPES.soft) {
                logger.warn('Un-authenticated Voting is not supported for Votes with authType === soft.');

                return res.badRequest('Un-authenticated Voting is not supported for Votes with authType === soft.');
            }

            const result = await voteService.handleTopicVoteHard(vote, {
                topicId: req.params.topicId,
                userId: req.user ? req.user.userId : null,
                certificate: req.body.certificate,
                pid: req.body.pid,
                phoneNumber: req.body.phoneNumber,
                countryCode: req.body.countryCode,
                activityContext: buildActivityContext(req)
            });

            return res.ok(result.data, result.statusCode);
        } catch (err) {
            return next(err);
        }
    });

    /**
     * Sign a Vote (Un-authenticated)
     */
    app.post('/api/topics/:topicId/votes/:voteId/sign', handleVoteSign);

    /**
     * Get Vote signing status (Un-authenticated)
     */
    app.get('/api/topics/:topicId/votes/:voteId/status', handleVoteStatus);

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
    app.get('/api/users/:userId/topics/:topicId/votes/:voteId/downloads/bdocs/final', authTokenRestrictedUse, handleDownloadBdocFinal);
    app.get('/api/users/:userId/topics/:topicId/votes/:voteId/downloads/zip/final', authTokenRestrictedUse, handleDownloadZipFinal);

    app.get('/api/topics/:topicId/votes/:voteId/downloads/bdocs/final', authTokenRestrictedUse, handleDownloadBdocFinal);
    app.get('/api/topics/:topicId/votes/:voteId/downloads/zip/final', authTokenRestrictedUse, handleDownloadZipFinal);
};
