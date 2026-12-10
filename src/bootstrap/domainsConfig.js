'use strict';

const ALL_DOMAINS = Object.freeze([
    'identity',
    'topic',
    'group',
    'ideation',
    'discussion',
    'comments',
    'votes',
    'activity',
    'queries'
]);

const DOMAIN_ALIASES = Object.freeze({
    all: ALL_DOMAINS,
    '*': ALL_DOMAINS,
    core: ['topic', 'group']
});

/**
 * Parse ENABLED_DOMAINS configuration into a normalized Set of domain names.
 * Defaults to all domains when input is empty, null, or undefined.
 *
 * @param {string|string[]|Set<string>|null|undefined} input Configured domains
 * @returns {Set<string>} Validated set of enabled domains
 */
function parseEnabledDomains (input) {
    if (input === undefined || input === null) {
        return new Set(ALL_DOMAINS);
    }

    let rawTokens;
    if (input instanceof Set) {
        rawTokens = Array.from(input);
    } else if (Array.isArray(input)) {
        rawTokens = input;
    } else if (typeof input === 'string') {
        const trimmed = input.trim();
        if (!trimmed) {
            return new Set(ALL_DOMAINS);
        }
        rawTokens = trimmed.split(',');
    } else {
        throw new Error('Invalid ENABLED_DOMAINS value: expected string, Array, or Set');
    }

    const enabled = new Set();
    for (const rawToken of rawTokens) {
        const token = String(rawToken).trim().toLowerCase();
        if (!token) {
            continue;
        }
        if (Object.prototype.hasOwnProperty.call(DOMAIN_ALIASES, token)) {
            for (const expanded of DOMAIN_ALIASES[token]) {
                enabled.add(expanded);
            }
            continue;
        }
        if (!ALL_DOMAINS.includes(token)) {
            throw new Error(`Unknown domain in ENABLED_DOMAINS: ${token}`);
        }
        enabled.add(token);
    }

    if (enabled.size === 0) {
        return new Set(ALL_DOMAINS);
    }

    return enabled;
}

/**
 * Parse EVENT_DELIVERY_MODE configuration ('inline' | 'outbox').
 * Defaults to 'inline' when input is empty, null, or undefined.
 *
 * @param {string|null|undefined} input Delivery mode
 * @returns {'inline'|'outbox'} Normalized delivery mode
 */
function parseEventDeliveryMode (input) {
    if (input === undefined || input === null) {
        return 'inline';
    }
    const normalized = String(input).trim().toLowerCase();
    if (!normalized) {
        return 'inline';
    }
    if (normalized !== 'inline' && normalized !== 'outbox') {
        throw new Error(`Invalid EVENT_DELIVERY_MODE: ${input}`);
    }
    return normalized;
}

module.exports = {
    ALL_DOMAINS,
    DOMAIN_ALIASES,
    parseEnabledDomains,
    parseEventDeliveryMode
};
