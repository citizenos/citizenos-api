'use strict';
// topic-public.js - Public unauthenticated topic endpoints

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
const db = models.sequelize;
const cosUtil = app.get('util');
const cosEtherpad = app.get('cosEtherpad');
const cosSignature = app.get('cosSignature');
const jwt = app.get('jwt');
const cosJwt = app.get('cosJwt');
const moment = app.get('moment');
const uuid = app.get('uuid');
const shared = require('../utils/shared');
const userLib = require('./lib/user')(app);
const memberLib = require('./lib/members')(app);
const discussionLib = require('./discussion');
const ideationLib = require('./ideation');
const Topic = models.Topic;
const TopicMemberUser = models.TopicMemberUser;
const Vote = models.Vote;
const Comment = models.Comment;
const Idea = models.Idea;

const topicHelper = require('./lib/topicHelper');
const {
    _duplicateTopic,
    _topicEventCreate,
    _topicEventCreateUnauth,
    _topicMentionListTestUnauth,
    _topicMentionListUnauth,
    _topicVoteDownloadBdocFinalUnauth,
    _topicVoteDownloadBdocUserUnauth,
    _topicVoteReadUnauth,
    _topicVoteSignUnauth,
    _topicVoteStatusUnauth,
    duplicateTopic,
    topicCreate,
    topicDelete,
    topicEventCreate,
    topicEventCreateUnauth,
    topicEventDelete,
    topicEventList,
    topicEventUpdate,
    topicFavouriteCreate,
    topicFavouriteDelete,
    topicMentionListTestUnauth,
    topicMentionListUnauth,
    topicRead,
    topicReadUnauth,
    topicUpdateStatus,
    topicVoteCreate,
    topicVoteRead,
    topicVoteReadUnauth,
    topicVoteVote,
    topicsListUnauth
} = topicHelper;

if (_isMainTestFile) suite('Topics', function () {
    let originalSyncTopicWithPad;
    let originalCreateTopic;
    let originalDeleteTopic;
    let originalCreateVoteFiles;

    suiteSetup(async function () {
        if (process.env.TEST_MOCK_ETHERPAD !== 'false') {
            originalSyncTopicWithPad = cosEtherpad.syncTopicWithPad;
            cosEtherpad.syncTopicWithPad = async function (topicId) {
                const topic = await Topic.findOne({ where: { id: topicId } });
                if (!topic.description) {
                    topic.description = 'Public topic description';
                    await topic.save();
                }
                return topic;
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
        }

        return shared.syncDb();
    });

    suiteTeardown(function () {
        if (process.env.TEST_MOCK_ETHERPAD !== 'false') {
            cosEtherpad.syncTopicWithPad = originalSyncTopicWithPad;
            cosEtherpad.createTopic = originalCreateTopic;
            cosEtherpad.deleteTopic = originalDeleteTopic;
            cosSignature.createVoteFiles = originalCreateVoteFiles;
        }
    });

    suite('Read', function () {
        const creatorAgent = request.agent(app);

        let creator;

        let topic;

        suiteSetup(async function () {
            creator = await userLib.createUserAndLogin(creatorAgent, null, null, null);
        });

        setup(async function () {
            topic = (await topicCreate(creatorAgent, creator.id, null, Topic.STATUSES.inProgress, null, Topic.VISIBILITY.public, [Topic.CATEGORIES.agriculture, Topic.CATEGORIES.business])).body.data;
        });

        test('Success', async function () {
            const topicR = (await topicRead(creatorAgent, creator.id, topic.id, null)).body;
            const topicRUnauth = (await topicReadUnauth(request.agent(app), topic.id, null)).body;

            // The only difference between auth and unauth is the permission, thus modify it in expected response.
            topicR.data.permission.level = TopicMemberUser.LEVELS.none;
            assert.notProperty(topicR.data, 'events');

            delete topicR.data.join; // Unauth read of Topic should not give out TopicJoin info!
            delete topicR.data.favourite; // Unauth read of Topic should not give out favourite tag value!

            // Also, padUrl will not have authorization token
            topicR.data.padUrl = topicR.data.padUrl.split('?')[0];

            assert.deepEqual(topicRUnauth, topicR);
        });

        suite('Include', function () {
            test('Success - vote', async function () {
                const options = [
                    {
                        value: 'YES'
                    },
                    {
                        value: 'NO'
                    }
                ];
                await topicVoteCreate(creatorAgent, creator.id, topic.id, options, 1, 1, false, null, null, Vote.TYPES.regular, Vote.AUTH_TYPES.soft);
                const topicR = (await topicRead(creatorAgent, creator.id, topic.id, 'vote')).body;
                const topicRUnauth = (await topicReadUnauth(request.agent(app), topic.id, ['vote'])).body;
                // The only difference between auth and unauth is the permission, thus modify it in expected response.
                topicR.data.permission.level = TopicMemberUser.LEVELS.none;

                delete topicR.data.join; // Unauth read of Topic should not give out TopicJoin info!
                delete topicR.data.favourite; // Unauth read of Topic should not give out favourite tag value!

                // Also, padUrl will not have authorization token
                topicR.data.padUrl = topicR.data.padUrl.split('?')[0];

                const vote = topicR.data.vote;

                assert.property(vote, 'options');
                assert.property(vote.options, 'count');
                assert.property(vote.options, 'rows');

                vote.options.rows.forEach(function (option) {
                    assert.property(option, 'id');
                    assert.property(option, 'value');
                });

                assert.deepEqual(topicRUnauth, topicR);
            });

            test('Success - events', async function () {
                await topicUpdateStatus(creatorAgent, creator.id, topic.id, Topic.STATUSES.followUp);
                const topicR = (await topicRead(creatorAgent, creator.id, topic.id, 'event')).body;
                const topicRUnauth = (await topicReadUnauth(request.agent(app), topic.id, ['event'])).body;

                assert.equal(topicR.data.status, Topic.STATUSES.followUp);
                // The only difference between auth and unauth is the permission, thus modify it in expected response.
                topicR.data.permission.level = TopicMemberUser.LEVELS.none;

                delete topicR.data.join; // Unauth read of Topic should not give out TopicJoin info!
                delete topicR.data.favourite; // Unauth read of Topic should not give out favourite tag value!

                // Also, padUrl will not have authorization token
                topicR.data.padUrl = topicR.data.padUrl.split('?')[0];

                const events = topicR.data.events;

                assert.property(events, 'count');
                assert.equal(events.count, 0);

                assert.deepEqual(topicRUnauth, topicR);
            });
        });

        test('Success - all', async function () {
            const options = [
                {
                    value: 'YES'
                },
                {
                    value: 'NO'
                }
            ];
            await topicVoteCreate(creatorAgent, creator.id, topic.id, options, 1, 1, false, null, null, Vote.TYPES.regular, Vote.AUTH_TYPES.soft);
            await topicUpdateStatus(creatorAgent, creator.id, topic.id, Topic.STATUSES.followUp);
            let topicR = (await topicRead(creatorAgent, creator.id, topic.id, ['vote', 'event'])).body;
            let topicRUnauth = (await topicReadUnauth(request.agent(app), topic.id, ['vote', 'event'])).body;

            assert.equal(topicR.data.status, Topic.STATUSES.followUp);
            // The only difference between auth and unauth is the permission, thus modify it in expected response.
            topicR.data.permission.level = TopicMemberUser.LEVELS.none;

            delete topicR.data.join; // Unauth read of Topic should not give out TopicJoin info!
            delete topicR.data.favourite; // Unauth read of Topic should not give out favourite tag value!

            // Also, padUrl will not have authorization token
            topicR.data.padUrl = topicR.data.padUrl.split('?')[0];

            const events = topicR.data.events;

            assert.property(events, 'count');
            assert.equal(events.count, 0);

            const vote = topicR.data.vote;

            assert.property(vote, 'options');
            assert.property(vote.options, 'count');
            assert.property(vote.options, 'rows');

            vote.options.rows.forEach(function (option) {
                assert.property(option, 'id');
                assert.property(option, 'value');
            });

            assert.deepEqual(topicRUnauth, topicR);
        });

    });

    suite('List', function () {
        const creatorAgent = request.agent(app);
        const userAgent = request.agent(app);

        let creator;
        let topic;

        suiteSetup(async function () {
            creator = await userLib.createUserAndLogin(creatorAgent, null, null, null);
        });

        setup(async function () {
            topic = (await topicCreate(creatorAgent, creator.id, null, Topic.STATUSES.inProgress, null, Topic.VISIBILITY.public, [Topic.CATEGORIES.environment, Topic.CATEGORIES.health])).body.data;
            // Set "title" to Topic, otherwise there will be no results because of the "title NOT NULL" in the query
            return Topic.update(
                {
                    title: 'TEST PUBLIC'
                },
                {
                    where: {
                        id: topic.id
                    }
                }
            );
        });

        test('Success - non-authenticated User - show "public" Topics', async function () {
            const data = (await topicsListUnauth(userAgent, null, null, null, null, null, null, null)).body.data;
            assert.property(data, 'countTotal');

            const listOfTopics = data.rows;

            assert.equal(data.count, listOfTopics.length);

            assert(listOfTopics.length > 0);
            assert(listOfTopics.length <= 26); // No limit, means default limit == 25

            listOfTopics.forEach(function (topic) {
                assert.equal(topic.visibility, Topic.VISIBILITY.public);
                assert.notProperty(topic, 'events');
            });
        });

        test('Success - non-authenticated User - limit and offset fallback', async function () {
            const data = (await topicsListUnauth(userAgent, null, null, null, 'sfsf', 'dsasdas', null, null)).body.data;
            assert.property(data, 'countTotal');

            const listOfTopics = data.rows;

            assert.equal(data.count, listOfTopics.length);

            assert(listOfTopics.length > 0);
            assert(listOfTopics.length <= 26); // No limit, means default limit == 25

            listOfTopics.forEach(function (topic) {
                assert.equal(topic.visibility, Topic.VISIBILITY.public);
                assert.notProperty(topic, 'events');
            });
        });

        test('Success - non-authenticated User - show "public" Topics in categories', async function () {
            const data = (await topicsListUnauth(userAgent, null, [Topic.CATEGORIES.environment], null, null, null, null, null)).body.data;
            assert.property(data, 'countTotal');

            const listOfTopics = data.rows;

            assert.equal(data.count, listOfTopics.length);

            assert(listOfTopics.length > 0);
            assert(listOfTopics.length <= 26); // No limit, means default limit == 25

            listOfTopics.forEach(function (topic) {
                assert.equal(topic.visibility, Topic.VISIBILITY.public);
                assert.include(topic.categories, Topic.CATEGORIES.environment);
            });

            const data2 = (await topicsListUnauth(userAgent, null, [Topic.CATEGORIES.environment, Topic.CATEGORIES.health], null, null, null, null, null)).body.data;

            assert.property(data2, 'countTotal');

            const topicList2 = data2.rows;

            assert.equal(topicList2.length, listOfTopics.length);

            assert(topicList2.length > 0);
            assert(topicList2.length <= 26); // No limit, means default limit == 25

            listOfTopics.forEach(function (topic) {
                assert.equal(topic.visibility, Topic.VISIBILITY.public);
                assert.include(topic.categories, Topic.CATEGORIES.environment);
                assert.include(topic.categories, Topic.CATEGORIES.health);
            });

            const data3 = (await topicsListUnauth(userAgent, null, [Topic.CATEGORIES.work], null, null, null, null, null)).body.data;
            assert.property(data3, 'countTotal');

            const topicList3 = data3.rows;

            assert.equal(data3.count, topicList3.length);

            assert(topicList3.length === 0);
        });

        test('Success - non-authenticated User - show "public" Topics with status', async function () {
            const data = (await topicsListUnauth(userAgent, Topic.STATUSES.inProgress, null, null, null, null, null, null)).body.data;

            assert.property(data, 'countTotal');

            const listOfTopics = data.rows;

            assert.equal(data.count, listOfTopics.length);

            assert(listOfTopics.length > 0);
            assert(listOfTopics.length <= 26); // No limit, means default limit == 26

            listOfTopics.forEach((topic) => {
                assert.equal(topic.visibility, Topic.VISIBILITY.public);
            });

            const data2 = (await topicsListUnauth(userAgent, Topic.STATUSES.voting, null, null, null, null, null, null)).body.data;
            assert.property(data2, 'countTotal');

            const topicList2 = data2.rows;
            topicList2.forEach((topic) => {
                assert.equal(topic.visibility, Topic.VISIBILITY.public);
                assert.equal(topic.status, Topic.STATUSES.voting);
            })
        });

        test('Success - non-authenticated User - don\'t show deleted "public" Topics', async function () {

            const deletedTopic = (await topicCreate(creatorAgent, creator.id, null, Topic.STATUSES.inProgress, null, Topic.VISIBILITY.public, [Topic.CATEGORIES.environment, Topic.CATEGORIES.health])).body.data;
            // Set "title" to Topic, otherwise there will be no results because of the "title NOT NULL" in the query
            await Topic.update(
                {
                    title: 'TEST PUBLIC DELETE'
                },
                {
                    where: {
                        id: deletedTopic.id
                    }
                }
            );
            await topicDelete(creatorAgent, creator.id, deletedTopic.id);

            const topicListRes = (await topicsListUnauth(userAgent, Topic.STATUSES.inProgress, null, null, null, null, null, null)).body.data;

            assert.property(topicListRes, 'countTotal');

            const listOfTopics = topicListRes.rows;

            assert.equal(topicListRes.count, listOfTopics.length);

            assert(listOfTopics.length > 0);
            assert(listOfTopics.length <= 26); // No limit, means default limit == 25

            listOfTopics.forEach(function (resTopic) {
                assert.notEqual(deletedTopic.id, resTopic.id);
            });

        });

        test('Success - non-authenticated User - show "public" Topics with sourcePartnerId', async function () {
            const now = moment().format();
            const partnerId = uuid.v4();
            await db
                .query(
                    `
                    INSERT INTO
                    "Partners" (id, website, "redirectUriRegexp", "createdAt", "updatedAt")
                        SELECT
                        :partnerId,
                        :website,
                        :partnerRegEx,
                        :updatedAt,
                        :createdAt
                        WHERE NOT EXISTS (
                            SELECT 1
                            FROM "Partners"
                            WHERE id = :partnerId
                        );
                    `,
                    {
                        replacements: {
                            partnerId: partnerId,
                            website: 'http://www.partner.com',
                            partnerRegEx: '^http(s)?://([^.]*.)?partner.com(:[0-9]{2,5})?/.*',
                            createdAt: now,
                            updatedAt: now
                        },
                        type: db.QueryTypes.INSERT,
                        raw: true
                    }
                );

            const partnerTopic = (await topicCreate(creatorAgent, creator.id, null, Topic.STATUSES.inProgress, null, Topic.VISIBILITY.public, [Topic.CATEGORIES.environment, Topic.CATEGORIES.health])).body.data;

            // Set "title" to Topic, otherwise there will be no results because of the "title NOT NULL" in the query
            await Topic.update(
                {
                    title: 'TEST PUBLIC PARTNER',
                    sourcePartnerId: partnerId
                },
                {
                    where: {
                        id: partnerTopic.id
                    }
                }
            );
            const data = (await topicsListUnauth(userAgent, null, null, null, null, null, partnerId, null)).body.data;

            assert.property(data, 'countTotal');

            const listOfTopics = data.rows;
            assert.equal(data.count, listOfTopics.length);
            assert.equal(listOfTopics.length, 1);
            listOfTopics.forEach(function (topic) {
                assert.property(topic, 'sourcePartnerId');
                assert.equal(topic.sourcePartnerId, partnerId);
            });
        });

        suite('Include', function () {
            const creatorAgent = request.agent(app);
            const userAgent = request.agent(app);

            let creator;
            let topic;

            const options = [
                {
                    value: 'YES'
                },
                {
                    value: 'NO'
                }
            ];

            suiteSetup(async function () {
                creator = await userLib.createUserAndLogin(creatorAgent, null, null, null);
            });

            setup(async function () {
                topic = (await topicCreate(creatorAgent, creator.id, null, null, null, Topic.VISIBILITY.public)).body.data;
                await Topic.update(
                    {
                        title: 'TEST PUBLIC'
                    },
                    {
                        where: {
                            id: topic.id
                        }
                    }
                );
                const vote = (await topicVoteCreate(creatorAgent, creator.id, topic.id, options, 1, 1, false, null, null, Vote.TYPES.regular, null)).body.data;
                await topicUpdateStatus(creatorAgent, creator.id, topic.id, Topic.STATUSES.voting);
                const voteRead = (await topicVoteRead(creatorAgent, creator.id, topic.id, vote.id)).body.data;
                const voteReadUnauth = (await topicVoteReadUnauth(userAgent, topic.id, vote.id)).body.data;

                // For consistency, the logged in authenticated and unauthenticated should give same result
                assert.deepEqual(voteReadUnauth, voteRead);
            });

            test('Success - non-authenticated User - show "public" Topics include vote', async function () {
                const data = (await topicsListUnauth(userAgent, null, null, null, null, null, null, 'vote')).body.data;
                assert.property(data, 'countTotal');
                assert.isNumber(data.countTotal);
                const listOfTopics = data.rows;

                assert.equal(data.count, listOfTopics.length);

                assert(listOfTopics.length > 0);
                assert(listOfTopics.length <= 26); // No limit, means default limit == 25
                listOfTopics.forEach(async function (topicItem) {
                    assert.equal(topicItem.visibility, Topic.VISIBILITY.public);
                    if (topicItem.status === Topic.STATUSES.voting) {
                        const vote = topicItem.vote;
                        /// Compare that result from vote read is same as in included vote property
                        const voteRead = (await topicVoteRead(creatorAgent, creator.id, topicItem.id, vote.id)).body.data;
                        assert.deepEqual(vote, voteRead);
                    }
                });
            });

            test('Success - non-authenticated User - show "public" Topics include events', async function () {
                await topicUpdateStatus(creatorAgent, creator.id, topic.id, Topic.STATUSES.followUp);

                const data = (await topicsListUnauth(userAgent, null, null, null, null, null, null, 'event')).body.data;

                assert.property(data, 'countTotal');
                assert.isNumber(data.countTotal);
                const listOfTopics = data.rows;

                assert.equal(data.count, listOfTopics.length);

                assert(listOfTopics.length > 0);
                assert(listOfTopics.length <= 26); // No limit, means default limit == 25
                listOfTopics.forEach(function (topicItem) {
                    assert.equal(topicItem.visibility, Topic.VISIBILITY.public);
                    if (topicItem.status === Topic.STATUSES.followUp) {
                        assert.property(topicItem, 'events');
                        assert.equal(topicItem.events.count, 0);
                    }
                });
            });

            test('Success - non-authenticated User - show "public" Topics include all', async function () {
                await topicUpdateStatus(creatorAgent, creator.id, topic.id, Topic.STATUSES.followUp);

                const data = (await topicsListUnauth(userAgent, null, null, null, null, null, null, ['event', 'vote'])).body.data;

                assert.property(data, 'countTotal');
                assert.isNumber(data.countTotal);
                const listOfTopics = data.rows;

                assert.equal(data.count, listOfTopics.length);

                assert(listOfTopics.length > 0);
                assert(listOfTopics.length <= 26); // No limit, means default limit == 25
                listOfTopics.forEach(async function (topicItem) {
                    assert.equal(topicItem.visibility, Topic.VISIBILITY.public);
                    assert.property(topicItem, 'events');
                    if (topicItem.status === Topic.STATUSES.followUp) {
                        assert.property(topicItem, 'vote');
                        assert.equal(topicItem.events.count, 0);
                    } else if (topicItem.status === Topic.STATUSES.voting) {
                        const vote = topicItem.vote;
                        /// Compare that result from vote read is same as in included vote property
                        const voteRead = (await topicVoteRead(creatorAgent, creator.id, topicItem.id, vote.id)).body.data;
                        assert.deepEqual(vote, voteRead);
                    }
                });
            });

            test('Success - phase counters accurate with comma-separated include=vote,event', async function () {
                const voter1Agent = request.agent(app);
                const voter2Agent = request.agent(app);
                const voter1 = await userLib.createUserAndLogin(voter1Agent, null, null, null);
                const voter2 = await userLib.createUserAndLogin(voter2Agent, null, null, null);

                // 1. inProgress topic with 2 discussion comments and stale DB commentCount=0
                const discTopic = (await topicCreate(creatorAgent, creator.id, null, Topic.STATUSES.ideation, null, Topic.VISIBILITY.public)).body.data;
                await Topic.update({ title: 'Counter Disc Public' }, { where: { id: discTopic.id } });
                const discussion = (await discussionLib.discussionCreate(creatorAgent, creator.id, discTopic.id, 'Question?')).body.data;
                await topicUpdateStatus(creatorAgent, creator.id, discTopic.id, Topic.STATUSES.inProgress);
                await discussionLib.topicCommentCreate(creatorAgent, creator.id, discTopic.id, discussion.id, null, null, Comment.TYPES.pro, 'S1', 'T1');
                await discussionLib.topicCommentCreate(creatorAgent, creator.id, discTopic.id, discussion.id, null, null, Comment.TYPES.con, 'S2', 'T2');
                await Topic.update({ commentCount: 0 }, { where: { id: discTopic.id } });

                // 2. ideation topic with 2 published, 1 draft, 1 soft-deleted idea
                const ideaTopic = (await topicCreate(creatorAgent, creator.id, null, Topic.STATUSES.draft, null, Topic.VISIBILITY.public)).body.data;
                await Topic.update({ title: 'Counter Idea Public' }, { where: { id: ideaTopic.id } });
                const ideation = (await ideationLib.ideationCreate(creatorAgent, creator.id, ideaTopic.id, 'Ideas?')).body.data;
                await topicUpdateStatus(creatorAgent, creator.id, ideaTopic.id, Topic.STATUSES.ideation);
                await Idea.create({ ideationId: ideation.id, authorId: creator.id, statement: 'Pub 1', description: 'D1', status: 'published' });
                await Idea.create({ ideationId: ideation.id, authorId: creator.id, statement: 'Pub 2', description: 'D2', status: 'published' });
                await Idea.create({ ideationId: ideation.id, authorId: creator.id, statement: 'Draft 1', description: 'D3', status: 'draft' });
                const deletedIdea = await Idea.create({ ideationId: ideation.id, authorId: creator.id, statement: 'Del 1', description: 'D4', status: 'published' });
                await deletedIdea.destroy();

                // 3. voting topics with 2, 1, and 0 voters respectively
                const makeVotingTopic = async (title) => {
                    const t = (await topicCreate(creatorAgent, creator.id, null, Topic.STATUSES.inProgress, null, Topic.VISIBILITY.public)).body.data;
                    await Topic.update({ title }, { where: { id: t.id } });
                    const v = (await topicVoteCreate(creatorAgent, creator.id, t.id, options, 1, 1, false, null, null, Vote.TYPES.regular, Vote.AUTH_TYPES.soft)).body.data;
                    await topicUpdateStatus(creatorAgent, creator.id, t.id, Topic.STATUSES.voting);
                    return { topic: t, vote: v };
                };
                const vote2 = await makeVotingTopic('Counter Vote2 Public');
                const vote1 = await makeVotingTopic('Counter Vote1 Public');
                const vote0 = await makeVotingTopic('Counter Vote0 Public');
                await topicVoteVote(voter1Agent, voter1.id, vote2.topic.id, vote2.vote.id, [{ optionId: vote2.vote.options.rows[0].id }]);
                await topicVoteVote(voter2Agent, voter2.id, vote2.topic.id, vote2.vote.id, [{ optionId: vote2.vote.options.rows[1].id }]);
                await topicVoteVote(voter1Agent, voter1.id, vote1.topic.id, vote1.vote.id, [{ optionId: vote1.vote.options.rows[0].id }]);

                // 4. followUp topic with 2 active events and 1 deleted event
                const followTopic = (await topicCreate(creatorAgent, creator.id, null, Topic.STATUSES.inProgress, null, Topic.VISIBILITY.public)).body.data;
                await Topic.update({ title: 'Counter Follow Public' }, { where: { id: followTopic.id } });
                await topicUpdateStatus(creatorAgent, creator.id, followTopic.id, Topic.STATUSES.followUp);
                await topicEventCreate(creatorAgent, creator.id, followTopic.id, 'Event 1', 'Body 1');
                await topicEventCreate(creatorAgent, creator.id, followTopic.id, 'Event 2', 'Body 2');
                const evToDel = (await topicEventCreate(creatorAgent, creator.id, followTopic.id, 'Event 3', 'Body 3')).body.data;
                await topicEventDelete(creatorAgent, creator.id, followTopic.id, evToDel.id);

                const res = await topicsListUnauth(userAgent, null, null, 200, 0, null, null, 'vote,event');
                const byId = new Map(res.body.data.rows.map((r) => [r.id, r]));

                assert.strictEqual(byId.get(discTopic.id).comments.count, 2);
                assert.strictEqual(byId.get(ideaTopic.id).ideation.ideas.count, 2);
                assert.strictEqual(byId.get(vote2.topic.id).vote.votersCount, 2);
                assert.strictEqual(byId.get(vote1.topic.id).vote.votersCount, 1);
                assert.strictEqual(byId.get(vote0.topic.id).vote.votersCount, 0);
                assert.strictEqual(byId.get(followTopic.id).events.count, 2);

                // Without include=event, events property must remain omitted
                const resNoInc = await topicsListUnauth(userAgent, null, null, 200, 0, null, null, null);
                const followNoInc = resNoInc.body.data.rows.find((r) => r.id === followTopic.id);
                assert.notProperty(followNoInc, 'events');
            });

        });

    });

    suite('Votes', function () {

        suite('Read', function () {

            const creatorAgent = request.agent(app);
            const userAgent = request.agent(app);

            let creator;

            suiteSetup(async function () {
                creator = await userLib.createUserAndLogin(creatorAgent, null, null, null);
            });

            test('Success', async function () {
                const topic = (await topicCreate(creatorAgent, creator.id, null, Topic.STATUSES.inProgress, null, Topic.VISIBILITY.public)).body.data;

                const options = [
                    {
                        value: 'YES'
                    },
                    {
                        value: 'NO'
                    }
                ];

                const vote = (await topicVoteCreate(creatorAgent, creator.id, topic.id, options, 1, 1, false, null, null, Vote.TYPES.regular, null)).body.data;
                const voteRead = (await topicVoteRead(creatorAgent, creator.id, topic.id, vote.id)).body.data;
                const voteReadUnauth = (await topicVoteReadUnauth(userAgent, topic.id, vote.id)).body.data;

                // For consistency, the logged in authenticated and unauthenticated should give same result
                assert.deepEqual(voteReadUnauth, voteRead);
            });

            test('Fail - 404 - trying to fetch Vote of non-public Topic', async function () {
                const topic = (await topicCreate(creatorAgent, creator.id, null, Topic.STATUSES.inProgress, null, Topic.VISIBILITY.private)).body.data;

                const options = [
                    {
                        value: 'YES'
                    },
                    {
                        value: 'NO'
                    }
                ];

                const vote = (await topicVoteCreate(creatorAgent, creator.id, topic.id, options, 1, 1, false, null, null, Vote.TYPES.regular, null)).body.data;

                await _topicVoteReadUnauth(userAgent, topic.id, vote.id, 404);
            });

        });

        suite('Vote', function () {

            suite('authType === hard', function () {

                suite('Sign', function () {

                    test('Fail - Unauthorized - JWT token expired', async function () {
                        const token = jwt.sign({
                            id: 'notimportantinthistest',
                            scope: 'all'
                        }, config.session.privateKey, {
                            expiresIn: '.1ms',
                            algorithm: config.session.algorithm
                        });
                        const resBody = (await _topicVoteSignUnauth(request.agent(app), '5f471e25-b2b2-4e87-bfc9-6f96c9ac1866', '5f471e25-b2b2-4e87-bfc9-6f96c9ac1866', [], 'notimportant', 'notimportant', token, 401)).body;

                        const expectedResponse = {
                            status: {
                                code: 40100,
                                message: 'JWT token has expired'
                            }
                        };
                        assert.deepEqual(resBody, expectedResponse);
                    });

                });

                suite('Status', function () {

                    test('Fail - Unauthorized - JWT token expired', async function () {
                        const token = jwt.sign({
                            id: 'notimportantinthistest',
                            scope: 'all'
                        }, config.session.privateKey, {
                            expiresIn: '.1ms',
                            algorithm: config.session.algorithm
                        });
                        const resBody = (await _topicVoteStatusUnauth(request.agent(app), '5f471e25-b2b2-4e87-bfc9-6f96c9ac1866', '5f471e25-b2b2-4e87-bfc9-6f96c9ac1866', token, 401)).body;

                        const expectedResponse = {
                            status: {
                                code: 40100,
                                message: 'JWT token has expired'
                            }
                        };
                        assert.deepEqual(resBody, expectedResponse);
                    });

                });

                suite('Downloads', function () {

                    suite('Final', function () {

                        test('Fail - Unauthorized - JWT token expired', async function () {
                            const token = jwt.sign({ path: '/not/important' }, config.session.privateKey, {
                                expiresIn: '.1ms',
                                algorithm: config.session.algorithm
                            });
                            const resBody = (await _topicVoteDownloadBdocFinalUnauth(request.agent(app), '5f471e25-b2b2-4e87-bfc9-6f96c9ac1866', '5f471e25-b2b2-4e87-bfc9-6f96c9ac1866', token, 401)).body
                            const expectedResponse = {
                                status: {
                                    code: 40100,
                                    message: 'JWT token has expired'
                                }
                            };
                            assert.deepEqual(resBody, expectedResponse);
                        });

                        test('Fail - Bad Request - Invalid JWT token - invalid path', async function () {
                            const token = jwt.sign({ path: '/this/is/wrong' }, config.session.privateKey, {
                                expiresIn: '1m',
                                algorithm: config.session.algorithm
                            });
                            const resBody = (await _topicVoteDownloadBdocFinalUnauth(request.agent(app), '5f471e25-b2b2-4e87-bfc9-6f96c9ac1866', '5f471e25-b2b2-4e87-bfc9-6f96c9ac1866', token, 401)).body;
                            const expectedResponse = {
                                status: {
                                    code: 40100,
                                    message: 'Invalid JWT token'
                                }
                            };
                            assert.deepEqual(resBody, expectedResponse);
                        });

                    });


                    suite('User', function () {

                        test('Fail - Unauthorized - JWT token expired', async function () {
                            const token = jwt.sign({
                                id: 'notimportantinthistest',
                                scope: 'all'
                            }, config.session.privateKey, {
                                expiresIn: '.1ms',
                                algorithm: config.session.algorithm
                            });
                            const resBody = (await _topicVoteDownloadBdocUserUnauth(request.agent(app), '5f471e25-b2b2-4e87-bfc9-6f96c9ac1866', '5f471e25-b2b2-4e87-bfc9-6f96c9ac1866', token, 401)).body;

                            const expectedResponse = {
                                status: {
                                    code: 40100,
                                    message: 'JWT token has expired'
                                }
                            };
                            assert.deepEqual(resBody, expectedResponse);
                        });

                        test('Fail - Bad Request - Invalid JWT token - invalid path', async function () {
                            const token = jwt.sign({ path: '/this/is/wrong' }, config.session.privateKey, {
                                expiresIn: '1m',
                                algorithm: config.session.algorithm
                            });
                            const resBody = (await _topicVoteDownloadBdocUserUnauth(request.agent(app), '5f471e25-b2b2-4e87-bfc9-6f96c9ac1866', '5f471e25-b2b2-4e87-bfc9-6f96c9ac1866', token, 401)).body;

                            const expectedResponse = {
                                status: {
                                    code: 40100,
                                    message: 'Invalid JWT token'
                                }
                            };
                            assert.deepEqual(resBody, expectedResponse);
                        });

                    });

                });

            });

        });

    });

    suite('Events', function () {

        suite('Create, update, list, delete', function () {
            const agent = request.agent(app);

            let user;
            let topic;

            setup(async function () {
                user = await userLib.createUserAndLogin(agent, null, null, null);
                topic = (await topicCreate(agent, user.id)).body.data;
                await topicUpdateStatus(agent, user.id, topic.id, Topic.STATUSES.followUp);
            });

            test('Success', async function () {
                const subject = 'Test Event title';
                const text = 'Test Event description';

                const resBody = (await topicEventCreate(agent, user.id, topic.id, subject, text)).body;

                assert.equal(resBody.status.code, 20100);

                const event = resBody.data;
                assert.equal(event.subject, subject);
                assert.equal(event.text, text);
                assert.property(event, 'createdAt');
                assert.property(event, 'id');

                const eventList = (await topicEventList(agent, user.id, topic.id)).body;

                const expectedBody = {
                    status: {
                        code: 20000
                    },
                    data: {
                        count: 1,
                        rows: [event]
                    }
                };

                assert.deepEqual(eventList, expectedBody);

                await topicEventDelete(agent, user.id, topic.id, event.id);

                const eventListNew = (await topicEventList(agent, user.id, topic.id)).body;
                const expectedBody2 = {
                    status: {
                        code: 20000
                    },
                    data: {
                        count: 0,
                        rows: []
                    }
                };

                assert.deepEqual(eventListNew, expectedBody2);
            });

            test('Success - with token', async function () {
                const agent = request.agent(app);

                const subject = 'Test Event title, testing with token';
                const text = 'Test Event description, testing with token';

                const token = cosJwt.getTokenRestrictedUse(
                    {},
                    [
                        'POST /api/topics/:topicId/events'
                            .replace(':topicId', topic.id)
                    ],
                    {
                        expiresIn: '1d'
                    }
                );

                const event = (await topicEventCreateUnauth(agent, topic.id, token, subject, text)).body.data;
                assert.property(event, 'id');
                assert.property(event, 'createdAt');
                assert.equal(event.subject, subject);
                assert.equal(event.text, text);
            });

            test('Update - Success', async function () {
                const subject = 'Test Event title';
                const text = 'Test Event description';

                const resBody = (await topicEventCreate(agent, user.id, topic.id, subject, text)).body;

                assert.equal(resBody.status.code, 20100);

                const event = resBody.data;
                assert.equal(event.subject, subject);
                assert.equal(event.text, text);
                assert.property(event, 'createdAt');
                assert.property(event, 'id');

                const eventList = (await topicEventList(agent, user.id, topic.id)).body;

                const expectedBody = {
                    status: {
                        code: 20000
                    },
                    data: {
                        count: 1,
                        rows: [event]
                    }
                };

                assert.deepEqual(eventList, expectedBody);
                const subjectUpdate = 'Test Event title updated';
                const textUpdate = 'Test Event description updated';
                const resBodyUpdate = (await topicEventUpdate(agent, user.id, topic.id, event.id, subjectUpdate, textUpdate)).body;

                assert.equal(resBodyUpdate.status.code, 20000);

                const eventUpdated = resBodyUpdate.data;
                assert.equal(eventUpdated.id, event.id);
                assert.equal(eventUpdated.subject, subjectUpdate);
                assert.equal(eventUpdated.text, textUpdate);
                assert.equal(eventUpdated.createdAt, event.createdAt);
                assert.notEqual(eventUpdated.updatedAt, event.updatedAt);

                const eventList2 = (await topicEventList(agent, user.id, topic.id)).body;

                const expectedBody2 = {
                    status: {
                        code: 20000
                    },
                    data: {
                        count: 1,
                        rows: [eventUpdated]
                    }
                };
                assert.deepEqual(eventList2, expectedBody2);
            });

            test('Fail - Unauthorize - topic is closed', async function () {
                await topicUpdateStatus(agent, user.id, topic.id, Topic.STATUSES.closed);
                const subject = 'Test Event title';
                const text = 'Test Event description';

                await _topicEventCreate(agent, user.id, topic.id, subject, text, 403);

            });

            test('Fail - with token', async function () {
                const agentNew = request.agent(app);

                const subject = 'Test Event title, testing with token';
                const text = 'Test Event description, testing with token';

                const token = cosJwt.getTokenRestrictedUse(
                    {},
                    [
                        'POST /api/topics/:topicId/events'
                            .replace(':topicId', topic.id)
                    ],
                    {
                        expiresIn: '1d'
                    }
                );
                await topicUpdateStatus(agent, user.id, topic.id, Topic.STATUSES.closed);

                await _topicEventCreateUnauth(agentNew, topic.id, token, subject, text, 403);
            });

            test('Fail - Unauthorized - Invalid token', async function () {
                const agent = request.agent(app);
                const token = 'FOOBAR';

                const resBody = (await _topicEventCreateUnauth(agent, topic.id, token, 'notimportant', 'notimportant', 401)).body;
                const expectedBody = {
                    status: {
                        code: 40100,
                        message: 'Invalid JWT token'
                    }
                };
                assert.deepEqual(resBody, expectedBody);
            });

            test('Fail - Unauthorized - Invalid JWT token - invalid path', async function () {
                const agent = request.agent(app);
                const token = jwt.sign({ path: '/this/is/wrong' }, config.session.privateKey, {
                    expiresIn: '1m',
                    algorithm: config.session.algorithm
                });

                const resBody = (await _topicEventCreateUnauth(agent, topic.id, token, 'notimportant', 'notimportant', 401)).body;
                const expectedBody = {
                    status: {
                        code: 40100,
                        message: 'Invalid JWT token'
                    }
                };
                assert.deepEqual(resBody, expectedBody);
            });

            test('Fail - Unauthorized - JWT token expired', async function () {
                const agent = request.agent(app);
                const token = jwt.sign({ path: '/not/important' }, config.session.privateKey, {
                    expiresIn: '.1ms',
                    algorithm: config.session.algorithm
                });

                const resBody = (await _topicEventCreateUnauth(agent, 'notimportant', token, 'notimportant', 'notimportant', 401)).body;
                const expectedResponse = {
                    status: {
                        code: 40100,
                        message: 'JWT token has expired'
                    }
                };
                assert.deepEqual(resBody, expectedResponse);
            });
        });

    });

    // API - /api/topics/:topicId/mentions
    suite.skip('Mentions', function () {

        suite('Read', function () {

            const agent = request.agent(app);

            let user;
            let topic;
            const mention1 = {
                id: null,
                text: null,
                creator: {
                    name: null,
                    profileUrl: null,
                    profilePictureUrl: null
                },
                createdAt: null,
                sourceId: 'TWITTER',
                sourceUrl: null
            };

            setup(async function () {
                user = await userLib.createUserAndLogin(agent, null, null, null);
                topic = (await topicCreate(agent, user.id, null, Topic.STATUSES.inProgress, null, Topic.VISIBILITY.public, null, null, 'banana')).body.data;
            });

            test('Success - non-authenticated User', async function () {
                this.timeout(120000);

                const list = (await topicMentionListUnauth(agent, topic.id)).body.data;
                const mentions = list.rows;

                assert.isTrue(list.count > 0);
                assert.equal(list.count, mentions.length);
                assert.deepEqual(Object.keys(mentions[0]), Object.keys(mention1));
            });

            test('Success - non-authenticated User read from cache', async function () {
                this.timeout(120000);

                const list = (await topicMentionListUnauth(agent, topic.id)).body.data;
                const mentions = list.rows;

                assert.isTrue(list.count > 0);
                assert.equal(list.count, mentions.length);
                assert.deepEqual(Object.keys(mentions[0]), Object.keys(mention1));
            });

            test('Success - Twitter error, return from cache', async function () {
                const list = (await topicMentionListTestUnauth(agent, topic.id)).body.data;
                const mentions = list.rows;

                assert.isTrue(list.count > 0);
                assert.equal(list.count, mentions.length);
                assert.deepEqual(Object.keys(mentions[0]), Object.keys(mention1));
            });

            suite('Success - read without hashtag', function () {

                const agent = request.agent(app);

                let user;
                let topic;

                setup(async function () {
                    user = await userLib.createUserAndLogin(agent, null, null, null);
                    topic = (await topicCreate(agent, user.id, null, Topic.STATUSES.inProgress, null, Topic.VISIBILITY.public)).body.data;
                });

                test('Non-authenticated User', async function () {
                    this.timeout(120000);

                    const resBody = (await _topicMentionListUnauth(agent, topic.id, 400)).body;
                    const expectedBody = {
                        status: {
                            code: 40001,
                            message: 'Topic has no hashtag defined'
                        }
                    };

                    assert.deepEqual(resBody, expectedBody);
                });

            });

            test('Fail - 50000 - Twitter error, no cache', async function () {
                const agent = request.agent(app);

                const user = await userLib.createUserAndLogin(agent, null, null, null);

                const topic = (await topicCreate(agent, user.id, null, Topic.STATUSES.inProgress, null, Topic.VISIBILITY.public, null, null, cosUtil.randomString(40))).body.data;

                const resBody = (await _topicMentionListTestUnauth(request.agent(app), topic.id, 500)).body;
                const expectedBody = {
                    status: {
                        code: 50000,
                        message: 'Internal Server Error'
                    }
                };

                assert.deepEqual(resBody, expectedBody);
            });

        });

    });

    suite('Favourite', function () {
        const agent = request.agent(app);

        let user;
        let topic;

        setup(async function () {
            user = await userLib.createUserAndLogin(agent, null, null, null);
            topic = (await topicCreate(agent, user.id, null, Topic.STATUSES.inProgress, null, Topic.VISIBILITY.public)).body.data;
        });

        suite('Create', function () {
            test('Success', async function () {
                const resBody = (await topicFavouriteCreate(agent, user.id, topic.id)).body;

                const expectedBody = {
                    status: {
                        code: 20000
                    }
                };

                assert.deepEqual(resBody, expectedBody);
            });
        });

        suite('Delete', function () {

            test('Success', async function () {
                const resBody = (await topicFavouriteCreate(agent, user.id, topic.id)).body;
                const expectedBody = {
                    status: {
                        code: 20000
                    }
                };

                assert.deepEqual(resBody, expectedBody);

                const resBody2 = (await topicFavouriteDelete(agent, user.id, topic.id)).body
                const expectedBody2 = {
                    status: {
                        code: 20000
                    }
                };

                assert.deepEqual(resBody2, expectedBody2);
            });
        });
    });

    suite('Duplicate', function () {
        const agent = request.agent(app);
        const agent2 = request.agent(app);

        let user;
        let user2;
        let topic;
        const description = 'Public topic description';

        setup(async function () {
            user = await userLib.createUserAndLogin(agent, null, null, null);
            user2 = await userLib.createUserAndLogin(agent2, null, null, null);
            topic = (await topicCreate(agent, user.id, null, Topic.STATUSES.inProgress, description, Topic.VISIBILITY.public)).body.data;
            const members = [
                {
                    userId: user2.id,
                    level: TopicMemberUser.LEVELS.read
                }
            ];
            await memberLib.topicMemberUsersCreate(topic.id, members);
        });

        suite('Create', function () {
            test('Success', async function () {
                const resBody = (await duplicateTopic(agent, user.id, topic.id)).body.data;
                // description is excluded because how Etherpad handles final lines and <br> tags
                const matchingValueKeys = ['title', 'permission', 'endsAt', 'hashtag'];

                Object.entries(resBody).forEach(([key, value]) => {
                    if (matchingValueKeys.indexOf(key) > -1) {
                        assert.deepEqual(value, topic[key]);
                    }
                });
                assert.equal(resBody.status, Topic.STATUSES.draft);
                console.log("topic.description", topic.description)
                console.log("resBody.description", resBody.description);
                assert.equal(topic.description, resBody.description.replace('<br><br><br>', '<br><br>'));
                assert.equal(resBody.visibility, Topic.VISIBILITY.private);
            });

            test('Fail - no permissions', async function () {
                const resultMessage = (await _duplicateTopic(agent2, user2.id, topic.id, 403)).body;
                const expectedResult = {
                    status: {
                        code: 40300,
                        message: 'Insufficient permissions'
                    }
                };
                assert.deepEqual(resultMessage, expectedResult);
            });
        });
    });

    suite('Notifications', function () {

    });
});
