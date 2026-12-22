"use strict";

const WEB_EID_NONCE_PREFIX = "webeid:nonce:";
const PASSWORD_CHANGED_AT_PREFIX = "user:pwchanged:";
const ACTIVITY_UNREAD_PREFIX = "activity:unread:";
const ACTIVITY_UNREAD_VER_PREFIX = "activity:unread:ver:";
const fallbackNonces = new Map();
const fallbackPwChanged = new Map();

const isRedisReady = (client) => Boolean(client && client.isOpen);

module.exports = function (client) {
  const setResetPasswordToken = async (key, ttl, data) => {
    await client.setEx(key, ttl, JSON.stringify(data));
  };

  const getResetPasswordToken = async (key) => {
    const value = await client.get(key);
    return value ? JSON.parse(value) : null;
  };

  const deleteResetPasswordToken = async (key) => {
    await client.del(key);
  };

  const setWebEidNonce = async (nonce, ttlSeconds = 300) => {
    const key = WEB_EID_NONCE_PREFIX + nonce;
    if (isRedisReady(client)) {
      await client.setEx(key, ttlSeconds, "1");
      return;
    }
    fallbackNonces.set(key, Date.now() + ttlSeconds * 1000);
  };

  const consumeWebEidNonce = async (nonce) => {
    if (!nonce || typeof nonce !== "string") return false;
    const key = WEB_EID_NONCE_PREFIX + nonce;
    if (isRedisReady(client)) {
      if (typeof client.getDel === "function") {
        const val = await client.getDel(key);
        return val !== null;
      }
      const val = await client.get(key);
      if (val !== null) {
        await client.del(key);
        return true;
      }
      return false;
    }
    const exp = fallbackNonces.get(key);
    fallbackNonces.delete(key);
    return Boolean(exp && exp > Date.now());
  };

  const setPasswordChangedAt = async (userId, timestampMs, ttlSeconds) => {
    if (!userId || timestampMs === null || timestampMs === undefined) return;
    const effectiveTtl = ttlSeconds ?? (timestampMs === 0 ? 300 : 30 * 24 * 3600);
    const key = PASSWORD_CHANGED_AT_PREFIX + userId;
    if (isRedisReady(client)) {
      await client.setEx(key, effectiveTtl, String(timestampMs));
      return;
    }
    fallbackPwChanged.set(key, {
      value: timestampMs,
      expiresAt: Date.now() + effectiveTtl * 1000,
    });
  };

  const getPasswordChangedAt = async (userId) => {
    if (!userId) return null;
    const key = PASSWORD_CHANGED_AT_PREFIX + userId;
    if (isRedisReady(client)) {
      const val = await client.get(key);
      return val !== null ? Number(val) : null;
    }
    if (!fallbackPwChanged.has(key)) {
      return null;
    }
    const entry = fallbackPwChanged.get(key);
    if (!entry || entry.expiresAt <= Date.now()) {
      fallbackPwChanged.delete(key);
      return null;
    }
    return entry.value;
  };

  const getActivityUnreadCount = async (cacheKey) => {
    if (!cacheKey || !isRedisReady(client)) return null;
    try {
      return await client.get(ACTIVITY_UNREAD_PREFIX + cacheKey);
    } catch {
      return null;
    }
  };

  const setActivityUnreadCount = async (cacheKey, count, ttlSeconds = 20) => {
    if (!cacheKey || !ttlSeconds || ttlSeconds <= 0 || !isRedisReady(client)) return;
    try {
      await client.setEx(ACTIVITY_UNREAD_PREFIX + cacheKey, ttlSeconds, String(count));
    } catch {
      // fail open
    }
  };

  const getActivityUnreadVersions = async (keys) => {
    if (!Array.isArray(keys) || !keys.length) return [];
    if (!isRedisReady(client)) return keys.map(() => "0");
    try {
      const fullKeys = keys.map((k) => ACTIVITY_UNREAD_VER_PREFIX + k);
      const values = await client.mGet(fullKeys);
      return values.map((v) => (v !== null && v !== undefined ? String(v) : "0"));
    } catch {
      return keys.map(() => "0");
    }
  };

  const bumpActivityUnreadVersions = async (keys, ttlSeconds = 86400) => {
    if (!Array.isArray(keys) || !keys.length || !isRedisReady(client)) return;
    const uniqueKeys = Array.from(new Set(keys.filter((k) => typeof k === "string" && k.length > 0)));
    if (!uniqueKeys.length) return;
    try {
      await Promise.allSettled(
        uniqueKeys.map(async (k) => {
          const fullKey = ACTIVITY_UNREAD_VER_PREFIX + k;
          await client.incr(fullKey);
          if (ttlSeconds && ttlSeconds > 0) {
            await client.expire(fullKey, ttlSeconds);
          }
        })
      );
    } catch {
      // fail open
    }
  };

  return {
    setResetPasswordToken,
    getResetPasswordToken,
    deleteResetPasswordToken,
    setWebEidNonce,
    consumeWebEidNonce,
    setPasswordChangedAt,
    getPasswordChangedAt,
    getActivityUnreadCount,
    setActivityUnreadCount,
    getActivityUnreadVersions,
    bumpActivityUnreadVersions,
  };
};
