'use strict';

const { assert } = require('chai');
const uuid = require('uuid');
const app = require('../../app');
const createIpRetentionJob = require('../../src/domains/activity/jobs/ipRetention.job');

const models = app.get('models');
const db = models.sequelize;
const { User, Activity, Report, Topic, TopicReport } = models;

suite('IP address 4-year retention cleanup job (#228)', function () {
    test('redacts Activities actor.ip, Reports.creatorIp, and TopicReports.creatorIp older than 4 years without modifying updatedAt', async function () {
        const user = await User.create({
            name: 'IP Retention Test User',
            email: `ipret_${uuid.v4().slice(0, 8)}@example.com`,
            password: 'Password123!',
            source: User.SOURCES.citizenos
        });

        const topic = await Topic.create({
            title: 'IP Retention Topic',
            status: Topic.STATUSES.inProgress,
            visibility: Topic.VISIBILITY.private,
            creatorId: user.id,
            padUrl: `https://pad.test/p/${uuid.v4()}`
        });

        const fiveYearsAgo = new Date();
        fiveYearsAgo.setUTCFullYear(fiveYearsAgo.getUTCFullYear() - 5);

        const oldActId = uuid.v4();
        const recentActId = uuid.v4();

        await Activity.create({
            id: oldActId,
            actorType: 'User',
            actorId: user.id,
            topicIds: [],
            groupIds: [],
            userIds: [user.id],
            data: {
                type: 'Create',
                actor: { type: 'User', id: user.id, ip: '203.0.113.10' },
                object: { '@type': 'Topic', id: uuid.v4() }
            }
        });
        await db.query(
            'UPDATE "Activities" SET "createdAt" = :ts, "updatedAt" = :ts WHERE id = :id',
            { replacements: { id: oldActId, ts: fiveYearsAgo } }
        );

        await Activity.create({
            id: recentActId,
            actorType: 'User',
            actorId: user.id,
            topicIds: [],
            groupIds: [],
            userIds: [user.id],
            data: {
                type: 'Create',
                actor: { type: 'User', id: user.id, ip: '203.0.113.20' },
                object: { '@type': 'Topic', id: uuid.v4() }
            }
        });

        const oldReport = await Report.create({
            type: Report.TYPES.spam,
            text: 'Old report IP test',
            creatorId: user.id,
            creatorIp: '203.0.113.11'
        });
        await db.query(
            'UPDATE "Reports" SET "createdAt" = :ts, "updatedAt" = :ts WHERE id = :id',
            { replacements: { id: oldReport.id, ts: fiveYearsAgo } }
        );

        const recentReport = await Report.create({
            type: Report.TYPES.spam,
            text: 'Recent report IP test',
            creatorId: user.id,
            creatorIp: '203.0.113.21'
        });

        const oldTopicReport = await TopicReport.create({
            topicId: topic.id,
            type: TopicReport.TYPES.spam,
            text: 'Old topic report IP test',
            creatorId: user.id,
            creatorIp: '203.0.113.12'
        });
        await db.query(
            'UPDATE "TopicReports" SET "createdAt" = :ts, "updatedAt" = :ts WHERE id = :id',
            { replacements: { id: oldTopicReport.id, ts: fiveYearsAgo } }
        );

        const recentTopicReport = await TopicReport.create({
            topicId: topic.id,
            type: TopicReport.TYPES.spam,
            text: 'Recent topic report IP test',
            creatorId: user.id,
            creatorIp: '203.0.113.22'
        });

        const job = createIpRetentionJob(app);
        const firstRun = await job.runOnce();
        assert.isFalse(firstRun.skipped);
        assert.isAtLeast(firstRun.activitiesRedacted, 1);
        assert.isAtLeast(firstRun.reportsRedacted, 1);
        assert.isAtLeast(firstRun.topicReportsRedacted, 1);

        const oldActAfter = await Activity.findByPk(oldActId);
        assert.isUndefined(oldActAfter.data.actor.ip);
        assert.equal(oldActAfter.data.actor.id, user.id);
        assert.equal(oldActAfter.updatedAt.toISOString(), fiveYearsAgo.toISOString(), 'updatedAt must remain unchanged');

        const recentActAfter = await Activity.findByPk(recentActId);
        assert.equal(recentActAfter.data.actor.ip, '203.0.113.20');

        const oldReportAfter = await Report.findByPk(oldReport.id);
        assert.equal(oldReportAfter.creatorIp, 'redacted');

        const recentReportAfter = await Report.findByPk(recentReport.id);
        assert.equal(recentReportAfter.creatorIp, '203.0.113.21');

        const oldTopicReportAfter = await TopicReport.findOne({ where: { id: oldTopicReport.id } });
        assert.equal(oldTopicReportAfter.creatorIp, 'redacted');

        const recentTopicReportAfter = await TopicReport.findOne({ where: { id: recentTopicReport.id } });
        assert.equal(recentTopicReportAfter.creatorIp, '203.0.113.22');

        // Idempotent second run
        const secondRun = await job.runOnce();
        assert.isFalse(secondRun.skipped);
        assert.equal(secondRun.activitiesRedacted, 0);
        assert.equal(secondRun.reportsRedacted, 0);
        assert.equal(secondRun.topicReportsRedacted, 0);
    });
});
