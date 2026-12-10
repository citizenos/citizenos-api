'use strict';

const createSigningService = require('./services/signing.service');
const createVoteService = require('./services/vote.service');
const createVotesFacade = require('./public');
const registerVotesTopicStatusSubscriber = require('./subscribers/topicStatus.subscriber');

/**
 * Instantiate the `votes` domain module (core voting, signing, and event subscribers).
 *
 * @param {object} app Express/container application instance
 * @param {object} [options] Optional module settings
 * @param {boolean} [options.registerSubscribers=true] Whether to register EventBus subscribers in this process
 * @returns {object}
 */
module.exports = function createVotesModule (app, { registerSubscribers = true } = {}) {
    const signingService = createSigningService(app);
    const voteService = createVoteService(app, { signingService });
    const facade = createVotesFacade(voteService);

    if (registerSubscribers) {
        registerVotesTopicStatusSubscriber(app, { signingService });
    }

    return {
        voteService,
        signingService,
        facade
    };
};
