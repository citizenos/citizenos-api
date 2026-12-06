'use strict';

const { assert } = require('chai');
const uuid = require('uuid');

suite('Access Domain (src/domains/access)', function () {
    const app = require('../../app');
    const accessService = app.get('accessService');
    const models = app.get('models');

    const User = models.User;
    const Topic = models.Topic;
    const TopicMemberUser = models.TopicMemberUser;
    const TopicMemberGroup = models.TopicMemberGroup;
    const Group = models.Group;
    const GroupMemberUser = models.GroupMemberUser;
    const Moderator = models.Moderator;
    const Partner = models.Partner;

    const createTestUser = async (overrides = {}) => {
        const id = uuid.v4();
        return User.create(Object.assign({
            id,
            name: 'Access User ' + id.slice(0, 6),
            email: `access_${id}@test.local`,
            password: 'Password123!',
            emailIsVerified: true,
            source: User.SOURCES.citizenos
        }, overrides));
    };

    const createTestTopic = async (creatorId, overrides = {}) => {
        return Topic.create(Object.assign({
            title: 'Access Topic ' + uuid.v4().slice(0, 6),
            creatorId,
            visibility: Topic.VISIBILITY.private,
            status: Topic.STATUSES.inProgress,
            padUrl: 'https://pad.test/p/' + uuid.v4()
        }, overrides));
    };

    test('accessService and permissionsService point to the same facade', function () {
        assert.isObject(accessService);
        assert.strictEqual(app.get('permissionsService'), accessService);
    });

    suite('getInternalTopicPermission', function () {
        test('handles public non-draft, public draft, private statuses, direct and group members', async function () {
            const owner = await createTestUser();
            const editor = await createTestUser();
            const groupMember = await createTestUser();
            const outsider = await createTestUser();

            const group = await Group.create({
                name: 'Access Group ' + uuid.v4().slice(0, 6),
                creatorId: owner.id,
                visibility: Group.VISIBILITY.private
            });
            await GroupMemberUser.create({
                groupId: group.id,
                userId: groupMember.id,
                level: GroupMemberUser.LEVELS.read
            });

            const pubInProgress = await createTestTopic(owner.id, {
                visibility: Topic.VISIBILITY.public,
                status: Topic.STATUSES.inProgress
            });
            assert.equal((await accessService.getInternalTopicPermission(pubInProgress.id, null)).level, TopicMemberUser.LEVELS.read);
            assert.equal((await accessService.getInternalTopicPermission(pubInProgress.id, outsider.id)).level, TopicMemberUser.LEVELS.read);

            const pubDraft = await createTestTopic(owner.id, {
                visibility: Topic.VISIBILITY.public,
                status: Topic.STATUSES.draft
            });
            await TopicMemberUser.create({ topicId: pubDraft.id, userId: owner.id, level: TopicMemberUser.LEVELS.admin });
            assert.equal((await accessService.getInternalTopicPermission(pubDraft.id, null)).level, TopicMemberUser.LEVELS.none);
            assert.equal((await accessService.getInternalTopicPermission(pubDraft.id, outsider.id)).level, TopicMemberUser.LEVELS.none);
            assert.equal((await accessService.getInternalTopicPermission(pubDraft.id, owner.id)).level, TopicMemberUser.LEVELS.admin);

            const privInProgress = await createTestTopic(owner.id, {
                visibility: Topic.VISIBILITY.private,
                status: Topic.STATUSES.inProgress
            });
            await TopicMemberUser.create({ topicId: privInProgress.id, userId: editor.id, level: TopicMemberUser.LEVELS.edit });
            await TopicMemberGroup.create({ topicId: privInProgress.id, groupId: group.id, level: TopicMemberGroup.LEVELS.admin });

            assert.equal((await accessService.getInternalTopicPermission(privInProgress.id, editor.id)).level, TopicMemberUser.LEVELS.edit);
            assert.equal((await accessService.getInternalTopicPermission(privInProgress.id, groupMember.id)).level, TopicMemberUser.LEVELS.admin);
            assert.equal((await accessService.getInternalTopicPermission(privInProgress.id, outsider.id)).level, TopicMemberUser.LEVELS.none);
            assert.equal((await accessService.getInternalTopicPermission(privInProgress.id, null)).level, TopicMemberUser.LEVELS.none);

            const privVoting = await createTestTopic(owner.id, {
                visibility: Topic.VISIBILITY.private,
                status: Topic.STATUSES.voting
            });
            await TopicMemberUser.create({ topicId: privVoting.id, userId: owner.id, level: TopicMemberUser.LEVELS.admin });
            assert.equal((await accessService.getInternalTopicPermission(privVoting.id, owner.id)).level, TopicMemberUser.LEVELS.read);
            assert.equal((await accessService.getInternalTopicPermission(privVoting.id, outsider.id)).level, TopicMemberUser.LEVELS.none);

            const privClosed = await createTestTopic(owner.id, {
                visibility: Topic.VISIBILITY.private,
                status: Topic.STATUSES.closed
            });
            await TopicMemberUser.create({ topicId: privClosed.id, userId: owner.id, level: TopicMemberUser.LEVELS.admin });
            assert.equal((await accessService.getInternalTopicPermission(privClosed.id, owner.id)).level, TopicMemberUser.LEVELS.read);

            assert.equal((await accessService.getInternalTopicPermission(uuid.v4(), owner.id)).level, TopicMemberUser.LEVELS.none);
        });
    });

    suite('getEffectiveTopicMembers', function () {
        test('resolves direct vs group priority, levelMin, requireEmail, and soft deletes', async function () {
            const owner = await createTestUser({ name: 'Alpha Owner' });
            const directReadAlsoInAdminGroup = await createTestUser({ name: 'Beta DirectRead' });
            const groupEditNoEmail = await createTestUser({ name: 'Gamma NoEmail', email: null });
            const deletedGroupMember = await createTestUser({ name: 'Delta DeletedGroup' });

            const topic = await createTestTopic(owner.id);
            const activeGroup = await Group.create({
                name: 'Active Group',
                creatorId: owner.id,
                visibility: Group.VISIBILITY.private
            });
            const deletedGroup = await Group.create({
                name: 'Deleted Group',
                creatorId: owner.id,
                visibility: Group.VISIBILITY.private
            });

            await TopicMemberUser.create({ topicId: topic.id, userId: owner.id, level: TopicMemberUser.LEVELS.admin });
            await TopicMemberUser.create({ topicId: topic.id, userId: directReadAlsoInAdminGroup.id, level: TopicMemberUser.LEVELS.read });

            await TopicMemberGroup.create({ topicId: topic.id, groupId: activeGroup.id, level: TopicMemberGroup.LEVELS.admin });
            await GroupMemberUser.create({ groupId: activeGroup.id, userId: directReadAlsoInAdminGroup.id, level: GroupMemberUser.LEVELS.read });
            await GroupMemberUser.create({ groupId: activeGroup.id, userId: groupEditNoEmail.id, level: GroupMemberUser.LEVELS.read });

            await TopicMemberGroup.create({ topicId: topic.id, groupId: deletedGroup.id, level: TopicMemberGroup.LEVELS.admin });
            await GroupMemberUser.create({ groupId: deletedGroup.id, userId: deletedGroupMember.id, level: GroupMemberUser.LEVELS.read });
            await deletedGroup.destroy();

            const allMembers = await accessService.getEffectiveTopicMembers(topic.id);
            assert.deepEqual(
                allMembers.map((m) => m.id),
                [owner.id, directReadAlsoInAdminGroup.id, groupEditNoEmail.id]
            );

            // Direct `read` has priority 1 over group `admin` (priority 2), so levelMin=edit excludes directReadAlsoInAdminGroup
            const editMembers = await accessService.getEffectiveTopicMembers(topic.id, {
                levelMin: TopicMemberUser.LEVELS.edit
            });
            assert.deepEqual(
                editMembers.map((m) => m.id),
                [owner.id, groupEditNoEmail.id]
            );

            const emailMembers = await accessService.getEffectiveTopicMembers(topic.id, {
                levelMin: TopicMemberUser.LEVELS.edit,
                requireEmail: true
            });
            assert.deepEqual(
                emailMembers.map((m) => m.id),
                [owner.id]
            );
        });
    });

    suite('getEffectiveGroupMembers', function () {
        test('filters by levelMin and excludes soft-deleted members', async function () {
            const admin = await createTestUser();
            const reader = await createTestUser();
            const removed = await createTestUser();

            const group = await Group.create({
                name: 'Member Filter Group',
                creatorId: admin.id,
                visibility: Group.VISIBILITY.private
            });

            await GroupMemberUser.create({ groupId: group.id, userId: admin.id, level: GroupMemberUser.LEVELS.admin });
            await GroupMemberUser.create({ groupId: group.id, userId: reader.id, level: GroupMemberUser.LEVELS.read });
            const removedMembership = await GroupMemberUser.create({ groupId: group.id, userId: removed.id, level: GroupMemberUser.LEVELS.admin });
            await removedMembership.destroy();

            const adminsOnly = await accessService.getEffectiveGroupMembers(group.id, {
                levelMin: GroupMemberUser.LEVELS.admin
            });
            assert.deepEqual(adminsOnly.map((m) => m.id), [admin.id]);

            const allActive = await accessService.getEffectiveGroupMembers(group.id, {
                levelMin: GroupMemberUser.LEVELS.read
            });
            assert.sameMembers(allActive.map((m) => m.id), [admin.id, reader.id]);
        });
    });

    suite('getModerators', function () {
        test('returns global and matching partner moderators while excluding soft-deleted and null emails', async function () {
            const globalModUser = await createTestUser();
            const partnerModUser = await createTestUser();
            const otherPartnerModUser = await createTestUser();
            const deletedModUser = await createTestUser();
            const noEmailModUser = await createTestUser({ email: null });

            const partner1 = await Partner.create({
                website: 'https://partner1.test',
                redirectUriRegexp: '^https://partner1\\.test/.*'
            });
            const partner2 = await Partner.create({
                website: 'https://partner2.test',
                redirectUriRegexp: '^https://partner2\\.test/.*'
            });

            await Moderator.create({ userId: globalModUser.id, partnerId: null });
            await Moderator.create({ userId: partnerModUser.id, partnerId: partner1.id });
            await Moderator.create({ userId: otherPartnerModUser.id, partnerId: partner2.id });
            await Moderator.create({ userId: noEmailModUser.id, partnerId: null });
            const deletedMod = await Moderator.create({ userId: deletedModUser.id, partnerId: null });
            await deletedMod.destroy();

            const globalMods = await accessService.getModerators(null);
            const globalIds = globalMods.map((m) => m.id);
            assert.include(globalIds, globalModUser.id);
            assert.notInclude(globalIds, partnerModUser.id);
            assert.notInclude(globalIds, otherPartnerModUser.id);
            assert.notInclude(globalIds, deletedModUser.id);
            assert.notInclude(globalIds, noEmailModUser.id);

            const partner1Mods = await accessService.getModerators(partner1.id);
            const partner1Ids = partner1Mods.map((m) => m.id);
            assert.include(partner1Ids, globalModUser.id);
            assert.include(partner1Ids, partnerModUser.id);
            assert.notInclude(partner1Ids, otherPartnerModUser.id);
            assert.notInclude(partner1Ids, deletedModUser.id);
        });
    });

    suite('getTopicMemberUserIds and getGroupMemberUserIds', function () {
        test('returns empty array for empty input and deduplicates member IDs', async function () {
            assert.deepEqual(await accessService.getTopicMemberUserIds([]), []);
            assert.deepEqual(await accessService.getTopicMemberUserIds(null), []);
            assert.deepEqual(await accessService.getGroupMemberUserIds([]), []);
            assert.deepEqual(await accessService.getGroupMemberUserIds(undefined), []);

            const userA = await createTestUser();
            const userB = await createTestUser();
            const topic1 = await createTestTopic(userA.id);
            const topic2 = await createTestTopic(userA.id);
            const group = await Group.create({
                name: 'Dedup Group',
                creatorId: userA.id,
                visibility: Group.VISIBILITY.private
            });

            await TopicMemberUser.create({ topicId: topic1.id, userId: userA.id, level: TopicMemberUser.LEVELS.admin });
            await TopicMemberUser.create({ topicId: topic2.id, userId: userA.id, level: TopicMemberUser.LEVELS.admin });
            await GroupMemberUser.create({ groupId: group.id, userId: userA.id, level: GroupMemberUser.LEVELS.admin });
            await GroupMemberUser.create({ groupId: group.id, userId: userB.id, level: GroupMemberUser.LEVELS.read });
            await TopicMemberGroup.create({ topicId: topic1.id, groupId: group.id, level: TopicMemberGroup.LEVELS.read });

            const topicMemberIds = await accessService.getTopicMemberUserIds([topic1.id, topic2.id]);
            assert.equal(topicMemberIds.length, 2);
            assert.sameMembers(topicMemberIds, [userA.id, userB.id]);

            const groupMemberIds = await accessService.getGroupMemberUserIds([group.id]);
            assert.equal(groupMemberIds.length, 2);
            assert.sameMembers(groupMemberIds, [userA.id, userB.id]);
        });
    });

    suite('buildUserTopicAccessFilter', function () {
        test('builds anonymous, authenticated, and rejects invalid SQL aliases', function () {
            const anon = accessService.buildUserTopicAccessFilter('t', null);
            assert.equal(anon.join, '');
            assert.include(anon.where, `t.visibility = '${Topic.VISIBILITY.public}'`);

            const userId = uuid.v4();
            const auth = accessService.buildUserTopicAccessFilter('topics_alias', userId);
            assert.include(auth.join, 'topics_alias.id');
            assert.include(auth.join, userId);
            assert.include(auth.where, `> 'none'`);

            assert.throws(() => accessService.buildUserTopicAccessFilter('t; DROP TABLE "Users"', userId), /Invalid topicAlias/);
            assert.throws(() => accessService.buildUserTopicAccessFilter('', userId), /Invalid topicAlias/);
            assert.throws(() => accessService.buildUserTopicAccessFilter(123, userId), /Invalid topicAlias/);
        });
    });
});
