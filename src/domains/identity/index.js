'use strict';

const createInviteResolverRegistry = require('./inviteResolverRegistry');
const createPartnerService = require('./services/partner.service');
const createAuthService = require('./services/auth.service');
const createUserService = require('./services/user.service');
const createIdentityFacade = require('./public');

/**
 * Instantiate the `identity` domain module (`auth` + `user` + `partner`)
 * and return its services along with the public facade.
 *
 * @param {object} app Express/container application instance
 * @returns {object}
 */
module.exports = function createIdentityModule (app) {
    const inviteResolverRegistry = createInviteResolverRegistry();
    const partnerService = createPartnerService(app);
    const authService = createAuthService(app, { inviteResolverRegistry, partnerService });
    const userService = createUserService(app);
    const facade = createIdentityFacade({
        authService,
        userService,
        partnerService,
        inviteResolverRegistry
    });

    return {
        authService,
        userService,
        partnerService,
        facade
    };
};
