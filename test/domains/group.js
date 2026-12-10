'use strict';

const { assert } = require('chai');
const uuid = require('uuid');

const app = require('../../app');
const DomainError = require('../../src/shared/utils/DomainError');

suite('Express-free groupService & groupTopicsQuery', function () {
    const groupService = app.get('groupService');
    const groupTopicsQuery = app.get('groupTopicsQuery');

    test('groupTopicsQuery.listGroupMemberTopics throws 404 DomainError for non-existent group', async function () {
        let caught = null;
        try {
            await groupTopicsQuery.listGroupMemberTopics({
                groupId: uuid.v4(),
                userId: null,
                visibility: 'public',
                query: {}
            });
        } catch (err) {
            caught = err;
        }
        assert.instanceOf(caught, DomainError);
        assert.equal(caught.status, 404);
        assert.equal(caught.code, 40400);
    });

    test('groupService.regenerateJoinToken throws 400 (40001) DomainError for invalid level', async function () {
        let caught = null;
        try {
            await groupService.regenerateJoinToken({
                groupId: uuid.v4(),
                level: 'invalid-level',
                userId: uuid.v4()
            });
        } catch (err) {
            caught = err;
        }
        assert.instanceOf(caught, DomainError);
        assert.equal(caught.status, 400);
        assert.equal(caught.code, 40001);
    });

    test('groupService.getGroupByJoinToken throws 400 (40001) DomainError for unknown token', async function () {
        let caught = null;
        try {
            await groupService.getGroupByJoinToken({
                token: 'nonexistent-token-' + uuid.v4()
            });
        } catch (err) {
            caught = err;
        }
        assert.instanceOf(caught, DomainError);
        assert.equal(caught.status, 400);
        assert.equal(caught.code, 40001);
        assert.equal(caught.message, 'Matching token not found');
    });

    test('groupService.listPublicMemberUsers throws 404 DomainError for non-existent group', async function () {
        let caught = null;
        try {
            await groupService.listPublicMemberUsers({
                groupId: uuid.v4()
            });
        } catch (err) {
            caught = err;
        }
        assert.instanceOf(caught, DomainError);
        assert.equal(caught.status, 404);
        assert.equal(caught.code, 40400);
    });

    test('groupService.updateTopicRequest throws 400 DomainError for invalid level', async function () {
        let caught = null;
        try {
            await groupService.updateTopicRequest({
                groupId: uuid.v4(),
                requestId: uuid.v4(),
                level: 'bogus',
                userId: uuid.v4()
            });
        } catch (err) {
            caught = err;
        }
        assert.instanceOf(caught, DomainError);
        assert.equal(caught.status, 400);
        assert.equal(caught.code, 40000);
    });

    test('groupService.updateInviteLevel throws 400 for invalid level and 404 for missing invite', async function () {
        let errInvalid = null;
        try {
            await groupService.updateInviteLevel({
                groupId: uuid.v4(),
                inviteId: uuid.v4(),
                level: 'bogus',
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
            await groupService.updateInviteLevel({
                groupId: uuid.v4(),
                inviteId: uuid.v4(),
                level: groupService.LEVELS.read,
                userId: uuid.v4()
            });
        } catch (err) {
            errNotFound = err;
        }
        assert.instanceOf(errNotFound, DomainError);
        assert.equal(errNotFound.status, 404);
        assert.equal(errNotFound.code, 40400);
    });

    test('groupService.deleteInvite throws 404 (40401) DomainError for missing invite', async function () {
        let caught = null;
        try {
            await groupService.deleteInvite({
                groupId: uuid.v4(),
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
});
