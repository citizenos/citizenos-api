'use strict';

const assert = require('chai').assert;
const request = require('supertest');
const app = require('../../app');
const emailLib = app.get('email');
const config = require('config');

const shared = require('../utils/shared');
const userLib = require('../api/lib/user')(app);
const topicLib = require('../api/topic-crud');
const discussionLib = require('../api/discussion');
const groupLib = require('../api/group');

const models = app.get('models');
const TopicReport = models.TopicReport;
const TopicInviteUser = models.TopicInviteUser;
const GroupMemberUser = models.GroupMemberUser;
const GroupInviteUser = models.GroupInviteUser;
const Moderator = models.Moderator;
const Comment = models.Comment;
const Report = models.Report;
const Topic = models.Topic;

const cosEtherpad = app.get('cosEtherpad');
const cosSignature = app.get('cosSignature');

suite('Email', function () {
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

    suite('User', function () {
        const agent = request.agent(app);
        let user;

        suiteSetup(async function () {
            user = await userLib.createUserAndLogin(agent, null, null, null);
        });

        test('Send Account Verification - Success', async function () {
            const token = '123';
            const result = await emailLib.sendAccountVerification(user.email, user.emailVerificationCode, token);
            if (result.errors.length) {
                throw new Error('Failed with errors' + JSON.stringify(result.errors, 2));
            }
        });

        test('Send Password Reset - Success', async function () {
            const result = await emailLib.sendPasswordReset(user.email, user.passwordResetCode);
            if (result.errors.length) {
                throw new Error('Failed with errors' + JSON.stringify(result.errors, 2));
            }
        });

    });

    suite('Topic', function () {

        suite('Invite', function () {
            const agent = request.agent(app);
            const agent2 = request.agent(app);
            let user;
            let user2;
            let group;
            let topic;

            suiteSetup(async() => {
                user = await userLib.createUserAndLogin(agent, null, null, null);
                user2 = await userLib.createUserAndLogin(agent2);
                topic = (await topicLib.topicCreate(agent, user.id, 'TEST', Topic.STATUSES.inProgress, '<html><head></head><body><h2>TEST</h2></body></html>')).body.data;
                group = (await groupLib.create(agent, user.id, 'Test Group' + Date.now(), null, null)).body.data;
            });

            test('Send topic member user invite', async function () {
                const invite = await TopicInviteUser.create(
                    {
                        topicId: topic.id,
                        creatorId: user.id,
                        userId: user2.id,
                        level: 'read'
                    }
                );

                const result = await emailLib.sendTopicMemberUserInviteCreate([invite]);
                if (result.errors.length) {
                    throw new Error('Failed with errors' + JSON.stringify(result.errors, 2));
                }
            });

            test('Send topic member group invite', async function () {
                await GroupMemberUser.create(
                    {
                        groupId: group.id,
                        userId: user2.id,
                        level: GroupMemberUser.LEVELS['read']
                    }
                );
                const result = await emailLib.sendTopicMemberGroupCreate([group.id], user.id, topic.id);

                if (result.errors.length) {
                    throw new Error('Failed with errors' + JSON.stringify(result.errors, 2));
                }
            });
        });

        suite('Report', function () {
            const agent = request.agent(app);
            const agent2 = request.agent(app);
            let user;
            let user2;
            let topic;
            let discussion;
            let report;
            let comment;
            let commentReport;

            const reportType = TopicReport.TYPES.spam;
            const reportText = 'Test reporting spam';


            suiteSetup(async function () {
                user = await userLib.createUserAndLogin(agent, null, null, null);
                user2 = await userLib.createUserAndLogin(agent2, null, null, null);
                topic = (await topicLib.topicCreate(agent, user.id, 'TEST', Topic.STATUSES.draft, '<html><head></head><body><h2>TEST</h2></body></html>')).body.data;
                discussion = (await discussionLib.discussionCreate(agent, user.id, topic.id, 'Test question?')).body.data;
                await topicLib.topicUpdate(agent, user.id, topic.id, Topic.STATUSES.inProgress);
                comment = (await discussionLib.topicCommentCreate(agent, user.id, topic.id, discussion.id, null, null, Comment.TYPES.pro, 'subject', 'text')).body.data;

                report = await TopicReport.create({
                    topicId: topic.id,
                    type: reportType,
                    text: reportText,
                    creatorId: user.id,
                    creatorIp: '127.0.0.1'
                });
                commentReport = await Report.create({
                    type: Report.TYPES.abuse,
                    text: reportText,
                    creatorId: user.id,
                    creatorIp: '127.0.0.1'
                });
                await Moderator.create({
                    userId: user2.id
                });
            });

            test('Send Topic Report - Success', async function () {
                const result = await emailLib.sendTopicReport(report);
                if (result.errors.length) {
                    throw new Error('Failed with errors' + JSON.stringify(result.errors, 2));
                }
            });

            test('Send Topic Report Moderate - Success', async function () {
                report.creator = user;
                report.topic = topic;
                report.moderatedReasonType = 'obscene';
                report.moderatedReasonText = 'obscene content';
                const result = await emailLib.sendTopicReportModerate(report);

                if (result.errors.length) {
                    throw new Error('Failed with errors' + JSON.stringify(result.errors, 2));
                }
            });

            test('Send Topic Report Review - Success', async function () {
                const result = await emailLib.sendTopicReportReview(report, 'Please review');

                if (!result || result.errors?.length) {
                    throw new Error('Failed with errors' + JSON.stringify(result.errors, 2));
                }
            });

            test('Send Comment Report - Success', async function () {
                const result = await emailLib.sendCommentReport(comment.id, commentReport);
                if (result.errors.length) {
                    throw new Error('Failed with errors' + JSON.stringify(result.errors, 2));
                }
            });
        });

        suite('Help', function () {
            test('Send Help Request - Success', async function () {
                const result = await emailLib.sendHelpRequest({email: 'test_'+Date.now()+'@test.ee', 'browser': 'random'});
                if (config.email?.provider?.name === 'noop') {
                    assert.property(result, 'to');
                    assert.property(result, 'html');
                }
            });

            test('Send Help Request - Uses config.email.supportTo, strips CRLF from replyTo, and ignores disallowed emailOptions overrides', async function () {
                const emailClient = app.get('emailClient');
                const originalSendString = emailClient.sendString;
                let capturedOptions;
                emailClient.sendString = async function (_body, options) {
                    capturedOptions = options;
                    return { to: options.to, html: '' };
                };

                try {
                    await emailLib.sendHelpRequest({
                        email: 'user@example.com\r\nBcc: evil@attacker.com',
                        description: 'Need help',
                        to: ['victim@attacker.com'],
                        from: 'spoof@attacker.com',
                        subject: 'Hijacked subject',
                        images: [{ name: 'secret', file: '/etc/passwd' }],
                        layout: '/etc/passwd'
                    });
                } finally {
                    emailClient.sendString = originalSendString;
                }

                assert.deepEqual(capturedOptions.to, [config.email.supportTo || 'support@citizenos.com']);
                assert.equal(capturedOptions.replyTo, 'user@example.comBcc: evil@attacker.com');
                assert.equal(capturedOptions.subject, 'Help request');
                assert.notEqual(capturedOptions.from, 'spoof@attacker.com');
                assert.notEqual(capturedOptions.layout, '/etc/passwd');
                assert.isFalse(capturedOptions.images.some(img => img.file === '/etc/passwd'));
                assert.equal(capturedOptions.description, 'Need help');
            });

            test('Send Feedback - Uses config.email.feedbackTo', async function () {
                const emailClient = app.get('emailClient');
                const originalSendString = emailClient.sendString;
                let capturedOptions;
                emailClient.sendString = async function (_body, options) {
                    capturedOptions = options;
                    return { to: options.to, html: '' };
                };

                try {
                    await emailLib.sendFeedback({ message: 'Great app', userId: 'u-1' });
                } finally {
                    emailClient.sendString = originalSendString;
                }

                assert.deepEqual(capturedOptions.to, [config.email.feedbackTo || 'support@citizenos.com']);
                assert.equal(capturedOptions.subject, 'Feedback');
                assert.equal(capturedOptions.message, 'Great app');
                assert.equal(capturedOptions.userId, 'u-1');
            });
        });
    });

    suite('Group', function () {
        suite('Invite', function () {
            const agent = request.agent(app);
            const agent2 = request.agent(app);
            let user;
            let user2;
            let group;
            suiteSetup(async() => {
                user = await userLib.createUserAndLogin(agent, null, null, null);
                user2 = await userLib.createUserAndLogin(agent2);
                group = (await groupLib.create(agent, user.id, 'Test Group' + Date.now(), null, null)).body.data;
            });

            test('Send group member user invite', async function () {
                const invite = await GroupInviteUser.create(
                    {
                        groupId: group.id,
                        creatorId: user.id,
                        userId: user2.id,
                        level: 'read'
                    }
                );

                const result = await emailLib.sendGroupMemberUserInviteCreate([invite]);
                if (result.errors.length) {
                    throw new Error('Failed with errors' + JSON.stringify(result.errors, 2));
                }
            });
        });
    });

    suite('Wave 4 email regressions', function () {
        const agent = request.agent(app);
        const agent2 = request.agent(app);
        const agent3 = request.agent(app);
        let creator;
        let recipientEn;
        let recipientEt;
        let untitledTopic;
        let slashTopic;

        suiteSetup(async () => {
            creator = await userLib.createUserAndLogin(agent, null, null, null);
            recipientEn = await userLib.createUserAndLogin(agent2);
            recipientEt = await userLib.createUserAndLogin(agent3);
            await models.User.update({ language: 'et' }, { where: { id: recipientEt.id } });
            await models.User.update({ language: 'en' }, { where: { id: recipientEn.id } });
            recipientEn.language = 'en';
            recipientEt.language = 'et';

            untitledTopic = await Topic.create({
                title: null,
                status: Topic.STATUSES.draft,
                visibility: Topic.VISIBILITY.private,
                creatorId: creator.id,
                padUrl: `https://pad.test/p/wave4-untitled-${Date.now()}`
            });
            slashTopic = (await topicLib.topicCreate(agent, creator.id, "Foo/Bar & 'Baz'", Topic.STATUSES.inProgress, '<p>Body</p>')).body.data;
        });

        const withSendSpy = async (fn) => {
            const emailClient = app.get('emailClient');
            const origSend = emailClient.sendString;
            const sent = [];
            emailClient.sendString = async function (body, options) {
                sent.push({ body, options: { ...options } });
                return await origSend.call(emailClient, body, options);
            };
            try {
                await fn(sent);
            } finally {
                emailClient.sendString = origSend;
            }
            return sent;
        };

        test('#145/#167 untitled draft invite uses fallback title without UUID/URL leak across locales', async function () {
            const inviteEn = await TopicInviteUser.create({
                topicId: untitledTopic.id,
                creatorId: creator.id,
                userId: recipientEn.id,
                level: 'edit'
            });
            const inviteEt = await TopicInviteUser.create({
                topicId: untitledTopic.id,
                creatorId: creator.id,
                userId: recipientEt.id,
                level: 'edit'
            });

            const sent = await withSendSpy(async () => {
                const res = await emailLib.sendTopicMemberUserInviteCreate([inviteEn, inviteEt]);
                assert.lengthOf(res.errors, 0);
            });

            assert.lengthOf(sent, 2);
            const enMail = sent.find((m) => m.options.to === recipientEn.email).options;
            const etMail = sent.find((m) => m.options.to === recipientEt.email).options;
            assert.isOk(enMail);
            assert.isOk(etMail);
            assert.notInclude(enMail.subject, untitledTopic.id);
            assert.notInclude(etMail.subject, untitledTopic.id);
            assert.notInclude(enMail.topic.title, 'http');
            assert.notInclude(etMail.topic.title, 'http');
            assert.notInclude(etMail.subject, inviteEn.id);
            assert.equal(enMail.topic.title, 'Untitled topic');
            assert.equal(etMail.topic.title, 'Pealkirjata teema');
        });

        test('#200 email subject does not HTML-escape slash, ampersand or quote', async function () {
            const sent = await withSendSpy(async () => {
                const res = await emailLib.sendTopicNotification({
                    topicIds: [slashTopic.id],
                    groupIds: [],
                    data: { type: 'Update', object: { '@type': 'Topic', id: slashTopic.id } },
                    string: 'NOTIFICATIONS.NOTIFICATION_USER_CREATE_TOPIC',
                    values: { userName: 'Alice', topicTitle: slashTopic.title }
                }, [{ id: recipientEn.id, name: 'EN', email: recipientEn.email, language: 'en' }]);
                assert.lengthOf(res.errors, 0);
            });

            assert.lengthOf(sent, 1);
            assert.include(sent[0].options.subject, "Foo/Bar & 'Baz'");
            assert.notInclude(sent[0].options.subject, '&#x2F;');
            assert.notInclude(sent[0].options.subject, '&amp;');
            assert.notInclude(sent[0].options.subject, '&#39;');
        });

        test('#221 comment, idea-comment and idea report emails include linkViewModerationGuidelines', async function () {
            const ideation = await models.Ideation.create({
                question: 'Q?',
                creatorId: creator.id
            });
            await models.TopicIdeation.create({
                topicId: slashTopic.id,
                ideationId: ideation.id
            });
            const idea = await models.Idea.create({
                ideationId: ideation.id,
                authorId: recipientEn.id,
                statement: 'Idea statement',
                description: 'Idea description',
                status: 'published'
            });
            const discussion = (await discussionLib.discussionCreate(agent, creator.id, slashTopic.id, 'Discuss Q?')).body.data;
            const comment = (await discussionLib.topicCommentCreate(agent, creator.id, slashTopic.id, discussion.id, null, null, Comment.TYPES.pro, 'Sub', 'Body')).body.data;
            const ideaComment = await Comment.create({
                subject: 'Idea reply',
                text: 'Reply body',
                type: Comment.TYPES.reply,
                creatorId: recipientEn.id
            });
            await models.IdeaComment.create({ ideaId: idea.id, commentId: ideaComment.id });
            const rep = await Report.create({ type: Report.TYPES.spam, text: 'spam', creatorId: creator.id, creatorIp: '127.0.0.1' });

            const sent = await withSendSpy(async () => {
                const res1 = await emailLib.sendCommentReport(comment.id, rep);
                assert.lengthOf(res1.errors, 0);
                const res2 = await emailLib.sendIdeaCommentReport(ideaComment.id, rep);
                assert.lengthOf(res2.errors, 0);
                const res3 = await emailLib.sendIdeaReport(idea.id, rep);
                assert.lengthOf(res3.errors, 0);
            });

            assert.isAtLeast(sent.length, 3);
            sent.forEach(({ options }) => {
                assert.equal(options.linkViewModerationGuidelines, config.email.linkViewModerationGuidelines);
            });
        });

        test('#15 sendIdeaReportModerate emails EN and ET authors and skips anonymous idea', async function () {
            const ideation = await models.Ideation.create({
                question: 'Mod Q?',
                creatorId: creator.id
            });
            await models.TopicIdeation.create({
                topicId: slashTopic.id,
                ideationId: ideation.id
            });
            const authoredIdeaEn = await models.Idea.create({
                ideationId: ideation.id,
                authorId: recipientEn.id,
                statement: 'English authored idea',
                description: 'English idea description',
                status: 'published'
            });
            const authoredIdeaEt = await models.Idea.create({
                ideationId: ideation.id,
                authorId: recipientEt.id,
                statement: 'Eestikeelne idee',
                description: 'Eestikeelne idee kirjeldus',
                status: 'published'
            });
            const anonIdea = await models.Idea.create({
                ideationId: ideation.id,
                authorId: null,
                statement: 'Anon idea',
                description: 'Desc',
                status: 'published'
            });

            const sent = await withSendSpy(async () => {
                const resEn = await emailLib.sendIdeaReportModerate(authoredIdeaEn.id, { type: 'spam', text: 'Moderated spam EN' });
                assert.lengthOf(resEn.errors, 0);
                const resEt = await emailLib.sendIdeaReportModerate(authoredIdeaEt.id, { type: 'spam', text: 'Modereeritud rämpspost ET' });
                assert.lengthOf(resEt.errors, 0);
                const anonRes = await emailLib.sendIdeaReportModerate(anonIdea.id, { type: 'spam', text: 'anon spam' });
                assert.deepEqual(anonRes, { done: [], errors: [] });
            });

            assert.lengthOf(sent, 2);
            const enMail = sent.find((m) => m.options.to === recipientEn.email).options;
            const etMail = sent.find((m) => m.options.to === recipientEt.email).options;
            assert.equal(enMail.linkViewModerationGuidelines, config.email.linkViewModerationGuidelines);
            assert.equal(etMail.linkViewModerationGuidelines, config.email.linkViewModerationGuidelines);
            assert.equal(enMail.report.moderatedReasonText, 'Moderated spam EN');
            assert.equal(etMail.report.moderatedReasonText, 'Modereeritud rämpspost ET');
        });

        test('#27 topic status change notification (inProgress -> followUp) renders EN and ET status wording', async function () {
            const notificationsService = app.get('notifications');
            const activity = {
                topicIds: [slashTopic.id],
                groupIds: [],
                data: {
                    actor: { type: 'User', id: creator.id, name: creator.name || 'Creator' },
                    type: 'Update',
                    object: { '@type': 'Topic', id: slashTopic.id, title: slashTopic.title, status: 'followUp' },
                    origin: { '@type': 'Topic', id: slashTopic.id, title: slashTopic.title, status: 'inProgress' },
                    target: { '@type': 'Topic', id: slashTopic.id, title: slashTopic.title },
                    result: [{ op: 'replace', path: '/status', value: 'followUp' }],
                    resultObject: { '@type': 'Topic', id: slashTopic.id, title: slashTopic.title, status: 'followUp' }
                }
            };
            notificationsService.buildActivityString(activity);
            await notificationsService.getActivityValues(activity);
            assert.equal(activity.string, 'NOTIFICATIONS.NOTIFICATION_USER_UPDATE_TOPIC_STATUS');

            const sent = await withSendSpy(async () => {
                const res = await emailLib.sendTopicNotification(activity, [recipientEn, recipientEt]);
                assert.lengthOf(res.errors, 0);
            });

            assert.lengthOf(sent, 2);
            const enMail = sent.find((m) => m.options.to === recipientEn.email).options;
            const etMail = sent.find((m) => m.options.to === recipientEt.email).options;
            assert.include(enMail.notificationText, 'in discussion');
            assert.include(enMail.notificationText, 'in action');
            assert.include(etMail.notificationText, 'ühisloomes');
            assert.include(etMail.notificationText, 'elluviimisel');
        });

        test('#152 multi-field topic update (title, status, endsAt) sends non-empty EN and ET emails', async function () {
            const notificationsService = app.get('notifications');
            const activity = {
                topicIds: [slashTopic.id],
                groupIds: [],
                data: {
                    actor: { type: 'User', id: creator.id, name: creator.name || 'Creator' },
                    type: 'Update',
                    object: { '@type': 'Topic', id: slashTopic.id, title: slashTopic.title },
                    origin: { '@type': 'Topic', id: slashTopic.id, title: 'Old Title', status: 'inProgress', endsAt: '2026-01-01T00:00:00.000Z' },
                    target: { '@type': 'Topic', id: slashTopic.id, title: 'Old Title' },
                    result: [
                        { op: 'replace', path: '/title', value: slashTopic.title },
                        { op: 'replace', path: '/status', value: 'voting' },
                        { op: 'replace', path: '/endsAt', value: '2027-01-01T00:00:00.000Z' }
                    ],
                    resultObject: { '@type': 'Topic', id: slashTopic.id, title: slashTopic.title, status: 'voting', endsAt: '2027-01-01T00:00:00.000Z' }
                }
            };
            notificationsService.buildActivityString(activity);
            await notificationsService.getActivityValues(activity);
            assert.equal(activity.string, 'NOTIFICATIONS.NOTIFICATION_USER_UPDATE_TOPIC_USERACTIVITYGROUP');

            const sent = await withSendSpy(async () => {
                const res = await emailLib.sendTopicNotification(activity, [recipientEn, recipientEt]);
                assert.lengthOf(res.errors, 0);
            });

            assert.lengthOf(sent, 2);
            sent.forEach(({ options }) => {
                assert.isString(options.notificationText);
                assert.isAbove(options.notificationText.trim().length, 0);
            });
        });

        test('#206 & #12/#215 group request accepted and ideation notifications render EN and ET correctly', async function () {
            const notificationsService = app.get('notifications');
            const group = (await groupLib.create(agent, creator.id, `Wave4 Group ${Date.now()}`, null, null)).body.data;

            const acceptActivity = {
                topicIds: [],
                groupIds: [group.id],
                data: {
                    actor: { type: 'User', id: creator.id, name: creator.name || 'Creator' },
                    type: 'Accept',
                    object: {
                        '@type': 'Request',
                        id: 'r-wave4',
                        object: { '@type': 'Topic', id: slashTopic.id, title: slashTopic.title }
                    },
                    target: { '@type': 'Group', id: group.id, name: group.name }
                }
            };
            notificationsService.buildActivityString(acceptActivity);
            await notificationsService.getActivityValues(acceptActivity);
            assert.equal(acceptActivity.values.topicTitle, slashTopic.title);

            const createIdeaActivity = {
                topicIds: [slashTopic.id],
                groupIds: [],
                data: {
                    actor: { type: 'User', id: creator.id, name: creator.name || 'Creator' },
                    type: 'Create',
                    object: { '@type': 'Idea', id: 'idea-w4', topicId: slashTopic.id },
                    target: { '@type': 'Ideation', id: 'ideation-w4' }
                }
            };
            notificationsService.buildActivityString(createIdeaActivity);
            await notificationsService.getActivityValues(createIdeaActivity);

            const updateIdeaCommentActivity = {
                topicIds: [slashTopic.id],
                groupIds: [],
                data: {
                    actor: { type: 'User', id: creator.id, name: creator.name || 'Creator' },
                    type: 'Update',
                    object: { '@type': 'Comment', id: 'c-w4', topicId: slashTopic.id },
                    origin: { '@type': 'Comment', id: 'c-w4', text: 'old' },
                    target: { '@type': 'Idea', id: 'idea-w4' },
                    result: [{ op: 'replace', path: '/text', value: 'new' }],
                    resultObject: { '@type': 'Comment', id: 'c-w4', text: 'new' }
                }
            };
            updateIdeaCommentActivity.string = 'NOTIFICATIONS.NOTIFICATION_USER_UPDATE_COMMENT_IDEA';
            await notificationsService.getActivityValues(updateIdeaCommentActivity);

            const sent = await withSendSpy(async () => {
                const resAccept = await emailLib.sendTopicNotification(acceptActivity, [recipientEn, recipientEt]);
                assert.lengthOf(resAccept.errors, 0);
                const resIdea = await emailLib.sendTopicNotification(createIdeaActivity, [recipientEn, recipientEt]);
                assert.lengthOf(resIdea.errors, 0);
                const resComment = await emailLib.sendTopicNotification(updateIdeaCommentActivity, [recipientEn, recipientEt]);
                assert.lengthOf(resComment.errors, 0);
            });

            assert.lengthOf(sent, 6);
            assert.include(sent[0].options.subject, slashTopic.title);
            assert.include(sent[0].options.notificationText, group.name);
            const etIdea = sent.find((m) => m.options.to === recipientEt.email && m.options.notificationText.includes('ideekorjesse'));
            assert.isOk(etIdea);
            assert.include(etIdea.options.notificationText, 'uue idee');
            assert.notInclude(etIdea.options.notificationText, 'uue teema');
            const etComment = sent.find((m) => m.options.to === recipientEt.email && m.options.notificationText.includes('vastust'));
            assert.isOk(etComment);
            assert.include(etComment.options.notificationText, 'Kasutaja');
            assert.notInclude(etComment.options.notificationText, 'User ');
        });

        test('#351 idea moderation notifies author and reporter (including anonymous idea) in EN and ET', async function () {
            const ideation = await models.Ideation.create({
                question: 'Wave 5 Ideation',
                creatorId: creator.id
            });
            await models.TopicIdeation.create({
                topicId: slashTopic.id,
                ideationId: ideation.id
            });
            const authoredIdeaEn = await models.Idea.create({
                ideationId: ideation.id,
                authorId: recipientEn.id,
                statement: 'Wave 5 Authored Idea EN',
                description: 'Desc EN',
                status: 'published'
            });
            const anonIdea = await models.Idea.create({
                ideationId: ideation.id,
                authorId: null,
                statement: 'Wave 5 Anonymous Idea',
                description: 'Anon desc',
                status: 'published'
            });

            const sent = await withSendSpy(async () => {
                const resBoth = await emailLib.sendIdeaReportModerate(authoredIdeaEn.id, {
                    id: 'rep-w5-idea-1',
                    creatorId: recipientEt.id,
                    type: 'spam',
                    text: 'Wave 5 idea spam reason'
                });
                assert.lengthOf(resBoth.errors, 0);

                const resAnon = await emailLib.sendIdeaReportModerate(anonIdea.id, {
                    id: 'rep-w5-idea-2',
                    creatorId: recipientEt.id,
                    type: 'abuse',
                    text: 'Wave 5 anonymous idea report'
                });
                assert.lengthOf(resAnon.errors, 0);

                const resSameUser = await emailLib.sendIdeaReportModerate(authoredIdeaEn.id, {
                    id: 'rep-w5-idea-3',
                    creatorId: recipientEn.id,
                    type: 'spam',
                    text: 'Self report'
                });
                assert.lengthOf(resSameUser.errors, 0);
            });

            assert.lengthOf(sent, 4);
            const authorMail = sent.find((m) => m.options.to === recipientEn.email && m.options.subject.includes('Your idea'));
            const reporterEtMail = sent.find((m) => m.options.to === recipientEt.email && m.options.report.id === 'rep-w5-idea-1');
            const anonReporterMail = sent.find((m) => m.options.to === recipientEt.email && m.options.report.id === 'rep-w5-idea-2');
            assert.isOk(authorMail);
            assert.isOk(reporterEtMail);
            assert.isOk(anonReporterMail);
            assert.include(reporterEtMail.options.subject, 'Moderaator');
            assert.equal(reporterEtMail.options.linkViewModerationGuidelines, config.email.linkViewModerationGuidelines);
        });

        test('#351 comment moderation notifies author and reporter for discussion arguments and idea replies in EN and ET', async function () {
            const discussion = await models.Discussion.create({
                question: 'Wave 5 Discussion',
                creatorId: creator.id
            });
            await models.TopicDiscussion.create({
                topicId: slashTopic.id,
                discussionId: discussion.id
            });
            const discComment = await models.Comment.create({
                type: models.Comment.TYPES.pro,
                subject: 'Wave 5 Argument',
                text: 'Discussion argument body',
                creatorId: recipientEn.id
            });
            await models.DiscussionComment.create({
                discussionId: discussion.id,
                commentId: discComment.id
            });

            const ideation = await models.Ideation.create({
                question: 'Wave 5 Reply Ideation',
                creatorId: creator.id
            });
            await models.TopicIdeation.create({
                topicId: slashTopic.id,
                ideationId: ideation.id
            });
            const idea = await models.Idea.create({
                ideationId: ideation.id,
                authorId: creator.id,
                statement: 'Wave 5 Reply Idea',
                description: 'Desc',
                status: 'published'
            });
            const ideaReply = await models.Comment.create({
                type: models.Comment.TYPES.reply,
                subject: 'Wave 5 Idea Reply',
                text: 'Idea reply body',
                creatorId: recipientEt.id
            });
            await models.IdeaComment.create({
                ideaId: idea.id,
                commentId: ideaReply.id
            });

            const sent = await withSendSpy(async () => {
                const resDisc = await emailLib.sendCommentReportModerate(discComment.id, {
                    id: 'rep-w5-disc-1',
                    creatorId: recipientEt.id,
                    type: 'abuse',
                    text: 'Discussion abuse reason'
                });
                assert.lengthOf(resDisc.errors, 0);

                const resIdeaReply = await emailLib.sendCommentReportModerate(ideaReply.id, {
                    id: 'rep-w5-reply-1',
                    creatorId: recipientEn.id,
                    type: 'spam',
                    text: 'Idea reply spam reason'
                });
                assert.lengthOf(resIdeaReply.errors, 0);
            });

            assert.lengthOf(sent, 4);
            const discAuthorEn = sent.find((m) => m.options.to === recipientEn.email && m.options.subject.includes('Your comment'));
            const discReporterEt = sent.find((m) => m.options.to === recipientEt.email && m.options.report.id === 'rep-w5-disc-1');
            const replyAuthorEt = sent.find((m) => m.options.to === recipientEt.email && m.options.subject.includes('kommentaari'));
            const replyReporterEn = sent.find((m) => m.options.to === recipientEn.email && m.options.report.id === 'rep-w5-reply-1');
            assert.isOk(discAuthorEn);
            assert.isOk(discReporterEt);
            assert.isOk(replyAuthorEt);
            assert.isOk(replyReporterEn);
            assert.include(replyReporterEn.options.linkViewTopic, `/ideation/${ideation.id}/ideas/${idea.id}`);
        });
    });
});
