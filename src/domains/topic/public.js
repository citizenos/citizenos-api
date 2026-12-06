'use strict';

/**
 * Public facade for the `topic` domain.
 * See docs/DOMAIN_MODULARIZATION_PLAN.md section 4.2.
 *
 * @param {object} topicService Topic domain service instance
 * @returns {object}
 */
module.exports = function createTopicFacade (topicService) {
    return {
        STATUSES: topicService.STATUSES,
        VISIBILITY: topicService.VISIBILITY,
        LEVELS: topicService.LEVELS,
        activatePhase: (topicId, targetStatus, actor, tx = null, options = {}) =>
            topicService.activatePhase(topicId, targetStatus, actor, tx, options),
        ensureParticipant: (topicId, userId, tx = null) =>
            topicService.addUserAsMember(userId, topicId, tx),
        incrementCommentCount: (topicId, tx = null) =>
            topicService.incrementCommentCount(topicId, tx),
        getTopicSummary: (topicId, tx = null) =>
            topicService.getTopicSummary(topicId, tx),
        getVotingSnapshot: (topicId, tx = null, options = {}) =>
            topicService.getVotingSnapshot(topicId, tx, options),
        syncTopicAuthors: (topicId) =>
            topicService.syncTopicAuthors(topicId)
    };
};
