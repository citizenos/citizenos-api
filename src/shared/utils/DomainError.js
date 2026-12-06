'use strict';

const DEFAULT_MESSAGES = {
    400: 'Bad request',
    401: 'Unauthorized',
    403: 'Forbidden',
    404: 'Not Found',
    409: 'Conflict',
    410: 'Gone',
    500: 'Internal Server Error',
    501: 'Not Implemented'
};

/**
 * Format HTTP status and subCode into CitizenOS 5-digit status.code.
 * Matches libs/models/Response.js convention.
 *
 * @param {number} httpStatus HTTP status code (400-599)
 * @param {number} [subCode=0] Numeric sub-code (0-99) or pre-formatted 5-digit code
 * @returns {number}
 */
function formatErrorCode (httpStatus, subCode) {
    if (typeof subCode === 'number' && subCode >= 10000) {
        return subCode;
    }

    return parseInt(httpStatus + ('00' + (subCode || 0).toString()).slice(-2), 10);
}

/**
 * Express-free typed domain error carrying HTTP status, 5-digit CitizenOS code,
 * and optional validation/field errors payload.
 */
class DomainError extends Error {
    constructor (status, message, subCode, errors) {
        if (message && typeof message === 'object') {
            errors = message;
            message = null;
        }
        if (subCode && typeof subCode === 'object') {
            errors = subCode;
            subCode = 0;
        }

        const httpStatus = status || 500;
        const resolvedMessage = message || DEFAULT_MESSAGES[httpStatus] || 'Internal Server Error';

        super(resolvedMessage);

        this.name = 'DomainError';
        this.isDomainError = true;
        this.status = httpStatus;
        this.statusCode = httpStatus;
        this.subCode = (typeof subCode === 'number' && subCode >= 10000) ? subCode % 100 : (subCode || 0);
        this.code = formatErrorCode(httpStatus, subCode);

        if (errors) {
            this.errors = errors;
        }

        if (Error.captureStackTrace) {
            Error.captureStackTrace(this, this.constructor);
        }
    }

    static badRequest (message, subCode, errors) {
        return new DomainError(400, message, subCode, errors);
    }

    static unauthorised (message, subCode, errors) {
        return new DomainError(401, message, subCode, errors);
    }

    static unauthorized (message, subCode, errors) {
        return new DomainError(401, message, subCode, errors);
    }

    static forbidden (message, subCode, errors) {
        return new DomainError(403, message, subCode, errors);
    }

    static notFound (message, subCode, errors) {
        return new DomainError(404, message, subCode, errors);
    }

    static conflict (message, subCode, errors) {
        return new DomainError(409, message, subCode, errors);
    }

    static gone (message, subCode, errors) {
        return new DomainError(410, message, subCode, errors);
    }

    static internal (message, subCode, errors) {
        return new DomainError(500, message, subCode, errors);
    }
}

module.exports = DomainError;
