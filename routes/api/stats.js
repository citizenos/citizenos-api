'use strict';

/**
 * Statistics related routes
 *
 * @param {object} app Express App object
 */

module.exports = function (app) {
    const statsQuery = app.get('statsQuery');
    const logger = app.get('logger');

    app.get('/api/stats', async function (req, res, next) {
        logger.info(`REQIP: ${req.ip}`);

        try {
            const results = await statsQuery.getPlatformStats();

            return res.ok(results);
        } catch (err) {
            return next(err);
        }
    });
};
