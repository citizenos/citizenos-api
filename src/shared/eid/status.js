'use strict';

const EID_CONNECTION_IDS = {
    smartid: 'smartid',
    esteid: 'esteid'
};

/**
 * e-ID authentication status verification service (Smart-ID, Mobile-ID, Web-eID, ID-card proxy).
 * Zero DB model dependencies — operates purely on e-ID tokens, providers, and certificates.
 *
 * @param {object} deps Dependencies
 * @returns {object} e-ID status service
 */
const createEidStatusService = function ({
    config,
    jwt,
    cryptoLib,
    superagent,
    getSmartId,
    getMobileId,
    getWebEid
}) {
    const getAuthReqStatus = async (authType, token, timeoutMs) => {
        const tokenData = jwt.verify(token, config.session.publicKey, { algorithms: [config.session.algorithm] });
        const loginFlowData = cryptoLib.decrypt(config.session.secret, tokenData.sessionDataEncrypted);
        let authLib;
        let defaultErrorMessage;
        switch (authType) {
            case EID_CONNECTION_IDS.smartid:
                authLib = getSmartId();
                defaultErrorMessage = 'USER_REFUSED';
                break;
            case EID_CONNECTION_IDS.esteid:
                authLib = getMobileId();
                defaultErrorMessage = 'USER_CANCELLED';
                break;
        }
        const response = authLib ? await authLib.statusAuth(loginFlowData.sessionId, loginFlowData.sessionHash, timeoutMs) : null;
        if (!authLib) {
            throw new Error('Authentication provider is not configured');
        }
        if (response.error) {
            throw new Error(response.error, response.error.code);
        } else if (response.state === 'RUNNING') {
            return response.state;
        } else if (response.state === 'COMPLETE') {
            switch (response.result.endResult || response.result) {
                case 'OK': {
                    let personalInfo = response.personalInfo || (response.result && response.result.documentNumber ? response.result : response.attributes);
                    if (response.attributes) {
                        personalInfo = Object.assign({}, personalInfo, response.attributes);
                    }
                    if (response.result && response.result.documentNumber) {
                        personalInfo = Object.assign({}, personalInfo, { documentNumber: response.result.documentNumber });
                    }
                    if (!personalInfo.pid && personalInfo.documentNumber) {
                        personalInfo.pid = personalInfo.documentNumber;
                    }

                    if (loginFlowData.userId) {
                        personalInfo.userId = loginFlowData.userId;
                    }
                    return personalInfo;
                }
                default:
                    throw new Error(response.result?.endResult || response.result || defaultErrorMessage);
            }
        }
    };

    const getIdCardCert = async (res, token) => {
        try {
            const idReq = await superagent.get(config.services.idCard.serviceUrl)
                .query({ token })
                .set('X-API-KEY', config.services.idCard.apiKey);

            return idReq.body.data.user;
        } catch (error) {
            if (error?.response?.body?.status?.message) {
                const err = new Error(error.response.body.status.message, { cause: error });
                err.name = 'ValidationError';
                err.status = 400;
                throw err;
            }
            if (error instanceof Error) {
                throw error;
            }
            throw new Error(String(error), { cause: error });
        }
    };

    const getIdCardCertStatus = async (res, token, cert, req) => {
        const webEid = getWebEid();
        if (cert) {
            if (req && req.body && req.body.unverifiedCertificate === cert) {
                return webEid.verifyWebEidAuthToken(req, res, req.body);
            }
            return webEid.verifyHeaderCert(cert);
        } else {
            return getIdCardCert(res, token);
        }
    };

    return {
        getAuthReqStatus,
        getIdCardCert,
        getIdCardCertStatus
    };
};

module.exports = {
    EID_CONNECTION_IDS,
    createEidStatusService
};
