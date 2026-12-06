'use strict';

const createGroupService = require('./services/group.service');
const createGroupFacade = require('./public');

/**
 * Instantiate the `group` domain module and register its invite resolver with `identity`.
 *
 * @param {object} app Express/container application instance
 * @returns {object}
 */
module.exports = function createGroupModule (app) {
    const groupService = createGroupService(app);
    const facade = createGroupFacade(groupService);

    const identityService = app.get('identityService');
    if (identityService && identityService.registerInviteResolver) {
        identityService.registerInviteResolver('group', groupService.findValidGroupInvite);
    }

    return {
        groupService,
        facade
    };
};
