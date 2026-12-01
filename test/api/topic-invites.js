'use strict';
// topic-invites.js - Topic invite flows

const _isMainTestFile = process.argv.some(arg => arg.endsWith(require('path').basename(__filename))) || process.argv.includes('test') || process.argv.includes('test/');

const chai = require('chai');
chai.use(require('chai-datetime'));
chai.use(require('chai-shallow-deep-equal'));
chai.use(require('chai-uuid'));
const assert = chai.assert;
const request = require('supertest');
const app = require('../../app');

const models = app.get('models');
const db = models.sequelize;
const cosUtil = app.get('util');
const etherpadClient = app.get('etherpadClient');
const cosSignature = app.get('cosSignature');
const shared = require('../utils/shared');
const userLib = require('./lib/user')(app);
const Topic = models.Topic;
const TopicMemberUser = models.TopicMemberUser;
const TopicInviteUser = models.TopicInviteUser;
const User = models.User;

const topicHelper = require('./lib/topicHelper');
const {
    _topicInviteUsersAccept,
    _topicInviteUsersCreate,
    _topicInviteUsersDelete,
    _topicInviteUsersList,
    _topicInviteUsersRead,
    _topicInviteUsersUpdate,
    topicCreate,
    topicInviteUsersAccept,
    topicInviteUsersCreate,
    topicInviteUsersDelete,
    topicInviteUsersList,
    topicInviteUsersRead,
    topicInviteUsersUpdate,
    topicUpdateStatus
} = topicHelper;

if (_isMainTestFile) suite('Users', function () {

    suiteSetup(async function () {
        return shared.syncDb();
    });

    // API - /api/users/:userId/topics*
    suite('Topics', function () {

    let originalCreateVoteFiles;
    let originalGetHTMLAsync;

    suiteSetup(function () {
        // Store original if it exists
        originalGetHTMLAsync = etherpadClient.getHTMLAsync;

        originalCreateVoteFiles = cosSignature.createVoteFiles;
        cosSignature.createVoteFiles = async function () {
            return Promise.resolve();
        };
    });

    suiteTeardown(function () {
        cosSignature.createVoteFiles = originalCreateVoteFiles;
        if (originalGetHTMLAsync) {
            etherpadClient.getHTMLAsync = originalGetHTMLAsync;
        }
    });

        suite('Invites', function () {

            suite('Users', function () {
                this.timeout(120000);
                suite('Create', function () {
                    let agentCreator = request.agent(app);

                    let userCreator;
                    let userToInvite;
                    let topic;

                    setup(async function () {
                        userToInvite = await userLib.createUser(request.agent(app), null, null, null);
                        userCreator = await userLib.createUserAndLogin(agentCreator, null, null, null);
                        topic = (await topicCreate(agentCreator, userCreator.id, 'TOPIC TITLE FOR INVITE TEST', Topic.STATUSES.inProgress, '<html><head></head><body><h2>TOPIC TITLE FOR INVITE TEST</h2></body></html>')).body.data;
                    });

                    test('Success - 20100 - invite a single User', async function () {
                        const invitation = {
                            userId: userToInvite.id,
                            level: TopicMemberUser.LEVELS.read
                        };

                        const inviteCreateResult = (await topicInviteUsersCreate(agentCreator, userCreator.id, topic.id, invitation)).body;

                        assert.deepEqual(
                            inviteCreateResult.status,
                            {
                                code: 20100
                            }
                        );

                        assert.equal(inviteCreateResult.data.count, 1);

                        const createdInvites = inviteCreateResult.data.rows;
                        assert.isArray(createdInvites);
                        assert.equal(createdInvites.length, 1);

                        const createdInvite = createdInvites[0];
                        assert.uuid(createdInvite.id, 'v4');
                        assert.equal(createdInvite.topicId, topic.id);
                        assert.equal(createdInvite.creatorId, userCreator.id);
                        assert.equal(createdInvite.userId, invitation.userId);
                        assert.equal(createdInvite.level, invitation.level);
                        assert.isNotNull(createdInvite.createdAt);
                        assert.isNotNull(createdInvite.updatedAt);
                    });

                    test('Success - 20100 - invite a single User with non-existing e-mail', async function () {
                        const invitation = {
                            userId: 'topicInviteTest_' + cosUtil.randomString() + '@invitetest.com',
                            level: TopicMemberUser.LEVELS.read
                        };

                        const inviteCreateResult = (await topicInviteUsersCreate(agentCreator, userCreator.id, topic.id, invitation)).body;

                        assert.deepEqual(
                            inviteCreateResult.status,
                            {
                                code: 20100
                            }
                        );

                        assert.equal(inviteCreateResult.data.count, 1);

                        const createdInvites = inviteCreateResult.data.rows;
                        assert.isArray(createdInvites);
                        assert.equal(createdInvites.length, 1);

                        const createdInvite = createdInvites[0];
                        assert.uuid(createdInvite.id, 'v4');
                        assert.equal(createdInvite.topicId, topic.id);
                        assert.equal(createdInvite.creatorId, userCreator.id);
                        assert.equal(createdInvite.level, invitation.level);
                        assert.isNotNull(createdInvite.userId);
                        assert.isNotNull(createdInvite.createdAt);
                        assert.isNotNull(createdInvite.updatedAt);

                        // Make sure the e-mail is converted to lower-case making e-mails case-insensitive - https://github.com/citizenos/citizenos-api/issues/234
                        const userCreated = await User.findOne({
                            where: {
                                id: createdInvite.userId
                            }
                        });

                        assert.equal(userCreated.email, invitation.userId.toLowerCase());
                    });

                    test('Success - 20100 - invite multiple Users - userId (uuidv4)', async function () {
                        const userToInvite2 = await userLib.createUser(request.agent(app), null, null, null);

                        const invitation = [
                            {
                                userId: userToInvite.id,
                                level: TopicMemberUser.LEVELS.read
                            },
                            {
                                userId: userToInvite2.id,
                                level: TopicMemberUser.LEVELS.edit
                            }
                        ];

                        const inviteCreateResult = (await topicInviteUsersCreate(agentCreator, userCreator.id, topic.id, invitation)).body;

                        assert.deepEqual(
                            inviteCreateResult.status,
                            {
                                code: 20100
                            }
                        );

                        assert.equal(inviteCreateResult.data.count, 2);

                        const createdInvites = inviteCreateResult.data.rows;
                        assert.isArray(createdInvites);
                        assert.equal(createdInvites.length, 2);

                        const createdInviteUser1 = createdInvites.find((invite) => {
                            return invite.userId === invitation[0].userId;
                        });
                        assert.uuid(createdInviteUser1.id, 'v4');
                        assert.equal(createdInviteUser1.topicId, topic.id);
                        assert.equal(createdInviteUser1.creatorId, userCreator.id);
                        assert.equal(createdInviteUser1.userId, invitation[0].userId);
                        assert.equal(createdInviteUser1.level, invitation[0].level);
                        assert.isNotNull(createdInviteUser1.createdAt);
                        assert.isNotNull(createdInviteUser1.updatedAt);

                        const createdInviteUser2 = createdInvites.find((invite) => {
                            return invite.userId === invitation[1].userId;
                        });
                        assert.uuid(createdInviteUser2.id, 'v4');
                        assert.equal(createdInviteUser2.topicId, topic.id);
                        assert.equal(createdInviteUser2.creatorId, userCreator.id);
                        assert.equal(createdInviteUser2.userId, invitation[1].userId);
                        assert.equal(createdInviteUser2.level, invitation[1].level);
                        assert.isNotNull(createdInviteUser2.createdAt);
                        assert.isNotNull(createdInviteUser2.updatedAt);
                    });

                    test('Success - 20100 - invite multiple existing Users - userId (uuid4) & email', async function () {
                        const userToInvite2 = await userLib.createUser(request.agent(app), null, null, null);

                        const invitation = [
                            {
                                userId: userToInvite.id,
                                level: TopicMemberUser.LEVELS.read
                            },
                            {
                                userId: userToInvite2.email,
                                level: TopicMemberUser.LEVELS.edit
                            }
                        ];

                        const createResult = (await topicInviteUsersCreate(agentCreator, userCreator.id, topic.id, invitation)).body;

                        assert.deepEqual(
                            createResult.status,
                            {
                                code: 20100
                            }
                        );

                        assert.equal(createResult.data.count, 2);

                        const createdInvites = createResult.data.rows;
                        assert.isArray(createdInvites);
                        assert.equal(createdInvites.length, 2);

                        const createdInviteUser1 = createdInvites.find(function (invite) { // find by level, not by id to keep the code simpler
                            return invite.level === invitation[0].level;
                        });
                        assert.uuid(createdInviteUser1.id, 'v4');
                        assert.equal(createdInviteUser1.topicId, topic.id);
                        assert.equal(createdInviteUser1.creatorId, userCreator.id);
                        assert.equal(createdInviteUser1.userId, invitation[0].userId);
                        assert.equal(createdInviteUser1.level, invitation[0].level);
                        assert.isNotNull(createdInviteUser1.createdAt);
                        assert.isNotNull(createdInviteUser1.updatedAt);

                        const createdInviteUser2 = createdInvites.find(function (invite) { // find by level, not by id to keep the code simpler
                            return invite.level === invitation[1].level;
                        });
                        assert.uuid(createdInviteUser2.id, 'v4');
                        assert.equal(createdInviteUser2.topicId, topic.id);
                        assert.equal(createdInviteUser2.creatorId, userCreator.id);
                        assert.equal(createdInviteUser2.userId, userToInvite2.id);
                        assert.equal(createdInviteUser2.level, invitation[1].level);
                        assert.isNotNull(createdInviteUser2.createdAt);
                        assert.isNotNull(createdInviteUser2.updatedAt);
                    });

                    test('Success - 20100 - invite multiple users, 1 existing User and one not existing User - email & email', async function () {
                        const userToInvite = await userLib.createUser(request.agent(app), 'multipleInviteTest1_' + cosUtil.randomString() + '@invitetest.com', null, null);
                        const invitation = [
                            {
                                userId: userToInvite.email,
                                level: TopicMemberUser.LEVELS.read
                            },
                            {
                                userId: 'multipleInviteTest2_' + cosUtil.randomString() + '@invitetest.com',
                                level: TopicMemberUser.LEVELS.edit
                            }
                        ];

                        const inviteCreateResult = (await topicInviteUsersCreate(agentCreator, userCreator.id, topic.id, invitation)).body;

                        assert.deepEqual(
                            inviteCreateResult.status,
                            {
                                code: 20100
                            }
                        );

                        assert.equal(inviteCreateResult.data.count, 2);

                        const createdInvites = inviteCreateResult.data.rows;
                        assert.isArray(createdInvites);
                        assert.equal(createdInvites.length, 2);

                        const createdInviteUser1 = createdInvites.find((i) => { return i.level === invitation[0].level }); // find by level, not by id to keep the code simpler
                        assert.uuid(createdInviteUser1.id, 'v4');
                        assert.equal(createdInviteUser1.topicId, topic.id);
                        assert.equal(createdInviteUser1.creatorId, userCreator.id);
                        assert.uuid(createdInviteUser1.userId, 'v4');
                        assert.equal(createdInviteUser1.level, invitation[0].level);
                        assert.isNotNull(createdInviteUser1.createdAt);
                        assert.isNotNull(createdInviteUser1.updatedAt);

                        // Make sure the e-mail is converted to lower-case making e-mails case-insensitive - https://github.com/citizenos/citizenos-api/issues/234
                        const userInvited1 = await User.findOne({
                            where: {
                                id: createdInviteUser1.userId
                            }
                        });

                        assert.equal(userInvited1.email, invitation[0].userId.toLowerCase());

                        const createdInviteUser2 = createdInvites.find((i) => { return i.level === invitation[1].level }); // find by level, not by id to keep the code simpler
                        //   console.log(invitation[1].level, createdInvites)
                        assert.uuid(createdInviteUser2.id, 'v4');
                        assert.equal(createdInviteUser2.topicId, topic.id);
                        assert.equal(createdInviteUser2.creatorId, userCreator.id);
                        assert.uuid(createdInviteUser2.userId, 'v4');
                        assert.equal(createdInviteUser2.level, invitation[1].level);
                        assert.isNotNull(createdInviteUser2.createdAt);
                        assert.isNotNull(createdInviteUser2.updatedAt);

                        // Make sure the e-mail is converted to lower-case making e-mails case-insensitive - https://github.com/citizenos/citizenos-api/issues/234
                        const userInvited2 = await User.findOne({
                            where: {
                                id: createdInviteUser2.userId
                            }
                        });

                        assert.equal(userInvited2.email, invitation[1].userId.toLowerCase());
                    });

                    test('Fail - 40001 - Invite yourself', async function () {
                        const invitation = {
                            userId: userCreator.id,
                            level: TopicMemberUser.LEVELS.read
                        };

                        const inviteCreateResult = (await _topicInviteUsersCreate(agentCreator, userCreator.id, topic.id, invitation, null, 400)).body;

                        const expectedBody = {
                            status: {
                                code: 40001,
                                message: 'No invites were created. Possibly because no valid userId-s (uuidv4s or emails) were provided.'
                            }
                        };

                        assert.deepEqual(inviteCreateResult, expectedBody);
                    });

                    test('Fail - 40001 - invite a User with invalid userId', async function () {
                        const invitation = [
                            {
                                userId: 'notAnEmailNorUserId',
                                level: TopicMemberUser.LEVELS.read
                            }
                        ];

                        const inviteCreateResult = (await _topicInviteUsersCreate(agentCreator, userCreator.id, topic.id, invitation, null, 400)).body;

                        const expectedResponseBody = {
                            status: {
                                code: 40001,
                                message: 'No invites were created. Possibly because no valid userId-s (uuidv4s or emails) were provided.'
                            }
                        };

                        assert.deepEqual(inviteCreateResult, expectedResponseBody);
                    });

                    test('Fail - 40000 - invalid JSON in request body', async function () {
                        const expectedResponseBody = {
                            status: {
                                code: 40000,
                                message: 'Invalid JSON in request body'
                            }
                        };

                        const inviteCreateResult1 = (await _topicInviteUsersCreate(agentCreator, userCreator.id, topic.id, '{asdasdas', null, 400)).body;

                        assert.deepEqual(inviteCreateResult1, expectedResponseBody);

                        const inviteCreateResult2 = (await _topicInviteUsersCreate(agentCreator, userCreator.id, topic.id, 'PPPasdasdas', null, 400)).body;

                        assert.deepEqual(inviteCreateResult2, expectedResponseBody);
                    });

                    test('Fail - 40000 - Maximum user limit reached', async function () {
                        const invitation = [];
                        let i = 0;
                        while (i < 51) {
                            invitation.push({
                                userId: cosUtil.randomString() + '@test.com',
                                level: TopicMemberUser.LEVELS.edit
                            });
                            i++;
                        }


                        const createResult = (await _topicInviteUsersCreate(agentCreator, userCreator.id, topic.id, invitation, null, 400)).body;

                        assert.deepEqual(
                            createResult.status,
                            {
                                code: 40000,
                                message: "Maximum user limit reached"
                            }
                        );
                    });

                    test('Fail - 40100 - Unauthorized', async function () {
                        await _topicInviteUsersCreate(request.agent(app), '4727aecc-56f7-4802-8f76-2cfaad5cd5f3', topic.id, [], null, 401);
                    });

                    test('Fail - 40300 - at least admin permissions required', async function () {
                        const agentInvalidUser = request.agent(app);
                        const invalidUser = await userLib.createUserAndLogin(agentInvalidUser, null, null, null);

                        await _topicInviteUsersCreate(agentInvalidUser, invalidUser.id, topic.id, [], null, 403);
                    });

                    test('Fail - 40300 - topic is closed', async function () {
                        const invitation = [
                            {
                                userId: userToInvite.id,
                                level: TopicMemberUser.LEVELS.read
                            }
                        ];
                        await topicUpdateStatus(agentCreator, userCreator.id, topic.id, Topic.STATUSES.closed);

                        await _topicInviteUsersCreate(agentCreator, userCreator.id, topic.id, invitation, null, 403);
                    });
                });

                suite('Read', function () {
                    const agentCreator = request.agent(app);
                    const agentUserToInvite = request.agent(app);

                    let userCreator;
                    let userToInvite;

                    let topic;

                    suiteSetup(async function () {
                        userToInvite = await userLib.createUserAndLogin(agentUserToInvite, null, null, null);
                        userCreator = await userLib.createUserAndLogin(agentCreator, null, null, null);
                    });

                    setup(async function () {
                        topic = (await topicCreate(agentCreator, userCreator.id, 'TOPIC TITLE FOR INVITE TEST', Topic.STATUSES.inProgress, '<html><head></head><body><h2>TOPIC TITLE FOR INVITE TEST</h2></body></html>')).body.data;
                    });

                    test('Success - 20000 - existing User by user ID', async function () {
                        const invitation = {
                            userId: userToInvite.id,
                            level: TopicMemberUser.LEVELS.read
                        };

                        const topicInviteCreated = (await topicInviteUsersCreate(agentCreator, userCreator.id, topic.id, invitation)).body.data.rows[0];

                        const inviteRead = (await topicInviteUsersRead(request.agent(app), topic.id, topicInviteCreated.id)).body.data;

                        const expectedInvite = Object.assign({}, topicInviteCreated); // Clone

                        expectedInvite.topic = {
                            id: topic.id,
                            title: topic.title,
                            visibility: topic.visibility,
                            intro: topic.intro,
                            description: topic.description,
                            imageUrl: topic.imageUrl,
                            creator: {
                                id: userCreator.id
                            }
                        };

                        expectedInvite.creator = {
                            company: null,
                            id: userCreator.id,
                            imageUrl: null,
                            name: userCreator.name
                        };

                        expectedInvite.user = {
                            id: userToInvite.id,
                            email: userToInvite.email
                        };

                        assert.deepEqual(inviteRead, expectedInvite);
                    });

                    test('Success - 20000 - Multiple invites last one counts', async function () {
                        const invitation1 = {
                            userId: userToInvite.id,
                            level: TopicMemberUser.LEVELS.admin
                        };

                        const invitation2 = {
                            userId: userToInvite.id,
                            level: TopicMemberUser.LEVELS.read
                        };

                        const topicInviteCreated1 = (await topicInviteUsersCreate(agentCreator, userCreator.id, topic.id, invitation1)).body.data.rows[0];
                        const topicInviteCreated2 = (await topicInviteUsersCreate(agentCreator, userCreator.id, topic.id, invitation2)).body.data.rows[0];

                        const inviteRead1 = (await topicInviteUsersRead(request.agent(app), topic.id, topicInviteCreated1.id)).body.data;
                        const inviteRead2 = (await topicInviteUsersRead(request.agent(app), topic.id, topicInviteCreated2.id)).body.data;

                        const expectedInvite = Object.assign({}, topicInviteCreated2); // Clone

                        expectedInvite.topic = {
                            id: topic.id,
                            title: topic.title,
                            visibility: topic.visibility,
                            intro: topic.intro,
                            description: topic.description,
                            imageUrl: topic.imageUrl,
                            creator: {
                                id: userCreator.id
                            }
                        };

                        expectedInvite.creator = {
                            company: null,
                            id: userCreator.id,
                            imageUrl: null,
                            name: userCreator.name
                        };

                        expectedInvite.user = {
                            id: userToInvite.id,
                            email: userToInvite.email
                        };

                        assert.deepEqual(inviteRead1, expectedInvite);
                        assert.deepEqual(inviteRead2, expectedInvite);
                    });

                    test('Success - 20001 - Invite has been deleted (accepted), but User has access', async function () {
                        const invitation = {
                            userId: userToInvite.id,
                            level: TopicMemberUser.LEVELS.read
                        };

                        const topicInviteCreated = (await topicInviteUsersCreate(agentCreator, userCreator.id, topic.id, invitation)).body.data.rows[0];

                        const topicMemberUser = (await topicInviteUsersAccept(agentUserToInvite, userToInvite.id, topic.id, topicInviteCreated.id)).body.data;

                        assert.equal(topicMemberUser.topicId, topic.id);
                        assert.equal(topicMemberUser.userId, userToInvite.id);
                        assert.equal(topicMemberUser.level, topicInviteCreated.level);
                        assert.property(topicMemberUser, 'createdAt');
                        assert.property(topicMemberUser, 'updatedAt');
                        assert.property(topicMemberUser, 'deletedAt');

                        const inviteReadResult = (await topicInviteUsersRead(request.agent(app), topic.id, topicInviteCreated.id)).body;
                        const expectedInvite = Object.assign({}, topicInviteCreated);

                        // Accepting the invite changes "updatedAt", thus these are not the same. Verify that the "updatedAt" exists and remove from expected and actual
                        assert.property(inviteReadResult.data, 'updatedAt');
                        delete inviteReadResult.data.updatedAt;
                        delete expectedInvite.updatedAt;

                        expectedInvite.topic = {
                            id: topic.id,
                            title: topic.title,
                            intro: topic.intro,
                            description: topic.description,
                            imageUrl: topic.imageUrl,
                            visibility: topic.visibility,
                            creator: {
                                id: userCreator.id
                            }
                        };

                        expectedInvite.creator = {
                            company: null,
                            id: userCreator.id,
                            imageUrl: null,
                            name: userCreator.name
                        };

                        expectedInvite.user = {
                            id: userToInvite.id,
                            email: userToInvite.email
                        };

                        const expectedInviteResult = {
                            status: {
                                code: 20001
                            },
                            data: expectedInvite
                        };

                        assert.deepEqual(inviteReadResult, expectedInviteResult);
                    });

                    test('Success - 20002 - NOT existing User by e-mail', async function () {
                        const invitation = {
                            userId: `topics_invites_users_test_20002_${new Date().getTime()}@citizenostest.com`,
                            level: TopicMemberUser.LEVELS.read
                        };

                        const topicInviteCreated = (await topicInviteUsersCreate(agentCreator, userCreator.id, topic.id, invitation)).body.data.rows[0];

                        const inviteRead = (await topicInviteUsersRead(request.agent(app), topic.id, topicInviteCreated.id)).body;

                        const expectedInvite = Object.assign({}, topicInviteCreated); // Clone

                        expectedInvite.topic = {
                            id: topic.id,
                            title: topic.title,
                            visibility: topic.visibility,
                            intro: topic.intro,
                            description: topic.description,
                            imageUrl: topic.imageUrl,
                            creator: {
                                id: userCreator.id
                            }
                        };

                        expectedInvite.creator = {
                            company: null,
                            id: userCreator.id,
                            imageUrl: null,
                            name: userCreator.name
                        };

                        expectedInvite.user = {
                            id: topicInviteCreated.userId,
                            email: invitation.userId // in the invite userId is e-mail
                        };

                        const bodyExpected = {
                            status: {
                                code: 20002
                            },
                            data: expectedInvite
                        };

                        assert.deepEqual(inviteRead, bodyExpected);
                    });

                    test('Fail - 40400 - Not found', async function () {
                        await _topicInviteUsersRead(request.agent(app), topic.id, 'f4bb46b9-87a1-4ae4-b6df-c2605ab8c471', 404);
                    });

                    test('Fail - 41001 - Deleted', async function () {
                        const invitation = {
                            userId: userToInvite.id,
                            level: TopicMemberUser.LEVELS.read
                        };

                        const topicInviteCreated = (await topicInviteUsersCreate(agentCreator, userCreator.id, topic.id, invitation)).body.data.rows[0];

                        await TopicInviteUser
                            .destroy({
                                where: {
                                    id: topicInviteCreated.id
                                }
                            });

                        const topicInviteRead = (await _topicInviteUsersRead(request.agent(app), topic.id, topicInviteCreated.id, 410)).body;

                        const expectedBody = {
                            status: {
                                code: 41001,
                                message: 'The invite has been deleted'
                            }
                        };

                        assert.deepEqual(topicInviteRead, expectedBody);
                    });

                    test('Fail - 41002 - Expired', async function () {
                        const invitation = {
                            userId: userToInvite.id,
                            level: TopicMemberUser.LEVELS.read
                        };

                        const topicInviteCreated = (await topicInviteUsersCreate(agentCreator, userCreator.id, topic.id, invitation)).body.data.rows[0];

                        await TopicInviteUser
                            .update(
                                {
                                    expiresAt: db.literal(`NOW()`)
                                },
                                {
                                    where: {
                                        id: topicInviteCreated.id
                                    }
                                }
                            );

                        const topicInviteRead = (await _topicInviteUsersRead(request.agent(app), topic.id, topicInviteCreated.id, 410)).body;

                        const expectedBody = {
                            status: {
                                code: 41002,
                                message: `The invite has expired. Invites are valid for ${TopicInviteUser.VALID_DAYS} days`
                            }
                        };

                        assert.deepEqual(topicInviteRead, expectedBody);

                    });

                });

                suite('Update', function () {
                    const agentCreator = request.agent(app);
                    const agentUserToInvite = request.agent(app);

                    let userCreator;
                    let userToInvite;

                    let topic;
                    let topicInviteCreated;

                    suiteSetup(async function () {
                        userToInvite = await userLib.createUserAndLogin(agentUserToInvite, null, null, null);
                        userCreator = await userLib.createUserAndLogin(agentCreator, null, null, null);
                    });

                    setup(async function () {
                        topic = (await topicCreate(agentCreator, userCreator.id, 'TOPIC TITLE FOR INVITE TEST', Topic.STATUSES.inProgress, '<html><head></head><body><h2>TOPIC TITLE FOR INVITE TEST</h2></body></html>')).body.data;

                        const invitation = {
                            userId: userToInvite.id,
                            level: TopicMemberUser.LEVELS.read
                        };

                        topicInviteCreated = (await topicInviteUsersCreate(agentCreator, userCreator.id, topic.id, invitation)).body.data.rows[0];
                    });

                    test('Success - 20000', async function () {
                        const inviteUpdate = (await topicInviteUsersUpdate(agentCreator, userCreator.id, topic.id, topicInviteCreated.id, TopicMemberUser.LEVELS.admin)).body;

                        const expectedBody = {
                            status: {
                                code: 20000
                            }
                        };
                        assert.deepEqual(inviteUpdate, expectedBody);

                        const inviteRead = (await topicInviteUsersRead(request.agent(app), topic.id, topicInviteCreated.id)).body.data;
                        const expectedInvite = Object.assign({}, topicInviteCreated); // Clone

                        expectedInvite.level = TopicMemberUser.LEVELS.admin;
                        expectedInvite.updatedAt = inviteRead.updatedAt;
                        expectedInvite.topic = {
                            id: topic.id,
                            title: topic.title,
                            visibility: topic.visibility,
                            description: topic.description,
                            intro: topic.intro,
                            imageUrl: topic.imageUrl,
                            creator: {
                                id: userCreator.id
                            }
                        };

                        expectedInvite.creator = {
                            company: null,
                            id: userCreator.id,
                            imageUrl: null,
                            name: userCreator.name
                        };

                        expectedInvite.user = {
                            id: userToInvite.id,
                            email: userToInvite.email
                        };

                        assert.deepEqual(inviteRead, expectedInvite);
                    });

                    test('Fail - 40100', async function () {
                        const inviteUpdate = (await _topicInviteUsersUpdate(request.agent(app), userCreator.id, topic.id, topicInviteCreated.id, TopicMemberUser.LEVELS.admin, 401)).body;

                        const expectedBody = {
                            status: {
                                code: 40100,
                                message: "Unauthorized"
                            }
                        };
                        assert.deepEqual(inviteUpdate, expectedBody);
                    });

                    test('Fail - 40000', async function () {
                        const inviteUpdate = (await _topicInviteUsersUpdate(agentCreator, userCreator.id, topic.id, topicInviteCreated.id, 'nonvalid', 400)).body;

                        const expectedBody = {
                            status: {
                                code: 40000,
                                message: "Invalid level \"nonvalid\""
                            }
                        };
                        assert.deepEqual(inviteUpdate, expectedBody);
                    });
                });

                suite('List', function () {
                    const agentCreator = request.agent(app);
                    const userToInvite1Agent = request.agent(app);

                    let userCreator;
                    let userToInvite1;
                    let userToInvite2;

                    let topic;

                    let topicInviteCreated1;
                    let topicInviteCreated2;
                    let topicInviteCreated3;
                    let topicInviteCreated4;

                    suiteSetup(async function () {
                        userCreator = await userLib.createUserAndLogin(agentCreator, null, null, null);
                        userToInvite1 = await userLib.createUserAndLogin(userToInvite1Agent, null, null, null);
                        userToInvite2 = await userLib.createUser(request.agent(app), null, null, null);

                        topic = (await topicCreate(agentCreator, userCreator.id, 'TOPIC TITLE FOR INVITE TEST', Topic.STATUSES.inProgress, '<html><head></head><body><h2>TOPIC TITLE FOR INVITE TEST</h2></body></html>')).body.data;

                        const topicInvite11 = {
                            userId: userToInvite1.id,
                            level: TopicMemberUser.LEVELS.read
                        };

                        const topicInvite12 = {
                            userId: userToInvite1.id,
                            level: TopicMemberUser.LEVELS.admin
                        };

                        const topicInvite21 = {
                            userId: userToInvite2.id,
                            level: TopicMemberUser.LEVELS.edit
                        };

                        const topicInvite22 = {
                            userId: userToInvite2.id,
                            level: TopicMemberUser.LEVELS.read
                        };

                        topicInviteCreated1 = (await topicInviteUsersCreate(agentCreator, userCreator.id, topic.id, topicInvite11)).body.data.rows[0];
                        topicInviteCreated2 = (await topicInviteUsersCreate(agentCreator, userCreator.id, topic.id, topicInvite12)).body.data.rows[0];
                        topicInviteCreated3 = (await topicInviteUsersCreate(agentCreator, userCreator.id, topic.id, topicInvite21)).body.data.rows[0];
                        topicInviteCreated4 = (await topicInviteUsersCreate(agentCreator, userCreator.id, topic.id, topicInvite22)).body.data.rows[0];

                        // Expire an invite
                        await TopicInviteUser
                            .update(
                                {
                                    expiresAt: db.literal(`NOW()`)
                                },
                                {
                                    where: {
                                        id: topicInviteCreated4.id
                                    }
                                }
                            );
                    });

                    test('Success - 20000 - 3 invites - 2 to same person with different level lastone is stored, last to other expired', async function () {
                        const invitesListResult = (await topicInviteUsersList(agentCreator, userCreator.id, topic.id, 'level', 'DESC')).body.data;
                        assert.equal(1, invitesListResult.count);
                        const invitesList = invitesListResult.rows;
                        assert.equal(invitesList[0].level, TopicMemberUser.LEVELS.admin);
                        assert.isArray(invitesList);
                        assert.equal(1, invitesList.length);

                        // Make sure the deleted invite is not in the result
                        assert.isUndefined(invitesList.find(invite => {
                            return invite.id === topicInviteCreated3.id
                        }));

                        // Make sure the double invites are both present
                        // The list result has User object, otherwise the objects should be equal
                        assert.isUndefined(invitesList.find(invite => {
                            return invite.id === topicInviteCreated1.id
                        }));

                        // The list result has User object, otherwise the objects should be equal
                        const inviteListInvite2 = invitesList.find(invite => {
                            return invite.id === topicInviteCreated2.id
                        });
                        const inviteListInivteUser2 = inviteListInvite2.user;
                        assert.equal(inviteListInivteUser2.id, userToInvite1.id);
                        assert.equal(inviteListInivteUser2.name, userToInvite1.name);
                        assert.property(inviteListInivteUser2, 'imageUrl');
                        // Exra User info for ADMIN -  https://github.com/citizenos/citizenos-fe/issues/670
                        delete inviteListInvite2.user;

                        assert.deepEqual(inviteListInvite2, topicInviteCreated2);
                    });

                    test('Success - 20000 - NOT ADMIN member MUST NOT see extended User info (email, pid, phoneNumber) - https://github.com/citizenos/citizenos-fe/issues/670', async function () {
                        await topicInviteUsersAccept(userToInvite1Agent, userToInvite1.id, topic.id, topicInviteCreated2.id);

                        const invitesListResult = (await topicInviteUsersList(userToInvite1Agent, userToInvite1.id, topic.id)).body.data;
                        invitesListResult.rows.forEach(function (invite) {
                            assert.notProperty(invite.user, 'email');
                            assert.notProperty(invite.user, 'pid');
                            assert.notProperty(invite.user, 'phoneNumber');
                        });
                    });

                    test('Fail - 40100 - Unauthorized', async function () {
                        await _topicInviteUsersList(request.agent(app), '93857ed7-a81a-4187-85de-234f6d06b011', topic.id, null, null, 401);
                    });

                    test('Fail - 40300 - at least read permissions required', async function () {
                        await userLib.createUserAndLogin(agentCreator, null, null, null);
                        await _topicInviteUsersList(agentCreator, userCreator.id, topic.id, null, null, 403);
                    });

                });

                suite('Delete', function () {

                    const agentCreator = request.agent(app);

                    let userCreator;
                    let userToInvite;

                    let topic;
                    let topicInviteCreated;

                    suiteSetup(async function () {
                        userToInvite = await userLib.createUser(request.agent(app), null, null, null);
                        userCreator = await userLib.createUserAndLogin(agentCreator, null, null, null);
                        topic = (await topicCreate(agentCreator, userCreator.id, 'TOPIC TITLE FOR INVITE TEST', Topic.STATUSES.inProgress, '<html><head></head><body><h2>TOPIC TITLE FOR INVITE TEST</h2></body></html>')).body.data;

                        const invitation = {
                            userId: userToInvite.id,
                            level: TopicMemberUser.LEVELS.read
                        };

                        topicInviteCreated = (await topicInviteUsersCreate(agentCreator, userCreator.id, topic.id, invitation)).body.data.rows[0];
                    });

                    test('Success - 20000', async function () {
                        const userDeleteResult = (await topicInviteUsersDelete(agentCreator, userCreator.id, topic.id, topicInviteCreated.id)).body;

                        const expectedBody = {
                            status: {
                                code: 20000
                            }
                        };

                        assert.deepEqual(userDeleteResult, expectedBody);

                        const topicInvite = await TopicInviteUser
                            .findOne({
                                where: {
                                    id: topicInviteCreated.id,
                                    topicId: topic.id
                                },
                                paranoid: false
                            });

                        assert.isNotNull(topicInvite, 'deletedAt');
                    });

                    test('Fail - 40401 - Invite not found', async function () {
                        const userDeleteResult = (await _topicInviteUsersDelete(agentCreator, userCreator.id, topic.id, '094ba349-c03e-4fa9-874e-48a978013b2a', 404)).body;

                        const expectedBody = {
                            status: {
                                code: 40401,
                                message: 'Invite not found'
                            }
                        };

                        assert.deepEqual(userDeleteResult, expectedBody);
                    });

                    test('Fail - 40100 - Unauthorized', async function () {
                        await _topicInviteUsersDelete(request.agent(app), '4727aecc-56f7-4802-8f76-2cfaad5cd5f3', topic.id, '094ba349-c03e-4fa9-874e-48a978013b2a', 401);
                    });

                    test('Fail - 40300 - at least admin permissions required', async function () {
                        const agentInvalidUser = request.agent(app);
                        const invalidUser = await userLib.createUserAndLogin(agentInvalidUser, null, null, null);

                        await _topicInviteUsersDelete(agentInvalidUser, invalidUser.id, topic.id, '094ba349-c03e-4fa9-874e-48a978013b2a', 403);
                    });

                });

                suite('Accept', function () {

                    const agentCreator = request.agent(app);
                    const agentUserToInvite = request.agent(app);

                    let userCreator;
                    let userToInvite;

                    let topic;
                    let topicInviteCreated;

                    setup(async function () {
                        userToInvite = await userLib.createUserAndLogin(agentUserToInvite, null, null, null);
                        userCreator = await userLib.createUserAndLogin(agentCreator, null, null, null);
                        topic = (await topicCreate(agentCreator, userCreator.id, 'TOPIC TITLE FOR INVITE TEST ACCEPT', Topic.STATUSES.inProgress, '<html><head></head><body><h2>TOPIC TITLE FOR INVITE TEST ACCEPT</h2></body></html>')).body.data;

                        const invitation = {
                            userId: userToInvite.id,
                            level: TopicMemberUser.LEVELS.edit
                        };

                        topicInviteCreated = (await topicInviteUsersCreate(agentCreator, userCreator.id, topic.id, invitation)).body.data.rows[0];
                    });

                    test('Success - 20100 - New member created', async function () {
                        const topicMemberUser = (await topicInviteUsersAccept(agentUserToInvite, userToInvite.id, topic.id, topicInviteCreated.id)).body.data;

                        assert.equal(topicMemberUser.topicId, topic.id);
                        assert.equal(topicMemberUser.userId, userToInvite.id);
                        assert.equal(topicMemberUser.level, topicInviteCreated.level);
                        assert.property(topicMemberUser, 'createdAt');
                        assert.property(topicMemberUser, 'updatedAt');
                        assert.property(topicMemberUser, 'deletedAt');
                    });

                    test('Success - 20000 - User already a Member, but re-accepts an Invite', async function () {
                        await topicInviteUsersAccept(agentUserToInvite, userToInvite.id, topic.id, topicInviteCreated.id);
                        const topicMemberUser = (await _topicInviteUsersAccept(agentUserToInvite, userToInvite.id, topic.id, topicInviteCreated.id, 200)).body.data;

                        assert.equal(topicMemberUser.topicId, topic.id);
                        assert.equal(topicMemberUser.userId, userToInvite.id);
                        assert.equal(topicMemberUser.level, topicInviteCreated.level);
                        assert.property(topicMemberUser, 'createdAt');
                        assert.property(topicMemberUser, 'updatedAt');
                        assert.property(topicMemberUser, 'deletedAt');
                    });

                    test('Fail - 40400 - Cannot accept deleted invite', async function () {
                        await topicInviteUsersDelete(agentCreator, userCreator.id, topic.id, topicInviteCreated.id);
                        await _topicInviteUsersAccept(agentUserToInvite, userToInvite.id, topic.id, topicInviteCreated.id, 404);
                    });

                    test('Fail - 41002 - Cannot accept expired invite', async function () {
                        await TopicInviteUser
                            .update(
                                {
                                    expiresAt: db.literal(`NOW()`)
                                },
                                {
                                    where: {
                                        id: topicInviteCreated.id
                                    }
                                }
                            );

                        const acceptResult = (await _topicInviteUsersAccept(agentUserToInvite, userToInvite.id, topic.id, topicInviteCreated.id, 410)).body;

                        const expectedBody = {
                            status: {
                                code: 41002,
                                message: `The invite has expired. Invites are valid for ${TopicInviteUser.VALID_DAYS} days`
                            }
                        };

                        assert.deepEqual(acceptResult, expectedBody);
                    });

                    test('Fail - 40100 - Unauthorized', async function () {
                        await _topicInviteUsersAccept(request.agent(app), '93857ed7-a81a-4187-85de-234f6d06b011', topic.id, topicInviteCreated.id, 401);
                    });

                    test('Fail - 40300 - Forbidden - Cannot accept for someone else', async function () {
                        await _topicInviteUsersAccept(agentCreator, userToInvite.id, topic.id, topicInviteCreated.id, 403);
                    });
                });

            });

        });
    });

});
