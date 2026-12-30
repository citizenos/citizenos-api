"use strict";

const config = require("config");
const { createClient } = require("redis");
const log4js = require("log4js");
const { getRedisClientConfig } = require("./clientConfig");
const util = require("../util");

/** Interval (ms) for PING to keep connection alive when idle (e.g. cloud Redis timeouts). */
const PING_INTERVAL_MS = 30 * 1000;

module.exports = function (app) {
  const logger = app.get("logger") || util.wrapLogger(log4js.getLogger(app.settings.env));

  const redisConf = getRedisClientConfig(config);
  const client = createClient(redisConf);

  let pingInterval = null;

  client.on("error", (err) => logger.error("Redis Client Error", err));
  client.on("end", () => {
    logger.log("Redis connection ended");
  });
  client.connect().then(() => {
    pingInterval = setInterval(() => {
      client.ping().catch((err) => logger.error("Redis PING failed", err));
    }, PING_INTERVAL_MS);
    pingInterval.unref();
  }).catch((err) => logger.error("Redis connect failed", err));

  const close = async () => {
    if (pingInterval) {
      clearInterval(pingInterval);
      pingInterval = null;
    }
    if (client.isOpen) {
      try {
        await client.quit();
      } catch {
        if (typeof client.destroy === "function") {
          client.destroy();
        } else {
          client.disconnect();
        }
      }
    }
  };

  const {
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
  } = require("./cache")(client);

  const {
    getRateLimitStore,
    getSpeedLimitStore,
  } = require("./limitStores")(client);

  return {
    getRateLimitStore,
    getSpeedLimitStore,
    client,
    close,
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
