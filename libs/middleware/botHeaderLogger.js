'use strict';

const BOT_UA_REGEX = /(bot|crawl|spider|slurp|mediapartners|facebookexternalhit|twitterbot|whatsapp|linkedinbot)/i;

/**
 * Middleware to log bot req headers safely
 *
 * @param {object} req Express request object
 * @param {object} res Express response object
 * @param {function} next Next middleware function
 *
 * @returns {void}
 */
module.exports = function (req, res, next) {
    const app = req.app;
    const logger = app.get('logger');
    const userAgent = req.headers['user-agent'] || '';

    logger.info('User agent', req.method, req.path, userAgent);

    if (BOT_UA_REGEX.test(userAgent)) {
        logger.info('BOT HEADER', req.method, req.path, userAgent);
    }

    return next();
};
