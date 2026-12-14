'use strict';

const {
    HEADER_NAME,
    sanitizeRequestId,
    generateRequestId,
    runWithRequestId
} = require('../../src/shared/utils/requestContext');

/**
 * Attach a unique request ID to each incoming HTTP request, echo it in X-Request-Id,
 * and bind the remainder of the request lifecycle to AsyncLocalStorage.
 *
 * @param {object} req Express request
 * @param {object} res Express response
 * @param {Function} next Express next callback
 * @returns {*}
 */
function requestIdMiddleware (req, res, next) {
    const incomingId = typeof req.get === 'function'
        ? req.get(HEADER_NAME)
        : req.headers?.[HEADER_NAME.toLowerCase()];
    const requestId = sanitizeRequestId(incomingId) || generateRequestId();

    req.id = requestId;
    res.setHeader(HEADER_NAME, requestId);

    return runWithRequestId(requestId, () => next());
}

module.exports = requestIdMiddleware;
