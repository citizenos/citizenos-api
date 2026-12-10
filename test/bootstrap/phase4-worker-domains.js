'use strict';

const fs = require('fs');
const path = require('path');
const { assert } = require('chai');
const request = require('supertest');
const uuid = require('uuid');

const { ALL_DOMAINS, parseEnabledDomains, parseEventDeliveryMode } = require('../../src/bootstrap/domainsConfig');
const createApp = require('../../src/bootstrap/createApp');
const createWorker = require('../../src/bootstrap/createWorker');

suite('Phase 4 Worker, Outbox Consumers, ENABLED_DOMAINS, & Ingress Routing', function () {
    const baseApp = require('../../app');
    const models = baseApp.get('models');
    const db = models.sequelize;
    const { DomainEvent, User, Topic } = models;

    const createdEventIds = [];
    const createdTopicIds = [];
    const createdUserIds = [];

    teardown(async function () {
        if (createdEventIds.length) {
            await DomainEvent.destroy({
                where: { id: createdEventIds.splice(0, createdEventIds.length) }
            });
        }
        if (createdTopicIds.length) {
            await Topic.destroy({
                where: { id: createdTopicIds.splice(0, createdTopicIds.length) },
                force: true
            });
        }
        if (createdUserIds.length) {
            await User.destroy({
                where: { id: createdUserIds.splice(0, createdUserIds.length) },
                force: true
            });
        }
    });

    test('domainsConfig parses default all, core alias, comma lists, and rejects invalid inputs', function () {
        const defaultSet = parseEnabledDomains(undefined);
        assert.deepEqual(Array.from(defaultSet).sort(), Array.from(ALL_DOMAINS).sort());

        const blankSet = parseEnabledDomains('   ');
        assert.deepEqual(Array.from(blankSet).sort(), Array.from(ALL_DOMAINS).sort());

        const coreSet = parseEnabledDomains('core');
        assert.deepEqual(Array.from(coreSet).sort(), ['group', 'topic']);

        const mixedSet = parseEnabledDomains(' Votes , Discussion,comments ');
        assert.deepEqual(Array.from(mixedSet).sort(), ['comments', 'discussion', 'votes']);

        assert.throws(() => parseEnabledDomains('votes,nonexistent'), /Unknown domain/);

        assert.equal(parseEventDeliveryMode(undefined), 'inline');
        assert.equal(parseEventDeliveryMode(''), 'inline');
        assert.equal(parseEventDeliveryMode(' OUTBOX '), 'outbox');
        assert.equal(parseEventDeliveryMode('inline'), 'inline');
        assert.throws(() => parseEventDeliveryMode('kafka'), /Invalid EVENT_DELIVERY_MODE/);
    });

    test('ENABLED_DOMAINS isolates mounted HTTP routes and EventBus subscribers without HTTP cron', async function () {
        assert.isUndefined(baseApp.get('cronTasks'), 'Default HTTP app must not register in-process cronTasks');

        const votesApp = createApp({
            enabledDomains: 'votes',
            connectRedis: false,
            checkEtherpad: false
        });
        assert.isUndefined(votesApp.get('cronTasks'));

        const healthRes = await request(votesApp).get('/healthz').expect(200);
        assert.equal(healthRes.body.status, 'ok');
        assert.deepEqual(healthRes.body.domains, ['votes']);
        assert.equal(healthRes.body.eventDeliveryMode, 'inline');

        await request(votesApp).get('/api/auth/status').expect(404);
        await request(votesApp).get('/api/search?str=hello').expect(404);
        await request(votesApp).get('/api/stats').expect(404);

        const voteRes = await request(votesApp).get(`/api/topics/${uuid.v4()}/votes/${uuid.v4()}`);
        assert.isObject(voteRes.body?.status, 'Mounted votes route must return structured CitizenOS JSON status');

        const votesSubscribed = votesApp.get('eventBus').getSubscribedEventTypes().sort();
        assert.deepEqual(votesSubscribed, ['topic.reopenedForVoting', 'topic.statusChanged']);

        const queriesApp = createApp({
            enabledDomains: 'queries',
            connectRedis: false,
            checkEtherpad: false
        });
        await request(queriesApp).get('/api/stats').expect(200);
        await request(queriesApp).get('/api/search?str=citizenos').expect(200);
        await request(queriesApp).get('/api/activities').expect(200);
        await request(queriesApp).get('/api/auth/status').expect(404);
        assert.deepEqual(queriesApp.get('eventBus').getSubscribedEventTypes(), []);
    });

    test('ENABLE_INLINE_VOTE_REMINDER=true registers voteReminder cron only when votes domain is enabled', async function () {
        const inlineVotesApp = createApp({
            enableInlineVoteReminder: true,
            enabledDomains: 'votes',
            voteReminderCron: '*/5 * * * *',
            connectRedis: false,
            checkEtherpad: false
        });
        const tasks = inlineVotesApp.get('cronTasks');
        assert.isArray(tasks);
        assert.equal(tasks.length, 1);
        assert.isFunction(tasks[0].stop);
        await tasks[0].stop();

        const inlineQueriesApp = createApp({
            enableInlineVoteReminder: true,
            enabledDomains: 'queries',
            connectRedis: false,
            checkEtherpad: false
        });
        assert.isUndefined(inlineQueriesApp.get('cronTasks'));
    });

    test('API (EVENT_DELIVERY_MODE=outbox) persists events cleanly and Worker dispatches activity, newsletter, and votes events', async function () {
        const userId = uuid.v4();
        await User.create({
            id: userId,
            name: 'Phase4 Worker User ' + userId.slice(0, 6),
            email: `phase4_worker_${userId}@citizenos.test`,
            password: 'Password123!',
            emailIsVerified: true,
            source: User.SOURCES.citizenos
        });
        createdUserIds.push(userId);

        const topic = await Topic.create({
            title: 'Phase4 Outbox Topic ' + uuid.v4().slice(0, 6),
            creatorId: userId,
            visibility: Topic.VISIBILITY.private,
            status: Topic.STATUSES.inProgress,
            padUrl: 'https://pad.test/p/' + uuid.v4(),
            lastActivityAt: null
        });
        createdTopicIds.push(topic.id);

        const outboxApi = createApp({
            enabledDomains: 'all',
            eventDeliveryMode: 'outbox',
            connectRedis: false,
            checkEtherpad: false
        });
        assert.deepEqual(outboxApi.get('eventBus').getSubscribedEventTypes(), []);

        let apiNewsletterCalled = 0;
        let apiDeleteBdocCalled = 0;
        const apiEmail = outboxApi.get('email');
        const apiSigning = outboxApi.get('cosSignature');
        const origApiSendNewsletter = apiEmail.sendNewsletter;
        const origApiDeleteFinalBdoc = apiSigning.deleteFinalBdoc;
        apiEmail.sendNewsletter = async () => { apiNewsletterCalled += 1; };
        apiSigning.deleteFinalBdoc = async () => { apiDeleteBdocCalled += 1; };

        try {
            // 1. activity.recorded inside DB transaction
            await db.transaction(async (t) => {
                await outboxApi.get('cosActivities').createActivity(
                    topic,
                    null,
                    { type: 'User', id: userId, ip: '127.0.0.1' },
                    'POST /api/users/self/topics',
                    t
                );
            });

            // 2. POST /api/newsletter queued to DomainEvents without inline send
            const apiKey = outboxApi.get('config').api.key;
            await request(outboxApi)
                .post('/api/newsletter')
                .set('x-api-key', apiKey)
                .send({ letterName: 'phase4_outbox_test' })
                .expect(200);

            // 3. topic.reopenedForVoting queued to DomainEvents without inline BDOC deletion
            const voteId = uuid.v4();
            const reopenEnv = await db.transaction((t) =>
                outboxApi.get('eventBus').publish(
                    'topic.reopenedForVoting',
                    { topicId: topic.id, voteId },
                    { transaction: t }
                )
            );
            createdEventIds.push(reopenEnv.id);

            await topic.reload();
            assert.isNull(topic.lastActivityAt, 'Outbox API mode must not update lastActivityAt inline');
            assert.equal(apiNewsletterCalled, 0, 'Outbox API mode must not invoke sendNewsletter inline');
            assert.equal(apiDeleteBdocCalled, 0, 'Outbox API mode must not invoke deleteFinalBdoc inline');

            const pendingRows = await DomainEvent.findAll({
                where: { status: DomainEvent.STATUSES.pending },
                order: [['createdAt', 'ASC']]
            });
            pendingRows.forEach((r) => {
                if (!createdEventIds.includes(r.id)) createdEventIds.push(r.id);
            });

            const pendingTypes = pendingRows.map((r) => r.type);
            assert.include(pendingTypes, 'activity.recorded');
            assert.include(pendingTypes, 'activity.newsletterRequested');
            assert.include(pendingTypes, 'topic.reopenedForVoting');

            // Spin up dedicated worker
            const worker = createWorker({
                enabledDomains: 'all',
                connectRedis: false,
                checkEtherpad: false,
                enableVoteReminder: false
            });

            const workerNotifications = [];
            const workerNewsletters = [];
            const workerDeletedBdocs = [];

            const workerNotifSvc = worker.runtime.get('notifications');
            const workerEmailSvc = worker.runtime.get('email');
            const workerSigningSvc = worker.runtime.get('cosSignature');

            const origWorkerSendNotif = workerNotifSvc.sendActivityNotifications;
            const origWorkerNewsletter = workerEmailSvc.sendNewsletter;
            const origWorkerDeleteBdoc = workerSigningSvc.deleteFinalBdoc;

            workerNotifSvc.sendActivityNotifications = async (activity) => {
                workerNotifications.push(activity);
            };
            workerEmailSvc.sendNewsletter = async (name) => {
                workerNewsletters.push(name);
            };
            workerSigningSvc.deleteFinalBdoc = async (tId, vId) => {
                workerDeletedBdocs.push({ topicId: tId, voteId: vId });
            };

            try {
                const summary = await worker.runOutboxOnce({ limit: 50 });
                assert.isAtLeast(summary.processed, 3);
                assert.equal(summary.failed, 0);

                await topic.reload();
                assert.isNotNull(topic.lastActivityAt, 'Worker activity.recorded subscriber must update Topics.lastActivityAt');
                assert.isAtLeast(workerNotifications.length, 1);
                assert.deepEqual(workerNewsletters, ['phase4_outbox_test']);
                assert.isTrue(
                    workerDeletedBdocs.some((item) => item.topicId === topic.id && item.voteId === voteId),
                    'Worker must dispatch topic.reopenedForVoting to deleteFinalBdoc'
                );

                const updatedReopenRow = await DomainEvent.findByPk(reopenEnv.id);
                assert.equal(updatedReopenRow.status, DomainEvent.STATUSES.processed);
                assert.equal(updatedReopenRow.attempts, 1);
                assert.isNotNull(updatedReopenRow.processedAt);
            } finally {
                workerNotifSvc.sendActivityNotifications = origWorkerSendNotif;
                workerEmailSvc.sendNewsletter = origWorkerNewsletter;
                workerSigningSvc.deleteFinalBdoc = origWorkerDeleteBdoc;
                await worker.stop();
            }
        } finally {
            apiEmail.sendNewsletter = origApiSendNewsletter;
            apiSigning.deleteFinalBdoc = origApiDeleteFinalBdoc;
        }
    });

    test('Scoped worker only claims events matching its enabled domain subscribers', async function () {
        const activityEnv = await baseApp.get('eventBus').publish(
            'activity.recorded',
            { topicIds: [], createdAt: new Date().toISOString() },
            { persist: true, dispatch: false }
        );
        createdEventIds.push(activityEnv.id);

        const votesWorker = createWorker({
            enabledDomains: 'votes',
            connectRedis: false,
            checkEtherpad: false,
            enableVoteReminder: false
        });

        try {
            await votesWorker.runOutboxOnce({ limit: 50 });
            const row = await DomainEvent.findByPk(activityEnv.id);
            assert.equal(row.status, DomainEvent.STATUSES.pending);
            assert.equal(row.attempts, 0);
        } finally {
            await votesWorker.stop();
        }
    });

    test('Worker outbox retries failed events after retryDelayMs and transitions to processed', async function () {
        const eventType = `test.phase4.retry.${uuid.v4().slice(0, 8)}`;
        const worker = createWorker({
            enabledDomains: 'votes',
            connectRedis: false,
            checkEtherpad: false,
            enableVoteReminder: false
        });

        let calls = 0;
        const unsub = worker.eventBus.subscribe(eventType, async () => {
            calls += 1;
            if (calls === 1) {
                throw new Error('transient-worker-failure');
            }
        });

        try {
            const env = await worker.eventBus.publish(
                eventType,
                { attemptTest: true },
                { persist: true, dispatch: false }
            );
            createdEventIds.push(env.id);

            const firstRun = await worker.runOutboxOnce({ retryFailed: false });
            assert.equal(firstRun.failed, 1);
            assert.equal(firstRun.processed, 0);

            const failedRow = await DomainEvent.findByPk(env.id);
            assert.equal(failedRow.status, DomainEvent.STATUSES.failed);
            assert.equal(failedRow.attempts, 1);
            assert.include(failedRow.lastError, 'transient-worker-failure');

            const secondRun = await worker.runOutboxOnce({ retryFailed: true, retryDelayMs: 0 });
            assert.equal(secondRun.processed, 1);
            assert.equal(secondRun.failed, 0);

            const processedRow = await DomainEvent.findByPk(env.id);
            assert.equal(processedRow.status, DomainEvent.STATUSES.processed);
            assert.equal(processedRow.attempts, 2);
            assert.isNull(processedRow.lastError);
            assert.isNotNull(processedRow.processedAt);
        } finally {
            unsub();
            await worker.stop();
        }
    });

    test('Worker voteReminder job delegates with overlap protection and clean lifecycle stop', async function () {
        const worker = createWorker({
            enabledDomains: 'votes',
            connectRedis: false,
            checkEtherpad: false,
            enableOutbox: false,
            voteReminderCron: '*/5 * * * *'
        });

        const votesFacade = worker.runtime.get('votesFacade');
        const origSendReminders = votesFacade.sendPendingVoteReminders;
        let reminderCalls = 0;
        let releaseFirstCall;
        const firstCallGate = new Promise((resolve) => {
            releaseFirstCall = resolve;
        });

        votesFacade.sendPendingVoteReminders = async () => {
            reminderCalls += 1;
            if (reminderCalls === 1) {
                await firstCallGate;
            }
        };

        try {
            const firstPromise = worker.runVoteReminderOnce();
            assert.isTrue(worker.voteReminderJob.isRunning());
            const overlapped = await worker.runVoteReminderOnce();
            assert.isTrue(overlapped.skipped, 'Concurrent voteReminder run must be skipped');

            releaseFirstCall();
            const firstResult = await firstPromise;
            assert.isFalse(firstResult.skipped);
            assert.equal(reminderCalls, 1);
            assert.isFalse(worker.voteReminderJob.isRunning());

            worker.start();
        } finally {
            await worker.stop();
            votesFacade.sendPendingVoteReminders = origSendReminders;
        }
    });

    test('Nginx domain routing config matches all domain endpoints in exact precedence order', function () {
        const nginxConf = fs.readFileSync(
            path.join(__dirname, '../../deploy/nginx/citizenos-api.conf'),
            'utf8'
        );

        const blockRegex = /location\s+~\s+([^\s{]+)\s*\{[^}]*proxy_pass\s+http:\/\/([^;]+);/g;
        const rules = [];
        let match;
        while ((match = blockRegex.exec(nginxConf)) !== null) {
            rules.push({
                regex: new RegExp(match[1]),
                upstream: match[2]
            });
        }

        assert.isAtLeast(rules.length, 10);

        const resolveUpstream = (urlPath) => {
            for (const rule of rules) {
                if (rule.regex.test(urlPath)) {
                    return rule.upstream;
                }
            }
            return 'api_core';
        };

        const expectations = [
            ['/api/users/self/topics/t1/votes/v1/sign', 'api_votes'],
            ['/api/topics/t1/votes/v1', 'api_votes'],
            ['/api/users/self/topics/t1/ideations/i1/ideas', 'api_ideation'],
            ['/api/topics/t1/ideations/i1', 'api_ideation'],
            ['/api/users/self/topics/t1/discussions/d1/comments', 'api_discussion'],
            ['/api/topics/t1/comments', 'api_discussion'],
            ['/api/users/self/topics/t1/activities', 'api_queries'],
            ['/api/users/self/activities/unread', 'api_queries'],
            ['/api/search', 'api_queries'],
            ['/api/users/self/search/users', 'api_queries'],
            ['/api/stats', 'api_queries'],
            ['/api/news', 'api_queries'],
            ['/api/users/self/topics/t1', 'api_core'],
            ['/api/groups/g1', 'api_core'],
            ['/api/internal/notifications/pads/update', 'api_core'],
            ['/api/auth/smartid/init', 'api_identity'],
            ['/api/users/self', 'api_identity'],
            ['/api/users/self/consents', 'api_identity'],
            ['/api/invite/view', 'api_identity'],
            ['/api/partners/p1', 'api_identity'],
            ['/api/newsletter', 'api_activity'],
            ['/api/internal/feedback', 'api_activity'],
            ['/healthz', 'api_core']
        ];

        for (const [urlPath, expectedUpstream] of expectations) {
            assert.equal(resolveUpstream(urlPath), expectedUpstream, `Route ${urlPath} routed to wrong upstream`);
        }
    });
});
