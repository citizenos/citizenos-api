'use strict';

const { assert } = require('chai');

const app = require('../../app');
const createTopicModule = require('../../src/domains/topic');
const createTopicReadModelQuery = require('../../src/queries/topicReadModel.query');

suite('Topic domain consolidation & topicReadModelQuery (Phase 3.6)', function () {
    test('topicReadModelQuery delegates vote read models via votesFacade and syncTopicAuthors via topicFacade', async function () {
        const calls = [];
        let queryResponder = async () => [];

        const stubServices = {
            logger: { warn: () => {}, error: () => {}, info: () => {} },
            urlLib: { getFe: (tpl, params) => `/topics/${params.topicId}` },
            cosEtherpad: {
                topicPadRevisions: async (topicId) => {
                    calls.push(['topicPadRevisions', topicId]);
                    return { revisions: 4 };
                },
                getUserAccessUrl: (topic, uid, name, lang) => {
                    calls.push(['getUserAccessUrl', topic.id, uid, lang]);
                    return `https://pad.example/p/${topic.id}`;
                }
            },
            topicFacade: {
                syncTopicAuthors: async (topicId) => {
                    calls.push(['syncTopicAuthors', topicId]);
                }
            },
            votesFacade: {
                getVoteResults: async (voteId, userId) => {
                    calls.push(['getVoteResults', voteId, userId]);
                    return [
                        { optionId: 'opt-1', voteCount: '3', votersCount: 4, selected: Boolean(userId) },
                        { optionId: 'opt-2', voteCount: '1', votersCount: 4, selected: false }
                    ];
                },
                getBdocURL: (params) => {
                    calls.push(['getBdocURL', params]);
                    return `https://api.example/bdoc/${params.voteId}`;
                },
                getAllVotesResults: async () => {
                    calls.push(['getAllVotesResults']);
                    return [{ optionId: 'opt-1', voteCount: '5', votersCount: 5 }];
                }
            },
            models: {
                Topic: {
                    VISIBILITY: { public: 'public', private: 'private' },
                    STATUSES: { draft: 'draft', inProgress: 'inProgress', voting: 'voting' }
                },
                TopicMemberUser: { LEVELS: { none: 'none', read: 'read', admin: 'admin' } },
                Vote: { AUTH_TYPES: { soft: 'soft', hard: 'hard' } },
                sequelize: {
                    QueryTypes: { SELECT: 'SELECT' },
                    query: (...args) => queryResponder(...args)
                }
            }
        };

        const readModel = createTopicReadModelQuery({ get: (k) => stubServices[k] });

        queryResponder = async () => [{
            id: 'topic-pub-1',
            visibility: 'public',
            permission: { level: 'none' },
            vote: { id: 'vote-pub-1', options: ['opt-1:Yes:idea-1', 'opt-2:No:'] },
            report: { id: null }
        }];
        const pubTopic = await readModel.readPublicTopic('topic-pub-1', ['vote']);
        assert.equal(pubTopic.revision, 4);
        assert.equal(pubTopic.vote.votersCount, 4);
        assert.equal(pubTopic.vote.options.count, 2);
        assert.equal(pubTopic.vote.options.rows[0].voteCount, 3);
        assert.equal(pubTopic.vote.options.rows[0].ideaId, 'idea-1');
        assert.isUndefined(pubTopic.report);

        queryResponder = async () => [{
            id: 'topic-auth-1',
            visibility: 'private',
            permission: { level: 'read' },
            join: { token: 'secret-tok', level: 'read' },
            user: { id: 'u-1', name: 'Alice', language: 'et' },
            vote: { id: 'vote-auth-1', authType: 'hard', options: ['opt-1:Yes:', 'opt-2:No:'] },
            report: { id: null }
        }];
        const authTopic = await readModel.readAuthTopic('topic-auth-1', ['vote'], { id: 'u-1' }, null);
        assert.isNull(authTopic.join.token);
        assert.isNull(authTopic.join.level);
        assert.equal(authTopic.padUrl, 'https://pad.example/p/topic-auth-1');
        assert.equal(authTopic.vote.downloads.bdocVote, 'https://api.example/bdoc/vote-auth-1');

        queryResponder = async () => [{
            id: 'topic-list-1',
            countTotal: 1,
            vote: { id: 'vote-pub-1', options: ['opt-1:Yes:'] }
        }];
        const pubList = await readModel.listPublicTopics({ include: ['vote'] });
        assert.equal(pubList.count, 1);
        assert.equal(pubList.rows[0].vote.votersCount, 5);
        assert.equal(pubList.rows[0].vote.options.rows[0].voteCount, 5);
        assert.include(calls.map((c) => c[0]), 'getAllVotesResults');
    });

    test('createTopicModule wires topic, etherpad, docx, activity subscriber, and topic invite resolver', function () {
        const subscriptions = [];
        const resolvers = [];
        const stubServices = {
            config: {
                url: { api: 'https://api.example' },
                services: { etherpad: { host: 'localhost', port: 9001 } }
            },
            TEMPLATE_ROOT: '/tmp',
            fs: {},
            jwt: {},
            logger: { warn: () => {}, error: () => {}, info: () => {} },
            urlLib: {},
            cosActivities: {},
            cosUpload: {},
            etherpadClient: {},
            identityService: {
                registerInviteResolver: (type, fn) => resolvers.push({ type, fn })
            },
            eventBus: {
                subscribe: (eventType, handler) => {
                    subscriptions.push({ eventType, handler });
                    return () => {};
                }
            },
            models: {
                Topic: { STATUSES: { draft: 'draft' }, VISIBILITY: { public: 'public', private: 'private' } },
                TopicMemberUser: { LEVELS: { read: 'read', admin: 'admin' } },
                TopicMemberGroup: { LEVELS: { read: 'read', admin: 'admin' } },
                TopicJoin: { LEVELS: { read: 'read' } },
                TopicEvent: {},
                TopicAttachment: {},
                Attachment: { SOURCES: {} },
                TopicInviteUser: {},
                TopicReport: { TYPES: {} },
                User: {},
                UserConnection: {},
                Vote: {},
                Ideation: {},
                Discussion: {},
                sequelize: {
                    Sequelize: { Op: {} },
                    query: async () => []
                }
            }
        };

        const mod = createTopicModule({ get: (k) => stubServices[k] });
        assert.isObject(mod.topicService);
        assert.isObject(mod.etherpadService);
        assert.isFunction(mod.docxService);
        assert.isObject(mod.facade);
        assert.isFunction(mod.facade.syncTopicAuthors);
        assert.equal(subscriptions[0].eventType, 'activity.recorded');
        assert.equal(resolvers[0].type, 'topic');
        assert.strictEqual(resolvers[0].fn, mod.topicService.findValidTopicInvite);
    });

    test('loaded container exposes topicReadModelQuery, consolidated topic shims, and facade', function () {
        const topicService = app.get('topicService');
        const topicFacade = app.get('topicFacade');
        const topicReadModelQuery = app.get('topicReadModelQuery');
        const cosEtherpad = app.get('cosEtherpad');
        const cosHtmlToDocx = app.get('cosHtmlToDocx');

        assert.isObject(topicReadModelQuery);
        assert.isFunction(topicReadModelQuery.readPublicTopic);
        assert.isFunction(topicReadModelQuery.readAuthTopic);
        assert.isFunction(topicReadModelQuery.listUserTopics);
        assert.isFunction(topicReadModelQuery.listPublicTopics);

        assert.isUndefined(topicService.readPublicTopic);
        assert.isUndefined(topicService.readAuthTopic);
        assert.isUndefined(topicService.listUserTopics);
        assert.isUndefined(topicService.listPublicTopics);

        assert.isFunction(topicFacade.syncTopicAuthors);
        assert.isObject(cosEtherpad);
        assert.isFunction(cosHtmlToDocx);
        assert.strictEqual(require('../../libs/cosEtherpad'), require('../../src/domains/topic/services/etherpad.service'));
        assert.strictEqual(require('../../libs/cosHtmlToDocx'), require('../../src/domains/topic/services/docx.service'));
        assert.strictEqual(require('../../services/topic'), require('../../src/domains/topic/services/topic.service'));
    });
});
