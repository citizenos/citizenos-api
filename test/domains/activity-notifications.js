'use strict';

const { assert } = require('chai');
const request = require('supertest');
const app = require('../../app');
const userLib = require('../api/lib/user')(app);
const topicLib = require('../api/topic-crud');
const discussionLib = require('../api/discussion');
const ideationLib = require('../api/ideation');
const memberLib = require('../api/lib/members')(app);

const models = app.get('models');
const { Topic, TopicMemberUser, Activity, Comment } = models;
const cosEtherpad = app.get('cosEtherpad');
const cosSignature = app.get('cosSignature');
const notifications = app.get('notifications');
const emailLib = app.get('email');
const emailClient = app.get('emailClient');

const setPreferences = async (agent, userId, topicId, preferences) => {
    return agent
        .put(`/api/users/${userId}/topics/${topicId}/notificationsettings`)
        .send({
            topicId,
            allowNotifications: true,
            preferences
        })
        .expect(200);
};

const createIdea = async (agent, userId, topicId, ideationId, payload) => {
    return agent
        .post(`/api/users/${userId}/topics/${topicId}/ideations/${ideationId}/ideas`)
        .send(payload)
        .expect(201);
};

const updateIdea = async (agent, userId, topicId, ideationId, ideaId, payload) => {
    return agent
        .put(`/api/users/${userId}/topics/${topicId}/ideations/${ideationId}/ideas/${ideaId}`)
        .send(payload)
        .expect(200);
};

suite('Activity notifications for arguments (#494) and ideas (#495)', function () {
    let origSyncTopicWithPad;
    let origCreateTopic;
    let origCreateVoteFiles;
    let origSendTopicNotification;
    let capturedSends;

    suiteSetup(function () {
        origSyncTopicWithPad = cosEtherpad.syncTopicWithPad;
        cosEtherpad.syncTopicWithPad = async (topicId) => Topic.findOne({ where: { id: topicId } });

        origCreateTopic = cosEtherpad.createTopic;
        cosEtherpad.createTopic = async () => {};

        origCreateVoteFiles = cosSignature.createVoteFiles;
        cosSignature.createVoteFiles = async () => {};

        origSendTopicNotification = emailLib.sendTopicNotification;
        emailLib.sendTopicNotification = async (activityRes, users) => {
            if (capturedSends) {
                capturedSends.push({ activityRes, users });
            }
            return { done: [], errors: [] };
        };
    });

    suiteTeardown(function () {
        cosEtherpad.syncTopicWithPad = origSyncTopicWithPad;
        cosEtherpad.createTopic = origCreateTopic;
        cosSignature.createVoteFiles = origCreateVoteFiles;
        emailLib.sendTopicNotification = origSendTopicNotification;
    });

    setup(function () {
        capturedSends = [];
    });

    test('#494: adding and replying to discussion arguments notifies DiscussionComment and TopicComment subscribers', async function () {
        const ownerAgent = request.agent(app);
        const memberDiscAgent = request.agent(app);
        const memberTopicCommentAgent = request.agent(app);
        const memberTopicOnlyAgent = request.agent(app);

        const owner = await userLib.createUserAndLogin(ownerAgent);
        const memberDisc = await userLib.createUserAndLogin(memberDiscAgent);
        const memberTopicComment = await userLib.createUserAndLogin(memberTopicCommentAgent);
        const memberTopicOnly = await userLib.createUserAndLogin(memberTopicOnlyAgent);

        const topic = (await topicLib.topicCreate(ownerAgent, owner.id, 'Discussion Notif Topic', Topic.STATUSES.draft)).body.data;
        const discussion = (await discussionLib.discussionCreate(ownerAgent, owner.id, topic.id, 'Question?')).body.data;
        await topicLib.topicUpdate(ownerAgent, owner.id, topic.id, Topic.STATUSES.inProgress);

        await memberLib.topicMemberUsersCreate(topic.id, [
            { userId: memberDisc.id, level: TopicMemberUser.LEVELS.edit },
            { userId: memberTopicComment.id, level: TopicMemberUser.LEVELS.edit },
            { userId: memberTopicOnly.id, level: TopicMemberUser.LEVELS.edit }
        ]);

        // Simulates "All actions" in UI (DiscussionComment: true, no TopicComment)
        await setPreferences(memberDiscAgent, memberDisc.id, topic.id, { DiscussionComment: true });
        await setPreferences(memberTopicCommentAgent, memberTopicComment.id, topic.id, { TopicComment: true });
        await setPreferences(memberTopicOnlyAgent, memberTopicOnly.id, topic.id, { Topic: true });

        const argument = (await discussionLib.topicCommentCreate(
            ownerAgent,
            owner.id,
            topic.id,
            discussion.id,
            null,
            null,
            Comment.TYPES.pro,
            'First argument',
            'Detailed explanation'
        )).body.data;

        const createAct = await Activity.findOne({
            where: { actorId: owner.id },
            order: [['createdAt', 'DESC']]
        });
        assert.isOk(createAct);

        capturedSends = [];
        await notifications.sendActivityNotifications(createAct.toJSON());

        assert.lengthOf(capturedSends, 1);
        const createRecipients = capturedSends[0].users.map((u) => u.id);
        assert.sameMembers(createRecipients, [memberDisc.id, memberTopicComment.id]);
        assert.equal(capturedSends[0].activityRes.string, 'NOTIFICATIONS.NOTIFICATION_USER_CREATE_COMMENT_TOPIC');

        // Reply to the argument
        await discussionLib.topicCommentCreate(
            ownerAgent,
            owner.id,
            topic.id,
            discussion.id,
            argument.id,
            0,
            Comment.TYPES.reply,
            null,
            'Reply explanation'
        );

        const replyAct = await Activity.findOne({
            where: { actorId: owner.id },
            order: [['createdAt', 'DESC']]
        });
        assert.isOk(replyAct);

        capturedSends = [];
        await notifications.sendActivityNotifications(replyAct.toJSON());

        assert.lengthOf(capturedSends, 1);
        const replyRecipients = capturedSends[0].users.map((u) => u.id);
        assert.sameMembers(replyRecipients, [memberDisc.id, memberTopicComment.id]);
        assert.equal(
            capturedSends[0].activityRes.string,
            'NOTIFICATIONS.NOTIFICATION_USER_CREATE_COMMENT_TOPIC_IN_REPLY_TO_COMMENT'
        );
    });

    test('#495: non-anonymous idea suppresses draft and notifies Idea subscribers on publish and direct create', async function () {
        const ownerAgent = request.agent(app);
        const subscriberAgent = request.agent(app);

        const owner = await userLib.createUserAndLogin(ownerAgent);
        const subscriber = await userLib.createUserAndLogin(subscriberAgent);

        const topic = (await topicLib.topicCreate(ownerAgent, owner.id, 'Ideation Notif Topic', Topic.STATUSES.draft)).body.data;
        const ideation = (await ideationLib.ideationCreate(ownerAgent, owner.id, topic.id, 'Share ideas', null, false, false)).body.data;
        await topicLib.topicUpdate(ownerAgent, owner.id, topic.id, Topic.STATUSES.ideation);

        await memberLib.topicMemberUsersCreate(topic.id, [
            { userId: subscriber.id, level: TopicMemberUser.LEVELS.edit }
        ]);
        await setPreferences(subscriberAgent, subscriber.id, topic.id, { Idea: true });

        // 1. Draft create must NOT send notification
        const draftIdea = (await createIdea(ownerAgent, owner.id, topic.id, ideation.id, {
            statement: 'Draft idea',
            description: 'Draft body',
            status: 'draft'
        })).body.data;

        const draftCreateAct = await Activity.findOne({
            where: { actorId: owner.id },
            order: [['createdAt', 'DESC']]
        });
        capturedSends = [];
        await notifications.sendActivityNotifications(draftCreateAct.toJSON());
        assert.lengthOf(capturedSends, 0);

        // 2. Updating draft while still draft must NOT send notification
        await updateIdea(ownerAgent, owner.id, topic.id, ideation.id, draftIdea.id, {
            statement: 'Draft idea updated',
            description: 'Draft body updated',
            status: 'draft'
        });

        const draftUpdateAct = await Activity.findOne({
            where: { actorId: owner.id },
            order: [['createdAt', 'DESC']]
        });
        capturedSends = [];
        await notifications.sendActivityNotifications(draftUpdateAct.toJSON());
        assert.lengthOf(capturedSends, 0);

        // 3. Publishing draft emits Create Idea activity with topicIds and notifies subscriber
        await updateIdea(ownerAgent, owner.id, topic.id, ideation.id, draftIdea.id, {
            statement: 'Published idea',
            description: 'Published body',
            status: 'published'
        });

        const publishAct = await Activity.findOne({
            where: { actorId: owner.id },
            order: [['createdAt', 'DESC']]
        });
        assert.equal(publishAct.data.type, 'Create');
        assert.equal(publishAct.data.object['@type'], 'Idea');
        assert.include(publishAct.topicIds, topic.id);

        capturedSends = [];
        await notifications.sendActivityNotifications(publishAct.toJSON());
        assert.lengthOf(capturedSends, 1);
        assert.sameMembers(capturedSends[0].users.map((u) => u.id), [subscriber.id]);
        assert.equal(capturedSends[0].activityRes.string, 'NOTIFICATIONS.NOTIFICATION_USER_CREATE_IDEA_IDEATION');
        assert.equal(capturedSends[0].activityRes.values.userName, owner.name);
        assert.equal(capturedSends[0].activityRes.values.topicTitle, topic.title);

        // 4. Direct create as published emits Create Idea activity with topicIds and notifies subscriber
        await createIdea(ownerAgent, owner.id, topic.id, ideation.id, {
            statement: 'Direct idea',
            description: 'Direct body',
            status: 'published'
        });

        const directCreateAct = await Activity.findOne({
            where: { actorId: owner.id },
            order: [['createdAt', 'DESC']]
        });
        assert.equal(directCreateAct.data.type, 'Create');
        assert.equal(directCreateAct.data.object['@type'], 'Idea');
        assert.include(directCreateAct.topicIds, topic.id);

        capturedSends = [];
        await notifications.sendActivityNotifications(directCreateAct.toJSON());
        assert.lengthOf(capturedSends, 1);
        assert.sameMembers(capturedSends[0].users.map((u) => u.id), [subscriber.id]);
        assert.equal(capturedSends[0].activityRes.string, 'NOTIFICATIONS.NOTIFICATION_USER_CREATE_IDEA_IDEATION');
    });

    test('#495: anonymous idea handles null actorId cleanly and notifies on direct publish and draft publish', async function () {
        const ownerAgent = request.agent(app);
        const subscriberAgent = request.agent(app);

        const owner = await userLib.createUserAndLogin(ownerAgent);
        const subscriber = await userLib.createUserAndLogin(subscriberAgent);

        const topic = (await topicLib.topicCreate(ownerAgent, owner.id, 'Anon Ideation Topic', Topic.STATUSES.draft)).body.data;
        const ideation = (await ideationLib.ideationCreate(ownerAgent, owner.id, topic.id, 'Anonymous ideas', null, true, true)).body.data;
        await topicLib.topicUpdate(ownerAgent, owner.id, topic.id, Topic.STATUSES.ideation);

        await memberLib.topicMemberUsersCreate(topic.id, [
            { userId: subscriber.id, level: TopicMemberUser.LEVELS.edit }
        ]);
        await setPreferences(subscriberAgent, subscriber.id, topic.id, { Idea: true });

        // Direct anonymous published idea
        const directIdea = (await createIdea(ownerAgent, owner.id, topic.id, ideation.id, {
            statement: 'Anon direct idea',
            description: 'Anon body',
            status: 'published'
        })).body.data;

        const allTopicActs = await Activity.findAll({
            order: [['createdAt', 'DESC']]
        });
        const anonDirectAct = allTopicActs.find((a) => a.data?.object?.id === directIdea.id && a.data?.type === 'Create');
        assert.isOk(anonDirectAct);
        assert.notInclude(anonDirectAct.userIds, null);
        assert.include(anonDirectAct.topicIds, topic.id);

        capturedSends = [];
        await notifications.sendActivityNotifications(anonDirectAct.toJSON());
        assert.lengthOf(capturedSends, 1);
        assert.sameMembers(capturedSends[0].users.map((u) => u.id), [subscriber.id]);
        assert.equal(capturedSends[0].activityRes.string, 'NOTIFICATIONS.NOTIFICATION_USER_CREATE_IDEA_IDEATION');
        assert.equal(capturedSends[0].activityRes.values.userName, 'Anonymous');

        // Draft -> publish in anonymous ideation
        const draftIdea = (await createIdea(ownerAgent, owner.id, topic.id, ideation.id, {
            statement: 'Anon draft idea',
            description: 'Anon draft body',
            status: 'draft'
        })).body.data;

        const anonDraftActs = await Activity.findAll({
            order: [['createdAt', 'DESC']]
        });
        const anonDraftCreateAct = anonDraftActs.find((a) => a.data?.object?.id === draftIdea.id && a.data?.type === 'Create');
        assert.isOk(anonDraftCreateAct);

        capturedSends = [];
        await notifications.sendActivityNotifications(anonDraftCreateAct.toJSON());
        assert.lengthOf(capturedSends, 0);

        await updateIdea(ownerAgent, owner.id, topic.id, ideation.id, draftIdea.id, {
            statement: 'Anon draft idea',
            description: 'Anon draft body',
            status: 'published'
        });

        const afterPublishActs = await Activity.findAll({
            order: [['createdAt', 'DESC']]
        });
        const anonPublishAct = afterPublishActs.find(
            (a) => a.data?.object?.id === draftIdea.id && a.data?.type === 'Create' && a.data?.object?.status === 'published'
        );
        assert.isOk(anonPublishAct);
        assert.notInclude(anonPublishAct.userIds, null);

        capturedSends = [];
        await notifications.sendActivityNotifications(anonPublishAct.toJSON());
        assert.lengthOf(capturedSends, 1);
        assert.sameMembers(capturedSends[0].users.map((u) => u.id), [subscriber.id]);
        assert.equal(capturedSends[0].activityRes.string, 'NOTIFICATIONS.NOTIFICATION_USER_CREATE_IDEA_IDEATION');
        assert.equal(capturedSends[0].activityRes.values.userName, 'Anonymous');
    });

    test('emailComposer sendTopicNotification isolates per-user translations without mutating activity.values', async function () {
        const origSendString = emailClient.sendString;
        const sentEmails = [];
        emailClient.sendString = async (_body, opts) => {
            sentEmails.push(opts);
            return { ok: true };
        };

        try {
            const activityRes = {
                topicIds: ['00000000-0000-0000-0000-000000000001'],
                groupIds: [],
                string: 'NOTIFICATIONS.NOTIFICATION_USER_CREATE_COMMENT_TOPIC',
                data: {
                    type: 'Create',
                    object: { '@type': 'Comment', id: 'comment-1' }
                },
                values: {
                    userName: 'Alice',
                    topicTitle: 'Shared Topic',
                    reaction: 'NOTIFICATIONS.NOTIFICATION_COMMENTVOTE_FIELD_VALUE_UP'
                }
            };

            const originalValuesSnapshot = { ...activityRes.values };

            await origSendTopicNotification(activityRes, [
                { id: 'u-et', name: 'ET User', email: 'et@example.com', language: 'et' },
                { id: 'u-en', name: 'EN User', email: 'en@example.com', language: 'en' }
            ]);

            assert.lengthOf(sentEmails, 2);
            assert.deepEqual(activityRes.values, originalValuesSnapshot);
            assert.include(sentEmails[0].notificationText, 'Alice');
            assert.include(sentEmails[1].notificationText, 'Alice');
        } finally {
            emailClient.sendString = origSendString;
        }
    });

    test('#27 single-field Topic status update appends _STATUS and #152 multi-field appends _USERACTIVITYGROUP once', async function () {
        const notificationsService = app.get('notifications');

        const statusActivity = {
            topicIds: ['t-1'],
            data: {
                actor: { type: 'User', id: 'u-1', name: 'Alice' },
                type: 'Update',
                object: { '@type': 'Topic', id: 't-1', title: 'My Topic', status: 'followUp' },
                origin: { '@type': 'Topic', id: 't-1', title: 'My Topic', status: 'inProgress' },
                target: { '@type': 'Topic', id: 't-1', title: 'My Topic' },
                result: [{ op: 'replace', path: '/status', value: 'followUp' }],
                resultObject: { '@type': 'Topic', id: 't-1', title: 'My Topic', status: 'followUp' }
            }
        };
        notificationsService.buildActivityString(statusActivity);
        await notificationsService.getActivityValues(statusActivity);
        assert.equal(statusActivity.string, 'NOTIFICATIONS.NOTIFICATION_USER_UPDATE_TOPIC_STATUS');

        const multiActivity = {
            topicIds: ['t-1'],
            data: {
                actor: { type: 'User', id: 'u-1', name: 'Alice' },
                type: 'Update',
                object: { '@type': 'Topic', id: 't-1', title: 'New' },
                origin: { '@type': 'Topic', id: 't-1', title: 'Old', intro: 'A', hashtag: 'h1' },
                target: { '@type': 'Topic', id: 't-1', title: 'Old' },
                result: [
                    { op: 'replace', path: '/title', value: 'New' },
                    { op: 'replace', path: '/intro', value: 'B' },
                    { op: 'replace', path: '/hashtag', value: 'h2' }
                ],
                resultObject: { '@type': 'Topic', id: 't-1', title: 'New', intro: 'B', hashtag: 'h2' }
            }
        };
        notificationsService.buildActivityString(multiActivity);
        await notificationsService.getActivityValues(multiActivity);
        assert.equal(multiActivity.string, 'NOTIFICATIONS.NOTIFICATION_USER_UPDATE_TOPIC_USERACTIVITYGROUP');
        assert.equal(multiActivity.values.groupCount, 3);
    });

    test('#206 getActivityValues resolves nested Request object topicTitle when topicIds is empty', async function () {
        const notificationsService = app.get('notifications');
        const activity = {
            topicIds: [],
            groupIds: ['g-1'],
            data: {
                actor: { type: 'User', id: 'u-1', name: 'Alice' },
                type: 'Accept',
                object: {
                    '@type': 'Request',
                    id: 'r-1',
                    object: { '@type': 'Topic', id: 't-nested', title: 'Nested Request Topic' }
                },
                target: { '@type': 'Group', id: 'g-1', name: 'My Group' }
            }
        };
        await notificationsService.getActivityValues(activity);
        assert.equal(activity.values.topicTitle, 'Nested Request Topic');
    });

    test('resolveTemplate merges en.json fallback keys for non-en locales', function () {
        const mail = app.get('mail');
        const resolved = mail.resolveTemplate('topicNotification', 'fr');
        assert.isOk(resolved.translations.NOTIFICATIONS.NOTIFICATION_USER_UPDATE_TOPIC_STATUS);
        assert.isOk(resolved.translations.INVITE_TOPIC.UNTITLED_TOPIC);
        assert.isOk(resolved.translations.REPORT_IDEA_MODERATE_CREATOR.SUBJECT);
    });
});
