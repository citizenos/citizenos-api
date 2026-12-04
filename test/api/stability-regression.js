'use strict';

const chai = require('chai');
const assert = chai.assert;
const request = require('supertest');
const fs = require('fs');
const os = require('os');
const path = require('path');
const uuid = require('uuid');
const { execFileSync } = require('child_process');
const AdmZip = require('adm-zip');
const Xades = require('undersign/xades');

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
const UserConnection = models.UserConnection;
const Ideation = models.Ideation;
const TopicIdeation = models.TopicIdeation;
const Discussion = models.Discussion;
const TopicDiscussion = models.TopicDiscussion;
const Vote = models.Vote;
const VoteOption = models.VoteOption;
const TopicVote = models.TopicVote;
const VoteContainerFile = models.VoteContainerFile;
const Signature = models.Signature;
const Op = models.Sequelize.Op;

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

    const createTestEidCertBase64 = function (issuerCn = 'SK ID Solutions EID-Q 2024E') {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sign-flow-cert-'));
        try {
            const caKey = path.join(tmpDir, 'ca.key');
            const caCert = path.join(tmpDir, 'ca.crt');
            const leafKey = path.join(tmpDir, 'leaf.key');
            const leafCsr = path.join(tmpDir, 'leaf.csr');
            const leafCert = path.join(tmpDir, 'leaf.crt');

            execFileSync('openssl', [
                'req', '-x509', '-newkey', 'rsa:2048',
                '-nodes', '-keyout', caKey, '-out', caCert, '-days', '1', '-utf8',
                '-subj', `/C=EE/O=SK ID Solutions AS/organizationIdentifier=NTREE-10747013/CN=${issuerCn}`
            ], { stdio: 'ignore' });
            execFileSync('openssl', [
                'req', '-new', '-newkey', 'rsa:2048',
                '-nodes', '-keyout', leafKey, '-out', leafCsr, '-utf8',
                '-subj', '/C=EE/SN=TEST/GN=USER/serialNumber=PNOEE-38001085718/CN=TEST,USER,38001085718'
            ], { stdio: 'ignore' });
            execFileSync('openssl', [
                'x509', '-req', '-in', leafCsr, '-CA', caCert, '-CAkey', caKey,
                '-CAcreateserial', '-out', leafCert, '-days', '1'
            ], { stdio: 'ignore' });

            return fs.readFileSync(leafCert, 'utf8')
                .replace(/-----BEGIN CERTIFICATE-----/g, '')
                .replace(/-----END CERTIFICATE-----/g, '')
                .replace(/\s+/g, '');
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    };

    test('SIGN-01: Smart-ID commits VoteContainerFile (hääl.docx) and Signature BEFORE smartId.signature runs and responds without delay', async function () {
        const ownerAgent = request.agent(app);
        const owner = await userLib.createUserAndLogin(ownerAgent);
        const cosSignature = app.get('cosSignature');
        const smartId = app.get('smartId');

        const topic = await Topic.create({
            title: 'Smart-ID Ordering Topic',
            description: '<p>Vote description</p>',
            creatorId: owner.id,
            visibility: Topic.VISIBILITY.private,
            status: Topic.STATUSES.voting,
            padUrl: 'https://pad.test/p/' + uuid.v4()
        });
        await TopicJoin.create({ topicId: topic.id });
        await TopicMemberUser.create({ topicId: topic.id, userId: owner.id, level: TopicMemberUser.LEVELS.admin });

        const vote = await Vote.create({ authType: Vote.AUTH_TYPES.hard, type: Vote.TYPES.regular });
        await TopicVote.create({ topicId: topic.id, voteId: vote.id });
        const voteOpt = await VoteOption.create({ voteId: vote.id, value: 'Yes' });
        await cosSignature.createVoteFiles(topic, vote, [voteOpt]);

        const certBase64 = createTestEidCertBase64();
        const origGetUserCert = smartId.getUserCertificate;
        const origSignature = smartId.signature;
        const events = [];

        smartId.getUserCertificate = async function () {
            events.push('getUserCertificate');
            return certBase64;
        };
        smartId.signature = async function (_pid, _countryCode, sessionHashBase64) {
            events.push('signature');
            const voterFiles = await VoteContainerFile.findAll({
                where: { voteId: vote.id, hash: { [Op.ne]: null } }
            });
            assert.equal(voterFiles.length, 1, 'hääl.docx must be committed BEFORE smartId.signature is called');
            assert.equal(voterFiles[0].fileName, 'hääl.docx');

            const allSignatures = await Signature.findAll({ order: [['createdAt', 'DESC']] });
            const matchingSig = allSignatures.find((sig) => {
                try {
                    return Xades.parse(sig.data).signableHash.toString('base64') === sessionHashBase64;
                } catch {
                    return false;
                }
            });
            assert.isOk(matchingSig, 'Matching XAdES Signature row must be committed BEFORE smartId.signature is called');

            return {
                sessionId: 'mock-smartid-session-' + uuid.v4(),
                challengeID: '1234',
                sessionHash: sessionHashBase64
            };
        };

        try {
            const startedAt = Date.now();
            const res = await ownerAgent
                .post(`/api/users/${owner.id}/topics/${topic.id}/votes/${vote.id}`)
                .send({
                    options: [{ id: voteOpt.id, optionId: voteOpt.id, value: 'Yes' }],
                    pid: '38001085718',
                    countryCode: 'EE'
                })
                .expect(200);
            const elapsedMs = Date.now() - startedAt;

            assert.equal(res.body.status.code, 20001);
            assert.equal(res.body.data.challengeID, '1234');
            assert.isString(res.body.data.token);
            assert.deepEqual(events, ['getUserCertificate', 'signature']);
            assert.isBelow(elapsedMs, 950, 'Response must not be delayed by artificial 1000ms setTimeout');
        } finally {
            smartId.getUserCertificate = origGetUserCert;
            smartId.signature = origSignature;
        }
    });

    test('SIGN-02: Mobile-ID commits documents BEFORE mobileId.signature and cleans up prepared rows on signing init failure', async function () {
        const ownerAgent = request.agent(app);
        const owner = await userLib.createUserAndLogin(ownerAgent);
        const cosSignature = app.get('cosSignature');
        const mobileId = app.get('mobileId');

        const topic = await Topic.create({
            title: 'Mobile-ID Ordering Topic',
            description: '<p>Vote description</p>',
            creatorId: owner.id,
            visibility: Topic.VISIBILITY.private,
            status: Topic.STATUSES.voting,
            padUrl: 'https://pad.test/p/' + uuid.v4()
        });
        await TopicJoin.create({ topicId: topic.id });
        await TopicMemberUser.create({ topicId: topic.id, userId: owner.id, level: TopicMemberUser.LEVELS.admin });

        const vote = await Vote.create({ authType: Vote.AUTH_TYPES.hard, type: Vote.TYPES.regular });
        await TopicVote.create({ topicId: topic.id, voteId: vote.id });
        const voteOpt = await VoteOption.create({ voteId: vote.id, value: 'Yes' });
        await cosSignature.createVoteFiles(topic, vote, [voteOpt]);

        const certBase64 = createTestEidCertBase64();
        const origGetUserCert = mobileId.getUserCertificate;
        const origSignature = mobileId.signature;
        const countBefore = await Signature.count();
        let observedCommittedFiles = 0;

        mobileId.getUserCertificate = async function () {
            return certBase64;
        };
        mobileId.signature = async function (_pid, _phone, sessionHashBase64) {
            const voterFiles = await VoteContainerFile.findAll({
                where: { voteId: vote.id, hash: { [Op.ne]: null } }
            });
            observedCommittedFiles = voterFiles.length;
            const matched = (await Signature.findAll()).some((sig) => {
                try {
                    return Xades.parse(sig.data).signableHash.toString('base64') === sessionHashBase64;
                } catch {
                    return false;
                }
            });
            assert.isTrue(matched, 'Matching XAdES Signature must be committed BEFORE mobileId.signature is called');
            throw new Error('Bad Request');
        };

        try {
            await ownerAgent
                .post(`/api/users/${owner.id}/topics/${topic.id}/votes/${vote.id}`)
                .send({
                    options: [{ id: voteOpt.id, optionId: voteOpt.id, value: 'Yes' }],
                    pid: '38001085718',
                    phoneNumber: '+37250000001'
                })
                .expect(400);

            assert.equal(observedCommittedFiles, 1);
            const remainingFiles = await VoteContainerFile.count({
                where: { voteId: vote.id, hash: { [Op.ne]: null } }
            });
            assert.equal(remainingFiles, 0, 'Prepared hääl.docx must be cleaned up on mobileId.signature failure');
            assert.equal(await Signature.count(), countBefore, 'Prepared Signature row must be cleaned up on failure');
        } finally {
            mobileId.getUserCertificate = origGetUserCert;
            mobileId.signature = origSignature;
        }
    });

    test('SIGN-03: GET /status returns HTTP 200 code 20001 immediately when Smart-ID returns state RUNNING', async function () {
        const ownerAgent = request.agent(app);
        const owner = await userLib.createUserAndLogin(ownerAgent);
        const cosSignature = app.get('cosSignature');
        const smartId = app.get('smartId');

        const topic = await Topic.create({
            title: 'Smart-ID Status Running Topic',
            description: '<p>Vote description</p>',
            creatorId: owner.id,
            visibility: Topic.VISIBILITY.private,
            status: Topic.STATUSES.voting,
            padUrl: 'https://pad.test/p/' + uuid.v4()
        });
        await TopicJoin.create({ topicId: topic.id });
        await TopicMemberUser.create({ topicId: topic.id, userId: owner.id, level: TopicMemberUser.LEVELS.admin });

        const vote = await Vote.create({ authType: Vote.AUTH_TYPES.hard, type: Vote.TYPES.regular });
        await TopicVote.create({ topicId: topic.id, voteId: vote.id });
        const voteOpt = await VoteOption.create({ voteId: vote.id, value: 'Yes' });
        await cosSignature.createVoteFiles(topic, vote, [voteOpt]);

        const certBase64 = createTestEidCertBase64();
        const origGetUserCert = smartId.getUserCertificate;
        const origSignature = smartId.signature;
        const origStatusSign = smartId.statusSign;
        let statusCalls = 0;

        smartId.getUserCertificate = async function () {
            return certBase64;
        };
        smartId.signature = async function (_pid, _cc, sessionHashBase64) {
            return {
                sessionId: 'mock-session-running-' + uuid.v4(),
                challengeID: '4321',
                sessionHash: sessionHashBase64
            };
        };
        smartId.statusSign = async function () {
            statusCalls += 1;
            return { state: 'RUNNING' };
        };

        try {
            const initRes = await ownerAgent
                .post(`/api/users/${owner.id}/topics/${topic.id}/votes/${vote.id}`)
                .send({
                    options: [{ id: voteOpt.id, optionId: voteOpt.id, value: 'Yes' }],
                    pid: '38001085718',
                    countryCode: 'EE'
                })
                .expect(200);

            const statusRes = await ownerAgent
                .get(`/api/users/${owner.id}/topics/${topic.id}/votes/${vote.id}/status`)
                .query({ token: initRes.body.data.token })
                .expect(200);

            assert.equal(statusRes.body.status.code, 20001);
            assert.equal(statusRes.body.status.message, 'Signing in progress');
            assert.equal(statusCalls, 1, 'GET /status must not loop recursively when status is RUNNING');
        } finally {
            smartId.getUserCertificate = origGetUserCert;
            smartId.signature = origSignature;
            smartId.statusSign = origStatusSign;
        }
    });

    test('SIGN-04: signUserBdoc strictly requires exact hash match for hääl.docx and refuses wrong-voter fallback', async function () {
        const cosSignature = app.get('cosSignature');
        const ownerAgent = request.agent(app);
        const owner = await userLib.createUserAndLogin(ownerAgent);

        const topic = await Topic.create({
            title: 'Hash Lookup Topic',
            description: '<p>Vote description</p>',
            creatorId: owner.id,
            visibility: Topic.VISIBILITY.private,
            status: Topic.STATUSES.voting,
            padUrl: 'https://pad.test/p/' + uuid.v4()
        });
        await TopicJoin.create({ topicId: topic.id });
        const vote = await Vote.create({ authType: Vote.AUTH_TYPES.hard, type: Vote.TYPES.regular });
        await TopicVote.create({ topicId: topic.id, voteId: vote.id });
        const voteOpt = await VoteOption.create({ voteId: vote.id, value: 'Yes' });
        await cosSignature.createVoteFiles(topic, vote, [voteOpt]);

        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sign04-'));
        try {
            const caKey = path.join(tmpDir, 'ca.key');
            const caCert = path.join(tmpDir, 'ca.crt');
            const leafKey = path.join(tmpDir, 'leaf.key');
            const leafCsr = path.join(tmpDir, 'leaf.csr');
            const leafCert = path.join(tmpDir, 'leaf.crt');

            execFileSync('openssl', [
                'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:secp384r1',
                '-nodes', '-keyout', caKey, '-out', caCert, '-days', '1', '-utf8',
                '-subj', '/C=EE/O=SK ID Solutions AS/organizationIdentifier=NTREE-10747013/CN=SK ID Solutions EID-Q 2024E'
            ], { stdio: 'ignore' });
            execFileSync('openssl', [
                'req', '-new', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:secp384r1',
                '-nodes', '-keyout', leafKey, '-out', leafCsr, '-utf8',
                '-subj', '/C=EE/SN=TEST/GN=USER/serialNumber=PNOEE-38001085718/CN=TEST,USER,38001085718'
            ], { stdio: 'ignore' });
            execFileSync('openssl', [
                'x509', '-req', '-in', leafCsr, '-CA', caCert, '-CAkey', caKey,
                '-CAcreateserial', '-out', leafCert, '-days', '1'
            ], { stdio: 'ignore' });

            const certBase64 = fs.readFileSync(leafCert, 'utf8')
                .replace(/-----BEGIN CERTIFICATE-----/g, '')
                .replace(/-----END CERTIFICATE-----/g, '')
                .replace(/\s+/g, '');
            const certHex = Buffer.from(certBase64, 'base64').toString('hex');

            // Create another voter's hääl.docx row on the same voteId
            await VoteContainerFile.create({
                voteId: vote.id,
                fileName: 'hääl.docx',
                mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
                content: Buffer.from('other-voter-docx'),
                hash: 'other-voter-hash'
            });

            const prepared = await cosSignature.signInitIdCard(vote.id, owner.id, [voteOpt], new Date(), certHex);
            assert.isString(prepared.hash);

            // Corrupt/remove only this voter's hash row while leaving other-voter-hash in DB
            await VoteContainerFile.destroy({ where: { voteId: vote.id, hash: prepared.hash }, force: true });

            let missingRejected = false;
            try {
                await cosSignature.getUserContainer(vote.id, owner.id, [voteOpt], prepared.hash);
            } catch (err) {
                missingRejected = err.message.includes('Vote file with hash');
            }
            assert.isTrue(missingRejected, 'getUserContainer must fail instead of falling back to another voter hääl.docx');
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });

    test('SIGN-05: Smart-ID uses /certificatechoice -> /signature/document/{documentNumber} and reuses cached documentNumber', async function () {
        await UserConnection.destroy({
            where: {
                connectionId: [UserConnection.CONNECTION_IDS.smartid, UserConnection.CONNECTION_IDS.esteid],
                connectionUserId: ['PNOEE-38001085718', '38001085718']
            },
            force: true
        });
        const ownerAgent = request.agent(app);
        const owner = await userLib.createUserAndLogin(ownerAgent);
        const cosSignature = app.get('cosSignature');
        const smartId = app.get('smartId');

        const topic = await Topic.create({
            title: 'Smart-ID DocumentNumber Topic',
            description: '<p>Vote description</p>',
            creatorId: owner.id,
            visibility: Topic.VISIBILITY.private,
            status: Topic.STATUSES.voting,
            padUrl: 'https://pad.test/p/' + uuid.v4()
        });
        await TopicJoin.create({ topicId: topic.id });
        await TopicMemberUser.create({ topicId: topic.id, userId: owner.id, level: TopicMemberUser.LEVELS.admin });

        const vote = await Vote.create({ authType: Vote.AUTH_TYPES.hard, type: Vote.TYPES.regular });
        await TopicVote.create({ topicId: topic.id, voteId: vote.id });
        const voteOpt = await VoteOption.create({ voteId: vote.id, value: 'Yes' });
        await cosSignature.createVoteFiles(topic, vote, [voteOpt]);

        const certBase64 = createTestEidCertBase64('TEST of SK ID Solutions EID-Q 2024E');
        const origPost = smartId.client.post.bind(smartId.client);
        const origGetSessionStatus = smartId.getSessionStatus.bind(smartId);
        const origStatusAuth = smartId.statusAuth.bind(smartId);

        const docNumber = 'PNOEE-38001085718-MOCK-Q';
        const postPaths = [];
        let pollAttempts = 0;

        smartId.client.post = async function (reqPath) {
            postPaths.push(reqPath);
            if (reqPath.startsWith('/authentication/pno/')) {
                return { data: { sessionID: 'auth-sess-1' } };
            }
            if (reqPath === '/certificatechoice/pno/EE/38001085718') {
                return { data: { sessionID: 'cert-pno-sess-1' } };
            }
            if (reqPath === `/certificatechoice/document/${encodeURIComponent(docNumber)}`) {
                return { data: { sessionID: 'cert-doc-sess-1' } };
            }
            if (reqPath === `/signature/document/${encodeURIComponent(docNumber)}`) {
                return { data: { sessionID: 'sig-doc-sess-1' } };
            }
            throw new Error(`Unexpected POST path: ${reqPath}`);
        };
        smartId.getSessionStatus = async function (sessionId) {
            if (sessionId === 'cert-pno-sess-1') {
                pollAttempts += 1;
                if (pollAttempts === 1) {
                    return { state: 'RUNNING' };
                }
                return {
                    state: 'COMPLETE',
                    result: { endResult: 'OK', documentNumber: docNumber },
                    cert: { value: certBase64, certificateLevel: 'QUALIFIED' }
                };
            }
            if (sessionId === 'cert-doc-sess-1') {
                return {
                    state: 'COMPLETE',
                    result: { endResult: 'OK', documentNumber: docNumber },
                    cert: { value: certBase64, certificateLevel: 'QUALIFIED' }
                };
            }
            throw new Error(`Unexpected session status lookup: ${sessionId}`);
        };
        smartId.statusAuth = async function () {
            return {
                state: 'COMPLETE',
                result: { endResult: 'OK', documentNumber: docNumber },
                personalInfo: { firstName: 'USER', lastName: 'TEST', pid: '38001085718', country: 'EE' }
            };
        };

        try {
            // 1. First Smart-ID vote without cached documentNumber (and RUNNING polled once)
            const res1 = await ownerAgent
                .post(`/api/users/${owner.id}/topics/${topic.id}/votes/${vote.id}`)
                .send({
                    options: [{ id: voteOpt.id, optionId: voteOpt.id, value: 'Yes' }],
                    pid: '38001085718',
                    countryCode: 'EE'
                })
                .expect(200);

            assert.equal(res1.body.status.code, 20001);
            assert.match(res1.body.data.challengeID, /^\d{4}$/);
            assert.equal(pollAttempts, 2, 'Should poll RUNNING session until COMPLETE');
            assert.deepEqual(postPaths, [
                '/certificatechoice/pno/EE/38001085718',
                `/signature/document/${encodeURIComponent(docNumber)}`
            ]);

            // 2. Smart-ID auth stores documentNumber on UserConnection, then second vote uses cached documentNumber
            postPaths.length = 0;
            await UserConnection.create({
                userId: owner.id,
                connectionId: UserConnection.CONNECTION_IDS.smartid,
                connectionUserId: 'PNOEE-38001085718',
                connectionData: { pid: '38001085718', country: 'EE' }
            });
            const authAgent = request.agent(app);
            const authInit = await authAgent
                .post('/api/auth/smartid/init')
                .send({ pid: '38001085718', countryCode: 'EE' })
                .expect(200);
            await authAgent
                .get('/api/auth/smartid/status')
                .query({ token: authInit.body.data.token })
                .expect(200);

            const savedConn = await UserConnection.findOne({
                where: { userId: owner.id, connectionId: UserConnection.CONNECTION_IDS.smartid }
            });
            assert.equal(savedConn.connectionData.documentNumber, docNumber);

            postPaths.length = 0;
            const res2 = await ownerAgent
                .post(`/api/users/${owner.id}/topics/${topic.id}/votes/${vote.id}`)
                .send({
                    options: [{ id: voteOpt.id, optionId: voteOpt.id, value: 'Yes' }],
                    pid: '38001085718',
                    countryCode: 'EE'
                })
                .expect(200);

            assert.equal(res2.body.status.code, 20001);
            assert.deepEqual(postPaths, [
                `/certificatechoice/document/${encodeURIComponent(docNumber)}`,
                `/signature/document/${encodeURIComponent(docNumber)}`
            ]);
        } finally {
            smartId.client.post = origPost;
            smartId.getSessionStatus = origGetSessionStatus;
            smartId.statusAuth = origStatusAuth;
            await UserConnection.destroy({
                where: { userId: owner.id, connectionId: [UserConnection.CONNECTION_IDS.smartid, UserConnection.CONNECTION_IDS.esteid] },
                force: true
            });
        }
    });

    test('SIGN-06: Smart-ID falls back cleanly on stale cached documentNumber and unsupported /signature/document', async function () {
        await UserConnection.destroy({
            where: {
                connectionId: [UserConnection.CONNECTION_IDS.smartid, UserConnection.CONNECTION_IDS.esteid],
                connectionUserId: ['PNOEE-38001085718', '38001085718']
            },
            force: true
        });
        const ownerAgent = request.agent(app);
        const owner = await userLib.createUserAndLogin(ownerAgent);
        const cosSignature = app.get('cosSignature');
        const smartId = app.get('smartId');

        const topic = await Topic.create({
            title: 'Smart-ID Fallback Topic',
            description: '<p>Vote description</p>',
            creatorId: owner.id,
            visibility: Topic.VISIBILITY.private,
            status: Topic.STATUSES.voting,
            padUrl: 'https://pad.test/p/' + uuid.v4()
        });
        await TopicJoin.create({ topicId: topic.id });
        await TopicMemberUser.create({ topicId: topic.id, userId: owner.id, level: TopicMemberUser.LEVELS.admin });

        const vote = await Vote.create({ authType: Vote.AUTH_TYPES.hard, type: Vote.TYPES.regular });
        await TopicVote.create({ topicId: topic.id, voteId: vote.id });
        const voteOpt = await VoteOption.create({ voteId: vote.id, value: 'Yes' });
        await cosSignature.createVoteFiles(topic, vote, [voteOpt]);

        const certBase64 = createTestEidCertBase64('TEST of SK ID Solutions EID-Q 2024E');
        const origPost = smartId.client.post.bind(smartId.client);
        const origGetSessionStatus = smartId.getSessionStatus.bind(smartId);

        const staleDocNum = 'PNOEE-38001085718-OLD-Q';
        const freshDocNum = 'PNOEE-38001085718-NEW-Q';
        let postPaths = [];
        let signatureDocumentReturns404 = false;

        await UserConnection.create({
            userId: owner.id,
            connectionId: UserConnection.CONNECTION_IDS.smartid,
            connectionUserId: 'PNOEE-38001085718',
            connectionData: { pid: '38001085718', country: 'EE', documentNumber: staleDocNum }
        });

        smartId.client.post = async function (reqPath) {
            postPaths.push(reqPath);
            if (reqPath === `/certificatechoice/document/${encodeURIComponent(staleDocNum)}`) {
                const err = new Error('Not Found');
                err.response = { status: 404, data: { message: 'Not Found', code: 404 } };
                throw err;
            }
            if (reqPath === '/certificatechoice/pno/EE/38001085718') {
                return { data: { sessionID: 'cert-pno-fresh' } };
            }
            if (reqPath === `/signature/document/${encodeURIComponent(freshDocNum)}`) {
                if (signatureDocumentReturns404) {
                    const err = new Error('Not Found');
                    err.response = { status: 404, data: { message: 'Not Found', code: 404 } };
                    throw err;
                }
                return { data: { sessionID: 'sig-doc-fresh' } };
            }
            if (reqPath === '/signature/pno/EE/38001085718') {
                return { data: { sessionID: 'sig-pno-fallback' } };
            }
            throw new Error(`Unexpected POST path: ${reqPath}`);
        };
        smartId.getSessionStatus = async function (sessionId) {
            if (sessionId === 'cert-pno-fresh') {
                return {
                    state: 'COMPLETE',
                    result: { endResult: 'OK', documentNumber: freshDocNum },
                    cert: { value: certBase64, certificateLevel: 'QUALIFIED' }
                };
            }
            throw new Error(`Unexpected session status lookup: ${sessionId}`);
        };

        try {
            // 1. Stale documentNumber falls back to /certificatechoice/pno -> /signature/document/{freshDocNum}
            const res1 = await ownerAgent
                .post(`/api/users/${owner.id}/topics/${topic.id}/votes/${vote.id}`)
                .send({
                    options: [{ id: voteOpt.id, optionId: voteOpt.id, value: 'Yes' }],
                    pid: '38001085718',
                    countryCode: 'EE'
                })
                .expect(200);

            assert.equal(res1.body.status.code, 20001);
            assert.deepEqual(postPaths, [
                `/certificatechoice/document/${encodeURIComponent(staleDocNum)}`,
                '/certificatechoice/pno/EE/38001085718',
                `/signature/document/${encodeURIComponent(freshDocNum)}`
            ]);

            // 2. Proxy without /signature/document returns 404 -> falls back to /signature/pno
            postPaths = [];
            signatureDocumentReturns404 = true;
            const res2 = await ownerAgent
                .post(`/api/users/${owner.id}/topics/${topic.id}/votes/${vote.id}`)
                .send({
                    options: [{ id: voteOpt.id, optionId: voteOpt.id, value: 'Yes' }],
                    pid: '38001085718',
                    countryCode: 'EE'
                })
                .expect(200);

            assert.equal(res2.body.status.code, 20001);
            assert.match(res2.body.data.challengeID, /^\d{4}$/);
            assert.deepEqual(postPaths, [
                `/certificatechoice/document/${encodeURIComponent(staleDocNum)}`,
                '/certificatechoice/pno/EE/38001085718',
                `/signature/document/${encodeURIComponent(freshDocNum)}`,
                '/signature/pno/EE/38001085718'
            ]);
        } finally {
            smartId.client.post = origPost;
            smartId.getSessionStatus = origGetSessionStatus;
            await UserConnection.destroy({
                where: { userId: owner.id, connectionId: [UserConnection.CONNECTION_IDS.smartid, UserConnection.CONNECTION_IDS.esteid] },
                force: true
            });
        }
    });

    const extractDocxTextAndParagraphs = function (docxBuffer) {
        const zip = new AdmZip(docxBuffer);
        const xml = zip.readAsText('word/document.xml');
        const paragraphs = [...xml.matchAll(/<w:p\b[^>]*>([\s\S]*?)<\/w:p>/g)].map((pMatch) => {
            const runs = [...pMatch[1].matchAll(/<w:r\b[^>]*>([\s\S]*?)<\/w:r>/g)].map((rMatch) => ({
                bold: /<w:b(?:\s|\/|>)/.test(rMatch[1]),
                italics: /<w:i(?:\s|\/|>)/.test(rMatch[1]),
                text: [...rMatch[1].matchAll(/<w:t[^>]*>([^<]*)<\/w:t>/g)].map((t) => t[1]).join('')
            }));
            return {
                text: runs.map((r) => r.text).join(''),
                runs
            };
        });
        const fullText = paragraphs.map((p) => p.text).join('\n');
        return { xml, paragraphs, fullText };
    };

    test('DOCX-01: CosHtmlToDocx preserves Etherpad formatting, ignores styles, handles fragments and div-wrapped lists without style leaks', async function () {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'docx-ep-'));
        try {
            const epHtml = [
                '<!DOCTYPE HTML><html><body>',
                '<style>.author-a { color: red; }</style>',
                '<h1>Alapealkiri</h1><br>',
                'Tavaline <b>b-paks</b> ja <strong>strong-paks</strong> ning <i>i-kursiiv</i> ja <em>em-kursiiv</em>.<br>',
                '<span class="color:red font-size:18">Punane suur</span><br>',
                '<ul class="bullet"><li><b>Esimene</b> ja tavaline</li><li>Teine</li></ul>',
                '<div><p>Div sisene lõik</p><ul><li>Div sisene list</li></ul></div>',
                '</body></html>'
            ].join('');

            const doc1 = new CosHtmlToDocx(epHtml, 'Teema pealkiri', 'Sissejuhatus', tmpDir);
            const buf1 = await doc1.processHTML();
            const parsed1 = extractDocxTextAndParagraphs(buf1);

            assert.include(parsed1.fullText, 'Teema pealkiri');
            assert.include(parsed1.fullText, 'Sissejuhatus');
            assert.include(parsed1.fullText, 'Alapealkiri');
            assert.include(parsed1.fullText, 'Tavaline b-paks ja strong-paks ning i-kursiiv ja em-kursiiv.');
            assert.include(parsed1.fullText, 'Punane suur');
            assert.include(parsed1.fullText, 'Esimene ja tavaline');
            assert.include(parsed1.fullText, 'Teine');
            assert.include(parsed1.fullText, 'Div sisene lõik');
            assert.include(parsed1.fullText, 'Div sisene list');
            assert.notInclude(parsed1.fullText, '.author-a');

            // Verify bold does NOT leak from <b>Esimene</b> onto sibling text " ja tavaline"
            const listPara = parsed1.paragraphs.find((p) => p.text.includes('Esimene ja tavaline'));
            assert.isOk(listPara);
            const firstRun = listPara.runs.find((r) => r.text.includes('Esimene'));
            const siblingRun = listPara.runs.find((r) => r.text.includes('ja tavaline'));
            assert.isTrue(firstRun.bold);
            assert.isFalse(siblingRun.bold);

            // Verify bare HTML fragment without <body> still renders content
            const doc2 = new CosHtmlToDocx('<p>Fragment ilma body tagita</p>', 'Pealkiri 2', 'Sissejuhatus 2', tmpDir);
            const parsed2 = extractDocxTextAndParagraphs(await doc2.processHTML());
            assert.include(parsed2.fullText, 'Pealkiri 2');
            assert.include(parsed2.fullText, 'Sissejuhatus 2');
            assert.include(parsed2.fullText, 'Fragment ilma body tagita');
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });

    test('DOCX-02: Draft voting wizard syncs Etherpad content and regenerates VoteContainerFiles when published', async function () {
        const etherpadClient = app.get('etherpadClient');
        const suiteSyncMock = cosEtherpad.syncTopicWithPad;
        const origGetHTMLAsync = etherpadClient.getHTMLAsync;
        cosEtherpad.syncTopicWithPad = originalSyncTopicWithPad;

        const epBodies = new Map();
        etherpadClient.getHTMLAsync = async function ({ padID }) {
            return { html: epBodies.get(padID) || '<!DOCTYPE HTML><html><body></body></html>' };
        };

        try {
            const ownerAgent = request.agent(app);
            const owner = await userLib.createUserAndLogin(ownerAgent);

            // 1. Eager draft creation (empty body, just like FE vote-create wizard)
            const createTopicRes = await ownerAgent
                .post(`/api/users/${owner.id}/topics`)
                .send({
                    description: '<html><head></head><body></body></html>',
                    status: Topic.STATUSES.draft,
                    visibility: Topic.VISIBILITY.private
                })
                .expect(201);
            const topicId = createTopicRes.body.data.id;

            // 2. Eager vote creation on empty draft
            const createVoteRes = await ownerAgent
                .post(`/api/users/${owner.id}/topics/${topicId}/votes`)
                .send({
                    description: 'Kas toetad ettepanekut?',
                    type: Vote.TYPES.regular,
                    authType: Vote.AUTH_TYPES.hard,
                    options: [{ value: 'Yes' }, { value: 'No' }]
                })
                .expect(201);
            const voteId = createVoteRes.body.data.id;

            // 3. User writes content into Etherpad while editing draft
            epBodies.set(
                topicId,
                '<!DOCTYPE HTML><html><body><h1>Oluline põhjendus</h1><br>Etherpadi põhitekst hääletuse dokumendis.<br></body></html>'
            );

            // 4. User fills title & intro and publishes to voting
            await ownerAgent
                .patch(`/api/users/${owner.id}/topics/${topicId}`)
                .send({
                    title: 'Avaldatud hääletuse pealkiri',
                    intro: 'Lühike sissejuhatus',
                    status: Topic.STATUSES.voting
                })
                .expect(204);

            const dbTopic = await Topic.findByPk(topicId);
            assert.include(dbTopic.description, 'Etherpadi põhitekst hääletuse dokumendis.');

            const docFiles = await VoteContainerFile.findAll({
                where: { voteId, fileName: 'document.docx', hash: null }
            });
            assert.equal(docFiles.length, 1, 'Publishing draft must refresh document.docx without leaving duplicates');

            const parsedDocx = extractDocxTextAndParagraphs(docFiles[0].content);
            assert.include(parsedDocx.fullText, 'Avaldatud hääletuse pealkiri');
            assert.include(parsedDocx.fullText, 'Lühike sissejuhatus');
            assert.include(parsedDocx.fullText, 'Oluline põhjendus');
            assert.include(parsedDocx.fullText, 'Etherpadi põhitekst hääletuse dokumendis.');
        } finally {
            etherpadClient.getHTMLAsync = origGetHTMLAsync;
            cosEtherpad.syncTopicWithPad = suiteSyncMock;
        }
    });

    test('DOCX-03: Creating vote on inProgress topic persists Etherpad content and topic DOCX download includes latest pad content', async function () {
        const etherpadClient = app.get('etherpadClient');
        const suiteSyncMock = cosEtherpad.syncTopicWithPad;
        const origGetHTMLAsync = etherpadClient.getHTMLAsync;
        cosEtherpad.syncTopicWithPad = originalSyncTopicWithPad;

        const epBodies = new Map();
        etherpadClient.getHTMLAsync = async function ({ padID }) {
            return { html: epBodies.get(padID) || '<!DOCTYPE HTML><html><body></body></html>' };
        };

        try {
            const ownerAgent = request.agent(app);
            const owner = await userLib.createUserAndLogin(ownerAgent);

            const createTopicRes = await ownerAgent
                .post(`/api/users/${owner.id}/topics`)
                .send({
                    title: 'Olemasoleva arutelu pealkiri',
                    intro: 'Arutelu sissejuhatus',
                    status: Topic.STATUSES.inProgress,
                    visibility: Topic.VISIBILITY.private
                })
                .expect(201);
            const topicId = createTopicRes.body.data.id;

            // Update Etherpad HTML before vote is created
            epBodies.set(
                topicId,
                '<!DOCTYPE HTML><html><body>Värskendatud Etherpadi sisu enne hääletust.<br></body></html>'
            );

            const createVoteRes = await ownerAgent
                .post(`/api/users/${owner.id}/topics/${topicId}/votes`)
                .send({
                    description: 'Kas kinnitada?',
                    type: Vote.TYPES.regular,
                    authType: Vote.AUTH_TYPES.hard,
                    options: [{ value: 'Yes' }, { value: 'No' }]
                })
                .expect(201);
            const voteId = createVoteRes.body.data.id;

            const dbTopic = await Topic.findByPk(topicId);
            assert.equal(dbTopic.status, Topic.STATUSES.voting);
            assert.include(dbTopic.description, 'Värskendatud Etherpadi sisu enne hääletust.');

            const docFile = await VoteContainerFile.findOne({
                where: { voteId, fileName: 'document.docx', hash: null }
            });
            assert.isOk(docFile);
            const voteDocx = extractDocxTextAndParagraphs(docFile.content);
            assert.include(voteDocx.fullText, 'Värskendatud Etherpadi sisu enne hääletust.');

            // Also test topic /download endpoint when DB description was cleared (self-heals from Etherpad)
            await Topic.update({ description: '<html><body></body></html>' }, { where: { id: topicId } });
            epBodies.set(
                topicId,
                '<!DOCTYPE HTML><html><body>Allalaaditava DOCX värske Etherpadi sisu.<br></body></html>'
            );

            const downloadRes = await ownerAgent
                .get(`/api/users/${owner.id}/topics/${topicId}/download`)
                .buffer(true)
                .parse((res, cb) => {
                    const chunks = [];
                    res.on('data', (chunk) => chunks.push(chunk));
                    res.on('end', () => cb(null, Buffer.concat(chunks)));
                })
                .expect(200);

            assert.equal(
                downloadRes.headers['content-type'],
                'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
            );
            const downloadedDocx = extractDocxTextAndParagraphs(downloadRes.body);
            assert.include(downloadedDocx.fullText, 'Olemasoleva arutelu pealkiri');
            assert.include(downloadedDocx.fullText, 'Arutelu sissejuhatus');
            assert.include(downloadedDocx.fullText, 'Allalaaditava DOCX värske Etherpadi sisu.');
        } finally {
            etherpadClient.getHTMLAsync = origGetHTMLAsync;
            cosEtherpad.syncTopicWithPad = suiteSyncMock;
        }
    });

    test('DOCX-04: Etherpad pad update webhook fetches HEAD HTML instead of stale baseRev', async function () {
        const config = app.get('config');
        const etherpadClient = app.get('etherpadClient');
        const suiteSyncMock = cosEtherpad.syncTopicWithPad;
        const origGetHTMLAsync = etherpadClient.getHTMLAsync;
        cosEtherpad.syncTopicWithPad = originalSyncTopicWithPad;

        const observedParams = [];
        etherpadClient.getHTMLAsync = async function (params) {
            observedParams.push(params);
            if (params.rev !== undefined) {
                return { html: '<!DOCTYPE HTML><html><body></body></html>' };
            }
            return { html: '<!DOCTYPE HTML><html><body>Uus webhooki HEAD sisu<br></body></html>' };
        };

        try {
            const ownerAgent = request.agent(app);
            const owner = await userLib.createUserAndLogin(ownerAgent);
            const topic = await Topic.create({
                title: 'Webhook Head Sync Topic',
                status: Topic.STATUSES.draft,
                description: '<!DOCTYPE HTML><html><body></body></html>',
                visibility: Topic.VISIBILITY.private,
                creatorId: owner.id,
                padUrl: 'https://dev.p.citizenos.com/p/test-head-sync'
            });

            await request(app)
                .post('/api/internal/notifications/pads/update')
                .set('X-API-KEY', config.api.key)
                .send({
                    pads: {
                        [topic.id]: [
                            {
                                userId: owner.id,
                                rev: 0,
                                ip: '127.0.0.1'
                            }
                        ]
                    }
                })
                .expect(200);

            assert.isAbove(observedParams.length, 0);
            assert.isUndefined(observedParams[0].rev, 'Webhook sync must not pass baseRev to getHTMLAsync');

            const updated = await Topic.findByPk(topic.id);
            assert.include(updated.description, 'Uus webhooki HEAD sisu');
        } finally {
            etherpadClient.getHTMLAsync = origGetHTMLAsync;
            cosEtherpad.syncTopicWithPad = suiteSyncMock;
        }
    });
});
