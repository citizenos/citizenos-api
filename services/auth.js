'use strict';

module.exports = function (app) {
    const logger = app.get('logger');
    const cryptoLib = app.get('cryptoLib');
    const smartId = app.get('smartId');
    const mobileId = app.get('mobileId');
    const urlLib = app.get('urlLib');
    const jwt = app.get('jwt');
    const querystring = app.get('querystring');
    const superagent = app.get('superagent');
    const config = app.get('config');
    const models = app.get('models');
    const db = models.sequelize;
    const Op = db.Sequelize.Op;
    const cosActivities = app.get('cosActivities');
    const webEid = app.get('webEid');
    const redisCache = app.get('redisCache') || app.get('redis');

    const {
        setResetPasswordToken,
        getResetPasswordToken,
        deleteResetPasswordToken
    } = app.get('redis');

    const User = models.User;
    const UserConnection = models.UserConnection;
    const TokenRevocation = models.TokenRevocation;
    const TopicInviteUser = models.TopicInviteUser;
    const GroupInviteUser = models.GroupInviteUser;

    const COOKIE_NAME_OPENID_AUTH_STATE = 'cos.authStateOpenId';
    const COOKIE_NAME_COS_AUTH_STATE = 'cos.authState';
    const CACHED_RESET_TOKEN_TTL = 3600;

    const cachedResetCodeKey = (userId) => `${userId}:resetPasswordToken`;

    /**
     * Format user instance to JSON with explicit virtual/preference fields.
     *
     * @param {object} user Sequelize User instance
     * @returns {object} Serialized user data
     */
    const formatUserData = function (user) {
        const userData = user.toJSON();
        userData.termsVersion = user.dataValues.termsVersion;
        userData.termsAcceptedAt = user.dataValues.termsAcceptedAt;
        userData.preferences = user.dataValues.preferences;

        return userData;
    };

    /**
     * Set state cookie with allowed query params when it does not exist or overwrite is allowed.
     *
     * @param {object} req Express request object
     * @param {object} res Express response object
     * @param {string} cookieName Cookie name
     * @param {boolean} [allowOverwrite] Allow overwriting existing cookie
     * @returns {void}
     */
    const setStateCookie = function (req, res, cookieName, allowOverwrite) {
        if (!req.cookies[cookieName] || allowOverwrite) {
            const allowedFields = ['response_type', 'client_id', 'redirect_uri', 'scope', 'nonce', 'state', 'ui_locales', 'redirectSuccess'];
            const filtered = Object.entries(req.query).filter(([key]) => allowedFields.indexOf(key) > -1);

            const params = Object.fromEntries(filtered);
            if (params.redirectSuccess) {
                params.redirectSuccess = urlLib.validateRedirectUrl(params.redirectSuccess, urlLib.getFe());
            }
            if (Object.keys(params).length) {
                const stateCookieData = jwt.sign(params, config.session.privateKey, { algorithm: config.session.algorithm });
                const cookieOptions = Object.assign(
                    {
                        secure: req.secure,
                        path: config.session.cookie?.path || '/'
                    },
                    config.session.cookie
                );
                if (!cookieOptions.path) {
                    cookieOptions.path = '/';
                }
                res.cookie(cookieName, stateCookieData, cookieOptions);
            }
        }
    };

    /**
     * Get and verify JWT state cookie.
     *
     * @param {object} req Express request object
     * @param {string} cookieName Cookie name
     * @returns {object|null} Decoded state object or null
     */
    const getStateCookie = function (req, cookieName) {
        const stateCookie = req.cookies[cookieName];
        if (stateCookie) {
            try {
                return jwt.verify(stateCookie, config.session.publicKey, { algorithms: [config.session.algorithm] });
            } catch (e) {
                logger.warn('Invalid state cookie', req.path, e);

                return null;
            }
        }

        return null;
    };

    /**
     * Clear state cookie.
     *
     * @param {object} res Express response object
     * @param {string} cookieName Cookie name
     * @returns {void}
     */
    const clearStateCookie = function (res, cookieName) {
        res.clearCookie(cookieName, {
            path: config.session.cookie?.path || '/',
            domain: config.session.cookie?.domain
        });
    };

    const handleOpenIdErrorRedirect = function (res, redirectUri, error, errorDescription, state, errorUri) {
        clearStateCookie(res, COOKIE_NAME_OPENID_AUTH_STATE);

        if (redirectUri.indexOf('#') < 0) {
            redirectUri += '#';
        }

        const errorObj = {
            error: error,
            error_description: errorDescription
        };

        if (state) {
            errorObj.state = state;
        }

        if (errorUri) {
            errorObj.error_uri = errorUri;
        }

        return res.redirect(redirectUri + querystring.stringify(errorObj));
    };

    /**
     * Set the authorization cookie, starting an authenticated session.
     *
     * @param {object} req Express request object
     * @param {object} res Express response object
     * @param {string} userId User ID
     * @returns {void}
     */
    const setAuthCookie = function (req, res, userId) {
        const token = TokenRevocation.build();
        const authToken = jwt.sign({
            userId,
            tokenId: token.tokenId,
            issuedAtMs: Date.now(),
            scope: 'all'
        }, config.session.privateKey, {
            expiresIn: Math.max(1, Math.floor(config.session.cookie.maxAge / 1000)),
            algorithm: config.session.algorithm
        });
        res.cookie(config.session.name, authToken, Object.assign({ secure: req.secure }, config.session.cookie));
    };

    const clearSessionCookies = async function (req, res) {
        let token;

        // App itself uses cookie which contains the JWT
        const cookieAuthorization = req.cookies[config.session.name];
        if (cookieAuthorization) {
            token = cookieAuthorization;
        }

        // Partners use "Authorization: Bearer <JWT>. Partner JWT always overrides app cookie JWT
        const headerAuthorization = req.headers.authorization;
        if (headerAuthorization) {
            const headerInfoArr = headerAuthorization.split(' ');
            const tokenType = headerInfoArr[0];

            if (tokenType === 'Bearer') {
                token = headerInfoArr[1];
            }
        }

        if (token) {
            try {
                const tokenData = jwt.verify(token, config.session.publicKey, { algorithms: [config.session.algorithm] });
                const tokenIdToRevoke = req.user?.tokenId || tokenData?.tokenId;
                if (tokenIdToRevoke) {
                    await TokenRevocation.create({
                        tokenId: tokenIdToRevoke,
                        expiresAt: new Date(tokenData.exp * 1000)
                    });
                }
            } catch (err) {
                logger.warn('clearSessionCookies - failed to verify token for revocation', err.message);
            }
        }

        return res.clearCookie(config.session.name, {
            path: config.session.cookie.path,
            domain: config.session.cookie.domain
        });
    };

    const handleCallbackRedirect = function (req, res) {
        if (getStateCookie(req, COOKIE_NAME_OPENID_AUTH_STATE)) { // We are in the middle of OpenID authorization flow
            // Get rid of Referer header from FB/Google callback so XSRF check on /api/auth/openid/authorize passes
            res.status(200).send('<!doctype html><html><head><meta http-equiv="refresh" content="0;URL=\'/api/auth/openid/authorize\'" /></head><body></body></html>');
        } else {
            const stateData = getStateCookie(req, COOKIE_NAME_COS_AUTH_STATE);
            if (stateData) {
                clearStateCookie(res, COOKIE_NAME_COS_AUTH_STATE);
            }
            if (stateData && stateData.redirectSuccess) {
                const redirectUrl = urlLib.validateRedirectUrl(stateData.redirectSuccess, urlLib.getFe('/?'));
                return res.redirect(redirectUrl);
            } else {
                logger.info('handleCallbackRedirect', 'fallback used', req.method, req.path);
                return res.redirect(urlLib.getFe('/?'));
            }
        }
    };

    const findValidInvite = async function (inviteId, userId) {
        if (!inviteId || typeof inviteId !== 'string') {
            return null;
        }
        const now = new Date();
        let validInvite = await TopicInviteUser.findOne({
            where: {
                id: inviteId,
                userId,
                deletedAt: null,
                expiresAt: { [Op.gt]: now }
            }
        });
        if (!validInvite) {
            validInvite = await GroupInviteUser.findOne({
                where: {
                    id: inviteId,
                    userId,
                    deletedAt: null,
                    expiresAt: { [Op.gt]: now }
                }
            });
        }

        return validInvite;
    };

    const createLocalUserWithConnection = async function (userParams, activityContext) {
        let user;
        let created = false;

        await db.transaction(async function (t) {
            [user, created] = await User.findOrCreate({
                where: db.where(db.fn('lower', db.col('email')), db.fn('lower', userParams.email)),
                defaults: {
                    name: userParams.name,
                    email: userParams.email,
                    password: userParams.password,
                    company: userParams.company,
                    source: User.SOURCES.citizenos,
                    language: userParams.language,
                    termsVersion: userParams.termsVersion,
                    termsAcceptedAt: userParams.termsAcceptedAt,
                    preferences: userParams.preferences
                },
                transaction: t
            });

            if (created) {
                logger.info('Created a new user', user.id);
                await cosActivities.createActivity(
                    user,
                    null,
                    {
                        type: 'User',
                        id: user.id,
                        ip: activityContext.ip
                    },
                    activityContext.action,
                    t
                );
            }

            const uc = await UserConnection.create({
                userId: user.id,
                connectionId: UserConnection.CONNECTION_IDS.citizenos,
                connectionUserId: user.id,
                connectionData: user
            }, {
                transaction: t
            });

            return cosActivities.addActivity(
                uc,
                {
                    type: 'User',
                    id: user.id,
                    ip: activityContext.ip
                },
                null,
                user,
                activityContext.action,
                t
            );
        });

        return { user, created };
    };

    const updatePasswordAndInvalidateSessions = async function (user, newPassword) {
        const changedAt = new Date();
        user.password = newPassword;
        user.passwordChangedAt = changedAt;

        await user.save({ fields: ['password', 'passwordChangedAt'] });

        if (redisCache && redisCache.setPasswordChangedAt) {
            await redisCache.setPasswordChangedAt(user.id, changedAt.getTime());
        }
    };

    const issuePasswordResetCode = async function (user) {
        const key = cachedResetCodeKey(user.id);
        const cachedResetCode = await getResetPasswordToken(key);

        if (!cachedResetCode) {
            user.passwordResetCode = true; // Model hook generates new code
            await user.save({ fields: ['passwordResetCode'] });
            await setResetPasswordToken(key, CACHED_RESET_TOKEN_TTL, user.passwordResetCode);
        }

        return cachedResetCode || user.passwordResetCode;
    };

    const validateAndConsumeResetCode = async function (user, passwordResetCode) {
        const cachedResetCode = await getResetPasswordToken(cachedResetCodeKey(user?.id));

        if (
            !user ||
            !user.passwordResetCode ||
            !cachedResetCode ||
            user.passwordResetCode !== cachedResetCode
        ) {
            return false;
        }

        await deleteResetPasswordToken(cachedResetCodeKey(user.id));

        return Boolean(passwordResetCode);
    };

    const getUserByPersonalId = async function (personalInfo, connectionId, req, transaction) {
        let t;
        let toCommit = false;
        let personId = personalInfo.pid;
        const userId = personalInfo.userId;
        if (personalInfo.pid.indexOf('PNO') > -1) {
            personId = personId.split('-')[1];
        }
        const countryCode = personalInfo.country || personalInfo.countryCode;

        if (!transaction) {
            t = await db.transaction();
            toCommit = true;
        } else {
            t = transaction;
        }
        try {
            const candidateIds = [`PNO${countryCode}-${personId}`, personId];
            const userConnections = await UserConnection.findAll({
                where: {
                    connectionId: {
                        [Op.in]: [
                            UserConnection.CONNECTION_IDS.esteid,
                            UserConnection.CONNECTION_IDS.smartid
                        ]
                    },
                    connectionUserId: {
                        [Op.in]: candidateIds
                    }
                },
                order: [['createdAt', 'ASC']],
                include: [User],
                transaction: t
            });

            const escapedPid = String(personId).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            const escapedCountry = String(countryCode || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            const idPattern = new RegExp(`^(PNO${escapedCountry}-)?${escapedPid}$`);
            const exactConnections = userConnections.filter((uc) => idPattern.test(uc.connectionUserId));

            let userConnectionInfo;
            if (userId) {
                userConnectionInfo = exactConnections.find((uc) => uc.userId === userId);
            }
            if (!userConnectionInfo && exactConnections.length > 0) {
                userConnectionInfo = exactConnections.sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt))[0];
            }

            let response;
            if (!userConnectionInfo) {
                const user = await User.create(
                    {
                        name: db.fn('initcap', personalInfo.firstName + ' ' + personalInfo.lastName),
                        source: User.SOURCES.citizenos
                    },
                    {
                        transaction: t
                    }
                );

                await cosActivities.createActivity(user, null, {
                    type: 'System',
                    ip: req.ip
                }, req.method + ' ' + req.path, t);

                await UserConnection.create(
                    {
                        userId: user.id,
                        connectionId: connectionId,
                        connectionUserId: `PNO${countryCode}-${personId}`,
                        connectionData: personalInfo
                    },
                    {
                        transaction: t
                    }
                );

                response = [formatUserData(user), 3]; // New user was created
            } else {
                const user = userConnectionInfo.User;
                if (!user) {
                    throw new Error('User NOT found for connection ' + userConnectionInfo.id);
                }
                if (
                    connectionId === UserConnection.CONNECTION_IDS.smartid &&
                    personalInfo.documentNumber &&
                    userConnectionInfo.connectionData?.documentNumber !== personalInfo.documentNumber
                ) {
                    userConnectionInfo.connectionData = Object.assign(
                        {},
                        userConnectionInfo.connectionData || {},
                        { documentNumber: personalInfo.documentNumber }
                    );
                    await userConnectionInfo.save({ transaction: t });
                }

                response = [formatUserData(user), 2]; // Existing User found and logged in
            }
            if (toCommit) await t.commit();

            return response;
        } catch (error) {
            if (toCommit) await t.rollback();
            throw error;
        }
    };

    const getAuthReqStatus = async (authType, token, timeoutMs) => {
        const tokenData = jwt.verify(token, config.session.publicKey, { algorithms: [config.session.algorithm] });
        const loginFlowData = cryptoLib.decrypt(config.session.secret, tokenData.sessionDataEncrypted);
        let authLib, defaultErrorMessage;
        switch (authType) {
            case UserConnection.CONNECTION_IDS.smartid:
                authLib = smartId;
                defaultErrorMessage = 'USER_REFUSED';
                break;
            case UserConnection.CONNECTION_IDS.esteid:
                authLib = mobileId;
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
        if (cert) {
            if (req && req.body && req.body.unverifiedCertificate === cert) {
                return webEid.verifyWebEidAuthToken(req, res, req.body);
            }
            return webEid.verifyHeaderCert(cert);
        } else {
            return getIdCardCert(res, token);
        }
    };

    const authService = {
        COOKIE_NAME_COS_AUTH_STATE,
        COOKIE_NAME_OPENID_AUTH_STATE,
        formatUserData,
        setStateCookie,
        getStateCookie,
        clearStateCookie,
        handleOpenIdErrorRedirect,
        setAuthCookie,
        clearSessionCookies,
        handleCallbackRedirect,
        findValidInvite,
        createLocalUserWithConnection,
        updatePasswordAndInvalidateSessions,
        issuePasswordResetCode,
        validateAndConsumeResetCode,
        getUserByPersonalId,
        getAuthReqStatus,
        getIdCardCert,
        getIdCardCertStatus
    };

    app.set('authHelpers', authService);

    return authService;
};
