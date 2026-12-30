'use strict';

const crypto = require('crypto');
const createInviteResolverRegistry = require('../inviteResolverRegistry');
const createPartnerService = require('./partner.service');
const DomainError = require('../../../shared/utils/DomainError');

/**
 * Identity authentication workflows.
 * Uses Dependency Inversion (`inviteResolverRegistry`) so identity never imports topic/group invite models.
 *
 * @param {object} app Express/container application instance
 * @param {object} [deps] Optional injected identity internals
 * @returns {object}
 */
module.exports = function createAuthService (app, deps = {}) {
    const logger = app.get('logger');
    const urlLib = app.get('urlLib');
    const jwt = app.get('jwt');
    const querystring = app.get('querystring');
    const config = app.get('config');
    const models = app.get('models');
    const db = models.sequelize;
    const Op = db.Sequelize.Op;
    const cosActivities = app.get('cosActivities');
    const cryptoLib = app.get('cryptoLib');
    const validator = app.get('validator');
    const redisCache = app.get('redisCache') || app.get('redis');
    const getEid = () => app.get('eid');

    const {
        setResetPasswordToken,
        getResetPasswordToken,
        deleteResetPasswordToken
    } = app.get('redis');

    const User = models.User;
    const UserConnection = models.UserConnection;
    const UserConsent = models.UserConsent;
    const TokenRevocation = models.TokenRevocation;

    const inviteResolverRegistry = deps.inviteResolverRegistry || createInviteResolverRegistry();
    const partnerService = deps.partnerService || createPartnerService(app);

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
                    const expiresAt = Number.isFinite(tokenData?.exp)
                        ? new Date(tokenData.exp * 1000)
                        : new Date(Date.now() + config.session.cookie.maxAge);
                    await TokenRevocation.findOrCreate({
                        where: { tokenId: tokenIdToRevoke },
                        defaults: {
                            tokenId: tokenIdToRevoke,
                            expiresAt
                        }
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
        return await inviteResolverRegistry.resolveValidInvite(inviteId, userId);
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
        if (!personalInfo?.pid) {
            throw DomainError.badRequest('Invalid personal identification data');
        }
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
                include: [{ model: User, required: true }],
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

    const getPartnerById = (partnerId) => partnerService.getPartnerById(partnerId);

    const findUserById = async function (userId) {
        return await User.findOne({
            where: {
                id: userId
            }
        });
    };

    const findUserByEmail = async function (email, { includeConnections = false } = {}) {
        const query = {
            where: db.where(db.fn('lower', db.col('email')), db.fn('lower', email))
        };
        if (includeConnections) {
            query.include = [UserConnection];
        }

        return await User.findOne(query);
    };

    const findUserByEmailAndResetCode = async function (email, passwordResetCode) {
        return await User.findOne({
            where: {
                [Op.and]: [
                    db.where(db.fn('lower', db.col('email')), db.fn('lower', email)),
                    db.where(db.col('passwordResetCode'), passwordResetCode)
                ]
            }
        });
    };

    const isPendingInviteUser = function (user) {
        return Boolean(
            user &&
            !user.password &&
            user.source === User.SOURCES.citizenos &&
            (!user.UserConnections || !user.UserConnections.length)
        );
    };

    const signupLocalUser = async function ({
        email,
        password,
        name,
        company,
        language,
        preferences,
        inviteId,
        termsVersion,
        ip,
        action
    }) {
        const termsAcceptedAt = termsVersion ? new Date() : null;
        let user = await findUserByEmail(email, { includeConnections: true });

        if (user) {
            // IF password is null, the User was created through an invite. Require a valid, active inviteId for immediate account claiming.
            if (isPendingInviteUser(user)) {
                let validInvite = null;
                if (inviteId && typeof inviteId === 'string' && validator.isUUID(inviteId, 4)) {
                    validInvite = await findValidInvite(inviteId, user.id);
                }

                if (validInvite) {
                    let fields = ['password', 'name', 'company', 'language', 'emailIsVerified'];
                    if (termsVersion && termsAcceptedAt) {
                        user.termsVersion = termsVersion;
                        user.termsAcceptedAt = termsAcceptedAt;
                        fields = fields.concat(['termsVersion', 'termsAcceptedAt']);
                    }
                    user.emailIsVerified = true;
                    user.password = password;
                    user.name = name || user.name;
                    user.company = company || user.company;
                    user.language = language || user.language;
                    await user.save({ fields });

                    return { status: 'claimed', user };
                }

                return { status: 'verify_existing', user, email };
            }

            return { status: 'exists', email };
        }

        ({ user } = await createLocalUserWithConnection(
            {
                name,
                email,
                password,
                company,
                language,
                termsVersion,
                termsAcceptedAt,
                preferences
            },
            {
                ip,
                action
            }
        ));

        return { status: 'verify_new', user };
    };

    const verifyEmailByCode = async function (code) {
        const user = await User.findOne({
            where: {
                emailVerificationCode: code
            }
        });
        if (!user) {
            return null;
        }

        const { id, emailIsVerified } = user;

        const result = await User.update(
            {
                emailIsVerified: true
            },
            {
                where: { emailVerificationCode: code },
                limit: 1,
                validate: false,
                returning: true
            }
        );
        if (result && result.length && !result[1] && !result[1].length) {
            logger.warn('Email verification ended up updating 0 rows. Hackers or new verification code has been generated in between?');
            return null;
        }

        return { id, emailIsVerified };
    };

    const hasUserConsent = async function (userId, partnerId) {
        const count = await UserConsent.count({
            where: {
                userId,
                partnerId
            }
        });

        return count > 0;
    };

    const issueOpenIdTokens = function ({ userId, clientId, nonce }) {
        const tokenRecord = TokenRevocation.build();
        const accessToken = jwt.sign(
            {
                id: userId,
                userId: userId,
                partnerId: clientId,
                tokenId: tokenRecord.tokenId,
                issuedAtMs: Date.now(),
                scope: 'partner'
            },
            config.session.privateKey,
            {
                expiresIn: '7 days',
                algorithm: config.session.algorithm
            }
        );
        const accessTokenHash = cryptoLib.getAtHash(accessToken, 'sha' + config.session.algorithm.match(/[0-9]*$/)[0]);

        const idToken = jwt.sign(
            {
                iss: urlLib.getApi(),
                sub: userId,
                aud: clientId,
                exp: Math.floor(Date.now() / 1000) + 300,
                nonce: nonce,
                at_hash: accessTokenHash
            },
            config.session.privateKey,
            { algorithm: config.session.algorithm }
        );

        return { accessToken, idToken };
    };

    const getAuthReqStatus = (...args) => getEid().getAuthReqStatus(...args);
    const getIdCardCert = (...args) => getEid().getIdCardCert(...args);
    const getIdCardCertStatus = (...args) => getEid().getIdCardCertStatus(...args);

    const parseFacebookSignedRequest = function (signedRequest, appSecret) {
        if (typeof signedRequest !== 'string' || !signedRequest.includes('.')) {
            throw DomainError.badRequest('Invalid signed_request');
        }
        const parts = signedRequest.split('.');
        if (parts.length !== 2 || !parts[0] || !parts[1]) {
            throw DomainError.badRequest('Invalid signed_request');
        }

        const [encodedSig, payload] = parts;
        let sig;
        let data;
        try {
            sig = Buffer.from(encodedSig, 'base64url');
            data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
        } catch {
            throw DomainError.badRequest('Invalid signed_request');
        }

        if (
            !data ||
            typeof data !== 'object' ||
            String(data.algorithm || '').toUpperCase() !== 'HMAC-SHA256' ||
            typeof data.user_id !== 'string' ||
            !data.user_id.trim().length
        ) {
            throw DomainError.badRequest('Invalid signed_request');
        }

        const expectedSig = crypto.createHmac('sha256', appSecret).update(payload).digest();
        if (sig.length !== expectedSig.length || !crypto.timingSafeEqual(sig, expectedSig)) {
            throw DomainError.badRequest('Invalid signed_request');
        }

        return data;
    };

    const handleFacebookDataDeletion = async function (signedRequest) {
        const appSecret = config.passport?.facebook?.clientSecret;
        if (!appSecret) {
            throw DomainError.badRequest('Facebook login is not configured');
        }

        const data = parseFacebookSignedRequest(signedRequest, appSecret);
        const fbUserId = String(data.user_id).trim();
        const confirmationCode = crypto
            .createHmac('sha256', appSecret)
            .update(`fb-data-deletion:${fbUserId}`)
            .digest('hex')
            .slice(0, 24);

        const revokedAt = new Date();
        let revokedUserId = null;

        await db.transaction(async function (t) {
            const fbConn = await UserConnection.findOne({
                where: {
                    connectionId: UserConnection.CONNECTION_IDS.facebook,
                    connectionUserId: fbUserId
                },
                transaction: t
            });

            if (!fbConn) {
                return;
            }

            const user = await User.findOne({
                where: { id: fbConn.userId },
                transaction: t
            });
            const otherConnsCount = await UserConnection.count({
                where: {
                    userId: fbConn.userId,
                    connectionId: { [Op.ne]: UserConnection.CONNECTION_IDS.facebook }
                },
                transaction: t
            });

            await UserConnection.destroy({
                where: {
                    userId: fbConn.userId,
                    connectionId: UserConnection.CONNECTION_IDS.facebook
                },
                force: true,
                transaction: t
            });

            if (user && otherConnsCount === 0 && !user.password) {
                await User.update(
                    {
                        name: 'Anonymous',
                        email: null,
                        company: null,
                        imageUrl: null,
                        sourceId: null,
                        passwordChangedAt: revokedAt
                    },
                    {
                        where: { id: user.id },
                        limit: 1,
                        transaction: t
                    }
                );
                await User.destroy({
                    where: { id: user.id },
                    transaction: t
                });
                revokedUserId = user.id;
            } else if (user && user.imageUrl) {
                let hostname = '';
                try {
                    hostname = new URL(user.imageUrl).hostname;
                } catch {
                    hostname = '';
                }
                if (/(?:^|\.)(?:facebook\.com|fbcdn\.net|fbsbx\.com)$/i.test(hostname)) {
                    await User.update(
                        { imageUrl: null },
                        {
                            where: { id: user.id },
                            limit: 1,
                            transaction: t
                        }
                    );
                }
            }
        });

        if (revokedUserId && redisCache?.setPasswordChangedAt) {
            await redisCache.setPasswordChangedAt(revokedUserId, revokedAt.getTime());
        }

        return {
            url: urlLib.getApi('/api/auth/facebook/data-deletion/:confirmationCode', { confirmationCode }),
            confirmation_code: confirmationCode
        };
    };

    const authService = {
        COOKIE_NAME_COS_AUTH_STATE,
        COOKIE_NAME_OPENID_AUTH_STATE,
        CONNECTION_IDS: UserConnection.CONNECTION_IDS,
        formatUserData,
        setStateCookie,
        getStateCookie,
        clearStateCookie,
        handleOpenIdErrorRedirect,
        setAuthCookie,
        clearSessionCookies,
        handleCallbackRedirect,
        findValidInvite,
        registerInviteResolver: (type, resolverFn) => inviteResolverRegistry.register(type, resolverFn),
        createLocalUserWithConnection,
        updatePasswordAndInvalidateSessions,
        issuePasswordResetCode,
        validateAndConsumeResetCode,
        getUserByPersonalId,
        getPartnerById,
        findUserById,
        findUserByEmail,
        findUserByEmailAndResetCode,
        isPendingInviteUser,
        signupLocalUser,
        verifyEmailByCode,
        hasUserConsent,
        issueOpenIdTokens,
        getAuthReqStatus,
        getIdCardCert,
        getIdCardCertStatus,
        parseFacebookSignedRequest,
        handleFacebookDataDeletion
    };

    return authService;
};
