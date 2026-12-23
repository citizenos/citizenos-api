'use strict';

const { assert } = require('chai');
const request = require('supertest');
const app = require('../../app');
const userLib = require('../api/lib/user')(app);
const topicLib = require('../api/topic-crud');
const groupLib = require('../api/group');
const DomainError = require('../../src/shared/utils/DomainError');
const createTopicReportsService = require('../../src/domains/topic/services/topicReports.service');
const createIdeationService = require('../../src/domains/ideation/services/ideation.service');
const createCommentsService = require('../../src/domains/comments/services/comments.service');

const models = app.get('models');
const config = app.get('config');
const { Topic, Group, TopicMemberGroup, GroupMemberUser, TopicReport } = models;

suite('Wave 5 regressions (#111, #121, #294, #326, #351)', function () {

    test('#121 config.attachments.limit defaults to 25', function () {
        assert.equal(config.attachments.limit, 25);
    });

    test('#111 POST /api/users/self/topics/:topicId/revert rejects invalid rev payloads', async function () {
        const agent = request.agent(app);
        const user = await userLib.createUserAndLogin(agent);
        const cosEtherpad = app.get('cosEtherpad');
        const origCreate = cosEtherpad.createTopic;
        const origSync = cosEtherpad.syncTopicWithPad;
        const origRestore = cosEtherpad.restoreRevision;
        let restoreCalls = 0;
        cosEtherpad.createTopic = async () => {};
        cosEtherpad.syncTopicWithPad = async (id) => Topic.findByPk(id);
        cosEtherpad.restoreRevision = async () => {
            restoreCalls++;
            return { ok: true };
        };

        try {
            const topic = (await topicLib.topicCreate(agent, user.id, 'Wave5 Revert Topic', Topic.STATUSES.inProgress, null, Topic.VISIBILITY.public)).body.data;

            for (const badRev of [[], '', null, true, false, -1, 1.5, 'abc', {}]) {
                await agent
                    .post(`/api/users/self/topics/${topic.id}/revert`)
                    .send({ rev: badRev })
                    .expect(400);
            }
            assert.equal(restoreCalls, 0);

            await agent
                .post(`/api/users/self/topics/${topic.id}/revert`)
                .send({ rev: 0 })
                .expect(200);
            await agent
                .post(`/api/users/self/topics/${topic.id}/revert`)
                .send({ rev: '3' })
                .expect(200);
            assert.equal(restoreCalls, 2);
        } finally {
            cosEtherpad.createTopic = origCreate;
            cosEtherpad.syncTopicWithPad = origSync;
            cosEtherpad.restoreRevision = origRestore;
        }
    });

    test('#294 listTopicMemberUsers masks private group name for non-members', async function () {
        const ownerAgent = request.agent(app);
        const owner = await userLib.createUserAndLogin(ownerAgent);
        const memberAgent = request.agent(app);
        const memberUser = await userLib.createUserAndLogin(memberAgent);
        const cosEtherpad = app.get('cosEtherpad');
        const origCreate = cosEtherpad.createTopic;
        const origSync = cosEtherpad.syncTopicWithPad;
        cosEtherpad.createTopic = async () => {};
        cosEtherpad.syncTopicWithPad = async (id) => Topic.findByPk(id);

        try {
            const topic = (await topicLib.topicCreate(ownerAgent, owner.id, 'Wave5 Group Mask Topic', Topic.STATUSES.inProgress, null, Topic.VISIBILITY.public)).body.data;
            const privateGroup = (await groupLib.create(ownerAgent, owner.id, 'Secret Editorial Team', null, Group.VISIBILITY.private)).body.data;
            const publicGroup = (await groupLib.create(ownerAgent, owner.id, 'Open Civic Group', null, Group.VISIBILITY.public)).body.data;

            await GroupMemberUser.create({ groupId: privateGroup.id, userId: memberUser.id, level: GroupMemberUser.LEVELS.read });
            await GroupMemberUser.create({ groupId: publicGroup.id, userId: memberUser.id, level: GroupMemberUser.LEVELS.read });
            await TopicMemberGroup.create({ topicId: topic.id, groupId: privateGroup.id, level: TopicMemberGroup.LEVELS.read });
            await TopicMemberGroup.create({ topicId: topic.id, groupId: publicGroup.id, level: TopicMemberGroup.LEVELS.read });

            const topicService = app.get('topicService');
            const anonView = await topicService.listTopicMemberUsers({
                topicId: topic.id,
                userId: null,
                requirePublic: true,
                limit: 50
            });
            const memberRowAnon = anonView.rows.find((u) => u.id === memberUser.id);
            assert.isOk(memberRowAnon);
            const privAnon = memberRowAnon.groups.rows.find((g) => g.id === privateGroup.id);
            const pubAnon = memberRowAnon.groups.rows.find((g) => g.id === publicGroup.id);
            assert.isNull(privAnon.name);
            assert.equal(pubAnon.name, 'Open Civic Group');

            const memberView = await topicService.listTopicMemberUsers({
                topicId: topic.id,
                userId: owner.id,
                requirePublic: true,
                limit: 50
            });
            const memberRowOwner = memberView.rows.find((u) => u.id === memberUser.id);
            const privOwner = memberRowOwner.groups.rows.find((g) => g.id === privateGroup.id);
            assert.equal(privOwner.name, 'Secret Editorial Team');
        } finally {
            cosEtherpad.createTopic = origCreate;
            cosEtherpad.syncTopicWithPad = origSync;
        }
    });

    test('#326 reviewTopicReport requires edit permission on route and rejects unmoderated or resolved reports', async function () {
        const ownerAgent = request.agent(app);
        const owner = await userLib.createUserAndLogin(ownerAgent);
        const readerAgent = request.agent(app);
        const reader = await userLib.createUserAndLogin(readerAgent);
        const cosEtherpad = app.get('cosEtherpad');
        const origCreate = cosEtherpad.createTopic;
        const origSync = cosEtherpad.syncTopicWithPad;
        cosEtherpad.createTopic = async () => {};
        cosEtherpad.syncTopicWithPad = async (id) => Topic.findByPk(id);

        try {
            const topic = (await topicLib.topicCreate(ownerAgent, owner.id, 'Wave5 Review Guard Topic', Topic.STATUSES.inProgress, null, Topic.VISIBILITY.public)).body.data;
            await models.TopicMemberUser.create({ topicId: topic.id, userId: reader.id, level: models.TopicMemberUser.LEVELS.read });
            const report = await TopicReport.create({
                topicId: topic.id,
                type: TopicReport.TYPES.spam,
                text: 'Initial report text for testing',
                creatorId: reader.id,
                creatorIp: '127.0.0.1'
            });

            await readerAgent
                .post(`/api/users/${reader.id}/topics/${topic.id}/reports/${report.id}/review`)
                .send({ text: 'Trying to review as read-only user' })
                .expect(403);
        } finally {
            cosEtherpad.createTopic = origCreate;
            cosEtherpad.syncTopicWithPad = origSync;
        }

        let calledEmail = false;
        const makeSvc = (reportRow) => createTopicReportsService({
            get: (k) => {
                if (k === 'models') {
                    return {
                        sequelize: { transaction: async (fn) => fn({}), fn: (n) => n },
                        TopicReport: { findOne: async () => reportRow }
                    };
                }
                if (k === 'email') {
                    return { sendTopicReportReview: async () => { calledEmail = true; } };
                }
                return null;
            }
        }, { getById: async () => null });

        try {
            await makeSvc({ id: 'r1', moderatedReasonType: null, resolvedAt: null }).reviewTopicReport({
                topicId: 't1',
                reportId: 'r1',
                text: 'This is a valid review request text.'
            });
            assert.fail('Expected badRequest for unmoderated report');
        } catch (err) {
            assert.instanceOf(err, DomainError);
            assert.equal(err.status, 400);
        }

        try {
            await makeSvc({ id: 'r2', moderatedReasonType: 'spam', resolvedAt: new Date() }).reviewTopicReport({
                topicId: 't1',
                reportId: 'r2',
                text: 'This is a valid review request text.'
            });
            assert.fail('Expected badRequest for resolved report');
        } catch (err) {
            assert.instanceOf(err, DomainError);
            assert.equal(err.status, 400);
        }
        assert.isFalse(calledEmail);
    });

    test('#351 moderateIdeaReport notifies reporter even for anonymous ideas', async function () {
        let emailPayload = null;
        const stubApp = {
            get: (k) => {
                if (k === 'models') {
                    return {
                        sequelize: {
                            query: async (sql) => {
                                if (sql.includes('FROM "IdeaReports"')) {
                                    return [{
                                        idea: { id: 'idea-anon', updatedAt: new Date('2025-01-01T00:00:00.000Z') },
                                        report: { id: 'rep-anon', createdAt: new Date('2025-01-02T00:00:00.000Z'), creatorId: 'reporter-1' }
                                    }];
                                }
                                return [];
                            },
                            QueryTypes: { SELECT: 'SELECT', UPDATE: 'UPDATE' },
                            transaction: async (fn) => fn({})
                        },
                        Idea: {
                            findByPk: async () => ({
                                id: 'idea-anon',
                                authorId: null,
                                updatedAt: new Date('2025-01-01T00:00:00.000Z'),
                                toJSON: () => ({ id: 'idea-anon', authorId: null })
                            }),
                            build: (d) => ({ ...d })
                        },
                        Ideation: {},
                        TopicIdeation: {},
                        Topic: {},
                        User: {},
                        Folder: {},
                        FolderIdea: {},
                        IdeaAttachment: {},
                        IdeaReport: {},
                        IdeaVote: {},
                        IdeaFavourite: {},
                        Comment: {},
                        IdeaComment: {},
                        Report: {}
                    };
                }
                if (k === 'activityLogService') {
                    return { withTransaction: async (fn) => fn({}) };
                }
                if (k === 'cosActivities') {
                    return {
                        updateActivity: async () => {},
                        deleteActivity: async () => {}
                    };
                }
                if (k === 'email') {
                    return {
                        sendIdeaReportModerate: async (ideaId, report) => {
                            emailPayload = { ideaId, report };
                        }
                    };
                }
                if (k === 'logger') {
                    return { error: () => {}, info: () => {}, debug: () => {}, warn: () => {} };
                }
                return null;
            }
        };

        const ideationService = createIdeationService(stubApp);
        await ideationService.moderateIdeaReport('rep-anon', 'idea-anon', 'topic-1', { type: 'spam', text: 'Spam text' }, 'mod-1', {});
        assert.isOk(emailPayload);
        assert.equal(emailPayload.ideaId, 'idea-anon');
        assert.equal(emailPayload.report.creatorId, 'reporter-1');
        assert.equal(emailPayload.report.id, 'rep-anon');
    });

    test('#351 comments.service.moderateReport calls sendCommentReportModerate after commit', async function () {
        let called = null;
        let committed = false;
        const stubApp = {
            get: (k) => {
                if (k === 'models') {
                    return {
                        sequelize: {
                            fn: (n) => n,
                            QueryTypes: { SELECT: 'SELECT' },
                            transaction: async (fn) => {
                                await fn({});
                                committed = true;
                            },
                            query: async () => [{
                                comment: { id: 'c-1', updatedAt: new Date('2025-01-01T00:00:00.000Z') },
                                report: { id: 'r-1', createdAt: new Date('2025-01-02T00:00:00.000Z'), creatorId: 'reporter-9' }
                            }]
                        },
                        Comment: {
                            findOne: async () => ({ id: 'c-1', toJSON: () => ({ id: 'c-1' }) }),
                            update: async () => [1, { dataValues: { id: 'c-1' } }],
                            build: (d) => d
                        },
                        CommentVote: {},
                        CommentReport: {},
                        CommentAttachment: {},
                        Report: {},
                        User: {}
                    };
                }
                if (k === 'cosActivities') {
                    return {
                        updateActivity: async () => {},
                        deleteActivity: async () => {}
                    };
                }
                if (k === 'email') {
                    return {
                        sendCommentReportModerate: async (commentId, report) => {
                            called = { commentId, report, committed };
                        }
                    };
                }
                if (k === 'logger') {
                    return { error: () => {}, info: () => {}, debug: () => {}, warn: () => {} };
                }
                return null;
            }
        };

        const commentsService = createCommentsService(stubApp)({
            adapter: {
                buildParentInclude: () => ({}),
                getModerateInclude: () => [],
                resolveActivityTarget: async () => ({ id: 'topic-1' })
            }
        });

        await commentsService.moderateReport({
            commentId: 'c-1',
            reportId: 'r-1',
            type: 'abuse',
            text: 'Abusive content',
            moderatorUserId: 'mod-1',
            activityContext: {}
        });

        assert.isOk(called);
        assert.isTrue(called.committed);
        assert.equal(called.commentId, 'c-1');
        assert.equal(called.report.id, 'r-1');
        assert.equal(called.report.creatorId, 'reporter-9');
    });
});
