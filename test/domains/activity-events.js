'use strict';

const { assert } = require('chai');
const uuid = require('uuid');

suite('Activity Recorded Event Decoupling (cosActivities -> EventBus)', function () {
    const app = require('../../app');
    const cosActivities = app.get('cosActivities');
    const notifications = app.get('notifications');
    const models = app.get('models');
    const db = models.sequelize;
    const User = models.User;
    const Topic = models.Topic;

    const waitForCondition = async (fn, timeoutMs = 2000) => {
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
            if (await fn()) return;
            await new Promise((r) => setTimeout(r, 15));
        }
        throw new Error('Timed out waiting for async subscriber condition');
    };

    const createTestUser = () => {
        const id = uuid.v4();
        return User.create({
            id,
            name: 'Activity Event User ' + id.slice(0, 6),
            email: `actevt_${id}@test.local`,
            password: 'Password123!',
            emailIsVerified: true,
            source: User.SOURCES.citizenos
        });
    };

    test('updates Topics.lastActivityAt and triggers sendActivityNotifications ONLY after commit', async function () {
        const user = await createTestUser();
        const topic = await Topic.create({
            title: 'Activity Event Topic ' + uuid.v4().slice(0, 6),
            creatorId: user.id,
            visibility: Topic.VISIBILITY.private,
            status: Topic.STATUSES.inProgress,
            padUrl: 'https://pad.test/p/' + uuid.v4(),
            lastActivityAt: null
        });

        const origSend = notifications.sendActivityNotifications;
        const sentActivities = [];
        notifications.sendActivityNotifications = async (activity) => {
            sentActivities.push(activity);
        };

        try {
            await db.transaction(async (t) => {
                await cosActivities.createActivity(
                    topic,
                    null,
                    { type: 'User', id: user.id, ip: '127.0.0.1' },
                    'POST /api/users/self/topics',
                    t
                );
                // Inside uncommitted transaction, neither notification nor post-commit subscriber has fired
                assert.equal(sentActivities.length, 0);
                const inTxTopic = await Topic.findByPk(topic.id);
                assert.isNull(inTxTopic.lastActivityAt);
            });

            await waitForCondition(async () => {
                await topic.reload();
                return Boolean(topic.lastActivityAt) && sentActivities.length === 1;
            });

            assert.isNotNull(topic.lastActivityAt);
            assert.equal(sentActivities.length, 1);
            assert.include(sentActivities[0].topicIds, topic.id);
        } finally {
            notifications.sendActivityNotifications = origSend;
        }
    });

    test('does not update Topics.lastActivityAt or trigger notifications when transaction rolls back', async function () {
        const user = await createTestUser();
        const topic = await Topic.create({
            title: 'Activity Rollback Topic ' + uuid.v4().slice(0, 6),
            creatorId: user.id,
            visibility: Topic.VISIBILITY.private,
            status: Topic.STATUSES.inProgress,
            padUrl: 'https://pad.test/p/' + uuid.v4(),
            lastActivityAt: null
        });

        const origSend = notifications.sendActivityNotifications;
        const sentActivities = [];
        notifications.sendActivityNotifications = async (activity) => {
            sentActivities.push(activity);
        };

        try {
            try {
                await db.transaction(async (t) => {
                    await cosActivities.createActivity(
                        topic,
                        null,
                        { type: 'User', id: user.id, ip: '127.0.0.1' },
                        'POST /api/users/self/topics',
                        t
                    );
                    throw new Error('rollback-activity');
                });
            } catch (err) {
                assert.equal(err.message, 'rollback-activity');
            }

            await new Promise((r) => setTimeout(r, 40));
            await topic.reload();
            assert.isNull(topic.lastActivityAt);
            assert.equal(sentActivities.length, 0);
        } finally {
            notifications.sendActivityNotifications = origSend;
        }
    });
});
