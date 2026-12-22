'use strict';

const config = require('config');
const createRuntime = require('./createRuntime');
const { parseEnabledDomains } = require('./domainsConfig');
const createVoteReminderJob = require('../domains/activity/jobs/voteReminder.job');
const createIpRetentionJob = require('../domains/activity/jobs/ipRetention.job');

/**
 * Create a background worker runtime handling:
 * - Outbox polling (`eventBus.processPending`) for enabled domains
 * - Scheduled `voteReminder` cron job (when `votes` domain is enabled)
 *
 * @param {object} [options] Optional worker configuration overrides
 * @returns {object} Worker control interface
 */
function createWorker (options = {}) {
    const parsedDomains = parseEnabledDomains(options.enabledDomains ?? process.env.ENABLED_DOMAINS);
    const outboxPollIntervalMs = options.outboxPollIntervalMs ?? (Number(process.env.OUTBOX_POLL_INTERVAL_MS) || 2000);
    const outboxBatchSize = options.outboxBatchSize ?? (Number(process.env.OUTBOX_BATCH_SIZE) || 50);
    const outboxRetryFailed = options.outboxRetryFailed ?? (process.env.OUTBOX_RETRY_FAILED !== 'false');
    const outboxMaxAttempts = options.outboxMaxAttempts ?? (Number(process.env.OUTBOX_MAX_ATTEMPTS) || 5);
    const outboxRetryDelayMs = options.outboxRetryDelayMs ?? (Number(process.env.OUTBOX_RETRY_DELAY_MS) || 30000);
    const outboxStaleProcessingMs = options.outboxStaleProcessingMs ?? (Number(process.env.OUTBOX_STALE_PROCESSING_MS) || 300000);
    const voteReminderCron = options.voteReminderCron ?? (process.env.VOTE_REMINDER_CRON || '* * * * *');
    const enableVoteReminder = options.enableVoteReminder ?? (process.env.ENABLE_VOTE_REMINDER !== 'false' && parsedDomains.has('votes'));
    const ipRetentionCron = options.ipRetentionCron ?? (process.env.IP_RETENTION_CRON || '0 3 * * *');
    const enableIpRetention = options.enableIpRetention ?? (process.env.ENABLE_IP_RETENTION !== 'false' && parsedDomains.has('activity'));
    const enableOutbox = options.enableOutbox ?? (process.env.ENABLE_OUTBOX_WORKER !== 'false');

    const hasRedisConfig = Boolean(process.env.REDIS_URL || process.env.REDIS_TLS_URL || config?.rateLimit?.storageType === 'redis');
    const connectRedis = options.connectRedis ?? hasRedisConfig;

    const { app: runtime, enabledDomains } = createRuntime({
        enabledDomains: parsedDomains,
        eventDeliveryMode: options.eventDeliveryMode || 'inline',
        registerSubscribers: options.registerSubscribers ?? true,
        connectRedis,
        redis: options.redis,
        checkEtherpad: options.checkEtherpad ?? false
    });

    const logger = runtime.get('logger');
    const eventBus = runtime.get('eventBus');
    const voteReminderJob = createVoteReminderJob(runtime);
    const ipRetentionJob = createIpRetentionJob(runtime);

    let pollTimer = null;
    let outboxInFlight = null;
    let isStarted = false;

    const runOutboxOnce = async function (overrides = {}) {
        if (outboxInFlight) {
            return outboxInFlight;
        }

        const runPromise = (async () => {
            try {
                return await eventBus.processPending({
                    limit: overrides.limit ?? outboxBatchSize,
                    onlySubscribed: overrides.onlySubscribed ?? true,
                    retryFailed: overrides.retryFailed ?? outboxRetryFailed,
                    maxAttempts: overrides.maxAttempts ?? outboxMaxAttempts,
                    retryDelayMs: overrides.retryDelayMs ?? outboxRetryDelayMs,
                    staleProcessingMs: overrides.staleProcessingMs ?? outboxStaleProcessingMs
                });
            } catch (err) {
                if (logger && typeof logger.error === 'function') {
                    logger.error('Outbox worker poll failed', err);
                }
                return { processed: 0, failed: 0, claimed: 0, error: err };
            } finally {
                outboxInFlight = null;
            }
        })();

        outboxInFlight = runPromise;
        return runPromise;
    };

    const runVoteReminderOnce = async function () {
        return voteReminderJob.runOnce();
    };

    const runIpRetentionOnce = async function (overrides = {}) {
        return ipRetentionJob.runOnce(overrides);
    };

    const start = function () {
        if (isStarted) {
            return;
        }
        isStarted = true;

        if (enableVoteReminder) {
            voteReminderJob.start(voteReminderCron);
        }

        if (enableIpRetention) {
            ipRetentionJob.start(ipRetentionCron);
        }

        if (enableOutbox) {
            pollTimer = setInterval(() => {
                runOutboxOnce();
            }, outboxPollIntervalMs);
            if (typeof pollTimer.unref === 'function') {
                pollTimer.unref();
            }
            runOutboxOnce();
        }

        if (logger && typeof logger.info === 'function') {
            logger.info('CitizenOS worker started', {
                domains: Array.from(enabledDomains),
                subscribedEvents: eventBus.getSubscribedEventTypes(),
                enableVoteReminder,
                voteReminderCron: enableVoteReminder ? voteReminderCron : null,
                enableIpRetention,
                ipRetentionCron: enableIpRetention ? ipRetentionCron : null,
                enableOutbox,
                outboxPollIntervalMs: enableOutbox ? outboxPollIntervalMs : null
            });
        }
    };

    const stop = async function ({ closeDb = false } = {}) {
        isStarted = false;

        if (pollTimer) {
            clearInterval(pollTimer);
            pollTimer = null;
        }

        if (outboxInFlight) {
            await outboxInFlight;
        }

        await voteReminderJob.stop();
        await ipRetentionJob.stop();

        const redis = runtime.get('redis');
        if (redis && typeof redis.close === 'function') {
            await redis.close();
        }

        if (closeDb) {
            const sequelize = runtime.get('models')?.sequelize;
            if (sequelize && typeof sequelize.close === 'function') {
                await sequelize.close();
            }
        }
    };

    return {
        runtime,
        enabledDomains,
        eventBus,
        voteReminderJob,
        ipRetentionJob,
        runOutboxOnce,
        runVoteReminderOnce,
        runIpRetentionOnce,
        start,
        stop
    };
}

module.exports = createWorker;
