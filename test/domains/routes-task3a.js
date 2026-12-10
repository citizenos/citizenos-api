'use strict';

const { assert } = require('chai');

const app = require('../../app');
const DomainError = require('../../src/shared/utils/DomainError');
const createStatsQuery = require('../../src/queries/stats.query');
const createDiscussionService = require('../../services/discussion');

const createStubApp = (overrides = {}) => {
    const models = overrides.models || {};
    if (!models.sequelize) {
        models.sequelize = {
            transaction: async (fn) => fn({}),
            query: async () => [],
            QueryTypes: { SELECT: 'SELECT' }
        };
    }

    const services = Object.assign({
        models,
        cosActivities: {
            createActivity: async () => {},
            updateActivity: async () => {},
            deleteActivity: async () => {}
        }
    }, overrides);

    services.models = models;

    return {
        get: (key) => services[key]
    };
};

suite('Task 3a domain contracts & Express-free helpers', function () {
    test('statsQuery.getPlatformStats queries DB and returns single stats row without req/res', async function () {
        const expected = {
            topicsCreated: 10,
            votesCast: 20,
            ideasProposed: 30,
            groupsCreated: 5,
            usersCreated: 50
        };
        let queryCount = 0;

        const stubApp = createStubApp({
            models: {
                sequelize: {
                    QueryTypes: { SELECT: 'SELECT' },
                    query: async (sql, opts) => {
                        queryCount++;
                        assert.include(sql, '"Topics"');
                        assert.equal(opts.type, 'SELECT');
                        return [expected];
                    }
                }
            }
        });

        const statsQuery = createStatsQuery(stubApp);
        const result = await statsQuery.getPlatformStats();
        assert.equal(queryCount, 1);
        assert.deepEqual(result, expected);
    });

    test('discussionService visibility/existence helpers and 404 DomainError guards work cleanly', async function () {
        let currentDiscussion = null;
        let currentTopic = null;

        const stubApp = createStubApp({
            models: {
                Topic: {
                    VISIBILITY: { public: 'public', private: 'private' },
                    findOne: async () => currentTopic
                },
                Discussion: {
                    findOne: async () => currentDiscussion
                },
                TopicDiscussion: {}
            }
        });
        const service = createDiscussionService(stubApp);

        assert.isFalse(await service.verifyVisibleDiscussion('t-1', 'd-1'));

        currentDiscussion = { id: 'd-1', Topics: [{ visibility: 'private' }] };
        assert.isFalse(await service.verifyVisibleDiscussion('t-1', 'd-1'));

        currentDiscussion = { id: 'd-1', Topics: [{ visibility: 'public' }] };
        assert.isTrue(await service.verifyVisibleDiscussion('t-1', 'd-1'));

        currentDiscussion = null;
        assert.isFalse(await service.verifyTopicDiscussion('t-1', 'd-1'));

        currentDiscussion = { id: 'd-1', Topics: [{ id: 't-1' }] };
        assert.isTrue(await service.verifyTopicDiscussion('t-1', 'd-1'));

        currentTopic = null;
        let errUpdate = null;
        try {
            await service.updateByTopic('t-1', 'd-1', { question: 'New?' }, { id: 'u-1' });
        } catch (err) {
            errUpdate = err;
        }
        assert.instanceOf(errUpdate, DomainError);
        assert.equal(errUpdate.code, 40400);

        currentDiscussion = null;
        let errDelete = null;
        try {
            await service.deleteByTopic('t-1', 'd-1', { id: 'u-1' });
        } catch (err) {
            errDelete = err;
        }
        assert.instanceOf(errDelete, DomainError);
        assert.equal(errDelete.code, 40400);
    });

    test('loaded container exposes all Task 3a domain contracts', function () {
        const voteService = app.get('voteService');
        const userService = app.get('userService');
        const topicService = app.get('topicService');
        const authService = app.get('authService');
        const statsQuery = app.get('statsQuery');
        const discussionService = app.get('discussionService');

        assert.isObject(voteService.AUTH_TYPES);
        assert.isString(voteService.AUTH_TYPES.soft);
        assert.isObject(userService.CONNECTION_IDS);
        assert.isString(userService.CONNECTION_IDS.google);
        assert.isObject(topicService.JOIN_LEVELS);
        assert.isFunction(topicService.createWithMeta);
        assert.isFunction(topicService.findByPartnerObjectId);
        assert.isFunction(authService.getPartnerById);
        assert.isFunction(statsQuery.getPlatformStats);
        assert.isFunction(discussionService.createInTransaction);
        assert.isFunction(discussionService.verifyVisibleDiscussion);
        assert.isFunction(discussionService.verifyTopicDiscussion);
        assert.isFunction(discussionService.updateByTopic);
        assert.isFunction(discussionService.deleteByTopic);
    });
});
