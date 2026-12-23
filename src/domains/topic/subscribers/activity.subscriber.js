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

    const IGNORED_OBJECT_TYPES = new Set([
        'UserNotificationSettings',
        'TopicInviteUser',
        'TopicReport',
        'CommentReport',
        'IdeaReport',
        'TopicMemberUser',
        'TopicMemberGroup'
    ]);

    return eventBus.subscribe('activity.recorded', async (envelope) => {
        const topicIds = envelope?.payload?.topicIds;
        if (!Topic || !Array.isArray(topicIds) || !topicIds.length) {
            return;
        }

        const data = envelope?.payload?.data;
        if (data?.type === 'Leave') {
            return;
        }
        const objectType = Array.isArray(data?.object)
            ? data.object[0]?.['@type']
            : data?.object?.['@type'];
        if (objectType && IGNORED_OBJECT_TYPES.has(objectType)) {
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
                    },
                    silent: true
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
