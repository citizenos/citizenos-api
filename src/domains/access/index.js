'use strict';

const createAccessService = require('./access.service');
const createAccessFacade = require('./public');

/**
 * Instantiate the `access` domain module and expose its public facade.
 *
 * @param {object} app Express app
 * @returns {object} Public access facade
 */
module.exports = function createAccessModule(app) {
    const accessService = createAccessService(app);

    return createAccessFacade(accessService);
};
