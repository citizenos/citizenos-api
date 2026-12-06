'use strict';

const REQUIRED_ADAPTER_METHODS = [
    'buildParentInclude',
    'verifyTargetForCreate',
    'verifyTargetForList',
    'linkCommentToTarget',
    'buildListSql',
    'buildVoteCountSql',
    'getModerateInclude',
    'resolveActivityTarget',
    'sendReportEmail'
];

/**
 * Dependency Inversion registry for CommentTargetAdapters.
 * Allows external domains (discussion, ideation) to plug into comments without circular model deps.
 *
 * @returns {object}
 */
module.exports = function createTargetAdapterRegistry () {
    const adapters = new Map();

    const normalizeType = (targetType) => String(targetType || '').trim().toLowerCase();

    const register = function (targetType, adapter) {
        const key = normalizeType(targetType);
        if (!key) {
            throw new Error('Comment targetType must be a non-empty string');
        }
        if (!adapter || typeof adapter !== 'object') {
            throw new Error(`Comment target adapter for "${key}" must be an object`);
        }
        for (const method of REQUIRED_ADAPTER_METHODS) {
            if (typeof adapter[method] !== 'function') {
                throw new Error(`Comment target adapter "${key}" is missing required method "${method}"`);
            }
        }
        adapters.set(key, adapter);
    };

    const get = function (targetType) {
        const key = normalizeType(targetType);
        const adapter = adapters.get(key);
        if (!adapter) {
            throw new Error(`No CommentTargetAdapter registered for targetType "${targetType}"`);
        }
        return adapter;
    };

    const listTypes = function () {
        return Array.from(adapters.keys());
    };

    return {
        register,
        get,
        listTypes
    };
};
