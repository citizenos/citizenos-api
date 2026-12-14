'use strict';

const { AsyncLocalStorage } = require('async_hooks');
const crypto = require('crypto');

const HEADER_NAME = 'X-Request-Id';
const REQUEST_ID_PATTERN = /^[a-zA-Z0-9._-]{1,128}$/;

const requestIdStorage = new AsyncLocalStorage();

/**
 * Validate and normalize an incoming request ID header value.
 * Rejects empty, oversized, or control/whitespace-containing values to prevent log/header injection.
 *
 * @param {*} raw
 * @returns {string|null}
 */
function sanitizeRequestId (raw) {
    if (typeof raw !== 'string') {
        return null;
    }
    const trimmed = raw.trim();
    if (!REQUEST_ID_PATTERN.test(trimmed)) {
        return null;
    }
    return trimmed;
}

/**
 * Generate a cryptographically random unique request ID.
 *
 * @returns {string}
 */
function generateRequestId () {
    return crypto.randomUUID();
}

/**
 * Execute a callback inside an AsyncLocalStorage context bound to requestId.
 *
 * @param {string} requestId
 * @param {Function} fn
 * @returns {*}
 */
function runWithRequestId (requestId, fn) {
    return requestIdStorage.run(requestId, fn);
}

/**
 * Get the current request ID from AsyncLocalStorage, or null if outside a request context.
 *
 * @returns {string|null}
 */
function getRequestId () {
    return requestIdStorage.getStore() || null;
}

module.exports = {
    HEADER_NAME,
    sanitizeRequestId,
    generateRequestId,
    runWithRequestId,
    getRequestId
};
