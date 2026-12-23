'use strict';

module.exports = function (app) {
    const logger = app.get('logger');
    const cryptoLib = app.get('cryptoLib');
    const eid = app.get('eid');
    const smartId = eid.smartId;
    const mobileId = eid.mobileId;
    const webEid = eid.webEid;
    const { getAuthReqStatus, getIdCardCert } = eid;
    const config = app.get('config');
    const jwt = app.get('jwt');
    const rateLimiter = app.get('rateLimiter');
    const authService = app.get('authService');

    const {
        CONNECTION_IDS,
        getUserByPersonalId,
        setAuthCookie
    } = authService;

    const resolveEidErrorStatus = (err) => {
        const raw = err?.code ?? err?.response?.status ?? err?.status;
        const status = Number(raw);
        return Number.isInteger(status) ? status : null;
    };

    app.post('/api/auth/smartid/init', rateLimiter(50), async function (req, res, next) {
        if (!smartId) {
            return res.notImplemented('Smart-ID authentication is not configured');
        }
        const pid = req.body.pid;
        const countryCode = req.body.countryCode;
        const userId = req.body.userId;

        if (!pid) {
            return res.badRequest('Smart-ID athentication requires users pid', 1);
        }
        try {
            const sessionData = await smartId.authenticate(pid, countryCode);
            sessionData.userId = userId;
            const sessionDataEncrypted = { sessionDataEncrypted: cryptoLib.encrypt(config.session.secret, sessionData) };
            const token = jwt.sign(sessionDataEncrypted, config.session.privateKey, {
                expiresIn: '5m',
                algorithm: config.session.algorithm
            });

            return res.ok({
                challengeID: sessionData.challengeID,
                token: token
            }, 1);
        } catch (e) {
            const status = resolveEidErrorStatus(e);
            if (status === 404) {
                return res.notFound();
            }
            if (status === 400) {
                return res.badRequest(e.message);
            }
            if (status !== null && status > 400 && status < 500) {
                logger.error('Smart-ID authentication failed', status, e.message);
                return res.badRequest(e.message);
            }

            return next(e);
        }
    });

    app.get('/api/auth/smartid/status', async function (req, res, next) {
        if (!smartId) {
            return res.notImplemented('Smart-ID authentication is not configured');
        }
        const token = req.query.token;
        const timeoutMs = req.query.timeoutMs || 5000;
        if (!token) {
            return res.badRequest('Smart-ID login has not been started. "token" is required.', 2);
        }

        try {
            const personalInfo = await getAuthReqStatus(CONNECTION_IDS.smartid, token, timeoutMs);
            if (personalInfo === 'RUNNING') {
                return res.ok('Log in progress', 1);
            }
            const userData = await getUserByPersonalId(personalInfo, CONNECTION_IDS.smartid, req);
            const user = userData[0];
            const created = userData[1];
            setAuthCookie(req, res, user.id);

            return res.ok(user, created);
        } catch (error) {
            let errorCode;
            let message;
            switch (error.message) {
                case 'USER_REFUSED':
                case 'USER_REFUSED_DISPLAYTEXTANDPIN':
                case 'USER_REFUSED_VC_CHOICE':
                case 'USER_REFUSED_CONFIRMATIONMESSAGE':
                case 'USER_REFUSED_CONFIRMATIONMESSAGE_WITH_SHORT_TEXT':
                case 'USER_REFUSED_CERT_CHOICE':
                    errorCode = 10;
                    message = 'User refused';
                    break;
                case 'TIMEOUT':
                    errorCode = 11;
                    message = 'The transaction has expired';
                    break;
                case 'WRONG_VC':
                case 'DOCUMENT_UNUSABLE':
                case 'REQUIRED_INTERACTION_NOT_SUPPORTED_BY_APP':
                    return res.badRequest(error.message);
            }
            if ((error && error.name === 'ValidationError') || errorCode) {
                return res.badRequest(message || error.message, errorCode);
            }
            const status = resolveEidErrorStatus(error);
            if (status === 404) {
                return res.notFound();
            }
            if (status !== null && status >= 400 && status < 500) {
                return res.badRequest(error.message);
            }
            return next(error);
        }
    });

    const idCardAuth = async function (req, res, next) {
        const headerCert = req.headers['x-ssl-client-cert'];
        const bodyCert = req.body.unverifiedCertificate;
        const token = req.query.token || req.body.token; // Token to access the ID info service
        const userId = req.query.userId;

        const cert = headerCert || bodyCert;

        if (headerCert && (config.services.idCard || config.services?.trustClientCertHeader !== true)) {
            logger.error('X-SSL-Client-Cert header is not allowed unless trusted proxy certificate verification is explicitly enabled.');
            return res.badRequest('X-SSL-Client-Cert header is not allowed when ID-card proxy service is enabled.');
        }
        if (!token && !cert) {
            logger.warn('Missing required parameter "token" OR certificate in X-SSL-Client-Cert header. One must be provided!', req.path);
            return res.badRequest('Missing required parameter "token" OR certificate in X-SSL-Client-Cert header. One must be provided!');
        }

        try {
            let personalInfo;
            if (bodyCert) {
                personalInfo = await webEid.verifyWebEidAuthToken(req, res, req.body);
            } else if (headerCert) {
                personalInfo = await webEid.verifyHeaderCert(headerCert);
            } else {
                personalInfo = await getIdCardCert(res, token);
            }
            personalInfo.userId = userId;
            const userData = await getUserByPersonalId(personalInfo, CONNECTION_IDS.esteid, req);
            const user = userData[0];
            const created = userData[1];
            setAuthCookie(req, res, user.id);

            return res.ok(user, created);
        } catch (e) {
            if (e.name === 'ValidationError') {
                return res.badRequest(e.message);
            }

            return next(e);
        }
    };

    /**
     * Authenticate using ID-card
     *
     * GET support due to the fact that FF does not send credentials for preflight requests.
     *
     * @see https://bugs.chromium.org/p/chromium/issues/detail?id=775438
     * @see https://bugzilla.mozilla.org/show_bug.cgi?id=1019603
     */
    app.get('/api/auth/id/init', rateLimiter(50), async function (req, res, next) {
        try {
            const nonce = await webEid.issueNonce(req, res);

            return res.ok({
                nonce
            });
        } catch (error) {
            return next(error);
        }
    });

    app.post('/api/auth/id', rateLimiter(50), idCardAuth);
    app.get('/api/auth/id', rateLimiter(50), idCardAuth);

    /**
     * Start Mobiil-ID authentication
     *
     * Initializes Mobiil-ID authentication. For login, client is supposed to poll /api/auth/mobile/status to check if authentication succeeded
     */
    app.post('/api/auth/mobile/init', rateLimiter(50), async function (req, res, next) {
        if (!mobileId) {
            return res.notImplemented('Mobiil-ID authentication is not configured');
        }
        const pid = req.body.pid;
        const phoneNumber = req.body.phoneNumber;
        const userId = req.body.userId;

        if (!pid || !phoneNumber) {
            return res.badRequest('mID athentication requires users phoneNumber+pid', 1);
        }
        try {
            const sessionData = await mobileId.authenticate(pid, phoneNumber, null);
            sessionData.userId = userId;
            const sessionDataEncrypted = { sessionDataEncrypted: cryptoLib.encrypt(config.session.secret, sessionData) };
            const token = jwt.sign(sessionDataEncrypted, config.session.privateKey, {
                expiresIn: '5m',
                algorithm: config.session.algorithm
            });

            return res.ok({
                challengeID: sessionData.challengeID,
                token: token
            }, 1);
        } catch (e) {
            logger.error(e);
            const status = resolveEidErrorStatus(e);
            if (status === 404) {
                return res.notFound();
            }
            if (status !== null && status >= 400 && status < 500) {
                return res.badRequest(e.message);
            }

            return next(e);
        }
    });

    /**
     * Check Mobiil-ID authentication status
     */
    app.get('/api/auth/mobile/status', async function (req, res, next) {
        if (!mobileId) {
            return res.notImplemented('Mobiil-ID authentication is not configured');
        }
        const token = req.query.token;
        const timeoutMs = req.query.timeoutMs || 5000;
        if (!token) {
            return res.badRequest('Mobile ID signing has not been started. "token" is required.', 2);
        }

        try {
            const personalInfo = await getAuthReqStatus(CONNECTION_IDS.esteid, token, timeoutMs);
            if (personalInfo === 'RUNNING') {
                return res.ok('Log in progress', 1);
            }
            const userData = await getUserByPersonalId(personalInfo, CONNECTION_IDS.esteid, req);
            const user = userData[0];
            const created = userData[1];
            setAuthCookie(req, res, user.id);

            return res.ok(user, created);
        } catch (error) {
            let errorCode;
            let message;
            switch (error.message) {
                case 'USER_CANCELLED':
                    errorCode = 10;
                    message = 'User has cancelled the log in process';
                    break;
                case 'TIMEOUT':
                    errorCode = 11;
                    message = 'There was a timeout, i.e. end user did not confirm or refuse the operation within maximum time frame allowed (can change, around two minutes).';
                    break;
                case 'SIGNATURE_HASH_MISMATCH':
                    errorCode = 12;
                    message = 'Signature is not valid';
                    break;
                case 'NOT_MID_CLIENT':
                    errorCode = 13;
                    message = 'Mobile-ID functionality of the phone is not yet ready';
                    break;
                case 'PHONE_ABSENT':
                    errorCode = 14;
                    message = 'Delivery of the message was not successful, mobile phone is probably switched off or out of coverage.';
                    break;
                case 'DELIVERY_ERROR':
                    errorCode = 15;
                    message = 'Other error when sending message (phone is incapable of receiving the message, error in messaging server etc.)';
                    break;
                case 'SIM_ERROR':
                    errorCode = 16;
                    message = 'SIM application error.';
                    break;
            }
            if ((error && error.name === 'ValidationError') || errorCode) {
                return res.badRequest(message || error.message, errorCode);
            }
            const status = resolveEidErrorStatus(error);
            if (status === 404) {
                return res.notFound();
            }
            if (status !== null && status >= 400 && status < 500) {
                return res.badRequest(error.message);
            }
            return next(error);
        }
    });
};
