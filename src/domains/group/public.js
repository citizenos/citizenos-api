'use strict';

/**
 * Public facade for the `group` domain.
 *
 * @param {object} groupService Group domain service instance
 * @returns {object} Public group contract
 */
module.exports = function createGroupFacade (groupService) {
    return {
        LEVELS: groupService.LEVELS,
        VISIBILITY: groupService.VISIBILITY,
        JOIN_LEVELS: groupService.JOIN_LEVELS,
        getById: groupService.getById,
        getByIdPublic: groupService.getByIdPublic,
        list: groupService.list,
        listPublic: groupService.listPublic,
        findValidGroupInvite: groupService.findValidGroupInvite
    };
};
