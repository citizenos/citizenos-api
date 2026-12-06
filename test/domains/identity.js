'use strict';

const { assert } = require('chai');

const app = require('../../app');
const createInviteResolverRegistry = require('../../src/domains/identity/inviteResolverRegistry');
const createAuthService = require('../../src/domains/identity/services/auth.service');
const createUserService = require('../../src/domains/identity/services/user.service');

const createStubApp = (overrides = {}) => {
    const models = overrides.models || {};
    if (!models.sequelize) {
        models.sequelize = {
            Sequelize: { Op: { in: Symbol('in'), and: Symbol('and') } },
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
        cryptoLib: app.get('cryptoLib'),
        validator: app.get('validator'),
        redis: {
            setResetPasswordToken: async () => {},
            getResetPasswordToken: async () => null,
            deleteResetPasswordToken: async () => {}
        },
        redisCache: {},
        eid: {},
        email: {},
        uuid: app.get('uuid'),
        moment: app.get('moment'),
        cosUpload: {},
        models
    }, overrides);

    services.models = models;

    return {
        get: (key) => services[key]
    };
};

suite('Identity domain & InviteResolverRegistry (Phase 3.1)', function () {
    test('inviteResolverRegistry validates inputs, lists types, and returns first matching invite', async function () {
        const registry = createInviteResolverRegistry();

        assert.throws(() => registry.register('', () => {}), /non-empty string/);
        assert.throws(() => registry.register('topic', 'not-a-fn'), /must be a function/);

        assert.isNull(await registry.resolveValidInvite(null, 'u-1'));
        assert.isNull(await registry.resolveValidInvite(123, 'u-1'));

        const calls = [];
        registry.register('topic', async (inviteId, userId) => {
            calls.push(['topic', inviteId, userId]);
            return inviteId === 'inv-topic' ? { id: inviteId, type: 'topic' } : null;
        });
        registry.register('group', async (inviteId, userId) => {
            calls.push(['group', inviteId, userId]);
            return inviteId === 'inv-group' ? { id: inviteId, type: 'group' } : null;
        });

        assert.deepEqual(registry.listTypes(), ['topic', 'group']);

        const topicRes = await registry.resolveValidInvite('inv-topic', 'u-1');
        assert.deepEqual(topicRes, { id: 'inv-topic', type: 'topic' });
        assert.deepEqual(calls, [['topic', 'inv-topic', 'u-1']]);

        const groupRes = await registry.resolveValidInvite('inv-group', 'u-2');
        assert.deepEqual(groupRes, { id: 'inv-group', type: 'group' });

        assert.isNull(await registry.resolveValidInvite('inv-none', 'u-3'));
    });

    test('authService.findValidInvite delegates through inviteResolverRegistry without invite models', async function () {
        const registry = createInviteResolverRegistry();
        registry.register('custom', async (inviteId, userId) => ({ inviteId, userId, source: 'custom' }));

        const stubApp = createStubApp({
            models: {
                User: { SOURCES: { citizenos: 'citizenos' } },
                UserConnection: { CONNECTION_IDS: {} },
                UserConsent: {},
                TokenRevocation: {},
                Partner: {}
            }
        });
        const authService = createAuthService(stubApp, { inviteResolverRegistry: registry });

        const found = await authService.findValidInvite('inv-1', 'user-1');
        assert.deepEqual(found, { inviteId: 'inv-1', userId: 'user-1', source: 'custom' });
    });

    test('userService.getUsersContactInfo skips empty lists and queries contact attributes', async function () {
        let queryCalls = 0;
        let capturedQuery = null;

        const stubApp = createStubApp({
            models: {
                User: {
                    findAll: async (q) => {
                        queryCalls++;
                        capturedQuery = q;
                        return [{ id: 'u-1', name: 'Alice', email: 'alice@example.com', language: 'en' }];
                    }
                },
                UserConsent: {},
                UserConnection: { CONNECTION_IDS: {} },
                UserNotificationSettings: {}
            }
        });
        const userService = createUserService(stubApp);

        const empty = await userService.getUsersContactInfo([]);
        assert.deepEqual(empty, []);
        assert.equal(queryCalls, 0);

        const contacts = await userService.getUsersContactInfo(['u-1']);
        assert.equal(queryCalls, 1);
        assert.deepEqual(capturedQuery.attributes, ['id', 'name', 'email', 'language']);
        assert.isTrue(capturedQuery.raw);
        assert.deepEqual(contacts, [{ id: 'u-1', name: 'Alice', email: 'alice@example.com', language: 'en' }]);
    });

    test('loaded container exposes identity facade with registered group & topic invite resolvers', function () {
        const identityService = app.get('identityService');
        const partnerService = app.get('partnerService');

        assert.isObject(identityService);
        assert.isObject(identityService.CONNECTION_IDS);
        assert.isFunction(identityService.getUsersContactInfo);
        assert.isFunction(identityService.registerInviteResolver);
        assert.isFunction(identityService.findValidInvite);
        assert.isFunction(identityService.getPartnerById);
        assert.isFunction(identityService.getRegisteredInviteResolverTypes);

        const registeredTypes = identityService.getRegisteredInviteResolverTypes();
        assert.include(registeredTypes, 'group');
        assert.include(registeredTypes, 'topic');

        assert.isObject(partnerService);
        assert.isFunction(partnerService.getPartnerById);
    });
});
