'use strict';

/**
 * Activity domain subscriber for `activity.recorded` events.
 * Bumps Redis unread version keys (`u:`, `t:`, `g:`) post-commit so short-TTL unread caches
 * across all web dynos see new activities immediately.
 *
 * @param {object} app Express/runtime app
 * @returns {Function} Unsubscribe function
 */
module.exports = function registerUnreadCacheSubscriber (app) {
    const eventBus = app.get('eventBus');
    if (!eventBus || typeof eventBus.subscribe !== 'function') {
        return () => {};
    }

    const getRedisCache = () => app.get('redisCache') || app.get('redis');

    return eventBus.subscribe('activity.recorded', async (envelope) => {
        const activity = envelope?.payload?.activity;
        if (!activity) {
            return;
        }

        const redisCache = getRedisCache();
        if (!redisCache || typeof redisCache.bumpActivityUnreadVersions !== 'function') {
            return;
        }

        const keys = [];
        const actorId = activity.actorId || activity.data?.actor?.id;
        const actorType = activity.actorType || activity.data?.actor?.type;
        if (actorType === 'User' && actorId) {
            keys.push(`u:${actorId}`);
        }
        if (Array.isArray(activity.userIds)) {
            activity.userIds.forEach((uid) => {
                if (uid) keys.push(`u:${uid}`);
            });
        }
        const topicIds = Array.isArray(envelope?.payload?.topicIds)
            ? envelope.payload.topicIds
            : activity.topicIds;
        if (Array.isArray(topicIds)) {
            topicIds.forEach((tid) => {
                if (tid) keys.push(`t:${tid}`);
            });
        }
        if (Array.isArray(activity.groupIds)) {
            activity.groupIds.forEach((gid) => {
                if (gid) keys.push(`g:${gid}`);
            });
        }

        if (keys.length > 0) {
            await redisCache.bumpActivityUnreadVersions(keys);
        }
    });
};
