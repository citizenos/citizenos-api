'use strict';

const { assert } = require('chai');
const uuid = require('uuid');

const app = require('../../app');
const DomainError = require('../../src/shared/utils/DomainError');
const cosErrorHandler = require('../../libs/middleware/error');

suite('DomainError & Express-free voteService', function () {
    test('DomainError factory methods compute CitizenOS 5-digit codes, defaults, and errors payload', function () {
        const badReqDefault = DomainError.badRequest();
        assert.instanceOf(badReqDefault, Error);
        assert.instanceOf(badReqDefault, DomainError);
        assert.isTrue(badReqDefault.isDomainError);
        assert.equal(badReqDefault.status, 400);
        assert.equal(badReqDefault.statusCode, 400);
        assert.equal(badReqDefault.subCode, 0);
        assert.equal(badReqDefault.code, 40000);
        assert.equal(badReqDefault.message, 'Bad request');

        const singleSubCode = DomainError.badRequest('Vote requires cert', 9);
        assert.equal(singleSubCode.status, 400);
        assert.equal(singleSubCode.subCode, 9);
        assert.equal(singleSubCode.code, 40009);
        assert.equal(singleSubCode.message, 'Vote requires cert');

        const doubleSubCode = DomainError.badRequest('PID mismatch', 31);
        assert.equal(doubleSubCode.subCode, 31);
        assert.equal(doubleSubCode.code, 40031);

        const preformattedCode = new DomainError(400, 'Preformatted', 40042);
        assert.equal(preformattedCode.subCode, 42);
        assert.equal(preformattedCode.code, 40042);

        const shiftedMsgObject = DomainError.badRequest({ field: 'options' });
        assert.equal(shiftedMsgObject.code, 40000);
        assert.equal(shiftedMsgObject.message, 'Bad request');
        assert.deepEqual(shiftedMsgObject.errors, { field: 'options' });

        const shiftedSubCodeObject = DomainError.forbidden('Invalid field', { role: 'denied' });
        assert.equal(shiftedSubCodeObject.status, 403);
        assert.equal(shiftedSubCodeObject.code, 40300);
        assert.equal(shiftedSubCodeObject.message, 'Invalid field');
        assert.deepEqual(shiftedSubCodeObject.errors, { role: 'denied' });

        assert.equal(DomainError.unauthorised().code, 40100);
        assert.equal(DomainError.unauthorised().message, 'Unauthorized');
        assert.equal(DomainError.unauthorized().code, 40100);
        assert.equal(DomainError.notFound().code, 40400);
        assert.equal(DomainError.notFound().message, 'Not Found');
        assert.equal(DomainError.conflict().code, 40900);
        assert.equal(DomainError.gone().code, 41000);
        assert.equal(DomainError.internal().code, 50000);
        assert.equal(DomainError.internal().message, 'Internal Server Error');
    });

    test('cosErrorHandler logs 4xx DomainError at debug and returns JSON even when Accepts excludes json', function () {
        const debugCalls = [];
        const errorCalls = [];
        const mockApp = {
            get: (key) => {
                if (key === 'logger') {
                    return {
                        debug: (...args) => debugCalls.push(args),
                        error: (...args) => errorCalls.push(args)
                    };
                }
                if (key === 'env') {
                    return 'test';
                }
                return null;
            }
        };

        let sentStatus = null;
        let sentBody = null;
        const err4xx = DomainError.badRequest('Missing signature', 1, { field: 'signatureValue' });

        cosErrorHandler(
            err4xx,
            { app: mockApp, method: 'POST', path: '/api/votes/sign', accepts: () => false, is: () => false },
            {
                headersSent: false,
                status: (code) => {
                    sentStatus = code;
                    return {
                        json: (body) => {
                            sentBody = body;
                        }
                    };
                }
            },
            () => {}
        );

        assert.equal(debugCalls.length, 1);
        assert.equal(errorCalls.length, 0);
        assert.equal(sentStatus, 400);
        assert.deepEqual(sentBody, {
            status: {
                code: 40001,
                message: 'Missing signature'
            },
            errors: {
                field: 'signatureValue'
            }
        });
    });

    test('cosErrorHandler logs 5xx DomainError at error and masks message in production', function () {
        const errorCalls = [];
        const mockApp = {
            get: (key) => {
                if (key === 'logger') {
                    return {
                        debug: () => {},
                        error: (...args) => errorCalls.push(args)
                    };
                }
                if (key === 'env') {
                    return 'production';
                }
                return null;
            }
        };

        let sentStatus = null;
        let sentBody = null;
        const err5xx = DomainError.internal('Database secret detail', 5);

        cosErrorHandler(
            err5xx,
            { app: mockApp, method: 'GET', path: '/api/votes/status', accepts: () => true, is: () => false },
            {
                headersSent: false,
                status: (code) => {
                    sentStatus = code;
                    return {
                        json: (body) => {
                            sentBody = body;
                        }
                    };
                }
            },
            () => {}
        );

        assert.equal(errorCalls.length, 1);
        assert.equal(sentStatus, 500);
        assert.deepEqual(sentBody, {
            status: {
                code: 50005,
                message: 'Internal Server Error'
            }
        });
    });

    suite('Express-free voteService calls throw DomainError', function () {
        const voteService = app.get('voteService');

        test('handleTopicVoteSign throws DomainError for missing token, missing signature, and invalid JWT', async function () {
            const topicId = uuid.v4();
            const voteId = uuid.v4();

            let errMissingToken = null;
            try {
                await voteService.handleTopicVoteSign({ topicId, voteId });
            } catch (err) {
                errMissingToken = err;
            }
            assert.instanceOf(errMissingToken, DomainError);
            assert.equal(errMissingToken.status, 400);
            assert.equal(errMissingToken.code, 40000);
            assert.equal(errMissingToken.message, 'Missing required parameter "token"');

            let errMissingSig = null;
            try {
                await voteService.handleTopicVoteSign({ topicId, voteId, token: 'dummy-token' });
            } catch (err) {
                errMissingSig = err;
            }
            assert.instanceOf(errMissingSig, DomainError);
            assert.equal(errMissingSig.status, 400);
            assert.equal(errMissingSig.code, 40001);
            assert.equal(errMissingSig.message, 'Missing signature');

            let errInvalidJwt = null;
            try {
                await voteService.handleTopicVoteSign({ topicId, voteId, token: 'invalid.jwt.token', signatureValue: 'abcd' });
            } catch (err) {
                errInvalidJwt = err;
            }
            assert.instanceOf(errInvalidJwt, DomainError);
            assert.equal(errInvalidJwt.status, 401);
            assert.equal(errInvalidJwt.code, 40100);
            assert.equal(errInvalidJwt.message, 'Invalid JWT token');
        });

        test('handleTopicVoteStatus throws DomainError for missing token and invalid JWT', async function () {
            const topicId = uuid.v4();
            const voteId = uuid.v4();

            let errMissingToken = null;
            try {
                await voteService.handleTopicVoteStatus({ topicId, voteId });
            } catch (err) {
                errMissingToken = err;
            }
            assert.instanceOf(errMissingToken, DomainError);
            assert.equal(errMissingToken.status, 400);
            assert.equal(errMissingToken.code, 40000);

            let errInvalidJwt = null;
            try {
                await voteService.handleTopicVoteStatus({ topicId, voteId, token: 'invalid.jwt.token' });
            } catch (err) {
                errInvalidJwt = err;
            }
            assert.instanceOf(errInvalidJwt, DomainError);
            assert.equal(errInvalidJwt.status, 401);
            assert.equal(errInvalidJwt.code, 40100);
        });

        test('handleTopicVotePreconditions throws 404 DomainError for non-existent vote', async function () {
            let errNotFound = null;
            try {
                await voteService.handleTopicVotePreconditions({
                    topicId: uuid.v4(),
                    voteId: uuid.v4(),
                    options: [{ optionId: uuid.v4() }]
                });
            } catch (err) {
                errNotFound = err;
            }
            assert.instanceOf(errNotFound, DomainError);
            assert.equal(errNotFound.status, 404);
            assert.equal(errNotFound.code, 40400);
        });
    });
});
