'use strict';

const createActivityService = require('./services/activity.service');
const createActivityLogService = require('./services/activityLog.service');
const createCosActivitiesService = require('./services/cosActivities.service');
const createNotificationsService = require('./services/notifications.service');
const createEmailComposerService = require('./services/emailComposer.service');
const createActivityFacade = require('./public');
const registerNotificationsSubscriber = require('./subscribers/notifications.subscriber');

/**
 * Instantiate the `activity` domain module (activities, transaction helper, notifications, email composer, subscriber).
 *
 * @param {object} app Express/container application instance
 * @returns {object}
 */
module.exports = function createActivityModule (app) {
    const notificationsService = app.get('notifications') || createNotificationsService(app);
    const cosActivitiesService = app.get('cosActivities') || createCosActivitiesService(app);
    const emailComposerService = app.get('email') || createEmailComposerService(app);
    const activityLogService = createActivityLogService(app);
    const activityService = createActivityService(app, { cosActivities: cosActivitiesService });

    registerNotificationsSubscriber(app, { notifications: notificationsService });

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
