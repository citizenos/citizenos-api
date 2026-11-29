"use strict";

const WEB_EID_NONCE_PREFIX = "webeid:nonce:";
const PASSWORD_CHANGED_AT_PREFIX = "user:pwchanged:";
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

  const setPasswordChangedAt = async (userId, timestampMs, ttlSeconds = 30 * 24 * 3600) => {
    if (!userId || !timestampMs) return;
    const key = PASSWORD_CHANGED_AT_PREFIX + userId;
    if (isRedisReady(client)) {
      await client.setEx(key, ttlSeconds, String(timestampMs));
      return;
    }
    fallbackPwChanged.set(key, timestampMs);
  };

  const getPasswordChangedAt = async (userId) => {
    if (!userId) return null;
    const key = PASSWORD_CHANGED_AT_PREFIX + userId;
    if (isRedisReady(client)) {
      const val = await client.get(key);
      return val ? Number(val) : null;
    }
    return fallbackPwChanged.has(key) ? fallbackPwChanged.get(key) : null;
  };

  return {
    setResetPasswordToken,
    getResetPasswordToken,
    deleteResetPasswordToken,
    setWebEidNonce,
    consumeWebEidNonce,
    setPasswordChangedAt,
    getPasswordChangedAt,
  };
};
