'use strict';

/**
 * Public facade for the `access` domain (Shared Kernel).
 * Only this file may be imported by other domains (enforced by ESLint boundary rules).
 *
 * @param {object} accessService Access domain service instance
 * @returns {object} Public access contract
 */
module.exports = function createAccessFacade(accessService) {
    return {
        _topicPermission: accessService._topicPermission,
        hasTopicPermission: accessService.hasTopicPermission,
        hasTopicVisibility: accessService.hasTopicVisibility,
        isModerator: accessService.isModerator,
        hasModeratorPermission: accessService.hasModeratorPermission,
        _groupPermission: accessService._groupPermission,
        hasGroupPermission: accessService.hasGroupPermission,
        getInternalTopicPermission: accessService.getInternalTopicPermission,
        getEffectiveTopicMembers: accessService.getEffectiveTopicMembers,
        getEffectiveGroupMembers: accessService.getEffectiveGroupMembers,
        getModerators: accessService.getModerators,
        getTopicMemberUserIds: accessService.getTopicMemberUserIds,
        getGroupMemberUserIds: accessService.getGroupMemberUserIds,
        buildUserTopicAccessFilter: accessService.buildUserTopicAccessFilter
    };
};
