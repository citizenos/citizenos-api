'use strict';

const { assert } = require('chai');
const request = require('supertest');
const app = require('../../app');
const userLib = require('../api/lib/user')(app);
const topicLib = require('../api/topic-crud');

const models = app.get('models');
const { Topic } = models;
const cosEtherpad = app.get('cosEtherpad');

suite('Topic Etherpad outage resilience (#371)', function () {
    let origCreateTopic;
    let origSyncTopicWithPad;
    let origTopicPadRevisions;
    let origGetTopicPadAuthors;
    let origReadPadTopic;
    let origDeleteTopic;

    suiteSetup(function () {
        origCreateTopic = cosEtherpad.createTopic;
        origSyncTopicWithPad = cosEtherpad.syncTopicWithPad;
        origTopicPadRevisions = cosEtherpad.topicPadRevisions;
        origGetTopicPadAuthors = cosEtherpad.getTopicPadAuthors;
        origReadPadTopic = cosEtherpad.readPadTopic;
        origDeleteTopic = cosEtherpad.deleteTopic;
    });

    suiteTeardown(function () {
        cosEtherpad.createTopic = origCreateTopic;
        cosEtherpad.syncTopicWithPad = origSyncTopicWithPad;
        cosEtherpad.topicPadRevisions = origTopicPadRevisions;
        cosEtherpad.getTopicPadAuthors = origGetTopicPadAuthors;
        cosEtherpad.readPadTopic = origReadPadTopic;
        cosEtherpad.deleteTopic = origDeleteTopic;
    });

    const simulateEtherpadOutage = () => {
        const down = () => Promise.reject(new Error('ECONNREFUSED Etherpad down'));
        cosEtherpad.syncTopicWithPad = down;
        cosEtherpad.topicPadRevisions = down;
        cosEtherpad.getTopicPadAuthors = down;
        cosEtherpad.readPadTopic = down;
        cosEtherpad.deleteTopic = down;
    };

    test('#371: read, update, and delete topic succeed when Etherpad is unavailable', async function () {
        const agent = request.agent(app);
        const user = await userLib.createUserAndLogin(agent);

        cosEtherpad.createTopic = async () => {};
        cosEtherpad.syncTopicWithPad = async (topicId) => Topic.findOne({ where: { id: topicId } });
        const topic = (await topicLib.topicCreate(agent, user.id, 'Resilient Topic', Topic.STATUSES.inProgress, null, Topic.VISIBILITY.public)).body.data;

        simulateEtherpadOutage();

        // 1. Authenticated topic read succeeds with empty revisions
        const authRes = await agent
            .get(`/api/users/${user.id}/topics/${topic.id}`)
            .expect(200);
        assert.equal(authRes.body.data.id, topic.id);
        assert.deepEqual(authRes.body.data.revision, []);

        // 2. Public topic read succeeds with empty revisions
        const pubRes = await request(app)
            .get(`/api/topics/${topic.id}`)
            .expect(200);
        assert.equal(pubRes.body.data.id, topic.id);
        assert.deepEqual(pubRes.body.data.revision, []);

        // 3. Topic metadata update succeeds when Etherpad is down
        await agent
            .put(`/api/users/${user.id}/topics/${topic.id}`)
            .send({ title: 'Updated While Etherpad Down' })
            .expect(200);
        const updatedTopic = await Topic.findByPk(topic.id);
        assert.equal(updatedTopic.title, 'Updated While Etherpad Down');

        // 4. Topic delete succeeds and soft-deletes DB row even when deleteTopic rejects
        await agent
            .delete(`/api/users/${user.id}/topics/${topic.id}`)
            .expect(200);

        const deleted = await Topic.findByPk(topic.id);
        assert.isNull(deleted);
    });
});
