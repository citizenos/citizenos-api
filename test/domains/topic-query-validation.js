'use strict';

const { assert } = require('chai');
const request = require('supertest');
const app = require('../../app');
const userLib = require('../api/lib/user')(app);

suite('Topic query filter validation (#23)', function () {
    test('GET /api/topics rejects unrecognized statuses with HTTP 400 (not 500)', async function () {
        const res = await request(app)
            .get('/api/topics')
            .query({ statuses: ['closed', 'discussion'] })
            .expect(400)
            .expect('Content-Type', /json/);

        assert.equal(res.body.status.code, 40000);
    });

    test('GET /api/topics rejects single invalid status string with HTTP 400', async function () {
        const res = await request(app)
            .get('/api/topics')
            .query({ statuses: 'invalidStatus' })
            .expect(400)
            .expect('Content-Type', /json/);

        assert.equal(res.body.status.code, 40000);
    });

    test('GET /api/topics accepts valid statuses array with HTTP 200', async function () {
        const res = await request(app)
            .get('/api/topics')
            .query({ statuses: ['voting', 'closed'] })
            .expect(200)
            .expect('Content-Type', /json/);

        assert.isNumber(res.body.data.count);
        assert.isNumber(res.body.data.countTotal);
        assert.isArray(res.body.data.rows);
    });

    test('GET /api/users/self/topics rejects unrecognized statuses and visibility with HTTP 400', async function () {
        const agent = request.agent(app);
        await userLib.createUserAndLogin(agent);

        const badStatus = await agent
            .get('/api/users/self/topics')
            .query({ statuses: ['discussion'] })
            .expect(400)
            .expect('Content-Type', /json/);
        assert.equal(badStatus.body.status.code, 40000);

        const badVisibility = await agent
            .get('/api/users/self/topics')
            .query({ visibility: 'invalidVis' })
            .expect(400)
            .expect('Content-Type', /json/);
        assert.equal(badVisibility.body.status.code, 40000);

        const validRes = await agent
            .get('/api/users/self/topics')
            .query({ statuses: ['inProgress'], visibility: 'private' })
            .expect(200)
            .expect('Content-Type', /json/);
        assert.isArray(validRes.body.data.rows);
    });
});
