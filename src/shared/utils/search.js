'use strict';

/**
 * Escape LIKE/ILIKE wildcard characters (%, _, \) in user search terms.
 *
 * @param {string} val Raw search text
 * @returns {string}
 */
function escapeLike (val) {
    return String(val).replace(/[\\%_]/g, '\\$&');
}

/**
 * Split a search string on whitespace into unique-safe non-empty tokens.
 *
 * @param {string} rawStr Raw search text
 * @param {number} [maxTokens=20] Cap on generated SQL predicates
 * @returns {string[]}
 */
function tokenizeSearch (rawStr, maxTokens = 20) {
    if (typeof rawStr !== 'string') {
        return [];
    }

    return rawStr
        .trim()
        .split(/\s+/)
        .filter(Boolean)
        .slice(0, maxTokens);
}

/**
 * Build a parameterized multi-word AND ILIKE SQL predicate so every token
 * must appear somewhere in columnSql (not necessarily contiguously).
 *
 * @param {string} columnSql Safe static SQL column expression (e.g. 't.title')
 * @param {string} rawStr Raw user search input
 * @param {string} paramPrefix Unique placeholder prefix
 * @returns {{ clause: string | null, replacements: Record<string, string> }}
 */
function buildMultiWordIlike (columnSql, rawStr, paramPrefix) {
    const tokens = tokenizeSearch(rawStr);
    if (!tokens.length) {
        return { clause: null, replacements: {} };
    }

    const replacements = {};
    const parts = tokens.map((token, idx) => {
        const key = `${paramPrefix}_${idx}`;
        replacements[key] = `%${escapeLike(token)}%`;
        return `${columnSql} ILIKE :${key} ESCAPE '\\'`;
    });

    return {
        clause: `(${parts.join(' AND ')})`,
        replacements
    };
}

module.exports = {
    escapeLike,
    tokenizeSearch,
    buildMultiWordIlike
};
