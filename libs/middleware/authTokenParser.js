'use strict';

/**
 * Middleware to parse authorization token and set "req.user" if the token is present and valid
 *
 * Partners use "Authorization: Bearer <JWT>
 * App itself uses cookie which contains JWT
 *
 * @param {object} req  Express request object
 * @param {object} res  Express response object
 * @param {function} next Express middleware function
 *
 * @returns {void}
 */
module.exports = function (req, res, next) {
    const app = req.app;
    const config = app.get('config');
    const logger = app.get('logger');
    const jwt = app.get('jwt');

    const TokenRevocation = app.get('models').TokenRevocation;
    const User = app.get('models').User;
    const redisCache = app.get('redisCache') || app.get('redis');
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
        jwt.verify(token, config.session.publicKey, {algorithms: [config.session.algorithm]}, async function (err, tokenData) {
            if (err) {
                if (cookieAuthorization && token === cookieAuthorization) {
                    res.clearCookie(config.session.name, {
                        path: config.session.cookie.path,
                        domain: config.session.cookie.domain
                    });
                }
                const fullPath = (req.originalUrl || `${req.baseUrl || ''}${req.path || ''}`).split('?')[0];
                if (req.method === 'POST' && fullPath === '/api/auth/logout') {
                    logger.info('loginCheck - Allowing logout with expired/invalid JWT', req.method, fullPath, err.message);
                    return next();
                }
                if (err.name === 'TokenExpiredError') {
                    logger.info('loginCheck - JWT token has expired', req.method, req.path, err);

                    return res.unauthorised('JWT token has expired');
                } else {
                    logger.warn('loginCheck - JWT error', req.method, req.path, err.message);

                    return res.unauthorised('Invalid JWT token');
                }
            }

            try {
                if (tokenData.tokenId) {
                    const revoked = await TokenRevocation.findOne({
                        where: {
                            tokenId: tokenData.tokenId
                        }
                    });

                    if (revoked) {
                        res.clearCookie(config.session.name, {
                            path: config.session.cookie.path,
                            domain: config.session.cookie.domain
                        });
                        return next();
                    }
                } else if (tokenData.aud) {
                    // Restricted-use JWTs (aud = "METHOD /api/...") are verified downstream by authTokenRestrictedUse
                    return next();
                } else {
                    logger.warn('loginCheck - JWT without tokenId rejected', req.method, req.path);
                    return res.unauthorised('Invalid JWT token');
                }

                const tokenUserId = tokenData.userId || tokenData.id;
                if (tokenUserId) {
                    let passwordChangedAtMs = redisCache?.getPasswordChangedAt ? await redisCache.getPasswordChangedAt(tokenUserId) : null;
                    if (passwordChangedAtMs === null && User && User.findByPk) {
                        const dbUser = await User.findByPk(tokenUserId, { attributes: ['id', 'passwordChangedAt'] });
                        if (!dbUser) {
                            if (redisCache?.setPasswordChangedAt) {
                                await redisCache.setPasswordChangedAt(tokenUserId, Date.now());
                            }
                            res.clearCookie(config.session.name, {
                                path: config.session.cookie.path,
                                domain: config.session.cookie.domain
                            });
                            return next();
                        }
                        if (dbUser.passwordChangedAt) {
                            passwordChangedAtMs = new Date(dbUser.passwordChangedAt).getTime();
                            if (redisCache?.setPasswordChangedAt) {
                                await redisCache.setPasswordChangedAt(tokenUserId, passwordChangedAtMs);
                            }
                        } else {
                            passwordChangedAtMs = 0;
                            if (redisCache?.setPasswordChangedAt) {
                                await redisCache.setPasswordChangedAt(tokenUserId, 0, 300);
                            }
                        }
                    }

                    const tokenIssuedAtMs = tokenData.issuedAtMs || (tokenData.iat ? tokenData.iat * 1000 : 0);
                    if (passwordChangedAtMs > 0 && tokenIssuedAtMs < passwordChangedAtMs) {
                        res.clearCookie(config.session.name, {
                            path: config.session.cookie.path,
                            domain: config.session.cookie.domain
                        });
                        return next();
                    }
                }

                req.user = tokenData;
                req.user.id = tokenUserId;
                return next();
            } catch (verifyErr) {
                return next(verifyErr);
            }
        });
    } else {
        return next();
    }
};
