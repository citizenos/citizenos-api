'use strict';

const { assert } = require('chai');
const request = require('supertest');
const Parser = require('rss-parser');
const app = require('../../app');

suite('News API', function () {
    test('GET /api/news returns { items: [] } when RSS fetch fails', async function () {
        const origParseURL = Parser.prototype.parseURL;
        Parser.prototype.parseURL = async function () {
            throw new Error('RSS unreachable');
        };

        try {
            const res = await request(app)
                .get('/api/news')
                .expect(200)
                .expect('Content-Type', /json/);

            assert.deepEqual(res.body.data, { items: [] });
        } finally {
            Parser.prototype.parseURL = origParseURL;
        }
    });

    test('GET /api/news returns parsed RSS feed items', async function () {
        const origParseURL = Parser.prototype.parseURL;
        Parser.prototype.parseURL = async function () {
            return {
                title: 'News',
                items: [{ title: 'Item 1', link: 'https://example.com/1' }]
            };
        };

        try {
            const res = await request(app)
                .get('/api/news')
                .expect(200)
                .expect('Content-Type', /json/);

            assert.isArray(res.body.data.items);
            assert.lengthOf(res.body.data.items, 1);
            assert.equal(res.body.data.items[0].title, 'Item 1');
            assert.equal(res.body.data.items[0].link, 'https://example.com/1');
        } finally {
            Parser.prototype.parseURL = origParseURL;
        }
    });
});
