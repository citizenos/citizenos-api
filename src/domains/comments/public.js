'use strict';

/**
 * Public facade for the `comments` domain.
 * External domains (`discussion`, `ideation`) register their `CommentTargetAdapter` here.
 *
 * @param {object} deps Comments domain internals
 * @returns {object} Public comments contract
 */
module.exports = function createCommentsFacade ({ commentsService, targetAdapterRegistry }) {
    return {
        registerTargetAdapter: (targetType, adapter) => targetAdapterRegistry.register(targetType, adapter),
        getRegisteredTargetTypes: () => targetAdapterRegistry.listTypes(),
        forTarget: (targetType) => commentsService({ targetType })
    };
};
