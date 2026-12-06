'use strict';

const { assert } = require('chai');

suite('Bootstrap EventBus & DomainEvents Outbox (src/bootstrap/eventBus)', function () {
    const app = require('../../app');
    const eventBus = app.get('eventBus');
    const models = app.get('models');
    const db = models.sequelize;
    const DomainEvent = models.DomainEvent;

    const unsubscribers = [];
    const createdEventIds = [];

    const trackSub = (eventType, handler) => {
        const unsub = eventBus.subscribe(eventType, handler);
        unsubscribers.push(unsub);
        return unsub;
    };

    const waitForCondition = async (fn, timeoutMs = 2000) => {
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
            if (await fn()) return;
            await new Promise((r) => setTimeout(r, 15));
        }
        throw new Error('Timed out waiting for async condition');
    };

    teardown(async function () {
        while (unsubscribers.length) {
            const unsub = unsubscribers.pop();
            unsub();
        }
        if (createdEventIds.length) {
            await DomainEvent.destroy({
                where: { id: createdEventIds.splice(0, createdEventIds.length) }
            });
        }
    });

    test('app registers eventBus with expected interface and DomainEvent model', function () {
        assert.isObject(eventBus);
        assert.isFunction(eventBus.subscribe);
        assert.isFunction(eventBus.publish);
        assert.isFunction(eventBus.processPending);
        assert.isFunction(eventBus.clear);
        assert.isDefined(DomainEvent);
        assert.deepEqual(DomainEvent.STATUSES, {
            pending: 'pending',
            processed: 'processed',
            failed: 'failed'
        });
    });

    test('supports typed subscription, wildcard "*", and idempotent unsubscribe', async function () {
        const typedEvents = [];
        const wildcardEvents = [];

        const unsubTyped = trackSub('test.event.created', (env) => {
            typedEvents.push(env);
        });
        trackSub('*', (env) => {
            if (env.type.startsWith('test.event.')) {
                wildcardEvents.push(env);
            }
        });

        const first = await eventBus.publish('test.event.created', { itemId: '1' });
        assert.isString(first.id);
        assert.equal(first.type, 'test.event.created');
        assert.deepEqual(first.payload, { itemId: '1' });
        assert.isString(first.occurredAt);
        assert.equal(typedEvents.length, 1);
        assert.equal(wildcardEvents.length, 1);

        unsubTyped();
        unsubTyped(); // idempotent

        await eventBus.publish('test.event.created', { itemId: '2' });
        assert.equal(typedEvents.length, 1);
        assert.equal(wildcardEvents.length, 2);
    });

    test('isolates subscriber errors so sibling subscribers still run', async function () {
        const received = [];

        trackSub('test.isolation', () => {
            throw new Error('boom-sync');
        });
        trackSub('test.isolation', async () => {
            throw new Error('boom-async');
        });
        trackSub('test.isolation', (env) => {
            received.push(env.payload.ok);
        });

        await eventBus.publish('test.isolation', { ok: true });
        assert.deepEqual(received, [true]);
    });

    test('persists outbox row inside committed transaction and marks processed afterCommit', async function () {
        const delivered = [];
        trackSub('test.tx.commit', (env) => {
            delivered.push(env);
        });

        const envelope = await db.transaction(async (t) => {
            const env = await eventBus.publish(
                'test.tx.commit',
                { topicId: 'topic-1' },
                { transaction: t, persist: true }
            );
            // Must NOT be dispatched before transaction commits
            assert.equal(delivered.length, 0);
            return env;
        });
        createdEventIds.push(envelope.id);

        await waitForCondition(async () => {
            const row = await DomainEvent.findByPk(envelope.id);
            return row && row.status === DomainEvent.STATUSES.processed;
        });

        assert.equal(delivered.length, 1);
        assert.equal(delivered[0].id, envelope.id);

        const row = await DomainEvent.findByPk(envelope.id);
        assert.equal(row.status, DomainEvent.STATUSES.processed);
        assert.equal(row.attempts, 1);
        assert.isNotNull(row.processedAt);
        assert.isNull(row.lastError);
    });

    test('does not dispatch or persist outbox row when transaction rolls back', async function () {
        const delivered = [];
        trackSub('test.tx.rollback', (env) => {
            delivered.push(env);
        });

        let capturedEnvelope = null;
        try {
            await db.transaction(async (t) => {
                capturedEnvelope = await eventBus.publish(
                    'test.tx.rollback',
                    { topicId: 'topic-rollback' },
                    { transaction: t, persist: true }
                );
                throw new Error('force-rollback');
            });
        } catch (err) {
            assert.equal(err.message, 'force-rollback');
        }

        assert.isNotNull(capturedEnvelope);
        await new Promise((r) => setTimeout(r, 30));
        assert.equal(delivered.length, 0);

        const row = await DomainEvent.findByPk(capturedEnvelope.id);
        assert.isNull(row);
    });

    test('records failed status, attempts, and lastError when subscriber rejects with persist=true', async function () {
        trackSub('test.outbox.fail', async () => {
            throw new Error('downstream unavailable');
        });

        const envelope = await eventBus.publish(
            'test.outbox.fail',
            { ref: 'err-1' },
            { persist: true }
        );
        createdEventIds.push(envelope.id);

        const row = await DomainEvent.findByPk(envelope.id);
        assert.equal(row.status, DomainEvent.STATUSES.failed);
        assert.equal(row.attempts, 1);
        assert.include(row.lastError, 'downstream unavailable');
        assert.isNull(row.processedAt);
    });

    test('processPending dispatches persisted dispatch=false events and marks them processed', async function () {
        const received = [];
        trackSub('test.outbox.pending', (env) => {
            received.push(env.payload.seq);
        });

        const env1 = await eventBus.publish(
            'test.outbox.pending',
            { seq: 1 },
            { persist: true, dispatch: false }
        );
        const env2 = await eventBus.publish(
            'test.outbox.pending',
            { seq: 2 },
            { persist: true, dispatch: false }
        );
        createdEventIds.push(env1.id, env2.id);

        assert.equal(received.length, 0);

        const summary = await eventBus.processPending({ limit: 50 });
        assert.isAtLeast(summary.processed, 2);
        assert.equal(summary.failed, 0);
        assert.deepEqual(received, [1, 2]);

        const row1 = await DomainEvent.findByPk(env1.id);
        const row2 = await DomainEvent.findByPk(env2.id);
        assert.equal(row1.status, DomainEvent.STATUSES.processed);
        assert.equal(row2.status, DomainEvent.STATUSES.processed);
        assert.equal(row1.attempts, 1);
        assert.equal(row2.attempts, 1);
    });
});
