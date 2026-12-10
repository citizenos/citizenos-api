'use strict';

/**
 * Activity domain subscriber for `activity.recorded` events.
 * Dispatches activity notifications post-commit without coupling cosActivities directly to notifications.
 *
 * @param {object} app Express app
 * @param {object} [deps] Optional injected dependencies
 * @param {object} [deps.notifications] Notifications service instance
 * @returns {Function} Unsubscribe function
 */
module.exports = function registerNotificationsSubscriber (app, { notifications } = {}) {
    const eventBus = app.get('eventBus');
    if (!eventBus || typeof eventBus.subscribe !== 'function') {
        return () => {};
    }
    const getNotifications = () => notifications || app.get('notifications');

    return eventBus.subscribe('activity.recorded', async (envelope) => {
        const activity = envelope?.payload?.activity;
        if (!activity) {
            return;
        }

        const resolvedNotifications = getNotifications();
        if (resolvedNotifications && typeof resolvedNotifications.sendActivityNotifications === 'function') {
            return resolvedNotifications.sendActivityNotifications(activity);
        }
    });
};
