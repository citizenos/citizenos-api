'use strict';

const cron = require('node-cron');

/**
 * Scheduled vote reminder job for the background worker (`bin/worker.js`).
 * Replaces the former in-process HTTP cron (`routes/api/internal/cron.js`).
 *
 * @param {object} app Runtime container/app exposing votesFacade/voteService and logger
 * @returns {{ runOnce: Function, start: Function, stop: Function, isRunning: Function }}
 */
module.exports = function createVoteReminderJob (app) {
    const getVotesFacade = () => app.get('votesFacade') || app.get('voteService');
    const logger = app.get('logger');

    let cronTask = null;
    let inFlight = null;

    const runOnce = async function () {
        if (inFlight) {
            return { skipped: true };
        }

        const votesFacade = getVotesFacade();
        if (!votesFacade || typeof votesFacade.sendPendingVoteReminders !== 'function') {
            return { skipped: true };
        }

        inFlight = Promise.resolve()
            .then(() => votesFacade.sendPendingVoteReminders())
            .catch((err) => {
                if (logger && typeof logger.error === 'function') {
                    logger.error('Vote reminder job failed', err);
                }
            })
            .finally(() => {
                inFlight = null;
            });

        await inFlight;
        return { skipped: false };
    };

    const start = function (schedule = '* * * * *') {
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
