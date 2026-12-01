'use strict';

const chai = require('chai');
const assert = chai.assert;
const request = require('supertest');
const fs = require('fs');
const os = require('os');
const path = require('path');
const uuid = require('uuid');

const app = require('../../app');
const models = app.get('models');
const cosEtherpad = app.get('cosEtherpad');
const shared = require('../utils/shared');
const userLib = require('./lib/user')(app);

const CosHtmlToDocx = require('../../libs/cosHtmlToDocx');

const cosErrorHandler = require('../../libs/middleware/error');

const Topic = models.Topic;
const TopicMemberUser = models.TopicMemberUser;
const TopicMemberGroup = models.TopicMemberGroup;
const TopicJoin = models.TopicJoin;
const Group = models.Group;
const GroupMemberUser = models.GroupMemberUser;
const User = models.User;
const Ideation = models.Ideation;
const TopicIdeation = models.TopicIdeation;
const Discussion = models.Discussion;
const TopicDiscussion = models.TopicDiscussion;

suite('Stability Regression (Group 2 & Group 5)', function () {
    let originalSyncTopicWithPad;

    suiteSetup(async function () {
        originalSyncTopicWithPad = cosEtherpad.syncTopicWithPad;
        cosEtherpad.syncTopicWithPad = async function (topicId) {
            return Topic.findOne({ where: { id: topicId } });
        };

        await shared.syncDb();
    });

    suiteTeardown(function () {
        cosEtherpad.syncTopicWithPad = originalSyncTopicWithPad;
    });

    test('STB-01: GET topic with ?include=ideation returns ideation.question on public and auth endpoints', async function () {
        const ownerAgent = request.agent(app);
        const owner = await userLib.createUserAndLogin(ownerAgent);

        const topic = await Topic.create({
            title: 'Ideation Question Topic',
            creatorId: owner.id,
            visibility: Topic.VISIBILITY.public,
            status: Topic.STATUSES.ideation,
            padUrl: 'https://pad.test/p/' + uuid.v4()
        });
        await TopicMemberUser.create({
            topicId: topic.id,
            userId: owner.id,
            level: TopicMemberUser.LEVELS.admin
        });

        const ideation = await Ideation.create({
            creatorId: owner.id,
            question: 'What should we build?',
            deadline: new Date(Date.now() + 86400 * 1000)
        });
        await TopicIdeation.create({
            topicId: topic.id,
            ideationId: ideation.id
        });

        const publicRes = await request(app)
            .get(`/api/topics/${topic.id}?include=ideation`)
            .expect(200);
        assert.equal(publicRes.body.data.ideation.question, 'What should we build?');

        const authRes = await ownerAgent
            .get(`/api/users/${owner.id}/topics/${topic.id}?include=ideation`)
            .expect(200);
        assert.equal(authRes.body.data.ideation.question, 'What should we build?');
    });

    test('STB-02: GET /api/users/:userId/topics?orderBy=membersCount&order=desc succeeds without SQL error', async function () {
        const ownerAgent = request.agent(app);
        const owner = await userLib.createUserAndLogin(ownerAgent);

        const topic = await Topic.create({
            title: 'Members Count Sort Topic',
            creatorId: owner.id,
            visibility: Topic.VISIBILITY.private,
            status: Topic.STATUSES.inProgress,
            padUrl: 'https://pad.test/p/' + uuid.v4()
        });
        await TopicMemberUser.create({
            topicId: topic.id,
            userId: owner.id,
            level: TopicMemberUser.LEVELS.admin
        });

        const res = await ownerAgent
            .get(`/api/users/${owner.id}/topics?orderBy=membersCount&order=desc`)
            .expect(200);

        assert.isArray(res.body.data.rows);
        assert.isAtLeast(res.body.data.rows.length, 1);
    });

    test('STB-03: CosHtmlToDocx handles missing classes, style-only font-size, and blocked/corrupt images cleanly', async function () {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'docx-stability-'));
        try {
            const html = [
                '<html><body>',
                '<p style="text-align:center">Centered paragraph</p>',
                '<p class="align-unknown">Unknown alignment class</p>',
                '<p><span style="font-size:18px">Styled font size</span></p>',
                '<p><span class="font-size:">Malformed font size</span></p>',
                '<p><img src="data:image/png;base64,bm90YW5pbWFnZQ==" /></p>',
                '<p><img /></p>',
                '</body></html>'
            ].join('');

            const docxGen = new CosHtmlToDocx(html, 'Title', 'Intro', tmpDir);
            const buffer = await docxGen.processHTML();

            assert.isTrue(Buffer.isBuffer(buffer));
            assert.isAbove(buffer.length, 0);

            const docxValidImg = new CosHtmlToDocx(
                '<html><body><p><img src="data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=" /></p></body></html>',
                'Title',
                'Intro',
                tmpDir
            );
            const validImgBuffer = await docxValidImg.processHTML();
            assert.isTrue(Buffer.isBuffer(validImgBuffer));
            assert.isAbove(validImgBuffer.length, 0);

            const docxBlocked = new CosHtmlToDocx('<html><body><p><img src="http://127.0.0.1/blocked.png" /></p></body></html>', 'Title', 'Intro', tmpDir);
            let rejected = false;
            try {
                await docxBlocked.processHTML();
            } catch (err) {
                rejected = true;
                assert.match(err.message, /Only HTTPS protocol is allowed/);
            }
            assert.isTrue(rejected, 'processHTML must cleanly reject via promise rather than crashing on unhandledRejection');
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });

    test('STB-04: notifications handles null data values and resolves discussionId on object', async function () {
        const notifications = app.get('notifications');
        const ownerAgent = request.agent(app);
        const owner = await userLib.createUserAndLogin(ownerAgent);

        const topic = await Topic.create({
            title: 'Notification Stability Topic',
            creatorId: owner.id,
            visibility: Topic.VISIBILITY.public,
            status: Topic.STATUSES.inProgress,
            padUrl: 'https://pad.test/p/' + uuid.v4()
        });

        const discussion = await Discussion.create({
            creatorId: owner.id,
            question: 'Discussion question?',
            deadline: new Date(Date.now() + 86400 * 1000)
        });
        await TopicDiscussion.create({
            topicId: topic.id,
            discussionId: discussion.id
        });

        // Must not throw when activity.data contains null / primitive entries
        const nullValuesActivity = {
            actorId: owner.id,
            data: {
                type: 'Create',
                origin: null,
                extra: null,
                count: 42,
                actor: { id: owner.id, name: owner.name },
                object: { '@type': 'Topic', id: topic.id, title: topic.title }
            }
        };
        const relatedUsers = await notifications.getRelatedUsers(nullValuesActivity);
        assert.isArray(relatedUsers);

        const valuesResult = await notifications.getActivityValues(nullValuesActivity);
        assert.equal(valuesResult.values.userName, owner.name);
        assert.equal(valuesResult.values.topicTitle, topic.title);

        // Must await _getDiscussionTopicIds and read object.discussionId (not object.ideationId)
        const discussionActivity = {
            actorId: owner.id,
            data: {
                type: 'Create',
                actor: { id: owner.id, name: owner.name },
                object: {
                    '@type': 'DiscussionComment',
                    discussionId: discussion.id,
                    text: 'Comment text'
                }
            }
        };
        await notifications.sendActivityNotifications(discussionActivity);
        assert.deepEqual(discussionActivity.topicIds, [topic.id]);
    });

    test('STB-05: cosS3.getSignedUrl uses numeric X-Amz-Expires=900 and rejects on invalid config', async function () {
        const mockLogger = {
            error: () => {},
            warn: () => {},
            info: () => {},
            debug: () => {}
        };
        const mockAppValid = {
            get: (key) => {
                if (key === 'config') {
                    return {
                        storage: {
                            accessKeyId: 'AKIAIOSFODNN7EXAMPLE',
                            secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
                            region: 'eu-west-1',
                            bucket: 'test-bucket'
                        }
                    };
                }
                if (key === 'logger') return mockLogger;
                return null;
            }
        };

        const cosS3Valid = require('../../libs/cosS3')(mockAppValid);
        const signed = await cosS3Valid.getSignedUrl('test.txt', { ContentType: 'text/plain' });

        assert.isString(signed.signedRequest);
        assert.include(signed.signedRequest, 'X-Amz-Expires=900');
        assert.equal(signed.filename, 'test.txt');

        const mockAppInvalid = {
            get: (key) => {
                if (key === 'config') {
                    return {
                        storage: {
                            accessKeyId: 'AKIAIOSFODNN7EXAMPLE',
                            secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
                            region: 'eu-west-1',
                            bucket: undefined
                        }
                    };
                }
                if (key === 'logger') return mockLogger;
                return null;
            }
        };

        const cosS3Invalid = require('../../libs/cosS3')(mockAppInvalid);
        let rejected = false;
        try {
            await cosS3Invalid.getSignedUrl('test.txt', { ContentType: 'text/plain' });
        } catch (err) {
            rejected = true;
            assert.instanceOf(err, Error);
        }
        assert.isTrue(rejected, 'getSignedUrl must reject on error rather than returning an Error object');
    });

    test('STB-06: rateLimiter & speedLimiter isolate store prefixes and respect skipSuccess=false', function () {
        const rateLimiterFactory = app.get('rateLimiter');
        const speedLimiterFactory = app.get('speedLimiter');

        const rl1 = rateLimiterFactory(10);
        const rl2 = rateLimiterFactory(10);
        assert.isString(rl1.storePrefix);
        assert.isString(rl2.storePrefix);
        assert.notEqual(rl1.storePrefix, rl2.storePrefix);

        const sl1 = speedLimiterFactory(1, false);
        const sl2 = speedLimiterFactory(1);
        assert.isString(sl1.storePrefix);
        assert.isString(sl2.storePrefix);
        assert.notEqual(sl1.storePrefix, sl2.storePrefix);
        assert.strictEqual(sl1.skipSuccessfulRequests, false);
        assert.strictEqual(sl2.skipSuccessfulRequests, true);
    });

    test('STB-07: PostgreSQL triggers keep Topics.memberCount synced across user, group overlap, and soft-delete mutations', async function () {
        const ownerAgent = request.agent(app);
        const owner = await userLib.createUserAndLogin(ownerAgent);
        const user2 = await userLib.createUserAndLogin(request.agent(app));
        const user3 = await userLib.createUserAndLogin(request.agent(app));

        const topic = await Topic.create({
            title: 'Trigger MemberCount Topic',
            creatorId: owner.id,
            visibility: Topic.VISIBILITY.private,
            status: Topic.STATUSES.inProgress,
            padUrl: 'https://pad.test/p/' + uuid.v4()
        });
        await TopicMemberUser.create({
            topicId: topic.id,
            userId: owner.id,
            level: TopicMemberUser.LEVELS.admin
        });
        await topic.reload();
        assert.equal(topic.memberCount, 1);

        await TopicMemberUser.create({
            topicId: topic.id,
            userId: user2.id,
            level: TopicMemberUser.LEVELS.read
        });
        await topic.reload();
        assert.equal(topic.memberCount, 2);

        const group = await Group.create({
            name: 'Sync Trigger Group ' + uuid.v4().slice(0, 8),
            creatorId: owner.id
        });
        await GroupMemberUser.create({
            groupId: group.id,
            userId: user2.id,
            level: GroupMemberUser.LEVELS.read
        });
        await GroupMemberUser.create({
            groupId: group.id,
            userId: user3.id,
            level: GroupMemberUser.LEVELS.read
        });
        await TopicMemberGroup.create({
            topicId: topic.id,
            groupId: group.id,
            level: TopicMemberGroup.LEVELS.read
        });
        await topic.reload();
        assert.equal(topic.memberCount, 3, 'Overlapping user2 should not be double-counted');

        await TopicMemberUser.destroy({
            where: { topicId: topic.id, userId: user2.id },
            force: true
        });
        await topic.reload();
        assert.equal(topic.memberCount, 3, 'user2 still belongs via group membership');

        await group.destroy();
        await topic.reload();
        assert.equal(topic.memberCount, 1, 'Soft-deleting group removes group members from Topics.memberCount');
    });

    test('STB-08: authTokenParser caches 0 sentinel when passwordChangedAt is null and avoids repeated DB lookups', async function () {
        const agent = request.agent(app);
        const user = await userLib.createUserAndLogin(agent);
        const redisCache = app.get('redisCache') || app.get('redis');

        // Clear any stale cache key for this user so the first request populates sentinel 0
        if (redisCache?.client?.isOpen) {
            await redisCache.client.del('user:pwchanged:' + user.id);
        }

        let findByPkCount = 0;
        const originalFindByPk = User.findByPk.bind(User);
        User.findByPk = async function (id, ...rest) {
            if (id === user.id) {
                findByPkCount++;
            }
            return originalFindByPk(id, ...rest);
        };

        try {
            await agent.get('/api/users/self').expect(200);
            const firstHitCount = findByPkCount;
            assert.equal(firstHitCount, 1);

            const cachedVal = await redisCache.getPasswordChangedAt(user.id);
            assert.strictEqual(cachedVal, 0);

            await agent.get('/api/users/self').expect(200);
            assert.equal(findByPkCount, firstHitCount, 'Second request must hit Redis 0 sentinel without querying Postgres');

            // Password change timestamp later than token iat revokes session immediately
            await redisCache.setPasswordChangedAt(user.id, Date.now() + 60000);
            await agent.get('/api/users/self').expect(401);
        } finally {
            User.findByPk = originalFindByPk;
        }
    });

    test('STB-09: cosErrorHandler delegates when headersSent=true and respects err.statusCode', function () {
        let nextCalledWith = null;
        const err = Object.assign(new Error('Upstream conflict'), { statusCode: 409 });

        cosErrorHandler(
            err,
            { app, method: 'GET', path: '/test', accepts: () => true, is: () => false },
            { headersSent: true },
            (forwarded) => { nextCalledWith = forwarded; }
        );
        assert.strictEqual(nextCalledWith, err);

        let sentStatus = null;
        let sentPayload = null;
        cosErrorHandler(
            err,
            { app, method: 'GET', path: '/test', accepts: () => true, is: () => false },
            {
                headersSent: false,
                status: (code) => {
                    sentStatus = code;
                    return {
                        json: (body) => { sentPayload = body; },
                        send: (body) => { sentPayload = body; }
                    };
                }
            },
            () => {}
        );
        assert.equal(sentStatus, 409);
        assert.equal(sentPayload.status.message, 'Upstream conflict');
    });

    test('STB-10: User.language anchored regex, /api/newsletter validation, and per-email linkedData isolation', async function () {
        let languageInvalid = false;
        try {
            await User.build({ name: 'Invalid Lang User', language: '../a' }).validate();
        } catch (err) {
            languageInvalid = true;
            assert.include(err.message, 'Validation is on language failed');
        }
        assert.isTrue(languageInvalid, 'User.language must reject traversal-like values');

        const apiKey = app.get('config').api.key;
        await request(app)
            .post('/api/newsletter')
            .set('x-api-key', apiKey)
            .send({ letterName: '../../etc/passwd' })
            .expect(400);

        const emailClient = app.get('emailClient');
        const emailLib = app.get('email');
        const originalSendString = emailClient.sendString;
        const capturedLinkedData = [];

        emailClient.sendString = async function (_body, options) {
            capturedLinkedData.push(options.linkedData);
            return {};
        };

        try {
            await Promise.all([
                emailLib.sendHelpRequest({ email: 'help@example.com', description: 'Help' }),
                emailLib.sendFeedback({ message: 'Great', userId: 'u1' })
            ]);
            assert.equal(capturedLinkedData.length, 2);
            assert.notStrictEqual(capturedLinkedData[0], capturedLinkedData[1]);
        } finally {
            emailClient.sendString = originalSendString;
        }
    });

    test('STB-11: DELETE topic member enforces topic.status===closed guard via array row destructuring', async function () {
        const ownerAgent = request.agent(app);
        const owner = await userLib.createUserAndLogin(ownerAgent);
        const memberAgent = request.agent(app);
        const member = await userLib.createUserAndLogin(memberAgent);

        const topic = await Topic.create({
            title: 'Closed Topic Member Delete Guard',
            creatorId: owner.id,
            visibility: Topic.VISIBILITY.private,
            status: Topic.STATUSES.closed,
            padUrl: 'https://pad.test/p/' + uuid.v4()
        });
        await TopicJoin.create({ topicId: topic.id });
        await TopicMemberUser.create({
            topicId: topic.id,
            userId: owner.id,
            level: TopicMemberUser.LEVELS.admin
        });
        await TopicMemberUser.create({
            topicId: topic.id,
            userId: member.id,
            level: TopicMemberUser.LEVELS.read
        });

        await ownerAgent
            .delete(`/api/users/${owner.id}/topics/${topic.id}/members/users/${member.id}`)
            .expect(403);

        await memberAgent
            .delete(`/api/users/${member.id}/topics/${topic.id}/members/users/${member.id}`)
            .expect(200);
    });
});
