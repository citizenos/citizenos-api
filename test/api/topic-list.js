'use strict';
// topic-list.js - Topic list endpoints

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
const memberLib = require('./lib/members')(app);
const groupLib = require('./group');
const discussionLib = require('./discussion');
const ideationLib = require('./ideation');
const Moderator = models.Moderator;
const GroupMemberUser = models.GroupMemberUser;
const Topic = models.Topic;
const TopicMemberUser = models.TopicMemberUser;
const TopicMemberGroup = models.TopicMemberGroup;
const Comment = models.Comment;
const Idea = models.Idea;
const Report = models.Report;
const Vote = models.Vote;

const topicHelper = require('./lib/topicHelper');
const {
    topicCreate,
    topicDelete,
    topicEventCreate,
    topicFavouriteCreate,
    topicList,
    topicMemberGroupsCreate,
    topicRead,
    topicReportCreate,
    topicReportModerate,
    topicUpdate,
    topicUpdateStatus,
    topicVoteCreate,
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
            etherpadClient.getHTMLAsync = async function () {
                return Promise.resolve({ html: '<!DOCTYPE HTML><html><body></body></html>' });
            };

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

        suite('List', function () {
            let agentCreator;
            let agentUser;

            let creator;
            let user;
            let topic;
            let discussion;
            let group;

            setup(async function () {
                agentCreator = request.agent(app);
                agentUser = request.agent(app);
                creator = await userLib.createUserAndLogin(agentCreator, null, null, null);
                user = await userLib.createUserAndLogin(agentUser, null, null, null);
                group = (await groupLib.create(agentCreator, creator.id, 'Group', null, null)).body.data;
                const topicRes = (await topicCreate(agentCreator, creator.id, null, Topic.STATUSES.ideation, null, Topic.VISIBILITY.private)).body.data;
                const title = 'T title';
                const description = 'T desc';
                topic = (await Topic.update(
                    {
                        title: title,
                        description: description
                    },
                    {
                        where: {
                            id: topicRes.id
                        },
                        limit: 1,
                        returning: true
                    }
                ))[1][0];
                discussion = (await discussionLib.discussionCreate(agentCreator, creator.id, topic.id, 'Test question?')).body.data;
                await topicUpdate(agentCreator, creator.id, topic.id, Topic.STATUSES.inProgress);
                topic.status = Topic.STATUSES.inProgress;
                // Add Group to Topic members and User to that Group
                const topicMemberGroup = {
                    groupId: group.id,
                    level: TopicMemberGroup.LEVELS.edit
                };

                const groupMemberUser = {
                    userId: user.id,
                    level: GroupMemberUser.LEVELS.read
                };
                await topicMemberGroupsCreate(agentCreator, creator.id, topic.id, topicMemberGroup);
                await memberLib.groupMemberUsersCreate(group.id, [groupMemberUser]);
            });

            test('Success', async function () {
                const type = Comment.TYPES.pro;
                const type2 = Comment.TYPES.con;
                const subject = 'TEST';
                const text = 'THIS IS A TEST';
                const comment = (await discussionLib.topicCommentCreate(agentCreator, creator.id, topic.id, discussion.id, null, null, Comment.TYPES.pro, subject, text)).body.data;
                assert.property(comment, 'id');
                assert.equal(comment.type, type);
                assert.equal(comment.subject, subject);
                assert.equal(comment.text, text);
                assert.equal(comment.creator.id, creator.id);

                const comment2 = (await discussionLib.topicCommentCreate(agentCreator, creator.id, topic.id, discussion.id, null, null, Comment.TYPES.con, subject, text)).body.data;

                assert.property(comment2, 'id');
                assert.equal(comment2.type, type2);
                assert.equal(comment2.subject, subject);
                assert.equal(comment2.text, text);
                assert.equal(comment2.creator.id, creator.id);

                const list = (await topicList(agentCreator, creator.id, null, null, null, null, null, null, null)).body.data;
                assert.equal(list.count, 1);

                const rows = list.rows;
                assert.equal(rows.length, 1);

                const topicR = rows[0];
                assert.equal(topicR.id, topic.id);
                assert.equal(topicR.title, topic.title);
                assert.equal(topicR.description, topic.description);
                assert.equal(topicR.status, topic.status);
                assert.equal(topicR.visibility, topic.visibility);
                assert.property(topicR, 'createdAt');
                assert.notProperty(topicR, 'events');

                const creator1 = topicR.creator;
                assert.equal(creator1.id, topic.creatorId);

                const members = topicR.members;
                assert.equal(members.users.count, 2);
                assert.equal(members.groups.count, 1);

                const permission = topicR.permission;
                assert.equal(permission.level, TopicMemberUser.LEVELS.admin);

                const comments = topicR.comments;
                assert.equal(comments.count, 2);
                assert.equal(comments.lastCreatedAt, comment2.createdAt);
            });

            test('Success - without deleted topics', async function () {
                let deletedTopic = (await topicCreate(agentUser, user.id, null, Topic.STATUSES.inProgress, null, Topic.VISIBILITY.public)).body.data;

                // Add title & description in DB. NULL title topics are not to be returned.
                const title = 'Deleted Topic';
                const description = 'Deleted topic desc';

                await Topic.update(
                    {
                        title: title,
                        description: description
                    },
                    {
                        where: {
                            id: deletedTopic.id
                        }
                    }
                );

                deletedTopic = (await topicRead(agentUser, user.id, deletedTopic.id, null)).body.data;
                await topicDelete(agentUser, user.id, deletedTopic.id);
                const list = (await topicList(agentUser, user.id, null, null, null, null, null, null, null)).body.data
                assert.equal(list.count, 1);

                const listOfTopics = list.rows;

                assert.equal(list.count, listOfTopics.length);

                listOfTopics.forEach(function (resTopic) {
                    assert.notEqual(deletedTopic.id, resTopic.id);
                });
            });

            test('Success - without moderated topics', async function () {
                const agentModerator = request.agent(app);
                const agentReporter = request.agent(app);
                const emailModerator = 'moderator_' + Math.random().toString(36).replace(/[^a-z0-9]+/g, '') + 'A1@topicreportest.com';
                const emailReporter = 'reporter_' + Math.random().toString(36).replace(/[^a-z0-9]+/g, '') + 'A1@topicreportest.com';
                const userModerator = await userLib.createUserAndLogin(agentModerator, emailModerator, null, null);
                await userLib.createUserAndLogin(agentReporter, emailReporter, null, null);

                await Moderator.create({
                    userId: userModerator.id
                });
                const moderatedTopic = (await topicCreate(agentUser, user.id, null, Topic.STATUSES.inProgress, null, Topic.VISIBILITY.public)).body.data;
                await Topic.update(
                    {
                        title: "Moderated TOPIC",
                        description: "Moderated TOPIC"
                    },
                    {
                        where: {
                            id: moderatedTopic.id
                        },
                        limit: 1,
                        returning: true
                    }
                );

                const report = (await topicReportCreate(agentReporter, moderatedTopic.id, Report.TYPES.spam, 'Topic spam report test')).body.data;
                const moderateType = Report.TYPES.spam;
                const moderateText = 'Report create moderation text';

                await topicReportModerate(agentModerator, moderatedTopic.id, report.id, moderateType, moderateText);

                const list = (await topicList(agentUser, user.id, null, null, null, null, null, false, null)).body.data;
                assert.equal(list.count, 1);

                const listOfTopics = list.rows;

                assert.equal(list.count, listOfTopics.length);
                listOfTopics.forEach(function (resTopic) {
                    assert.notEqual(moderatedTopic.id, resTopic.id);
                });

            });

            test('Success - moderated topics', async function () {
                const agentModerator = request.agent(app);
                const agentReporter = request.agent(app);
                const emailModerator = 'moderator_' + Math.random().toString(36).replace(/[^a-z0-9]+/g, '') + 'A1@topicreportest.com';
                const emailReporter = 'reporter_' + Math.random().toString(36).replace(/[^a-z0-9]+/g, '') + 'A1@topicreportest.com';
                const userModerator = await userLib.createUserAndLogin(agentModerator, emailModerator, null, null);
                await userLib.createUserAndLogin(agentReporter, emailReporter, null, null);

                await Moderator.create({
                    userId: userModerator.id
                });
                const moderatedTopic = (await topicCreate(agentUser, user.id, null, Topic.STATUSES.inProgress, null, Topic.VISIBILITY.public)).body.data;
                await Topic.update(
                    {
                        title: "Moderated TOPIC",
                        description: "Moderated TOPIC"
                    },
                    {
                        where: {
                            id: moderatedTopic.id
                        },
                        limit: 1,
                        returning: true
                    }
                );
                const report = (await topicReportCreate(agentReporter, moderatedTopic.id, Report.TYPES.spam, 'Topic spam report test')).body.data;
                const moderateType = Report.TYPES.spam;
                const moderateText = 'Report create moderation text';

                await topicReportModerate(agentModerator, moderatedTopic.id, report.id, moderateType, moderateText);
                const list = (await topicList(agentUser, user.id, null, null, null, null, null, true, null)).body.data;
                assert.equal(list.count, 1);

                const listOfTopics = list.rows;

                assert.equal(list.count, listOfTopics.length);
                listOfTopics.forEach(function (resTopic) {
                    assert.equal(moderatedTopic.id, resTopic.id);
                });

            });

            test('Success - visibility private', async function () {
                const publicTopic = (await topicCreate(agentUser, user.id, null, Topic.STATUSES.inProgress, null, Topic.VISIBILITY.public)).body.data;

                // Add title & description in DB. NULL title topics are not to be returned.
                const title = 'Public Topic';
                const description = 'Public topic desc';

                await Topic.update(
                    {
                        title: title,
                        description: description
                    },
                    {
                        where: {
                            id: publicTopic.id
                        }
                    }
                );

                const list = (await topicList(agentUser, user.id, null, Topic.VISIBILITY.private, null, null, null, null, null)).body.data;
                assert.equal(list.count, 1);
                const rows = list.rows;

                rows.forEach(function (topicItem) {
                    assert.equal(topicItem.visibility, Topic.VISIBILITY.private);
                });
            });

            test('Success - visibility public', async function () {
                const publicTopic = (await topicCreate(agentUser, user.id, null, Topic.STATUSES.inProgress, null, Topic.VISIBILITY.public)).body.data;

                // Add title & description in DB. NULL title topics are not to be returned.
                const title = 'Public Topic';
                const description = 'Public topic desc';

                await Topic.update(
                    {
                        title: title,
                        description: description
                    },
                    {
                        where: {
                            id: publicTopic.id
                        }
                    }
                );
                const list = (await topicList(agentUser, user.id, null, Topic.VISIBILITY.public, null, null, null, null, null)).body.data;
                assert.equal(list.count, 1);
                const rows = list.rows;

                rows.forEach(function (topicItem) {
                    assert.equal(topicItem.visibility, Topic.VISIBILITY.public);
                });
            });

            test('Success - only users topics', async function () {
                const publicTopic = (await topicCreate(agentUser, user.id, null, Topic.STATUSES.inProgress, null, Topic.VISIBILITY.public)).body.data;

                // Add title & description in DB. NULL title topics are not to be returned.
                const title = 'Public Topic';
                const description = 'Public topic desc';

                await Topic.update(
                    {
                        title: title,
                        description: description
                    },
                    {
                        where: {
                            id: publicTopic.id
                        }
                    }
                );

                const list = (await topicList(agentCreator, creator.id, null, null, null, creator.id, null, null, null)).body.data;
                assert.equal(list.count, 1);
                const rows = list.rows;

                rows.forEach(function (topicItem) {
                    assert.equal(topicItem.creator.id, creator.id);
                    assert.notEqual(topicItem.creator.id, user.id);
                });
            });

            test('Success - status draft', async function () {
                const publicTopic = (await topicCreate(agentUser, user.id)).body.data;
                // Add title & description in DB. NULL title topics are not to be returned.
                const title = 'Public Topic';
                const description = 'Public topic desc';

                await Topic.update(
                    {
                        title: title,
                        description: description
                    },
                    {
                        where: {
                            id: publicTopic.id
                        }
                    }
                );

                const list = (await topicList(agentUser, user.id, null, null, 'draft', null, null, null, null)).body.data;
                assert.equal(list.count, 1);
                const rows = list.rows;

                rows.forEach(function (topicItem) {
                    assert.equal(topicItem.status, Topic.STATUSES.draft);
                    assert.equal(topicItem.deletedAt, null);
                });
            });

            test('Success - status inProgress', async function () {
                const publicTopic = (await topicCreate(agentUser, user.id, 'Public Topic', Topic.STATUSES.inProgress)).body.data;
                // Add title & description in DB. NULL title topics are not to be returned.
                const title = 'Public Topic';
                const description = 'Public topic desc';

                await Topic.update(
                    {
                        title: title,
                        description: description
                    },
                    {
                        where: {
                            id: publicTopic.id
                        }
                    }
                );

                const list = (await topicList(agentUser, user.id, null, null, 'inProgress', null, null, null, null)).body.data;
                assert.equal(list.count, 2);
                const rows = list.rows;

                rows.forEach(function (topicItem) {
                    assert.equal(topicItem.status, Topic.STATUSES.inProgress);
                    assert.equal(topicItem.deletedAt, null);
                });
            });

            test('Success - status voting', async function () {
                const publicTopic = (await topicCreate(agentUser, user.id)).body.data;
                // Add title & description in DB. NULL title topics are not to be returned.
                const title = 'Public Topic';
                const description = 'Public topic desc';

                await Topic.update(
                    {
                        title: title,
                        description: description,
                        status: Topic.STATUSES.voting
                    },
                    {
                        where: {
                            id: publicTopic.id
                        }
                    }
                );
                const list = (await topicList(agentUser, user.id, null, null, 'voting', null, null, null, null)).body.data;
                assert.equal(list.count, 1);
                const rows = list.rows;

                rows.forEach(function (topicItem) {
                    assert.equal(topicItem.status, Topic.STATUSES.voting);
                    assert.equal(topicItem.deletedAt, null);
                });
            });

            test('Success - status followUp', async function () {
                const publicTopic = (await topicCreate(agentUser, user.id)).body.data;

                // Add title & description in DB. NULL title topics are not to be returned.
                const title = 'Public Topic';
                const description = 'Public topic desc';

                await Topic.update(
                    {
                        title: title,
                        description: description,
                        status: Topic.STATUSES.followUp
                    },
                    {
                        where: {
                            id: publicTopic.id
                        }
                    }
                );

                const list = (await topicList(agentUser, user.id, null, null, 'followUp', null, null, null, null)).body.data;
                assert.equal(list.count, 1);
                const rows = list.rows;

                rows.forEach(function (topicItem) {
                    assert.equal(topicItem.status, Topic.STATUSES.followUp);
                    assert.equal(topicItem.deletedAt, null);
                });
            });

            test('Success - status closed', async function () {
                const publicTopic = (await topicCreate(agentUser, user.id)).body.data;

                // Add title & description in DB. NULL title topics are not to be returned.
                const title = 'Public Topic';
                const description = 'Public topic desc';

                await Topic.update(
                    {
                        title: title,
                        description: description,
                        status: Topic.STATUSES.closed
                    },
                    {
                        where: {
                            id: publicTopic.id
                        }
                    }
                );

                const list = (await topicList(agentUser, user.id, null, null, 'closed', null, null, null, null)).body.data;

                assert.equal(list.count, 1);
                const rows = list.rows;

                rows.forEach(function (topicItem) {
                    assert.equal(topicItem.status, Topic.STATUSES.closed);
                    assert.equal(topicItem.deletedAt, null);
                });

            });
            test('Success - list only topics that User has voted on - voted=true', async function () {
                this.timeout(120000);
                // Create 2 topics 1 in voting, but not voted, 1 voted. Topic list should return only 1 that User has voted on
                const topicWithVoteNotVoted = (await topicCreate(agentCreator, creator.id, 'TEST User HAS NOT VOTED on this topic', null, '<html><head></head><body><h2>TEST User HAS NOT VOTED on this topic</h2></body></html>', Topic.VISIBILITY.private)).body.data;
                const topicWithVoteAndVoted = (await topicCreate(agentCreator, creator.id, 'TEST User HAS VOTED on this topic', null, '<html><head></head><body><h2>TEST User HAS VOTED on this topic</h2></body></html>', Topic.VISIBILITY.private)).body.data;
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

                await topicVoteCreate(agentCreator, user.id, topicWithVoteNotVoted.id, options, null, null, null, null, `Vote for test topic ${topicWithVoteNotVoted.title}`, null, null);
                await topicUpdateStatus(agentCreator, user.id, topicWithVoteNotVoted.id, Topic.STATUSES.voting);
                const vote = (await topicVoteCreate(agentCreator, user.id, topicWithVoteAndVoted.id, options, null, null, null, null, `Vote for test topic ${topicWithVoteAndVoted.title}`, null, null)).body.data;
                await topicUpdateStatus(agentCreator, user.id, topicWithVoteAndVoted.id, Topic.STATUSES.voting);
                const topicMemberGroup = {
                    groupId: group.id,
                    level: TopicMemberGroup.LEVELS.edit
                };

                await topicMemberGroupsCreate(agentCreator, creator.id, topicWithVoteNotVoted.id, topicMemberGroup);
                await topicMemberGroupsCreate(agentCreator, creator.id, topicWithVoteAndVoted.id, topicMemberGroup);
                const voteList = [
                    {
                        optionId: vote.options.rows[0].id
                    }
                ];

                await topicVoteVote(agentUser, user.id, topicWithVoteAndVoted.id, vote.id, voteList, null, null, null, null);
                const resData = (await topicList(agentUser, user.id, null, null, null, null, true, null, null)).body.data;

                assert.equal(resData.count, 1);
                assert.equal(resData.rows.length, 1);

                const resTopic = resData.rows[0];

                assert.equal(resTopic.id, topicWithVoteAndVoted.id);
            });

            test('Success - list only topics that User has NOT voted on - voted=false ', async function () {
                this.timeout(120000);
                // Create 2 topics 1 in voting, but not voted, 1 voted. Topic list should return only 1 that User has NOT voted on
                const topicWithVoteNotVoted = (await topicCreate(agentCreator, creator.id, 'TEST User HAS NOT VOTED on this topic', null, '<html><head></head><body><h2>TEST User HAS NOT VOTED on this topic</h2></body></html>', Topic.VISIBILITY.private)).body.data;
                const topicWithVoteAndVoted = (await topicCreate(agentCreator, creator.id, 'TEST User HAS VOTED on this topic', null, '<html><head></head><body><h2>TEST User HAS VOTED on this topic</h2></body></html>', Topic.VISIBILITY.private)).body.data;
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

                await topicVoteCreate(agentCreator, user.id, topicWithVoteNotVoted.id, options, null, null, null, null, `Vote for test topic ${topicWithVoteNotVoted.title}`, null, null);
                await topicUpdateStatus(agentCreator, user.id, topicWithVoteNotVoted.id, Topic.STATUSES.voting);
                const vote = (await topicVoteCreate(agentCreator, user.id, topicWithVoteAndVoted.id, options, null, null, null, null, `Vote for test topic ${topicWithVoteAndVoted.title}`, null, null)).body.data;
                await topicUpdateStatus(agentCreator, user.id, topicWithVoteAndVoted.id, Topic.STATUSES.voting);
                const topicMemberGroup = {
                    groupId: group.id,
                    level: TopicMemberGroup.LEVELS.edit
                };

                await topicMemberGroupsCreate(agentCreator, creator.id, topicWithVoteNotVoted.id, topicMemberGroup);
                await topicMemberGroupsCreate(agentCreator, creator.id, topicWithVoteAndVoted.id, topicMemberGroup);
                const voteList = [
                    {
                        optionId: vote.options.rows[0].id
                    }
                ];

                await topicVoteVote(agentUser, user.id, topicWithVoteAndVoted.id, vote.id, voteList, null, null, null, null);
                const resData = (await topicList(agentUser, user.id, null, null, null, null, false, null, null)).body.data

                assert.equal(resData.count, 1);
                assert.equal(resData.rows.length, 1);

                const resTopic = resData.rows[0];

                assert.equal(resTopic.id, topicWithVoteNotVoted.id);
            });

            suite('Include', function () {

                const agent = request.agent(app);
                const title = 'Include test';
                const description = 'include content';

                let user;
                let topic;

                suiteSetup(async function () {
                    user = await userLib.createUserAndLogin(agent, null, null, null);
                    topic = (await topicCreate(agent, user.id)).body.data;
                    await Topic.update(
                        {
                            title: title,
                            description: description
                        },
                        {
                            where: {
                                id: topic.id
                            }
                        }
                    );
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

                    const voteDescription = 'Vote description';

                    const vote = (await topicVoteCreate(agent, user.id, topic.id, options, null, null, null, null, voteDescription, null, null)).body.data;
                    await topicUpdateStatus(agent, user.id, topic.id, Topic.STATUSES.voting);
                    assert.property(vote, 'id');
                    assert.equal(vote.minChoices, 1);
                    assert.equal(vote.maxChoices, 1);
                    assert.equal(vote.delegationIsAllowed, false);
                    assert.isNull(vote.endsAt);
                    assert.equal(vote.description, voteDescription);
                    assert.equal(vote.authType, Vote.AUTH_TYPES.soft);

                    // Topic should end up in "voting" status
                    const t = await Topic.findOne({
                        where: {
                            id: topic.id
                        }
                    });
                    assert.equal(t.status, Topic.STATUSES.voting);
                    topic = t.dataValues;
                });

                test('Success - include vote', async function () {
                    const list = (await topicList(agent, user.id, ['vote'], null, null, null, null, null)).body.data.rows;

                    assert.equal(list.length, 1);

                    list.forEach(function (topicItem) {
                        assert.equal(topicItem.visibility, Topic.VISIBILITY.private);
                        if (topicItem.status === Topic.STATUSES.voting) {
                            assert.property(topicItem, 'vote');
                            topicItem.vote.options.rows.forEach(function (option) {
                                assert.property(option, 'id');
                                assert.property(option, 'value');
                            });
                        }
                    });

                    const list2 = (await topicList(agent, user.id, null, null, null, null, null, null)).body.data.rows;
                    assert.equal(list.length, list2.length);

                    for (let i = 0; i < list.length; i++) {
                        assert.equal(list[i].id, list2[i].id);
                        assert.equal(list[i].description, list2[i].description);
                        assert.deepEqual(list[i].creator, list2[i].creator);

                        if (list[i].status === Topic.STATUSES.voting) {
                            assert.equal(list[i].vote.id, list2[i].vote.id);
                            assert.property(list[i].vote, 'options');
                            assert.notProperty(list2[i].vote, 'options');
                        }
                    }
                });

                test('Success - include events', async function () {
                    await topicUpdateStatus(agent, user.id, topic.id, Topic.STATUSES.followUp);

                    const subject = 'Test Event title';
                    const text = 'Test Event description';

                    const res = await topicEventCreate(agent, user.id, topic.id, subject, text);
                    assert.equal(res.body.status.code, 20100);

                    const event = res.body.data;
                    assert.equal(event.subject, subject);
                    assert.equal(event.text, text);
                    assert.property(event, 'createdAt');
                    assert.property(event, 'id');
                    const list = (await topicList(agent, user.id, ['event'], null, null, null, null, null)).body.data.rows;
                    assert.equal(list.length, 1);

                    list.forEach(function (topicItem) {
                        assert.equal(topicItem.visibility, Topic.VISIBILITY.private);
                        if (topicItem.status === Topic.STATUSES.followUp) {
                            assert.property(topicItem, 'events');
                            assert.equal(topicItem.events.count, 1);
                        }
                    });

                    const list2 = (await topicList(agent, user.id, null, null, null, null, null, null)).body.data.rows;
                    assert.equal(list.length, list2.length);

                    for (let i = 0; i < list.length; i++) {
                        assert.equal(list[i].id, list2[i].id);
                        assert.equal(list[i].description, list2[i].description);
                        assert.deepEqual(list[i].creator, list2[i].creator);

                        if (list[i].status === Topic.STATUSES.voting) {
                            assert.equal(list[i].vote.id, list2[i].vote.id);
                            assert.property(list[i].vote, 'options');
                            assert.notProperty(list2[i].vote, 'options');
                        }
                    }
                });

                test('Success - include favourite', async function () {
                    await topicFavouriteCreate(agent, user.id, topic.id);

                    const list = (await topicList(agent, user.id, null, null, null, null, null, null, true)).body.data.rows;

                    assert.equal(list.length, 1);
                    list.forEach(function (topicItem) {
                        assert.equal(topicItem.visibility, Topic.VISIBILITY.private);
                        assert.equal(topicItem.favourite, true);
                    });

                    const list2 = (await topicList(agent, user.id, null, null, null, null, null, null)).body.data.rows;
                    assert.equal(list.length, list2.length);

                    for (let i = 0; i < list.length; i++) {
                        assert.equal(list[i].id, list2[i].id);
                        assert.equal(list[i].description, list2[i].description);
                        assert.deepEqual(list[i].creator, list2[i].creator);

                        if (list[i].status === Topic.STATUSES.voting) {
                            assert.equal(list[i].vote.id, list2[i].vote.id);
                            assert.property(list[i].vote, 'options');
                            assert.notProperty(list2[i].vote, 'options');
                        }
                    }
                });

                test('Success - include all', async function () {
                    await topicUpdateStatus(agent, user.id, topic.id, Topic.STATUSES.followUp);

                    const subject = 'Test Event title';
                    const text = 'Test Event description';

                    const res = await topicEventCreate(agent, user.id, topic.id, subject, text);

                    assert.equal(res.body.status.code, 20100);

                    let event = res.body.data;
                    assert.equal(event.subject, subject);
                    assert.equal(event.text, text);
                    assert.property(event, 'createdAt');
                    assert.property(event, 'id');

                    const list = (await topicList(agent, user.id, ['vote', 'event'], null, null, null, null, null)).body.data.rows;

                    assert.equal(list.length, 1);

                    list.forEach(function (topicItem) {
                        assert.equal(topicItem.visibility, Topic.VISIBILITY.private);
                        assert.property(topicItem, 'events');
                        if (topicItem.status === Topic.STATUSES.followUp) {
                            assert.property(topicItem, 'vote');
                            assert.equal(topicItem.events.count, 2);
                        }
                    });

                    const list2 = (await topicList(agent, user.id, null, null, null, null, null, null)).body.data.rows;
                    assert.equal(list.length, list2.length);

                    for (let i = 0; i < list.length; i++) {
                        assert.equal(list[i].id, list2[i].id);
                        assert.equal(list[i].description, list2[i].description);
                        assert.deepEqual(list[i].creator, list2[i].creator);

                        if (list[i].status === Topic.STATUSES.voting) {
                            assert.equal(list[i].vote.id, list2[i].vote.id);
                            assert.property(list[i].vote, 'options');
                            assert.notProperty(list2[i].vote, 'options');
                        }
                    }
                });

                test('Success - phase counters accurate and idea comments do not increment Topics.commentCount', async function () {
                    const voter1Agent = request.agent(app);
                    const voter2Agent = request.agent(app);
                    const voter1 = await userLib.createUserAndLogin(voter1Agent, null, null, null);
                    const voter2 = await userLib.createUserAndLogin(voter2Agent, null, null, null);

                    // 1. inProgress topic with 2 discussion comments and stale commentCount=0
                    const discTopic = (await topicCreate(agent, user.id, null, Topic.STATUSES.ideation, null, Topic.VISIBILITY.private)).body.data;
                    await Topic.update({ title: 'User Counter Disc' }, { where: { id: discTopic.id } });
                    const discussion = (await discussionLib.discussionCreate(agent, user.id, discTopic.id, 'Q?')).body.data;
                    await topicUpdateStatus(agent, user.id, discTopic.id, Topic.STATUSES.inProgress);
                    await discussionLib.topicCommentCreate(agent, user.id, discTopic.id, discussion.id, null, null, Comment.TYPES.pro, 'S1', 'T1');
                    await discussionLib.topicCommentCreate(agent, user.id, discTopic.id, discussion.id, null, null, Comment.TYPES.con, 'S2', 'T2');
                    await Topic.update({ commentCount: 0 }, { where: { id: discTopic.id } });

                    // 2. ideation topic with 2 published, 1 draft, 1 soft-deleted idea + an idea comment (must NOT bump Topics.commentCount)
                    const ideaTopic = (await topicCreate(agent, user.id, null, Topic.STATUSES.draft, null, Topic.VISIBILITY.private)).body.data;
                    await Topic.update({ title: 'User Counter Idea' }, { where: { id: ideaTopic.id } });
                    const ideation = (await ideationLib.ideationCreate(agent, user.id, ideaTopic.id, 'Ideas?')).body.data;
                    await topicUpdateStatus(agent, user.id, ideaTopic.id, Topic.STATUSES.ideation);
                    const pubIdea = await Idea.create({ ideationId: ideation.id, authorId: user.id, statement: 'Pub 1', description: 'D1', status: 'published' });
                    await Idea.create({ ideationId: ideation.id, authorId: user.id, statement: 'Pub 2', description: 'D2', status: 'published' });
                    await Idea.create({ ideationId: ideation.id, authorId: user.id, statement: 'Draft 1', description: 'D3', status: 'draft' });
                    const delIdea = await Idea.create({ ideationId: ideation.id, authorId: user.id, statement: 'Del 1', description: 'D4', status: 'published' });
                    await delIdea.destroy();
                    await agent
                        .post(`/api/users/${user.id}/topics/${ideaTopic.id}/ideations/${ideation.id}/ideas/${pubIdea.id}/comments`)
                        .set('Content-Type', 'application/json')
                        .send({ type: Comment.TYPES.pro, subject: 'Idea comment', text: 'Should not increment commentCount' })
                        .expect(201);
                    const ideaTopicDb = await Topic.findByPk(ideaTopic.id);
                    assert.strictEqual(ideaTopicDb.commentCount, 0);

                    // 3. voting topics with 2, 1, and 0 voters
                    const opts = [{ value: 'YES' }, { value: 'NO' }];
                    const makeVoting = async (title) => {
                        const t = (await topicCreate(agent, user.id, null, Topic.STATUSES.inProgress, null, Topic.VISIBILITY.public)).body.data;
                        await Topic.update({ title }, { where: { id: t.id } });
                        const v = (await topicVoteCreate(agent, user.id, t.id, opts, 1, 1, false, null, null, Vote.TYPES.regular, Vote.AUTH_TYPES.soft)).body.data;
                        await topicUpdateStatus(agent, user.id, t.id, Topic.STATUSES.voting);
                        return { topic: t, vote: v };
                    };
                    const vote2 = await makeVoting('User Counter Vote2');
                    const vote1 = await makeVoting('User Counter Vote1');
                    const vote0 = await makeVoting('User Counter Vote0');
                    await topicVoteVote(voter1Agent, voter1.id, vote2.topic.id, vote2.vote.id, [{ optionId: vote2.vote.options.rows[0].id }]);
                    await topicVoteVote(voter2Agent, voter2.id, vote2.topic.id, vote2.vote.id, [{ optionId: vote2.vote.options.rows[1].id }]);
                    await topicVoteVote(voter1Agent, voter1.id, vote1.topic.id, vote1.vote.id, [{ optionId: vote1.vote.options.rows[0].id }]);

                    // 4. followUp topic with 2 active events
                    const followTopic = (await topicCreate(agent, user.id, null, Topic.STATUSES.inProgress, null, Topic.VISIBILITY.private)).body.data;
                    await Topic.update({ title: 'User Counter Follow' }, { where: { id: followTopic.id } });
                    await topicUpdateStatus(agent, user.id, followTopic.id, Topic.STATUSES.followUp);
                    await topicEventCreate(agent, user.id, followTopic.id, 'Event 1', 'Text 1');
                    await topicEventCreate(agent, user.id, followTopic.id, 'Event 2', 'Text 2');

                    const rows = (await topicList(agent, user.id, 'vote,event', null, null, null, null, null)).body.data.rows;
                    const byId = new Map(rows.map((r) => [r.id, r]));

                    assert.strictEqual(byId.get(discTopic.id).comments.count, 2);
                    assert.strictEqual(byId.get(ideaTopic.id).ideation.ideas.count, 2);
                    assert.strictEqual(byId.get(ideaTopic.id).comments.count, 0);
                    assert.strictEqual(byId.get(vote2.topic.id).vote.votersCount, 2);
                    assert.strictEqual(byId.get(vote1.topic.id).vote.votersCount, 1);
                    assert.strictEqual(byId.get(vote0.topic.id).vote.votersCount, 0);
                    // Note: changing status to followUp may itself create a topic event; assert at least 2 and equals non-deleted count
                    const activeEventsCount = await models.TopicEvent.count({ where: { topicId: followTopic.id } });
                    assert.strictEqual(byId.get(followTopic.id).events.count, activeEventsCount);
                });
            });

            suite('Levels', function () {

                test('Success - User has "edit" via Group', async function () {
                    const listOfTopics = (await topicList(agentUser, user.id, null, null, null, null, null)).body.data;

                    assert.equal(listOfTopics.count, 1);
                    assert.equal(listOfTopics.rows.length, 1);

                    const topicR = listOfTopics.rows[0];

                    assert.equal(topicR.id, topic.id);

                    const permission = topicR.permission;

                    assert.equal(permission.level, TopicMemberUser.LEVELS.edit);
                });

                test('Success - User permission overrides Group - has "admin"', async function () {
                    const topicMemberUser = {
                        userId: user.id,
                        level: TopicMemberUser.LEVELS.admin
                    };

                    await memberLib.topicMemberUsersCreate(topic.id, [topicMemberUser]);
                    const listOfTopics = (await topicList(agentUser, user.id, null, null, null, null, null)).body.data;

                    assert.equal(listOfTopics.count, 1);
                    assert.equal(listOfTopics.rows.length, 1);

                    const topicR = listOfTopics.rows[0];

                    assert.equal(topicR.id, topic.id);

                    const permission = topicR.permission;

                    assert.equal(permission.level, TopicMemberUser.LEVELS.admin);

                });

                test('Success - User permission overrides Group permission - has "none" thus no Topics listed', async function () {
                    const topicMemberUser = {
                        userId: user.id,
                        level: TopicMemberUser.LEVELS.none
                    };

                    await memberLib.topicMemberUsersCreate(topic.id, [topicMemberUser]);
                    const listOfTopics = (await topicList(agentUser, user.id, null, null, null, null, null)).body.data;

                    assert.equal(listOfTopics.count, 0);
                    assert.property(listOfTopics, 'rows');
                    assert.equal(listOfTopics.rows.length, 0);
                });

                test('Success - User removed from Group which granted permissions - has "none" thus no Topics listed', async function () {
                    await groupLib.memberUsersDelete(agentCreator, creator.id, group.id, user.id);
                    const listOfTopics = (await topicList(agentUser, user.id, null, null, null, null, null)).body.data;

                    assert.equal(listOfTopics.count, 0);
                    assert.property(listOfTopics, 'rows');
                    assert.equal(listOfTopics.rows.length, 0);
                });

                test('Success - User granted direct "admin" access to Topic and then removed from Group which gave "edit" access - has "admin"', async function () {
                    const topicMemberUser = {
                        userId: user.id,
                        level: TopicMemberUser.LEVELS.admin
                    };

                    await memberLib.topicMemberUsersCreate(topic.id, [topicMemberUser]);
                    await groupLib.memberUsersDelete(agentCreator, creator.id, group.id, user.id);

                    const listOfTopics = (await topicList(agentUser, user.id, null, null, null, null, null)).body.data;

                    assert.equal(listOfTopics.count, 1);
                    assert.equal(listOfTopics.rows.length, 1);

                    const topicR = listOfTopics.rows[0];

                    assert.equal(topicR.id, topic.id);

                    const permission = topicR.permission;

                    assert.equal(permission.level, TopicMemberUser.LEVELS.admin);
                });

            });

        });
    });

});
