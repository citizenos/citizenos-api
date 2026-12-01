'use strict';

const dns = require('dns');
const net = require('net');
const ipAddress = require('ip-address');

const isPrivateIPv4 = function (ip) {
    const parts = ip.split('.').map(Number);
    if (parts.length !== 4 || parts.some((n) => Number.isNaN(n) || n < 0 || n > 255)) {
        return true;
    }
    const [a, b] = parts;
    if (a === 0) return true; // 0.0.0.0/8
    if (a === 10) return true; // 10.0.0.0/8
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT 100.64.0.0/10
    if (a === 127) return true; // loopback 127.0.0.0/8
    if (a === 169 && b === 254) return true; // link-local / cloud metadata 169.254.0.0/16
    if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
    if (a === 192 && b === 168) return true; // 192.168.0.0/16
    if (a === 192 && b === 0 && (parts[2] === 0 || parts[2] === 2)) return true;
    if (a === 198 && (b === 18 || b === 19)) return true; // benchmarking
    if (a === 198 && b === 51 && parts[2] === 100) return true; // TEST-NET-2
    if (a === 203 && b === 0 && parts[2] === 113) return true; // TEST-NET-3
    if (a >= 224) return true; // multicast & reserved
    return false;
};

const isPrivateIp = function (ip) {
    if (!ip || typeof ip !== 'string') return true;
    const normalized = ip.trim().toLowerCase().split('%')[0];
    const ipVersion = net.isIP(normalized);
    if (ipVersion === 4) {
        return isPrivateIPv4(normalized);
    }
    if (ipVersion === 6) {
        if (normalized === '::' || normalized === '::1') return true;
        if (normalized.startsWith('fc') || normalized.startsWith('fd')) return true; // ULA fc00::/7
        if (/^fe[89ab][0-9a-f]/i.test(normalized)) return true; // link-local fe80::/10
        if (normalized.startsWith('::ffff:')) {
            const v4 = normalized.slice(7);
            if (net.isIP(v4) === 4) {
                return isPrivateIPv4(v4);
            }
            try {
                const addr6 = new ipAddress.Address6(normalized);
                const parsed4 = addr6.to4().correctForm();
                return isPrivateIPv4(parsed4);
            } catch {
                return true;
            }
        }
        try {
            const addr6 = new ipAddress.Address6(normalized);
            if (addr6.isLoopback() || addr6.isLinkLocal() || addr6.isMulticast()) {
                return true;
            }
            const bigInt = addr6.bigInteger();
            // Unspecified (:: / 0:0:0:0:0:0:0:0) and loopback (::1)
            if (bigInt === 0n || bigInt === 1n) {
                return true;
            }
            // Unique Local Address fc00::/7
            if ((bigInt >> 121n) === 0x7en) {
                return true;
            }
            // IPv4-compatible ::/96 and NAT64 64:ff9b::/96
            const high96 = bigInt >> 32n;
            if (high96 === 0n || high96 === 0x0064ff9b0000000000000000n) {
                const v4num = Number(bigInt & 0xffffffffn);
                const v4Str = [
                    (v4num >>> 24) & 0xff,
                    (v4num >>> 16) & 0xff,
                    (v4num >>> 8) & 0xff,
                    v4num & 0xff
                ].join('.');
                return isPrivateIPv4(v4Str);
            }
            // Check ::ffff:0:0/96 range
            const v4MappedPrefix = BigInt('0xffff00000000');
            if ((bigInt >> BigInt(32)) === BigInt(0xffff) || bigInt === v4MappedPrefix) {
                const v4num = Number(bigInt & BigInt(0xffffffff));
                const v4Str = [
                    (v4num >>> 24) & 0xff,
                    (v4num >>> 16) & 0xff,
                    (v4num >>> 8) & 0xff,
                    v4num & 0xff
                ].join('.');
                return isPrivateIPv4(v4Str);
            }
        } catch {
            return true;
        }
        return false;
    }
    return true;
};

const extractHostname = function (urlStr) {
    if (!urlStr || typeof urlStr !== 'string') return null;
    try {
        return new URL(urlStr).hostname.toLowerCase();
    } catch {
        return null;
    }
};

const getAllowedHosts = function (config) {
    const hosts = new Set();
    if (!config) return hosts;

    [config.url?.api, config.url?.fe, config.storage?.baseURL].forEach((u) => {
        const h = extractHostname(u);
        if (h) hosts.add(h);
    });

    if (config.services?.etherpad?.host) {
        hosts.add(String(config.services.etherpad.host).toLowerCase());
    }

    if (config.storage?.bucket) {
        const bucket = String(config.storage.bucket).toLowerCase();
        const region = config.storage.region ? String(config.storage.region).toLowerCase() : null;
        hosts.add(`${bucket}.s3.amazonaws.com`);
        if (region) {
            hosts.add(`${bucket}.s3.${region}.amazonaws.com`);
            hosts.add(`${bucket}.s3-${region}.amazonaws.com`);
        }
    }

    if (Array.isArray(config.services?.allowedDownloadHosts)) {
        config.services.allowedDownloadHosts.forEach((h) => {
            if (typeof h === 'string' && h.trim()) {
                hosts.add(h.trim().toLowerCase());
            }
        });
    }

    return hosts;
};

const isHostnameAllowed = function (hostname, config, extraHosts = []) {
    if (!hostname) return false;
    const h = hostname.toLowerCase();
    const allowed = getAllowedHosts(config);
    extraHosts.forEach((eh) => {
        if (typeof eh === 'string' && eh.trim()) {
            allowed.add(eh.trim().toLowerCase());
        }
    });

    if (allowed.has(h)) return true;

    // Allow configured wildcard domain suffix like '*.citizenos.com' if explicitly added
    for (const entry of allowed) {
        if (entry.startsWith('*.') && h.endsWith(entry.slice(1)) && h.length > entry.length - 1) {
            return true;
        }
    }

    return false;
};

const validateOutboundUrl = async function (rawUrl, config, options = {}) {
    const {
        requireAllowlist = true,
        extraAllowedHosts = [],
        lookupFn = dns.promises.lookup
    } = options;

    if (!rawUrl || typeof rawUrl !== 'string') {
        throw new Error('Invalid outbound URL');
    }

    let parsed;
    try {
        parsed = new URL(rawUrl);
    } catch {
        throw new Error('Malformed outbound URL');
    }

    if (parsed.protocol !== 'https:') {
        throw new Error('Only HTTPS protocol is allowed');
    }

    const hostname = parsed.hostname.toLowerCase();
    if (!hostname || hostname === 'localhost') {
        throw new Error('Disallowed outbound hostname');
    }

    if (net.isIP(hostname)) {
        if (isPrivateIp(hostname)) {
            throw new Error('Outbound IP address is in a private or restricted range');
        }
    }

    if (requireAllowlist && !isHostnameAllowed(hostname, config, extraAllowedHosts)) {
        throw new Error('Outbound hostname is not in the allowlist');
    }

    if (!net.isIP(hostname)) {
        let addresses;
        try {
            addresses = await lookupFn(hostname, { all: true });
        } catch {
            throw new Error('Failed to resolve outbound hostname');
        }
        if (!addresses || !addresses.length) {
            throw new Error('No DNS records resolved for outbound hostname');
        }
        for (const entry of addresses) {
            if (isPrivateIp(entry.address)) {
                throw new Error('Outbound hostname resolves to a private or restricted IP');
            }
        }
    }

    return parsed;
};

module.exports = {
    isPrivateIp,
    getAllowedHosts,
    isHostnameAllowed,
    validateOutboundUrl
};
