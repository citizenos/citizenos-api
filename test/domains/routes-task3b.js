'use strict';

const { assert } = require('chai');

const app = require('../../app');
const createAuthService = require('../../services/auth');
const createVoteService = require('../../services/vote');

const createStubApp = (overrides = {}) => {
    const models = overrides.models || {};
    if (!models.sequelize) {
        models.sequelize = {
            Sequelize: { Op: { lte: Symbol('lte'), gt: Symbol('gt'), or: Symbol('or'), and: Symbol('and') } },
            QueryTypes: { SELECT: 'SELECT' },
            transaction: async (fn) => fn({}),
            query: async () => [],
            where: () => ({}),
            fn: () => ({}),
            col: () => ({})
        };
    }

    const services = Object.assign({
        logger: { warn: () => {}, error: () => {}, debug: () => {}, info: () => {} },
        urlLib: app.get('urlLib'),
        jwt: app.get('jwt'),
        querystring: app.get('querystring'),
        config: app.get('config'),
        cosActivities: {},
        cosSignature: {},
        cryptoLib: app.get('cryptoLib'),
        crypto: app.get('crypto'),
        eid: {},
        cosJwt: app.get('cosJwt'),
        util: app.get('util'),
        email: {
            sendVoteReminder: async () => {}
        },
        moment: app.get('moment'),
        validator: app.get('validator'),
        redis: {
            setResetPasswordToken: async () => {},
            getResetPasswordToken: async () => null,
            deleteResetPasswordToken: async () => {}
        },
        redisCache: {},
        sanitizeFilename: (v) => v,
        accessService: {
            getEffectiveTopicMembers: async () => []
        },
        models
    }, overrides);

    services.models = models;

    return {
        get: (key) => services[key]
    };
};

suite('Task 3b auth & cron domain helpers', function () {
    test('authService.isPendingInviteUser distinguishes invited null-password accounts', function () {
        const stubApp = createStubApp({
            models: {
                User: { SOURCES: { citizenos: 'citizenos', google: 'google' } },
                UserConnection: { CONNECTION_IDS: {} },
                UserConsent: {},
                TokenRevocation: {},
                TopicInviteUser: {},
                GroupInviteUser: {},
                Partner: {}
            }
        });
        const authService = createAuthService(stubApp);

        assert.isFalse(authService.isPendingInviteUser(null));
        assert.isTrue(authService.isPendingInviteUser({ password: null, source: 'citizenos', UserConnections: [] }));
        assert.isTrue(authService.isPendingInviteUser({ password: null, source: 'citizenos' }));
        assert.isFalse(authService.isPendingInviteUser({ password: 'hash', source: 'citizenos', UserConnections: [] }));
        assert.isFalse(authService.isPendingInviteUser({ password: null, source: 'google', UserConnections: [] }));
        assert.isFalse(authService.isPendingInviteUser({ password: null, source: 'citizenos', UserConnections: [{ id: 'uc-1' }] }));
    });

    test('authService.verifyEmailByCode returns null when missing and updates verified state when found', async function () {
        let currentUser = null;
        let updateCalledWith = null;

        const stubApp = createStubApp({
            models: {
                User: {
                    SOURCES: { citizenos: 'citizenos' },
                    findOne: async () => currentUser,
                    update: async (values, opts) => {
                        updateCalledWith = { values, opts };
                        return [1, [{ id: currentUser.id }]];
                    }
                },
                UserConnection: { CONNECTION_IDS: {} },
                UserConsent: {},
                TokenRevocation: {},
                TopicInviteUser: {},
                GroupInviteUser: {},
                Partner: {}
            }
        });
        const authService = createAuthService(stubApp);

        assert.isNull(await authService.verifyEmailByCode('missing-code'));

        currentUser = { id: 'u-1', emailIsVerified: false };
        const res = await authService.verifyEmailByCode('valid-code');
        assert.deepEqual(res, { id: 'u-1', emailIsVerified: false });
        assert.deepEqual(updateCalledWith.values, { emailIsVerified: true });
        assert.equal(updateCalledWith.opts.where.emailVerificationCode, 'valid-code');
    });

    test('authService.issueOpenIdTokens returns valid accessToken and idToken with matching at_hash and nonce', function () {
        const jwt = app.get('jwt');
        const config = app.get('config');
        const cryptoLib = app.get('cryptoLib');

        const stubApp = createStubApp({
            models: {
                User: { SOURCES: { citizenos: 'citizenos' } },
                UserConnection: { CONNECTION_IDS: {} },
                UserConsent: {},
                TokenRevocation: {
                    build: () => ({ tokenId: 'tok-123' })
                },
                TopicInviteUser: {},
                GroupInviteUser: {},
                Partner: {}
            }
        });
        const authService = createAuthService(stubApp);

        const { accessToken, idToken } = authService.issueOpenIdTokens({
            userId: 'user-1',
            clientId: 'partner-1',
            nonce: 'nonce-1234567890'
        });

        const accessPayload = jwt.verify(accessToken, config.session.publicKey, { algorithms: [config.session.algorithm] });
        const idPayload = jwt.verify(idToken, config.session.publicKey, { algorithms: [config.session.algorithm] });

        assert.equal(accessPayload.userId, 'user-1');
        assert.equal(accessPayload.partnerId, 'partner-1');
        assert.equal(accessPayload.tokenId, 'tok-123');
        assert.equal(idPayload.sub, 'user-1');
        assert.equal(idPayload.aud, 'partner-1');
        assert.equal(idPayload.nonce, 'nonce-1234567890');
        assert.equal(
            idPayload.at_hash,
            cryptoLib.getAtHash(accessToken, 'sha' + config.session.algorithm.match(/[0-9]*$/)[0])
        );
    });

    test('voteService.sendPendingVoteReminders claims due votes, excludes existing voters, and notifies remaining members', async function () {
        const remindersSent = [];
        const voteRecord = { id: 'vote-1' };

        const stubApp = createStubApp({
            models: {
                sequelize: {
                    Sequelize: { Op: { lte: Symbol('lte'), gt: Symbol('gt'), or: Symbol('or') } },
                    QueryTypes: { SELECT: 'SELECT' },
                    query: async () => [{ optionId: 'opt-1', votersCount: 1 }]
                },
                Topic: {},
                Vote: {
                    AUTH_TYPES: { soft: 'soft', hard: 'hard' },
                    findAll: async () => [voteRecord],
                    update: async () => [1]
                },
                VoteOption: {},
                VoteUserContainer: {},
                UserConnection: {},
                VoteList: {
                    findAll: async () => [{ userId: 'u-voted' }]
                },
                VoteDelegation: {},
                TopicMemberUser: {},
                User: {},
                TopicVote: {
                    findOne: async () => ({ topicId: 'topic-1', voteId: 'vote-1' })
                }
            },
            accessService: {
                getEffectiveTopicMembers: async () => [
                    { id: 'u-voted', email: 'voted@example.com' },
                    { id: 'u-pending', email: 'pending@example.com' }
                ]
            },
            email: {
                sendVoteReminder: async (users, vote, topicId) => {
                    remindersSent.push({ users, vote, topicId });
                }
            }
        });
        const voteService = createVoteService(stubApp);

        await voteService.sendPendingVoteReminders();

        assert.equal(remindersSent.length, 1);
        assert.equal(remindersSent[0].topicId, 'topic-1');
        assert.equal(remindersSent[0].vote.votersCount, 1);
        assert.deepEqual(remindersSent[0].users, [{ id: 'u-pending', email: 'pending@example.com' }]);
    });

    test('loaded container exposes all Task 3b domain contracts', function () {
        const authService = app.get('authService');
        const voteService = app.get('voteService');

        assert.isObject(authService.CONNECTION_IDS);
        assert.isString(authService.CONNECTION_IDS.smartid);
        assert.isString(authService.CONNECTION_IDS.esteid);
        assert.isFunction(authService.findUserById);
        assert.isFunction(authService.findUserByEmail);
        assert.isFunction(authService.findUserByEmailAndResetCode);
        assert.isFunction(authService.isPendingInviteUser);
        assert.isFunction(authService.signupLocalUser);
        assert.isFunction(authService.verifyEmailByCode);
        assert.isFunction(authService.hasUserConsent);
        assert.isFunction(authService.issueOpenIdTokens);
        assert.isFunction(voteService.sendPendingVoteReminders);
    });
});
