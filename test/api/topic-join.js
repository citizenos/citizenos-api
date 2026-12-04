'use strict';
// topic-join.js - Topic join-via-token

const _isMainTestFile = process.argv.some(arg => arg.endsWith(require('path').basename(__filename))) || process.argv.includes('test') || process.argv.includes('test/');

const chai = require('chai');
chai.use(require('chai-datetime'));
chai.use(require('chai-shallow-deep-equal'));
chai.use(require('chai-uuid'));
const assert = chai.assert;
const request = require('supertest');
const app = require('../../app');

const models = app.get('models');
const etherpadClient = app.get('etherpadClient');
const cosSignature = app.get('cosSignature');
const shared = require('../utils/shared');
const userLib = require('./lib/user')(app);
const activityLib = require('./activity');
const Topic = models.Topic;
const TopicMemberUser = models.TopicMemberUser;
const TopicJoin = models.TopicJoin;

const topicHelper = require('./lib/topicHelper');
const {
    _topicJoinJoin,
    _topicJoinReadUnauth,
    _topicUpdateTokenJoin,
    _topicUpdateTokenJoinLevel,
    topicCreate,
    topicJoinJoin,
    topicJoinReadUnauth,
    topicMemberUsersUpdate,
    topicRead,
    topicReadUnauth,
    topicUpdateTokenJoin,
    topicUpdateTokenJoinLevel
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

        suite('Join', function () {
            const agentCreator = request.agent(app);
            const agentUser = request.agent(app);

            let creator;
            let user;

            let topic;

            suiteSetup(async function () {
                creator = await userLib.createUserAndLogin(agentCreator, null, null, null);
                user = await userLib.createUserAndLogin(agentUser, null, null, null);
            });

            setup(async function () {
                topic = (await topicCreate(agentCreator, creator.id, null, Topic.STATUSES.inProgress, null, Topic.VISIBILITY.private)).body.data;
            });

            test('Success - 20000 - default level (read)', async function () {
                const res = await topicJoinJoin(agentUser, topic.join.token);

                delete topic.permission;
                delete topic.favourite;
                delete topic.join;

                topic.padUrl = topic.padUrl.split('?')[0]; // Pad url will not have JWT token as the user gets read-only by default

                const expectedResult = {
                    status: {
                        code: 20000
                    },
                    data: topic
                };

                assert.deepEqual(res.body, expectedResult);

                const topicR = (await topicRead(agentUser, user.id, topic.id, null)).body.data;
                assert.equal(topicR.permission.level, TopicMemberUser.LEVELS.read);
            });

            test('Success - 20000 - non-default level (edit) with double join attempt (admin)', async function () {
                const resTopicJoinEdit = (await topicUpdateTokenJoin(agentCreator, creator.id, topic.id, TopicJoin.LEVELS.edit)).body.data;
                const resJoinEdit = await topicJoinJoin(agentUser, resTopicJoinEdit.token);

                const userActivities = (await activityLib.activitiesRead(agentUser, user.id)).body.data;
                const topicJoinActivityActual = userActivities[0].data;

                topic.padUrl = topic.padUrl.split('?')[0]; // Pad url will not have JWT token as the user gets read-only by default

                const topicJoinActivityExpected = {
                    type: 'Join',
                    actor: {
                        id: user.id,
                        type: 'User',
                        level: TopicJoin.LEVELS.edit,
                        company: user.company,
                        name: user.name
                    },
                    object: {
                        '@type': 'Topic',
                        creatorId: creator.id,
                        id: topic.id,
                        title: topic.title,
                        status: topic.status,
                        visibility: topic.visibility,
                        categories: topic.categories,
                        contact: topic.contact,
                        imageUrl: topic.imageUrl,
                        country: topic.country,
                        language: topic.language,
                        intro: topic.intro,
                        padUrl: topic.padUrl, // NOTE: topic.padUrl has JWT tokens etc, but we modify the url above!
                        sourcePartnerId: topic.sourcePartnerId,
                        sourcePartnerObjectId: topic.sourcePartnerObjectId,
                        endsAt: topic.endsAt,
                        hashtag: topic.hashtag,
                        createdAt: topic.createdAt,
                        updatedAt: topic.updatedAt,
                    }
                };

                assert.deepEqual(topicJoinActivityActual, topicJoinActivityExpected);

                delete topic.permission;
                delete topic.favourite;
                delete topic.join;

                const expectedResult = {
                    status: {
                        code: 20000
                    },
                    data: topic
                };

                assert.deepEqual(resJoinEdit.body, expectedResult);

                const topicR = (await topicRead(agentUser, user.id, topic.id, null)).body.data;
                assert.equal(topicR.permission.level, TopicMemberUser.LEVELS.edit);

                // Modify join token level to admin, same User tries to join, but the level should remain the same (edit)
                const resTopicJoinAdmin = (await topicUpdateTokenJoin(agentCreator, creator.id, topic.id, TopicJoin.LEVELS.admin)).body.data;
                await topicJoinJoin(agentUser, resTopicJoinAdmin.token);
                const topicReadAfterRejoin = (await topicRead(agentUser, user.id, topic.id, null)).body.data;
                assert.equal(topicReadAfterRejoin.permission.level, TopicMemberUser.LEVELS.edit);
            });

            test('Success - 20000 - User already a member, joins with a link SHOULD NOT update permissions', async function () {
                const resTopicJoinAdmin = (await topicUpdateTokenJoin(agentCreator, creator.id, topic.id, TopicJoin.LEVELS.admin)).body.data;
                await topicMemberUsersUpdate(agentCreator, creator.id, topic.id, user.id, TopicMemberUser.LEVELS.read);
                await topicJoinJoin(agentUser, resTopicJoinAdmin.token);
                const topicReadAfterJoin = (await topicRead(agentUser, user.id, topic.id, null)).body.data;

                assert.equal(topicReadAfterJoin.permission.level, TopicMemberUser.LEVELS.read);
            });

            test('Fail - 40101 - Matching token not found', async function () {
                const res = await _topicJoinJoin(agentUser, 'nonExistentToken', 400);

                const expectedResult = {
                    status: {
                        code: 40001,
                        message: 'Matching token not found'
                    }
                };
                assert.deepEqual(res.body, expectedResult);
            });

            test('Fail - 40100 - Unauthorized', async function () {
                await _topicJoinJoin(request.agent(app), topic.join.token, 401);
            });

            suite('Token', function () {

                suite('Read', function () {

                    test('Success - 20000', async function () {
                        const topic = (await topicCreate(agentCreator, creator.id, null, Topic.STATUSES.inProgress, null, Topic.VISIBILITY.public)).body.data;

                        const topicJoinReadActual = (await topicJoinReadUnauth(request.agent(app), topic.join.token)).body.data;
                        const topicReadExpected = (await topicReadUnauth(request.agent(app), topic.id)).body.data;

                        assert.deepEqual(topicJoinReadActual, {
                            id: topicReadExpected.id,
                            title: topicReadExpected.title,
                            intro: topicReadExpected.intro,
                            imageUrl: topicReadExpected.imageUrl,
                            description: topicReadExpected.description,
                            creator: {
                                id: creator.id,
                                company: null,
                                imageUrl: null,
                                name: creator.name
                            },
                            visibility: topicReadExpected.visibility
                        });
                    });

                    test('Success - return title for private topic', async function () {
                        const topicJoinReadActual = (await topicJoinReadUnauth(request.agent(app), topic.join.token)).body.data;
                        const topicReadExpected = {
                            title: null,
                            creator: {
                                id: creator.id,
                                company: null,
                                imageUrl: null,
                                name: creator.name
                            },
                            visibility: topic.visibility,
                            intro: topic.intro,
                            description: topic.description,
                            imageUrl: topic.imageUrl,
                            id: topic.id
                        };

                        assert.deepEqual(topicJoinReadActual, topicReadExpected);
                    });

                    test('Fail - 40401 - Not found - invalid token', async function () {
                        const topicJoinReadActual = (await _topicJoinReadUnauth(request.agent(app), '000000000000', 404)).body;
                        const topicReadExpected = {
                            "status": {
                                "code": 40400,
                                "message": "Not Found"
                            }
                        };

                        assert.deepEqual(topicJoinReadActual, topicReadExpected);
                    });


                });

                suite('Update', function () {

                    test('Success - regenerate token', async function () {
                        const resData = (await topicUpdateTokenJoin(agentCreator, creator.id, topic.id, TopicJoin.LEVELS.edit)).body.data;

                        assert.match(resData.token, new RegExp('^[a-zA-Z0-9]{' + TopicJoin.TOKEN_LENGTH + '}$'));
                        assert.equal(resData.level, TopicJoin.LEVELS.edit);

                        const userActivities = (await activityLib.activitiesRead(agentCreator, creator.id)).body.data;
                        const tokenJoinUpdateActivityActual = userActivities[0].data;

                        const tokenJoinUpdateActivityExpected = {
                            "type": "Update",
                            "actor": {
                                "type": "User",
                                "id": creator.id,
                                "name": creator.name,
                                "company": creator.company
                            },
                            "object": {
                                "@type": "TopicJoin",
                                "level": topic.join.level, // previous level
                                "token": topic.join.token.replace(topic.join.token.substr(2, 8), '********'), // previous token
                                "topicId": topic.id,
                                "topicTitle": topic.title
                            },
                            "origin": {
                                "@type": "TopicJoin",
                                "level": topic.join.level, // previous level
                                "token": topic.join.token.replace(topic.join.token.substr(2, 8), '********'), // previous token
                            },
                            "result": [
                                {
                                    "op": "replace",
                                    "path": "/token",
                                    "value": resData.token.replace(resData.token.substr(2, 8), '********'), // new token
                                },
                                {
                                    "op": "replace",
                                    "path": "/level",
                                    "value": resData.level
                                }
                            ]
                        };

                        assert.deepEqual(tokenJoinUpdateActivityActual, tokenJoinUpdateActivityExpected);
                    });

                    test('Fail - 40001 - Bad request - missing required property "level"', async function () {
                        const resBody = (await _topicUpdateTokenJoin(agentCreator, creator.id, topic.id, null, 400)).body;
                        const resBodyExpected = {
                            status: {
                                code: 40001,
                                message: 'Invalid value for property "level". Possible values are read,edit,admin.'
                            }
                        };

                        assert.deepEqual(resBody, resBodyExpected);
                    });

                    test('Fail - 40100 - No permissions', async function () {
                        const resBody = (await _topicUpdateTokenJoin(agentUser, user.id, topic.id, null, 403)).body;
                        const resBodyExpected = {
                            status: {
                                code: 40300,
                                message: 'Insufficient permissions'
                            }
                        };

                        assert.deepEqual(resBody, resBodyExpected);
                    });

                    suite('Level', function () {

                        test('Success', async function () {
                            const token = topic.join.token;

                            const resBody = (await topicUpdateTokenJoinLevel(agentCreator, creator.id, topic.id, token, TopicJoin.LEVELS.admin)).body;
                            const resBodyExpected = {
                                status: { code: 20000 },
                                data: {
                                    token: token,
                                    level: TopicJoin.LEVELS.admin
                                }
                            };

                            assert.deepEqual(resBody, resBodyExpected);

                            const userActivities = (await activityLib.activitiesRead(agentCreator, creator.id)).body.data;
                            const tokenJoinLevelUpdateActivityActual = userActivities[0].data;

                            const tokenJoinLevelUpdateActivityExpected = {
                                "type": "Update",
                                "actor": {
                                    "type": "User",
                                    "id": creator.id,
                                    "name": creator.name,
                                    "company": creator.company
                                },
                                "object": {
                                    "@type": "TopicJoin",
                                    "level": topic.join.level,
                                    "token": topic.join.token.replace(topic.join.token.substr(2, 8), '********'),
                                    "topicId": topic.id,
                                    "topicTitle": topic.title
                                },
                                "origin": {
                                    "@type": "TopicJoin",
                                    "level": topic.join.level,
                                    "token": topic.join.token.replace(topic.join.token.substr(2, 8), '********'),
                                },
                                "result": [
                                    {
                                        "op": "replace",
                                        "path": "/level",
                                        "value": resBody.data.level
                                    }
                                ]
                            };

                            assert.deepEqual(tokenJoinLevelUpdateActivityActual, tokenJoinLevelUpdateActivityExpected);
                        });

                        test('Fail - 40400 - Not found - invalid token', async function () {
                            const token = TopicJoin.generateToken();

                            const resBody = (await _topicUpdateTokenJoinLevel(agentCreator, creator.id, topic.id, token, TopicJoin.LEVELS.edit, 404)).body;
                            const resBodyExpected = {
                                status: {
                                    code: 40400,
                                    message: 'Nothing found for topicId and token combination.'
                                }
                            };

                            assert.deepEqual(resBody, resBodyExpected);
                        });

                        test('Fail - 40001 - Bad request - missing required property "level"', async function () {
                            const resBody = (await _topicUpdateTokenJoinLevel(agentCreator, creator.id, topic.id, topic.join.token, null, 400)).body;
                            const resBodyExpected = {
                                status: {
                                    code: 40001,
                                    message: 'Invalid value for property "level". Possible values are read,edit,admin.'
                                }
                            };

                            assert.deepEqual(resBody, resBodyExpected);
                        });

                        test('Fail - 40100 - No permissions', async function () {
                            const resBody = (await _topicUpdateTokenJoinLevel(agentUser, user.id, topic.id, topic.join.token, null, 403)).body;
                            const resBodyExpected = {
                                status: {
                                    code: 40300,
                                    message: 'Insufficient permissions'
                                }
                            };

                            assert.deepEqual(resBody, resBodyExpected);
                        });
                    });
                });
            });

        });
    });

});
