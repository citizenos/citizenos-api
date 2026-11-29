'use strict';

/**
 * User related internal API-s
 */

module.exports = function (app) {
    const models = app.get('models');

    const authApiKey = app.get('middleware.authApiKey');
    const userLib = app.get('userService');

    /**
     * Get update user etherpad authorID
     */

    app.put('/api/internal/users/:userId', authApiKey, async function (req, res, next) {
        const authorData = req.body;
        if (!authorData || !authorData.userId || !authorData.authorID) {
            return res.badRequest('Missing userId or authorID');
        }
        try {
            await userLib.updateUserAuthorId(authorData.userId, authorData.authorID);
            return res.ok();
        } catch (err) {
            return next(err);
        }
    });
};
