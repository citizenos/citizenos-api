'use strict';

const createObjectStorage = require('./objectStorage');

/**
 * Shared storage services (`objectStorage` + `cosS3`).
 *
 * @param {object} app Express/container application instance
 * @returns {{ objectStorage: object, cosS3: object|null }}
 */
module.exports = function createStorage (app) {
    const objectStorage = createObjectStorage(app);
    const cosS3 = app.get('cosS3') || null;

    return {
        objectStorage,
        cosS3
    };
};
