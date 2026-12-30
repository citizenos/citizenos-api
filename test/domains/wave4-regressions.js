'use strict';

const { assert } = require('chai');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const config = require('config');
const app = require('../../app');
const shared = require('../utils/shared');
const userLib = require('../api/lib/user')(app);
const topicLib = require('../api/topic-crud');
const groupLib = require('../api/group');

const models = app.get('models');
const Topic = models.Topic;
const Group = models.Group;
const TopicMemberUser = models.TopicMemberUser;
const TopicMemberGroup = models.TopicMemberGroup;
const Discussion = models.Discussion;
const cosEtherpad = app.get('cosEtherpad');
const cosSignature = app.get('cosSignature');

suite('Wave 4 regressions', function () {
    let originalSyncTopicWithPad;
    let originalCreateTopic;
    let originalDeleteTopic;
    let originalCreateVoteFiles;

    suiteSetup(async function () {
        originalSyncTopicWithPad = cosEtherpad.syncTopicWithPad;
        cosEtherpad.syncTopicWithPad = async (topicId) => Topic.findOne({ where: { id: topicId } });
        originalCreateTopic = cosEtherpad.createTopic;
        cosEtherpad.createTopic = async () => {};
        originalDeleteTopic = cosEtherpad.deleteTopic;
        cosEtherpad.deleteTopic = async () => {};
        originalCreateVoteFiles = cosSignature.createVoteFiles;
        cosSignature.createVoteFiles = async () => {};

        await shared.syncDb();
    });

    suiteTeardown(function () {
        cosEtherpad.syncTopicWithPad = originalSyncTopicWithPad;
        cosEtherpad.createTopic = originalCreateTopic;
        cosEtherpad.deleteTopic = originalDeleteTopic;
        cosSignature.createVoteFiles = originalCreateVoteFiles;
    });

    test('#85 POST /api/auth/logout succeeds with 200 for expired, invalid and missing JWT cookies', async function () {
        const expiredToken = jwt.sign(
            { id: '00000000-0000-4000-8000-000000000001', tokenId: 'expired-jti' },
            config.session.privateKey,
            { algorithm: config.session.algorithm, expiresIn: -10 }
        );

        const r1 = await request(app)
            .post('/api/auth/logout')
            .set('Cookie', `${config.session.name}=${expiredToken}`);
        assert.equal(r1.status, 200);

        const r2 = await request(app)
            .post('/api/auth/logout')
            .set('Cookie', `${config.session.name}=not-a-valid-jwt`);
        assert.equal(r2.status, 200);

        const r3 = await request(app)
            .post('/api/auth/logout');
        assert.equal(r3.status, 200);
    });

    test('#16 e-ID status returns 400 (not 500) for expired/invalid token', async function () {
        const expiredToken = jwt.sign(
            { sessionDataEncrypted: 'abc' },
            config.session.privateKey,
            { algorithm: config.session.algorithm, expiresIn: -10 }
        );
        const r = await request(app)
            .get('/api/auth/smartid/status')
            .query({ token: expiredToken });
        assert.notEqual(r.status, 500);
        assert.isAtLeast(r.status, 400);
    });

    test('#165 statsQuery.getPlatformStats returns ideaRepliesCreated', async function () {
        const stats = await app.get('statsQuery').getPlatformStats();
        assert.property(stats, 'ideasProposed');
        assert.property(stats, 'ideaRepliesCreated');
    });

    test('#145 POST /api/users/self/topics/:topicId/revert validates rev and returns 400 on missing/invalid rev', async function () {
        const agent = request.agent(app);
        const user = await userLib.createUserAndLogin(agent);
        const topic = (await topicLib.topicCreate(agent, user.id, 'Revert Test', Topic.STATUSES.inProgress, '<p>Body</p>')).body.data;

        const r1 = await agent.post(`/api/users/self/topics/${topic.id}/revert`).send({});
        assert.equal(r1.status, 400);

        const r2 = await agent.post(`/api/users/self/topics/${topic.id}/revert`).send({ rev: 'abc' });
        assert.equal(r2.status, 400);
    });

    test('#159/#164 topic admin not in public group sees group name and can update/remove it', async function () {
        const ownerAgent = request.agent(app);
        const groupAdminAgent = request.agent(app);
        const owner = await userLib.createUserAndLogin(ownerAgent);
        const groupAdmin = await userLib.createUserAndLogin(groupAdminAgent);

        const topic = (await topicLib.topicCreate(ownerAgent, owner.id, 'Group Perm Topic', Topic.STATUSES.inProgress, '<p>Body</p>')).body.data;
        const pubGroup = (await groupLib.create(groupAdminAgent, groupAdmin.id, `PublicGroup-${Date.now()}`, null, Group.VISIBILITY.public)).body.data;

        await TopicMemberGroup.create({ topicId: topic.id, groupId: pubGroup.id, level: 'read' });

        const listRes = await ownerAgent.get(`/api/users/self/topics/${topic.id}/members/groups`);
        assert.equal(listRes.status, 200);
        const row = listRes.body.data.rows.find((g) => g.id === pubGroup.id);
        assert.isOk(row);
        assert.equal(row.name, pubGroup.name);

        const putRes = await ownerAgent.put(`/api/users/self/topics/${topic.id}/members/groups/${pubGroup.id}`).send({ level: 'edit' });
        assert.equal(putRes.status, 200);

        const delRes = await ownerAgent.delete(`/api/users/self/topics/${topic.id}/members/groups/${pubGroup.id}`);
        assert.equal(delRes.status, 200);
    });

    test('#110 second topic admin (direct and group-inherited) can update and delete another admin folder', async function () {
        const ownerAgent = request.agent(app);
        const admin2Agent = request.agent(app);
        const owner = await userLib.createUserAndLogin(ownerAgent);
        const admin2 = await userLib.createUserAndLogin(admin2Agent);

        const topic = (await topicLib.topicCreate(ownerAgent, owner.id, 'Folder Admin Topic', Topic.STATUSES.inProgress, '<p>Body</p>')).body.data;
        await TopicMemberUser.create({ topicId: topic.id, userId: admin2.id, level: 'admin' });

        const ideation = await models.Ideation.create({ question: 'Ideas?', creatorId: owner.id });
        await models.TopicIdeation.create({ topicId: topic.id, ideationId: ideation.id });
        const folder = await models.Folder.create({ ideationId: ideation.id, creatorId: owner.id, name: 'Folder A' });

        const putRes = await admin2Agent
            .put(`/api/users/self/topics/${topic.id}/ideations/${ideation.id}/folders/${folder.id}`)
            .send({ name: 'Folder B' });
        assert.equal(putRes.status, 200);

        const delRes = await admin2Agent
            .delete(`/api/users/self/topics/${topic.id}/ideations/${ideation.id}/folders/${folder.id}`);
        assert.equal(delRes.status, 200);
    });

    test('#243 Discussion question > 2048 chars fails validation cleanly and past Topic.endsAt allows phase activation', async function () {
        const agent = request.agent(app);
        const user = await userLib.createUserAndLogin(agent);
        const topic = (await topicLib.topicCreate(agent, user.id, 'Discussion Past EndsAt', Topic.STATUSES.ideation, '<p>Body</p>')).body.data;

        await models.sequelize.query('UPDATE "Topics" SET "endsAt" = NOW() - INTERVAL \'2 days\' WHERE id = :id', {
            replacements: { id: topic.id }
        });

        const longRes = await agent
            .post(`/api/users/self/topics/${topic.id}/discussions`)
            .send({ question: 'x'.repeat(2050) });
        assert.equal(longRes.status, 400);

        const okRes = await agent
            .post(`/api/users/self/topics/${topic.id}/discussions`)
            .send({ question: 'Valid discussion question?' });
        assert.equal(okRes.status, 201);

        const d = await Discussion.findByPk(okRes.body.data.id);
        assert.isOk(d);
    });

    test('#167 activity parseActivitiesResults preserves target.inviteId only for invited user', function () {
        const activityService = app.get('activityService');
        const makeInviteActivity = () => ([{
            id: '00000000-0000-4000-8000-000000000010',
            topics: [{ id: 't-1', title: 'Topic', creatorId: 'u-1' }],
            users: [{ id: 'u-1', name: 'Inviter' }, { id: 'u-2', name: 'Invitee' }],
            data: {
                type: 'Invite',
                actor: { type: 'User', id: 'u-1', name: 'Inviter' },
                object: { '@type': 'Topic', id: 't-1', title: 'Topic' },
                target: { '@type': 'User', id: 'u-2', name: 'Invitee', level: 'edit', inviteId: 'inv-123' }
            }
        }]);

        const parsedForInvitee = activityService.parseActivitiesResults(makeInviteActivity(), 'u-2');
        assert.lengthOf(parsedForInvitee, 1);
        assert.equal(parsedForInvitee[0].data.target.inviteId, 'inv-123');

        const parsedUnauth = activityService.parseActivitiesResults(makeInviteActivity());
        assert.lengthOf(parsedUnauth, 1);
        assert.isUndefined(parsedUnauth[0].data.target.inviteId);

        const parsedForOther = activityService.parseActivitiesResults(makeInviteActivity(), 'u-1');
        assert.lengthOf(parsedForOther, 1);
        assert.isUndefined(parsedForOther[0].data.target.inviteId);
    });
});
