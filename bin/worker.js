#!/usr/bin/env node

'use strict';

const createWorker = require('../src/bootstrap/createWorker');

const worker = createWorker();
const logger = worker.runtime.get('logger');

worker.start();

let isShuttingDown = false;
const shutdown = async (signal) => {
    if (isShuttingDown) {
        return;
    }
    isShuttingDown = true;
    logger.info(`Worker received ${signal}, starting graceful shutdown`);

    const forceExitTimer = setTimeout(() => {
        logger.error('Worker graceful shutdown timed out, forcing exit');
        process.exit(1);
    }, 10000);
    forceExitTimer.unref();

    try {
        await worker.stop({ closeDb: true });
        clearTimeout(forceExitTimer);
        logger.info('Worker graceful shutdown complete');
        process.exit(0);
    } catch (err) {
        logger.error('Error during worker graceful shutdown', err);
        clearTimeout(forceExitTimer);
        process.exit(1);
    }
};

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
