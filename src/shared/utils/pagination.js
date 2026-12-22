'use strict';

const MAX_OFFSET = 2147483647;
const MAX_PAGE = 1000000;
const NON_NEGATIVE_INT_REGEX = /^\d+$/;

/**
 * Strictly parse a non-negative integer value within [0, max].
 * Rejects SQLi strings, negative numbers, floats, arrays, objects, and overflowing integers.
 *
 * @param {*} value
 * @param {number|null} [fallback=0]
 * @param {number} [max=MAX_OFFSET]
 * @returns {number|null}
 */
function parseNonNegativeInt (value, fallback = 0, max = MAX_OFFSET) {
    if (typeof value === 'number') {
        if (Number.isInteger(value) && value >= 0) {
            return Math.min(value, max);
        }
        return fallback;
    }

    if (typeof value === 'string') {
        const trimmed = value.trim();
        if (!NON_NEGATIVE_INT_REGEX.test(trimmed)) {
            return fallback;
        }
        const parsed = Number(trimmed);
        if (Number.isSafeInteger(parsed) && parsed >= 0) {
            return Math.min(parsed, max);
        }
        return fallback;
    }

    return fallback;
}

/**
 * Parse a SQL OFFSET value as a safe non-negative integer within [0, maxOffset].
 *
 * @param {*} value
 * @param {number} [fallback=0]
 * @param {number} [maxOffset=MAX_OFFSET]
 * @returns {number}
 */
function parseOffset (value, fallback = 0, maxOffset = MAX_OFFSET) {
    return parseNonNegativeInt(value, fallback, maxOffset);
}

/**
 * Parse a SQL LIMIT value as a safe positive integer within [1, maxLimit].
 *
 * @param {*} value
 * @param {number} defaultLimit
 * @param {number} maxLimit
 * @param {object} [options]
 * @param {'default'|'clamp'} [options.overMaxStrategy='default']
 * @returns {number}
 */
function parseLimit (value, defaultLimit, maxLimit, options = {}) {
    const parsed = parseNonNegativeInt(value, null, Number.MAX_SAFE_INTEGER);
    if (parsed === null || parsed < 1) {
        return defaultLimit;
    }
    if (parsed > maxLimit) {
        return options.overMaxStrategy === 'clamp' ? maxLimit : defaultLimit;
    }
    return parsed;
}

/**
 * Parse a 1-based page number as a safe positive integer within [1, maxPage].
 *
 * @param {*} value
 * @param {number|null} [fallback=1]
 * @param {number} [maxPage=MAX_PAGE]
 * @returns {number|null}
 */
function parsePage (value, fallback = 1, maxPage = MAX_PAGE) {
    const parsed = parseNonNegativeInt(value, null, maxPage);
    if (parsed === null || parsed < 1) {
        return fallback;
    }
    return parsed;
}

module.exports = {
    MAX_OFFSET,
    MAX_PAGE,
    parseNonNegativeInt,
    parseLimit,
    parseOffset,
    parsePage
};
