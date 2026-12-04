'use strict';

module.exports = function (app) {
    const logger = app.get('logger');
    const cryptoLib = app.get('cryptoLib');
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
    const jwt = app.get('jwt');
    const querystring = app.get('querystring');
    const urlLib = app.get('urlLib');
    const url = app.get('url');

    const speedLimiter = app.get('speedLimiter');
    const rateLimiter = app.get('rateLimiter');
    const expressRateLimitInput = app.get('middleware.expressRateLimitInput');
    const authService = app.get('authService');

    const User = models.User;
    const UserConnection = models.UserConnection;
    const UserConsent = models.UserConsent;
    const Partner = models.Partner;
    const TokenRevocation = models.TokenRevocation;

    const {
        COOKIE_NAME_OPENID_AUTH_STATE,
        COOKIE_NAME_COS_AUTH_STATE,
        setStateCookie,
        getStateCookie,
        clearStateCookie,
        handleOpenIdErrorRedirect,
        setAuthCookie,
        clearSessionCookies,
        formatUserData,
        findValidInvite,
        createLocalUserWithConnection,
        updatePasswordAndInvalidateSessions,
        issuePasswordResetCode,
        validateAndConsumeResetCode
    } = authService;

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
                    inviteClaimed = true;
                } else {
                    const token = jwt.sign({ redirectSuccess }, config.session.privateKey, { algorithm: config.session.algorithm, expiresIn: '7d' });
                    await emailLib.sendAccountVerification(user.email, user.emailVerificationCode, token);
                    return res.ok(`Check your email ${email} to verify your account.`);
                }
            } else {
                // Email address is already in use.
                return res.ok(`Check your email ${email} to verify your account.`);
            }
        } else {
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
                    ip: req.ip,
                    action: req.method + ' ' + req.path
                }
            ));
        }

        if (user) {
            if (user.emailIsVerified && inviteClaimed) {
                setAuthCookie(req, res, user.id);
                return res.ok({ user: formatUserData(user), redirectSuccess });
            } else {
                const tokenData = {
                    redirectSuccess
                };

                const token = jwt.sign(tokenData, config.session.privateKey, { algorithm: config.session.algorithm, expiresIn: '7d' });
                await emailLib.sendAccountVerification(user.email, user.emailVerificationCode, token);
                return res.ok(`Check your email ${user.email} to verify your account.`);
            }
        } else {
            return res.ok(`Check your email ${user.email} to verify your account.`);
        }
    }));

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

            const { id, emailIsVerified } = user;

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
            if (result && result.length && !result[1] && !result[1].length) {
                logger.warn('Email verification ended up updating 0 rows. Hackers or new verification code has been generated in between?');

                return res.redirect(302, redirectSuccess + '?error=emailVerificationFailed');
            }

            if (getStateCookie(req, COOKIE_NAME_OPENID_AUTH_STATE)) {
                return res.redirect(urlLib.getApi('/api/auth/openid/authorize'));
            } else {
                if (!emailIsVerified) {
                    setAuthCookie(req, res, id);
                }

                return res.redirect(302, redirectSuccess);
            }
        } catch (err) {
            logger.warn('Sequelize DB error', err);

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

        await updatePasswordAndInvalidateSessions(user, newPassword);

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

        const passwordResetCode = await issuePasswordResetCode(user);

        const emailResult = await emailLib.sendPasswordReset(
            user.email,
            passwordResetCode
        );

        if (emailResult.done.length === 0 && emailResult.errors.length) {
            return res.badRequest(emailResult.errors[0].details);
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

        const isValidCode = await validateAndConsumeResetCode(user, passwordResetCode);
        if (!isValidCode) {
            return res.badRequest(
                'Invalid email, password or password reset code.'
            );
        }

        await updatePasswordAndInvalidateSessions(user, password);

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
        return res.ok(formatUserData(user));
    }));

    /**
     * Open ID Authorize
     *
     * Open ID authorization endpoint. This is the ONLY place where authorization and its following flow decision should be made.
     *
     * @see http://openid.net/specs/openid-connect-implicit-1_0.html#rfc.section.2.1.1
     */
    app.get('/api/auth/openid/authorize', function (req, res, next) {
        let reqQuery = req.query;

        const stateCookieData = getStateCookie(req, COOKIE_NAME_OPENID_AUTH_STATE);
        if (stateCookieData && !Object.keys(req.query).length) {
            reqQuery = stateCookieData;
        }

        const responseType = reqQuery.response_type;
        const clientId = reqQuery.client_id;
        const redirectUri = reqQuery.redirect_uri;
        const scope = reqQuery.scope;
        const nonce = reqQuery.nonce;
        const state = reqQuery.state;
        const uiLocales = reqQuery.ui_locales ? reqQuery.ui_locales.split(' ')[0] : 'en';
        const referer = req.headers.referer;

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

                if (!responseType || (responseType !== 'id_token token' && responseType !== 'token id_token')) {
                    return handleOpenIdErrorRedirect(
                        res,
                        redirectUri,
                        'unsupported_response_type',
                        'Unsupported "response_type" parameter value. Only "token id_token" is supported.',
                        state
                    );
                }

                if (!scope || scope !== 'openid') {
                    return handleOpenIdErrorRedirect(
                        res,
                        redirectUri,
                        'invalid_scope',
                        'Unsupported "scope" parameter value. Only "openid" is supported.',
                        state
                    );
                }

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

                if (req.user && req.user.userId) {
                    return UserConsent
                        .count({
                            where: {
                                userId: req.user.userId,
                                partnerId: clientId
                            }
                        })
                        .then(function (count) {
                            if (count) {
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

                                const idToken = jwt.sign(
                                    {
                                        iss: urlLib.getApi(),
                                        sub: req.user.userId,
                                        aud: clientId,
                                        exp: Math.floor(Date.now() / 1000) + 300,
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

                                clearStateCookie(res, COOKIE_NAME_OPENID_AUTH_STATE);
                                clearStateCookie(res, COOKIE_NAME_COS_AUTH_STATE);

                                return res.redirect(redirectUri + '#' + querystring.stringify(params));
                            } else {
                                setStateCookie(req, res, COOKIE_NAME_OPENID_AUTH_STATE);

                                return res.redirect(urlLib.getFe('/:language/partners/:partnerId/consent', {
                                    partnerId: clientId,
                                    language: uiLocales
                                }));
                            }
                        });
                } else {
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
            logger.warn('Open ID authorization flow has not been started', req.path);

            return res.badRequest('Open ID Authorization flow has not been started.');
        }

        const redirectUri = stateCookieData.redirect_uri;

        clearStateCookie(res, COOKIE_NAME_COS_AUTH_STATE);
        handleOpenIdErrorRedirect(res, redirectUri, 'access_denied', 'The resource owner or authorization server denied the request.', stateCookieData.state);
    });
};
