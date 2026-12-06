'use strict';

const uuid = require('uuid');

/**
 * In-process EventBus backed by the DomainEvents Transactional Outbox.
 * Phase 1 Task 3 of docs/DOMAIN_MODULARIZATION_PLAN.md.
 *
 * @param {object} app Express app
 * @returns {{ subscribe: Function, publish: Function, processPending: Function, clear: Function }} EventBus API
 */
module.exports = function createEventBus(app) {
    const logger = app.get('logger');
    const DomainEvent = app.get('models')?.DomainEvent;

    const listeners = new Map();

    const subscribe = function (eventType, handler) {
        if (typeof eventType !== 'string' || !eventType.trim()) {
            throw new Error('EventBus.subscribe requires a non-empty eventType string');
        }
        if (typeof handler !== 'function') {
            throw new Error('EventBus.subscribe requires a handler function');
        }

        if (!listeners.has(eventType)) {
            listeners.set(eventType, new Set());
        }
        const bucket = listeners.get(eventType);
        bucket.add(handler);

        let active = true;
        return function unsubscribe() {
            if (!active) return;
            active = false;
            bucket.delete(handler);
            if (bucket.size === 0) {
                listeners.delete(eventType);
            }
        };
    };

    const _getHandlers = function (eventType) {
        const specific = listeners.has(eventType) ? Array.from(listeners.get(eventType)) : [];
        const wildcard = (eventType !== '*' && listeners.has('*')) ? Array.from(listeners.get('*')) : [];
        return specific.concat(wildcard);
    };

    const _dispatchEnvelope = async function (envelope, outboxRow) {
        const handlers = _getHandlers(envelope.type);
        const results = await Promise.allSettled(
            handlers.map((fn) => Promise.resolve().then(() => fn(envelope)))
        );

        const errors = [];
        for (const result of results) {
            if (result.status === 'rejected') {
                errors.push(result.reason);
                if (logger && typeof logger.error === 'function') {
                    logger.error('EventBus subscriber failed', envelope.type, result.reason);
                }
            }
        }

        if (outboxRow) {
            const nextAttempts = (outboxRow.attempts || 0) + 1;
            const statusValues = DomainEvent?.STATUSES || {
                pending: 'pending',
                processed: 'processed',
                failed: 'failed'
            };

            try {
                if (errors.length === 0) {
                    await outboxRow.update({
                        status: statusValues.processed,
                        attempts: nextAttempts,
                        processedAt: new Date(),
                        lastError: null
                    });
                } else {
                    await outboxRow.update({
                        status: statusValues.failed,
                        attempts: nextAttempts,
                        lastError: errors.map((e) => e?.message || String(e)).join('; ')
                    });
                }
            } catch (err) {
                if (logger && typeof logger.error === 'function') {
                    logger.error('EventBus failed to update DomainEvent outbox status', envelope.id, err);
                }
            }
        }

        return {
            dispatched: handlers.length,
            errors
        };
    };

    const publish = async function (eventType, payload = {}, options = {}) {
        if (typeof eventType !== 'string' || !eventType.trim()) {
            throw new Error('EventBus.publish requires a non-empty eventType string');
        }

        const {
            transaction = null,
            persist = false,
            dispatch = true
        } = options;

        const envelope = {
            id: uuid.v4(),
            type: eventType,
            payload,
            occurredAt: new Date().toISOString()
        };

        let outboxRow = null;
        if (persist) {
            if (!DomainEvent) {
                throw new Error('EventBus persist=true requires DomainEvent model to be loaded');
            }
            const createOptions = transaction ? { transaction } : {};
            outboxRow = await DomainEvent.create(
                {
                    id: envelope.id,
                    type: eventType,
                    payload,
                    status: DomainEvent.STATUSES.pending
                },
                createOptions
            );
        }

        if (dispatch) {
            if (transaction && typeof transaction.afterCommit === 'function') {
                transaction.afterCommit(() => _dispatchEnvelope(envelope, outboxRow));
            } else {
                await _dispatchEnvelope(envelope, outboxRow);
            }
        }

        return envelope;
    };

    const processPending = async function ({ limit = 50 } = {}) {
        if (!DomainEvent) {
            throw new Error('EventBus.processPending requires DomainEvent model to be loaded');
        }

        const pendingRows = await DomainEvent.findAll({
            where: {
                status: DomainEvent.STATUSES.pending
            },
            order: [['createdAt', 'ASC']],
            limit
        });

        let processed = 0;
        let failed = 0;

        for (const row of pendingRows) {
            const envelope = {
                id: row.id,
                type: row.type,
                payload: row.payload,
                occurredAt: row.createdAt ? row.createdAt.toISOString() : new Date().toISOString()
            };
            const res = await _dispatchEnvelope(envelope, row);
            if (res.errors.length === 0) {
                processed += 1;
            } else {
                failed += 1;
            }
        }

        return { processed, failed };
    };

    const clear = function () {
        listeners.clear();
    };

    return {
        subscribe,
        publish,
        processPending,
        clear
    };
};
