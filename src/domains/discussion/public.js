'use strict';

/**
 * Public facade for the `discussion` domain.
 *
 * @param {object} discussionService Discussion domain service instance
 * @returns {object}
 */
module.exports = function createDiscussionFacade (discussionService) {
    return {
        getById: discussionService.getById,
        getParticipants: discussionService.getParticipants,
        verifyVisibleDiscussion: discussionService.verifyVisibleDiscussion,
        verifyTopicDiscussion: discussionService.verifyTopicDiscussion
    };
};
