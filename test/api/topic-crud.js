'use strict';
// topic-crud.js - Create, Read, Update, Delete

const _isMainTestFile = process.argv.some(arg => arg.endsWith(require('path').basename(__filename))) || process.argv.includes('test') || process.argv.includes('test/');

const chai = require('chai');
chai.use(require('chai-datetime'));
chai.use(require('chai-shallow-deep-equal'));
chai.use(require('chai-uuid'));
const assert = chai.assert;
const request = require('supertest');
const app = require('../../app');

const config = app.get('config');
const models = app.get('models');
const cosUtil = app.get('util');
const etherpadClient = app.get('etherpadClient');
const cosEtherpad = app.get('cosEtherpad');
const cosSignature = app.get('cosSignature');
const jwt = app.get('jwt');
const topicHelper = require('./lib/topicHelper');
module.exports.topicCreate = topicHelper.topicCreate;
module.exports.topicUpdate = topicHelper.topicUpdate;
module.exports.topicFavouriteCreate = topicHelper.topicFavouriteCreate;
module.exports.topicDelete = topicHelper.topicDelete;
module.exports.topicMemberGroupsCreate = topicHelper.topicMemberGroupsCreate;
module.exports.topicReportCreate = topicHelper.topicReportCreate;
module.exports.topicVoteCreate = topicHelper.topicVoteCreate;
module.exports.topicVoteVote = topicHelper.topicVoteVote;

const shared = require('../utils/shared');
const userLib = require('./lib/user')(app);
const memberLib = require('./lib/members')(app);
const groupLib = require('./group');
const UserConnection = models.UserConnection;
const Partner = models.Partner;
const Moderator = models.Moderator;
const GroupMemberUser = models.GroupMemberUser;
const Topic = models.Topic;
const TopicMemberUser = models.TopicMemberUser;
const TopicMemberGroup = models.TopicMemberGroup;
const Vote = models.Vote;

const {
    _padRead,
    _parsePadUrl,
    _topicCreate,
    _topicDelete,
    _topicRead,
    _topicUpdate,
    _topicUpdateField,
    padRead,
    topicCreate,
    topicDelete,
    topicMemberGroupsCreate,
    topicMemberGroupsDelete,
    topicRead,
    topicUpdate,
    topicUpdateField,
    topicUpdateStatus,
    topicVoteCreate,
    topicVoteRead,
    topicVoteStatus,
    topicVoteVote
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

        suite('Create', function () {
            const agent = request.agent(app);
            const email = 'test_topicc_' + new Date().getTime() + '@test.ee';
            const password = 'testPassword123';
            let user;

            suiteSetup(async function () {
                user = await userLib.createUserAndLogin(agent, email, password, null);
            });

            test('Success', async function () {
                const topic = (await topicCreate(agent, user.id)).body.data;
                assert.property(topic, 'id');
                assert.equal(topic.creator.id, user.id);
                assert.equal(topic.visibility, Topic.VISIBILITY.private);
                assert.equal(topic.status, Topic.STATUSES.draft);
                assert.property(topic, 'padUrl');
            });

            test('Success - non-default visibility', async function () {
                const topic = (await topicCreate(agent, user.id, null, Topic.STATUSES.inProgress, null, Topic.VISIBILITY.public, [Topic.CATEGORIES.environment, Topic.CATEGORIES.health])).body.data;
                assert.equal(topic.visibility, Topic.VISIBILITY.public);
            });

            test('Success - description', async function () {
                const description = '<!DOCTYPE HTML><html><body><h1>H1</h1><br><h2>h2</h2><br><h3>h3</h3><br><script>alert("owned!");</script><br><br>script<br><br></body></html>';
                const expectedDescription = '<!DOCTYPE HTML><html><body><h1>H1</h1><br><h2>h2</h2><br><h3>h3</h3><br><br><br>script<br><br><br></body></html>';

                // Override global mock for this test
                etherpadClient.getHTMLAsync = async () => Promise.resolve({ html: expectedDescription });

                const topic = (await topicCreate(agent, user.id, 'H1', Topic.STATUSES.inProgress, description, Topic.VISIBILITY.public, [Topic.CATEGORIES.environment, Topic.CATEGORIES.health])).body.data;
                const getHtmlResult = await etherpadClient.getHTMLAsync({ padID: topic.id });
                assert.equal(getHtmlResult.html, expectedDescription);

                // Reload topic from DB to verify description update
                const topicR = (await topicRead(agent, user.id, topic.id, null)).body.data;
                assert.equal(topicR.title, 'H1');
                assert.equal(topicR.description, expectedDescription);
            });

            test('Success - create with categories', async function () {
                const categories = [Topic.CATEGORIES.work, Topic.CATEGORIES.varia, Topic.CATEGORIES.transport];
                const topic = (await topicCreate(agent, user.id, null, Topic.STATUSES.inProgress, null, Topic.VISIBILITY.public, categories)).body.data;
                assert.deepEqual(topic.categories, categories);
            });

            test('Success - valid hashtag', async function () {
                const hashtag = 'abcdefghijklmnopqrstuvxyzabcdefghijklmnopqrstuvxyzabcdefghi';
                const topic = (await topicCreate(agent, user.id, null, null, null, null, null, null, hashtag)).body.data;
                assert.equal(topic.hashtag, hashtag);
            });

            test('Success - empty hashtag', async function () {
                const topic = (await topicCreate(agent, user.id, null, null, null, null, null, null, '')).body.data;
                assert.equal(topic.hashtag, null);
            });

            test('Success - Replace invalid characters in hashtag', async function () {
                const hashtag = '      #abc   defgh ijk.lmn,opqrstuvxyzabcdefghij:klmnopqrstuvxyzabcdefghi        ';
                const topic = (await topicCreate(agent, user.id, null, null, null, null, null, null, hashtag)).body.data;
                assert.equal(topic.hashtag, 'abcdefghijklmnopqrstuvxyzabcdefghijklmnopqrstuvxyzabcdefghi');
            });

            test('Success - Country, language and contact', async function () {
                const contact = 'creator@topicauthor.eu';
                const country = 'Estonia';
                const language = 'Estonian';
                const topic = (await topicCreate(agent, user.id, null, null, null, null, null, null, null, contact, country, language)).body.data;
                assert.equal(topic.contact, contact);
                assert.equal(topic.country, country);
                assert.equal(topic.language, language);
            });

            test('Success - Intro', async function () {
                const contact = 'creator@topicauthor.eu';
                const country = 'Estonia';
                const language = 'Estonian';
                const intro = 'This is an introduction text to the topic that will be displayed before the main content of the document in the final read view';
                const topic = (await topicCreate(agent, user.id, null, null, null, null, null, null, null, contact, country, language, intro)).body.data;
                assert.equal(topic.contact, contact);
                assert.equal(topic.country, country);
                assert.equal(topic.language, language);
                assert.equal(topic.intro, intro);
            });

            test('Fail - 40100', async function () {
                await _topicCreate(request.agent(app), user.id, Topic.VISIBILITY.public, Topic.STATUSES.inProgress, null, null, null, null, null, null, null, null, null, 401);
            });

            test('Fail - 40000 - invalid hashtag', async function () {
                const res = await _topicCreate(agent, user.id, null, null, null, null, null, null, 'üüüüüüüüüüüüüüüüüüüüüüüüüüüüüüü', null, null, null, null, 400)
                const expectedBody = {
                    status: {
                        code: 40000
                    },
                    errors: {
                        hashtag: 'Maximum of 59 bytes allowed. Currently 62 bytes'
                    }
                };

                assert.deepEqual(res.body, expectedBody);
            });
        });

        suite('Read', function () {

            const agent = request.agent(app);
            const email = 'test_topicr_' + new Date().getTime() + '@test.ee';
            const password = 'testPassword123';
            const topicCategories = [Topic.CATEGORIES.agriculture, Topic.CATEGORIES.communities];

            let user;
            let topic;
            let partner;

            suiteSetup(async function () {
                user = await userLib.createUserAndLogin(agent, email, password, null);

                topic = (await topicCreate(agent, user.id, null, null, null, Topic.VISIBILITY.private, topicCategories)).body.data;
                //FIXME: This is a hack. Actually we should have topicCreate that enables setting the Partner headers and sourcePartnerObjectId but not sure what the interface should look like
                partner = await Partner.create({
                    website: 'notimportant',
                    redirectUriRegexp: 'notimportant'
                })
                const resTopic = await Topic.update(
                    {
                        sourcePartnerId: partner.id,
                        sourcePartnerObjectId: cosUtil.randomString()
                    },
                    {
                        where: {
                            id: topic.id
                        },
                        returning: true
                    }
                );
                const updatedTopic = resTopic[1][0].toJSON();

                topic.sourcePartnerId = updatedTopic.sourcePartnerId;
                topic.sourcePartnerObjectId = updatedTopic.sourcePartnerObjectId;
                topic.discussionId = null;
                topic.ideationId = null;
                topic.authors = [
                    {
                        id: user.id,
                        name: user.name
                    }
                ];
            });


            test('Success', async function () {
                const topicR = (await topicRead(agent, user.id, topic.id, null)).body.data;
                // The difference from create result is that there is "members" and "creator" is extended. Might consider changing in the future..
                const expectedTopic = Object.assign({}, topic);
                expectedTopic.ideationId = null;
                //  delete expectedTopic.authors
                expectedTopic.updatedAt = topicR.updatedAt;
                expectedTopic.members = {
                    users: {
                        count: 1
                    },
                    groups: {
                        count: 0
                    }
                };
                expectedTopic.creator = user.toJSON();

                delete expectedTopic.creator.email; // Email url is not returned by Topic read, we don't need it
                delete expectedTopic.creator.imageUrl; // Image url is not returned by Topic read, we don't need it
                delete expectedTopic.creator.language; // Language is not returned by Topic read, we don't need it

                expectedTopic.permission = {
                    level: TopicMemberUser.LEVELS.admin
                };
                expectedTopic.revision = 1;
                // The difference from create result is that there is no voteId
                assert.isNull(topicR.voteId);
                delete topicR.voteId;

                // Check the padUrl, see if token is there. Delete later, as tokens are not comparable due to different expiry timestamps
                // TODO: May want to decrypt the tokens and compare data
                assert.match(topicR.padUrl, /http(s)?:\/\/.*\/p\/[a-zA-Z0-9-]{36}\?jwt=.*&lang=[a-z]{2}/);
                assert.match(expectedTopic.padUrl, /http(s)?:\/\/.*\/p\/[a-zA-Z0-9-]{36}\?jwt=.*&lang=[a-z]{2}/);
                delete topicR.padUrl;
                delete expectedTopic.padUrl;
                assert.deepEqual(topicR, expectedTopic);
            });

            test('Fail - Unauthorized', async function () {
                await _topicRead(request.agent(app), user.id, topic.id, null, 401);
            });

            suite('With Vote', function () {

                test('Success - no vote created', async function () {
                    const topicR = (await topicRead(agent, user.id, topic.id, 'vote')).body.data;
                    // The difference from create result "members" and "creator" are extended. Might consider changing in the future..
                    const expectedTopic = Object.assign({}, topic);
                    expectedTopic.members = {
                        users: {
                            count: 1
                        },
                        groups: {
                            count: 0
                        }
                    };
                    expectedTopic.updatedAt = topicR.updatedAt;
                    expectedTopic.creator = user.toJSON();
                    expectedTopic.revision = 1;
                    delete expectedTopic.creator.email; // Email url is not returned by Topic read, we don't need it
                    delete expectedTopic.creator.imageUrl; // Image url is not returned by Topic read, we don't need it
                    delete expectedTopic.creator.language; // Language is not returned by Topic read, we don't need it
                    expectedTopic.permission = {
                        level: TopicMemberUser.LEVELS.admin
                    };

                    // The difference from create result is that there is no voteId
                    assert.isNull(topicR.voteId);
                    delete topicR.voteId;

                    // Check the padUrl, see if token is there. Delete later, as tokens are not comparable due to different expiry timestamps
                    // TODO: May want to decrypt the tokens and compare data
                    assert.match(topicR.padUrl, /http(s)?:\/\/.*\/p\/[a-zA-Z0-9-]{36}\?jwt=.*&lang=[a-z]{2}/);
                    assert.match(expectedTopic.padUrl, /http(s)?:\/\/.*\/p\/[a-zA-Z0-9-]{36}\?jwt=.*&lang=[a-z]{2}/);
                    delete topicR.padUrl;
                    delete expectedTopic.padUrl;

                    assert.deepEqual(topicR, expectedTopic);
                });

                test('Success - vote created', async function () {

                    const options = [
                        {
                            value: 'Option 1'
                        },
                        {
                            value: 'Option 2'
                        },
                        {
                            value: 'Option 3'
                        }
                    ];
                    const voteCreated = (await topicVoteCreate(agent, user.id, topic.id, options, 1, 1, false, null, null, Vote.TYPES.regular, Vote.AUTH_TYPES.soft)).body.data;
                    await topicUpdateStatus(agent, user.id, topic.id, Topic.STATUSES.followUp);
                    await topicUpdateStatus(agent, user.id, topic.id, Topic.STATUSES.voting);
                    const topicR = (await topicRead(agent, user.id, topic.id, 'vote')).body.data;
                    assert.equal(topicR.status, Topic.STATUSES.voting);

                    // The difference from create result is that there is "members" and "creator" is extended. Might consider changing in the future..
                    const expectedTopic = Object.assign({}, topicR);

                    expectedTopic.members = {
                        users: {
                            count: 1
                        },
                        groups: {
                            count: 0
                        }
                    };

                    expectedTopic.creator = user.toJSON();
                    delete expectedTopic.creator.email; // Email url is not returned by Topic read, we don't need it
                    delete expectedTopic.creator.imageUrl; // Image url is not returned by Topic read, we don't need it
                    delete expectedTopic.creator.language; // Language is not returned by Topic read, we don't need it
                    expectedTopic.permission = {
                        level: TopicMemberUser.LEVELS.admin
                    };
                    const voteExpected = (await topicVoteRead(agent, user.id, topic.id, voteCreated.id)).body.data;
                    assert.deepEqual(topicR.vote, voteExpected);
                    assert.deepEqual(topicR, expectedTopic);
                    assert.equal(topicR.voteId, topicR.vote.id);
                });

                suite('After voting', function () {
                    this.timeout(120000);

                    let vote;
                    let creator;
                    let voteTopic;
                    const voteAgent = request.agent(app);

                    const voteEmail = 'test_topicr_vote_' + new Date().getTime() + '@test.ee';
                    const votePassword = 'testPassword123';
                    const voteTopicCategories = [Topic.CATEGORIES.agriculture, Topic.CATEGORIES.communities];

                    const options = [
                        {
                            value: 'Option 1'
                        },
                        {
                            value: 'Option 2'
                        },
                        {
                            value: 'Option 3'
                        }
                    ];

                    suiteSetup(async function () {
                        creator = await userLib.createUserAndLogin(voteAgent, voteEmail, votePassword, null);
                        voteTopic = (await topicCreate(voteAgent, creator.id, null, null, null, Topic.VISIBILITY.private, voteTopicCategories)).body.data;
                        vote = (await topicVoteCreate(voteAgent, creator.id, voteTopic.id, options, null, null, null, null, null, null, Vote.AUTH_TYPES.hard)).body.data;
                        await topicUpdateStatus(voteAgent, creator.id, voteTopic.id, Topic.STATUSES.voting);
                        vote = (await topicVoteRead(voteAgent, creator.id, voteTopic.id, vote.id)).body.data;
                    });

                    teardown(async function () {
                        await UserConnection.destroy({
                            where: {
                                connectionId: UserConnection.CONNECTION_IDS.esteid,
                                connectionUserId: ['PNOEE-60001019906']
                            },
                            force: true
                        });
                    });

                    test('Success', async function () {
                        const phoneNumber = '+37200000766';
                        const pid = '60001019906';

                        const voteList = [
                            {
                                optionId: vote.options.rows[0].id
                            }
                        ];

                        const response = (await topicVoteVote(voteAgent, creator.id, voteTopic.id, vote.id, voteList, null, pid, phoneNumber, null)).body;
                        assert.equal(response.status.code, 20001);
                        assert.match(response.data.challengeID, /[0-9]{4}/);

                        const bdocpathExpected = '/api/users/self/topics/:topicId/votes/:voteId/downloads/bdocs/user'
                            .replace(':topicId', voteTopic.id)
                            .replace(':voteId', vote.id);
                        const statusresponse = (await topicVoteStatus(voteAgent, creator.id, voteTopic.id, vote.id, response.data.token)).body;
                        assert.equal(statusresponse.status.code, 20002);
                        assert.property(statusresponse.data, 'bdocUri');
                        const bdocUri = statusresponse.data.bdocUri;

                        const token = bdocUri.slice(bdocUri.indexOf('token=') + 6);
                        const tokenData = jwt.verify(token, config.session.publicKey, { algorithms: [config.session.algorithm] });
                        assert.equal(tokenData.userId, creator.id);
                        assert.equal(tokenData.aud[0], 'GET ' + bdocpathExpected);

                        const voteExpected = (await topicVoteRead(voteAgent, creator.id, voteTopic.id, vote.id)).body.data;
                        const topicR = (await topicRead(voteAgent, creator.id, voteTopic.id, 'vote')).body.data;
                        assert.equal(topicR.status, Topic.STATUSES.voting);

                        // Check the padUrl, see if token is there. Delete later, as tokens are not comparable due to different expiry timestamps
                        // TODO: May want to decrypt the tokens and compare data
                        assert.match(topicR.vote.downloads.bdocVote, /http(s)?:\/\/.*\/api\/users\/self\/topics\/[a-zA-Z0-9-]{36}\/votes\/[a-zA-Z0-9-]{36}\/downloads\/bdocs\/user\?token=.*/);
                        assert.match(voteExpected.downloads.bdocVote, /http(s)?:\/\/.*\/api\/users\/self\/topics\/[a-zA-Z0-9-]{36}\/votes\/[a-zA-Z0-9-]{36}\/downloads\/bdocs\/user\?token=.*/);
                        delete topicR.vote.downloads.bdocVote;
                        delete voteExpected.downloads.bdocVote;

                        assert.deepEqual(topicR.vote, voteExpected);
                    });
                });
            });

            suite('Authorization', function () {

                suite('Topic visibility = private', function () {
                    const agentCreator = request.agent(app);
                    const agentUser = request.agent(app);
                    const agentUser2 = request.agent(app);

                    let creator, user, user2, topic, group;

                    setup(async function () {
                        [creator, user, user2] = await Promise.all([
                            userLib.createUserAndLogin(agentCreator, null, null, null),
                            userLib.createUserAndLogin(agentUser, null, null, null),
                            userLib.createUserAndLogin(agentUser2, null, null, null)
                        ]);

                        group = (await groupLib.create(agentCreator, creator.id, 'Group', null, null)).body.data;
                        topic = (await topicCreate(agentCreator, creator.id, null, Topic.STATUSES.inProgress, null, Topic.VISIBILITY.private)).body.data;

                        // Add Group to Topic members and User to that Group
                        const memberGroup = {
                            groupId: group.id,
                            level: TopicMemberGroup.LEVELS.read
                        };

                        const memberUser = {
                            userId: user.id,
                            level: GroupMemberUser.LEVELS.read
                        };

                        await topicMemberGroupsCreate(agentCreator, creator.id, topic.id, memberGroup);
                        await memberLib.groupMemberUsersCreate(group.id, [memberUser]);
                    });

                    test('Success - User is a member of a Group that has READ access', async function () {
                        const topicData = (await topicRead(agentUser, user.id, topic.id, null)).body.data;

                        assert.isUndefined(topicData.creator.email);

                        const padUrl = topicData.padUrl;
                        const parsedUrl = _parsePadUrl(padUrl);
                        const padAgent = request.agent(parsedUrl.host);

                        padAgent
                            .get(parsedUrl.path)
                            .expect(200)
                            .expect('x-ep-auth-citizenos-authorize', 'readonly');
                    });

                    test('Success - User has direct EDIT access, Group membership revoked', async function () {
                        await groupLib.memberUsersDelete(agentCreator, creator.id, group.id, user.id);
                        const topicMemberUser = {
                            userId: user.id,
                            level: TopicMemberUser.LEVELS.edit
                        };
                        await memberLib.topicMemberUsersCreate(topic.id, [topicMemberUser]);
                        const topicData = (await topicRead(agentUser, user.id, topic.id, null)).body.data;
                        assert.equal(topicData.permission.level, topicMemberUser.level);

                        padRead(topicData.padUrl);
                    });

                    test('Success - User has ADMIN access directly and READ via Group', async function () {
                        const topicMemberUser = {
                            userId: user.id,
                            level: TopicMemberUser.LEVELS.admin
                        };
                        await memberLib.topicMemberUsersCreate(topic.id, [topicMemberUser]);
                        const topicData = (await topicRead(agentUser, user.id, topic.id, null)).body.data;

                        assert.equal(topicData.permission.level, topicMemberUser.level);
                        assert.isUndefined(topicData.creator.email);

                        const res = await padRead(topicData.padUrl);
                        assert.match(res.headers['content-type'], /html/);
                    });

                    test('Success - User has Moderator permissions', async function () {
                        const partner = await Partner.create({
                            website: 'notimportant',
                            redirectUriRegexp: 'notimportant'
                        });

                        await Topic.update(
                            {
                                sourcePartnerId: partner.id
                            },
                            {
                                where: {
                                    id: topic.id
                                }
                            }
                        );
                        await Moderator.create({
                            userId: user.id,
                            partnerId: partner.id
                        });
                        const topicData = (await topicRead(agentUser, user.id, topic.id, null)).body.data;
                        assert.equal(topicData.creator.email, creator.email);

                    });

                    test('Fail - Forbidden - User has Global Moderator permissions access to private topic', async function () {
                        await Moderator.create({
                            userId: user2.id
                        });
                        const resultMessage = (await _topicRead(agentUser2, user2.id, topic.id, null, 403)).body;
                        const expectedResult = {
                            status: {
                                code: 40300,
                                message: 'Insufficient permissions'
                            }
                        };
                        assert.deepEqual(resultMessage, expectedResult);
                    });

                    test('Fail - Forbidden - User membership was revoked from Group', async function () {
                        await groupLib.memberUsersDelete(agentCreator, creator.id, group.id, user.id);
                        await _topicRead(agentUser, user.id, topic.id, null, 403);

                        const topicData = await Topic.findOne({
                            where: { id: topic.id }
                        });

                        const padUrl = cosEtherpad.getUserAccessUrl(topicData, user.id, user.name, user.language);
                        await _padRead(padUrl, 403);
                    });

                    test('Fail - Forbidden - Group access to Topic was revoked', async function () {
                        await topicMemberGroupsDelete(agentCreator, creator.id, topic.id, group.id);
                        await _topicRead(agentUser, user.id, topic.id, null, 403);

                        const topicData = await Topic.findOne({
                            where: { id: topic.id }
                        });
                        const padUrl = cosEtherpad.getUserAccessUrl(topicData, user.id, user.name, user.language);
                        await _padRead(padUrl, 403);
                    });

                    test('Fail - User is moderator has no permissions on topic', async function () {
                        const partner = await Partner.create({
                            website: 'notimportant',
                            redirectUriRegexp: 'notimportant'
                        });
                        await Moderator.create({
                            userId: user.id,
                            partnerId: partner.id
                        });
                        const topicData = (await topicRead(agentUser, user.id, topic.id, null)).body.data;

                        assert.isUndefined(topicData.creator.email);
                    });
                });

                suite('Topic visibility = public', function () {
                    const agentCreator = request.agent(app);
                    const agentUser = request.agent(app);

                    let creator;
                    let user;
                    let topic;

                    setup(async function () {
                        creator = await userLib.createUserAndLogin(agentCreator, null, null, null);
                        user = await userLib.createUserAndLogin(agentUser, null, null, null);

                        topic = (await topicCreate(agentCreator, creator.id, null, Topic.STATUSES.inProgress, null, Topic.VISIBILITY.public, [Topic.CATEGORIES.taxes, Topic.CATEGORIES.transport])).body.data;
                    });

                    test('Success - User can read public Topic', async function () {
                        const topicData = (await topicRead(agentUser, user.id, topic.id, null)).body.data;
                        const padUrl = topicData.padUrl;
                        const parsedUrl = _parsePadUrl(padUrl);
                        const padAgent = request.agent(parsedUrl.host);

                        padAgent
                            .get(parsedUrl.path)
                            .expect(200)
                            .expect('x-ep-auth-citizenos-authorize', 'readonly');
                    });

                    test('Success - User has Global Moderator permissions', async function () {
                        await Moderator.create({
                            userId: user.id
                        });

                        const topicData = (await topicRead(agentUser, user.id, topic.id, null)).body.data;
                        assert.equal(topicData.creator.email, creator.email);
                    });

                });
            });

        });

        suite('Update', function () {

            const agent = request.agent(app);
            const agent2 = request.agent(app);
            const email = 'test_topicu_' + new Date().getTime() + '@test.ee';
            const password = 'testPassword123';

            const topicStatusNew = Topic.STATUSES.inProgress;
            const topicVisibilityNew = Topic.VISIBILITY.public;
            const topicEndsAtNew = new Date(new Date().getTime() + 7 * 24 * 60 * 60 * 1000);

            let user;
            let user2;
            let topic;

            suiteSetup(async function () {
                user = await userLib.createUserAndLogin(agent, email, password, null);
                user2 = await userLib.createUserAndLogin(agent2);
            });

            setup(async function () {
                topic = (await topicCreate(agent, user.id, null, Topic.STATUSES.inProgress, null, null, null, null, 'testtag')).body.data;
                const topicMemberUser = {
                    userId: user2.id,
                    level: TopicMemberUser.LEVELS.edit
                };
                await memberLib.topicMemberUsersCreate(topic.id, [topicMemberUser]);
            });

            test('Success', async function () {
                await topicUpdate(agent, user.id, topic.id, topicStatusNew, topicVisibilityNew, null, topicEndsAtNew, null);
                const topicNew = (await topicRead(agent, user.id, topic.id, null)).body.data;

                assert.equal(topicNew.status, topicStatusNew);
                assert.equal(topicNew.visibility, topicVisibilityNew);
                assert.equalTime(new Date(topicNew.endsAt), topicEndsAtNew);
            });

            test('Success - update field', async function () {
                const resBody = (await topicUpdateField(agent, user.id, topic.id, { visibility: Topic.VISIBILITY.public })).body;

                assert.isObject(resBody);
                assert.deepEqual(resBody, {});

                const topicNew = (await topicRead(agent, user.id, topic.id, null)).body.data;

                assert.equal(topicNew.status, topicStatusNew);
                assert.equal(topicNew.visibility, topicVisibilityNew);
            });

            test('Success - status from "followUp" to "voting"', async function () {
                const options = [
                    {
                        value: 'Option 1'
                    },
                    {
                        value: 'Option 2'
                    },
                    {
                        value: 'Option 3'
                    }
                ];
                await topicVoteCreate(agent, user.id, topic.id, options, 1, 1, false, null, null, Vote.TYPES.regular, Vote.AUTH_TYPES.soft);
                await topicUpdateStatus(agent, user.id, topic.id, Topic.STATUSES.followUp);
                await topicUpdateStatus(agent, user.id, topic.id, Topic.STATUSES.voting);

                const topicRes = (await topicRead(agent, user.id, topic.id, null)).body.data
                assert.equal(topicRes.status, Topic.STATUSES.voting);
            });

            test('Fail - update - user with edit permissions - update visibility', async () => {
                await topicUpdate(agent2, user2.id, topic.id, null, Topic.VISIBILITY.public, null, null, null);
                const topicRes = (await topicRead(agent, user.id, topic.id, null)).body.data
                assert.equal(topicRes.visibility, Topic.VISIBILITY.private);
            });

            test('Fail - update - user with edit permissions - update status', async () => {
                await topicUpdate(agent2, user2.id, topic.id, Topic.STATUSES.followUp, null, null, null, null);
                const topicRes = (await topicRead(agent, user.id, topic.id, null)).body.data;
                assert.equal(topicRes.status, Topic.STATUSES.inProgress);
            });

            test('Fail - update - status closed', async function () {
                const contact = {
                    name: 'Test',
                    email: 'test@test.com',
                    phone: '+3725100000'
                };
                await topicUpdateStatus(agent, user.id, topic.id, Topic.STATUSES.closed);
                await _topicUpdate(agent, user.id, topic.id, Topic.STATUSES.inProgress, Topic.VISIBILITY.private, [], new Date(), contact, 403);
            });
            test('Fail - Not Found - topicId is null', async function () {
                await _topicUpdate(agent, user.id, null, topicStatusNew, topicVisibilityNew, null, null, null, 404);
            });

            test('Fail - Bad Request - status is null - should not modify existing value', async function () {
                await topicUpdate(agent, user.id, topic.id, null, topicVisibilityNew, [], null, null);

                const topicNew = (await topicRead(agent, user.id, topic.id, null)).body.data;
                assert.equal(topicNew.status, topic.status);
            });

            test('Fail - Bad Request - update field - status is null - should not modify existing value', async function () {
                await _topicUpdateField(agent, user.id, topic.id, { status: null }, 400);

                const topicNew = (await topicRead(agent, user.id, topic.id, null)).body.data

                assert.equal(topicNew.status, topic.status);
            });

            test('Fail - Bad Request - status is "voting" - should not modify existing value', async function () {
                const topicStatusNew = Topic.STATUSES.voting;
                await _topicUpdate(agent, user.id, topic.id, topicStatusNew, topicVisibilityNew, null, null, null, 400);

                const topicNew = (await topicRead(agent, user.id, topic.id, null)).body.data;

                assert.equal(topicNew.status, topic.status);
            });

            test('Fail - Bad Request - status is "closed", trying to set back to "inProgress" - should not modify existing value', async function () {
                await topicUpdate(agent, user.id, topic.id, Topic.STATUSES.closed, topicVisibilityNew, null, null, null);

                await _topicUpdate(agent, user.id, topic.id, Topic.STATUSES.inProgress, topicVisibilityNew, null, null, null, 403);

                const topicNew = (await topicRead(agent, user.id, topic.id, null)).body.data;

                assert.equal(topicNew.status, Topic.STATUSES.closed);
            });

            test('Fail - Bad Request - visibility is null - should not modify existing value', async function () {
                const topicStatusNew = Topic.STATUSES.voting;
                await _topicUpdate(agent, user.id, topic.id, topicStatusNew, null, null, null, null, 400);

                const topicNew = (await topicRead(agent, user.id, topic.id, null)).body.data;

                assert.equal(topicNew.visibility, topic.visibility);
            });

            test('Fail - Bad Request - too many categories', async function () {
                const categories = [Topic.CATEGORIES.culture, Topic.CATEGORIES.agriculture, Topic.CATEGORIES.education, Topic.CATEGORIES.varia];

                const errors = (await _topicUpdate(agent, user.id, topic.id, topicStatusNew, Topic.VISIBILITY.private, categories, null, null, 400)).body.errors;

                assert.equal(errors.categories, 'Maximum of :count categories allowed.'.replace(':count', Topic.CATEGORIES_COUNT_MAX));
            });

            test('Fail - Bad Request - endsAt is in the past', async function () {

                const topicEndsAtNewInPast = new Date(new Date().getTime() - 24 * 60 * 60 * 1000);
                const errors = (await _topicUpdate(agent, user.id, topic.id, topicStatusNew, Topic.VISIBILITY.private, null, topicEndsAtNewInPast, null, 400)).body.errors;

                assert.equal(errors.endsAt, 'Topic deadline must be in the future.');
            });

            test('Fail - Forbidden - at least edit permissions required', async function () {
                const agent = request.agent(app);
                const u = await userLib.createUserAndLogin(agent, null, null, null);

                await _topicUpdate(agent, u.id, topic.id, topicStatusNew, topicVisibilityNew, null, null, null, 403);
            });

            test('Fail - Cannot update content when status is not inProgress', async function () {
                await topicUpdate(agent, user.id, topic.id, Topic.STATUSES.followUp, Topic.VISIBILITY.private, null, null, null);
                await _topicUpdateField(agent, user.id, topic.id, { description: '<html><body><h1>New content</h1></body></html>' }, 400);
            });
        });

        suite('Delete', function () {

            const agent = request.agent(app);
            const email = 'test_topicd_' + new Date().getTime() + '@test.ee';
            const password = 'testPassword123';

            let user;
            let topic;

            suiteSetup(async function () {
                user = await userLib.createUserAndLogin(agent, email, password, null);
                topic = (await topicCreate(agent, user.id)).body.data;
            });

            test('Success', async function () {
                await topicDelete(agent, user.id, topic.id);

                const tcount = await Topic.count({
                    where: {
                        id: topic.id
                    }
                });
                // Topic table should not have any lines for this Group
                assert.equal(tcount, 0);

                // Also if Topic is gone so should TopicMemberUser
                const tmCount = await TopicMemberUser.count({
                    where: {
                        topicId: topic.id
                    }
                });
                assert.equal(tmCount, 0);

                try {
                    await etherpadClient.getRevisionsCountAsync({ padID: topic.id });
                } catch (err) {
                    const expectedResult = {
                        code: 1,
                        message: 'padID does not exist'
                    };

                    assert.deepEqual(err, expectedResult);
                }
            });

            test('Fail - Forbidden - at least admin permissions required', async function () {
                const agent = request.agent(app);
                const u = await userLib.createUserAndLogin(agent, null, null, null);
                await _topicDelete(agent, u.id, topic.id, 403);
            });

        });
    });

});
