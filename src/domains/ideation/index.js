'use strict';

const createIdeationService = require('./services/ideation.service');
const createIdeaCommentTargetAdapter = require('./commentTargetAdapter');
const createIdeationFacade = require('./public');

/**
 * Instantiate the `ideation` domain module and register its CommentTargetAdapter.
 *
 * @param {object} app Express/container application instance
 * @returns {object}
 */
module.exports = function createIdeationModule (app) {
    const ideationService = createIdeationService(app);
    const commentTargetAdapter = createIdeaCommentTargetAdapter(app);
    const facade = createIdeationFacade(ideationService);

    const commentsFacade = app.get('commentsFacade');
    if (commentsFacade && commentsFacade.registerTargetAdapter) {
        commentsFacade.registerTargetAdapter('idea', commentTargetAdapter);
    }

    return {
        ideationService,
        commentTargetAdapter,
        facade
    };
};
