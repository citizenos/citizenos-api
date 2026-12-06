'use strict';

const _ = require('lodash');
const { assert } = require('chai');

const app = require('../../app');
const DomainError = require('../../src/shared/utils/DomainError');
const createGroupModule = require('../../src/domains/group');
const createGroupRequestsService = require('../../src/domains/group/services/groupRequests.service');
const createGroupTopicsQuery = require('../../src/queries/groupTopics.query');

suite('Group domain module & decoupling (Phase 3.5)', function () {
    test('groupRequests.service uses accessService._topicPermission instead of topicService', async function () {
        const topicPermissionCalls = [];
        const groupPermissionCalls = [];
        let topicPermissionResult = { topic: { permissions: { level: 'admin' } } };
        let groupPermissionResult = true;
        let currentRequest = null;

        const stubServices = {
            models: {
                Group: { findOne: async () => ({ id: 'group-1', name: 'G1' }) },
                Topic: { findOne: async () => ({ id: 'topic-1', title: 'T1', visibility: 'private' }) },
                TopicMemberGroup: {
                    LEVELS: { read: 'read', edit: 'edit', admin: 'admin' },
                    findOne: async () => null
                },
                GroupMemberUser: { LEVELS: { read: 'read', admin: 'admin' } },
                Request: {
                    findOne: async () => currentRequest,
                    upsert: async (data) => [{ toJSON: () => Object.assign({ id: 'req-1' }, data) }]
                },
                sequelize: {
                    Sequelize: { Op: { eq: Symbol('eq'), ne: Symbol('ne') } },
                    transaction: async (fn) => fn({ id: 'tx-req' })
                }
            },
            cosActivities: { offerActivity: async () => {} },
            email: { sendRequestAddTopicGroup: async () => {} },
            accessService: {
                _topicPermission: async (...args) => {
                    topicPermissionCalls.push(args);
                    return topicPermissionResult;
                },
                _groupPermission: async (...args) => {
                    groupPermissionCalls.push(args);
                    return groupPermissionResult;
                }
            }
        };

        const groupRequestsService = createGroupRequestsService({ get: (k) => stubServices[k] });

        const created = await groupRequestsService.createTopicRequests({
            groupId: 'group-1',
            userId: 'user-1',
            topics: [{ topicId: 'topic-1', level: 'edit', text: 'Please add' }],
            activityContext: { ip: '127.0.0.1', method: 'POST', path: '/requests' }
        });
        assert.equal(created.count, 1);
        assert.deepEqual(topicPermissionCalls[0], ['topic-1', 'user-1', 'admin']);

        topicPermissionResult = null;
        let deniedErr = null;
        try {
            await groupRequestsService.createTopicRequests({
                groupId: 'group-1',
                userId: 'user-1',
                topics: [{ topicId: 'topic-1', level: 'edit' }]
            });
        } catch (err) {
            deniedErr = err;
        }
        assert.instanceOf(deniedErr, DomainError);
        assert.equal(deniedErr.code, 40001);

        // updateTopicRequest: non-topic-admin group admin cannot escalate read -> admin, but can accept/downgrade edit -> read
        currentRequest = {
            id: 'req-1',
            topicId: 'topic-1',
            groupId: 'group-1',
            creatorId: 'other-user',
            level: 'read',
            save: async () => {}
        };
        let escalateErr = null;
        try {
            await groupRequestsService.updateTopicRequest({
                groupId: 'group-1',
                requestId: 'req-1',
                level: 'admin',
                userId: 'user-1'
            });
        } catch (err) {
            escalateErr = err;
        }
        assert.instanceOf(escalateErr, DomainError);
        assert.equal(escalateErr.status, 403);
        assert.deepEqual(topicPermissionCalls[2], ['topic-1', 'user-1', 'admin', false]);
        assert.deepEqual(groupPermissionCalls[0], ['group-1', 'user-1', 'admin']);

        topicPermissionResult = true;
        groupPermissionResult = false;
        const escalatedByTopicAdmin = await groupRequestsService.updateTopicRequest({
            groupId: 'group-1',
            requestId: 'req-1',
            level: 'admin',
            userId: 'user-1'
        });
        assert.equal(escalatedByTopicAdmin.level, 'admin');
    });

    test('groupTopicsQuery delegates vote aggregation through votesFacade without voteService', async function () {
        let getAllVotesCalls = 0;

        const stubServices = {
            logger: { warn: () => {}, info: () => {}, error: () => {} },
            lodash: _,
            urlLib: { getFe: (tpl, params) => `/topics/${params.topicId}` },
            votesFacade: {
                getAllVotesResults: async () => {
                    getAllVotesCalls += 1;
                    return [
                        { optionId: 'opt-1', voteCount: 4, votersCount: 7 },
                        { optionId: 'opt-2', voteCount: 3, votersCount: 7 }
                    ];
                }
            },
            models: {
                Group: {
                    VISIBILITY: { public: 'public', private: 'private' },
                    findOne: async () => ({ id: 'group-1', visibility: 'public' })
                },
                TopicMemberGroup: { LEVELS: { none: 'none', read: 'read' } },
                sequelize: {
                    QueryTypes: { SELECT: 'SELECT' },
                    query: async () => [{
                        id: 'topic-1',
                        title: 'Budget',
                        countTotal: 1,
                        vote: {
                            id: 'vote-1',
                            options: ['opt-1:Yes', 'opt-2:No']
                        }
                    }]
                }
            }
        };

        const groupTopicsQuery = createGroupTopicsQuery({ get: (k) => stubServices[k] });
        const result = await groupTopicsQuery.listGroupMemberTopics({
            groupId: 'group-1',
            userId: null,
            visibility: 'public',
            query: { include: 'vote' }
        });

        assert.equal(getAllVotesCalls, 1);
        assert.equal(result.count, 1);
        assert.equal(result.rows[0].vote.votersCount, 7);
        assert.deepEqual(result.rows[0].vote.options.rows, [
            { id: 'opt-1', value: 'Yes', voteCount: 4 },
            { id: 'opt-2', value: 'No', voteCount: 3 }
        ]);
    });

    test('createGroupModule registers group invite resolver and loaded container exposes groupFacade', function () {
        const registered = [];
        const stubServices = {
            config: {},
            logger: { warn: () => {}, info: () => {}, error: () => {} },
            lodash: _,
            cosActivities: {},
            cosUpload: {},
            validator: {},
            email: {},
            util: {},
            models: {
                Group: { VISIBILITY: { public: 'public', private: 'private' } },
                GroupJoin: { LEVELS: { read: 'read', edit: 'edit' } },
                GroupFavourite: {},
                GroupMemberUser: { LEVELS: { read: 'read', edit: 'edit', admin: 'admin' } },
                GroupInviteUser: {},
                Topic: {},
                TopicMemberGroup: { LEVELS: { read: 'read', edit: 'edit', admin: 'admin' } },
                Request: {},
                User: {},
                UserConnection: {},
                sequelize: { Sequelize: { Op: {} } }
            },
            identityService: {
                registerInviteResolver: (type, fn) => registered.push({ type, fn })
            }
        };

        const mod = createGroupModule({ get: (k) => stubServices[k] });
        assert.isObject(mod.groupService);
        assert.isObject(mod.facade);
        assert.equal(registered.length, 1);
        assert.equal(registered[0].type, 'group');
        assert.strictEqual(registered[0].fn, mod.groupService.findValidGroupInvite);

        const groupFacade = app.get('groupFacade');
        const groupService = app.get('groupService');
        const identityService = app.get('identityService');

        assert.isObject(groupFacade);
        assert.isObject(groupFacade.LEVELS);
        assert.isFunction(groupFacade.getById);
        assert.isFunction(groupFacade.getByIdPublic);
        assert.isFunction(groupFacade.list);
        assert.isFunction(groupFacade.listPublic);
        assert.isFunction(groupFacade.findValidGroupInvite);
        assert.isObject(groupService);
        assert.include(identityService.getRegisteredInviteResolverTypes(), 'group');
        assert.include(identityService.getRegisteredInviteResolverTypes(), 'topic');
    });
});
