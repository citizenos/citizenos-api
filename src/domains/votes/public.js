'use strict';

/**
 * Public facade for the `votes` domain.
 *
 * @param {object} voteService Vote domain service instance
 * @returns {object} Public votes contract
 */
module.exports = function createVotesFacade (voteService) {
    return {
        AUTH_TYPES: voteService.AUTH_TYPES,
        getVoteResults: voteService.getVoteResults,
        getVotesResultsByVoteIds: voteService.getVotesResultsByVoteIds,
        getAllVotesResults: voteService.getAllVotesResults,
        getBdocURL: voteService.getBdocURL,
        getZipURL: voteService.getZipURL,
        sendPendingVoteReminders: voteService.sendPendingVoteReminders
    };
};
