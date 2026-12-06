'use strict';

/**
 * Compatibility shim — canonical implementation lives in src/domains/access/.
 *
 * @param {object} app Express app
 * @returns {object} Access facade
 */
module.exports = function (app) {
    return app.get('accessService') || require('../src/domains/access')(app);
};
