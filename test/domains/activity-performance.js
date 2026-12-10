'use strict';

const { assert } = require('chai');
const request = require('supertest');
const uuid = require('uuid');

suite('Activity Feed & Unread Count Performance Optimization (Etapp 1)', function () {
    const app = require('../../app');
    const models = app.get('models');
    const db = models.sequelize;
    const { User, Topic, Group, Partner, TopicMemberUser, TopicMemberGroup, GroupMemberUser, Activity } = models;
    const cosActivities = app.get('cosActivities');
    const cosEtherpad = app.get('cosEtherpad');
    const cosSignature = app.get('cosSignature');

    let origSyncTopicWithPad;
    let origCreateTopic;
    let origDeleteTopic;
    let origCreateVoteFiles;

    suiteSetup(function () {
        origSyncTopicWithPad = cosEtherpad.syncTopicWithPad;
        cosEtherpad.syncTopicWithPad = async (topicId) => Topic.findOne({ where: { id: topicId } });
        origCreateTopic = cosEtherpad.createTopic;
        cosEtherpad.createTopic = async () => Promise.resolve();
        origDeleteTopic = cosEtherpad.deleteTopic;
        cosEtherpad.deleteTopic = async () => Promise.resolve();
        origCreateVoteFiles = cosSignature.createVoteFiles;
        cosSignature.createVoteFiles = async () => Promise.resolve();
    });

    suiteTeardown(function () {
        cosEtherpad.syncTopicWithPad = origSyncTopicWithPad;
        cosEtherpad.createTopic = origCreateTopic;
        cosEtherpad.deleteTopic = origDeleteTopic;
        cosSignature.createVoteFiles = origCreateVoteFiles;
    });

    const createLoggedInUser = async (suffix) => {
        const agent = request.agent(app);
        const uid = uuid.v4();
        const email = `actperf_${suffix}_${uid.slice(0, 8)}@citizenos.test`;
        const password = 'Password123!';
        await agent
            .post('/api/auth/signup')
            .send({ email, password, name: `Activity Perf ${suffix}` })
            .expect(200);
        const user = await User.findOne({ where: { email } });
        await user.update({ emailIsVerified: true });
        await agent
            .post('/api/auth/login')
            .send({ email, password })
            .expect(200);
        return { agent, user };
    };

    test('Migration 20261210120000 creates all 5 expected performance indexes in pg_indexes', async function () {
        const rows = await db.query(
            `SELECT indexname
            FROM pg_indexes
            WHERE schemaname = 'public'
              AND indexname IN (
                'idx_activities_user_view',
                'idx_activities_updated_at',
                'idx_activities_actor_updated_at',
                'idx_topics_creator_id',
                'idx_groups_creator_id'
              );`,
            { type: db.QueryTypes.SELECT, raw: true }
        );
        const names = rows.map((r) => r.indexname).sort();
        assert.deepEqual(names, [
            'idx_activities_actor_updated_at',
            'idx_activities_updated_at',
            'idx_activities_user_view',
            'idx_groups_creator_id',
            'idx_topics_creator_id'
        ]);
    });

    test('userUnreadActivitiesCount aggregates direct, group-inherited, and revocations without double counting', async function () {
        const { agent: memberAgent, user: member } = await createLoggedInUser('member');
        const { user: author } = await createLoggedInUser('author');
        const partner = await Partner.create({
            website: 'https://partner.example.org',
            redirectUriRegexp: '.*'
        });

        const directTopic = await Topic.create({
            title: 'Perf Direct Topic ' + uuid.v4().slice(0, 6),
            creatorId: author.id,
            visibility: Topic.VISIBILITY.private,
            status: Topic.STATUSES.inProgress,
            padUrl: 'https://pad.test/p/' + uuid.v4(),
            sourcePartnerId: partner.id
        });
        await TopicMemberUser.create({
            topicId: directTopic.id,
            userId: member.id,
            level: TopicMemberUser.LEVELS.read
        });

        const group = await Group.create({
            name: 'Perf Group ' + uuid.v4().slice(0, 6),
            creatorId: author.id,
            visibility: Group.VISIBILITY.private,
            sourcePartnerId: partner.id
        });
        await GroupMemberUser.create({
            groupId: group.id,
            userId: member.id,
            level: GroupMemberUser.LEVELS.read
        });

        const groupTopic = await Topic.create({
            title: 'Perf Group Topic ' + uuid.v4().slice(0, 6),
            creatorId: author.id,
            visibility: Topic.VISIBILITY.private,
            status: Topic.STATUSES.inProgress,
            padUrl: 'https://pad.test/p/' + uuid.v4(),
            sourcePartnerId: partner.id
        });
        await TopicMemberGroup.create({
            topicId: groupTopic.id,
            groupId: group.id,
            level: TopicMemberGroup.LEVELS.read
        });

        // Group topic explicitly revoked via direct TopicMemberUser.level = 'none'
        const revokedTopic = await Topic.create({
            title: 'Perf Revoked Topic ' + uuid.v4().slice(0, 6),
            creatorId: author.id,
            visibility: Topic.VISIBILITY.private,
            status: Topic.STATUSES.inProgress,
            padUrl: 'https://pad.test/p/' + uuid.v4(),
            sourcePartnerId: partner.id
        });
        await TopicMemberGroup.create({
            topicId: revokedTopic.id,
            groupId: group.id,
            level: TopicMemberGroup.LEVELS.read
        });
        await TopicMemberUser.create({
            topicId: revokedTopic.id,
            userId: member.id,
            level: TopicMemberUser.LEVELS.none
        });

        // View feed once to establish clean baseline
        await memberAgent.get('/api/users/self/activities').expect(200);
        const baseline = await memberAgent.get('/api/users/self/activities/unread').expect(200);
        assert.equal(Number(baseline.body.data.count), 0);

        // Emit 1 activity touching both topic AND group (must NOT double count), 1 groupTopic activity, and 1 revokedTopic activity
        await Activity.create({
            id: uuid.v4(),
            actorType: 'User',
            actorId: author.id,
            topicIds: [directTopic.id],
            groupIds: [group.id],
            userIds: [member.id],
            data: { type: 'Update', actor: { type: 'User', id: author.id }, object: { '@type': 'Topic', id: directTopic.id } }
        });
        await Activity.create({
            id: uuid.v4(),
            actorType: 'User',
            actorId: author.id,
            topicIds: [groupTopic.id],
            groupIds: [],
            userIds: [],
            data: { type: 'Create', actor: { type: 'User', id: author.id }, object: { '@type': 'Topic', id: groupTopic.id } }
        });
        await Activity.create({
            id: uuid.v4(),
            actorType: 'User',
            actorId: author.id,
            topicIds: [revokedTopic.id],
            groupIds: [],
            userIds: [],
            data: { type: 'Update', actor: { type: 'User', id: author.id }, object: { '@type': 'Topic', id: revokedTopic.id } }
        });

        const unreadRes = await memberAgent
            .get('/api/users/self/activities/unread')
            .query({ sourcePartnerId: partner.id })
            .expect(200);
        assert.equal(Number(unreadRes.body.data.count), 2, 'Revoked topic activity must be excluded and multi-scope activity counted once');

        // Mark read and add one more activity
        await memberAgent.get('/api/users/self/activities').expect(200);
        const afterView = await memberAgent.get('/api/users/self/activities/unread').expect(200);
        assert.equal(Number(afterView.body.data.count), 0);

        await Activity.create({
            id: uuid.v4(),
            actorType: 'User',
            actorId: author.id,
            topicIds: [directTopic.id],
            groupIds: [],
            userIds: [],
            data: { type: 'Update', actor: { type: 'User', id: author.id }, object: { '@type': 'Topic', id: directTopic.id } }
        });
        const afterNew = await memberAgent.get('/api/users/self/activities/unread').expect(200);
        assert.equal(Number(afterNew.body.data.count), 1);
    });

    test('topic & group unread counts enforce visibility and update across feed views without offset>0 overwrite', async function () {
        const { agent, user } = await createLoggedInUser('tgscope');
        const publicTopic = await Topic.create({
            title: 'Perf Public Topic ' + uuid.v4().slice(0, 6),
            creatorId: user.id,
            visibility: Topic.VISIBILITY.public,
            status: Topic.STATUSES.inProgress,
            padUrl: 'https://pad.test/p/' + uuid.v4()
        });
        const privateTopic = await Topic.create({
            title: 'Perf Private Topic ' + uuid.v4().slice(0, 6),
            creatorId: user.id,
            visibility: Topic.VISIBILITY.private,
            status: Topic.STATUSES.inProgress,
            padUrl: 'https://pad.test/p/' + uuid.v4()
        });
        const publicGroup = await Group.create({
            name: 'Perf Public Group ' + uuid.v4().slice(0, 6),
            creatorId: user.id,
            visibility: Group.VISIBILITY.public
        });
        const privateGroup = await Group.create({
            name: 'Perf Private Group ' + uuid.v4().slice(0, 6),
            creatorId: user.id,
            visibility: Group.VISIBILITY.private
        });

        await TopicMemberUser.create({ topicId: publicTopic.id, userId: user.id, level: TopicMemberUser.LEVELS.admin });
        await TopicMemberUser.create({ topicId: privateTopic.id, userId: user.id, level: TopicMemberUser.LEVELS.admin });
        await GroupMemberUser.create({ groupId: publicGroup.id, userId: user.id, level: GroupMemberUser.LEVELS.admin });
        await GroupMemberUser.create({ groupId: privateGroup.id, userId: user.id, level: GroupMemberUser.LEVELS.admin });

        // Establish initial view
        await agent.get('/api/users/self/activities').expect(200);

        await Activity.create({
            id: uuid.v4(),
            actorType: 'User',
            actorId: user.id,
            topicIds: [publicTopic.id],
            groupIds: [],
            userIds: [user.id],
            data: { type: 'Update', actor: { type: 'User', id: user.id }, object: { '@type': 'Topic', id: publicTopic.id } }
        });
        await Activity.create({
            id: uuid.v4(),
            actorType: 'User',
            actorId: user.id,
            topicIds: [privateTopic.id],
            groupIds: [],
            userIds: [user.id],
            data: { type: 'Update', actor: { type: 'User', id: user.id }, object: { '@type': 'Topic', id: privateTopic.id } }
        });
        await Activity.create({
            id: uuid.v4(),
            actorType: 'User',
            actorId: user.id,
            topicIds: [],
            groupIds: [publicGroup.id],
            userIds: [user.id],
            data: { type: 'Update', actor: { type: 'User', id: user.id }, object: { '@type': 'Group', id: publicGroup.id } }
        });
        await Activity.create({
            id: uuid.v4(),
            actorType: 'User',
            actorId: user.id,
            topicIds: [],
            groupIds: [privateGroup.id],
            userIds: [user.id],
            data: { type: 'Update', actor: { type: 'User', id: user.id }, object: { '@type': 'Group', id: privateGroup.id } }
        });

        // Public unread route returns 0 for private resources and 1 for public resources
        const privTopicPubUnread = await agent.get(`/api/topics/${privateTopic.id}/activities/unread`).expect(200);
        assert.equal(Number(privTopicPubUnread.body.data.count), 0);
        const pubTopicUnread = await agent.get(`/api/topics/${publicTopic.id}/activities/unread`).expect(200);
        assert.equal(Number(pubTopicUnread.body.data.count), 1);

        const privGroupPubUnread = await agent.get(`/api/groups/${privateGroup.id}/activities/unread`).expect(200);
        assert.equal(Number(privGroupPubUnread.body.data.count), 0);
        const pubGroupUnread = await agent.get(`/api/groups/${publicGroup.id}/activities/unread`).expect(200);
        assert.equal(Number(pubGroupUnread.body.data.count), 1);

        // Authorized topic/group unread counts are 1
        const authTopicUnread = await agent.get(`/api/users/self/topics/${privateTopic.id}/activities/unread`).expect(200);
        assert.equal(Number(authTopicUnread.body.data.count), 1);
        const authGroupUnread = await agent.get(`/api/users/self/groups/${privateGroup.id}/activities/unread`).expect(200);
        assert.equal(Number(authGroupUnread.body.data.count), 1);

        // Paginated request (offset=10) MUST NOT clear unread counts
        await agent.get(`/api/users/self/topics/${privateTopic.id}/activities`).query({ offset: 10, limit: 10 }).expect(200);
        const stillUnread = await agent.get(`/api/users/self/topics/${privateTopic.id}/activities/unread`).expect(200);
        assert.equal(Number(stillUnread.body.data.count), 1);

        // Unauthenticated requests get 0
        const unauthUnread = await request(app).get(`/api/topics/${publicTopic.id}/activities/unread`).expect(200);
        assert.equal(Number(unauthUnread.body.data.count), 0);

        // Page 1 topic feed omits sensitive user fields and Topic.description
        const topicFeed = await agent.get(`/api/users/self/topics/${publicTopic.id}/activities`).expect(200);
        const serialized = JSON.stringify(topicFeed.body.data);
        assert.notInclude(serialized, user.email);
        assert.notInclude(serialized, '"password"');
        assert.notInclude(serialized, '"description"');

        const afterTopicRead = await agent.get(`/api/users/self/topics/${publicTopic.id}/activities/unread`).expect(200);
        assert.equal(Number(afterTopicRead.body.data.count), 0);
    });

    test('EXPLAIN verifies idx_activities_user_view and PK index lookups in lateral joins', async function () {
        const userId = uuid.v4();
        const topicId = uuid.v4();
        await db.transaction(async (t) => {
            await db.query('SET LOCAL enable_seqscan = off;', { transaction: t });

            const viewExplain = await db.query(
                `EXPLAIN (FORMAT JSON)
                SELECT va.id, va."updatedAt"
                FROM "Activities" va
                WHERE va."actorType" = 'User'
                    AND va."actorId" = :userId::text
                    AND va.data @> '{"type": "View"}'
                    AND (va.data#>>'{object, @type}') = 'Activity'
                ORDER BY va."updatedAt" DESC
                LIMIT 1;`,
                { replacements: { userId }, type: db.QueryTypes.SELECT, transaction: t, raw: true }
            );
            const viewPlanJson = JSON.stringify(viewExplain);
            assert.include(viewPlanJson, 'idx_activities_user_view');

            const lateralExplain = await db.query(
                `EXPLAIN (FORMAT JSON)
                SELECT t.id, t.title
                FROM "Topics" t
                WHERE t.id = ANY(ARRAY(
                    SELECT x::uuid
                    FROM unnest(ARRAY[:topicId::text]) AS x
                    WHERE x ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                ));`,
                { replacements: { topicId }, type: db.QueryTypes.SELECT, transaction: t, raw: true }
            );
            const lateralPlanJson = JSON.stringify(lateralExplain);
            assert.include(lateralPlanJson, 'Topics_pkey');
            assert.notInclude(lateralPlanJson, 'Seq Scan');
        });

        // Suppress unused warning cleanly via explicit facade verification
        assert.isFunction(cosActivities.viewActivityFeedActivity);
    });
});
