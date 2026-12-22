'use strict';

const createActivityService = require('./services/activity.service');
const createActivityLogService = require('./services/activityLog.service');
const createCosActivitiesService = require('./services/cosActivities.service');
const createNotificationsService = require('./services/notifications.service');
const createEmailComposerService = require('./services/emailComposer.service');
const createActivityFacade = require('./public');
const registerNotificationsSubscriber = require('./subscribers/notifications.subscriber');
const registerNewsletterSubscriber = require('./subscribers/newsletter.subscriber');
const registerUnreadCacheSubscriber = require('./subscribers/unreadCache.subscriber');

/**
 * Instantiate the `activity` domain module (activities, transaction helper, notifications, email composer, subscribers).
 *
 * @param {object} app Express/container application instance
 * @param {object} [options] Optional module settings
 * @param {boolean} [options.registerSubscribers=true] Whether to register EventBus subscribers in this process
 * @returns {object}
 */
module.exports = function createActivityModule (app, { registerSubscribers = true } = {}) {
    const notificationsService = app.get('notifications') || createNotificationsService(app);
    const cosActivitiesService = app.get('cosActivities') || createCosActivitiesService(app);
    const emailComposerService = app.get('email') || createEmailComposerService(app);
    const activityLogService = createActivityLogService(app);
    const activityService = createActivityService(app, { cosActivities: cosActivitiesService });

    if (registerSubscribers) {
        registerNotificationsSubscriber(app, { notifications: notificationsService });
        registerNewsletterSubscriber(app, { emailComposer: emailComposerService });
        registerUnreadCacheSubscriber(app);
    }

    const facade = createActivityFacade({
        activityService,
        activityLogService,
        cosActivitiesService,
        notificationsService,
        emailComposerService
    });

    return {
        activityService,
        activityLogService,
        cosActivitiesService,
        notificationsService,
        emailComposerService,
        facade
    };
};
