'use strict';

const createTargetAdapterRegistry = require('./targetAdapterRegistry');
const createCommentsService = require('./services/comments.service');
const createCommentsFacade = require('./public');

/**
 * Instantiate the `comments` domain module and expose its service and public facade.
 *
 * @param {object} app Express/container application instance
 * @returns {object}
 */
module.exports = function createCommentsModule (app) {
    const targetAdapterRegistry = createTargetAdapterRegistry();
    const commentsService = createCommentsService(app, { targetAdapterRegistry });
    const facade = createCommentsFacade({ commentsService, targetAdapterRegistry });

    return {
        commentsService,
        facade
    };
};
