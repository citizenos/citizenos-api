'use strict';

const cron = require('node-cron');

/**
 * Scheduled IP address retention cleanup job (`bin/worker.js`).
 * Strips IP addresses older than `retentionYears` (default: 4 years) from
 * `"Activities".data.actor.ip` and redacts `"Reports"."creatorIp"` / `"TopicReports"."creatorIp"` without modifying `"updatedAt"`.
 *
 * @param {object} app Runtime container/app exposing models and logger
 * @param {object} [options] Optional retention overrides
 * @returns {{ runOnce: Function, start: Function, stop: Function, isRunning: Function }}
 */
module.exports = function createIpRetentionJob (app, options = {}) {
    const models = app.get('models');
    const db = models.sequelize;
    const logger = app.get('logger');

    const REDACTED_IP = 'redacted';
    const retentionYears = options.retentionYears ?? (Number(process.env.IP_RETENTION_YEARS) || 4);
    const defaultBatchSize = options.batchSize ?? (Number(process.env.IP_RETENTION_BATCH_SIZE) || 5000);
    const defaultMaxBatches = options.maxBatches ?? (Number(process.env.IP_RETENTION_MAX_BATCHES) || 20);

    let cronTask = null;
    let inFlight = null;

    const computeDefaultCutoff = () => {
        const d = new Date();
        d.setUTCFullYear(d.getUTCFullYear() - retentionYears);
        return d;
    };

    const runOnce = async function ({ cutoffDate, batchSize, maxBatches } = {}) {
        if (inFlight) {
            return { skipped: true, activitiesRedacted: 0, reportsRedacted: 0, topicReportsRedacted: 0 };
        }

        const cutoff = cutoffDate ? new Date(cutoffDate) : computeDefaultCutoff();
        const limit = batchSize ?? defaultBatchSize;
        const maxLoops = maxBatches ?? defaultMaxBatches;

        inFlight = (async () => {
            let activitiesRedacted = 0;
            let reportsRedacted = 0;
            let topicReportsRedacted = 0;

            try {
                for (let i = 0; i < maxLoops; i++) {
                    const rows = await db.query(
                        `WITH target AS (
                            SELECT id
                            FROM "Activities"
                            WHERE "createdAt" < :cutoff
                              AND (data #> '{actor,ip}') IS NOT NULL
                            LIMIT :batchSize
                        )
                        UPDATE "Activities" a
                        SET data = a.data #- '{actor,ip}'
                        FROM target
                        WHERE a.id = target.id
                        RETURNING a.id;`,
                        {
                            replacements: { cutoff, batchSize: limit },
                            type: db.QueryTypes.SELECT,
                            raw: true
                        }
                    );
                    activitiesRedacted += rows.length;
                    if (rows.length < limit) {
                        break;
                    }
                }

                for (let i = 0; i < maxLoops; i++) {
                    const rows = await db.query(
                        `WITH target AS (
                            SELECT id
                            FROM "Reports"
                            WHERE "createdAt" < :cutoff
                              AND "creatorIp" IS NOT NULL
                              AND "creatorIp" <> :redactedIp
                            LIMIT :batchSize
                        )
                        UPDATE "Reports" r
                        SET "creatorIp" = :redactedIp
                        FROM target
                        WHERE r.id = target.id
                        RETURNING r.id;`,
                        {
                            replacements: { cutoff, batchSize: limit, redactedIp: REDACTED_IP },
                            type: db.QueryTypes.SELECT,
                            raw: true
                        }
                    );
                    reportsRedacted += rows.length;
                    if (rows.length < limit) {
                        break;
                    }
                }

                for (let i = 0; i < maxLoops; i++) {
                    const rows = await db.query(
                        `WITH target AS (
                            SELECT id
                            FROM "TopicReports"
                            WHERE "createdAt" < :cutoff
                              AND "creatorIp" IS NOT NULL
                              AND "creatorIp" <> :redactedIp
                            LIMIT :batchSize
                        )
                        UPDATE "TopicReports" tr
                        SET "creatorIp" = :redactedIp
                        FROM target
                        WHERE tr.id = target.id
                        RETURNING tr.id;`,
                        {
                            replacements: { cutoff, batchSize: limit, redactedIp: REDACTED_IP },
                            type: db.QueryTypes.SELECT,
                            raw: true
                        }
                    );
                    topicReportsRedacted += rows.length;
                    if (rows.length < limit) {
                        break;
                    }
                }

                if (activitiesRedacted + reportsRedacted + topicReportsRedacted > 0 && logger && typeof logger.info === 'function') {
                    logger.info('IP retention cleanup completed', {
                        cutoff: cutoff.toISOString(),
                        activitiesRedacted,
                        reportsRedacted,
                        topicReportsRedacted
                    });
                }
            } catch (err) {
                if (logger && typeof logger.error === 'function') {
                    logger.error('IP retention job failed', err);
                }
            } finally {
                inFlight = null;
            }

            return { skipped: false, activitiesRedacted, reportsRedacted, topicReportsRedacted };
        })();

        return await inFlight;
    };

    const start = function (schedule = '0 3 * * *') {
        if (cronTask) {
            return cronTask;
        }
        cronTask = cron.schedule(schedule, () => {
            runOnce();
        });
        return cronTask;
    };

    const stop = async function () {
        if (cronTask) {
            if (typeof cronTask.stop === 'function') {
                cronTask.stop();
            }
            cronTask = null;
        }
        if (inFlight) {
            await inFlight;
        }
    };

    const isRunning = function () {
        return Boolean(inFlight);
    };

    return {
        runOnce,
        start,
        stop,
        isRunning
    };
};
