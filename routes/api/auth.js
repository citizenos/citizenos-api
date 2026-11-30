'use strict';

module.exports = function (app) {

    const logger = app.get('logger');
    const cryptoLib = app.get('cryptoLib');
    const smartId = app.get('smartId');
    const loginCheck = app.get('middleware.loginCheck');
    const asyncMiddleware = app.get('middleware.asyncMiddleware');
    const emailLib = app.get('email');
    const validator = app.get('validator');
    const util = app.get('util');
    const config = app.get('config');
    const passport = app.get('passport');
    const models = app.get('models');
    const db = models.sequelize;
    const Op = db.Sequelize.Op;
    const cosActivities = app.get('cosActivities');
    const jwt = app.get('jwt');
    const querystring = app.get('querystring');
    const urlLib = app.get('urlLib');
    const superagent = app.get('superagent');
    const url = app.get('url');
    const mobileId = app.get('mobileId');

    const speedLimiter = app.get('speedLimiter');
    const rateLimiter = app.get('rateLimiter');
    const expressRateLimitInput = app.get('middleware.expressRateLimitInput');
    const webEid = app.get('webEid');
    const redisCache = app.get('redisCache') || app.get('redis');

    const {
        setResetPasswordToken,
        getResetPasswordToken,
        deleteResetPasswordToken
    } = app.get('redis');

    const User = models.User;
    const UserConnection = models.UserConnection;
    const UserConsent = models.UserConsent;
    const Partner = models.Partner;
    const TokenRevocation = models.TokenRevocation;
    const TopicInviteUser = models.TopicInviteUser;
    const GroupInviteUser = models.GroupInviteUser;

    const COOKIE_NAME_OPENID_AUTH_STATE = 'cos.authStateOpenId';
    const COOKIE_NAME_COS_AUTH_STATE = 'cos.authState';

    const cachedResetCodeKey = (userId) => `${userId}:resetPasswordToken`;
    const CACHED_RESET_TOKEN_TTL = 3600;

    /**
     * Set state cookie with all in req.query when it does not exist
     *
     * @param {object} req Express request object
     * @param {object} res Express response object
     * @param {string} cookieName Cookie name
     * @param {boolean} allowOverwrite Allow overwrite of the cookie
     *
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
     * Get state cookie
     *
     * @param {object} req Express request object
     * @param {string} cookieName Cookie name
     *
     * @returns {object|null} State from cookie or null if it does not exist or verification fails.
     */
    const getStateCookie = function (req, cookieName) {
        const stateCookie = req.cookies[cookieName]; // FIXME: cookie name from config?
        if (stateCookie) { // Don't use the state cookie when req.query parameters are there. For the case a new authorization is started.
            let stateCookieData;
            try {
                stateCookieData = jwt.verify(stateCookie, config.session.publicKey, { algorithms: [config.session.algorithm] });
            } catch (e) {
                // Whatever happens, just ignore the cookie
                logger.warn('Invalid state cookie', req.path, e);

                return null;
            }

            return stateCookieData;
        }

        return null;
    };


    /**
     * Clear state cookie
     *
     * @param {object} res Express response object
     * @param {string} cookieName Cookie name
     *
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

    app.post('/api/auth/signup', rateLimiter(100), asyncMiddleware(async function (req, res) {
        const email = req.body.email || ''; // HACK: Sequelize validate() is not run if value is "null". Also cannot use allowNull: false as I don' want constraint in DB. https://github.com/sequelize/sequelize/issues/2643
        const password = req.body.password || ''; // HACK: Sequelize validate() is not run if value is "null". Also cannot use allowNull: false as I don' want constraint in DB. https://github.com/sequelize/sequelize/issues/2643
        const name = req.body.name || util.emailToDisplayName(req.body.email);
        const company = req.body.company;
        const language = req.body.language;
        const redirectSuccess = urlLib.validateRedirectUrl(req.body.redirectSuccess, urlLib.getFe());
        const preferences = req.body.preferences;
        const inviteId = req.body.inviteId;
        const termsVersion = req.body.termsVersion;
        let termsAcceptedAt = null;
        let created = false;
        let inviteClaimed = false;

        if (termsVersion) {
            termsAcceptedAt = new Date();
        }

        let user = await User
            .findOne({
                where: db.where(db.fn('lower', db.col('email')), db.fn('lower', email)),
                include: [UserConnection]
            });
        if (user) {
            // IF password is null, the User was created through an invite. Require a valid, active inviteId for immediate account claiming.
            if (!user.password && user.source === User.SOURCES.citizenos && !user.UserConnections.length) {
                let validInvite = null;
                if (inviteId && typeof inviteId === 'string' && validator.isUUID(inviteId, 4)) {
                    const now = new Date();
                    validInvite = await TopicInviteUser.findOne({
                        where: {
                            id: inviteId,
                            userId: user.id,
                            deletedAt: null,
                            expiresAt: { [Op.gt]: now }
                        }
                    });
                    if (!validInvite) {
                        validInvite = await GroupInviteUser.findOne({
                            where: {
                                id: inviteId,
                                userId: user.id,
                                deletedAt: null,
                                expiresAt: { [Op.gt]: now }
                            }
                        });
                    }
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
                    inviteClaimed = true;
                } else {
                    const token = jwt.sign({ redirectSuccess }, config.session.privateKey, { algorithm: config.session.algorithm });
                    await emailLib.sendAccountVerification(user.email, user.emailVerificationCode, token);
                    return res.ok(`Check your email ${email} to verify your account.`);
                }
            } else {
                // Email address is already in use.
                return res.ok(`Check your email ${email} to verify your account.`);
            }
        } else {
            await db.transaction(async function (t) {
                [user, created] = await User
                    .findOrCreate({
                        where: db.where(db.fn('lower', db.col('email')), db.fn('lower', email)), // Well, this will allow user to log in either using User and pass or just Google.. I think it's ok..
                        defaults: {
                            name,
                            email,
                            password,
                            company,
                            source: User.SOURCES.citizenos,
                            language,
                            termsVersion,
                            termsAcceptedAt,
                            preferences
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
                            ip: req.ip
                        },
                        req.method + ' ' + req.path,
                        t
                    );
                }

                const uc = await UserConnection
                    .create({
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
                        ip: req.ip
                    },
                    null,
                    user,
                    req.method + ' ' + req.path,
                    t
                );
            });
        }

        if (user) {
            if (user.emailIsVerified && inviteClaimed) {
                setAuthCookie(req, res, user.id);
                const userData = user.toJSON();
                userData.termsVersion = user.dataValues.termsVersion;
                userData.termsAcceptedAt = user.dataValues.termsAcceptedAt;
                userData.preferences = user.dataValues.preferences;

                return res.ok({ user: userData, redirectSuccess });
            } else {
                // Store redirect url in the token so that /api/auth/verify/:code could redirect to the url later
                const tokenData = {
                    redirectSuccess
                };

                const token = jwt.sign(tokenData, config.session.privateKey, { algorithm: config.session.algorithm });
                await emailLib.sendAccountVerification(user.email, user.emailVerificationCode, token);
                return res.ok(`Check your email ${user.email} to verify your account.`);
            }
        } else {
            return res.ok(`Check your email ${user.email} to verify your account.`);
        }
    }));

    /**
     * Set the authorization cookie, can also be viewed as starting a session
     *
     * @param {object} req Express request object
     * @param {object} res Express response object
     * @param {string} userId User id
     * @returns {cookie} data
     *
     * @see http://expressjs.com/en/4x/api.html#res
     */
    const setAuthCookie = function (req, res, userId) {
        const token = TokenRevocation.build();
        const authToken = jwt.sign({
            userId,
            tokenId: token.tokenId,
            issuedAtMs: Date.now(),
            scope: 'all'
        }, config.session.privateKey, {
            expiresIn: config.session.cookie.maxAge,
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

    /**
     * Login
     */
    app.post('/api/auth/login', rateLimiter(50), speedLimiter(15), expressRateLimitInput(['body.email'], 15 * 60 * 1000, 10), function (req, res) {
        if (req.body?.email) {
            logger.debug('authenticate local', util.emailToMaskedEmail(req.body.email));
        }
        passport.authenticate('local', {
            keepSessionInfo: true
        }, function (err, user) {
            if (err || !user) {
                logger.warn('Login failed for user', util.emailToMaskedEmail(req.body?.email) || '[invalid email]', err?.message);
                return res.badRequest(err?.message, err?.code);
            }

            setAuthCookie(req, res, user.id);

            return res.ok(user);
        })(req, res);
    });

    app.post('/api/auth/logout', asyncMiddleware(async function (req, res) {
        await clearSessionCookies(req, res);
        return res.ok({});
    }));

    app.get('/api/auth/verify/:code', asyncMiddleware(async function (req, res) {
        const code = req.params.code;
        const token = req.query.token;

        let redirectSuccess = urlLib.getFe('/');

        if (token) {
            const tokenData = jwt.verify(token, config.session.publicKey, { algorithms: [config.session.algorithm] });
            if (tokenData.redirectSuccess) {
                redirectSuccess = urlLib.validateRedirectUrl(tokenData.redirectSuccess, urlLib.getFe('/'));
            }
        }

        try {
            const user = await User.findOne({
                where: {
                    emailVerificationCode: code
                }
            });

            const { id, emailIsVerified } = user

            const result = await User
                .update(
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
            // Result[0] - rows, result[1] - updated rows
            // Result is array with the count of affected rows. For PG also possible to return affected rows
            if (result && result.length && !result[1] && !result[1].length) { // 0 rows updated.
                logger.warn('Email verification ended up updating 0 rows. Hackers or new verification code has been generated in between?');

                return res.redirect(302, redirectSuccess + '?error=emailVerificationFailed');
            }

            if (getStateCookie(req, COOKIE_NAME_OPENID_AUTH_STATE)) { // We are in the middle of OpenID authorization flow
                return res.redirect(urlLib.getApi('/api/auth/openid/authorize'));
            } else {
                // Check if this is the first time user uses this link.
                // If it's first time, then we authorize user.
                if (!emailIsVerified) {
                    setAuthCookie(req, res, id);
                }

                return res.redirect(302, redirectSuccess);
            }
        } catch (err) {
            logger.warn('Sequelize DB error', err);
            // TODO: Not the sweetest solution for PG throwing "SequelizeDatabaseError: error: invalid input syntax for uuid: "columnName"".
            // TODO: Probably not required when TEXT type is used instead of UUID as then PG validation would not kick in.

            return res.redirect(302, redirectSuccess + '?error=emailVerificationFailed');
        }
    }));


    app.post('/api/auth/password', loginCheck(), asyncMiddleware(async function (req, res) {
        const currentPassword = req.body.currentPassword;
        const newPassword = req.body.newPassword;

        const user = await User
            .findOne({
                where: {
                    id: req.user.userId
                }
            });

        if (!user || !cryptoLib.verifyPassword(currentPassword, user.password)) {
            return res.badRequest('Invalid email or new password.');
        }

        const changedAt = new Date();
        user.password = newPassword;
        user.passwordChangedAt = changedAt;

        await user.save({ fields: ['password', 'passwordChangedAt'] });

        if (redisCache && redisCache.setPasswordChangedAt) {
            await redisCache.setPasswordChangedAt(user.id, changedAt.getTime());
        }

        // Refresh the initiating session cookie so caller stays authenticated while all prior tokens are invalidated
        setAuthCookie(req, res, user.id);

        return res.ok();
    }));

    app.post('/api/auth/password/reset/send', rateLimiter(50), asyncMiddleware(async function (req, res) {
        const email = req.body.email;
        if (!email || !validator.isEmail(email)) {
            return res.badRequest({ email: 'Invalid email' });
        }

        const user = await User.findOne({
            where: db.where(db.fn('lower', db.col('email')), db.fn('lower', email))
        });

        if (!user) {
            return res.ok('Success! Please check your email :email to complete your password recovery.'.replace(':email', email));
        }

        const key = cachedResetCodeKey(user.id)
        const cachedResetCode = await getResetPasswordToken(key);

        if (!cachedResetCode) {
            user.passwordResetCode = true; // Model will generate new code
            await user.save({ fields: ["passwordResetCode"] });
            await setResetPasswordToken(key, CACHED_RESET_TOKEN_TTL, user.passwordResetCode);
        }

        const passwordResetCode = cachedResetCode || user.passwordResetCode;

        const emailResult = await emailLib.sendPasswordReset(
            user.email,
            passwordResetCode
        );

        if (emailResult.done.length === 0 && emailResult.errors.length) {
            return res.badRequest(emailResult.errors[0].details)
        }
        return res.ok('Success! Please check your email :email to complete your password recovery.'.replace(':email', email));
    }));


    app.post('/api/auth/password/reset', rateLimiter(50), asyncMiddleware(async function (req, res) {
        const email = req.body.email;
        const password = req.body.password;
        const passwordResetCode = req.body.passwordResetCode;

        const user = await User.findOne({
            where: {
                [Op.and]: [
                    db.where(db.fn('lower', db.col('email')), db.fn('lower', email)),
                    db.where(db.col('passwordResetCode'), passwordResetCode)
                ]
            }
        });

        const cachedResetCode = await getResetPasswordToken(cachedResetCodeKey(user?.id));

        // !user.passwordResetCode avoids the situation where passwordResetCode has not been sent (null), but user posts null to API
        if (
            !user ||
            !user.passwordResetCode ||
            !cachedResetCode ||
            user.passwordResetCode !== cachedResetCode
        ) {
            return res.badRequest(
                "Invalid email, password or password reset code."
            );
        }

        const changedAt = new Date();
        user.password = password; // Hash is created by the model hooks
        user.passwordChangedAt = changedAt;

        await user.save({ fields: ['password', 'passwordChangedAt'] });
        await deleteResetPasswordToken(cachedResetCodeKey(user.id));

        if (redisCache && redisCache.setPasswordChangedAt) {
            await redisCache.setPasswordChangedAt(user.id, changedAt.getTime());
        }

        return res.ok();
    }));


    /**
     * Get logged in User info
     *
     * @deprecated Use GET /api/users/self instead.
     */
    app.get('/api/auth/status', loginCheck(['partner']), asyncMiddleware(async function (req, res) {
        const user = await User.findOne({
            where: {
                id: req.user.userId
            }
        });

        if (!user) {
            await clearSessionCookies(req, res);

            return res.notFound();
        }
        const userData = user.toJSON();
        userData.termsVersion = user.dataValues.termsVersion;
        userData.termsAcceptedAt = user.dataValues.termsAcceptedAt;
        userData.preferences = user.dataValues.preferences;
        return res.ok(userData);
    }));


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
            if (e.code === 404) {
                return res.notFound();
            }
            if (e.code === 400) {
                return res.badRequest();
            } else if (e.code > 400 && e.code < 500) {
                logger.error('Smart-ID authentication failed', e.code, e.message);
                return res.badRequest(e.message);
            }

            return next(e);
        }
    });

    const _getUserByPersonalId = async function (personalInfo, connectionId, req, transaction) {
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
                    });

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
                let userData = user.toJSON();
                userData.termsVersion = user.dataValues.termsVersion;
                userData.termsAcceptedAt = user.dataValues.termsAcceptedAt;
                userData.preferences = user.dataValues.preferences;

                response = [userData, 3]; // New user was created
            } else {
                const user = userConnectionInfo.User;
                if (!user) {
                    throw new Error('User NOT found for connection ' + userConnectionInfo.id);
                }
                const userData = user.toJSON();
                userData.termsVersion = user.dataValues.termsVersion;
                userData.termsAcceptedAt = user.dataValues.termsAcceptedAt;
                userData.preferences = user.dataValues.preferences;

                response = [userData, 2]; // Existing User found and logged in
            }
            if (toCommit) await t.commit();

            return response;
        } catch (error) {
            if (toCommit) await t.rollback();
            throw error;
        }
    };

    // Handle Smart-ID and Mobiil-ID auth status, return personalInfo on success

    const _getAuthReqStatus = async (authType, token, timeoutMs) => {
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
            const personalInfo = await _getAuthReqStatus(UserConnection.CONNECTION_IDS.smartid, token, timeoutMs);
            if (personalInfo === 'RUNNING') {
                return res.ok('Log in progress', 1);
            }
            const userData = await _getUserByPersonalId(personalInfo, UserConnection.CONNECTION_IDS.smartid, req);
            const user = userData[0];
            const created = userData[1];
            setAuthCookie(req, res, user.id);

            return res.ok(user, created);
        } catch (error) {
            let errorCode;
            let message;
            switch (error.message) {
                case 'USER_REFUSED':
                    errorCode = 10;
                    message = 'User refused';
                    break;
                case 'TIMEOUT':
                    errorCode = 11;
                    message = 'The transaction has expired';
                    break;
            }
            if (error && error.name === 'ValidationError' || errorCode) {
                return res.badRequest(message || error.message, errorCode);
            }
            return next(error);
        }
    });

    const getIdCardCert = async (res, token) => {
        const idReq = await superagent.get(config.services.idCard.serviceUrl)
            .query({ token })
            .set('X-API-KEY', config.services.idCard.apiKey)
            .catch(function (error) {
                if (error && error.response && error.response.body) {
                    return res.badRequest(error.response.body.status.message);
                } else {
                    throw new Error(error);
                }
            });

        return idReq.body.data.user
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
            const userData = await _getUserByPersonalId(personalInfo, UserConnection.CONNECTION_IDS.esteid, req);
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
     * Initializes Mobiil-ID authentication. For login, client is supposed to poll /api/auth/mid/status to check if authentication succeeded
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
            if (e.code === 400) {
                return res.badRequest(e.message);
            }
            if (e.code === 404) {
                return res.notFound();
            }

            return next(e);
        }

    });

    /**
     * Check Mobiil-ID authentication status
     *
     * Authentication is initialized with /api/auth/mid/init, after that client is polling this endpoint for authentication status. In case of success, User session is created and logged in.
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
            const personalInfo = await _getAuthReqStatus(UserConnection.CONNECTION_IDS.esteid, token, timeoutMs);
            if (personalInfo === 'RUNNING') {
                return res.ok('Log in progress', 1);
            }
            const userData = await _getUserByPersonalId(personalInfo, UserConnection.CONNECTION_IDS.esteid, req);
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
            if (error && error.name === 'ValidationError' || errorCode) {
                return res.badRequest(message || error.message, errorCode);
            }
            return next(error);
        }
    });


    const handleCallbackRedirect = function (req, res) {
        if (getStateCookie(req, COOKIE_NAME_OPENID_AUTH_STATE)) { // We are in the middle of OpenID authorization flow
            // This is used to get rid of Referer header from FB/Google callback. If I sent 302, the referer would be FB/Google and XSRF check on the /api/auth/openid/authorize would fail.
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
                // TODO: Not sure if used, check logs and REMOVE when API and FE get separated.
                logger.info('handleCallbackRedirect', 'fallback used', req.method, req.path);
                return res.redirect(urlLib.getFe('/?')); // DIRTY HACK: Avoid digest loop on Angular side - https://trello.com/c/PedvtYp2/125-bug-join-tokenjoin-infinite-digest-loop-when-signing-in-with-google-fb-functionality-works-but-not-beautiful
            }
        }
    };


    // Passport endpoints
    if (config.passport?.google?.clientId && config.passport?.google?.clientSecret) {
        app.get(config.passport.google.url, function (req, res, next) {
            // Store original request in a cookie, so that we know where to redirect back on callback from the partner (FB, Google...)
            setStateCookie(req, res, COOKIE_NAME_COS_AUTH_STATE);

            passport.authenticate('google', {
                scope: ['https://www.googleapis.com/auth/userinfo.email'],
                prompt: 'select_account',
                keepSessionInfo: true
            })(req, res, next);
        });


        app.get(
            config.passport.google.callbackUrl,
            passport.authenticate('google', {
                failureRedirect: urlLib.getFe('/account/login'),
                keepSessionInfo: true
            }),
            function (req, res) {
                setAuthCookie(req, res, req.user.id);
                handleCallbackRedirect(req, res);
            }
        );
    }


    if (config.passport?.facebook?.clientId && config.passport?.facebook?.clientSecret) {
        app.get(config.passport.facebook.url, function (req, res, next) {
            // Store original request in a cookie, so that we know where to redirect back on callback from the partner (FB, Google...)
            setStateCookie(req, res, COOKIE_NAME_COS_AUTH_STATE);

            passport.authenticate('facebook', {
                scope: ['email'],
                keepSessionInfo: true,
                display: req.query.display ? 'popup' : null
            })(req, res, next);
        });


        app.get(
            config.passport.facebook.callbackUrl,
            passport.authenticate('facebook', {
                failureRedirect: urlLib.getFe('/account/login'),
                keepSessionInfo: true
            }),
            function (req, res) {
                setAuthCookie(req, res, req.user.id);
                handleCallbackRedirect(req, res);
            }
        );
    }


    /**
     * Open ID Authorize
     *
     * Open ID authorization endpoint. This is the ONLY place where authorization and it's following flow decision should be made.
     * What we want to avoid is to have redirect logic in several places.
     *
     * How we keep the state between redirects (login, register, FB, Google..), is we have a state cookie where we store the first authorization request.
     * After the initial request, all actions redirect back to this endpoint and we use the state cookie data.
     * At some point all conditions are met and we redirect back to Partner site and clear the cookie.
     *
     * @see http://openid.net/specs/openid-connect-implicit-1_0.html#rfc.section.2.1.1
     */
    app.get('/api/auth/openid/authorize', function (req, res, next) {
        let reqQuery = req.query;

        // We store original authorization state in a state cookie so that after whatever login/register flow, we know where it all began.
        // This means that every login/register will redirect back to this endpoint again and this is the only place where flow decisions are made.
        const stateCookieData = getStateCookie(req, COOKIE_NAME_OPENID_AUTH_STATE);
        if (stateCookieData && !Object.keys(req.query).length) { // Ignore cookie when request parameters are provided, means new authorization flow has been started
            reqQuery = stateCookieData;
        }

        // Ugh, using camelCase in all the other places, but OpenID/OAuth dictates snake_case.
        const responseType = reqQuery.response_type; //id_token token
        const clientId = reqQuery.client_id;
        const redirectUri = reqQuery.redirect_uri;
        const scope = reqQuery.scope;
        const nonce = reqQuery.nonce;
        const state = reqQuery.state;
        const uiLocales = reqQuery.ui_locales ? reqQuery.ui_locales.split(' ')[0] : 'en';
        const referer = req.headers.referer;

        /**
         * If "client_id" OR "redirect_uri" is invalid, thou shall not redirect to "redirect_uri"
         *
         * @see https://tools.ietf.org/html/rfc6749#section-4.1.2.1
         */
        const uuidV4Regexp = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
        if (!clientId || !uuidV4Regexp.test(clientId)) {
            return res.status(400).send('Invalid or missing "client_id" parameter value.');
        }

        Partner
            .findOne({
                where: {
                    id: clientId
                }
            })
            .then(function (partner) {
                if (!partner || !partner.website || !partner.redirectUriRegexp) {
                    return res.status(400).send('Invalid partner configuration. Please contact system administrator.');
                }

                const partnerUriRegexp = new RegExp(partner.redirectUriRegexp, 'i');

                // Check referer IF it exists, not always true. May help in some XSRF scenarios.
                if (referer && !partnerUriRegexp.test(referer)) {
                    const refererHostname = url.parse(referer).hostname;
                    const feHostname = url.parse(urlLib.getFe()).hostname;
                    const apiHostname = url.parse(urlLib.getApi()).hostname;

                    if (refererHostname !== feHostname && refererHostname !== apiHostname) {
                        logger.warn('Possible XSRF attempt! Referer header does not match expected partner URI scheme', referer, req.path, reqQuery, !partnerUriRegexp.test(referer), refererHostname, apiHostname, feHostname);

                        return res.status(400).send('Invalid referer. Referer header does not match expected partner URI scheme.');
                    }
                }

                if (!redirectUri || !partnerUriRegexp.test(redirectUri)) {
                    return res.status(400).send('Invalid or missing "redirect_uri" parameter value.');
                }

                if (redirectUri.indexOf('#') > -1) {
                    return res.status(400).send('Invalid "redirect_uri". Cannot contain fragment component "#".');
                }

                // Now that we have verified "redirect_uri" and "client_id" we can start redirecting to the "redirect_uri" with errors/successes
                // response_type
                if (!responseType || (responseType !== 'id_token token' && responseType !== 'token id_token')) {
                    return handleOpenIdErrorRedirect(
                        res,
                        redirectUri,
                        'unsupported_response_type',
                        'Unsupported "response_type" parameter value. Only "token id_token" is supported.',
                        state
                    );
                }

                // scope - 'openid' is required for OpenID flow, right now no other scopes are supported
                if (!scope || scope !== 'openid') {
                    return handleOpenIdErrorRedirect(
                        res,
                        redirectUri,
                        'invalid_scope',
                        'Unsupported "scope" parameter value. Only "openid" is supported.',
                        state
                    );
                }

                // nonce
                if (!nonce || nonce.length < 14) {
                    return handleOpenIdErrorRedirect(
                        res,
                        redirectUri,
                        'invalid_request',
                        'Invalid or missing "nonce" parameter value. "nonce" must be a random string with at least 14 characters of length.',
                        state,
                        'http://openid.net/specs/openid-connect-implicit-1_0.html#RequestParameters'
                    );
                }

                // User logged in
                if (req.user && req.user.userId) {
                    return UserConsent
                        .count({
                            where: {
                                userId: req.user.userId,
                                partnerId: clientId
                            }
                        })
                        .then(function (count) {
                            // User connection exits
                            if (count) {
                                // IF User is logged in to CitizenOS AND has agreed before -> redirect_uri
                                const tokenRecord = TokenRevocation.build();
                                const accessToken = jwt.sign(
                                    {
                                        id: req.user.userId,
                                        userId: req.user.userId,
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

                                // ID Token - http://openid.net/specs/openid-connect-implicit-1_0.html#IDToken
                                const idToken = jwt.sign(
                                    {
                                        iss: urlLib.getApi(), // issuer
                                        sub: req.user.userId, // subject
                                        aud: clientId, // audience
                                        exp: Math.floor(Date.now() / 1000) + 300, // expires - 5 minutes from now
                                        nonce: nonce,
                                        at_hash: accessTokenHash
                                    },
                                    config.session.privateKey,
                                    { algorithm: config.session.algorithm }
                                );

                                const params = {
                                    access_token: accessToken,
                                    id_token: idToken,
                                    state: state
                                };

                                // Clear state cookies as we are done with the authorization
                                clearStateCookie(res, COOKIE_NAME_OPENID_AUTH_STATE);
                                clearStateCookie(res, COOKIE_NAME_COS_AUTH_STATE);

                                return res.redirect(redirectUri + '#' + querystring.stringify(params));
                            } else {
                                // IF User is logged in to CitizenOS AND has NOT agreed before -> /consent?redirect_uri -> redirect_uri
                                setStateCookie(req, res, COOKIE_NAME_OPENID_AUTH_STATE);

                                return res.redirect(urlLib.getFe('/:language/partners/:partnerId/consent', {
                                    partnerId: clientId,
                                    language: uiLocales
                                }));
                            }
                        });
                } else { // User NOT logged in
                    setStateCookie(req, res, COOKIE_NAME_OPENID_AUTH_STATE, true);

                    return res.redirect(urlLib.getFe('/:language/partners/:partnerId/login', {
                        partnerId: clientId,
                        language: uiLocales
                    }));
                }
            })
            .catch(next);
    });


    /**
     * Cancel Open ID authorization flow
     */
    app.get('/api/auth/openid/cancel', function (req, res) {
        const stateCookieData = getStateCookie(req, COOKIE_NAME_OPENID_AUTH_STATE);
        if (!stateCookieData) {
            logger.warn('Open ID authorization flow has not been started', req.path, req.cookies);

            return res.badRequest('Open ID Authorization flow has not been started.');
        }

        const redirectUri = stateCookieData.redirect_uri;

        clearStateCookie(res, COOKIE_NAME_COS_AUTH_STATE);
        handleOpenIdErrorRedirect(res, redirectUri, 'access_denied', 'The resource owner or authorization server denied the request.', stateCookieData.state);
    });

    const authHelpers = {
        getUserByPersonalId: _getUserByPersonalId,
        getAuthReqStatus: _getAuthReqStatus,
        clearSessionCookies: clearSessionCookies,
        setAuthCookie: setAuthCookie,
        getIdCardCertStatus: getIdCardCertStatus,
        handleCallbackRedirect: handleCallbackRedirect,
        setStateCookie: setStateCookie,
        getStateCookie: getStateCookie,
        clearStateCookie: clearStateCookie,
        COOKIE_NAME_COS_AUTH_STATE: COOKIE_NAME_COS_AUTH_STATE
    };

    app.set('authHelpers', authHelpers);

    return authHelpers;
};
