'use strict';

const createDiscussionService = require('./services/discussion.service');
const createDiscussionCommentTargetAdapter = require('./commentTargetAdapter');
const createDiscussionFacade = require('./public');

/**
 * Instantiate the `discussion` domain module and register its CommentTargetAdapter.
 *
 * @param {object} app Express/container application instance
 * @returns {object}
 */
module.exports = function createDiscussionModule (app) {
    const discussionService = createDiscussionService(app);
    const commentTargetAdapter = createDiscussionCommentTargetAdapter(app);
    const facade = createDiscussionFacade(discussionService);

    const commentsFacade = app.get('commentsFacade');
    if (commentsFacade && commentsFacade.registerTargetAdapter) {
        commentsFacade.registerTargetAdapter('discussion', commentTargetAdapter);
    }

    return {
        discussionService,
        commentTargetAdapter,
        facade
    };
};
