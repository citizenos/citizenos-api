'use strict';

const crypto = require('crypto');
const { assert } = require('chai');
const request = require('supertest');
const uuid = require('uuid');
const app = require('../../app');

const config = app.get('config');
const models = app.get('models');
const { User, UserConnection } = models;

const buildSignedRequest = (payloadObj, secret) => {
    const payload = Buffer.from(JSON.stringify(payloadObj), 'utf8').toString('base64url');
    const sig = crypto.createHmac('sha256', secret).update(payload).digest().toString('base64url');
    return `${sig}.${payload}`;
};

suite('Facebook Data Deletion Request Callback (#496)', function () {
    const fbSecret = config.passport.facebook.clientSecret;

    test('rejects missing, malformed, bad-algorithm, and tampered signed_request with 400', async function () {
        await request(app)
            .post('/api/auth/facebook/data-deletion')
            .type('form')
            .send({})
            .expect(400);

        await request(app)
            .post('/api/auth/facebook/data-deletion')
            .type('form')
            .send({ signed_request: 'not-a-signed-request' })
            .expect(400);

        const wrongAlgo = buildSignedRequest({ algorithm: 'MD5', user_id: 'fb-bad-algo' }, fbSecret);
        await request(app)
            .post('/api/auth/facebook/data-deletion')
            .type('form')
            .send({ signed_request: wrongAlgo })
            .expect(400);

        const tampered = buildSignedRequest({ algorithm: 'HMAC-SHA256', user_id: 'fb-tampered' }, 'wrong-secret');
        await request(app)
            .post('/api/auth/facebook/data-deletion')
            .type('form')
            .send({ signed_request: tampered })
            .expect(400);

        await request(app)
            .get('/api/auth/facebook/data-deletion/invalid-code')
            .expect(400);
    });

    test('deletes Facebook connection and anonymizes FB-only user, returning Meta status JSON', async function () {
        const fbUserId = `fb-only-${Date.now()}`;
        const user = await User.create({
            name: 'FB Only User',
            email: `fb-only-${uuid.v4().slice(0, 8)}@example.com`,
            password: null,
            source: User.SOURCES.facebook,
            imageUrl: 'https://graph.facebook.com/123456/picture'
        });

        await UserConnection.create({
            userId: user.id,
            connectionId: UserConnection.CONNECTION_IDS.facebook,
            connectionUserId: fbUserId
        });

        const signedRequest = buildSignedRequest({
            algorithm: 'HMAC-SHA256',
            user_id: fbUserId,
            issued_at: Math.floor(Date.now() / 1000)
        }, fbSecret);

        const res = await request(app)
            .post('/api/auth/facebook/data-deletion')
            .type('form')
            .send({ signed_request: signedRequest })
            .expect(200)
            .expect('Content-Type', /json/);

        assert.isString(res.body.url);
        assert.match(res.body.confirmation_code, /^[a-f0-9]{24}$/);
        assert.include(res.body.url, `/api/auth/facebook/data-deletion/${res.body.confirmation_code}`);

        const connAfter = await UserConnection.findOne({
            where: { userId: user.id, connectionId: UserConnection.CONNECTION_IDS.facebook }
        });
        assert.isNull(connAfter);

        const userActive = await User.findByPk(user.id);
        assert.isNull(userActive, 'FB-only user must be soft-deleted');

        const userParanoidFalse = await User.findByPk(user.id, { paranoid: false });
        assert.equal(userParanoidFalse.name, 'Anonymous');
        assert.isNull(userParanoidFalse.email);
        assert.isNull(userParanoidFalse.imageUrl);

        const statusRes = await request(app)
            .get(`/api/auth/facebook/data-deletion/${res.body.confirmation_code}`)
            .expect(200)
            .expect('Content-Type', /json/);

        assert.deepEqual(statusRes.body.data, {
            confirmation_code: res.body.confirmation_code,
            status: 'completed'
        });
    });

    test('multi-connection user keeps account & non-FB connections while removing FB link and FB avatar', async function () {
        const fbUserId = `fb-multi-${Date.now()}`;
        const user = await User.create({
            name: 'Multi Conn User',
            email: `fb-multi-${uuid.v4().slice(0, 8)}@example.com`,
            password: 'Password123!',
            source: User.SOURCES.citizenos,
            imageUrl: 'https://graph.facebook.com/98765/picture'
        });

        await UserConnection.create({
            userId: user.id,
            connectionId: UserConnection.CONNECTION_IDS.citizenos,
            connectionUserId: user.id
        });
        await UserConnection.create({
            userId: user.id,
            connectionId: UserConnection.CONNECTION_IDS.facebook,
            connectionUserId: fbUserId
        });

        const signedRequest = buildSignedRequest({
            algorithm: 'HMAC-SHA256',
            user_id: fbUserId
        }, fbSecret);

        const res = await request(app)
            .post('/api/auth/facebook/data-deletion')
            .type('form')
            .send({ signed_request: signedRequest })
            .expect(200);

        assert.match(res.body.confirmation_code, /^[a-f0-9]{24}$/);

        const fbConnAfter = await UserConnection.findOne({
            where: { userId: user.id, connectionId: UserConnection.CONNECTION_IDS.facebook }
        });
        assert.isNull(fbConnAfter);

        const cosConnAfter = await UserConnection.findOne({
            where: { userId: user.id, connectionId: UserConnection.CONNECTION_IDS.citizenos }
        });
        assert.isOk(cosConnAfter);

        const userAfter = await User.findByPk(user.id);
        assert.isOk(userAfter, 'User with other connections must remain active');
        assert.equal(userAfter.name, 'Multi Conn User');
        assert.isNull(userAfter.imageUrl, 'Facebook-hosted avatar must be cleared');

        // Idempotent second call for already-removed user_id returns same code with HTTP 200
        const res2 = await request(app)
            .post('/api/auth/facebook/data-deletion')
            .type('form')
            .send({ signed_request: signedRequest })
            .expect(200);
        assert.equal(res2.body.confirmation_code, res.body.confirmation_code);
    });
});
