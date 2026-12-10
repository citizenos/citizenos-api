'use strict';

const createCertTrust = require('./certTrust');
const createWebEid = require('./webEid');
const { createSmartIdClient, createMobileIdClient } = require('./providers');
const { EID_CONNECTION_IDS, createEidStatusService } = require('./status');

/**
 * Shared e-ID infrastructure module (Smart-ID, Mobile-ID, Web-eID, X.509 TSL trust, status polling).
 * Phase 1 Task 2 of docs/DOMAIN_MODULARIZATION_PLAN.md.
 *
 * @param {object} app Express app
 * @returns {object} e-ID infrastructure bundle
 */
module.exports = function createEidModule(app) {
    const config = app.get('config');
    const crypto = app.get('crypto');
    const jwt = app.get('jwt');
    const cryptoLib = app.get('cryptoLib');
    const superagent = app.get('superagent');

    const certTrust = createCertTrust(app);
    const webEid = createWebEid(app, { certTrust });
    const smartId = createSmartIdClient({ config, crypto });
    const mobileId = createMobileIdClient({ config });

    const status = createEidStatusService({
        config,
        jwt,
        cryptoLib,
        superagent,
        getSmartId: () => app.get('smartId') || smartId,
        getMobileId: () => app.get('mobileId') || mobileId,
        getWebEid: () => app.get('webEid') || webEid
    });

    return {
        certTrust,
        webEid,
        smartId,
        mobileId,
        EID_CONNECTION_IDS,
        getAuthReqStatus: status.getAuthReqStatus,
        getIdCardCert: status.getIdCardCert,
        getIdCardCertStatus: status.getIdCardCertStatus
    };
};
