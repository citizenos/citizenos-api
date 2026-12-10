'use strict';

const cron = require('node-cron');

module.exports = function (app) {
    const voteService = app.get('voteService');

    let isRunning = false;
    const voteReminderTask = cron.schedule('* * * * *', async () => {
        /* Send Vote reminder notifications */
        if (isRunning) return;
        isRunning = true;
        try {
            await voteService.sendPendingVoteReminders();
        } finally {
            isRunning = false;
        }
    });

    const cronTasks = app.get('cronTasks') || [];
    cronTasks.push(voteReminderTask);
    app.set('cronTasks', cronTasks);
};
