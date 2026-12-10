'use strict';

/**
 * Topic related internal API-s
 */

module.exports = function (app) {
    const authApiKey = app.get('middleware.authApiKey');
    const cosEtherpad = app.get('cosEtherpad');
    const accessService = app.get('accessService');
    const topicService = app.get('topicService');

    /**
     * Get Topic permissions for a User
     */
    app.get('/api/internal/topics/:topicId/permissions', authApiKey, async function (req, res, next) {
        const topicId = req.params.topicId;
        const userId = req.query.userId;
        try {
            const permissions = await accessService.getInternalTopicPermission(topicId, userId);

            if (permissions.level !== topicService.LEVELS.none && cosEtherpad && cosEtherpad.ensureTopicPad) {
                await cosEtherpad.ensureTopicPad(topicId);
            }

            return res.ok(permissions);
        } catch (err) {
            return next(err);
        }
    });
};
