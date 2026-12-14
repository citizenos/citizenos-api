'use strict';

const { assert } = require('chai');
const request = require('supertest');
const app = require('../../app');
const userLib = require('../api/lib/user')(app);
const topicLib = require('../api/topic-crud');
const discussionLib = require('../api/discussion');
const ideationLib = require('../api/ideation');

const models = app.get('models');
const { Topic, Comment } = models;
const cosEtherpad = app.get('cosEtherpad');

suite('Comments tree and scoped CommentVotes (#500)', function () {
    let origCreateTopic;
    let origSyncTopicWithPad;

    suiteSetup(function () {
        origCreateTopic = cosEtherpad.createTopic;
        cosEtherpad.createTopic = async () => {};

        origSyncTopicWithPad = cosEtherpad.syncTopicWithPad;
        cosEtherpad.syncTopicWithPad = async (topicId) => Topic.findOne({ where: { id: topicId } });
    });

    suiteTeardown(function () {
        cosEtherpad.createTopic = origCreateTopic;
        cosEtherpad.syncTopicWithPad = origSyncTopicWithPad;
    });

    test('discussion nested comment tree returns accurate per-user and public vote counts across all orderBy modes', async function () {
        const ownerAgent = request.agent(app);
        const voterAgent = request.agent(app);

        const owner = await userLib.createUserAndLogin(ownerAgent);
        const voter = await userLib.createUserAndLogin(voterAgent);

        const topic = (await topicLib.topicCreate(ownerAgent, owner.id, 'Disc Votes Topic', Topic.STATUSES.draft, null, Topic.VISIBILITY.public)).body.data;
        const discussion = (await discussionLib.discussionCreate(ownerAgent, owner.id, topic.id, 'Question?')).body.data;
        await topicLib.topicUpdate(ownerAgent, owner.id, topic.id, Topic.STATUSES.inProgress);

        const root = (await discussionLib.topicCommentCreate(
            ownerAgent,
            owner.id,
            topic.id,
            discussion.id,
            null,
            null,
            Comment.TYPES.pro,
            'Root arg',
            'Root body'
        )).body.data;

        const reply = (await discussionLib.topicCommentCreate(
            voterAgent,
            voter.id,
            topic.id,
            discussion.id,
            root.id,
            0,
            Comment.TYPES.reply,
            null,
            'Reply body'
        )).body.data;

        const nestedReply = (await discussionLib.topicCommentCreate(
            ownerAgent,
            owner.id,
            topic.id,
            discussion.id,
            reply.id,
            0,
            Comment.TYPES.reply,
            null,
            'Nested reply body'
        )).body.data;

        // Owner upvotes root, downvotes nestedReply; voter upvotes root & downvotes reply
        const v1 = (await ownerAgent
            .post(`/api/users/${owner.id}/topics/${topic.id}/discussions/${discussion.id}/comments/${root.id}/votes`)
            .send({ value: 1 })
            .expect(200)).body.data;
        assert.deepEqual(v1, { up: { count: 1, selected: true }, down: { count: 0, selected: false } });

        const v2 = (await voterAgent
            .post(`/api/users/${voter.id}/topics/${topic.id}/discussions/${discussion.id}/comments/${root.id}/votes`)
            .send({ value: 1 })
            .expect(200)).body.data;
        assert.deepEqual(v2, { up: { count: 2, selected: true }, down: { count: 0, selected: false } });

        await voterAgent
            .post(`/api/users/${voter.id}/topics/${topic.id}/discussions/${discussion.id}/comments/${reply.id}/votes`)
            .send({ value: -1 })
            .expect(200);

        await ownerAgent
            .post(`/api/users/${owner.id}/topics/${topic.id}/discussions/${discussion.id}/comments/${nestedReply.id}/votes`)
            .send({ value: -1 })
            .expect(200);

        // Toggle owner upvote on nestedReply off (downvote twice clears to 0)
        const cleared = (await ownerAgent
            .post(`/api/users/${owner.id}/topics/${topic.id}/discussions/${discussion.id}/comments/${nestedReply.id}/votes`)
            .send({ value: -1 })
            .expect(200)).body.data;
        assert.deepEqual(cleared, { up: { count: 0, selected: false }, down: { count: 0, selected: false } });

        // Authenticated list checks selection + counts at every tree depth
        for (const orderBy of ['date', 'rating', 'popularity']) {
            const listRes = await ownerAgent
                .get(`/api/users/${owner.id}/topics/${topic.id}/discussions/${discussion.id}/comments`)
                .query({ orderBy })
                .expect(200);

            assert.equal(listRes.body.data.rows.length, 1);
            const r = listRes.body.data.rows[0];
            assert.deepEqual(r.votes, { up: { count: 2, selected: true }, down: { count: 0, selected: false }, count: 2 });

            const rep = r.replies.rows[0];
            assert.deepEqual(rep.votes, { up: { count: 0, selected: false }, down: { count: 1, selected: false }, count: 1 });

            const nested = rep.replies.rows[0];
            assert.deepEqual(nested.votes, { up: { count: 0, selected: false }, down: { count: 0, selected: false }, count: 0 });
        }

        // Unauthenticated public list sees same counts and selected=false
        const pubRes = await request(app)
            .get(`/api/topics/${topic.id}/discussions/${discussion.id}/comments`)
            .query({ orderBy: 'rating' })
            .expect(200);
        const pubRoot = pubRes.body.data.rows[0];
        assert.deepEqual(pubRoot.votes, { up: { count: 2, selected: false }, down: { count: 0, selected: false }, count: 2 });
        assert.deepEqual(pubRoot.replies.rows[0].votes, { up: { count: 0, selected: false }, down: { count: 1, selected: false }, count: 1 });
    });

    test('idea comments and votes return accurate nested counts via public and auth endpoints', async function () {
        const ownerAgent = request.agent(app);
        const commenterAgent = request.agent(app);

        const owner = await userLib.createUserAndLogin(ownerAgent);
        const commenter = await userLib.createUserAndLogin(commenterAgent);

        const topic = (await topicLib.topicCreate(ownerAgent, owner.id, 'Idea Comments Votes Topic', Topic.STATUSES.draft, null, Topic.VISIBILITY.public)).body.data;
        const ideation = (await ideationLib.ideationCreate(ownerAgent, owner.id, topic.id, 'Idea Q?', null, false, false)).body.data;
        await topicLib.topicUpdate(ownerAgent, owner.id, topic.id, Topic.STATUSES.ideation);

        const idea = (await ownerAgent
            .post(`/api/users/${owner.id}/topics/${topic.id}/ideations/${ideation.id}/ideas`)
            .send({ statement: 'Idea one', description: 'Body one', status: 'published' })
            .expect(201)).body.data;

        const reply = (await commenterAgent
            .post(`/api/users/${commenter.id}/topics/${topic.id}/ideations/${ideation.id}/ideas/${idea.id}/comments`)
            .send({ type: Comment.TYPES.reply, subject: 'Idea reply', text: 'Reply text' })
            .expect(201)).body.data;

        const nested = (await ownerAgent
            .post(`/api/users/${owner.id}/topics/${topic.id}/ideations/${ideation.id}/ideas/${idea.id}/comments`)
            .send({ parentId: reply.id, parentVersion: 0, type: Comment.TYPES.reply, text: 'Nested idea reply' })
            .expect(201)).body.data;

        const voteUp = (await ownerAgent
            .post(`/api/users/${owner.id}/topics/${topic.id}/ideations/${ideation.id}/ideas/${idea.id}/comments/${reply.id}/votes`)
            .send({ value: 1 })
            .expect(200)).body.data;
        assert.deepEqual(voteUp, { up: { count: 1, selected: true }, down: { count: 0, selected: false } });

        const voteDown = (await commenterAgent
            .post(`/api/users/${commenter.id}/topics/${topic.id}/ideations/${ideation.id}/ideas/${idea.id}/comments/${nested.id}/votes`)
            .send({ value: -1 })
            .expect(200)).body.data;
        assert.deepEqual(voteDown, { up: { count: 0, selected: false }, down: { count: 1, selected: true } });

        const authList = await ownerAgent
            .get(`/api/users/${owner.id}/topics/${topic.id}/ideations/${ideation.id}/ideas/${idea.id}/comments`)
            .query({ orderBy: 'popularity' })
            .expect(200);

        const listedReply = authList.body.data.rows[0];
        assert.deepEqual(listedReply.votes, { up: { count: 1, selected: true }, down: { count: 0, selected: false }, count: 1 });
        assert.deepEqual(listedReply.replies.rows[0].votes, { up: { count: 0, selected: false }, down: { count: 1, selected: false }, count: 1 });

        const pubList = await request(app)
            .get(`/api/topics/${topic.id}/ideations/${ideation.id}/ideas/${idea.id}/comments`)
            .query({ orderBy: 'date' })
            .expect(200);
        assert.deepEqual(pubList.body.data.rows[0].votes, { up: { count: 1, selected: false }, down: { count: 0, selected: false }, count: 1 });
    });
});
