'use strict';

const { assert } = require('chai');
const request = require('supertest');
const app = require('../../app');
const userLib = require('../api/lib/user')(app);
const topicLib = require('../api/topic-crud');

const createGroup = async (agent, userId, name) => {
    return agent
        .post(`/api/users/${userId}/groups`)
        .send({ name })
        .expect(201);
};

const models = app.get('models');
const { Topic, TopicMemberGroup, GroupMemberUser } = models;
const cosEtherpad = app.get('cosEtherpad');
const emailLib = app.get('email');

suite('Topic group invites on draft vs published topics (#502)', function () {
    let origCreateTopic;
    let origSyncTopicWithPad;
    let origSendTopicMemberGroupCreate;
    let groupEmailCalls;

    suiteSetup(function () {
        origCreateTopic = cosEtherpad.createTopic;
        cosEtherpad.createTopic = async () => {};

        origSyncTopicWithPad = cosEtherpad.syncTopicWithPad;
        cosEtherpad.syncTopicWithPad = async (topicId) => Topic.findOne({ where: { id: topicId } });

        origSendTopicMemberGroupCreate = emailLib.sendTopicMemberGroupCreate;
        emailLib.sendTopicMemberGroupCreate = async (toGroupIds, fromUserId, topicId) => {
            if (groupEmailCalls) {
                groupEmailCalls.push({ toGroupIds, fromUserId, topicId });
            }
            return { done: [], errors: [] };
        };
    });

    suiteTeardown(function () {
        cosEtherpad.createTopic = origCreateTopic;
        cosEtherpad.syncTopicWithPad = origSyncTopicWithPad;
        emailLib.sendTopicMemberGroupCreate = origSendTopicMemberGroupCreate;
    });

    setup(function () {
        groupEmailCalls = [];
    });

    test('#502: adding a group to a draft topic defers member invite emails until the topic is published', async function () {
        const ownerAgent = request.agent(app);
        const memberAgent = request.agent(app);

        const owner = await userLib.createUserAndLogin(ownerAgent);
        const member = await userLib.createUserAndLogin(memberAgent);

        const group = (await createGroup(ownerAgent, owner.id, 'Draft Invite Group')).body.data;
        await GroupMemberUser.create({
            groupId: group.id,
            userId: member.id,
            level: GroupMemberUser.LEVELS.read
        });

        const topic = (await topicLib.topicCreate(ownerAgent, owner.id, 'Draft Group Topic', Topic.STATUSES.draft)).body.data;

        await ownerAgent
            .post(`/api/users/${owner.id}/topics/${topic.id}/members/groups`)
            .send([{ groupId: group.id, level: TopicMemberGroup.LEVELS.read }])
            .expect(201);

        const membership = await TopicMemberGroup.findOne({
            where: { topicId: topic.id, groupId: group.id }
        });
        assert.isOk(membership, 'Group membership must still be stored on draft topic');
        assert.lengthOf(groupEmailCalls, 0, 'Draft topic must NOT send group invite emails yet');

        // Updating another field while remaining draft must still NOT send invite emails
        await ownerAgent
            .put(`/api/users/${owner.id}/topics/${topic.id}`)
            .send({ title: 'Draft Group Topic Updated', status: Topic.STATUSES.draft })
            .expect(200);
        assert.lengthOf(groupEmailCalls, 0, 'Editing a draft topic must NOT send group invite emails');

        // Publishing the topic triggers the deferred group invite emails
        await ownerAgent
            .put(`/api/users/${owner.id}/topics/${topic.id}`)
            .send({ status: Topic.STATUSES.inProgress })
            .expect(200);

        assert.lengthOf(groupEmailCalls, 1, 'Publishing draft topic must send deferred group invite email');
        assert.deepEqual(groupEmailCalls[0].toGroupIds, [group.id]);
        assert.equal(groupEmailCalls[0].fromUserId, owner.id);
        assert.equal(groupEmailCalls[0].topicId, topic.id);
    });

    test('adding a group to an already-published topic sends invite emails immediately', async function () {
        const ownerAgent = request.agent(app);
        const memberAgent = request.agent(app);

        const owner = await userLib.createUserAndLogin(ownerAgent);
        const member = await userLib.createUserAndLogin(memberAgent);

        const group = (await createGroup(ownerAgent, owner.id, 'Published Invite Group')).body.data;
        await GroupMemberUser.create({
            groupId: group.id,
            userId: member.id,
            level: GroupMemberUser.LEVELS.read
        });

        const topic = (await topicLib.topicCreate(ownerAgent, owner.id, 'Published Group Topic', Topic.STATUSES.inProgress)).body.data;

        await ownerAgent
            .post(`/api/users/${owner.id}/topics/${topic.id}/members/groups`)
            .send([{ groupId: group.id, level: TopicMemberGroup.LEVELS.read }])
            .expect(201);

        assert.lengthOf(groupEmailCalls, 1);
        assert.deepEqual(groupEmailCalls[0].toGroupIds, [group.id]);
        assert.equal(groupEmailCalls[0].fromUserId, owner.id);
        assert.equal(groupEmailCalls[0].topicId, topic.id);
    });
});
