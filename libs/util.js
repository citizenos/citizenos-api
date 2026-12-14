'use strict';

const crypto = require('crypto');
const nodeUtil = require('util');
const { getRequestId } = require('../src/shared/utils/requestContext');

/**
 * Utils
 */

const emailToDisplayName = function (email) {
    if (!email || !email.indexOf('@') || email.indexOf('@') < 1) return null;

    let displayName = '';

    email.split('@')[0].split(/[._-]/).forEach(function (val) {
        displayName += val.charAt(0).toUpperCase() + val.substr(1) + ' ';
    });

    return displayName.trim();
};

/**
 * Mask an email address
 *
 * Example: make foo@bar.com to f*o@b*r.com
 *
 * @param {string} email Email
 */
const emailToMaskedEmail = function (email) {
    if (!email || typeof email !== 'string' || email.indexOf('@') < 1) return null;

    let [prefix, domain] = email.split('@');

    return prefix.substring(0, 2) + '******@' + domain;
};

const EMAIL_REGEX = /\b[a-zA-Z0-9_.+-]+(?:@|%40)[a-zA-Z0-9-]+\.[a-zA-Z0-9-.]+\b/gi;
const BEARER_REGEX = /\bBearer\s+[A-Za-z0-9\-_=]+\.[A-Za-z0-9\-_=]+\.?[A-Za-z0-9\-_=]*/gi;
const JWT_REGEX = /\beyJ[A-Za-z0-9\-_=]+\.[A-Za-z0-9\-_=]+\.[A-Za-z0-9\-_=]+\b/g;

const SENSITIVE_KEY_NAMES = new Set([
    'cookie',
    'set-cookie',
    'sessionid',
    'app.sid',
    'authorization',
    'x-api-key',
    'password',
    'newpassword',
    'currentpassword',
    'token',
    'accesstoken',
    'access_token',
    'refreshtoken',
    'refresh_token',
    'id_token',
    'secret',
    'clientsecret',
    'client_secret',
    'signaturevalue',
    'x-ssl-client-cert',
    'apikey',
    'authorizetoken'
]);

const maskEmailMatch = function (match) {
    const normalized = match.replace(/%40/i, '@');
    return emailToMaskedEmail(normalized) || match;
};

const maskStringValue = function (str) {
    return str
        .replace(EMAIL_REGEX, maskEmailMatch)
        .replace(BEARER_REGEX, 'Bearer [REDACTED]')
        .replace(JWT_REGEX, '[REDACTED_JWT]');
};

const sanitizeObjectForLog = function (value, seen) {
    if (value === null || value === undefined) {
        return value;
    }
    if (typeof value === 'string') {
        return maskStringValue(value);
    }
    if (typeof value !== 'object' || value instanceof Date || value instanceof RegExp || Buffer.isBuffer(value)) {
        return value;
    }
    if (seen.has(value)) {
        const err = new Error('Circular');
        err.isCircular = true;
        throw err;
    }
    seen.add(value);

    if (Array.isArray(value)) {
        const arr = value.map((item) => sanitizeObjectForLog(item, seen));
        seen.delete(value);
        return arr;
    }

    const out = {};
    for (const key of Object.keys(value)) {
        if (SENSITIVE_KEY_NAMES.has(String(key).toLowerCase())) {
            out[key] = '[REDACTED]';
        } else {
            out[key] = sanitizeObjectForLog(value[key], seen);
        }
    }
    seen.delete(value);
    return out;
};

/**
 * Mask any email addresses and sensitive secrets/headers in log data (strings, errors, or objects)
 *
 * @param {*} data
 * @param {WeakSet} [seen]
 * @returns {*} Masked data
 */
const maskLogData = function (data, seen = new WeakSet()) {
    if (typeof data === 'string') {
        return maskStringValue(data);
    }
    if (data instanceof Error) {
        if (seen.has(data)) {
            return '[Circular Error]';
        }
        seen.add(data);
        const cloned = Object.create(Object.getPrototypeOf(data));
        cloned.name = data.name;
        if (typeof data.message === 'string') {
            cloned.message = maskStringValue(data.message);
        }
        if (typeof data.stack === 'string') {
            cloned.stack = maskStringValue(data.stack);
        }
        Object.keys(data).forEach(key => {
            if (SENSITIVE_KEY_NAMES.has(String(key).toLowerCase())) {
                cloned[key] = '[REDACTED]';
            } else {
                cloned[key] = maskLogData(data[key], seen);
            }
        });
        return cloned;
    }
    if (typeof data === 'object' && data !== null && !(data instanceof Date) && !(data instanceof RegExp) && !Buffer.isBuffer(data)) {
        try {
            return sanitizeObjectForLog(data, seen);
        } catch {
            return maskStringValue(nodeUtil.inspect(data, { depth: 4 }));
        }
    }
    return data;
};

const attachRequestId = function (args, level) {
    const requestId = getRequestId();
    if (!requestId) {
        return args;
    }

    const prefix = `[req:${requestId}]`;
    const targetIndex = level === 'log' ? 1 : 0;
    const out = args.slice();

    if (out.length > targetIndex && typeof out[targetIndex] === 'string') {
        if (!out[targetIndex].startsWith(prefix)) {
            out[targetIndex] = `${prefix} ${out[targetIndex]}`;
        }
    } else if (out.length >= targetIndex) {
        out.splice(targetIndex, 0, prefix);
    }

    return out;
};

/**
 * Wrap a log4js logger so every log level masks emails in all arguments
 * and prepends the active AsyncLocalStorage request ID when inside an HTTP request.
 *
 * @param {object} rawLogger
 * @returns {object} Wrapped logger
 */
const wrapLogger = function (rawLogger) {
    if (!rawLogger) return rawLogger;
    const logger = Object.create(rawLogger);
    ['trace', 'debug', 'info', 'warn', 'error', 'fatal', 'mark', 'log'].forEach(level => {
        if (typeof rawLogger[level] === 'function') {
            logger[level] = function (...args) {
                const maskedArgs = args.map(arg => maskLogData(arg));
                return rawLogger[level].apply(rawLogger, attachRequestId(maskedArgs, level));
            };
        }
    });
    return logger;
};

const escapeHtml = function (text) {
    const map = {
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        '"': '&quot;',
        '\'': '&#039;'
    };

    return text.replace(/[&<>"']/g, function (m) {
        return map[m];
    });
};

/**
 * Generate a random string of characters a-zA-Z0-9
 *
 * @param {number} [length=8] Length of the string to generate, defaults to 8
 *
 * @return {string} Random string
 */
const randomString = function (length) {
    const charArr = [];
    const possible = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
    length = length ? length : 8;

    for (let i = 0; i < length; i++) {
        charArr.push(possible.charAt(crypto.randomInt(0, possible.length)));
    }

    return charArr.join('');
};

/**
 * Get a random number
 *
 * @param {number} min Min value
 * @param {number} max Max value
 *
 * @returns {number} Random number
 */
const randomNumber = function (min, max) {
    return Math.floor(Math.random() * (max - min + 1) + min);
};

/**
 * Get a random Personal Identification Code (PID)
 *
 * Valid for Estonia and Lithuania
 *
 * @returns {string} PID
 *
 */
const randomPid = function () {
    const sex = randomNumber(1, 6); // Odd - male, even - female
    const year = ('00' + randomNumber(0, 99)).slice(-2);
    const month = ('00' + randomNumber(1, 12)).slice(-2);
    const day = ('00' + randomNumber(1, 28)).slice(-2);
    const uniq = randomNumber(1000, 9999);

    return sex + year + month + day + uniq;
};

/**
 * Return a promisified stream
 *
 * @param {Stream} stream Stream
 *
 * @returns {Promise} Promise
 *
 * @private
 */
const streamToPromise = function (stream) {
    return new Promise(function (resolve, reject) {
        stream.on('end', resolve); // Readable stream has "end"
        stream.on('finish', resolve); // Writable stream has "finish"
        stream.on('error', reject);
    });
};

/**
 * Read a stream to Buffer
 *
 * @param {Stream.Readable} readableStream Stream
 *
 * @returns {Promise<Buffer>} Buffer of Stream data
 *
 * @private
 */
const streamToBuffer = function (readableStream) {
    return new Promise(function (resolve, reject) {
        let buf;

        readableStream.on('data', function (d) {
            if (typeof d === 'string') { // Mu2 streams send mixed Buffers and Strings as data event parameter
                d = Buffer.from(d);
            }
            if (!buf) {
                buf = d;
            } else {
                buf = Buffer.concat([buf, d]);
            }
        });

        readableStream.on('end', function () {
            return resolve(buf);
        });

        readableStream.on('error', reject);
    });
};


/**
 * Read a stream to String
 *
 * @param {Stream.Readable} readableStream Stream
 *
 * @returns {Promise<String>} Stream data as string
 *
 * @private
 */
const streamToString = function (readableStream) {
    return streamToBuffer(readableStream)
        .then(function (buffer) {
            return buffer.toString();
        });
};

const capitalizeFirstLetter = (str) => {
    return str[0].toUpperCase() + str.slice(1);
};

const sanitizeCsvCell = (value) => {
    if (Array.isArray(value)) {
        return value.map((item) => sanitizeCsvCell(item));
    }
    if (typeof value === 'string' && (/^[\t\r]*[=+\-@]/.test(value) || /^[\t\r]/.test(value))) {
        return `'${value}`;
    }
    return value;
};

const sanitizeCsvRow = (row) => {
    if (!row || typeof row !== 'object' || Array.isArray(row)) {
        return sanitizeCsvCell(row);
    }
    const sanitized = {};
    for (const key of Object.keys(row)) {
        sanitized[key] = sanitizeCsvCell(row[key]);
    }
    return sanitized;
};

const isValidImageUrl = (value) => {
    if (value === null || value === undefined || value === '') {
        return true;
    }
    if (typeof value !== 'string') {
        return false;
    }
    const trimmed = value.trim();
    if (!trimmed) {
        return true;
    }
    if (trimmed.startsWith('/')) {
        return !trimmed.startsWith('//');
    }
    try {
        const parsed = new URL(trimmed);
        return ['https:', 'http:'].includes(parsed.protocol);
    } catch {
        return false;
    }
};

const validateExternalAttachmentUrl = (source, link) => {
    if (!link || typeof link !== 'string') {
        return false;
    }
    let urlObject;
    try {
        urlObject = new URL(link);
    } catch {
        return false;
    }
    if (!['https:', 'http:'].includes(urlObject.protocol)) {
        return false;
    }
    const host = urlObject.hostname.toLowerCase();
    switch (source) {
        case 'dropbox':
            return ['www.dropbox.com', 'dropbox.com'].includes(host);
        case 'googledrive':
            return host === 'google.com' || host.endsWith('.google.com');
        case 'onedrive':
            return host === '1drv.ms';
        default:
            return false;
    }
};

module.exports.emailToDisplayName = emailToDisplayName;
module.exports.emailToMaskedEmail = emailToMaskedEmail;
module.exports.maskLogData = maskLogData;
module.exports.wrapLogger = wrapLogger;
module.exports.escapeHtml = escapeHtml;
module.exports.sanitizeCsvCell = sanitizeCsvCell;
module.exports.sanitizeCsvRow = sanitizeCsvRow;
module.exports.isValidImageUrl = isValidImageUrl;
module.exports.validateExternalAttachmentUrl = validateExternalAttachmentUrl;
module.exports.randomString = randomString;
module.exports.randomNumber = randomNumber;
module.exports.randomPid = randomPid;
module.exports.streamToPromise = streamToPromise;
module.exports.streamToBuffer = streamToBuffer;
module.exports.streamToString = streamToString;
module.exports.capitalizeFirstLetter = capitalizeFirstLetter;
