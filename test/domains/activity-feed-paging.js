'use strict';

const { assert } = require('chai');
const request = require('supertest');
const uuid = require('uuid');

suite('Activity feed paging - draft and anonymous rows must not shrink a page', function () {
    const app = require('../../app');
    const models = app.get('models');
    const db = models.sequelize;
    const { User, Activity } = models;

    const createLoggedInUser = async (suffix) => {
        const agent = request.agent(app);
        const uid = uuid.v4();
        const email = `actpaging_${suffix}_${uid.slice(0, 8)}@citizenos.test`;
        const password = 'Password123!';
        await agent.post('/api/auth/signup').send({ email, password, name: `Activity Paging ${suffix}` }).expect(200);
        const user = await User.findOne({ where: { email } });
        await user.update({ emailIsVerified: true });
        await agent.post('/api/auth/login').send({ email, password }).expect(200);
        return { agent, user };
    };

    const createActivity = async (user, data, updatedAt) => {
        const id = uuid.v4();
        await Activity.create({
            id,
            actorType: 'User',
            actorId: user.id,
            topicIds: [],
            groupIds: [],
            userIds: [],
            data
        });
        await db.query('UPDATE "Activities" SET "updatedAt" = :updatedAt WHERE id = :id', { replacements: { id, updatedAt } });
        return id;
    };

    test('returns a full page when newest rows are drafts or have no actor id', async function () {
        const { agent, user } = await createLoggedInUser('full');
        // Establish the user's "View" activity so it exists before the test rows are added
        await agent.get('/api/users/self/activities').query({ include: 'self' }).expect(200);

        const base = Date.now() + 24 * 3600 * 1000;
        const at = (i) => new Date(base + i * 1000).toISOString();
        const normalIds = [];
        const hiddenIds = [];
        const comment = (extra) => ({
            type: 'Create',
            actor: { type: 'User', id: user.id },
            object: Object.assign({ '@type': 'Comment', id: uuid.v4() }, extra)
        });

        // 12 visible rows (oldest) ...
        for (let i = 0; i < 12; i++) {
            normalIds.push(await createActivity(user, comment({}), at(i)));
        }
        // ... and 4 draft rows + 2 anonymous rows that are the newest, so they would take LIMIT slots
        for (let i = 0; i < 4; i++) {
            hiddenIds.push(await createActivity(user, comment({ status: 'draft' }), at(100 + i)));
        }
        for (let i = 0; i < 2; i++) {
            const data = comment({});
            data.actor = { type: 'User', id: null };
            hiddenIds.push(await createActivity(user, data, at(200 + i)));
        }

        const page1 = (await agent.get('/api/users/self/activities').query({ include: 'self', limit: 10, offset: 0 }).expect(200)).body.data;
        const page2 = (await agent.get('/api/users/self/activities').query({ include: 'self', limit: 10, offset: 10 }).expect(200)).body.data;

        assert.equal(page1.length, 10, 'First page must be full even though the newest rows are drafts/anonymous');
        const returned = page1.concat(page2).map((a) => a.id);
        hiddenIds.forEach((id) => assert.notInclude(returned, id, 'Draft/anonymous activity must not be returned'));
        normalIds.forEach((id) => assert.include(returned, id, 'Every visible activity must be reachable through paging'));
    });

    test('includes Update activity transitioning out of draft while excluding updates that remain draft', async function () {
        const { agent, user } = await createLoggedInUser('transition');
        await agent.get('/api/users/self/activities').query({ include: 'self' }).expect(200);

        const base = Date.now() + 48 * 3600 * 1000;
        const publishedTransitionId = await createActivity(user, {
            type: 'Update',
            actor: { type: 'User', id: user.id },
            object: { '@type': 'Comment', id: uuid.v4(), status: 'draft' },
            result: [{ op: 'replace', path: '/status', value: 'inProgress' }]
        }, new Date(base).toISOString());

        const stillDraftUpdateId = await createActivity(user, {
            type: 'Update',
            actor: { type: 'User', id: user.id },
            object: { '@type': 'Comment', id: uuid.v4(), status: 'draft' },
            result: [{ op: 'replace', path: '/title', value: 'New' }]
        }, new Date(base + 1000).toISOString());

        const page = (await agent.get('/api/users/self/activities').query({ include: 'self', limit: 10, offset: 0 }).expect(200)).body.data;
        const returned = page.map((a) => a.id);

        assert.include(returned, publishedTransitionId, 'Update transitioning status out of draft must appear in feed');
        assert.notInclude(returned, stillDraftUpdateId, 'Update remaining in draft must stay hidden from feed');
    });
});
