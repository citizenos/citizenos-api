'use strict';

const cron = require('node-cron');

module.exports = function (app) {
    const logger = app.get('logger');
    const models = app.get('models');
    const Sequelize = require('sequelize');
    const Vote = models.Vote;
    const VoteList = models.VoteList;
    const TopicVote = models.TopicVote;
    const emailLib = app.get('email');
    const voteService = app.get('voteService');
    const accessService = app.get('accessService');
    const moment = require('moment');

    const sendVoteReminder = async function () {
        try {
            const votes = await Vote.findAll({
                where: {
                    reminderTime: {
                        [Sequelize.Op.lte]: new Date()
                    },
                    [Sequelize.Op.or]: [
                        {endsAt: {[Sequelize.Op.gt]: new Date()}},
                        {endsAt: null},
                    ],
                    reminderSent: null
                }
            });

            for (const vote of votes) {
                const [claimed] = await Vote.update(
                    { reminderSent: moment() },
                    { where: { id: vote.id, reminderSent: null } }
                );
                if (!claimed) continue;

                const topicVote = await TopicVote.findOne({ where: { voteId: vote.id } });
                if (!topicVote) continue;

                const allMembers = await accessService.getEffectiveTopicMembers(topicVote.topicId);
                const votedRows = await VoteList.findAll({
                    where: { voteId: vote.id },
                    attributes: ['userId'],
                    raw: true
                });
                const votedUserIds = new Set(votedRows.map((r) => r.userId));
                const users = allMembers.filter((u) => !votedUserIds.has(u.id));

                const voteResult = await voteService.getVoteResults(vote.id);
                vote.votersCount = 0;
                if (voteResult.length) {
                    vote.votersCount = voteResult[0].votersCount;
                }
                if (users && users.length) {
                    await emailLib.sendVoteReminder(users, vote, topicVote.topicId);
                }
            }
        } catch (err) {
            logger.error('Cron error', err);
        }
    };

    let isRunning = false;
    const voteReminderTask = cron.schedule('* * * * *', async () => {
        /* Send Vote reminder notifications */
        if (isRunning) return;
        isRunning = true;
        try {
            await sendVoteReminder();
        } finally {
            isRunning = false;
        }
    });

    const cronTasks = app.get('cronTasks') || [];
    cronTasks.push(voteReminderTask);
    app.set('cronTasks', cronTasks);
};