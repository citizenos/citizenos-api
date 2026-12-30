'use strict';
const _isMainTestFile = process.argv.some(arg => arg.endsWith(require('path').basename(__filename))) || process.argv.includes('test') || process.argv.includes('test/');


const _search = async (agent, params, expectedHttpCode) => {
    const path = '/api/search';

    return agent
        .get(path)
        .query(params)
        .expect(expectedHttpCode)
        .expect('Content-Type', /json/);
};

const search = async (agent, params) => {
    return _search(agent, params, 200)
};

const _searchUsers = async (agent, userId, params, expectedHttpCode) => {
    const path = '/api/users/:userId/search/users'.replace(':userId', userId);

    return agent
        .get(path)
        .query(params)
        .expect(expectedHttpCode)
        .expect('Content-Type', /json/);
};

const searchUsers = async (agent, userId, params) => {
    return _searchUsers(agent, userId, params, 200)
};

const chai = require('chai');
chai.use(require('chai-datetime'));
chai.use(require('chai-shallow-deep-equal'));
const assert = chai.assert;
const request = require('supertest');
const app = require('../../app');
const models = app.get('models');

const User = models.User;
const Topic = models.Topic;
const Group = models.Group;

const cosEtherpad = app.get('cosEtherpad');
const cosSignature = app.get('cosSignature');

const shared = require('../utils/shared');
const userLib = require('./lib/user')(app);
const topicLib = require('./topic-crud');

// API - /api/search*
if (_isMainTestFile) suite('Search', function () {
    let originalSyncTopicWithPad;
    let originalCreateTopic;
    let originalDeleteTopic;
    let originalCreateVoteFiles;

    suiteSetup(async function () {
        originalSyncTopicWithPad = cosEtherpad.syncTopicWithPad;
        cosEtherpad.syncTopicWithPad = async function (topicId) {
            return Topic.findOne({where: {id: topicId}});
        };

        originalCreateTopic = cosEtherpad.createTopic;
        cosEtherpad.createTopic = async function () {
            return Promise.resolve();
        };

        originalDeleteTopic = cosEtherpad.deleteTopic;
        cosEtherpad.deleteTopic = async function () {
            return Promise.resolve();
        };

        originalCreateVoteFiles = cosSignature.createVoteFiles;
        cosSignature.createVoteFiles = async function () {
            return Promise.resolve();
        };

        return shared.syncDb();
    });

    suiteTeardown(function() {
        cosEtherpad.syncTopicWithPad = originalSyncTopicWithPad;
        cosEtherpad.createTopic = originalCreateTopic;
        cosEtherpad.deleteTopic = originalDeleteTopic;
        cosSignature.createVoteFiles = originalCreateVoteFiles;
    });

    suite('Public', function () {
        // GET /api/search?include=my.topic&include=my.group&include=public.topic&limit=5&str=test

        setup(async function () {
            const agent = request.agent(app);
            const user = await userLib.createUserAndLogin(agent, null, null, null);
            const description = '<!DOCTYPE HTML><html><body><h1>SEARCH TEST 1</h1><br><h2>SEARCH TEST H2</h2></body></html>';
            await topicLib.topicCreate(agent, user.id, 'SEARCH TEST 1', Topic.STATUSES.inProgress, description);
        });

        test('Success', async function () {
            const agent = request.agent(app);
            const params = {
                str: 'SEARCH TEST',
                include: ['my.topic', 'my.group', 'public.topic'],
                limit: 10
            };
            const expectedResult = {results: {my:{groups: {count: 0, rows: []}, topics: {count: 0, rows: []}}, public: {topics: {count: 0, rows: []}}}};
            const data = (await search(agent, params)).body.data;

            assert.deepEqual(data, expectedResult);
        });

        test('#367 multi-word non-contiguous search, comma-separated include, substring group match, and newer-first ordering', async function () {
            const agent = request.agent(app);
            const user = await userLib.createUserAndLogin(agent, null, null, null);
            const token = `W5SRCH${Date.now()}`;

            const oldTopic = await Topic.create({
                title: `${token} Alpha middle Beta`,
                status: Topic.STATUSES.inProgress,
                visibility: Topic.VISIBILITY.public,
                creatorId: user.id,
                padUrl: `https://pad.test/p/${token}-old`,
                createdAt: new Date('2025-01-01T00:00:00.000Z')
            });
            const newTopic = await Topic.create({
                title: `Beta extra ${token} Alpha`,
                status: Topic.STATUSES.inProgress,
                visibility: Topic.VISIBILITY.public,
                creatorId: user.id,
                padUrl: `https://pad.test/p/${token}-new`,
                createdAt: new Date('2026-06-01T00:00:00.000Z')
            });
            const missingWordTopic = await Topic.create({
                title: `${token} Alpha only`,
                status: Topic.STATUSES.inProgress,
                visibility: Topic.VISIBILITY.public,
                creatorId: user.id,
                padUrl: `https://pad.test/p/${token}-missing`,
                createdAt: new Date('2026-07-01T00:00:00.000Z')
            });
            await models.TopicMemberUser.create({ topicId: oldTopic.id, userId: user.id, level: models.TopicMemberUser.LEVELS.admin });
            await models.TopicMemberUser.create({ topicId: newTopic.id, userId: user.id, level: models.TopicMemberUser.LEVELS.admin });
            await models.TopicMemberUser.create({ topicId: missingWordTopic.id, userId: user.id, level: models.TopicMemberUser.LEVELS.admin });

            const oldGroup = await Group.create({
                name: `Prefix ${token} Alpha Group`,
                visibility: Group.VISIBILITY.public,
                creatorId: user.id,
                createdAt: new Date('2025-02-01T00:00:00.000Z')
            });
            const newGroup = await Group.create({
                name: `Alpha ${token} Newer Group`,
                visibility: Group.VISIBILITY.public,
                creatorId: user.id,
                createdAt: new Date('2026-08-01T00:00:00.000Z')
            });
            await models.GroupMemberUser.create({ groupId: oldGroup.id, userId: user.id, level: models.GroupMemberUser.LEVELS.admin });
            await models.GroupMemberUser.create({ groupId: newGroup.id, userId: user.id, level: models.GroupMemberUser.LEVELS.admin });

            // Comma-separated include + non-contiguous reversed words
            const resComma = (await search(agent, {
                str: `Beta ${token} Alpha`,
                include: 'my.topic,public.topic',
                limit: 10
            })).body.data;

            assert.equal(resComma.results.public.topics.count, 2);
            assert.deepEqual(resComma.results.public.topics.rows.map((t) => t.id), [newTopic.id, oldTopic.id]);
            assert.equal(resComma.results.my.topics.count, 2);
            assert.deepEqual(resComma.results.my.topics.rows.map((t) => t.id), [newTopic.id, oldTopic.id]);

            // Array include + substring match on public.group & newer-first ordering on my.group + public.group
            const resGroup = (await search(agent, {
                str: `${token} Alpha`,
                include: ['my.group', 'public.group'],
                limit: 10
            })).body.data;

            assert.equal(resGroup.results.public.groups.count, 2);
            assert.deepEqual(resGroup.results.public.groups.rows.map((g) => g.id), [newGroup.id, oldGroup.id]);
            assert.equal(resGroup.results.my.groups.count, 2);
            assert.deepEqual(resGroup.results.my.groups.rows.map((g) => g.id), [newGroup.id, oldGroup.id]);
        });

    });

    suite('Authenticated', function() {

        suite('Users', function () {
            let agent;
            let user;
            let agent2;
            let user2;

            suiteSetup(async () => {
                await shared.syncDb();
                agent = request.agent(app);
                agent2 = request.agent(app);
                user = await userLib.createUser(agent);
                user2 = await userLib.createUserAndLogin(agent2);
            });

            setup(async () => {
                agent = request.agent(app);
            });

            test('Success - show only users with preference "showInSearch" set true', async () => {
                const data = (await searchUsers(agent2, user2.id, {str: 'test_'})).body.data;
                assert.equal(data.results.public.users.count, 0);

                await User.update(
                    {
                        preferences: {
                            showInSearch: true
                        }
                    },
                    {
                        where: {
                            id: user.id
                        }
                    }
                );

                const data2 = (await searchUsers(agent2,user2.id, {str: 'test_'})).body.data;
                assert.equal(data2.results.public.users.count, 1);
                assert.equal(data2.results.public.users.rows[0].email, user.email);
            });

            test('Success - no results if string length under 5', async () => {
                const data = (await searchUsers(agent2, user2.id, {str: 'test'})).body.data;
                assert.equal(data.results.public.users.count, 0);

                await User.update(
                    {
                        preferences: {
                            showInSearch: true
                        }
                    },
                    {
                        where: {
                            id: user.id
                        }
                    }
                );

                const data2 = (await searchUsers(agent2,user2.id, {str: 'test'})).body.data;
                assert.equal(data2.results.public.users.count, 0);
                assert.equal(data2.results.public.users.rows.length, 0);
            });

            test('Fail - unauthorized', async () => {
                const agent = request.agent(app);
                const resBody = (await _searchUsers(agent, 'self', {str: 'test_'}, 401)).body;
                const expectedRespons = {
                    status: {
                        code: 40100,
                        message: 'Unauthorized'
                    }
                };

                assert.deepEqual(resBody, expectedRespons);
            });
        });
    });

});
