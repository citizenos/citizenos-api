'use strict';

/**
 * Topic domain subscriber for `activity.recorded` events.
 * Updates Topics.lastActivityAt asynchronously after transaction commit
 * instead of locking the Topics row inside cosActivities._saveActivity.
 *
 * @param {object} app Express app
 * @returns {Function} Unsubscribe function
 */
module.exports = function registerTopicActivitySubscriber(app) {
    const eventBus = app.get('eventBus');
    const Topic = app.get('models')?.Topic;
    const logger = app.get('logger');

    return eventBus.subscribe('activity.recorded', async (envelope) => {
        const topicIds = envelope?.payload?.topicIds;
        if (!Topic || !Array.isArray(topicIds) || !topicIds.length) {
            return;
        }

        try {
            const lastActivityAt = envelope.payload.createdAt ? new Date(envelope.payload.createdAt) : new Date();
            await Topic.update(
                {
                    lastActivityAt
                },
                {
                    where: {
                        id: topicIds
                    }
                }
            );
        } catch (err) {
            if (logger && typeof logger.error === 'function') {
                logger.error('Failed to update Topic.lastActivityAt on activity.recorded', topicIds, err);
            }
            throw err;
        }
    });
};
