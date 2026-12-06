'use strict';

/**
 * Votes domain subscribers for topic status transitions.
 * Decouples `topic` updates from `votes` signing container creation/cleanup.
 *
 * @param {object} app Express/container application instance
 * @param {object} [deps] Optional injected dependencies
 * @param {object} [deps.signingService] Signing service instance
 * @returns {Function} Unsubscribe cleanup function
 */
module.exports = function registerVotesTopicStatusSubscriber (app, { signingService } = {}) {
    const eventBus = app.get('eventBus');
    if (!eventBus || typeof eventBus.subscribe !== 'function') {
        return () => {};
    }

    const models = app.get('models');
    const logger = app.get('logger');
    const getTopicFacade = () => app.get('topicFacade');
    const getSigning = () => signingService || app.get('cosSignature');

    const unsubStatusChanged = eventBus.subscribe('topic.statusChanged', async (envelope) => {
        const { topicId, isTransitioningToVoting, voteId } = envelope?.payload || {};
        if (!isTransitioningToVoting || !topicId) {
            return;
        }

        const { Vote, TopicVote, VoteOption, VoteUserContainer, sequelize: db } = models;
        const topicFacade = getTopicFacade();
        const topic = topicFacade && topicFacade.getTopicSummary
            ? await topicFacade.getTopicSummary(topicId)
            : null;
        if (!topic) {
            return;
        }

        let vote = null;
        if (voteId) {
            vote = await Vote.findByPk(voteId);
        } else {
            const topicVote = await TopicVote.findOne({ where: { topicId } });
            if (topicVote) {
                vote = await Vote.findByPk(topicVote.voteId);
            }
        }

        if (!vote || vote.authType !== Vote.AUTH_TYPES.hard) {
            return;
        }

        const existingVoterContainers = await VoteUserContainer.count({
            where: { voteId: vote.id }
        });
        if (existingVoterContainers > 0) {
            return;
        }

        const voteOptions = await VoteOption.findAll({
            where: { voteId: vote.id }
        });
        if (!voteOptions.length) {
            return;
        }

        const signing = getSigning();
        if (!signing || typeof signing.createVoteFiles !== 'function') {
            return;
        }

        try {
            await db.transaction((t) => signing.createVoteFiles(topic, vote, voteOptions, t));
        } catch (err) {
            if (logger && typeof logger.error === 'function') {
                logger.error('Failed to create vote files on topic.statusChanged', topicId, vote.id, err);
            }
            throw err;
        }
    });

    const unsubReopened = eventBus.subscribe('topic.reopenedForVoting', async (envelope) => {
        const { topicId, voteId } = envelope?.payload || {};
        if (!topicId) {
            return;
        }

        const signing = getSigning();
        if (!signing || typeof signing.deleteFinalBdoc !== 'function') {
            return;
        }

        if (voteId) {
            await signing.deleteFinalBdoc(topicId, voteId);
            return;
        }

        const { TopicVote } = models;
        const topicVotes = await TopicVote.findAll({ where: { topicId } });
        for (const tv of topicVotes) {
            await signing.deleteFinalBdoc(topicId, tv.voteId);
        }
    });

    return () => {
        unsubStatusChanged();
        unsubReopened();
    };
};
