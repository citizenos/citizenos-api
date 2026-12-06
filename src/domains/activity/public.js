'use strict';

/**
 * Public facade for the `activity` domain.
 *
 * @param {object} deps Activity domain services
 * @returns {object} Public activity contract
 */
module.exports = function createActivityFacade ({ activityService, activityLogService, cosActivitiesService, notificationsService, emailComposerService }) {
    return {
        withTransaction: activityLogService.withTransaction,
        parseActivitiesResults: activityService.parseActivitiesResults,
        buildActivityFeedIncludeString: activityService.buildActivityFeedIncludeString,
        cosActivities: cosActivitiesService,
        notifications: notificationsService,
        email: emailComposerService
    };
};
