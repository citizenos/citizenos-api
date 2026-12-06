'use strict';

const { assert } = require('chai');

const app = require('../../app');
const DomainError = require('../../src/shared/utils/DomainError');
const createTargetAdapterRegistry = require('../../src/domains/comments/targetAdapterRegistry');
const createCommentsService = require('../../src/domains/comments/services/comments.service');

const createStubApp = (overrides = {}) => {
    const models = overrides.models || {};
    if (!models.sequelize) {
        models.sequelize = {
            dialect: { name: 'postgres' },
            QueryTypes: { SELECT: 'SELECT', UPDATE: 'UPDATE' },
            transaction: async (fn) => fn({}),
            query: async () => []
        };
    }

    const services = Object.assign({
        config: { attachments: { limit: 5 } },
        cosActivities: {
            createActivity: async () => {},
            replyActivity: async () => {},
            addActivity: async () => {},
            updateActivity: async () => {},
            deleteActivity: async () => {}
        },
        cosUpload: {},
        models
    }, overrides);

    services.models = models;

    return {
        get: (key) => services[key]
    };
};

const createDummyAdapter = (overrides = {}) => Object.assign({
    parentIdParam: 'customId',
    joinParentIdField: 'customId',
    buildParentInclude: () => ({ model: { name: 'CustomTarget' } }),
    verifyTargetForCreate: async () => ({ parentInstance: { id: 'target-1' } }),
    verifyTargetForList: async () => {},
    linkCommentToTarget: async () => {},
    buildListSql: () => ({ selectSql: 'SELECT 1', countSql: 'SELECT 1', countReplacements: {} }),
    buildVoteCountSql: () => ({ tcSelect: 'SELECT 1', replacements: {} }),
    getModerateInclude: () => [],
    resolveActivityTarget: async () => ({ id: 'topic-1' }),
    sendReportEmail: async () => {}
}, overrides);

suite('Comments & Discussion domain (CommentTargetAdapter)', function () {
    test('targetAdapterRegistry validates inputs, normalizes type case, and lists registered types', function () {
        const registry = createTargetAdapterRegistry();

        assert.throws(() => registry.register('', {}), /non-empty string/);
        assert.throws(() => registry.register('discussion', null), /must be an object/);
        assert.throws(() => registry.register('discussion', { buildParentInclude: () => {} }), /missing required method/);
        assert.throws(() => registry.get('unknown'), /No CommentTargetAdapter registered/);

        const adapter = createDummyAdapter();
        registry.register('Discussion', adapter);
        assert.deepEqual(registry.listTypes(), ['discussion']);
        assert.strictEqual(registry.get('DISCUSSION'), adapter);
    });

    test('commentsService works purely through CommentTargetAdapter without Topic/Discussion/Idea models', async function () {
        const calls = [];
        const adapter = createDummyAdapter({
            buildParentInclude: (parentRef) => {
                calls.push(['buildParentInclude', parentRef]);
                return { customInclude: parentRef };
            },
            verifyTargetForCreate: async (parentRef) => {
                calls.push(['verifyTargetForCreate', parentRef]);
                throw DomainError.forbidden('Target locked');
            },
            verifyTargetForList: async (parentRef) => {
                calls.push(['verifyTargetForList', parentRef]);
                throw DomainError.notFound('Missing list target');
            },
            sendReportEmail: async (commentId, report) => {
                calls.push(['sendReportEmail', commentId, report.id]);
            }
        });

        const registry = createTargetAdapterRegistry();
        registry.register('custom', adapter);

        const stubApp = createStubApp({
            models: {
                Comment: {
                    TYPES: { pro: 'pro', con: 'con', poi: 'poi', reply: 'reply' },
                    findOne: async () => ({ id: 'comment-1' })
                },
                CommentVote: {},
                Report: {
                    create: async (data) => Object.assign({ id: 'report-1' }, data)
                },
                CommentReport: {
                    create: async () => {}
                },
                Attachment: {},
                CommentAttachment: {},
                User: {}
            }
        });

        const commentsService = createCommentsService(stubApp, { targetAdapterRegistry: registry });
        const customComments = commentsService({ targetType: 'custom' });

        await customComments.verifyCommentCreator({
            commentId: 'comment-1',
            userId: 'user-1',
            parentRef: { customId: 'c-1' }
        });

        let createErr = null;
        try {
            await customComments.createComment({
                parentRef: { customId: 'c-1', topicId: 't-1' },
                type: 'pro',
                subject: 'Hi',
                text: 'Body',
                userId: 'user-1'
            });
        } catch (err) {
            createErr = err;
        }
        assert.instanceOf(createErr, DomainError);
        assert.equal(createErr.code, 40300);

        let listErr = null;
        try {
            await customComments.listComments({ parentRef: { customId: 'c-1' } });
        } catch (err) {
            listErr = err;
        }
        assert.instanceOf(listErr, DomainError);
        assert.equal(listErr.code, 40400);

        const report = await customComments.createReport({
            parentRef: { customId: 'c-1' },
            commentId: 'comment-1',
            type: 'abuse',
            text: 'Spam',
            userId: 'user-1'
        });
        assert.equal(report.id, 'report-1');

        assert.deepEqual(calls[0], ['buildParentInclude', { customId: 'c-1' }]);
        assert.deepEqual(calls[1], ['verifyTargetForCreate', { customId: 'c-1', topicId: 't-1' }]);
        assert.deepEqual(calls[2], ['verifyTargetForList', { customId: 'c-1' }]);
        assert.deepEqual(calls[4], ['sendReportEmail', 'comment-1', 'report-1']);
    });

    test('loaded container registers discussion & idea adapters and exposes discussionFacade', function () {
        const commentsFacade = app.get('commentsFacade');
        const discussionFacade = app.get('discussionFacade');

        assert.isObject(commentsFacade);
        assert.isFunction(commentsFacade.registerTargetAdapter);
        assert.isFunction(commentsFacade.forTarget);

        const targetTypes = commentsFacade.getRegisteredTargetTypes();
        assert.include(targetTypes, 'discussion');
        assert.include(targetTypes, 'idea');

        assert.isObject(discussionFacade);
        assert.isFunction(discussionFacade.getById);
        assert.isFunction(discussionFacade.getParticipants);
        assert.isFunction(discussionFacade.verifyVisibleDiscussion);
        assert.isFunction(discussionFacade.verifyTopicDiscussion);
    });
});
