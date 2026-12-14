'use strict';

const assert = require('chai').assert;
const util = require('../../libs/util');
const { runWithRequestId } = require('../../src/shared/utils/requestContext');

suite('Util', function () {

    suite('emailToDisplayName', function () {

        test('Success - first.lastname@mail.com', async function () {
            const displayName = util.emailToDisplayName('first.lastname@mail.com');
            assert.equal(displayName, 'First Lastname');
        });

        test('Success - someprefix@mail.com', async function () {
            const displayName = util.emailToDisplayName('someprefix@mail.com');
            assert.equal(displayName, 'Someprefix');
        });

        test('Success - first.a-b_lastname@mail.com', async function () {
            const displayName = util.emailToDisplayName('first.a-b_lastname@mail.com');
            assert.equal(displayName, 'First A B Lastname');
        });

        test('Fail - not an email - just an @', async function () {
            const displayName = '@';
            assert.isNull(util.emailToDisplayName(displayName));
        });

        test('Fail - not an email - no @', async function () {
            const displayName = 'noatinthismail';
            assert.isNull(util.emailToDisplayName(displayName));
        });

    });

    suite('emailToMaskedEmail', function() {

        test('Success', async function () {
            const email = 'foo@bar.com';
            assert.equal(util.emailToMaskedEmail(email), 'fo******@bar.com');
        });

        test('Returns null for invalid email', async function () {
            assert.isNull(util.emailToMaskedEmail('invalid-email'));
            assert.isNull(util.emailToMaskedEmail('@bar.com'));
            assert.isNull(util.emailToMaskedEmail(null));
        });

    });

    suite('maskLogData', function() {

        test('Success - string with email', async function () {
            const text = 'User failed login with user@example.com on endpoint';
            assert.equal(util.maskLogData(text), 'User failed login with us******@example.com on endpoint');
        });

        test('Success - URL-encoded email in string', async function () {
            const text = 'GET /api/auth?email=user%40example.com 400';
            assert.equal(util.maskLogData(text), 'GET /api/auth?email=us******@example.com 400');
        });

        test('Success - object with email', async function () {
            const obj = { email: 'alice@company.com', reason: 'Invalid password' };
            const result = util.maskLogData(obj);
            assert.deepEqual(result, { email: 'al******@company.com', reason: 'Invalid password' });
            assert.equal(obj.email, 'alice@company.com');
        });

        test('Success - error object without mutating original and masking nested props', async function () {
            const err = new Error('Auth failed for bob@domain.org');
            err.sql = "SELECT * FROM Users WHERE email = 'bob@domain.org'";
            err.original = { detail: 'Key (email)=(bob@domain.org) already exists.' };

            const result = util.maskLogData(err);

            assert.instanceOf(result, Error);
            assert.include(result.message, 'bo******@domain.org');
            assert.notInclude(result.message, 'bob@domain.org');
            assert.include(result.sql, 'bo******@domain.org');
            assert.include(result.original.detail, 'bo******@domain.org');
            // Original Error remains unmutated
            assert.include(err.message, 'bob@domain.org');
            assert.include(err.sql, 'bob@domain.org');
        });

        test('Success - circular object masks email safely', async function () {
            const circular = { email: 'circ@example.com' };
            circular.self = circular;
            const result = util.maskLogData(circular);
            assert.isString(result);
            assert.include(result, 'ci******@example.com');
            assert.notInclude(result, 'circ@example.com');
        });

    });

    suite('wrapLogger', function() {

        test('Masks arguments across log levels without mutating caller objects', async function () {
            const calls = [];
            const rawLogger = {
                info: (...args) => calls.push({ level: 'info', args }),
                warn: (...args) => calls.push({ level: 'warn', args }),
                error: (...args) => calls.push({ level: 'error', args }),
                debug: (...args) => calls.push({ level: 'debug', args })
            };
            const wrapped = util.wrapLogger(rawLogger);
            const payload = { email: 'secret@example.com' };

            wrapped.info('Login', payload);
            wrapped.warn('Rate limit key: body.email=secret@example.com');
            wrapped.error(new Error('Failure for secret@example.com'));
            wrapped.debug('Query', "WHERE email = 'secret@example.com'");

            assert.equal(calls.length, 4);
            assert.deepEqual(calls[0].args, ['Login', { email: 'se******@example.com' }]);
            assert.equal(payload.email, 'secret@example.com');
            assert.equal(calls[1].args[0], 'Rate limit key: body.email=se******@example.com');
            assert.include(calls[2].args[0].message, 'se******@example.com');
            assert.notInclude(calls[2].args[0].message, 'secret@example.com');
            assert.equal(calls[3].args[1], "WHERE email = 'se******@example.com'");
        });

        test('Prepends [req:<id>] only inside active request context and isolates concurrent async flows', async function () {
            const calls = [];
            const rawLogger = {
                info: (...args) => calls.push({ level: 'info', args }),
                error: (...args) => calls.push({ level: 'error', args }),
                log: (...args) => calls.push({ level: 'log', args })
            };
            const wrapped = util.wrapLogger(rawLogger);

            wrapped.info('Outside request');
            assert.deepEqual(calls[0].args, ['Outside request']);

            runWithRequestId('req-test-1', () => {
                wrapped.info('Hello %s', 'secret@example.com');
                wrapped.error(new Error('Failure for secret@example.com'));
                wrapped.log('warn', 'Logged via log()');
            });

            assert.equal(calls[1].args[0], '[req:req-test-1] Hello %s');
            assert.equal(calls[1].args[1], 'se******@example.com');
            assert.equal(calls[2].args[0], '[req:req-test-1]');
            assert.instanceOf(calls[2].args[1], Error);
            assert.include(calls[2].args[1].message, 'se******@example.com');
            assert.deepEqual(calls[3].args, ['warn', '[req:req-test-1] Logged via log()']);

            await Promise.all([
                runWithRequestId('req-concurrent-a', async () => {
                    await new Promise((resolve) => setTimeout(resolve, 20));
                    wrapped.info('Done A');
                }),
                runWithRequestId('req-concurrent-b', async () => {
                    await new Promise((resolve) => setTimeout(resolve, 5));
                    wrapped.info('Done B');
                })
            ]);

            assert.deepEqual(calls[4].args, ['[req:req-concurrent-b] Done B']);
            assert.deepEqual(calls[5].args, ['[req:req-concurrent-a] Done A']);
        });

    });

    suite('randomString', function () {

        test('Success - default 8 character string', async function () {
            const str = util.randomString();
            assert.match(str, /[A-Za-z0-9]{8}/);
        });

        test('Success - default 16 character string', async function () {
            const str = util.randomString(16);
            assert.match(str, /[A-Za-z0-9]{16}/);
        });

    });

    suite('randomNumber', function () {
        this.timeout(120000);

        test('Success', async function () {
            const min = 23;
            const max = 99999;

            for (let i = 0; i < 100000; i++) {
                const nr = util.randomNumber(min, max);
                assert.isTrue(nr >= min && nr <= max);
            }
        });

    });

    suite('randomPid', function () {

        test('Success', async function () {
            this.timeout(120000);

            for (let i = 0; i < 100000; i++) {
                const str = util.randomPid();
                assert.match(str, /[1-6]{1}[0-9]{10}/);
            }
        });

    });

});
