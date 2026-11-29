'use strict';

/**
 * Url service
 *
 * @param {object} config
 *  - {object} url
 *    - {string} fe Front-end (FE) base url
 *    - {string} api API base url
 *
 * @returns {object} Public interface
 */
module.exports = function (config) {

    var _getAbsoluteUrl = function (baseUrl, path, params, query) {
        if (!path) {
            return baseUrl;
        }

        if (params) {
            Object.keys(params).forEach(function (key) {
                path = path.replace(':' + key, params[key]);
            });
        }

        var queryString = '';
        if (query) {
            Object.keys(query).forEach(function (key) {
                var value = query[key];
                if (value) {
                    queryString += key + '=' + encodeURIComponent(value) + '&';
                }
            });
            if (queryString.length) {
                queryString = '?' + queryString.slice(0, -1);
            }
        }

        return baseUrl + path + queryString;
    };

    /**
     * Get absolute API url
     *
     * @param {string} [path] Path
     * @param {object} [params] Parameters to be replace in the url
     * @param {object} [query] Query parameters to be added to the url
     *
     * @returns {string} Absolute url
     *
     * @private
     */
    var _getApi = function (path, params, query) {
        return _getAbsoluteUrl(config.url.api, path, params, query);
    };

    /**
     * Get absolute FE url
     *
     * @param {string} [path] Path
     * @param {object} [params] Parameters to be replace in the url
     * @param {object} [query] Query parameters to be added to the url
     *
     * @returns {string} Absolute url
     *
     * @private
     */
    var _getFe = function (path, params, query) {
        return _getAbsoluteUrl(config.url.fe, path, params, query);
    };

    var _validateRedirectUrl = function (target, fallback) {
        const defaultFallback = fallback || _getFe('/');
        if (!target || typeof target !== 'string') {
            return defaultFallback;
        }
        const trimmed = target.trim();
        if (!trimmed || /[\r\n\0\\]/.test(trimmed) || trimmed.startsWith('//')) {
            return defaultFallback;
        }

        // Single-leading-slash relative path
        if (trimmed.startsWith('/')) {
            return _getFe(trimmed);
        }

        // Colon-free relative path (e.g., "en/topics/123")
        if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed) && trimmed.indexOf(':') === -1) {
            return _getFe('/' + trimmed);
        }

        let parsed;
        try {
            parsed = new URL(trimmed);
        } catch {
            return defaultFallback;
        }

        if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
            return defaultFallback;
        }

        const targetOrigin = parsed.origin.toLowerCase();
        const allowedBaseUrls = [config.url?.fe, config.url?.api].filter(Boolean);
        for (const base of allowedBaseUrls) {
            try {
                if (new URL(base).origin.toLowerCase() === targetOrigin) {
                    return parsed.href;
                }
            } catch {
                // ignore malformed config base
            }
        }

        const corsOrigins = config.api?.cors?.origin || [];
        for (const pattern of corsOrigins) {
            // Skip overly broad unanchored patterns just in case
            if (pattern === '.*') continue;
            try {
                if (new RegExp(pattern, 'i').test(targetOrigin)) {
                    return parsed.href;
                }
            } catch {
                // ignore bad regex
            }
        }

        return defaultFallback;
    };

    return {
        getApi: _getApi,
        getFe: _getFe,
        validateRedirectUrl: _validateRedirectUrl
    };
};
