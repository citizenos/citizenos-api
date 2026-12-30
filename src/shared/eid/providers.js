'use strict';

const nodeCrypto = require('crypto');

/**
 * Initialize Smart-ID REST client with empty-input createHash workaround.
 *
 * @param {object} deps Dependencies
 * @param {object} deps.config Application config
 * @param {object} [deps.crypto] Crypto module
 * @returns {object|null} Initialized Smart-ID client or null if unconfigured
 */
const createSmartIdClient = function ({ config, crypto = nodeCrypto }) {
    if (!config?.services?.smartId) {
        return null;
    }

    // Workaround for smart-id-rest@2.0.1 where createHash() hashes '' when called without input (fixed challengeID 7974)
    const smartIdUtils = require('smart-id-rest/dist/utils');
    if (smartIdUtils && typeof smartIdUtils.createHash === 'function' && !smartIdUtils.createHash.__cosPatched) {
        const origCreateHash = smartIdUtils.createHash;
        const patchedCreateHash = function (input, hashType = 'sha256') {
            const hasInput = input !== undefined && input !== null && String(input).length > 0;
            const effectiveInput = hasInput
                ? input
                : crypto.randomBytes(32).toString('hex');
            return origCreateHash(effectiveInput, hashType);
        };
        patchedCreateHash.__cosPatched = true;
        smartIdUtils.createHash = patchedCreateHash;
    }

    const smartId = require('smart-id-rest')();
    smartId.init({
        hostname: config.services.smartId.hostname,
        apiPath: config.services.smartId.apiPath,
        authorizeToken: config.services.smartId.authorizeToken,
        relyingPartyUUID: config.services.smartId.relyingPartyUUID,
        replyingPartyName: config.services.smartId.relyingPartyName || config.services.smartId.replyingPartyName,
        issuers: config.services.signature?.certificates?.issuers
    });

    return smartId;
};

/**
 * Initialize Mobile-ID REST client.
 *
 * @param {object} deps Dependencies
 * @param {object} deps.config Application config
 * @returns {object|null} Initialized Mobile-ID client or null if unconfigured
 */
const createMobileIdClient = function ({ config }) {
    if (!config?.services?.mobileId) {
        return null;
    }

    const mobileId = require('mobiil-id-rest')();
    mobileId.init({
        hostname: config.services.mobileId.hostname,
        apiPath: config.services.mobileId.apiPath,
        authorizeToken: config.services.mobileId.authorizeToken,
        relyingPartyUUID: config.services.mobileId.relyingPartyUUID,
        replyingPartyName: config.services.mobileId.relyingPartyName || config.services.mobileId.replyingPartyName,
        issuers: config.services.signature?.certificates?.issuers
    });

    return mobileId;
};

module.exports = {
    createSmartIdClient,
    createMobileIdClient
};
