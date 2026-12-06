'use strict';

const { assert } = require('chai');

suite('Shared e-ID Module (src/shared/eid)', function () {
    const app = require('../../app');
    const eid = app.get('eid');
    const config = app.get('config');
    const jwt = app.get('jwt');
    const cryptoLib = app.get('cryptoLib');
    const { EID_CONNECTION_IDS, createEidStatusService } = require('../../src/shared/eid/status');
    const { createSmartIdClient } = require('../../src/shared/eid/providers');

    const signFlowToken = (payload) => {
        const sessionDataEncrypted = cryptoLib.encrypt(config.session.secret, payload);
        return jwt.sign({ sessionDataEncrypted }, config.session.privateKey, {
            expiresIn: '5m',
            algorithm: config.session.algorithm
        });
    };

    test('app registers eid bundle matching certTrust, webEid, smartId and mobileId references', function () {
        assert.isObject(eid);
        assert.strictEqual(app.get('certTrust'), eid.certTrust);
        assert.strictEqual(app.get('webEid'), eid.webEid);
        assert.strictEqual(app.get('smartId'), eid.smartId);
        assert.strictEqual(app.get('mobileId'), eid.mobileId);
        assert.isFunction(eid.getAuthReqStatus);
        assert.isFunction(eid.getIdCardCert);
        assert.isFunction(eid.getIdCardCertStatus);
        assert.deepEqual(eid.EID_CONNECTION_IDS, { smartid: 'smartid', esteid: 'esteid' });
    });

    suite('getAuthReqStatus', function () {
        test('handles RUNNING, COMPLETE/OK with documentNumber + userId, refusal error, and missing provider', async function () {
            const token = signFlowToken({
                sessionId: 'sess-123',
                sessionHash: 'hash-abc',
                userId: 'user-42'
            });

            const runningSvc = createEidStatusService({
                config,
                jwt,
                cryptoLib,
                superagent: {},
                getSmartId: () => ({
                    statusAuth: async () => ({ state: 'RUNNING' })
                }),
                getMobileId: () => null,
                getWebEid: () => null
            });
            assert.equal(await runningSvc.getAuthReqStatus(EID_CONNECTION_IDS.smartid, token, 1000), 'RUNNING');

            const okSvc = createEidStatusService({
                config,
                jwt,
                cryptoLib,
                superagent: {},
                getSmartId: () => ({
                    statusAuth: async () => ({
                        state: 'COMPLETE',
                        result: { endResult: 'OK', documentNumber: 'PNOEE-38001010001-MOCK' },
                        attributes: { firstName: 'Mari', lastName: 'Maasikas', country: 'EE' }
                    })
                }),
                getMobileId: () => null,
                getWebEid: () => null
            });
            const info = await okSvc.getAuthReqStatus(EID_CONNECTION_IDS.smartid, token, 1000);
            assert.equal(info.pid, 'PNOEE-38001010001-MOCK');
            assert.equal(info.documentNumber, 'PNOEE-38001010001-MOCK');
            assert.equal(info.firstName, 'Mari');
            assert.equal(info.userId, 'user-42');

            const refusedSvc = createEidStatusService({
                config,
                jwt,
                cryptoLib,
                superagent: {},
                getSmartId: () => null,
                getMobileId: () => ({
                    statusAuth: async () => ({
                        state: 'COMPLETE',
                        result: { endResult: 'USER_CANCELLED' }
                    })
                }),
                getWebEid: () => null
            });
            let refusedErr = null;
            try {
                await refusedSvc.getAuthReqStatus(EID_CONNECTION_IDS.esteid, token, 1000);
            } catch (err) {
                refusedErr = err;
            }
            assert.isNotNull(refusedErr);
            assert.equal(refusedErr.message, 'USER_CANCELLED');

            let missingErr = null;
            try {
                await refusedSvc.getAuthReqStatus(EID_CONNECTION_IDS.smartid, token, 1000);
            } catch (err) {
                missingErr = err;
            }
            assert.isNotNull(missingErr);
            assert.equal(missingErr.message, 'Authentication provider is not configured');
        });
    });

    suite('getIdCardCertStatus', function () {
        test('dispatches to verifyWebEidAuthToken, verifyHeaderCert, and idCard superagent service', async function () {
            const calls = [];
            const mockConfig = Object.assign({}, config, {
                services: Object.assign({}, config.services, {
                    idCard: { serviceUrl: 'https://id-proxy.local/auth', apiKey: 'secret-key' }
                })
            });

            const svc = createEidStatusService({
                config: mockConfig,
                jwt,
                cryptoLib,
                superagent: {
                    get: (url) => ({
                        query: (q) => ({
                            set: async (header, val) => {
                                calls.push({ type: 'superagent', url, q, header, val });
                                if (q.token === 'bad-token') {
                                    const err = new Error('Bad Request');
                                    err.response = { body: { status: { message: 'Invalid ID token' } } };
                                    throw err;
                                }
                                return { body: { data: { user: { pid: '38001010001', countryCode: 'EE' } } } };
                            }
                        })
                    })
                },
                getSmartId: () => null,
                getMobileId: () => null,
                getWebEid: () => ({
                    verifyWebEidAuthToken: async (req, res, body) => {
                        calls.push({ type: 'webEidToken', body });
                        return { pid: '38001010002' };
                    },
                    verifyHeaderCert: async (cert) => {
                        calls.push({ type: 'headerCert', cert });
                        return { pid: '38001010003' };
                    }
                })
            });

            const tokenRes = await svc.getIdCardCertStatus({}, null, 'CERT_PEM', {
                body: { unverifiedCertificate: 'CERT_PEM', signature: 'SIG', algorithm: 'ES256' }
            });
            assert.equal(tokenRes.pid, '38001010002');
            assert.equal(calls[0].type, 'webEidToken');

            const headerRes = await svc.getIdCardCertStatus({}, null, 'HEADER_CERT', { body: {} });
            assert.equal(headerRes.pid, '38001010003');
            assert.equal(calls[1].type, 'headerCert');

            const proxyRes = await svc.getIdCardCertStatus({}, 'good-token', null, {});
            assert.equal(proxyRes.pid, '38001010001');
            assert.equal(calls[2].type, 'superagent');

            let mappedErr = null;
            try {
                await svc.getIdCardCertStatus({}, 'bad-token', null, {});
            } catch (err) {
                mappedErr = err;
            }
            assert.isNotNull(mappedErr);
            assert.equal(mappedErr.name, 'ValidationError');
            assert.equal(mappedErr.status, 400);
            assert.equal(mappedErr.message, 'Invalid ID token');
        });
    });

    suite('createSmartIdClient', function () {
        test('patches smart-id-rest createHash so empty input generates non-empty random hex hash', function () {
            const client = createSmartIdClient({ config });
            assert.isNotNull(client);

            const smartIdUtils = require('smart-id-rest/dist/utils');
            assert.isTrue(smartIdUtils.createHash.__cosPatched);

            const hash1 = smartIdUtils.createHash('');
            const hash2 = smartIdUtils.createHash(undefined);
            assert.isString(hash1);
            assert.isAbove(hash1.length, 0);
            assert.notEqual(hash1, hash2);
        });
    });
});
