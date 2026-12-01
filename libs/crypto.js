'use strict';

const HASH_TYPES = {
    sha1: {
        name: 'SHA-1',
        length: 40
    },
    sha224: {
        name: 'SHA-224',
        length: 56
    },
    sha256: {
        name: 'SHA-256',
        length: 64
    },
    sha384: {
        name: 'SHA-384',
        length: 96
    },
    sha512: {
        name: 'SHA-512',
        length: 128
    }
};

const crypto = require('crypto');
const base64url = require('base64-url');

const SCRYPT_PREFIX = 'scrypt$';
const SCRYPT_KEYLEN = 64;
const SCRYPT_PARAMS = { N: 16384, r: 8, p: 1 };

/**
 * Constant-time equality comparison for strings.
 *
 * @param {string} a First value
 * @param {string} b Second value
 * @returns {boolean}
 */
const _safeEqual = function (a, b) {
    if (typeof a !== 'string' || typeof b !== 'string') {
        return false;
    }
    const bufA = Buffer.from(a, 'utf8');
    const bufB = Buffer.from(b, 'utf8');
    const digestA = crypto.createHash('sha256').update(bufA).digest();
    const digestB = crypto.createHash('sha256').update(bufB).digest();

    return crypto.timingSafeEqual(digestA, digestB) && bufA.length === bufB.length;
};

/**
 * Check whether a stored hash uses salted scrypt format.
 *
 * @param {string} storedHash
 * @returns {boolean}
 */
const _isScryptHash = function (storedHash) {
    return typeof storedHash === 'string' && storedHash.startsWith(SCRYPT_PREFIX);
};

/**
 * Check whether a stored hash is a legacy unsalted hash needing re-hash on login.
 *
 * @param {string} storedHash
 * @returns {boolean}
 */
const _isLegacyPasswordHash = function (storedHash) {
    return Boolean(storedHash && typeof storedHash === 'string' && !_isScryptHash(storedHash));
};

/**
 * Hash a password using salted scrypt.
 *
 * @param {string} password Plaintext password
 * @returns {string|null}
 */
const _hashPassword = function (password) {
    if (password === null || password === undefined) {
        return null;
    }
    const salt = crypto.randomBytes(16).toString('hex');
    const derived = crypto.scryptSync(String(password), salt, SCRYPT_KEYLEN, SCRYPT_PARAMS).toString('hex');

    return `${SCRYPT_PREFIX}${salt}$${derived}`;
};

/**
 * Verify a plaintext password against either scrypt or legacy SHA-256 hash.
 *
 * @param {string} password Plaintext password
 * @param {string} storedHash Stored password hash
 * @returns {boolean}
 */
const _verifyPassword = function (password, storedHash) {
    if (typeof password !== 'string' || typeof storedHash !== 'string' || !storedHash) {
        return false;
    }

    if (_isScryptHash(storedHash)) {
        const parts = storedHash.split('$');
        if (parts.length !== 3) {
            return false;
        }
        const salt = parts[1];
        const expectedHex = parts[2];
        const expectedBuf = Buffer.from(expectedHex, 'hex');
        const derivedBuf = crypto.scryptSync(password, salt, expectedBuf.length, SCRYPT_PARAMS);

        return expectedBuf.length === derivedBuf.length && crypto.timingSafeEqual(derivedBuf, expectedBuf);
    }

    const legacyHash = _getHash(password, 'sha256');
    return _safeEqual(legacyHash, storedHash);
};

/**
 * Get a hash of string
 *
 * @param {string} data Data to be hashed
 * @param {string} algorithm Algorithm to be used (sha1, md5, sha256, sha512..)
 *
 * @returns {string} Hash
 */
const _getHash = function (data, algorithm) {
    if (data === null) {
        return null;
    }

    const sum = crypto.createHash(algorithm);
    sum.update(data);

    return sum.digest('hex');
};

/**
 * Get OpenID "at_hash"
 *
 * @param {string} data Data to be hashed
 * @param {string} algorithm Hash algorithm
 *
 * @returns {string} OpenID "at_hash"
 *
 * @see http://openid.net/specs/openid-connect-implicit-1_0.html#IDToken
 */
const _getAtHash = function (data, algorithm) {
    if (data === null) {
        return null;
    }

    const sum = crypto.createHash(algorithm);
    sum.update(data);

    const hash = sum.digest();

    return base64url.encode(hash.slice(0, 16).toString('hex'));
};

/**
 * Check if string is hex or not
 *
 * @param {string} string String to check
 *
 * @returns {boolean} True if is hex string
 *
 * @private
 */
const _isHexString = function (string) {
    const regexp = /^[0-9a-fA-F]+$/;

    return regexp.test(string);
};

/**
 * Find out the type of hash
 *
 * Port from CertificateHelper bundled with DigiDocService sample application
 *
 * @param {string} hash Hash in HEX encoding
 *
 * @return {string|null} Hash type SHA-1, SHA-256... or null detection failed
 *
 * @throws {Error} IF hash is not HEX encoded
 *
 * @private
 */
const _getHashType = function (hash) {
    if (!_isHexString(hash)) {
        throw Error('Hash must be in HEX encoding!');
    }

    for (let type in HASH_TYPES) {
        if (Object.prototype.hasOwnProperty.call(HASH_TYPES, type)) {
            const typeO = HASH_TYPES[type];
            if (hash.length === typeO.length) {
                return typeO.name;
            }
        }
    }

    return null;
};

const LEGACY_ALGORITHM = 'aes-256-ctr';
const GCM_ALGORITHM = 'aes-256-gcm';
const GCM_IV_LENGTH = 12;
const GCM_TAG_LENGTH = 16;
const GCM_PREFIX = 'gcm';

const _deriveAesKey = (secret) => {
    return crypto.createHash('sha256').update(String(secret)).digest();
};

const _encrypt = (secret, data) => {
    const key = _deriveAesKey(secret);
    const iv = crypto.randomBytes(GCM_IV_LENGTH);
    const cipher = crypto.createCipheriv(GCM_ALGORITHM, key, iv, { authTagLength: GCM_TAG_LENGTH });
    const encrypted = Buffer.concat([cipher.update(JSON.stringify(data), 'utf8'), cipher.final()]);
    const authTag = cipher.getAuthTag();

    return `${GCM_PREFIX}:${iv.toString('hex')}:${authTag.toString('hex')}:${encrypted.toString('hex')}`;
};

const _decrypt = (secret, data) => {
    if (!data || typeof data !== 'string') {
        throw new Error('Invalid encrypted payload');
    }

    if (data.startsWith(`${GCM_PREFIX}:`)) {
        const parts = data.split(':');
        if (parts.length !== 4) {
            throw new Error('Malformed encrypted payload');
        }
        const key = _deriveAesKey(secret);
        const iv = Buffer.from(parts[1], 'hex');
        const authTag = Buffer.from(parts[2], 'hex');
        const ciphertext = Buffer.from(parts[3], 'hex');
        if (iv.length !== GCM_IV_LENGTH) {
            throw new Error('Invalid IV length');
        }
        if (authTag.length !== GCM_TAG_LENGTH) {
            throw new Error('Invalid authentication tag length');
        }
        const decipher = crypto.createDecipheriv(GCM_ALGORITHM, key, iv, { authTagLength: GCM_TAG_LENGTH });
        decipher.setAuthTag(authTag);
        const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);

        return JSON.parse(decrypted.toString('utf8'));
    }

    // Legacy AES-256-CTR fallback for reading pre-upgrade tokens during rotation
    const keyBase64 = crypto.createHash('sha256').update(String(secret)).digest('base64');
    const textParts = data.split(':');
    if (textParts.length !== 2) {
        throw new Error('Invalid legacy encrypted payload');
    }
    const iv = Buffer.from(textParts[0], 'hex');
    if (iv.length !== 16) {
        throw new Error('Invalid legacy IV length');
    }
    const encryptedText = Buffer.from(textParts[1], 'hex');
    const decipher = crypto.createDecipheriv(LEGACY_ALGORITHM, Buffer.from(keyBase64, 'base64'), iv);
    const decrypted = Buffer.concat([decipher.update(encryptedText), decipher.final()]);

    return JSON.parse(decrypted.toString());
};

module.exports = {
    getHash: _getHash,
    getAtHash: _getAtHash,
    getHashType: _getHashType,
    encrypt: _encrypt,
    decrypt: _decrypt,
    safeEqual: _safeEqual,
    isScryptHash: _isScryptHash,
    isLegacyPasswordHash: _isLegacyPasswordHash,
    hashPassword: _hashPassword,
    verifyPassword: _verifyPassword
};
