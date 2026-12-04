'use strict';

/**
 * Thin entry point. The Express composition root lives in src/bootstrap/createApp.js
 * (see docs/DOMAIN_MODULARIZATION_PLAN.md). Kept so that bin/www and tests keep working unchanged.
 */
module.exports = require('./src/bootstrap/createApp')();
