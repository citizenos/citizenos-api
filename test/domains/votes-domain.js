'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { Readable } = require('stream');
const fsExtra = require('fs-extra');
const { assert } = require('chai');
const request = require('supertest');
const uuid = require('uuid');
const AdmZip = require('adm-zip');

const app = require('../../app');
const createObjectStorage = require('../../src/shared/storage/objectStorage');
const createTopicService = require('../../services/topic');
const createVoteService = require('../../src/domains/votes/services/vote.service');
const registerVotesTopicStatusSubscriber = require('../../src/domains/votes/subscribers/topicStatus.subscriber');

const readStreamToString = (stream) => new Promise((resolve, reject) => {
    const chunks = [];
    stream.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
    stream.on('error', reject);
    stream.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
});

const createStubTopicServiceApp = ({ models = {}, cosEtherpad = null } = {}) => {
    const fullModels = Object.assign({
        Topic: {
            STATUSES: {
                draft: 'draft',
                inProgress: 'inProgress',
                ideation: 'ideation',
                voting: 'voting',
                followUp: 'followUp',
                closed: 'closed'
            },
            VISIBILITY: { public: 'public', private: 'private' },
            build: (json) => ({ ...json }),
            findByPk: async () => null,
            update: async () => [1]
        },
        TopicMemberUser: { LEVELS: { read: 'read', edit: 'edit', admin: 'admin' } },
        TopicMemberGroup: { LEVELS: {} },
        TopicJoin: { LEVELS: {} },
        TopicReport: { TYPES: {} },
        User: {},
        Vote: {},
        Ideation: {},
        Discussion: {},
        TopicEvent: {},
        TopicAttachment: {},
        Attachment: { SOURCES: {} },
        sequelize: {
            Sequelize: { Op: {} },
            transaction: async (fn) => fn({})
        }
    }, models);

    const services = {
        env: 'test',
        models: fullModels,
        logger: { warn: () => {}, info: () => {}, error: () => {} },
        urlLib: {},
        cosEtherpad,
        cosUpload: {},
        identityService: {
            registerInviteResolver: () => {}
        },
        cosActivities: {
            updateActivity: async () => {},
            createActivity: async () => {},
            deleteActivity: async () => {}
        }
    };

    return {
        get: (key) => services[key]
    };
};

suite('Votes domain module, subscribers & shared objectStorage (Phase 3.4)', function () {
    test('objectStorage local fallback supports exists, putFile, getReadStream, deleteKeys, and traversal guard', async function () {
        const baseDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'cos-obj-local-'));
        const srcFile = path.join(baseDir, 'source-final.bdoc');
        await fs.promises.writeFile(srcFile, 'bdoc-payload-123');

        try {
            const storage = createObjectStorage({ get: () => ({}) }, { backend: 'local', baseDir });
            assert.equal(storage.backend, 'local');

            const key = 'votes/topic-1/vote-1/final.bdoc';
            assert.isFalse(await storage.exists(key));
            assert.isNull(await storage.getReadStream(key));

            await storage.putFile(key, srcFile, { contentType: 'application/vnd.etsi.asic-e+zip' });
            assert.isTrue(await storage.exists(key));

            const readStream = await storage.getReadStream(key);
            assert.isOk(readStream);
            assert.equal(await readStreamToString(readStream), 'bdoc-payload-123');

            await storage.deleteKeys([key, 'votes/topic-1/vote-1/nonexistent.bdoc']);
            assert.isFalse(await storage.exists(key));
            assert.isNull(await storage.getReadStream(key));

            let traversalErr = null;
            try {
                await storage.exists('../outside/secret.bdoc');
            } catch (err) {
                traversalErr = err;
            }
            assert.instanceOf(traversalErr, Error);
        } finally {
            await fsExtra.remove(baseDir);
        }
    });

    test('objectStorage S3 backend uses Put/Head/Get/DeleteObjectCommand and maps NoSuchKey to null/false', async function () {
        const baseDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'cos-obj-s3-'));
        const srcFile = path.join(baseDir, 'final.bdoc');
        await fs.promises.writeFile(srcFile, 's3-bdoc-data');

        const sentCommands = [];
        const objects = new Map();

        const fakeS3Client = {
            send: async (cmd) => {
                const name = cmd.constructor.name;
                const input = cmd.input;
                sentCommands.push({ name, input });

                if (name === 'PutObjectCommand') {
                    const data = await readStreamToString(input.Body);
                    objects.set(input.Key, { data, contentType: input.ContentType });
                    return {};
                }
                if (name === 'HeadObjectCommand') {
                    if (!objects.has(input.Key)) {
                        const err = new Error('NotFound');
                        err.name = 'NotFound';
                        err.$metadata = { httpStatusCode: 404 };
                        throw err;
                    }
                    return {};
                }
                if (name === 'GetObjectCommand') {
                    if (!objects.has(input.Key)) {
                        const err = new Error('NoSuchKey');
                        err.name = 'NoSuchKey';
                        throw err;
                    }
                    return { Body: Readable.from([objects.get(input.Key).data]) };
                }
                if (name === 'DeleteObjectCommand') {
                    if (!objects.has(input.Key)) {
                        const err = new Error('NoSuchKey');
                        err.name = 'NoSuchKey';
                        throw err;
                    }
                    objects.delete(input.Key);
                    return {};
                }
                throw new Error(`Unexpected S3 command: ${name}`);
            }
        };

        try {
            const storage = createObjectStorage(
                { get: () => ({}) },
                { backend: 's3', bucket: 'test-bucket', s3Client: fakeS3Client }
            );
            assert.equal(storage.backend, 's3');

            const key = 'votes/topic-9/vote-9/final.bdoc';
            assert.isFalse(await storage.exists(key));
            assert.isNull(await storage.getReadStream(key));

            await storage.putFile(key, srcFile, { contentType: 'application/vnd.etsi.asic-e+zip' });
            assert.isTrue(await storage.exists(key));

            const putCmd = sentCommands.find((c) => c.name === 'PutObjectCommand');
            assert.equal(putCmd.input.Bucket, 'test-bucket');
            assert.equal(putCmd.input.Key, key);
            assert.equal(putCmd.input.ContentType, 'application/vnd.etsi.asic-e+zip');

            const stream = await storage.getReadStream(key);
            assert.equal(await readStreamToString(stream), 's3-bdoc-data');

            await storage.deleteKeys([key, 'votes/topic-9/vote-9/missing.bdoc']);
            assert.isFalse(await storage.exists(key));
        } finally {
            await fsExtra.remove(baseDir);
        }
    });

    test('topicService.getVotingSnapshot handles full Etherpad sync, fallback on error, and onlyIfEmpty backfill', async function () {
        const updateCalls = [];
        let readPadCalls = 0;
        let syncShouldFail = false;

        const mockTopic = { id: 'topic-snap-1', description: '<html><body></body></html>' };
        const stubApp = createStubTopicServiceApp({
            models: {
                Topic: {
                    STATUSES: { draft: 'draft', inProgress: 'inProgress', voting: 'voting' },
                    VISIBILITY: { public: 'public', private: 'private' },
                    findByPk: async () => mockTopic,
                    update: async (vals, opts) => {
                        updateCalls.push({ vals, opts });
                        return [1];
                    }
                }
            },
            cosEtherpad: {
                hasVisibleHtmlContent: (html) => Boolean(html && html.replace(/<[^>]+>/g, '').trim()),
                readPadTopic: async () => {
                    readPadCalls += 1;
                    return '<p>Recovered pad text</p>';
                },
                syncTopicWithPad: async () => {
                    if (syncShouldFail) throw new Error('Etherpad down');
                    return { id: 'topic-snap-1', description: '<p>Full synced text</p>' };
                }
            }
        });

        const topicService = createTopicService(stubApp);

        // 1. onlyIfEmpty backfills empty topic description and persists it
        const backfilled = await topicService.getVotingSnapshot('topic-snap-1', { id: 'tx-1' }, { topic: mockTopic, onlyIfEmpty: true });
        assert.equal(backfilled.description, '<p>Recovered pad text</p>');
        assert.equal(readPadCalls, 1);
        assert.equal(updateCalls.length, 1);

        // 2. onlyIfEmpty skips readPadTopic once topic has visible content
        await topicService.getVotingSnapshot('topic-snap-1', { id: 'tx-2' }, { topic: mockTopic, onlyIfEmpty: true });
        assert.equal(readPadCalls, 1);

        // 3. Full sync replaces description when Etherpad responds
        const synced = await topicService.getVotingSnapshot('topic-snap-1');
        assert.equal(synced.description, '<p>Full synced text</p>');

        // 4. Full sync falls back to existing DB description on Etherpad error
        syncShouldFail = true;
        mockTopic.description = '<p>Original DB text</p>';
        const fallbackTopic = await topicService.getVotingSnapshot('topic-snap-1', null, { topic: mockTopic });
        assert.equal(fallbackTopic.description, '<p>Original DB text</p>');
    });

    test('registerVotesTopicStatusSubscriber triggers createVoteFiles & deleteFinalBdoc with required guards', async function () {
        const handlers = {};
        const createCalls = [];
        const deleteCalls = [];
        let containerCount = 0;
        let currentVote = { id: 'vote-1', authType: 'hard' };
        let voteOptions = [{ id: 'opt-1', value: 'Yes' }];

        const stubApp = {
            get: (key) => {
                if (key === 'eventBus') {
                    return {
                        subscribe: (type, fn) => {
                            handlers[type] = fn;
                            return () => {};
                        }
                    };
                }
                if (key === 'logger') {
                    return { error: () => {}, warn: () => {}, info: () => {} };
                }
                if (key === 'topicFacade') {
                    return {
                        getTopicSummary: async (id) => ({ id, title: 'Topic 1' })
                    };
                }
                if (key === 'models') {
                    return {
                        Vote: {
                            AUTH_TYPES: { soft: 'soft', hard: 'hard' },
                            findByPk: async () => currentVote
                        },
                        TopicVote: {
                            findOne: async () => ({ topicId: 'topic-1', voteId: 'vote-1' }),
                            findAll: async () => [{ topicId: 'topic-1', voteId: 'vote-1' }]
                        },
                        VoteOption: {
                            findAll: async () => voteOptions
                        },
                        VoteUserContainer: {
                            count: async () => containerCount
                        },
                        sequelize: {
                            transaction: async (fn) => fn({ id: 'tx-sub' })
                        }
                    };
                }
                return null;
            }
        };

        const signingService = {
            createVoteFiles: async (topic, vote, opts, t) => createCalls.push({ topicId: topic.id, voteId: vote.id, opts, t }),
            deleteFinalBdoc: async (topicId, voteId) => deleteCalls.push({ topicId, voteId })
        };

        registerVotesTopicStatusSubscriber(stubApp, { signingService });

        // Transition to voting with hard-auth vote & 0 containers creates files
        await handlers['topic.statusChanged']({
            payload: { topicId: 'topic-1', isTransitioningToVoting: true, voteId: 'vote-1' }
        });
        assert.equal(createCalls.length, 1);
        assert.equal(createCalls[0].voteId, 'vote-1');

        // Non-voting transition is skipped
        await handlers['topic.statusChanged']({
            payload: { topicId: 'topic-1', isTransitioningToVoting: false, voteId: 'vote-1' }
        });
        assert.equal(createCalls.length, 1);

        // Soft-auth vote is skipped
        currentVote = { id: 'vote-1', authType: 'soft' };
        await handlers['topic.statusChanged']({
            payload: { topicId: 'topic-1', isTransitioningToVoting: true, voteId: 'vote-1' }
        });
        assert.equal(createCalls.length, 1);

        // Existing voter containers > 0 is skipped
        currentVote = { id: 'vote-1', authType: 'hard' };
        containerCount = 2;
        await handlers['topic.statusChanged']({
            payload: { topicId: 'topic-1', isTransitioningToVoting: true, voteId: 'vote-1' }
        });
        assert.equal(createCalls.length, 1);

        // Reopened for voting deletes cached final BDOC
        await handlers['topic.reopenedForVoting']({
            payload: { topicId: 'topic-1', voteId: 'vote-1' }
        });
        assert.deepEqual(deleteCalls, [{ topicId: 'topic-1', voteId: 'vote-1' }]);
    });

    test('vote.service.js uses topicFacade and accessService without topicService or cosEtherpad', async function () {
        const facadeCalls = [];
        const accessCalls = [];
        const tx = { id: 'tx-vote' };
        const fakeTopic = { id: 'topic-7', status: 'inProgress' };

        const topicFacade = {
            STATUSES: { draft: 'draft', voting: 'voting' },
            getVotingSnapshot: async (topicId) => {
                facadeCalls.push(['getVotingSnapshot', topicId]);
                return fakeTopic;
            },
            activatePhase: async (topicId, targetStatus, actor, t, opts) => {
                facadeCalls.push(['activatePhase', topicId, targetStatus, actor, t, opts]);
                fakeTopic.status = targetStatus;
                return fakeTopic;
            }
        };

        const accessService = {
            _topicPermission: async (topicId, userId, level, a, b, c, partnerId) => {
                accessCalls.push(['_topicPermission', topicId, userId, level, partnerId]);
                return false;
            }
        };

        const models = {
            Topic: {
                STATUSES: { draft: 'draft', voting: 'voting' }
            },
            Vote: {
                AUTH_TYPES: { soft: 'soft', hard: 'hard' },
                TYPES: { regular: 'regular' },
                build: (data) => Object.assign({ id: 'vote-7', dataValues: {} }, data, {
                    save: async () => {}
                })
            },
            VoteOption: {
                RESERVED_PREFIX: '__',
                build: (o) => Object.assign({}, o, { validate: async () => {} }),
                bulkCreate: async (opts) => opts.map((o, idx) => ({ dataValues: Object.assign({ id: `vo-${idx}` }, o) }))
            },
            VoteUserContainer: {},
            UserConnection: {},
            VoteList: {},
            VoteDelegation: {},
            TopicMemberUser: { LEVELS: { read: 'read' } },
            User: {},
            TopicVote: { create: async () => {} },
            sequelize: {
                Sequelize: { Op: {} },
                transaction: async (fn) => fn(tx)
            }
        };

        const signingService = {
            createVoteFiles: async (resTopic, vote) => {
                facadeCalls.push(['createVoteFiles', resTopic.id, resTopic.status, vote.id]);
            }
        };

        const stubServices = {
            config: { encryption: { salt: 'salt' } },
            models,
            logger: { warn: () => {}, info: () => {}, error: () => {} },
            cosActivities: { createActivity: async () => {} },
            topicFacade,
            accessService,
            jwt: {},
            cosJwt: {},
            urlLib: {},
            util: {},
            email: {},
            sanitizeFilename: (v) => v,
            cryptoLib: {},
            crypto: require('crypto')
        };

        const voteService = createVoteService({ get: (k) => stubServices[k] }, { signingService });

        await voteService.createTopicVote(
            'topic-7',
            'user-1',
            { authType: 'soft', type: 'regular' },
            [{ value: 'Yes' }, { value: 'No' }],
            { ip: '127.0.0.1', method: 'POST', path: '/votes' }
        );

        assert.deepEqual(facadeCalls[0], ['getVotingSnapshot', 'topic-7']);
        assert.deepEqual(facadeCalls[1], [
            'activatePhase',
            'topic-7',
            'voting',
            { type: 'User', id: 'user-1', ip: '127.0.0.1', context: 'POST /votes' },
            tx,
            { topic: fakeTopic }
        ]);
        assert.deepEqual(facadeCalls[2], ['createVoteFiles', 'topic-7', 'voting', 'vote-7']);

        let delegateErr = null;
        try {
            await voteService.createDelegation('topic-7', 'vote-7', 'user-1', 'user-2', null, {});
        } catch (err) {
            delegateErr = err;
        }
        assert.isOk(delegateErr);
        assert.equal(delegateErr.code, 2);
        assert.deepEqual(accessCalls, [['_topicPermission', 'topic-7', 'user-2', 'read', null]]);
    });

    test('loaded container exposes storage, objectStorage, votesFacade, cosSignature, and topicFacade.getVotingSnapshot', function () {
        const storage = app.get('storage');
        const objectStorage = app.get('objectStorage');
        const votesFacade = app.get('votesFacade');
        const voteService = app.get('voteService');
        const cosSignature = app.get('cosSignature');
        const topicFacade = app.get('topicFacade');

        assert.isObject(storage);
        assert.strictEqual(storage.objectStorage, objectStorage);
        assert.isFunction(objectStorage.exists);
        assert.isFunction(objectStorage.getReadStream);
        assert.isFunction(objectStorage.putFile);
        assert.isFunction(objectStorage.deleteKeys);

        assert.isObject(votesFacade);
        assert.isFunction(votesFacade.getVoteResults);
        assert.isFunction(votesFacade.getAllVotesResults);
        assert.isFunction(votesFacade.getBdocURL);
        assert.isFunction(votesFacade.sendPendingVoteReminders);
        assert.isObject(voteService);
        assert.isObject(cosSignature);
        assert.isFunction(cosSignature.createVoteFiles);
        assert.isFunction(cosSignature.deleteFinalBdoc);
        assert.isFunction(topicFacade.getVotingSnapshot);
    });

    const readStreamToBuffer = (stream) => new Promise((resolve, reject) => {
        const chunks = [];
        stream.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
        stream.on('error', reject);
        stream.on('end', () => resolve(Buffer.concat(chunks)));
    });

    const binaryParser = (res, cb) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => cb(null, Buffer.concat(chunks)));
    };

    const createSoftVoteFixture = async () => {
        const models = app.get('models');
        const voteService = app.get('voteService');
        const id = uuid.v4();
        const user = await models.User.create({
            id,
            name: 'Zip Regression User',
            email: `zipreg_${id}@test.local`,
            password: 'Password123!',
            emailIsVerified: true,
            source: models.User.SOURCES.citizenos
        });
        const topic = await models.Topic.create({
            title: 'Zip Regression Topic',
            description: '<p>Test vote description</p>',
            creatorId: user.id,
            visibility: models.Topic.VISIBILITY.private,
            status: models.Topic.STATUSES.inProgress,
            padUrl: 'https://pad.test/p/' + uuid.v4()
        });
        await models.TopicMemberUser.create({
            topicId: topic.id,
            userId: user.id,
            level: models.TopicMemberUser.LEVELS.admin
        });
        const vote = await voteService.createTopicVote(
            topic.id,
            user.id,
            { authType: models.Vote.AUTH_TYPES.soft, type: models.Vote.TYPES.regular, minChoices: 1, maxChoices: 1 },
            [{ value: 'Yes' }, { value: 'No' }],
            { ip: '127.0.0.1', method: 'POST', path: '/votes' }
        );
        const options = await models.VoteOption.findAll({ where: { voteId: vote.id } });
        await voteService.handleTopicVoteSoft(vote, {
            topicId: topic.id,
            userId: user.id,
            options: [{ optionId: options[0].id }],
            activityContext: { ip: '127.0.0.1', method: 'POST', path: '/vote' }
        });
        await topic.update({ status: models.Topic.STATUSES.followUp });
        const voteInfo = await voteService.readTopicVote(topic.id, vote.id, user.id, {
            status: models.Topic.STATUSES.followUp,
            permissions: { level: models.TopicMemberUser.LEVELS.admin }
        });
        const parsed = new URL(voteInfo.dataValues.downloads.zipFinal);
        return { pathAndQuery: parsed.pathname + parsed.search };
    };

    test('objectStorage S3 maps AccessDenied for missing s3:ListBucket to null but rethrows s3:GetObject AccessDenied', async function () {
        const listBucketErr = new Error(
            'User: arn:aws:iam::123:user/api is not authorized to perform: s3:ListBucket on resource: "arn:aws:s3:::bucket" because no identity-based policy allows the s3:ListBucket action'
        );
        listBucketErr.name = 'AccessDenied';
        listBucketErr.Code = 'AccessDenied';
        listBucketErr.$metadata = { httpStatusCode: 403 };

        const getObjectErr = new Error(
            'User: arn:aws:iam::123:user/api is not authorized to perform: s3:GetObject on resource: "arn:aws:s3:::bucket/votes/t/v/final.zip"'
        );
        getObjectErr.name = 'AccessDenied';
        getObjectErr.Code = 'AccessDenied';
        getObjectErr.$metadata = { httpStatusCode: 403 };

        let errToThrow = listBucketErr;
        const fakeS3Client = {
            send: async () => {
                throw errToThrow;
            }
        };

        const storage = createObjectStorage(
            { get: () => ({}) },
            { backend: 's3', bucket: 'test-bucket', s3Client: fakeS3Client }
        );

        assert.isNull(await storage.getReadStream('votes/t/v/final.zip'));

        errToThrow = getObjectErr;
        let caught = null;
        try {
            await storage.getReadStream('votes/t/v/final.zip');
        } catch (err) {
            caught = err;
        }
        assert.strictEqual(caught, getObjectErr);
    });

    test('GET downloads/zip/final succeeds when S3 lacks s3:ListBucket (cache miss -> put -> cache hit)', async function () {
        const originalObjectStorage = app.get('objectStorage');
        const objects = new Map();
        let putCount = 0;

        const fakeS3Client = {
            send: async (cmd) => {
                const name = cmd.constructor.name;
                const input = cmd.input;
                if (name === 'GetObjectCommand') {
                    if (!objects.has(input.Key)) {
                        const err = new Error(
                            'User: arn:aws:iam::123:user/api is not authorized to perform: s3:ListBucket on resource: "arn:aws:s3:::test-bucket" because no identity-based policy allows the s3:ListBucket action'
                        );
                        err.name = 'AccessDenied';
                        err.Code = 'AccessDenied';
                        err.$metadata = { httpStatusCode: 403 };
                        throw err;
                    }
                    return { Body: Readable.from([objects.get(input.Key)]) };
                }
                if (name === 'PutObjectCommand') {
                    putCount += 1;
                    const data = await readStreamToBuffer(input.Body);
                    objects.set(input.Key, data);
                    return {};
                }
                if (name === 'DeleteObjectCommand') {
                    objects.delete(input.Key);
                    return {};
                }
                throw new Error(`Unexpected S3 command: ${name}`);
            }
        };

        const s3Storage = createObjectStorage(
            { get: () => ({}) },
            { backend: 's3', bucket: 'test-bucket', s3Client: fakeS3Client }
        );

        app.set('objectStorage', s3Storage);
        try {
            const { pathAndQuery } = await createSoftVoteFixture();

            const res1 = await request(app).get(pathAndQuery).buffer(true).parse(binaryParser);
            assert.equal(res1.status, 200);
            assert.include(res1.headers['content-type'], 'application/zip');
            assert.equal(putCount, 1);

            const zip1 = new AdmZip(res1.body);
            const entries1 = zip1.getEntries().map((e) => e.entryName);
            assert.include(entries1, 'votes.csv');
            assert.include(entries1, 'graph.html');

            const res2 = await request(app).get(pathAndQuery).buffer(true).parse(binaryParser);
            assert.equal(res2.status, 200);
            assert.include(res2.headers['content-type'], 'application/zip');
            assert.equal(putCount, 1);

            const zip2 = new AdmZip(res2.body);
            const entries2 = zip2.getEntries().map((e) => e.entryName);
            assert.include(entries2, 'votes.csv');
            assert.include(entries2, 'graph.html');
        } finally {
            app.set('objectStorage', originalObjectStorage);
        }
    });

    test('GET downloads/zip/final degrades gracefully when S3 denies both GetObject and PutObject', async function () {
        const originalObjectStorage = app.get('objectStorage');

        const fakeS3Client = {
            send: async (cmd) => {
                const name = cmd.constructor.name;
                if (name === 'GetObjectCommand') {
                    const err = new Error('Access Denied for s3:GetObject');
                    err.name = 'AccessDenied';
                    err.Code = 'AccessDenied';
                    err.$metadata = { httpStatusCode: 403 };
                    throw err;
                }
                if (name === 'PutObjectCommand') {
                    const err = new Error('Access Denied for s3:PutObject');
                    err.name = 'AccessDenied';
                    err.Code = 'AccessDenied';
                    err.$metadata = { httpStatusCode: 403 };
                    throw err;
                }
                throw new Error(`Unexpected S3 command: ${name}`);
            }
        };

        const denyingS3Storage = createObjectStorage(
            { get: () => ({}) },
            { backend: 's3', bucket: 'test-bucket', s3Client: fakeS3Client }
        );

        app.set('objectStorage', denyingS3Storage);
        try {
            const { pathAndQuery } = await createSoftVoteFixture();

            const res = await request(app).get(pathAndQuery).buffer(true).parse(binaryParser);
            assert.equal(res.status, 200);
            assert.include(res.headers['content-type'], 'application/zip');

            const zip = new AdmZip(res.body);
            const entries = zip.getEntries().map((e) => e.entryName);
            assert.include(entries, 'votes.csv');
            assert.include(entries, 'graph.html');
        } finally {
            app.set('objectStorage', originalObjectStorage);
        }
    });
});
