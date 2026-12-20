'use strict';

const request = require('supertest');
const { assert } = require('chai');

const app = require('../../app');
const userLib = require('../api/lib/user')(app);
const {
    MAX_OFFSET,
    MAX_PAGE,
    parseNonNegativeInt,
    parseLimit,
    parseOffset,
    parsePage
} = require('../../src/shared/utils/pagination');

suite('Pagination Query Sanitization & sourcePartnerId UUID Validation', function () {

    suite('pagination utility', function () {

        test('parseNonNegativeInt and parseOffset accept valid integers and reject invalid values', function () {
            assert.equal(parseNonNegativeInt(0), 0);
            assert.equal(parseNonNegativeInt(25), 25);
            assert.equal(parseNonNegativeInt('0'), 0);
            assert.equal(parseNonNegativeInt('  42  '), 42);
            assert.equal(parseNonNegativeInt(-1, 0), 0);
            assert.equal(parseNonNegativeInt('-5', 0), 0);
            assert.equal(parseNonNegativeInt(1.5, 0), 0);
            assert.equal(parseNonNegativeInt('1.5', 0), 0);
            assert.equal(parseNonNegativeInt("1' AND 1=1 UNION SELECT NULL-- -", 0), 0);
            assert.equal(parseNonNegativeInt(['10'], 0), 0);
            assert.equal(parseNonNegativeInt({ value: 10 }, 0), 0);
            assert.equal(parseNonNegativeInt(null, 0), 0);
            assert.equal(parseNonNegativeInt(undefined, 0), 0);
            assert.equal(parseNonNegativeInt(true, 0), 0);
            assert.equal(parseOffset('999999999999999999999999', 0), 0);
            assert.equal(parseOffset(String(MAX_OFFSET + 100), 0), MAX_OFFSET);
            assert.equal(parseOffset(MAX_OFFSET + 100, 0), MAX_OFFSET);
        });

        test('parseLimit supports default and clamp overMaxStrategy', function () {
            assert.equal(parseLimit(undefined, 26, 100), 26);
            assert.equal(parseLimit('0', 26, 100), 26);
            assert.equal(parseLimit('-10', 26, 100), 26);
            assert.equal(parseLimit('15', 26, 100), 15);
            assert.equal(parseLimit(100, 26, 100), 100);
            assert.equal(parseLimit("1' AND 1=1 UNION SELECT NULL-- -", 26, 100), 26);
            assert.equal(parseLimit('999', 26, 100), 26);
            assert.equal(parseLimit('999', 26, 100, { overMaxStrategy: 'clamp' }), 100);
            assert.equal(parseLimit('999999999999999999999999', 26, 100, { overMaxStrategy: 'clamp' }), 26);
            assert.equal(parseLimit(['5'], 26, 100), 26);
        });

        test('parsePage enforces positive integer bounds', function () {
            assert.equal(parsePage(undefined, 1), 1);
            assert.equal(parsePage('0', 1), 1);
            assert.equal(parsePage('-3', 1), 1);
            assert.equal(parsePage("1' OR 1=1--", 1), 1);
            assert.equal(parsePage('3', 1), 3);
            assert.equal(parsePage(String(MAX_PAGE + 5), 1), MAX_PAGE);
            assert.equal(parsePage('bad', null), null);
        });

    });

    suite('HTTP endpoint regressions', function () {

        test('GET /api/groups neutralizes SQLi limit/offset/order and rejects invalid sourcePartnerId', async function () {
            const reproRes = await request(app)
                .get('/api/groups')
                .query({
                    orderBy: 'name',
                    order: 'asc',
                    offset: '0',
                    limit: "1' AND 1=1 UNION SELECT NULL-- -"
                })
                .expect(200);
            assert.isObject(reproRes.body.data);
            assert.isArray(reproRes.body.data.rows);
            assert.isNumber(reproRes.body.data.count);
            assert.isNumber(reproRes.body.data.countTotal);

            const negRes = await request(app)
                .get('/api/groups')
                .query({
                    offset: "1' AND 1=1-- -",
                    limit: '-5',
                    order: ['asc']
                })
                .expect(200);
            assert.isArray(negRes.body.data.rows);

            await request(app)
                .get('/api/groups')
                .query({ sourcePartnerId: "1' AND 1=1-- -" })
                .expect(400);
        });

        test('GET /api/topics neutralizes negative/overflow/SQLi pagination and rejects invalid sourcePartnerId', async function () {
            const negRes = await request(app)
                .get('/api/topics')
                .query({ offset: '-10', limit: '-5' })
                .expect(200);
            assert.isArray(negRes.body.data.rows);

            const sqliRes = await request(app)
                .get('/api/topics')
                .query({
                    offset: '999999999999999999999999',
                    limit: "1' OR 1=1--"
                })
                .expect(200);
            assert.isArray(sqliRes.body.data.rows);

            await request(app)
                .get('/api/topics')
                .query({ sourcePartnerId: 'not-a-uuid' })
                .expect(400);

            await request(app)
                .get('/api/topics')
                .query({ sourcePartnerId: ['not-a-uuid'] })
                .expect(400);
        });

        test('GET /api/search neutralizes SQLi offset, negative limit, and negative page', async function () {
            const res = await request(app)
                .get('/api/search')
                .query({
                    str: 'test',
                    offset: "1' AND 1=1-- -",
                    limit: '-1',
                    page: '-3'
                })
                .expect(200);
            assert.isObject(res.body.data);
        });

        test('GET /api/activities neutralizes negative offset, limit, and page', async function () {
            const res = await request(app)
                .get('/api/activities')
                .query({
                    offset: '-10',
                    limit: '-1',
                    page: '-2'
                })
                .expect(200);
            assert.isArray(res.body.data);
        });

        test('GET /api/users/self/groups neutralizes SQLi limit/offset and array order', async function () {
            const agent = request.agent(app);
            await userLib.createUserAndLogin(agent);

            const res = await agent
                .get('/api/users/self/groups')
                .query({
                    offset: "1' AND 1=1-- -",
                    limit: "1' AND 1=1 UNION SELECT NULL-- -",
                    order: ['asc']
                })
                .expect(200);
            assert.isObject(res.body.data);
            assert.isArray(res.body.data.rows);
        });

    });

});
