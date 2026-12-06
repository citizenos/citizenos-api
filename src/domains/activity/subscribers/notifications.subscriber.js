'use strict';

/**
 * Activity domain subscriber for `activity.recorded` events.
 * Dispatches activity notifications post-commit without coupling cosActivities directly to notifications.
 *
 * @param {object} app Express app
 * @returns {Function} Unsubscribe function
 */
module.exports = function registerNotificationsSubscriber(app) {
    const eventBus = app.get('eventBus');
    const getNotifications = () => app.get('notifications');

    return eventBus.subscribe('activity.recorded', async (envelope) => {
        const activity = envelope?.payload?.activity;
        if (!activity) {
            return;
        }

        const notifications = getNotifications();
        if (notifications && typeof notifications.sendActivityNotifications === 'function') {
            return notifications.sendActivityNotifications(activity);
        }
    });
};
