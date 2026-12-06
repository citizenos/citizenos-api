'use strict';

const { assert } = require('chai');

const app = require('../../app');
const DomainError = require('../../src/shared/utils/DomainError');
const createTopicFacade = require('../../src/domains/topic/public');
const createTopicService = require('../../services/topic');
const createIdeationModule = require('../../src/domains/ideation');
const createIdeationService = require('../../src/domains/ideation/services/ideation.service');

const createStubTopicServiceApp = ({ models = {}, cosActivities = {} } = {}) => {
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
            build: (json) => ({ ...json, _builtTarget: true })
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
        cosEtherpad: {},
        cosSignature: {},
        cosUpload: {},
        identityService: {
            registerInviteResolver: () => {}
        },
        cosActivities: Object.assign({
            updateActivity: async () => {},
            createActivity: async () => {},
            deleteActivity: async () => {}
        }, cosActivities)
    };

    return {
        get: (key) => services[key]
    };
};

suite('Ideation domain module & topicFacade contract', function () {
    test('createTopicFacade forwards STATUSES, ensureParticipant(topicId, userId, tx) arg order, incrementCommentCount, and getTopicSummary', async function () {
        const calls = [];
        const stubTopicService = {
            STATUSES: { draft: 'draft', ideation: 'ideation', inProgress: 'inProgress', voting: 'voting' },
            VISIBILITY: { public: 'public', private: 'private' },
            LEVELS: { read: 'read', edit: 'edit', admin: 'admin' },
            activatePhase: async (topicId, targetStatus, actor, tx, options) => {
                calls.push(['activatePhase', topicId, targetStatus, actor, tx, options]);
                return { id: topicId, status: targetStatus };
            },
            addUserAsMember: async (userId, topicId, tx) => {
                calls.push(['addUserAsMember', userId, topicId, tx]);
            },
            incrementCommentCount: async (topicId, tx) => {
                calls.push(['incrementCommentCount', topicId, tx]);
            },
            getTopicSummary: async (topicId, tx) => {
                calls.push(['getTopicSummary', topicId, tx]);
                return { id: topicId, status: 'inProgress' };
            }
        };

        const facade = createTopicFacade(stubTopicService);
        const tx = { id: 'tx-1' };

        assert.deepEqual(facade.STATUSES, stubTopicService.STATUSES);
        assert.deepEqual(facade.VISIBILITY, stubTopicService.VISIBILITY);
        assert.deepEqual(facade.LEVELS, stubTopicService.LEVELS);

        await facade.ensureParticipant('topic-42', 'user-99', tx);
        await facade.incrementCommentCount('topic-42', tx);
        const summary = await facade.getTopicSummary('topic-42', tx);
        const activated = await facade.activatePhase('topic-42', 'ideation', { id: 'user-99' }, tx, { includeOldTopicAsTarget: true });

        assert.deepEqual(summary, { id: 'topic-42', status: 'inProgress' });
        assert.deepEqual(activated, { id: 'topic-42', status: 'ideation' });
        assert.deepEqual(calls, [
            ['addUserAsMember', 'user-99', 'topic-42', tx],
            ['incrementCommentCount', 'topic-42', tx],
            ['getTopicSummary', 'topic-42', tx],
            ['activatePhase', 'topic-42', 'ideation', { id: 'user-99' }, tx, { includeOldTopicAsTarget: true }]
        ]);
    });

    test('topicService.activatePhase validates status, handles missing/draft topics, and logs updateActivity cleanly', async function () {
        const activityCalls = [];
        const saveCalls = [];
        let foundTopic = null;

        const stubApp = createStubTopicServiceApp({
            models: {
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
                    build: (json) => Object.assign({ _isOldTopic: true }, json),
                    findByPk: async () => foundTopic
                }
            },
            cosActivities: {
                updateActivity: async (topic, target, actor, context, tx) => {
                    activityCalls.push({
                        newStatus: topic.status,
                        target,
                        actor,
                        context,
                        tx
                    });
                }
            }
        });

        const topicService = createTopicService(stubApp);
        const tx = { id: 'tx-activate' };

        let invalidErr = null;
        try {
            await topicService.activatePhase('t-1', 'nonexistent', { id: 'u-1' }, tx);
        } catch (err) {
            invalidErr = err;
        }
        assert.instanceOf(invalidErr, DomainError);
        assert.equal(invalidErr.code, 40000);

        let notFoundErr = null;
        try {
            await topicService.activatePhase('t-missing', 'ideation', { id: 'u-1' }, tx);
        } catch (err) {
            notFoundErr = err;
        }
        assert.instanceOf(notFoundErr, DomainError);
        assert.equal(notFoundErr.code, 40400);

        // Draft topic remains draft without activity/save
        foundTopic = {
            id: 't-draft',
            status: 'draft',
            toJSON: () => ({ id: 't-draft', status: 'draft' }),
            save: async () => saveCalls.push('draft-save')
        };
        const draftRes = await topicService.activatePhase('t-draft', 'ideation', { id: 'u-1' }, tx);
        assert.equal(draftRes.status, 'draft');
        assert.equal(activityCalls.length, 0);
        assert.equal(saveCalls.length, 0);

        // Non-draft topic transitions cleanly with optional oldTopic target
        foundTopic = {
            id: 't-active',
            status: 'inProgress',
            toJSON: () => ({ id: 't-active', status: 'inProgress' }),
            save: async (opts) => {
                saveCalls.push(opts);
            }
        };
        await topicService.activatePhase(
            't-active',
            'ideation',
            { type: 'User', id: 'u-1', ip: '127.0.0.1', context: 'POST /ideations' },
            tx,
            { includeOldTopicAsTarget: true }
        );
        assert.equal(foundTopic.status, 'ideation');
        assert.equal(activityCalls.length, 1);
        assert.equal(activityCalls[0].newStatus, 'ideation');
        assert.deepEqual(activityCalls[0].target, { _isOldTopic: true, id: 't-active', status: 'inProgress' });
        assert.equal(activityCalls[0].context, 'POST /ideations');
        assert.deepEqual(saveCalls[0], { returning: true, transaction: tx });
    });

    test('ideation.service.js uses topicFacade (no direct topicService or topic.status mutation)', async function () {
        const facadeCalls = [];
        const tx = { id: 'tx-ideation' };
        const fakeTopic = { id: 't-1', status: 'inProgress' };

        const topicFacade = {
            STATUSES: { draft: 'draft', ideation: 'ideation' },
            VISIBILITY: { public: 'public', private: 'private' },
            getTopicSummary: async (topicId, t) => {
                facadeCalls.push(['getTopicSummary', topicId, t]);
                return fakeTopic;
            },
            activatePhase: async (topicId, targetStatus, actor, t, options) => {
                facadeCalls.push(['activatePhase', topicId, targetStatus, actor, t, options]);
                return fakeTopic;
            },
            ensureParticipant: async (topicId, userId, t) => {
                facadeCalls.push(['ensureParticipant', topicId, userId, t]);
            }
        };

        const models = {
            Ideation: {
                build: (data) => Object.assign({ id: 'idn-1' }, data, {
                    save: async () => {}
                }),
                findByPk: async () => ({
                    id: 'idn-1',
                    allowAnonymous: false
                }),
                findOne: async () => ({
                    id: 'idn-1',
                    allowAnonymous: false,
                    deadline: null
                })
            },
            Idea: {
                build: (data) => Object.assign({ id: 'idea-1' }, data, {
                    save: async () => {}
                }),
                findOne: async () => ({ id: 'idea-1', ideationId: 'idn-1' })
            },
            Topic: {
                STATUSES: { draft: 'draft', ideation: 'ideation' },
                VISIBILITY: { public: 'public', private: 'private' }
            },
            TopicIdeation: { create: async () => {} },
            Folder: {},
            FolderIdea: {},
            IdeaVote: {
                findOne: async () => null,
                create: async (data) => Object.assign({ id: 'iv-1' }, data)
            },
            IdeaFavourite: {},
            IdeaAttachment: { ATTACHMENT_TYPES: { file: 'file', image: 'image' } },
            Attachment: { SOURCES: {} },
            Report: {},
            IdeaReport: {},
            sequelize: {
                QueryTypes: { SELECT: 'SELECT', UPDATE: 'UPDATE' },
                transaction: async (fn) => fn(tx),
                query: async () => [{ id: 'idea-1', up: { count: 1 } }]
            }
        };

        const stubServices = {
            env: 'test',
            config: { attachments: { limit: 5 } },
            models,
            cosActivities: {
                createActivity: async () => {},
                updateActivity: async () => {},
                deleteActivity: async () => {},
                addActivity: async () => {}
            },
            cosUpload: {},
            email: {},
            topicFacade,
            activityLogService: {
                withTransaction: async (fn) => fn(tx)
            }
        };

        const stubApp = {
            get: (key) => stubServices[key]
        };

        const ideationService = createIdeationService(stubApp);

        await ideationService.create('t-1', { question: 'Q?' }, 'user-1', { ip: '1.2.3.4', path: 'POST /ideations' });
        await ideationService.createIdea('idn-1', 't-1', { statement: 'Idea', status: 'published' }, 'user-2', null, { ip: '1.2.3.4', path: 'POST /ideas' });
        await ideationService.createIdeaVote('idn-1', 'idea-1', 't-1', 1, 'user-3', { ip: '1.2.3.4', path: 'POST /votes' });

        assert.equal(fakeTopic.status, 'inProgress');
        assert.deepEqual(facadeCalls[0], ['getTopicSummary', 't-1', tx]);
        assert.deepEqual(facadeCalls[1], [
            'activatePhase',
            't-1',
            'ideation',
            { type: 'User', id: 'user-1', ip: '1.2.3.4', context: 'POST /ideations' },
            tx,
            { topic: fakeTopic, includeOldTopicAsTarget: true }
        ]);
        assert.deepEqual(facadeCalls[2], ['ensureParticipant', 't-1', 'user-2', tx]);
        assert.deepEqual(facadeCalls[3], ['ensureParticipant', 't-1', 'user-3', tx]);
    });

    test('createIdeationModule registers idea adapter and loaded container exposes topicFacade & ideationFacade', function () {
        const registered = [];
        const stubModuleServices = {
            config: { attachments: { limit: 5 } },
            models: {
                Ideation: {},
                Idea: {},
                Topic: {},
                TopicIdeation: {},
                Folder: {},
                FolderIdea: {},
                IdeaVote: {},
                IdeaFavourite: {},
                IdeaAttachment: { ATTACHMENT_TYPES: { file: 'file', image: 'image' } },
                IdeaComment: { tableName: 'IdeaComments' },
                Attachment: {},
                Report: {},
                IdeaReport: {},
                sequelize: {}
            },
            cosActivities: {},
            cosUpload: {},
            email: {},
            commentsFacade: {
                registerTargetAdapter: (type, adapter) => registered.push({ type, adapter })
            }
        };
        const mod = createIdeationModule({ get: (k) => stubModuleServices[k] });
        assert.isObject(mod.ideationService);
        assert.isObject(mod.facade);
        assert.equal(registered.length, 1);
        assert.equal(registered[0].type, 'idea');

        const topicFacade = app.get('topicFacade');
        const ideationFacade = app.get('ideationFacade');
        const ideationService = app.get('ideationService');
        const commentsFacade = app.get('commentsFacade');

        assert.isObject(topicFacade);
        assert.isFunction(topicFacade.activatePhase);
        assert.isFunction(topicFacade.ensureParticipant);
        assert.isFunction(topicFacade.incrementCommentCount);
        assert.isFunction(topicFacade.getTopicSummary);

        assert.isObject(ideationFacade);
        assert.isFunction(ideationFacade.getById);
        assert.isFunction(ideationFacade.getParticipants);
        assert.isFunction(ideationFacade.verifyTopicIdeation);
        assert.isObject(ideationService);
        assert.include(commentsFacade.getRegisteredTargetTypes(), 'discussion');
        assert.include(commentsFacade.getRegisteredTargetTypes(), 'idea');
    });
});
