'use strict';

module.exports = function (app) {
    const loginCheck = app.get('middleware.loginCheck');
    const topicService = app.get('topicService');

    /**
     * Report a Topic
     *
     * @see https://github.com/citizenos/citizenos-api/issues/5
     */
    app.post(
        ['/api/users/:userId/topics/:topicId/reports', '/api/topics/:topicId/reports'],
        loginCheck(['partner']),
        topicService.hasVisibility(topicService.VISIBILITY.public),
        async function (req, res, next) {
            try {
                const topicReport = await topicService.createTopicReport({
                    topicId: req.params.topicId,
                    type: req.body.type,
                    text: req.body.text,
                    creatorId: req.user.userId,
                    creatorIp: req.ip
                });

                return res.ok(topicReport);
            } catch (err) {
                return next(err);
            }
        }
    );

    /**
     * Read Topic Report
     *
     * @see https://github.com/citizenos/citizenos-api/issues/5
     */
    app.get(
        ['/api/topics/:topicId/reports/:reportId', '/api/users/:userId/topics/:topicId/reports/:reportId'],
        loginCheck(),
        topicService.hasVisibility(topicService.VISIBILITY.public),
        topicService.hasPermissionModerator(),
        async function (req, res, next) {
            try {
                const topicReport = await topicService.readTopicReport({
                    topicId: req.params.topicId,
                    reportId: req.params.reportId
                });

                return res.ok(topicReport);
            } catch (err) {
                return next(err);
            }
        }
    );

    /**
     * Moderate a Topic - moderator approves a report, thus applying restrictions to the Topic
     */
    app.post(
        ['/api/topics/:topicId/reports/:reportId/moderate', '/api/users/:userId/topics/:topicId/reports/:reportId/moderate'],
        loginCheck(),
        topicService.hasVisibility(topicService.VISIBILITY.public),
        topicService.hasPermissionModerator(),
        async function (req, res, next) {
            try {
                const topicReportSaved = await topicService.moderateTopicReport({
                    topicId: req.params.topicId,
                    reportId: req.params.reportId,
                    moderatedById: req.user.userId,
                    type: req.body.type,
                    text: req.body.text
                });

                return res.ok(topicReportSaved);
            } catch (err) {
                return next(err);
            }
        }
    );

    /**
     * Send a Topic report for review - User lets Moderators know that the violations have been corrected
     */
    app.post(
        ['/api/users/:userId/topics/:topicId/reports/:reportId/review', '/api/topics/:topicId/reports/:reportId/review'],
        loginCheck(['partner']),
        topicService.hasPermission(topicService.LEVELS.read),
        async function (req, res, next) {
            try {
                await topicService.reviewTopicReport({
                    topicId: req.params.topicId,
                    reportId: req.params.reportId,
                    text: req.body.text
                });

                return res.ok();
            } catch (err) {
                return next(err);
            }
        }
    );

    /**
     * Resolve a Topic report - mark the Topic report as fixed, thus lifting restrictions on the Topic
     *
     * @see https://app.citizenos.com/en/topics/ac8b66a4-ca56-4d02-8406-5e19da73d7ce?argumentsPage=1
     */
    app.post(
        ['/api/topics/:topicId/reports/:reportId/resolve', '/api/users/:userId/topics/:topicId/reports/:reportId/resolve'],
        loginCheck(),
        topicService.hasVisibility(topicService.VISIBILITY.public),
        topicService.hasPermissionModerator(),
        async function (req, res, next) {
            try {
                await topicService.resolveTopicReport({
                    topicId: req.params.topicId,
                    reportId: req.params.reportId,
                    resolvedById: req.user.userId
                });

                return res.ok();
            } catch (err) {
                return next(err);
            }
        }
    );
};
