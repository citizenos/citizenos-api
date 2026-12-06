'use strict';

const { assert } = require('chai');
const uuid = require('uuid');

const app = require('../../app');
const DomainError = require('../../src/shared/utils/DomainError');

suite('Express-free commentsService (services/comments.js)', function () {
    const models = app.get('models');
    const commentsService = app.get('commentsService');

    const discussionComments = commentsService({
        parentModel: models.Discussion,
        parentIdParam: 'discussionId',
        joinModel: models.DiscussionComment,
        joinParentIdField: 'discussionId',
        contextName: 'Discussion',
        listByTopic: true
    });

    const ideaComments = commentsService({
        parentModel: models.Idea,
        parentIdParam: 'ideaId',
        joinModel: models.IdeaComment,
        joinParentIdField: 'ideaId',
        contextName: 'Idea',
        listByTopic: false
    });

    test('verifyCommentCreator throws 401 without userId and 403 when comment is missing or unowned', async function () {
        let errUnauth = null;
        try {
            await discussionComments.verifyCommentCreator({
                commentId: uuid.v4(),
                userId: null,
                parentRef: { topicId: uuid.v4(), discussionId: uuid.v4() }
            });
        } catch (err) {
            errUnauth = err;
        }
        assert.instanceOf(errUnauth, DomainError);
        assert.equal(errUnauth.status, 401);
        assert.equal(errUnauth.code, 40100);

        let errForbidden = null;
        try {
            await discussionComments.verifyCommentCreator({
                commentId: uuid.v4(),
                userId: uuid.v4(),
                parentRef: { topicId: uuid.v4(), discussionId: uuid.v4() }
            });
        } catch (err) {
            errForbidden = err;
        }
        assert.instanceOf(errForbidden, DomainError);
        assert.equal(errForbidden.status, 403);
        assert.equal(errForbidden.code, 40300);
        assert.equal(errForbidden.message, 'Insufficient permissions');
    });

    test('createComment throws 404 DomainError when parent Discussion or Idea does not exist', async function () {
        let errDiscussion = null;
        try {
            await discussionComments.createComment({
                parentRef: { topicId: uuid.v4(), discussionId: uuid.v4() },
                type: models.Comment.TYPES.pro,
                subject: 'Subject',
                text: 'Text',
                userId: uuid.v4()
            });
        } catch (err) {
            errDiscussion = err;
        }
        assert.instanceOf(errDiscussion, DomainError);
        assert.equal(errDiscussion.status, 404);
        assert.equal(errDiscussion.code, 40400);

        let errIdea = null;
        try {
            await ideaComments.createComment({
                parentRef: { topicId: uuid.v4(), ideationId: uuid.v4(), ideaId: uuid.v4() },
                type: models.Comment.TYPES.pro,
                subject: 'Subject',
                text: 'Text',
                userId: uuid.v4()
            });
        } catch (err) {
            errIdea = err;
        }
        assert.instanceOf(errIdea, DomainError);
        assert.equal(errIdea.status, 404);
        assert.equal(errIdea.code, 40400);
    });

    test('listComments throws 404 DomainError for non-existent Discussion or Idea', async function () {
        let errDiscussion = null;
        try {
            await discussionComments.listComments({
                parentRef: { topicId: uuid.v4(), discussionId: uuid.v4() }
            });
        } catch (err) {
            errDiscussion = err;
        }
        assert.instanceOf(errDiscussion, DomainError);
        assert.equal(errDiscussion.status, 404);
        assert.equal(errDiscussion.code, 40400);

        let errIdea = null;
        try {
            await ideaComments.listComments({
                parentRef: { topicId: uuid.v4(), ideationId: uuid.v4(), ideaId: uuid.v4() }
            });
        } catch (err) {
            errIdea = err;
        }
        assert.instanceOf(errIdea, DomainError);
        assert.equal(errIdea.status, 404);
        assert.equal(errIdea.code, 40400);
    });

    test('moderateReport throws 400 DomainError with errors.type when type is missing', async function () {
        let errMissingType = null;
        try {
            await discussionComments.moderateReport({
                parentRef: { topicId: uuid.v4(), discussionId: uuid.v4() },
                commentId: uuid.v4(),
                reportId: uuid.v4(),
                moderatorUserId: uuid.v4()
            });
        } catch (err) {
            errMissingType = err;
        }
        assert.instanceOf(errMissingType, DomainError);
        assert.equal(errMissingType.status, 400);
        assert.equal(errMissingType.code, 40000);
        assert.deepEqual(errMissingType.errors, { type: 'Property type is required' });
    });

    test('createCommentAttachment validates missing link and missing name with 400 DomainError', async function () {
        let errMissingLink = null;
        try {
            await discussionComments.createCommentAttachment({
                parentRef: { topicId: uuid.v4(), discussionId: uuid.v4() },
                commentId: uuid.v4(),
                userId: uuid.v4(),
                name: 'File',
                source: models.Attachment.SOURCES.dropbox
            });
        } catch (err) {
            errMissingLink = err;
        }
        assert.instanceOf(errMissingLink, DomainError);
        assert.equal(errMissingLink.status, 400);
        assert.equal(errMissingLink.code, 40000);
        assert.equal(errMissingLink.message, 'Missing attachment link');

        let errMissingName = null;
        try {
            await discussionComments.createCommentAttachment({
                parentRef: { topicId: uuid.v4(), discussionId: uuid.v4() },
                commentId: uuid.v4(),
                userId: uuid.v4(),
                source: models.Attachment.SOURCES.upload
            });
        } catch (err) {
            errMissingName = err;
        }
        assert.instanceOf(errMissingName, DomainError);
        assert.equal(errMissingName.status, 400);
        assert.equal(errMissingName.code, 40000);
        assert.equal(errMissingName.message, 'Missing attachment name');
    });

    test('readAttachment throws 404 DomainError when attachment does not exist', async function () {
        let errNotFound = null;
        try {
            await discussionComments.readAttachment({
                parentRef: { topicId: uuid.v4(), discussionId: uuid.v4() },
                commentId: uuid.v4(),
                attachmentId: uuid.v4()
            });
        } catch (err) {
            errNotFound = err;
        }
        assert.instanceOf(errNotFound, DomainError);
        assert.equal(errNotFound.status, 404);
        assert.equal(errNotFound.code, 40400);
    });
});
