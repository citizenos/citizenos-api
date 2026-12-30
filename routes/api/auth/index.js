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
    const jwt = app.get('jwt');
    const querystring = app.get('querystring');
    const urlLib = app.get('urlLib');
    const url = app.get('url');

    const speedLimiter = app.get('speedLimiter');
    const rateLimiter = app.get('rateLimiter');
    const expressRateLimitInput = app.get('middleware.expressRateLimitInput');
    const authService = app.get('authService');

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
        updatePasswordAndInvalidateSessions,
        issuePasswordResetCode,
        validateAndConsumeResetCode,
        getPartnerById,
        findUserById,
        findUserByEmail,
        findUserByEmailAndResetCode,
        signupLocalUser,
        verifyEmailByCode,
        hasUserConsent,
        issueOpenIdTokens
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

        const result = await signupLocalUser({
            email,
            password,
            name,
            company,
            language,
            preferences,
            inviteId,
            termsVersion,
            ip: req.ip,
            action: req.method + ' ' + req.path
        });

        if (result.status === 'claimed') {
            setAuthCookie(req, res, result.user.id);
            return res.ok({ user: formatUserData(result.user), redirectSuccess });
        }

        if (result.status === 'verify_existing' || result.status === 'verify_new') {
            const token = jwt.sign({ redirectSuccess }, config.session.privateKey, { algorithm: config.session.algorithm, expiresIn: '7d' });
            await emailLib.sendAccountVerification(result.user.email, result.user.emailVerificationCode, token);
            const responseEmail = result.status === 'verify_new' ? result.user.email : email;
            return res.ok(`Check your email ${responseEmail} to verify your account.`);
        }

        return res.ok(`Check your email ${email} to verify your account.`);
    }));

    /**
     * Login
     */
    app.post('/api/auth/login', rateLimiter(50), speedLimiter(15), expressRateLimitInput(['body.email'], 15 * 60 * 1000, 10), function (req, res, next) {
        if (req.body?.email) {
            logger.debug('authenticate local', util.emailToMaskedEmail(req.body.email));
        }
        passport.authenticate('local', {
            keepSessionInfo: true
        }, function (err, user) {
            if (err instanceof Error) {
                return next(err);
            }
            if (err || !user) {
                logger.warn('Login failed for user', util.emailToMaskedEmail(req.body?.email) || '[invalid email]', err?.message);
                return res.badRequest(err?.message, err?.code);
            }

            setAuthCookie(req, res, user.id);

            return res.ok(user);
        })(req, res, next);
    });

    app.post('/api/auth/logout', asyncMiddleware(async function (req, res) {
        await clearSessionCookies(req, res);
        return res.ok({});
    }));

    const appendQueryParam = (targetUrl, key, value) => {
        try {
            const parsed = new URL(targetUrl);
            parsed.searchParams.set(key, value);
            return parsed.toString();
        } catch {
            const sep = targetUrl.includes('?') ? '&' : '?';
            return `${targetUrl}${sep}${encodeURIComponent(key)}=${encodeURIComponent(value)}`;
        }
    };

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
            const verified = await verifyEmailByCode(code);
            if (!verified) {
                return res.redirect(302, appendQueryParam(redirectSuccess, 'error', 'emailVerificationFailed'));
            }

            const { id, emailIsVerified } = verified;

            if (getStateCookie(req, COOKIE_NAME_OPENID_AUTH_STATE)) {
                return res.redirect(urlLib.getApi('/api/auth/openid/authorize'));
            } else {
                if (!emailIsVerified) {
                    setAuthCookie(req, res, id);
                }

                return res.redirect(302, appendQueryParam(redirectSuccess, 'emailVerified', 'true'));
            }
        } catch (err) {
            logger.warn('Sequelize DB error', err);

            return res.redirect(302, appendQueryParam(redirectSuccess, 'error', 'emailVerificationFailed'));
        }
    }));

    app.post('/api/auth/password', loginCheck(), asyncMiddleware(async function (req, res) {
        const currentPassword = req.body.currentPassword;
        const newPassword = req.body.newPassword;

        const user = await findUserById(req.user.userId);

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

        const user = await findUserByEmail(email);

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

        const user = await findUserByEmailAndResetCode(email, passwordResetCode);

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
        const user = await findUserById(req.user.userId);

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

        getPartnerById(clientId)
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
                    return hasUserConsent(req.user.userId, clientId)
                        .then(function (consented) {
                            if (consented) {
                                const { accessToken, idToken } = issueOpenIdTokens({
                                    userId: req.user.userId,
                                    clientId,
                                    nonce
                                });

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
