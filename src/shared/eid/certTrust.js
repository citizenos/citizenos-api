'use strict';

const crypto = require('crypto');
const fs = require('fs');
const Tsl = require('undersign/lib/tsl');

const EKU_CLIENT_AUTH = '1.3.6.1.5.5.7.3.2';

const createValidationError = function (message) {
    const err = new Error(message);
    err.name = 'ValidationError';
    return err;
};

const toX509 = function (certInput, format = 'base64') {
    if (certInput instanceof crypto.X509Certificate) {
        return certInput;
    }
    if (Buffer.isBuffer(certInput)) {
        return new crypto.X509Certificate(certInput);
    }
    if (typeof certInput !== 'string' || !certInput.trim()) {
        throw createValidationError('Invalid certificate.');
    }

    const trimmed = certInput.trim();
    if (trimmed.includes('-----BEGIN CERTIFICATE-----')) {
        return new crypto.X509Certificate(trimmed);
    }

    let encoding = format;
    if (encoding === 'der') {
        encoding = 'hex';
    }
    const clean = trimmed.replace(/\s+/g, '');
    const der = Buffer.from(clean, encoding === 'hex' ? 'hex' : 'base64');
    if (!der.length) {
        throw createValidationError('Invalid certificate.');
    }
    return new crypto.X509Certificate(der);
};

module.exports = function (app) {
    const config = app.get('config');
    const logger = app.get('logger');

    const tslCas = [];
    const seenFingerprints = new Set();

    const addCaCert = (targetList, certObj) => {
        try {
            const x509 = toX509(certObj, 'base64');
            if (!seenFingerprints.has(x509.fingerprint256)) {
                seenFingerprints.add(x509.fingerprint256);
                targetList.push(x509);
            }
        } catch (err) {
            if (logger) {
                logger.warn('Skipping unparseable CA certificate:', err.message);
            }
        }
    };

    const tslPaths = config.services?.signature?.certificates?.tsl;
    const tslPathList = Array.isArray(tslPaths) ? tslPaths : (tslPaths ? [tslPaths] : []);
    for (const tslPath of tslPathList) {
        try {
            const tsl = Tsl.parse(fs.readFileSync(tslPath));
            if (tsl && tsl.certificates) {
                tsl.certificates.forEach((cert) => {
                    addCaCert(tslCas, cert.toBuffer());
                });
            }
        } catch (err) {
            if (logger) {
                logger.error('Failed to load TSL certificates from ' + tslPath, err.message);
            }
        }
    }

    const extraTestCas = [];

    const addTestTrustedCa = function (certInput, format = 'base64') {
        if (process.env.NODE_ENV !== 'test') {
            throw new Error('addTestTrustedCa is only allowed in test environment.');
        }
        const x509 = toX509(certInput, format);
        extraTestCas.push(x509);
        return x509;
    };

    const clearTestTrustedCas = function () {
        if (process.env.NODE_ENV !== 'test') {
            throw new Error('clearTestTrustedCas is only allowed in test environment.');
        }
        extraTestCas.length = 0;
    };

    const verifyCertificateChain = function (certInput, format = 'base64') {
        let x509;
        try {
            x509 = toX509(certInput, format);
        } catch (err) {
            if (err.name === 'ValidationError') {
                throw err;
            }
            throw createValidationError('Invalid certificate.');
        }

        const now = Date.now();
        const validFrom = Date.parse(x509.validFrom);
        const validTo = Date.parse(x509.validTo);
        if (Number.isNaN(validFrom) || Number.isNaN(validTo) || now < validFrom || now > validTo) {
            throw createValidationError('Certificate not active');
        }

        const trustedCas = tslCas.concat(extraTestCas);
        for (const ca of trustedCas) {
            const caFrom = Date.parse(ca.validFrom);
            const caTo = Date.parse(ca.validTo);
            if (Number.isNaN(caFrom) || Number.isNaN(caTo) || now < caFrom || now > caTo) {
                continue;
            }
            if (!x509.checkIssued(ca)) {
                continue;
            }
            if (x509.verify(ca.publicKey)) {
                return { x509, issuerCa: ca };
            }
        }

        throw createValidationError('Certificate issuer is not trusted.');
    };

    const verifyClientAuthKeyUsage = function (certInput, format = 'base64') {
        const x509 = toX509(certInput, format);
        // Node X509Certificate.keyUsage contains Extended Key Usage OIDs when present
        if (Array.isArray(x509.keyUsage) && x509.keyUsage.length > 0 && !x509.keyUsage.includes(EKU_CLIENT_AUTH)) {
            throw createValidationError('Certificate is not valid for client authentication.');
        }
        return true;
    };

    const verifyDataSignature = function (certInput, signable, signatureBuffer, hashAlg = 'sha256') {
        if (!signatureBuffer || !Buffer.isBuffer(signatureBuffer) || !signatureBuffer.length) {
            return false;
        }
        const x509 = toX509(certInput, 'base64');
        const tbs = Buffer.isBuffer(signable) ? signable : Buffer.from(String(signable), 'utf8');
        const keyType = x509.publicKey.asymmetricKeyType;

        if (keyType === 'ec') {
            if (crypto.verify(hashAlg, tbs, { key: x509.publicKey, dsaEncoding: 'ieee-p1363' }, signatureBuffer)) {
                return true;
            }
            return crypto.verify(hashAlg, tbs, { key: x509.publicKey, dsaEncoding: 'der' }, signatureBuffer);
        }

        return crypto.verify(hashAlg, tbs, x509.publicKey, signatureBuffer);
    };

    return {
        toX509,
        verifyCertificateChain,
        verifyClientAuthKeyUsage,
        verifyDataSignature,
        addTestTrustedCa,
        clearTestTrustedCas
    };
};
