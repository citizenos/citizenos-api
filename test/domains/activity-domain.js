'use strict';

const _ = require('lodash');
const { assert } = require('chai');

const app = require('../../app');
const createActivityModule = require('../../src/domains/activity');
const createSearchQuery = require('../../src/queries/search.query');

suite('Activity domain consolidation & queries/ layout (Phase 3.7)', function () {
    test('createActivityModule wires activity services, facade, and notifications subscriber', async function () {
        const subscriptions = [];
        const notifiedActivities = [];
        const stubServices = {
            config: {},
            logger: { warn: () => {}, error: () => {}, info: () => {} },
            lodash: _,
            validator: {},
            uuid: { v4: () => 'uuid-1' },
            urlLib: {},
            moment: () => {},
            cosJwt: {},
            emailClient: {},
            EMAIL_TEMPLATE_ROOT: '/tmp',
            mail: {
                SAFE_TEMPLATE_NAME_RE: /^[a-z]+$/,
                defaultOptions: {},
                resolveTemplate: () => '',
                handleAllPromises: async () => []
            },
            eventBus: {
                subscribe: (eventType, handler) => {
                    subscriptions.push({ eventType, handler });
                    return () => {};
                }
            },
            models: {
                Activity: {},
                Group: {},
                User: {},
                Topic: {},
                Request: {},
                GroupMemberUser: {},
                TopicMemberUser: {},
                TopicMemberGroup: {},
                VoteUserContainer: {},
                sequelize: { transaction: async (fn) => fn({}) }
            }
        };

        const mod = createActivityModule({ get: (k) => stubServices[k] });
        assert.isObject(mod.activityService);
        assert.isObject(mod.activityLogService);
        assert.isObject(mod.cosActivitiesService);
        assert.isObject(mod.notificationsService);
        assert.isObject(mod.emailComposerService);
        assert.isObject(mod.facade);
        assert.isFunction(mod.facade.withTransaction);
        assert.isFunction(mod.facade.parseActivitiesResults);
        assert.deepEqual(
            subscriptions.map((s) => s.eventType),
            ['activity.recorded', 'activity.newsletterRequested', 'activity.recorded']
        );

        mod.notificationsService.sendActivityNotifications = async (activity) => {
            notifiedActivities.push(activity);
        };
        await subscriptions[0].handler({ payload: { activity: { id: 'act-1' } } });
        assert.deepEqual(notifiedActivities, [{ id: 'act-1' }]);

        const sentNewsletters = [];
        mod.emailComposerService.sendNewsletter = async (name) => {
            sentNewsletters.push(name);
        };
        await subscriptions[1].handler({ payload: { newsletterName: 'spring_update' } });
        assert.deepEqual(sentNewsletters, ['spring_update']);

        // Unread cache subscriber is registered as subscriptions[2]
        const bumpedKeys = [];
        stubServices.redisCache = {
            bumpActivityUnreadVersions: async (keys) => {
                bumpedKeys.push(...keys);
            }
        };
        await subscriptions[2].handler({
            payload: {
                activity: {
                    actorType: 'User',
                    actorId: 'u-actor',
                    userIds: ['u-target'],
                    topicIds: ['t-1'],
                    groupIds: ['g-1']
                },
                topicIds: ['t-1']
            }
        });
        assert.deepEqual(bumpedKeys, ['u:u-actor', 'u:u-target', 't:t-1', 'g:g-1']);
    });

    test('searchQuery.searchUsers enforces minimum length and escapes LIKE wildcards', async function () {
        const queryArgs = [];
        const stubApp = {
            get: (key) => {
                if (key !== 'models') return null;
                return {
                    sequelize: {
                        Sequelize: {
                            Op: {
                                iLike: '$iLike',
                                or: '$or',
                                and: '$and'
                            }
                        }
                    },
                    User: {
                        findAndCountAll: async (opts) => {
                            queryArgs.push(opts);
                            return { rows: [{ id: 'u-1', name: 'Alice_100%' }], count: 1 };
                        }
                    },
                    Group: {},
                    Topic: {}
                };
            }
        };

        const searchQuery = createSearchQuery(stubApp);

        const shortRes = await searchQuery.searchUsers('abc');
        assert.deepEqual(shortRes, { results: { public: { users: { rows: [], count: 0 } } } });
        assert.equal(queryArgs.length, 0);

        const matchRes = await searchQuery.searchUsers('a_b%c');
        assert.equal(queryArgs.length, 1);
        assert.equal(matchRes.results.public.users.count, 1);
        assert.equal(queryArgs[0].where.$or[0].name.$iLike, 'a\\_b\\%c%');
    });

    test('loaded container exposes all 9 domain facades, all 4 query models, and activity/search shims', function () {
        const domainKeys = [
            'accessService',
            'identityService',
            'topicFacade',
            'commentsFacade',
            'discussionFacade',
            'ideationFacade',
            'votesFacade',
            'groupFacade',
            'activityFacade'
        ];
        domainKeys.forEach((key) => {
            assert.isObject(app.get(key), `Expected container key ${key} to be registered`);
        });

        const queryKeys = ['searchQuery', 'statsQuery', 'topicReadModelQuery', 'groupTopicsQuery'];
        queryKeys.forEach((key) => {
            assert.isObject(app.get(key), `Expected query model ${key} to be registered`);
        });
        assert.strictEqual(app.get('searchService'), app.get('searchQuery'));

        assert.strictEqual(require('../../services/activity'), require('../../src/domains/activity/services/activity.service'));
        assert.strictEqual(require('../../services/activityLog'), require('../../src/domains/activity/services/activityLog.service'));
        assert.strictEqual(require('../../services/search'), require('../../src/queries/search.query'));
        assert.strictEqual(require('../../libs/cosActivities'), require('../../src/domains/activity/services/cosActivities.service'));
        assert.strictEqual(require('../../libs/notifications'), require('../../src/domains/activity/services/notifications.service'));
        assert.strictEqual(require('../../libs/email'), require('../../src/domains/activity/services/emailComposer.service'));
    });
});
