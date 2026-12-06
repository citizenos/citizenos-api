'use strict';

/**
 * Public facade for the `identity` domain (auth + user + partner).
 * Only this file may be imported by other domains (enforced by ESLint boundary rules).
 *
 * @param {object} deps Identity domain internals
 * @returns {object} Public identity contract
 */
module.exports = function createIdentityFacade ({ authService, userService, partnerService, inviteResolverRegistry }) {
    return {
        CONNECTION_IDS: authService.CONNECTION_IDS,
        getUsersContactInfo: (userIds) => userService.getUsersContactInfo(userIds),
        registerInviteResolver: (type, resolverFn) => inviteResolverRegistry.register(type, resolverFn),
        findValidInvite: (inviteId, userId) => inviteResolverRegistry.resolveValidInvite(inviteId, userId),
        getPartnerById: (partnerId) => partnerService.getPartnerById(partnerId),
        getRegisteredInviteResolverTypes: () => inviteResolverRegistry.listTypes()
    };
};
