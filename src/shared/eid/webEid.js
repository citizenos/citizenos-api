'use strict';

const crypto = require('crypto');

const NONCE_COOKIE_NAME = 'cos.idNonce';
const NONCE_TTL_SECONDS = 300;
const NONCE_MAX_AGE_MS = NONCE_TTL_SECONDS * 1000;

const ALG_MAP = {
    RS256: { hash: 'sha256', padding: crypto.constants.RSA_PKCS1_PADDING },
    RS384: { hash: 'sha384', padding: crypto.constants.RSA_PKCS1_PADDING },
    RS512: { hash: 'sha512', padding: crypto.constants.RSA_PKCS1_PADDING },
    PS256: { hash: 'sha256', padding: crypto.constants.RSA_PKCS1_PSS_PADDING, saltLength: 32 },
    PS384: { hash: 'sha384', padding: crypto.constants.RSA_PKCS1_PSS_PADDING, saltLength: 48 },
    PS512: { hash: 'sha512', padding: crypto.constants.RSA_PKCS1_PSS_PADDING, saltLength: 64 },
    ES256: { hash: 'sha256', isEc: true },
    ES384: { hash: 'sha384', isEc: true },
    ES512: { hash: 'sha512', isEc: true }
};

const createValidationError = function (message) {
    const err = new Error(message);
    err.name = 'ValidationError';
    return err;
};

const normalizeCertBase64 = function (cert) {
    if (!cert || typeof cert !== 'string') {
        throw createValidationError('Invalid certificate.');
    }
    return cert
        .replace(/-----BEGIN CERTIFICATE-----/g, '')
        .replace(/-----END CERTIFICATE-----/g, '')
        .replace(/\s+/g, '');
};

const base64CertToPem = function (certBase64) {
    const lines = certBase64.match(/.{1,64}/g) || [certBase64];
    return `-----BEGIN CERTIFICATE-----\n${lines.join('\n')}\n-----END CERTIFICATE-----`;
};

const resolveAllowedOrigin = function (req, config) {
    const requestOrigin = req.headers?.origin;
    const feOrigin = config.url?.fe ? new URL(config.url.fe).origin : null;

    if (!requestOrigin) {
        if (!feOrigin) {
            throw createValidationError('Missing origin for Web-eID verification.');
        }
        return feOrigin;
    }

    let parsedOrigin;
    try {
        parsedOrigin = new URL(requestOrigin).origin;
    } catch {
        throw createValidationError('Invalid Origin header.');
    }

    if (feOrigin && parsedOrigin.toLowerCase() === feOrigin.toLowerCase()) {
        return parsedOrigin;
    }

    const corsOrigins = config.api?.cors?.origin || [];
    for (const pattern of corsOrigins) {
        if (new RegExp(pattern, 'i').test(parsedOrigin)) {
            return parsedOrigin;
        }
    }

    throw createValidationError('Untrusted origin for Web-eID authentication.');
};

const verifyChallengeSignature = function ({ pem, origin, nonce, algorithm, signature }) {
    if (!algorithm || typeof algorithm !== 'string') {
        throw createValidationError('Missing Web-eID signature algorithm.');
    }
    const algUpper = algorithm.toUpperCase();
    const algSpec = ALG_MAP[algUpper];
    if (!algSpec) {
        throw createValidationError('Unsupported Web-eID signature algorithm.');
    }
    if (!signature || typeof signature !== 'string') {
        throw createValidationError('Missing Web-eID proof-of-possession signature.');
    }

    let sigBuf;
    try {
        sigBuf = Buffer.from(signature, 'base64');
    } catch {
        throw createValidationError('Malformed Web-eID signature.');
    }
    if (!sigBuf.length) {
        throw createValidationError('Empty Web-eID signature.');
    }

    const x509 = new crypto.X509Certificate(pem);
    const now = Date.now();
    const validFrom = Date.parse(x509.validFrom);
    const validTo = Date.parse(x509.validTo);
    if (Number.isNaN(validFrom) || Number.isNaN(validTo) || now < validFrom || now > validTo) {
        throw createValidationError('ID-card certificate is expired or not yet valid.');
    }

    const originHash = crypto.createHash(algSpec.hash).update(origin, 'utf8').digest();
    const nonceHash = crypto.createHash(algSpec.hash).update(nonce, 'utf8').digest();
    const tbs = Buffer.concat([originHash, nonceHash]);

    const keyOptions = { key: x509.publicKey };
    if (algSpec.padding !== undefined) {
        keyOptions.padding = algSpec.padding;
        if (algSpec.saltLength !== undefined) {
            keyOptions.saltLength = algSpec.saltLength;
        }
    }

    let isValid = false;
    if (algSpec.isEc) {
        // Web-eID browsers produce IEEE P1363 raw (r||s) for ECDSA, some tools produce DER
        isValid = crypto.verify(algSpec.hash, tbs, { ...keyOptions, dsaEncoding: 'ieee-p1363' }, sigBuf);
        if (!isValid) {
            isValid = crypto.verify(algSpec.hash, tbs, { ...keyOptions, dsaEncoding: 'der' }, sigBuf);
        }
    } else {
        isValid = crypto.verify(algSpec.hash, tbs, keyOptions, sigBuf);
    }

    if (!isValid) {
        throw createValidationError('Invalid Web-eID signature.');
    }
};

module.exports = function (app, deps = {}) {
    const config = app.get('config');
    const jwt = app.get('jwt');
    const redisCache = app.get('redisCache');
    const certTrust = deps.certTrust || app.get('certTrust');
    const validator = require('mobiil-id-rest/dist/validator');

    const issueNonce = async function (req, res) {
        if (!res && req && typeof req.cookie === 'function') {
            res = req;
            req = null;
        }
        const nonce = crypto.randomBytes(32).toString('base64');

        if (redisCache && redisCache.setWebEidNonce) {
            await redisCache.setWebEidNonce(nonce, NONCE_TTL_SECONDS);
        }

        const nonceJwt = jwt.sign(
            { nonce, purpose: 'web-eid-auth' },
            config.session.privateKey,
            { expiresIn: `${NONCE_TTL_SECONDS}s`, algorithm: config.session.algorithm }
        );

        const cookieOptions = Object.assign(
            {},
            config.session.cookie,
            {
                maxAge: NONCE_MAX_AGE_MS,
                secure: Boolean((config.session.cookie && config.session.cookie.secure) || (req && req.secure))
            }
        );
        delete cookieOptions.domain;

        res.cookie(NONCE_COOKIE_NAME, nonceJwt, cookieOptions);

        return nonce;
    };

    const extractAndConsumeNonce = async function (req, res, authToken) {
        const cookieToken = req.cookies && req.cookies[NONCE_COOKIE_NAME];
        let nonce = null;

        if (cookieToken) {
            try {
                const decoded = jwt.verify(cookieToken, config.session.publicKey, {
                    algorithms: [config.session.algorithm]
                });
                if (decoded && decoded.purpose === 'web-eid-auth' && typeof decoded.nonce === 'string') {
                    nonce = decoded.nonce;
                }
            } catch {
                throw createValidationError('Invalid or expired Web-eID challenge cookie.');
            }
            if (res && res.clearCookie) {
                const clearOptions = Object.assign({}, config.session.cookie, {
                    secure: Boolean((config.session.cookie && config.session.cookie.secure) || (req && req.secure))
                });
                delete clearOptions.maxAge;
                delete clearOptions.domain;
                res.clearCookie(NONCE_COOKIE_NAME, clearOptions);
            }
        } else if (authToken && typeof authToken.nonce === 'string') {
            nonce = authToken.nonce;
        }

        if (!nonce) {
            throw createValidationError('Missing or expired Web-eID authentication challenge.');
        }

        if (redisCache && redisCache.consumeWebEidNonce) {
            const consumed = await redisCache.consumeWebEidNonce(nonce);
            if (!consumed) {
                throw createValidationError('Web-eID authentication challenge expired or already used.');
            }
        } else if (!cookieToken) {
            throw createValidationError('Web-eID challenge cookie is required.');
        }

        return nonce;
    };

    const verifyCertAndExtractInfo = async function (certInput) {
        const clientCert = normalizeCertBase64(certInput);
        const issuers = config.services?.smartId?.issuers || config.services?.signature?.certificates?.issuers;

        try {
            await validator.validateCert(clientCert, issuers, 'base64');
            const { x509 } = certTrust.verifyCertificateChain(clientCert, 'base64');
            certTrust.verifyClientAuthKeyUsage(x509);
            const personalInfo = await validator.getCertUserData(clientCert, 'base64');
            personalInfo.countryCode = personalInfo.country;
            delete personalInfo.country;

            return { clientCert, personalInfo };
        } catch (err) {
            if (err.name === 'ValidationError') {
                throw err;
            }
            throw createValidationError(err.message || 'Invalid certificate.');
        }
    };

    const verifyWebEidAuthToken = async function (req, res, authToken) {
        if (!authToken || !authToken.unverifiedCertificate) {
            throw createValidationError('Missing Web-eID certificate.');
        }
        if (!authToken.signature || !authToken.algorithm) {
            throw createValidationError('Web-eID signature and algorithm are required.');
        }

        const nonce = await extractAndConsumeNonce(req, res, authToken);
        const origin = resolveAllowedOrigin(req, config);
        const { clientCert, personalInfo } = await verifyCertAndExtractInfo(authToken.unverifiedCertificate);
        const pem = base64CertToPem(clientCert);

        verifyChallengeSignature({
            pem,
            origin,
            nonce,
            algorithm: authToken.algorithm,
            signature: authToken.signature
        });

        return personalInfo;
    };

    const verifyHeaderCert = async function (headerCert) {
        if (config.services?.idCard || config.services?.trustClientCertHeader !== true) {
            throw createValidationError('X-SSL-Client-Cert authentication is disabled.');
        }
        const { personalInfo } = await verifyCertAndExtractInfo(headerCert);
        return personalInfo;
    };

    return {
        NONCE_COOKIE_NAME,
        issueNonce,
        verifyWebEidAuthToken,
        verifyHeaderCert,
        verifyCertAndExtractInfo,
        verifyChallengeSignature
    };
};
