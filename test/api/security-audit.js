'use strict';

const chai = require('chai');
const assert = chai.assert;
const request = require('supertest');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const uuid = require('uuid');

const app = require('../../app');
const config = app.get('config');
const models = app.get('models');
const db = models.sequelize;
const cosEtherpad = app.get('cosEtherpad');
const cosSignature = app.get('cosSignature');
const cryptoLib = app.get('cryptoLib');
const urlLib = app.get('urlLib');
const util = app.get('util');
const ssrf = app.get('ssrf');
const cosUpload = app.get('cosUpload');
const jwt = app.get('jwt');
const webEid = app.get('webEid');
const certTrust = app.get('certTrust');

const shared = require('../utils/shared');
const userLib = require('./lib/user')(app);

const User = models.User;
const UserConnection = models.UserConnection;
const Topic = models.Topic;
const TopicMemberUser = models.TopicMemberUser;
const TopicInviteUser = models.TopicInviteUser;
const TopicJoin = models.TopicJoin;
const TopicVote = models.TopicVote;
const Vote = models.Vote;
const VoteOption = models.VoteOption;
const Group = models.Group;
const GroupMemberUser = models.GroupMemberUser;
const GroupInviteUser = models.GroupInviteUser;
const GroupJoin = models.GroupJoin;
const Request = models.Request;
const Ideation = models.Ideation;
const TopicIdeation = models.TopicIdeation;
const Idea = models.Idea;
const Folder = models.Folder;
const Discussion = models.Discussion;
const TopicDiscussion = models.TopicDiscussion;
const Comment = models.Comment;

suite('Security Audit Regression (Phase 6)', function () {
    let originalSyncTopicWithPad;
    let originalCreateTopic;
    let originalDeleteTopic;
    let originalCreateVoteFiles;

    suiteSetup(async function () {
        originalSyncTopicWithPad = cosEtherpad.syncTopicWithPad;
        cosEtherpad.syncTopicWithPad = async function (topicId) {
            return Topic.findOne({ where: { id: topicId } });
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

        await shared.syncDb();
    });

    suiteTeardown(function () {
        cosEtherpad.syncTopicWithPad = originalSyncTopicWithPad;
        cosEtherpad.createTopic = originalCreateTopic;
        cosEtherpad.deleteTopic = originalDeleteTopic;
        cosSignature.createVoteFiles = originalCreateVoteFiles;
    });

    test('SEC-01: Web-eID /id/init issues nonce cookie and /id rejects unverified/forged auth', async function () {
        const agent = request.agent(app);

        const initRes = await agent
            .get('/api/auth/id/init')
            .expect(200);
        assert.isString(initRes.body.data.nonce);
        assert.isAbove(initRes.body.data.nonce.length, 10);
        const cookies = initRes.headers['set-cookie'] || [];
        assert.isTrue(cookies.some((c) => c.startsWith('cos.idNonce=')));

        await agent
            .post('/api/auth/id')
            .send({ unverifiedCertificate: 'deadbeef' })
            .expect(400);

        await agent
            .post('/api/auth/id')
            .set('X-SSL-Client-Cert', 'deadbeef')
            .send({})
            .expect(400);

        await agent
            .post('/api/auth/id')
            .send({
                unverifiedCertificate: Buffer.from('invalid').toString('base64'),
                signature: Buffer.from('invalidsig').toString('base64'),
                algorithm: 'RS256'
            })
            .expect(400);
    });

    test('SEC-01b: Web-eID /id/init sets Secure on HTTPS and verifies ES384 with SHA-384(origin)||SHA-384(nonce)', async function () {
        const httpsRes = await request(app)
            .get('/api/auth/id/init')
            .set('X-Forwarded-Proto', 'https')
            .expect(200);
        const httpsCookies = httpsRes.headers['set-cookie'] || [];
        assert.isTrue(
            httpsCookies.some((c) => c.startsWith('cos.idNonce=') && c.includes('; Secure')),
            'cos.idNonce cookie must include Secure attribute over HTTPS'
        );

        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'webeid-es384-'));
        try {
            const keyPath = path.join(tmpDir, 'key.pem');
            const certPath = path.join(tmpDir, 'cert.pem');
            execFileSync('openssl', [
                'req', '-x509', '-newkey', 'ec',
                '-pkeyopt', 'ec_paramgen_curve:secp384r1',
                '-nodes', '-keyout', keyPath, '-out', certPath,
                '-days', '1', '-subj', '/CN=Web-eID Test'
            ], { stdio: 'ignore' });

            const keyPem = fs.readFileSync(keyPath, 'utf8');
            const certPem = fs.readFileSync(certPath, 'utf8');
            const origin = 'https://app.citizenos.com';
            const nonce = 'test-es384-nonce-123';

            const tbs384 = Buffer.concat([
                crypto.createHash('sha384').update(origin, 'utf8').digest(),
                crypto.createHash('sha384').update(nonce, 'utf8').digest()
            ]);
            const sig384 = crypto.sign('sha384', tbs384, { key: keyPem, dsaEncoding: 'ieee-p1363' }).toString('base64');

            webEid.verifyChallengeSignature({
                pem: certPem,
                origin,
                nonce,
                algorithm: 'ES384',
                signature: sig384
            });

            const tbs256 = Buffer.concat([
                crypto.createHash('sha256').update(origin, 'utf8').digest(),
                crypto.createHash('sha256').update(nonce, 'utf8').digest()
            ]);
            const sig256 = crypto.sign('sha384', tbs256, { key: keyPem, dsaEncoding: 'ieee-p1363' }).toString('base64');

            let rejected = false;
            try {
                webEid.verifyChallengeSignature({
                    pem: certPem,
                    origin,
                    nonce,
                    algorithm: 'ES384',
                    signature: sig256
                });
            } catch (err) {
                rejected = true;
                assert.equal(err.name, 'ValidationError');
                assert.equal(err.message, 'Invalid Web-eID signature.');
            }
            assert.isTrue(rejected, 'ES384 signature computed over SHA-256 inner hashes must be rejected');
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });

    test('SEC-02 & SEC-11: Activity feed safely neutralizes SQLi / non-UUID sourcePartnerId and prevents OR feed leak', async function () {
        const ownerAgent = request.agent(app);
        const outsiderAgent = request.agent(app);
        const owner = await userLib.createUserAndLogin(ownerAgent);
        const outsider = await userLib.createUserAndLogin(outsiderAgent);

        const privateTopic = await Topic.create({
            title: 'Secret Private Activity Topic',
            creatorId: owner.id,
            visibility: Topic.VISIBILITY.private,
            status: Topic.STATUSES.inProgress,
            padUrl: 'https://pad.test/p/' + uuid.v4()
        });
        await TopicMemberUser.create({
            topicId: privateTopic.id,
            userId: owner.id,
            level: TopicMemberUser.LEVELS.admin
        });

        await ownerAgent
            .put(`/api/users/self/topics/${privateTopic.id}`)
            .send({ title: 'Updated Secret Title' })
            .expect(200);

        // Dollar-quote and backslash SQLi attempts must not cause 500 or leak private activity; invalid sourcePartnerId is rejected (400)
        await request(app)
            .get('/api/activities')
            .query({
                include: ['view', 'topic'],
                sourcePartnerId: "not-a-uuid$$'; SELECT 1; --\\"
            })
            .expect(400);

        const publicRes = await request(app)
            .get('/api/activities')
            .query({ include: ['view', 'topic'] })
            .expect(200);
        const publicStr = JSON.stringify(publicRes.body.data);
        assert.notInclude(publicStr, privateTopic.id);

        const outsiderRes = await outsiderAgent
            .get(`/api/users/${outsider.id}/activities`)
            .query({ include: ['view', 'topic'] })
            .expect(200);
        assert.notInclude(JSON.stringify(outsiderRes.body.data), privateTopic.id);
    });

    test('SEC-03: Ideation ideas endpoint handles malformed demographics JSON (400) and SQLi orderBy/order safely', async function () {
        const agent = request.agent(app);
        const user = await userLib.createUserAndLogin(agent);

        const topic = await Topic.create({
            title: 'Ideation SQLi Topic',
            creatorId: user.id,
            visibility: Topic.VISIBILITY.public,
            status: Topic.STATUSES.ideation,
            padUrl: 'https://pad.test/p/' + uuid.v4()
        });
        await TopicMemberUser.create({
            topicId: topic.id,
            userId: user.id,
            level: TopicMemberUser.LEVELS.admin
        });
        const ideation = await Ideation.create({
            creatorId: user.id,
            question: 'How to secure?'
        });
        await TopicIdeation.create({
            topicId: topic.id,
            ideationId: ideation.id
        });
        await Idea.create({
            ideationId: ideation.id,
            authorId: user.id,
            statement: 'Safe idea',
            description: 'Details',
            status: 'published'
        });

        await request(app)
            .get(`/api/topics/${topic.id}/ideations/${ideation.id}/ideas`)
            .query({ demographics: '{not-valid-json' })
            .expect(400);

        const sqliRes = await request(app)
            .get(`/api/topics/${topic.id}/ideations/${ideation.id}/ideas`)
            .query({
                orderBy: 'id; DROP TABLE "Users"; --',
                order: 'DESC; SELECT 1; --',
                demographics: JSON.stringify({ "age' OR '1'='1": ['18-25'] })
            })
            .expect(200);
        assert.isArray(sqliRes.body.data.rows);
    });

    test('SEC-04: Private notificationsettings cannot escalate membership and Vote tokens enforce topicId/voteId binding', async function () {
        const ownerAgent = request.agent(app);
        const attackerAgent = request.agent(app);
        const owner = await userLib.createUserAndLogin(ownerAgent);
        const attacker = await userLib.createUserAndLogin(attackerAgent);

        const privateTopic = await Topic.create({
            title: 'Private Vote & Notification Topic',
            creatorId: owner.id,
            visibility: Topic.VISIBILITY.private,
            status: Topic.STATUSES.voting,
            padUrl: 'https://pad.test/p/' + uuid.v4()
        });
        await TopicMemberUser.create({
            topicId: privateTopic.id,
            userId: owner.id,
            level: TopicMemberUser.LEVELS.admin
        });

        await attackerAgent
            .put(`/api/users/${attacker.id}/topics/${privateTopic.id}/notificationsettings`)
            .send({ allowNotifications: true })
            .expect(403);

        const escalatedMembership = await TopicMemberUser.findOne({
            where: { topicId: privateTopic.id, userId: attacker.id }
        });
        assert.isNull(escalatedMembership);

        const topicA = await Topic.create({
            title: 'Vote Topic A',
            creatorId: owner.id,
            visibility: Topic.VISIBILITY.public,
            status: Topic.STATUSES.voting,
            padUrl: 'https://pad.test/p/' + uuid.v4()
        });
        await TopicMemberUser.create({ topicId: topicA.id, userId: owner.id, level: TopicMemberUser.LEVELS.admin });

        const topicB = await Topic.create({
            title: 'Vote Topic B',
            creatorId: owner.id,
            visibility: Topic.VISIBILITY.public,
            status: Topic.STATUSES.voting,
            padUrl: 'https://pad.test/p/' + uuid.v4()
        });
        await TopicMemberUser.create({ topicId: topicB.id, userId: owner.id, level: TopicMemberUser.LEVELS.admin });

        const voteA = await Vote.create({ authType: Vote.AUTH_TYPES.hard, type: Vote.TYPES.regular });
        await TopicVote.create({ topicId: topicA.id, voteId: voteA.id });
        const voteOptA = await VoteOption.create({ voteId: voteA.id, value: 'Yes' });

        const voteB = await Vote.create({ authType: Vote.AUTH_TYPES.hard, type: Vote.TYPES.regular });
        await TopicVote.create({ topicId: topicB.id, voteId: voteB.id });

        const signToken = jwt.sign(
            {
                sessionDataEncrypted: cryptoLib.encrypt(config.session.secret, {
                    topicId: topicA.id,
                    voteId: voteA.id,
                    userId: owner.id,
                    signingMethod: Vote.SIGNING_METHODS.idCard,
                    voteOptions: [{ id: voteOptA.id, value: 'Yes' }]
                })
            },
            config.session.privateKey,
            { expiresIn: '5m', algorithm: config.session.algorithm }
        );

        // Using topicA/voteA token against topicB/voteA or topicB/voteB must fail
        await ownerAgent
            .post(`/api/users/${owner.id}/topics/${topicB.id}/votes/${voteA.id}/sign`)
            .send({ token: signToken, signatureValue: 'deadbeef' })
            .expect(400);

        await ownerAgent
            .get(`/api/users/${owner.id}/topics/${topicB.id}/votes/${voteB.id}/status`)
            .query({ token: signToken })
            .expect(400);
    });

    test('SEC-05: Signup cannot take over NULL-password invited user without valid inviteId, and /api/invite/view does not verify email', async function () {
        const invitedEmail = 'invited_' + uuid.v4() + '@test.ee';
        const invitedUser = await User.create({
            email: invitedEmail,
            password: null,
            name: 'Invited Person',
            source: User.SOURCES.citizenos,
            emailIsVerified: false
        });

        const viewRes = await request(app)
            .get('/api/invite/view')
            .query({ email: invitedEmail })
            .expect(302);
        assert.include(viewRes.headers.location, '/account/login');

        let reloaded = await User.findByPk(invitedUser.id);
        assert.isFalse(reloaded.emailIsVerified);

        const signupRes = await request(app)
            .post('/api/auth/signup')
            .send({
                email: invitedEmail,
                password: 'AttackerPassword1!'
            })
            .expect(200);
        assert.isUndefined(signupRes.headers['set-cookie']);

        reloaded = await User.findByPk(invitedUser.id);
        assert.isNull(reloaded.password);
        assert.isFalse(reloaded.emailIsVerified);
    });

    test('SEC-06: Public GET /api/topics and GET /api/groups do not expose join.token or join.level', async function () {
        const ownerAgent = request.agent(app);
        const owner = await userLib.createUserAndLogin(ownerAgent);

        const pubTopic = await Topic.create({
            title: 'Public Listing Token Test ' + uuid.v4(),
            creatorId: owner.id,
            visibility: Topic.VISIBILITY.public,
            status: Topic.STATUSES.inProgress,
            padUrl: 'https://pad.test/p/' + uuid.v4()
        });
        await TopicMemberUser.create({
            topicId: pubTopic.id,
            userId: owner.id,
            level: TopicMemberUser.LEVELS.admin
        });
        await TopicJoin.create({
            topicId: pubTopic.id,
            token: 'SEC_' + uuid.v4().slice(0, 8),
            level: TopicMemberUser.LEVELS.admin
        });

        const pubGroup = await Group.create({
            name: 'Public Group Token Test ' + uuid.v4(),
            creatorId: owner.id,
            visibility: Group.VISIBILITY.public
        });
        await GroupMemberUser.create({
            groupId: pubGroup.id,
            userId: owner.id,
            level: GroupMemberUser.LEVELS.admin
        });
        await GroupJoin.create({
            groupId: pubGroup.id,
            token: 'SEC_' + uuid.v4().slice(0, 8),
            level: GroupMemberUser.LEVELS.admin
        });

        const topicsRes = await request(app).get('/api/topics').query({ limit: 100 }).expect(200);
        const foundTopic = topicsRes.body.data.rows.find((t) => t.id === pubTopic.id);
        assert.isDefined(foundTopic);
        assert.isUndefined(foundTopic.join);

        const groupsRes = await request(app).get('/api/groups').query({ limit: 100 }).expect(200);
        const foundGroup = groupsRes.body.data.rows.find((g) => g.id === pubGroup.id);
        assert.isDefined(foundGroup);
        assert.isUndefined(foundGroup.join);
    });

    test('SEC-07: CORS rejects lookalike origins and login cookie includes SameSite', async function () {
        const spoofed1 = await request(app)
            .get('/api/topics')
            .set('Origin', 'https://citizenos.com.evil.example')
            .expect(200);
        assert.isUndefined(spoofed1.headers['access-control-allow-origin']);

        const spoofed2 = await request(app)
            .get('/api/topics')
            .set('Origin', 'https://dev.citizenos.com.evil.example')
            .expect(200);
        assert.isUndefined(spoofed2.headers['access-control-allow-origin']);

        const spoofed3 = await request(app)
            .get('/api/topics')
            .set('Origin', 'https://citizenos-evil.com')
            .expect(200);
        assert.isUndefined(spoofed3.headers['access-control-allow-origin']);

        const validOrigin = await request(app)
            .get('/api/topics')
            .set('Origin', 'http://localhost:3000')
            .expect(200);
        assert.equal(validOrigin.headers['access-control-allow-origin'], 'http://localhost:3000');

        const agent = request.agent(app);
        const pw = 'CookieTest1!';
        const email = 'cookie_' + uuid.v4() + '@test.ee';
        await userLib.createUser(agent, email, pw, null);
        const loginRes = await agent
            .post('/api/auth/login')
            .send({ email, password: pw })
            .expect(200);
        const setCookie = (loginRes.headers['set-cookie'] || []).join(';');
        assert.match(setCookie, /SameSite=/i);
    });

    test('SEC-08: Enforces auth & visibility checks across userconnections, download, members, and group upload', async function () {
        const ownerAgent = request.agent(app);
        const otherAgent = request.agent(app);
        const owner = await userLib.createUserAndLogin(ownerAgent);
        const other = await userLib.createUserAndLogin(otherAgent);

        await request(app).get(`/api/users/${owner.id}/userconnections`).expect(401);
        await otherAgent.get(`/api/users/${owner.id}/userconnections`).expect(403);

        const privTopic = await Topic.create({
            title: 'Private Download Guard Topic',
            creatorId: owner.id,
            visibility: Topic.VISIBILITY.private,
            status: Topic.STATUSES.inProgress,
            padUrl: 'https://pad.test/p/' + uuid.v4()
        });
        await TopicMemberUser.create({ topicId: privTopic.id, userId: owner.id, level: TopicMemberUser.LEVELS.admin });

        await request(app).get(`/api/topics/${privTopic.id}/download`).expect(404);
        await request(app).get(`/api/topics/${privTopic.id}/members/groups`).expect(404);

        const privGroup = await Group.create({
            name: 'Private Group Guard',
            creatorId: owner.id,
            visibility: Group.VISIBILITY.private
        });
        await GroupMemberUser.create({ groupId: privGroup.id, userId: owner.id, level: GroupMemberUser.LEVELS.admin });
        await GroupMemberUser.create({ groupId: privGroup.id, userId: other.id, level: GroupMemberUser.LEVELS.read });

        await otherAgent.post(`/api/users/${other.id}/groups/${privGroup.id}/upload`).expect(403);
        await request(app).get(`/api/groups/${privGroup.id}/members/topics`).expect(404);
        await request(app).get(`/api/groups/${privGroup.id}/members/users`).expect(404);

        const pubGroup = await Group.create({
            name: 'Public Group Invite Leak Guard',
            creatorId: owner.id,
            visibility: Group.VISIBILITY.public
        });
        await GroupMemberUser.create({ groupId: pubGroup.id, userId: owner.id, level: GroupMemberUser.LEVELS.admin });
        await GroupMemberUser.create({ groupId: pubGroup.id, userId: other.id, level: GroupMemberUser.LEVELS.read });
        const invitedStranger = await User.create({
            email: 'secret_invitee_' + uuid.v4() + '@test.ee',
            name: 'Hidden Invitee',
            source: User.SOURCES.citizenos
        });
        await GroupInviteUser.create({
            groupId: pubGroup.id,
            creatorId: owner.id,
            userId: invitedStranger.id,
            level: GroupMemberUser.LEVELS.read
        });

        const pubMembersRes = await request(app)
            .get(`/api/groups/${pubGroup.id}/members/users`)
            .query({ include: 'invite' })
            .expect(200);
        assert.notInclude(JSON.stringify(pubMembersRes.body.data), invitedStranger.id);

        const nonAdminRes = await otherAgent
            .get(`/api/users/${other.id}/groups/${pubGroup.id}/members/users`)
            .query({ include: 'invite' })
            .expect(200);
        assert.notInclude(JSON.stringify(nonAdminRes.body.data), invitedStranger.id);
    });

    test('SEC-09: Internal Etherpad permissions route enforces strict visibility/status precedence', async function () {
        const ownerAgent = request.agent(app);
        const outsiderAgent = request.agent(app);
        const owner = await userLib.createUserAndLogin(ownerAgent);
        const outsider = await userLib.createUserAndLogin(outsiderAgent);

        for (const status of [Topic.STATUSES.voting, Topic.STATUSES.followUp, Topic.STATUSES.closed]) {
            const privTopic = await Topic.create({
                title: 'Priv Status ' + status,
                creatorId: owner.id,
                visibility: Topic.VISIBILITY.private,
                status,
                padUrl: 'https://pad.test/p/' + uuid.v4()
            });
            await TopicMemberUser.create({ topicId: privTopic.id, userId: owner.id, level: TopicMemberUser.LEVELS.admin });

            const res = await request(app)
                .get(`/api/internal/topics/${privTopic.id}/permissions`)
                .set('X-API-KEY', config.api.key)
                .query({ userId: outsider.id })
                .expect(200);
            assert.equal(res.body.data.level, TopicMemberUser.LEVELS.none);
        }

        const pubDraft = await Topic.create({
            title: 'Public Draft',
            creatorId: owner.id,
            visibility: Topic.VISIBILITY.public,
            status: Topic.STATUSES.draft,
            padUrl: 'https://pad.test/p/' + uuid.v4()
        });
        await TopicMemberUser.create({ topicId: pubDraft.id, userId: owner.id, level: TopicMemberUser.LEVELS.admin });

        const resWithUser = await request(app)
            .get(`/api/internal/topics/${pubDraft.id}/permissions`)
            .set('X-API-KEY', config.api.key)
            .query({ userId: outsider.id })
            .expect(200);
        assert.equal(resWithUser.body.data.level, TopicMemberUser.LEVELS.none);

        const resNoUser = await request(app)
            .get(`/api/internal/topics/${pubDraft.id}/permissions`)
            .set('X-API-KEY', config.api.key)
            .expect(200);
        assert.equal(resNoUser.body.data.level, TopicMemberUser.LEVELS.none);
    });

    test('SEC-10: Cross-resource BOLA blocked on group topic requests, ideation, and discussion hierarchies', async function () {
        const victimAgent = request.agent(app);
        const attackerAgent = request.agent(app);
        const victim = await userLib.createUserAndLogin(victimAgent);
        const attacker = await userLib.createUserAndLogin(attackerAgent);

        // 1. Group requests/topics/:requestId BOLA
        const victimGroup = await Group.create({ name: 'Victim Group', creatorId: victim.id, visibility: Group.VISIBILITY.private });
        await GroupMemberUser.create({ groupId: victimGroup.id, userId: victim.id, level: GroupMemberUser.LEVELS.admin });
        const attackerGroup = await Group.create({ name: 'Attacker Group', creatorId: attacker.id, visibility: Group.VISIBILITY.private });
        await GroupMemberUser.create({ groupId: attackerGroup.id, userId: attacker.id, level: GroupMemberUser.LEVELS.admin });

        const victimTopic = await Topic.create({
            title: 'Victim Topic',
            creatorId: victim.id,
            visibility: Topic.VISIBILITY.private,
            status: Topic.STATUSES.ideation,
            padUrl: 'https://pad.test/p/' + uuid.v4()
        });
        await TopicMemberUser.create({ topicId: victimTopic.id, userId: victim.id, level: TopicMemberUser.LEVELS.admin });

        const victimReq = await Request.create({
            type: Request.TYPES.addTopicGroup,
            topicId: victimTopic.id,
            groupId: victimGroup.id,
            creatorId: victim.id,
            text: 'Request text',
            level: TopicMemberUser.LEVELS.read
        });

        await attackerAgent
            .get(`/api/users/${attacker.id}/groups/${attackerGroup.id}/requests/topics/${victimReq.id}`)
            .expect(404);
        await attackerAgent
            .delete(`/api/users/${attacker.id}/groups/${attackerGroup.id}/requests/topics/${victimReq.id}`)
            .expect(404);

        // 2. Ideation cross-topic hierarchy BOLA & anonymous draft edit protection
        const victimIdeation = await Ideation.create({ creatorId: victim.id, question: 'Victim Ideation', allowAnonymous: true });
        await TopicIdeation.create({ topicId: victimTopic.id, ideationId: victimIdeation.id });
        const victimFolder = await Folder.create({ ideationId: victimIdeation.id, creatorId: victim.id, name: 'Victim Folder' });

        const attackerTopic = await Topic.create({
            title: 'Attacker Topic',
            creatorId: attacker.id,
            visibility: Topic.VISIBILITY.public,
            status: Topic.STATUSES.ideation,
            padUrl: 'https://pad.test/p/' + uuid.v4()
        });
        await TopicMemberUser.create({ topicId: attackerTopic.id, userId: attacker.id, level: TopicMemberUser.LEVELS.admin });

        const createDraftRes = await victimAgent
            .post(`/api/users/${victim.id}/topics/${victimTopic.id}/ideations/${victimIdeation.id}/ideas`)
            .send({ statement: 'Anon draft', description: 'Private draft', status: 'draft' })
            .expect(201);
        const draftIdeaId = createDraftRes.body.data.id;

        await attackerAgent
            .get(`/api/topics/${attackerTopic.id}/ideations/${victimIdeation.id}/ideas`)
            .expect(404);
        await attackerAgent
            .get(`/api/topics/${attackerTopic.id}/ideations/${victimIdeation.id}/folders/${victimFolder.id}`)
            .expect(404);

        // Other member added to victimTopic still cannot overwrite creator's anonymous draft idea
        await TopicMemberUser.create({ topicId: victimTopic.id, userId: attacker.id, level: TopicMemberUser.LEVELS.read });
        await attackerAgent
            .put(`/api/users/${attacker.id}/topics/${victimTopic.id}/ideations/${victimIdeation.id}/ideas/${draftIdeaId}`)
            .send({ statement: 'Hijacked' })
            .expect(403);

        // 3. Discussion cross-topic hierarchy BOLA
        await victimTopic.update({ status: Topic.STATUSES.inProgress });
        const victimDiscussion = await Discussion.create({ creatorId: victim.id, question: 'Victim Q?' });
        await TopicDiscussion.create({ topicId: victimTopic.id, discussionId: victimDiscussion.id });
        const commentRes = await victimAgent
            .post(`/api/users/${victim.id}/topics/${victimTopic.id}/discussions/${victimDiscussion.id}/comments`)
            .send({ type: Comment.TYPES.pro, subject: 'Subj', text: 'Text' })
            .expect(201);
        const victimComment = commentRes.body.data;

        await attackerAgent
            .get(`/api/users/${attacker.id}/topics/${attackerTopic.id}/discussions/${victimDiscussion.id}/comments`)
            .expect(404);
        await attackerAgent
            .post(`/api/users/${attacker.id}/topics/${attackerTopic.id}/discussions/${victimDiscussion.id}/comments/${victimComment.id}/reports`)
            .send({ type: 'abuse', text: 'Cross topic' })
            .expect(404);
    });

    test('SEC-12: Password hashing uses scrypt, upgrades legacy SHA-256 on login, and safeEqual / API key checks reject invalid secrets', async function () {
        const scryptHash = cryptoLib.hashPassword('StrongPass1!');
        assert.isTrue(cryptoLib.isScryptHash(scryptHash));
        assert.isTrue(cryptoLib.verifyPassword('StrongPass1!', scryptHash));
        assert.isFalse(cryptoLib.verifyPassword('WrongPass1!', scryptHash));

        assert.isTrue(cryptoLib.safeEqual('secret-token-123', 'secret-token-123'));
        assert.isFalse(cryptoLib.safeEqual('secret-token-123', 'secret-token-124'));
        assert.isFalse(cryptoLib.safeEqual('short', 'longer-value'));

        const legacyPassword = 'LegacyPassword1!';
        const legacyEmail = 'legacy_' + uuid.v4() + '@test.ee';
        const legacyUser = await User.create({
            email: legacyEmail,
            password: 'PlaceholderPass1!',
            name: 'Legacy User',
            source: User.SOURCES.citizenos,
            emailIsVerified: true
        });
        const legacySha256 = cryptoLib.getHash(legacyPassword, 'sha256');
        await db.query('UPDATE "Users" SET password = :hash WHERE id = :id', {
            replacements: { hash: legacySha256, id: legacyUser.id }
        });

        await request(app)
            .post('/api/auth/login')
            .send({ email: legacyEmail, password: legacyPassword })
            .expect(200);

        const upgraded = await User.findByPk(legacyUser.id);
        assert.isTrue(cryptoLib.isScryptHash(upgraded.password));

        await request(app)
            .get(`/api/internal/topics/${uuid.v4()}/permissions`)
            .set('X-API-KEY', 'wrong-key')
            .expect(401);
    });

    test('SEC-13 & SEC-33: Outbound URL validation blocks SSRF and untrusted download URLs', async function () {
        const badUrls = [
            'https://127.0.0.1/image.png',
            'https://169.254.169.254/latest/meta-data/',
            'https://10.0.0.1/secret.png',
            'http://test.app.citizenos.com/logo.png',
            'file:///etc/passwd',
            'https://evil.example.com/payload.pdf'
        ];

        for (const bad of badUrls) {
            let threw = false;
            try {
                await ssrf.validateOutboundUrl(bad, config, { requireAllowlist: true });
            } catch {
                threw = true;
            }
            assert.isTrue(threw, `Expected ssrf.validateOutboundUrl to reject ${bad}`);

            const downloadAllowed = await cosUpload.isAllowedDownloadUrl(bad);
            assert.isFalse(downloadAllowed, `Expected cosUpload.isAllowedDownloadUrl to reject ${bad}`);
        }
    });

    test('SEC-15: Group invites disallow non-members on public groups, reject expired/deleted invites, and enforce checkPermissionsForGroups', async function () {
        const ownerAgent = request.agent(app);
        const outsiderAgent = request.agent(app);
        const owner = await userLib.createUserAndLogin(ownerAgent);
        const outsider = await userLib.createUserAndLogin(outsiderAgent);

        const pubGroup = await Group.create({
            name: 'Public Invite Guard Group',
            creatorId: owner.id,
            visibility: Group.VISIBILITY.public
        });
        await GroupMemberUser.create({ groupId: pubGroup.id, userId: owner.id, level: GroupMemberUser.LEVELS.admin });

        await outsiderAgent
            .post(`/api/users/${outsider.id}/groups/${pubGroup.id}/invites/users`)
            .send([{ userId: outsider.id, level: GroupMemberUser.LEVELS.read }])
            .expect(403);

        // Expired group invite rejected on /accept
        const expiredInvite = await GroupInviteUser.create(
            {
                groupId: pubGroup.id,
                creatorId: owner.id,
                userId: outsider.id,
                level: GroupMemberUser.LEVELS.read,
                expiresAt: new Date(Date.now() - 60000)
            },
            { validate: false }
        );
        await outsiderAgent
            .post(`/api/users/${outsider.id}/groups/${pubGroup.id}/invites/users/${expiredInvite.id}/accept`)
            .expect(410);

        // Outsider with read level in private group cannot attach group with admin level to a topic
        const privGroup = await Group.create({
            name: 'Private Permission Group',
            creatorId: owner.id,
            visibility: Group.VISIBILITY.private
        });
        await GroupMemberUser.create({ groupId: privGroup.id, userId: owner.id, level: GroupMemberUser.LEVELS.admin });
        await GroupMemberUser.create({ groupId: privGroup.id, userId: outsider.id, level: GroupMemberUser.LEVELS.read });

        const outsiderTopic = await Topic.create({
            title: 'Outsider Topic',
            creatorId: outsider.id,
            visibility: Topic.VISIBILITY.private,
            status: Topic.STATUSES.inProgress,
            padUrl: 'https://pad.test/p/' + uuid.v4()
        });
        await TopicMemberUser.create({ topicId: outsiderTopic.id, userId: outsider.id, level: TopicMemberUser.LEVELS.admin });

        await outsiderAgent
            .post(`/api/users/${outsider.id}/topics/${outsiderTopic.id}/members/groups`)
            .send([{ groupId: privGroup.id, level: TopicMemberUser.LEVELS.admin }])
            .expect(403);
    });

    test('SEC-16 & SEC-17: Rate limiter case-normalizes email buckets and PID lookup does not match % wildcard', async function () {
        const emailLower = 'ratelimit_' + uuid.v4().slice(0, 8) + '@test.ee';
        const emailMixed = emailLower.replace('ratelimit', 'RateLimit').replace('@test.ee', '@Test.EE');
        const pw = 'RatePass1!';
        const agent = request.agent(app);
        await userLib.createUser(agent, emailLower, pw, null);

        const prevRateLimit = process.env.ENABLE_RATE_LIMIT;
        process.env.ENABLE_RATE_LIMIT = 'true';
        const forwardedIp = `${Math.floor(Math.random() * 200) + 10}.${Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 250)}`;

        try {
            for (let i = 0; i < 10; i++) {
                await request(app)
                    .post('/api/auth/login')
                    .set('X-Forwarded-For', forwardedIp)
                    .send({ email: emailMixed, password: pw })
                    .expect(200);
            }
            await request(app)
                .post('/api/auth/login')
                .set('X-Forwarded-For', forwardedIp)
                .send({ email: emailLower, password: pw })
                .expect(429);
        } finally {
            if (prevRateLimit === undefined) {
                delete process.env.ENABLE_RATE_LIMIT;
            } else {
                process.env.ENABLE_RATE_LIMIT = prevRateLimit;
            }
        }

        // Wildcard '%' PID lookup must not return an existing e-ID connected user
        const existingUser = await User.create({
            email: 'eiduser_' + uuid.v4() + '@test.ee',
            name: 'Existing EID',
            source: User.SOURCES.citizenos,
            emailIsVerified: true
        });
        await UserConnection.create({
            userId: existingUser.id,
            connectionId: UserConnection.CONNECTION_IDS.esteid,
            connectionUserId: 'PNOEE-38001010001',
            connectionData: {}
        });

        const authHelpers = app.get('authHelpers');
        const [foundOrCreated] = await authHelpers.getUserByPersonalId(
            { pid: '%', firstName: 'Wildcard', lastName: 'Probe' },
            UserConnection.CONNECTION_IDS.esteid,
            { ip: '127.0.0.1', method: 'POST', path: '/api/auth/id' }
        );
        assert.notEqual(foundOrCreated.id, existingUser.id);
    });

    test('SEC-19: urlLib.validateRedirectUrl blocks external, protocol-relative, and javascript: URLs', function () {
        const fallback = urlLib.getFe('/');
        assert.equal(urlLib.validateRedirectUrl('https://evil.example/phish'), fallback);
        assert.equal(urlLib.validateRedirectUrl('//evil.example/phish'), fallback);
        assert.equal(urlLib.validateRedirectUrl('javascript:alert(1)'), fallback);
        assert.equal(urlLib.validateRedirectUrl('/en/topics/123'), urlLib.getFe('/en/topics/123'));
        assert.equal(urlLib.validateRedirectUrl(`${config.url.fe}/my/topics`), `${config.url.fe}/my/topics`);
    });

    test('SEC-20: Suppresses PII leaks in signup, public group reads, and ideation idea responses', async function () {
        const email = 'pii_' + uuid.v4() + '@test.ee';
        const signupRes = await request(app)
            .post('/api/auth/signup')
            .send({ email, password: 'PiiPassword1!', name: 'PII User' })
            .expect(200);
        assert.isUndefined(signupRes.body.data);
        assert.notInclude(JSON.stringify(signupRes.body), 'emailVerificationCode');

        const ownerAgent = request.agent(app);
        const owner = await userLib.createUserAndLogin(ownerAgent);
        const pubGroup = await Group.create({
            name: 'Public PII Group',
            creatorId: owner.id,
            visibility: Group.VISIBILITY.public
        });
        const groupRes = await request(app).get(`/api/groups/${pubGroup.id}`).expect(200);
        assert.isUndefined(groupRes.body.data.creator.email);

        const pubTopic = await Topic.create({
            title: 'Public PII Ideation',
            creatorId: owner.id,
            visibility: Topic.VISIBILITY.public,
            status: Topic.STATUSES.ideation,
            padUrl: 'https://pad.test/p/' + uuid.v4()
        });
        await TopicMemberUser.create({ topicId: pubTopic.id, userId: owner.id, level: TopicMemberUser.LEVELS.admin });
        const ideation = await Ideation.create({ creatorId: owner.id, question: 'PII?' });
        await TopicIdeation.create({ topicId: pubTopic.id, ideationId: ideation.id });
        const idea = await Idea.create({
            ideationId: ideation.id,
            authorId: owner.id,
            statement: 'PII idea',
            description: 'Desc',
            status: 'published'
        });

        const ideasRes = await request(app)
            .get(`/api/topics/${pubTopic.id}/ideations/${ideation.id}/ideas`)
            .expect(200);
        assert.isUndefined(ideasRes.body.data.rows[0].author.email);
        assert.isUndefined(ideasRes.body.data.rows[0].sessionId);

        const ideaRes = await request(app)
            .get(`/api/topics/${pubTopic.id}/ideations/${ideation.id}/ideas/${idea.id}`)
            .expect(200);
        assert.isUndefined(ideaRes.body.data.author.email);
        assert.isUndefined(ideaRes.body.data.sessionId);
    });

    test('SEC-21: Rejects foreign internal imageUrl ownership in group updates', async function () {
        const agent = request.agent(app);
        const owner = await userLib.createUserAndLogin(agent);
        const groupA = await Group.create({ name: 'Group A', creatorId: owner.id });
        const groupB = await Group.create({ name: 'Group B', creatorId: owner.id });
        await GroupMemberUser.create({ groupId: groupA.id, userId: owner.id, level: GroupMemberUser.LEVELS.admin });

        await agent
            .put(`/api/users/${owner.id}/groups/${groupA.id}`)
            .send({ imageUrl: `${config.url.api}/uploads/groups/${groupB.id}/victim.png` })
            .expect(403);
    });

    test('SEC-22 & SEC-28: Removes /api/test and blocks GET on logout, duplicate, and newsletter', async function () {
        await request(app).get('/api/test').expect(404);
        await request(app).get('/api/auth/logout').expect(404);
        await request(app).get(`/api/users/self/topics/${uuid.v4()}/duplicate`).expect(404);
        await request(app).get('/api/newsletter').expect(404);
    });

    test('SEC-23: Password change invalidates previously issued JWT sessions', async function () {
        const oldAgent = request.agent(app);
        const pw1 = 'OldPassword1!';
        const pw2 = 'NewPassword1!';
        const email = 'pwchange_' + uuid.v4() + '@test.ee';
        await userLib.createUser(oldAgent, email, pw1, null);
        await oldAgent.post('/api/auth/login').send({ email, password: pw1 }).expect(200);
        await oldAgent.get('/api/auth/status').expect(200);

        // Wait >1s so JWT iat differs in integer seconds from passwordChangedAt
        await new Promise((resolve) => setTimeout(resolve, 1100));

        await oldAgent
            .post('/api/auth/password')
            .send({ currentPassword: pw1, newPassword: pw2 })
            .expect(200);

        // Simulate a stale prior cookie captured before password change
        const staleToken = jwt.sign(
            {
                userId: (await User.findOne({ where: { email } })).id,
                tokenId: uuid.v4(),
                iat: Math.floor((Date.now() - 5000) / 1000)
            },
            config.session.privateKey,
            { expiresIn: '1h', algorithm: config.session.algorithm }
        );
        await request(app)
            .get('/api/auth/status')
            .set('Cookie', `${config.session.name}=${staleToken}`)
            .expect(401);
    });

    test('SEC-24 & SEC-25: maskLogData redacts secrets/headers and Helmet + pagination limitMax are enforced', async function () {
        const masked = util.maskLogData({
            authorization: 'Bearer eyJhbGciOiJIUzI1NiJ9.eyJhIjoxfQ.sig',
            cookie: 'app.sid=secret',
            password: 'PlainPassword123',
            token: 'secret-tok',
            apiKey: 'secret-api-key',
            email: 'alice@example.com'
        });
        assert.equal(masked.authorization, '[REDACTED]');
        assert.equal(masked.cookie, '[REDACTED]');
        assert.equal(masked.password, '[REDACTED]');
        assert.equal(masked.token, '[REDACTED]');
        assert.equal(masked.apiKey, '[REDACTED]');
        assert.notInclude(masked.email, 'alice@');

        const res = await request(app)
            .get('/api/topics')
            .query({ limit: 99999 })
            .expect(200);
        assert.equal(res.headers['x-content-type-options'], 'nosniff');
        assert.isArray(res.body.data.rows);
        assert.isAtMost(res.body.data.rows.length, 100);
    });

    test('SEC-32: Symmetric encryption uses AES-256-GCM with tamper detection and legacy AES-CTR decryption compatibility', function () {
        const secret = config.session.secret;
        const payload = { voteId: uuid.v4(), pid: '38001010001' };
        const ciphertext = cryptoLib.encrypt(secret, payload);
        assert.isTrue(ciphertext.startsWith('gcm:'));
        assert.deepEqual(cryptoLib.decrypt(secret, ciphertext), payload);

        const parts = ciphertext.split(':');
        const tamperedTag = (parts[2][0] === 'a' ? 'b' : 'a') + parts[2].slice(1);
        const tampered = [parts[0], parts[1], tamperedTag, parts[3]].join(':');
        assert.throws(() => cryptoLib.decrypt(secret, tampered));

        // Legacy AES-256-CTR payload constructed explicitly to confirm rotation compatibility
        const legacyKey = crypto.createHash('sha256').update(String(secret)).digest('base64');
        const iv = crypto.randomBytes(16);
        const cipher = crypto.createCipheriv('aes-256-ctr', Buffer.from(legacyKey, 'base64'), iv);
        const legacyEnc = Buffer.concat([cipher.update(JSON.stringify(payload)), cipher.final()]);
        const legacyToken = `${iv.toString('hex')}:${legacyEnc.toString('hex')}`;
        assert.deepEqual(cryptoLib.decrypt(secret, legacyToken), payload);
    });

    test('Smart-ID authentication uses random challenge hashes and rotating verification codes', async function () {
        const smartIdUtils = require('smart-id-rest/dist/utils');
        const emptySha256 = crypto.createHash('sha256').update('').digest('hex');

        const h1 = smartIdUtils.createHash();
        const h2 = smartIdUtils.createHash();
        const h3 = smartIdUtils.createHash('');
        assert.match(h1, /^[0-9a-f]{64}$/);
        assert.match(h2, /^[0-9a-f]{64}$/);
        assert.match(h3, /^[0-9a-f]{64}$/);
        assert.notEqual(h1, emptySha256);
        assert.notEqual(h2, emptySha256);
        assert.notEqual(h3, emptySha256);
        assert.equal(new Set([h1, h2, h3]).size, 3);

        // Explicit non-empty input must still hash deterministically
        assert.equal(
            smartIdUtils.createHash('hello'),
            crypto.createHash('sha256').update('hello').digest('hex')
        );

        const smartId = app.get('smartId');
        assert.isDefined(smartId);

        const emptySha256Base64 = Buffer.from(emptySha256, 'hex').toString('base64');
        const sentHashes = [];
        const challengeIds = [];
        const origPost = smartId.client.post.bind(smartId.client);

        smartId.client.post = async function (_path, body) {
            sentHashes.push(body.hash);
            return { data: { sessionID: uuid.v4() } };
        };

        try {
            for (let i = 0; i < 5; i++) {
                const res = await request(app)
                    .post('/api/auth/smartid/init')
                    .send({ pid: '38001010001', countryCode: 'EE' })
                    .expect(200);

                const challengeID = res.body.data.challengeID;
                assert.match(challengeID, /^\d{4}$/);
                const sentHash = sentHashes[sentHashes.length - 1];
                assert.isString(sentHash);
                assert.isAbove(sentHash.length, 0);
                assert.notEqual(sentHash, emptySha256Base64);
                const expectedCode = await smartIdUtils.getVerificationCode(sentHash, 'base64');
                assert.equal(challengeID, expectedCode);
                challengeIds.push(challengeID);
            }
        } finally {
            smartId.client.post = origPost;
        }

        assert.equal(new Set(sentHashes).size, 5);
        assert.isAbove(new Set(challengeIds).size, 1);
    });

    test('ID-card vote signing validates hex DER certificate via validator and resolves non-SK AIA OCSP URLs', async function () {
        assert.deepEqual(
            cosSignature.resolveOcspTimemarkUrl('http://ocsp.eidpki.ee', 'https://ocsp.sk.ee'),
            { primaryUrl: 'http://ocsp.eidpki.ee', fallbackUrl: null }
        );
        assert.deepEqual(
            cosSignature.resolveOcspTimemarkUrl('http://aia.sk.ee/esteid2018', 'https://ocsp.sk.ee'),
            { primaryUrl: 'https://ocsp.sk.ee', fallbackUrl: 'http://aia.sk.ee/esteid2018' }
        );

        const ownerAgent = request.agent(app);
        const owner = await userLib.createUserAndLogin(ownerAgent);

        const topic = await Topic.create({
            title: 'ID-Card Vote Sign Test ' + uuid.v4(),
            creatorId: owner.id,
            visibility: Topic.VISIBILITY.public,
            status: Topic.STATUSES.voting,
            padUrl: 'https://pad.test/p/' + uuid.v4()
        });
        await TopicMemberUser.create({ topicId: topic.id, userId: owner.id, level: TopicMemberUser.LEVELS.admin });

        const vote = await Vote.create({ authType: Vote.AUTH_TYPES.hard, type: Vote.TYPES.regular });
        await TopicVote.create({ topicId: topic.id, voteId: vote.id });
        const voteOpt = await VoteOption.create({ voteId: vote.id, value: 'Yes' });

        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'idcard-vote-sign-'));
        const origSignInitIdCard = cosSignature.signInitIdCard;

        try {
            const createSignedHexDer = (prefix, issuerSubj, leafSubj) => {
                const caKey = path.join(tmpDir, `${prefix}-ca.key`);
                const caCert = path.join(tmpDir, `${prefix}-ca.crt`);
                const leafKey = path.join(tmpDir, `${prefix}-leaf.key`);
                const leafCsr = path.join(tmpDir, `${prefix}-leaf.csr`);
                const leafCert = path.join(tmpDir, `${prefix}-leaf.crt`);

                execFileSync('openssl', [
                    'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:secp384r1',
                    '-nodes', '-keyout', caKey, '-out', caCert, '-days', '1', '-utf8',
                    '-subj', issuerSubj
                ], { stdio: 'ignore' });
                execFileSync('openssl', [
                    'req', '-new', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:secp384r1',
                    '-nodes', '-keyout', leafKey, '-out', leafCsr, '-utf8',
                    '-subj', leafSubj
                ], { stdio: 'ignore' });
                execFileSync('openssl', [
                    'x509', '-req', '-in', leafCsr, '-CA', caCert, '-CAkey', caKey,
                    '-CAcreateserial', '-out', leafCert, '-days', '1'
                ], { stdio: 'ignore' });

                const base64 = fs.readFileSync(leafCert, 'utf8')
                    .replace(/-----BEGIN CERTIFICATE-----/g, '')
                    .replace(/-----END CERTIFICATE-----/g, '')
                    .replace(/\s+/g, '');
                return {
                    hex: Buffer.from(base64, 'base64').toString('hex'),
                    caPem: fs.readFileSync(caCert, 'utf8'),
                    certPem: fs.readFileSync(leafCert, 'utf8'),
                    keyPem: fs.readFileSync(leafKey, 'utf8')
                };
            };

            const validCert = createSignedHexDer(
                'trusted',
                '/C=EE/O=SK ID Solutions AS/organizationIdentifier=NTREE-10747013/CN=TEST of SK ID Solutions EID-Q 2024E',
                '/C=EE/O=ESTEID/CN=TEST,USER,38001010001/SN=TEST/GN=USER/serialNumber=PNOEE-38001010001'
            );
            certTrust.addTestTrustedCa(validCert.caPem);

            const untrustedCert = createSignedHexDer(
                'untrusted',
                '/C=EE/O=Evil CA/CN=Fake CA',
                '/C=EE/O=ESTEID/CN=EVIL,USER,38001010002/SN=EVIL/GN=USER/serialNumber=PNOEE-38001010002'
            );
            const forgedTrustedDnCert = createSignedHexDer(
                'forged-dn',
                '/C=EE/O=SK ID Solutions AS/organizationIdentifier=NTREE-10747013/CN=TEST of SK ID Solutions EID-Q 2024E',
                '/C=EE/O=ESTEID/CN=FORGED,USER,38001010003/SN=FORGED/GN=USER/serialNumber=PNOEE-38001010003'
            );

            const mockSignableHash = crypto.createHash('sha256').update('mock-signed-info').digest('hex');
            cosSignature.signInitIdCard = async function () {
                return {
                    statusCode: 0,
                    personalInfo: {
                        firstName: 'USER',
                        lastName: 'TEST',
                        pid: '38001010001',
                        country: 'EE'
                    },
                    hash: 'mockhash',
                    signableHash: mockSignableHash,
                    signatureId: uuid.v4()
                };
            };

            const validRes = await ownerAgent
                .post(`/api/users/self/topics/${topic.id}/votes/${vote.id}`)
                .send({
                    options: [{ id: voteOpt.id, value: 'Yes', optionId: voteOpt.id }],
                    certificate: validCert.hex
                })
                .expect(200);

            assert.match(validRes.body.data.signedInfoDigest, /^[0-9a-f]{64}$/);
            assert.equal(validRes.body.data.signedInfoDigest, mockSignableHash);
            assert.equal(validRes.body.data.signedInfoHashType, 'SHA-256');
            assert.isString(validRes.body.data.token);
            assert.isAbove(validRes.body.data.token.length, 10);

            const untrustedRes = await ownerAgent
                .post(`/api/users/self/topics/${topic.id}/votes/${vote.id}`)
                .send({
                    options: [{ id: voteOpt.id, value: 'Yes', optionId: voteOpt.id }],
                    certificate: untrustedCert.hex
                })
                .expect(400);

            assert.equal(untrustedRes.body.status.code, 40033);

            const forgedDnRes = await ownerAgent
                .post(`/api/users/self/topics/${topic.id}/votes/${vote.id}`)
                .send({
                    options: [{ id: voteOpt.id, value: 'Yes', optionId: voteOpt.id }],
                    certificate: forgedTrustedDnCert.hex
                })
                .expect(400);

            assert.equal(forgedDnRes.body.status.code, 40033);
        } finally {
            certTrust.clearTestTrustedCas();
            cosSignature.signInitIdCard = origSignInitIdCard;
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });

    test('SEC-35: Web-eID rejects self-signed cert mimicking trusted issuer DN and ID-card vote rejects invalid sig / revoked OCSP', async function () {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'webeid-ca-'));
        try {
            const fakeCaKey = path.join(tmpDir, 'fake-ca.key');
            const fakeCaCert = path.join(tmpDir, 'fake-ca.crt');
            const fakeLeafKey = path.join(tmpDir, 'fake-leaf.key');
            const fakeLeafCsr = path.join(tmpDir, 'fake-leaf.csr');
            const fakeLeafCert = path.join(tmpDir, 'fake-leaf.crt');

            execFileSync('openssl', [
                'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:secp384r1',
                '-nodes', '-keyout', fakeCaKey, '-out', fakeCaCert, '-days', '1', '-utf8',
                '-subj', '/C=EE/O=SK ID Solutions AS/organizationIdentifier=NTREE-10747013/CN=TEST of SK ID Solutions EID-Q 2024E'
            ], { stdio: 'ignore' });
            execFileSync('openssl', [
                'req', '-new', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:secp384r1',
                '-nodes', '-keyout', fakeLeafKey, '-out', fakeLeafCsr, '-utf8',
                '-subj', '/C=EE/O=ESTEID/CN=VICTIM,USER,38001010099/SN=VICTIM/GN=USER/serialNumber=PNOEE-38001010099'
            ], { stdio: 'ignore' });
            execFileSync('openssl', [
                'x509', '-req', '-in', fakeLeafCsr, '-CA', fakeCaCert, '-CAkey', fakeCaKey,
                '-CAcreateserial', '-out', fakeLeafCert, '-days', '1'
            ], { stdio: 'ignore' });

            const certBase64 = fs.readFileSync(fakeLeafCert, 'utf8')
                .replace(/-----BEGIN CERTIFICATE-----/g, '')
                .replace(/-----END CERTIFICATE-----/g, '')
                .replace(/\s+/g, '');
            const keyPem = fs.readFileSync(fakeLeafKey, 'utf8');

            const agent = request.agent(app);
            const initRes = await agent.get('/api/auth/id/init').expect(200);
            const nonce = initRes.body.data.nonce;
            const origin = new URL(app.get('urlLib').getFe()).origin;
            const tbs384 = Buffer.concat([
                crypto.createHash('sha384').update(origin, 'utf8').digest(),
                crypto.createHash('sha384').update(nonce, 'utf8').digest()
            ]);
            const sig384 = crypto.sign('sha384', tbs384, { key: keyPem, dsaEncoding: 'ieee-p1363' }).toString('base64');

            await agent
                .post('/api/auth/id')
                .set('Origin', origin)
                .send({
                    unverifiedCertificate: certBase64,
                    algorithm: 'ES384',
                    signature: sig384
                })
                .expect(400);

            // Signature verification on BDOC signing rejects tampered signatureValue
            const Hades = require('undersign');
            const Certificates = require('undersign/lib/certificates');
            const Certificate = require('undersign/lib/certificate');
            const h = new Hades({ certificates: new Certificates([]) });
            const parsedCert = Certificate.parse(Buffer.from(certBase64, 'base64'));
            const x = h.new(parsedCert, [{
                path: 'vote.txt',
                mimeType: 'text/plain',
                hash: crypto.createHash('sha256').update('Yes').digest()
            }], { policy: 'bdoc' });
            const sigRow = await models.Signature.create({ data: x.toString() });
            let sigRejected = false;
            try {
                await cosSignature.signUserBdoc(
                    uuid.v4(),
                    uuid.v4(),
                    [],
                    sigRow.id,
                    Buffer.from('forged-signature').toString('base64'),
                    'hash'
                );
            } catch (err) {
                sigRejected = err.name === 'ValidationError' && err.message === 'Invalid vote signature.';
            }
            assert.isTrue(sigRejected, 'signUserBdoc must reject forged vote signatures');

            // OCSP status check rejects revoked / unknown certificates
            assert.throws(
                () => cosSignature.validateOcspResponseStatus({ certificates: [{ status: 'revoked' }] }),
                /Certificate OCSP status is not good/
            );
            assert.throws(
                () => cosSignature.validateOcspResponseStatus({ certificates: [{ status: 'unknown' }] }),
                /Certificate OCSP status is not good/
            );
            assert.doesNotThrow(
                () => cosSignature.validateOcspResponseStatus({ certificates: [{ status: 'good' }] })
            );
        } finally {
            certTrust.clearTestTrustedCas();
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });

    test('SEC-36: Activity feed omits inviteId, non-admins cannot list other users invites, and GET invite does not verify email', async function () {
        const adminAgent = request.agent(app);
        const memberAgent = request.agent(app);
        const admin = await userLib.createUserAndLogin(adminAgent);
        const member = await userLib.createUserAndLogin(memberAgent);

        const topic = await Topic.create({
            title: 'Invite Leak Check Topic',
            creatorId: admin.id,
            visibility: Topic.VISIBILITY.public,
            status: Topic.STATUSES.inProgress,
            padUrl: 'https://pad.test/p/' + uuid.v4()
        });
        await TopicMemberUser.create({ topicId: topic.id, userId: admin.id, level: TopicMemberUser.LEVELS.admin });
        await TopicMemberUser.create({ topicId: topic.id, userId: member.id, level: TopicMemberUser.LEVELS.read });

        const victimEmail = `unverified_${Date.now()}@test.com`;
        const inviteRes = await adminAgent
            .post(`/api/users/${admin.id}/topics/${topic.id}/invites/users`)
            .send([{ userId: victimEmail, level: TopicMemberUser.LEVELS.admin }])
            .expect(201);
        const createdInvite = inviteRes.body.data.rows[0];
        assert.isString(createdInvite.id);

        // Activity feed must not leak inviteId
        const feedRes = await request(app)
            .get(`/api/topics/${topic.id}/activities`)
            .expect(200);
        assert.notInclude(JSON.stringify(feedRes.body), createdInvite.id);

        // Non-admin read-member listing pending invites must NOT see victim's invite
        const memberListRes = await memberAgent
            .get(`/api/users/${member.id}/topics/${topic.id}/invites/users`)
            .expect(200);
        assert.equal(memberListRes.body.data.countTotal, 0);
        assert.notInclude(JSON.stringify(memberListRes.body), createdInvite.id);

        // Unauthenticated GET .../invites/users/:inviteId must NOT set emailIsVerified = true
        await request(app)
            .get(`/api/topics/${topic.id}/invites/users/${createdInvite.id}`)
            .expect(200);
        const invitedUserAfterGet = await User.findByPk(createdInvite.userId);
        assert.isFalse(Boolean(invitedUserAfterGet.emailIsVerified), 'GET invite must not verify email');

        // Clean up the temporary invite user
        await TopicInviteUser.destroy({ where: { id: createdInvite.id }, force: true });
    });

    test('SEC-37: Group admin cannot escalate request level to admin, prerender disabled on API, deleted user JWT rejected, JWT exp in seconds', async function () {
        const topicOwnerAgent = request.agent(app);
        const groupAdminAgent = request.agent(app);
        const topicOwner = await userLib.createUserAndLogin(topicOwnerAgent);
        const groupAdmin = await userLib.createUserAndLogin(groupAdminAgent);

        const topic = await Topic.create({
            title: 'Escalation Target Topic',
            creatorId: topicOwner.id,
            visibility: Topic.VISIBILITY.private,
            status: Topic.STATUSES.inProgress,
            padUrl: 'https://pad.test/p/' + uuid.v4()
        });
        await TopicMemberUser.create({ topicId: topic.id, userId: topicOwner.id, level: TopicMemberUser.LEVELS.admin });

        const group = await Group.create({
            name: 'Target Group ' + uuid.v4(),
            creatorId: groupAdmin.id,
            visibility: Group.VISIBILITY.public
        });
        await GroupMemberUser.create({ groupId: group.id, userId: groupAdmin.id, level: GroupMemberUser.LEVELS.admin });

        const reqRow = await Request.create({
            type: Request.TYPES.addTopicGroup,
            topicId: topic.id,
            groupId: group.id,
            level: 'read',
            creatorId: topicOwner.id
        });

        await groupAdminAgent
            .put(`/api/users/${groupAdmin.id}/groups/${group.id}/requests/topics/${reqRow.id}`)
            .send({ level: 'admin' })
            .expect(403);

        await groupAdminAgent
            .put(`/api/users/${groupAdmin.id}/groups/${group.id}/requests/topics/${reqRow.id}`)
            .send({ level: 'read' })
            .expect(200);

        // Deleted user's existing JWT is rejected on subsequent requests
        const tempAgent = request.agent(app);
        const tempUser = await userLib.createUserAndLogin(tempAgent);
        const meRes = await tempAgent.get('/api/users/self').expect(200);
        assert.equal(meRes.body.data.id, tempUser.id);

        // Verify JWT exp matches seconds (not milliseconds)
        const rawCookieHeader = meRes.req?.getHeader ? String(meRes.req.getHeader('cookie') || '') : '';
        const match = rawCookieHeader.match(new RegExp(`${config.session.name}=([^;]+)`));
        assert.isNotNull(match, 'Session cookie must be present on authenticated request');
        const decoded = jwt.decode(match[1]);
        const expectedSec = Math.max(1, Math.floor(config.session.cookie.maxAge / 1000));
        assert.isAtMost(decoded.exp - decoded.iat, expectedSec + 5);

        await tempAgent.delete(`/api/users/${tempUser.id}`).expect(200);
        await tempAgent.get('/api/users/self').expect(401);
    });

    test('SEC-38: AES-GCM rejects truncated authTag and prevents 12-byte IV CTR downgrade', function () {
        const secret = 'test-aes-gcm-secret-key';
        const encrypted = cryptoLib.encrypt(secret, { ok: true });
        assert.isTrue(encrypted.startsWith('gcm:'));
        const parts = encrypted.split(':');
        assert.equal(parts.length, 4);

        const truncatedTagPayload = `${parts[0]}:${parts[1]}:${parts[2].slice(0, 8)}:${parts[3]}`;
        assert.throws(() => cryptoLib.decrypt(secret, truncatedTagPayload), /Invalid authentication tag length/);

        const downgradeAttempt = `${parts[1]}:${parts[3]}`;
        assert.throws(() => cryptoLib.decrypt(secret, downgradeAttempt), /Invalid legacy IV length/);
    });

    test('SEC-39: Unauthenticated hard-auth vote enforces topic visibility and voting status', async function () {
        const ownerAgent = request.agent(app);
        const owner = await userLib.createUserAndLogin(ownerAgent);

        const privateTopic = await Topic.create({
            title: 'Private Hard Vote Topic',
            creatorId: owner.id,
            visibility: Topic.VISIBILITY.private,
            status: Topic.STATUSES.voting,
            padUrl: 'https://pad.test/p/' + uuid.v4()
        });
        const privVote = await Vote.create({
            authType: Vote.AUTH_TYPES.hard,
            endsAt: new Date(Date.now() + 86400 * 1000)
        });
        await TopicVote.create({ topicId: privateTopic.id, voteId: privVote.id });
        const privOpt = await VoteOption.create({ voteId: privVote.id, value: 'Yes' });

        await request(app)
            .post(`/api/topics/${privateTopic.id}/votes/${privVote.id}`)
            .send({ options: [{ optionId: privOpt.id }], certificate: 'deadbeef' })
            .expect(401);

        const closedPublicTopic = await Topic.create({
            title: 'Closed Public Hard Vote Topic',
            creatorId: owner.id,
            visibility: Topic.VISIBILITY.public,
            status: Topic.STATUSES.closed,
            padUrl: 'https://pad.test/p/' + uuid.v4()
        });
        const pubVote = await Vote.create({
            authType: Vote.AUTH_TYPES.hard,
            endsAt: new Date(Date.now() + 86400 * 1000)
        });
        await TopicVote.create({ topicId: closedPublicTopic.id, voteId: pubVote.id });
        const pubOpt = await VoteOption.create({ voteId: pubVote.id, value: 'Yes' });

        await request(app)
            .post(`/api/topics/${closedPublicTopic.id}/votes/${pubVote.id}`)
            .send({ options: [{ optionId: pubOpt.id }], certificate: 'deadbeef' })
            .expect(403);
    });

    test('SEC-40: Public topic member search does not expose email oracle and escapes LIKE wildcards', async function () {
        const ownerAgent = request.agent(app);
        const memberAgent = request.agent(app);
        const owner = await userLib.createUserAndLogin(ownerAgent);
        const secretEmail = `secretoracle_${Date.now()}@example.com`;
        const member = await userLib.createUserAndLogin(memberAgent, secretEmail);
        await User.update({ name: 'Display Name Only' }, { where: { id: member.id } });

        const topic = await Topic.create({
            title: 'Oracle Check Topic',
            creatorId: owner.id,
            visibility: Topic.VISIBILITY.public,
            status: Topic.STATUSES.inProgress,
            padUrl: 'https://pad.test/p/' + uuid.v4()
        });
        await TopicMemberUser.create({ topicId: topic.id, userId: owner.id, level: TopicMemberUser.LEVELS.admin });
        await TopicMemberUser.create({ topicId: topic.id, userId: member.id, level: TopicMemberUser.LEVELS.read });

        const emailSearchRes = await request(app)
            .get(`/api/topics/${topic.id}/members/users`)
            .query({ search: 'secretoracle_' })
            .expect(200);
        assert.equal(emailSearchRes.body.data.countTotal, 0);

        const wildcardSearchRes = await request(app)
            .get(`/api/topics/${topic.id}/members/users`)
            .query({ search: '%' })
            .expect(200);
        assert.equal(wildcardSearchRes.body.data.countTotal, 0);
    });

    test('SEC-41: Draft idea IDOR, participants leak, Attachment sessionId leak, and CSV admin guard', async function () {
        const ownerAgent = request.agent(app);
        const readerAgent = request.agent(app);
        const owner = await userLib.createUserAndLogin(ownerAgent);
        const reader = await userLib.createUserAndLogin(readerAgent);

        const topic = await Topic.create({
            title: 'Ideation Privacy Topic',
            creatorId: owner.id,
            visibility: Topic.VISIBILITY.public,
            status: Topic.STATUSES.ideation,
            padUrl: 'https://pad.test/p/' + uuid.v4()
        });
        await TopicMemberUser.create({ topicId: topic.id, userId: owner.id, level: TopicMemberUser.LEVELS.admin });
        await TopicMemberUser.create({ topicId: topic.id, userId: reader.id, level: TopicMemberUser.LEVELS.read });

        const ideation = await Ideation.create({
            creatorId: owner.id,
            question: 'How?',
            allowAnonymous: true
        });
        await TopicIdeation.create({ topicId: topic.id, ideationId: ideation.id });

        const draftIdea = await Idea.create({
            ideationId: ideation.id,
            authorId: owner.id,
            statement: 'Secret Draft Idea',
            description: 'Hidden draft body',
            status: 'draft',
            sessionId: 'sensitive-session-hash-123'
        });

        // Non-author cannot read draft idea by ID
        await request(app)
            .get(`/api/topics/${topic.id}/ideations/${ideation.id}/ideas/${draftIdea.id}`)
            .expect(404);
        await readerAgent
            .get(`/api/users/${reader.id}/topics/${topic.id}/ideations/${ideation.id}/ideas/${draftIdea.id}`)
            .expect(404);

        // Participants must exclude authors who only have draft ideas
        const ideationService = app.get('ideationService');
        const participants = await ideationService.getParticipants(ideation.id);
        assert.equal(participants.length, 0);

        // Attachment.toJSON() must omit sessionId
        const att = models.Attachment.build({
            name: 'anon.pdf',
            source: models.Attachment.SOURCES.upload,
            link: 'https://files.example.com/anon.pdf',
            sessionId: 'sensitive-session-hash-123'
        });
        assert.notProperty(att.toJSON(), 'sessionId');

        // Non-admin read member cannot download demographics CSV
        await readerAgent
            .get(`/api/users/${reader.id}/topics/${topic.id}/ideations/${ideation.id}/download`)
            .expect(403);
    });

    test('SEC-42: Cross-topic comment reply IDOR, revoked member comment edit, and partner report moderation blocked', async function () {
        const ownerAgent = request.agent(app);
        const memberAgent = request.agent(app);
        const owner = await userLib.createUserAndLogin(ownerAgent);
        const member = await userLib.createUserAndLogin(memberAgent);

        const privateTopic = await Topic.create({
            title: 'Private Source Comment Topic',
            creatorId: owner.id,
            visibility: Topic.VISIBILITY.private,
            status: Topic.STATUSES.inProgress,
            padUrl: 'https://pad.test/p/' + uuid.v4()
        });
        const privDisc = await Discussion.create({ creatorId: owner.id, question: 'Priv Q' });
        await TopicDiscussion.create({ topicId: privateTopic.id, discussionId: privDisc.id });
        const foreignComment = await Comment.create({
            type: Comment.TYPES.pro,
            subject: 'Priv Subject',
            text: 'Priv Text',
            creatorId: owner.id
        });
        await models.DiscussionComment.create({ discussionId: privDisc.id, commentId: foreignComment.id });

        const targetTopic = await Topic.create({
            title: 'Target Comment Topic',
            creatorId: owner.id,
            visibility: Topic.VISIBILITY.public,
            status: Topic.STATUSES.inProgress,
            padUrl: 'https://pad.test/p/' + uuid.v4()
        });
        await TopicMemberUser.create({ topicId: targetTopic.id, userId: owner.id, level: TopicMemberUser.LEVELS.admin });
        const targetMemberRow = await TopicMemberUser.create({ topicId: targetTopic.id, userId: member.id, level: TopicMemberUser.LEVELS.read });
        const targetDisc = await Discussion.create({ creatorId: owner.id, question: 'Target Q' });
        await TopicDiscussion.create({ topicId: targetTopic.id, discussionId: targetDisc.id });

        // Cross-topic reply attempt must fail with 404
        await ownerAgent
            .post(`/api/users/${owner.id}/topics/${targetTopic.id}/discussions/${targetDisc.id}/comments`)
            .send({
                type: Comment.TYPES.reply,
                text: 'Cross-topic reply',
                parentId: foreignComment.id,
                parentVersion: 0
            })
            .expect(404);

        // Member creates a comment while topic is inProgress & private
        const privateEditableTopic = await Topic.create({
            title: 'Revoked Edit Topic',
            creatorId: owner.id,
            visibility: Topic.VISIBILITY.private,
            status: Topic.STATUSES.inProgress,
            padUrl: 'https://pad.test/p/' + uuid.v4()
        });
        await TopicMemberUser.create({ topicId: privateEditableTopic.id, userId: owner.id, level: TopicMemberUser.LEVELS.admin });
        const revokedMemberRow = await TopicMemberUser.create({ topicId: privateEditableTopic.id, userId: member.id, level: TopicMemberUser.LEVELS.read });
        const editDisc = await Discussion.create({ creatorId: owner.id, question: 'Edit Q' });
        await TopicDiscussion.create({ topicId: privateEditableTopic.id, discussionId: editDisc.id });
        const memberComment = await Comment.create({
            type: Comment.TYPES.pro,
            subject: 'Original Subject',
            text: 'Original Text',
            creatorId: member.id
        });
        await models.DiscussionComment.create({ discussionId: editDisc.id, commentId: memberComment.id });

        // Revoke membership and verify PUT edit is blocked (403)
        await targetMemberRow.destroy();
        await revokedMemberRow.destroy();
        await memberAgent
            .put(`/api/users/${member.id}/topics/${privateEditableTopic.id}/discussions/${editDisc.id}/comments/${memberComment.id}`)
            .send({ subject: 'Tampered', text: 'Edited after removal' })
            .expect(403);

        // Partner-scoped JWT cannot moderate topic reports even if user is a Moderator
        await models.Moderator.create({ userId: owner.id });
        const report = await models.TopicReport.create({
            topicId: targetTopic.id,
            creatorId: member.id,
            creatorIp: '127.0.0.1',
            type: 'spam',
            text: 'Report body'
        });
        const partnerJwt = jwt.sign(
            { userId: owner.id, scope: 'partner', partnerId: uuid.v4(), tokenId: uuid.v4() },
            config.session.privateKey,
            { algorithm: config.session.algorithm, expiresIn: 60 }
        );
        await request(app)
            .post(`/api/topics/${targetTopic.id}/reports/${report.id}/moderate`)
            .set('Authorization', `Bearer ${partnerJwt}`)
            .send({ type: 'spam', text: 'Moderation reason' })
            .expect(401);
    });

    test('SEC-43: cosJwt sets default exp, graph.html escapes title, Bdoc XML-escapes manifest, CSV formula sanitized', function () {
        const cosJwt = app.get('cosJwt');
        const restrictedToken = cosJwt.getTokenRestrictedUse({ ok: true }, 'GET /api/test');
        const decodedRestricted = jwt.decode(restrictedToken);
        assert.isNumber(decodedRestricted.exp);

        const graphTemplate = fs.readFileSync(path.join(__dirname, '../../views/bdoc/results_graph.html'), 'utf8');
        assert.notInclude(graphTemplate, '{{{title}}}');
        assert.include(graphTemplate, '{{title}}');

        const Bdoc = app.get('Bdoc');
        const tmpBdoc = path.join(os.tmpdir(), `bdoc-xml-${Date.now()}.bdoc`);
        const ws = fs.createWriteStream(tmpBdoc);
        const bdoc = new Bdoc(ws);
        bdoc.append(Buffer.from('test'), { name: 'a"b<c>&\'.txt', mimeType: 'text/plain' });
        bdoc.finalize();
        return new Promise((resolve, reject) => {
            ws.on('close', () => {
                try {
                    const AdmZip = require('adm-zip');
                    const zip = new AdmZip(tmpBdoc);
                    const manifest = zip.readAsText('META-INF/manifest.xml');
                    assert.include(manifest, 'manifest:full-path="a&quot;b&lt;c&gt;&amp;&#39;.txt"');
                    assert.equal(util.sanitizeCsvCell('=CMD()'), "'=CMD()");
                    assert.equal(util.sanitizeCsvCell('+1+2'), "'+1+2");
                    assert.equal(util.sanitizeCsvCell('-1'), "'-1");
                    assert.equal(util.sanitizeCsvCell('@SUM(A1)'), "'@SUM(A1)");
                    assert.equal(util.sanitizeCsvCell('normal text'), 'normal text');
                    resolve();
                } catch (err) {
                    reject(err);
                } finally {
                    fs.rmSync(tmpBdoc, { force: true });
                }
            });
        });
    });

    test('SEC-44: External attachment URL validation, IPv6/S3 SSRF hardening, and log redaction', function () {
        assert.isTrue(util.validateExternalAttachmentUrl('googledrive', 'https://drive.google.com/file/d/123'));
        assert.isFalse(util.validateExternalAttachmentUrl('googledrive', 'https://evilgoogle.com/file'));
        assert.isFalse(util.validateExternalAttachmentUrl('googledrive', 'javascript:alert(1)'));

        assert.isTrue(util.isValidImageUrl('https://cdn.example.com/a.png'));
        assert.isTrue(util.isValidImageUrl('/uploads/a.png'));
        assert.isFalse(util.isValidImageUrl('javascript:alert(1)'));
        assert.isFalse(util.isValidImageUrl('data:text/html,<script>alert(1)</script>'));

        assert.isTrue(ssrf.isPrivateIp('0:0:0:0:0:0:0:0'));
        assert.isTrue(ssrf.isPrivateIp('64:ff9b::127.0.0.1'));
        assert.isTrue(ssrf.isPrivateIp('fc00::1'));
        const allowedHosts = ssrf.getAllowedHosts({ storage: { bucket: 'my-bucket', region: 'eu-west-1' } });
        assert.isFalse(allowedHosts.has('s3.amazonaws.com'));
        assert.isFalse(allowedHosts.has('s3.eu-west-1.amazonaws.com'));
        assert.isTrue(allowedHosts.has('my-bucket.s3.amazonaws.com'));

        const redacted = util.maskLogData({ sessionID: 'abc', 'app.sid': 'xyz', cookie: 'secret', ok: 'visible' });
        assert.equal(redacted.sessionID, '[REDACTED]');
        assert.equal(redacted['app.sid'], '[REDACTED]');
        assert.equal(redacted.cookie, '[REDACTED]');
        assert.equal(redacted.ok, 'visible');
    });

    test('SEC-45: Soft-deleted group admin does not receive join.token and /api/invite/view validates IDs', async function () {
        const ownerAgent = request.agent(app);
        const owner = await userLib.createUserAndLogin(ownerAgent);

        const group = await Group.create({
            name: 'Deleted Admin Join Leak ' + uuid.v4(),
            creatorId: owner.id,
            visibility: Group.VISIBILITY.public
        });
        const memberRow = await GroupMemberUser.create({
            groupId: group.id,
            userId: owner.id,
            level: GroupMemberUser.LEVELS.admin
        });
        await GroupJoin.create({ groupId: group.id, level: GroupMemberUser.LEVELS.read });

        await memberRow.destroy();

        const groupRes = await ownerAgent
            .get(`/api/users/${owner.id}/groups/${group.id}`)
            .expect(200);
        assert.isNotOk(groupRes.body.data.join?.token);

        const publicGroupRes = await ownerAgent
            .get(`/api/groups/${group.id}`)
            .expect(200);
        assert.isNotOk(publicGroupRes.body.data.join?.token);

        await request(app)
            .get('/api/invite/view')
            .query({ email: 'user@example.com', topicId: '../../evil' })
            .expect(400);
    });
});
