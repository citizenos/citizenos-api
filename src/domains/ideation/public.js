'use strict';

/**
 * Public facade for the `ideation` domain.
 *
 * @param {object} ideationService Ideation domain service instance
 * @returns {object}
 */
module.exports = function createIdeationFacade (ideationService) {
    return {
        ATTACHMENT_TYPES: ideationService.ATTACHMENT_TYPES,
        getById: ideationService.getById,
        getParticipants: ideationService.getParticipants,
        verifyTopicIdeation: ideationService.verifyTopicIdeation,
        verifyPublicTopicIdeation: ideationService.verifyPublicTopicIdeation,
        verifyIdeaInTopic: ideationService.verifyIdeaInTopic,
        verifyPublicIdeaInTopic: ideationService.verifyPublicIdeaInTopic
    };
};
