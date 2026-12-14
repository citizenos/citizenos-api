'use strict';

module.exports = function (app) {
    const config = app.get('config');
    const passport = app.get('passport');
    const urlLib = app.get('urlLib');
    const authService = app.get('authService');

    const {
        COOKIE_NAME_COS_AUTH_STATE,
        setStateCookie,
        setAuthCookie,
        handleCallbackRedirect
    } = authService;

    if (config.passport?.google?.clientId && config.passport?.google?.clientSecret) {
        app.get(config.passport.google.url, function (req, res, next) {
            setStateCookie(req, res, COOKIE_NAME_COS_AUTH_STATE);

            passport.authenticate('google', {
                scope: ['https://www.googleapis.com/auth/userinfo.email'],
                prompt: 'select_account',
                keepSessionInfo: true,
                state: true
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
            setStateCookie(req, res, COOKIE_NAME_COS_AUTH_STATE);

            passport.authenticate('facebook', {
                scope: ['email'],
                keepSessionInfo: true,
                display: req.query.display ? 'popup' : null,
                state: true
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

        app.post('/api/auth/facebook/data-deletion', async function (req, res, next) {
            try {
                const result = await authService.handleFacebookDataDeletion(req.body?.signed_request);
                return res.status(200).json(result);
            } catch (err) {
                return next(err);
            }
        });

        app.get('/api/auth/facebook/data-deletion/:confirmationCode', function (req, res) {
            const code = req.params.confirmationCode;
            if (!/^[a-f0-9]{24}$/.test(code)) {
                return res.badRequest('Invalid confirmation code');
            }
            return res.ok({
                confirmation_code: code,
                status: 'completed'
            });
        });
    }
};
