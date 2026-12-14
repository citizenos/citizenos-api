'use strict';

const express = require('express');
const request = require('supertest');
const { assert } = require('chai');

const createApp = require('../../src/bootstrap/createApp');
const requestIdMiddleware = require('../../libs/middleware/requestId');
const cosErrorHandler = require('../../libs/middleware/error');
const util = require('../../libs/util');
const { HEADER_NAME, sanitizeRequestId, runWithRequestId } = require('../../src/shared/utils/requestContext');

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

suite('Request ID Logging & Header Propagation (#34)', function () {

    test('sanitizeRequestId validates safe IDs and rejects invalid or oversized values', function () {
        assert.equal(sanitizeRequestId('trace-abc_123.xyz'), 'trace-abc_123.xyz');
        assert.equal(sanitizeRequestId('  trimmed-id-1  '), 'trimmed-id-1');
        assert.isNull(sanitizeRequestId(''));
        assert.isNull(sanitizeRequestId('   '));
        assert.isNull(sanitizeRequestId(null));
        assert.isNull(sanitizeRequestId(12345));
        assert.isNull(sanitizeRequestId('bad header value'));
        assert.isNull(sanitizeRequestId('bad\r\ninjection'));
        assert.isNull(sanitizeRequestId('a'.repeat(129)));
        assert.equal(sanitizeRequestId('a'.repeat(128)), 'a'.repeat(128));
    });

    suite('createApp integration', function () {
        let app;
        let rawLogger;
        let originalInfo;

        suiteSetup(function () {
            app = createApp({
                enabledDomains: 'queries',
                connectRedis: false,
                checkEtherpad: false
            });
            rawLogger = Object.getPrototypeOf(app.get('logger'));
            originalInfo = rawLogger.info;
        });

        teardown(function () {
            rawLogger.info = originalInfo;
        });

        test('Generates UUID X-Request-Id for normal routes and 404s and prefixes Morgan logs', async function () {
            const infoCalls = [];
            rawLogger.info = function (...args) {
                infoCalls.push(args);
                return originalInfo.apply(this, args);
            };

            const statsRes = await request(app).get('/api/stats').expect(200);
            const statsReqId = statsRes.headers[HEADER_NAME.toLowerCase()];
            assert.match(statsReqId, UUID_REGEX);

            const notFoundRes = await request(app).get('/api/nonexistent-request-id-check').expect(404);
            const notFoundReqId = notFoundRes.headers[HEADER_NAME.toLowerCase()];
            assert.match(notFoundReqId, UUID_REGEX);
            assert.notEqual(statsReqId, notFoundReqId);

            const logLines = infoCalls.map((args) => args.join(' '));
            assert.isTrue(
                logLines.some((line) => line.startsWith(`[req:${statsReqId}] `) && line.includes('/api/stats')),
                'Expected Morgan log line for /api/stats to start with generated [req:<id>]'
            );
            assert.isTrue(
                logLines.some((line) => line.startsWith(`[req:${notFoundReqId}] `) && line.includes('/api/nonexistent-request-id-check')),
                'Expected Morgan log line for 404 route to start with generated [req:<id>]'
            );
        });

        test('Preserves valid incoming X-Request-Id and rejects invalid incoming headers', async function () {
            const infoCalls = [];
            rawLogger.info = function (...args) {
                infoCalls.push(args);
                return originalInfo.apply(this, args);
            };

            const validRes = await request(app)
                .get('/api/stats')
                .set(HEADER_NAME, 'trace-abc-123')
                .expect(200);
            assert.equal(validRes.headers[HEADER_NAME.toLowerCase()], 'trace-abc-123');

            const logLines = infoCalls.map((args) => args.join(' '));
            assert.isTrue(
                logLines.some((line) => line.startsWith('[req:trace-abc-123] ') && line.includes('/api/stats')),
                'Expected Morgan log line to use incoming trace-abc-123 request ID'
            );

            const invalidRes = await request(app)
                .get('/api/stats')
                .set(HEADER_NAME, 'invalid space value')
                .expect(200);
            const fallbackReqId = invalidRes.headers[HEADER_NAME.toLowerCase()];
            assert.match(fallbackReqId, UUID_REGEX);

            const longRes = await request(app)
                .get('/api/stats')
                .set(HEADER_NAME, 'x'.repeat(129))
                .expect(200);
            assert.match(longRes.headers[HEADER_NAME.toLowerCase()], UUID_REGEX);
        });

        test('Exposes X-Request-Id in CORS Access-Control-Expose-Headers', async function () {
            const res = await request(app)
                .get('/api/stats')
                .set('Origin', 'https://app.citizenos.com')
                .expect(200);

            assert.match(res.headers[HEADER_NAME.toLowerCase()], UUID_REGEX);
            const exposed = String(res.headers['access-control-expose-headers'] || '')
                .split(',')
                .map((item) => item.trim().toLowerCase());
            assert.include(exposed, HEADER_NAME.toLowerCase());
        });
    });

    suite('Deep async context and error handler propagation', function () {
        function buildHarnessApp () {
            const logs = [];
            const rawLogger = {
                debug: (...args) => logs.push({ level: 'debug', args }),
                info: (...args) => logs.push({ level: 'info', args }),
                warn: (...args) => logs.push({ level: 'warn', args }),
                error: (...args) => logs.push({ level: 'error', args })
            };
            const wrappedLogger = util.wrapLogger(rawLogger);

            const app = express();
            app.set('logger', wrappedLogger);
            app.use(requestIdMiddleware);

            app.get('/async-work', async (req, res, next) => {
                try {
                    const delayMs = Number(req.query.delayMs || 0);
                    wrappedLogger.info('Before delay', req.query.label);
                    await new Promise((resolve) => setTimeout(resolve, delayMs));
                    await Promise.resolve().then(() => {
                        wrappedLogger.warn('Inside microtask', req.query.label);
                    });
                    return res.status(200).json({ requestId: req.id });
                } catch (err) {
                    return next(err);
                }
            });

            app.get('/domain-error', (req, res, next) => {
                const err = new Error('Bad query input');
                err.isDomainError = true;
                err.status = 400;
                err.code = 40001;
                return next(err);
            });

            app.get('/unexpected-error', (req, res, next) => {
                return next(new Error('Boom for user@example.com'));
            });

            app.use(cosErrorHandler);

            return { app, logs, wrappedLogger };
        }

        test('Isolates request IDs across concurrent async handlers with timers', async function () {
            const { app, logs, wrappedLogger } = buildHarnessApp();

            wrappedLogger.info('Outside request context');

            const [resA, resB] = await Promise.all([
                request(app)
                    .get('/async-work?delayMs=25&label=alpha')
                    .set(HEADER_NAME, 'req-alpha-1')
                    .expect(200),
                request(app)
                    .get('/async-work?delayMs=5&label=beta')
                    .set(HEADER_NAME, 'req-beta-2')
                    .expect(200)
            ]);

            assert.equal(resA.headers[HEADER_NAME.toLowerCase()], 'req-alpha-1');
            assert.equal(resB.headers[HEADER_NAME.toLowerCase()], 'req-beta-2');
            assert.equal(resA.body.requestId, 'req-alpha-1');
            assert.equal(resB.body.requestId, 'req-beta-2');

            assert.deepEqual(logs[0].args, ['Outside request context']);

            const alphaLogs = logs.filter((entry) => String(entry.args[0]).startsWith('[req:req-alpha-1] '));
            const betaLogs = logs.filter((entry) => String(entry.args[0]).startsWith('[req:req-beta-2] '));
            assert.equal(alphaLogs.length, 2);
            assert.equal(betaLogs.length, 2);
            assert.isTrue(alphaLogs.every((entry) => entry.args[1] === 'alpha'));
            assert.isTrue(betaLogs.every((entry) => entry.args[1] === 'beta'));
        });

        test('Error handler logs DomainError (debug) and 500 errors with matching request ID even outside ALS store', function () {
            const logs = [];
            const rawLogger = {
                debug: (...args) => logs.push({ level: 'debug', args }),
                info: (...args) => logs.push({ level: 'info', args }),
                error: (...args) => logs.push({ level: 'error', args })
            };
            const wrappedLogger = util.wrapLogger(rawLogger);
            const app = express();
            app.set('logger', wrappedLogger);

            const makeRes = () => ({
                headersSent: false,
                statusCode: 200,
                body: null,
                status (code) {
                    this.statusCode = code;
                    return this;
                },
                json (payload) {
                    this.body = payload;
                    return this;
                },
                send (payload) {
                    this.body = payload;
                    return this;
                }
            });

            const domainErr = new Error('Validation problem');
            domainErr.isDomainError = true;
            domainErr.status = 400;
            domainErr.code = 40001;

            cosErrorHandler(
                domainErr,
                { id: 'err-req-1', method: 'GET', path: '/domain-error', app, accepts: () => 'json' },
                makeRes(),
                () => {}
            );

            runWithRequestId('err-req-2', () => {
                cosErrorHandler(
                    new Error('Unexpected crash for alice@example.com'),
                    { id: 'err-req-2', method: 'POST', path: '/boom', app, accepts: () => 'json' },
                    makeRes(),
                    () => {}
                );
            });

            assert.equal(logs[0].level, 'debug');
            assert.equal(logs[0].args[0], '[req:err-req-1] DomainError');

            assert.equal(logs[1].level, 'error');
            assert.equal(logs[1].args[0], '[req:err-req-2] Endpoint');
            assert.include(logs[1].args[4].message, 'al******@example.com');
            assert.notInclude(logs[1].args[4].message, 'alice@example.com');
        });

        test('Express error middleware routes preserve X-Request-Id header and log prefix end-to-end', async function () {
            const { app, logs } = buildHarnessApp();

            const domainRes = await request(app)
                .get('/domain-error')
                .set(HEADER_NAME, 'err-e2e-400')
                .expect(400);
            assert.equal(domainRes.headers[HEADER_NAME.toLowerCase()], 'err-e2e-400');

            const crashRes = await request(app)
                .get('/unexpected-error')
                .set(HEADER_NAME, 'err-e2e-500')
                .expect(500);
            assert.equal(crashRes.headers[HEADER_NAME.toLowerCase()], 'err-e2e-500');

            assert.isTrue(logs.some((entry) => entry.level === 'debug' && entry.args[0] === '[req:err-e2e-400] DomainError'));
            assert.isTrue(logs.some((entry) => entry.level === 'error' && entry.args[0] === '[req:err-e2e-500] Endpoint'));
        });
    });

});
