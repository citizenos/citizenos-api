'use strict';

const { assert } = require('chai');
const uuid = require('uuid');

const app = require('../../app');
const DomainError = require('../../src/shared/utils/DomainError');

suite('Express-free topicService (members & invites)', function () {
    const topicService = app.get('topicService');

    test('listPublicTopicMemberGroups throws 404 DomainError for non-existent topic', async function () {
        let caught = null;
        try {
            await topicService.listPublicTopicMemberGroups({
                topicId: uuid.v4()
            });
        } catch (err) {
            caught = err;
        }
        assert.instanceOf(caught, DomainError);
        assert.equal(caught.status, 404);
        assert.equal(caught.code, 40400);
    });

    test('addTopicMemberGroups throws 403 DomainError for non-member groupId', async function () {
        let caught = null;
        try {
            await topicService.addTopicMemberGroups({
                topicId: uuid.v4(),
                userId: uuid.v4(),
                members: [{ groupId: uuid.v4(), level: topicService.LEVELS.read }]
            });
        } catch (err) {
            caught = err;
        }
        assert.instanceOf(caught, DomainError);
        assert.equal(caught.status, 403);
        assert.equal(caught.code, 40300);
    });

    test('updateTopicInviteLevel throws 400 for invalid level and 404 for missing invite', async function () {
        let errInvalid = null;
        try {
            await topicService.updateTopicInviteLevel({
                topicId: uuid.v4(),
                inviteId: uuid.v4(),
                level: 'bogus-level',
                userId: uuid.v4()
            });
        } catch (err) {
            errInvalid = err;
        }
        assert.instanceOf(errInvalid, DomainError);
        assert.equal(errInvalid.status, 400);
        assert.equal(errInvalid.code, 40000);

        let errNotFound = null;
        try {
            await topicService.updateTopicInviteLevel({
                topicId: uuid.v4(),
                inviteId: uuid.v4(),
                level: topicService.LEVELS.read,
                userId: uuid.v4()
            });
        } catch (err) {
            errNotFound = err;
        }
        assert.instanceOf(errNotFound, DomainError);
        assert.equal(errNotFound.status, 404);
        assert.equal(errNotFound.code, 40400);
    });

    test('deleteTopicInvite throws 404 (40401) DomainError for missing invite', async function () {
        let caught = null;
        try {
            await topicService.deleteTopicInvite({
                topicId: uuid.v4(),
                inviteId: uuid.v4()
            });
        } catch (err) {
            caught = err;
        }
        assert.instanceOf(caught, DomainError);
        assert.equal(caught.status, 404);
        assert.equal(caught.code, 40401);
        assert.equal(caught.message, 'Invite not found');
    });

    test('getTopicByJoinToken throws 404 DomainError for unknown token', async function () {
        let caught = null;
        try {
            await topicService.getTopicByJoinToken({
                token: 'unknown-token-' + uuid.v4()
            });
        } catch (err) {
            caught = err;
        }
        assert.instanceOf(caught, DomainError);
        assert.equal(caught.status, 404);
        assert.equal(caught.code, 40400);
    });

    test('joinTopicByToken throws 400 (40001) DomainError for unknown token', async function () {
        let caught = null;
        try {
            await topicService.joinTopicByToken({
                token: 'unknown-token-' + uuid.v4(),
                userId: uuid.v4()
            });
        } catch (err) {
            caught = err;
        }
        assert.instanceOf(caught, DomainError);
        assert.equal(caught.status, 400);
        assert.equal(caught.code, 40001);
        assert.equal(caught.message, 'Matching token not found');
    });

    test('joinPublicTopic throws 400 (40001) DomainError for non-existent topic', async function () {
        let caught = null;
        try {
            await topicService.joinPublicTopic({
                topicId: uuid.v4(),
                userId: uuid.v4()
            });
        } catch (err) {
            caught = err;
        }
        assert.instanceOf(caught, DomainError);
        assert.equal(caught.status, 400);
        assert.equal(caught.code, 40001);
        assert.equal(caught.message, 'Topic not found');
    });
});
