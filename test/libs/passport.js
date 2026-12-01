'use strict';

const assert = require('chai').assert;
const passportFactory = require('../../libs/passport/index');

const createMockApp = function (passportConfig) {
    const registeredStrategies = {};
    const mockPassport = {
        serializeUser: () => {},
        use: (strategy) => {
            registeredStrategies[strategy.name] = strategy;
        }
    };

    const services = {
        passport: mockPassport,
        logger: {
            debug: () => {},
            info: () => {},
            warn: () => {},
            error: () => {}
        },
        config: {
            passport: passportConfig
        },
        urlLib: {
            getApi: (p) => `https://api.example.com${p}`
        },
        util: {},
        validator: {},
        email: {},
        cryptoLib: {},
        cosActivities: {},
        models: {
            sequelize: {},
            User: {},
            UserConnection: {}
        }
    };

    return {
        app: {
            get: (key) => services[key]
        },
        registeredStrategies
    };
};

suite('Passport init', function () {
    test('Initializes only local strategy when external providers are omitted', function () {
        const { app, registeredStrategies } = createMockApp({});
        passportFactory(app).init();

        assert.property(registeredStrategies, 'local');
        assert.notProperty(registeredStrategies, 'google');
        assert.notProperty(registeredStrategies, 'facebook');
    });

    test('Registers google and facebook strategies only when clientId and clientSecret are configured', function () {
        const { app, registeredStrategies } = createMockApp({
            google: {
                clientId: 'g-id',
                clientSecret: 'g-secret',
                callbackUrl: '/api/auth/google/callback'
            },
            facebook: {
                clientId: 'fb-id',
                clientSecret: 'fb-secret',
                callbackUrl: '/api/auth/facebook/callback'
            }
        });
        passportFactory(app).init();

        assert.property(registeredStrategies, 'local');
        assert.property(registeredStrategies, 'google');
        assert.property(registeredStrategies, 'facebook');
        assert.isDefined(registeredStrategies.google._stateStore);
        assert.notEqual(registeredStrategies.google._stateStore.constructor.name, 'NullStore');
        assert.isDefined(registeredStrategies.facebook._stateStore);
        assert.notEqual(registeredStrategies.facebook._stateStore.constructor.name, 'NullStore');
    });

    test('Skips partial google/facebook config missing clientSecret', function () {
        const { app, registeredStrategies } = createMockApp({
            google: { clientId: 'only-id', callbackUrl: '/cb' },
            facebook: { clientSecret: 'only-secret', callbackUrl: '/cb' }
        });
        passportFactory(app).init();

        assert.property(registeredStrategies, 'local');
        assert.notProperty(registeredStrategies, 'google');
        assert.notProperty(registeredStrategies, 'facebook');
    });
});
