'use strict';

const { assert } = require('chai');
const uuid = require('uuid');

suite('Vote Results Counting (vote_groups tie-break & userHash deduplication)', function () {
    const app = require('../../app');
    const voteService = app.get('voteService');
    const models = app.get('models');
    const db = models.sequelize;

    const User = models.User;
    const Topic = models.Topic;
    const TopicMemberUser = models.TopicMemberUser;
    const Vote = models.Vote;
    const VoteOption = models.VoteOption;
    const TopicVote = models.TopicVote;

    const createTestUser = async () => {
        const id = uuid.v4();
        return User.create({
            id,
            name: 'Vote Result User ' + id.slice(0, 6),
            email: `voteres_${id}@test.local`,
            password: 'Password123!',
            emailIsVerified: true,
            source: User.SOURCES.citizenos
        });
    };

    const insertVoteListRow = async ({ voteId, userId, optionId, optionGroupId, userHash = null, timestamp }) => {
        await db.query(
            `INSERT INTO "VoteLists" ("voteId", "userId", "optionId", "optionGroupId", "userHash", "createdAt", "updatedAt")
             VALUES (:voteId, :userId, :optionId, :optionGroupId, :userHash, :ts, :ts)`,
            {
                replacements: {
                    voteId,
                    userId,
                    optionId,
                    optionGroupId,
                    userHash,
                    ts: timestamp
                }
            }
        );
    };

    test('counts concurrent soft-auth votes with identical updatedAt and userHash=null and preserves multi-option groups', async function () {
        const [user1, user2] = await Promise.all([createTestUser(), createTestUser()]);

        const topic = await Topic.create({
            title: 'Concurrent Soft Vote Topic',
            creatorId: user1.id,
            visibility: Topic.VISIBILITY.private,
            status: Topic.STATUSES.voting,
            padUrl: 'https://pad.test/p/' + uuid.v4()
        });
        await TopicMemberUser.create({
            topicId: topic.id,
            userId: user1.id,
            level: TopicMemberUser.LEVELS.admin
        });

        const vote = await Vote.create({
            authType: Vote.AUTH_TYPES.soft,
            type: Vote.TYPES.multiple,
            minChoices: 1,
            maxChoices: 2
        });
        await TopicVote.create({ topicId: topic.id, voteId: vote.id });

        const [opt1, opt2] = await Promise.all([
            VoteOption.create({ voteId: vote.id, value: 'Option A' }),
            VoteOption.create({ voteId: vote.id, value: 'Option B' })
        ]);

        const sameTs = new Date('2026-12-06T12:00:00.100Z');
        const plusOneMs = new Date('2026-12-06T12:00:00.101Z');

        // user1 picks both options under one optionGroupId with a 1ms timestamp offset
        await insertVoteListRow({
            voteId: vote.id,
            userId: user1.id,
            optionId: opt1.id,
            optionGroupId: 'grp11111',
            userHash: null,
            timestamp: sameTs
        });
        await insertVoteListRow({
            voteId: vote.id,
            userId: user1.id,
            optionId: opt2.id,
            optionGroupId: 'grp11111',
            userHash: null,
            timestamp: plusOneMs
        });

        // user2 picks opt1 at the exact same timestamp with userHash=null
        await insertVoteListRow({
            voteId: vote.id,
            userId: user2.id,
            optionId: opt1.id,
            optionGroupId: 'grp22222',
            userHash: null,
            timestamp: sameTs
        });

        const results = await voteService.getVoteResults(vote.id, user1.id);
        assert.isAbove(results.length, 0);
        assert.equal(Number(results[0].votersCount), 2);

        const rowOpt1 = results.find((r) => r.optionId === opt1.id);
        const rowOpt2 = results.find((r) => r.optionId === opt2.id);
        assert.isOk(rowOpt1);
        assert.isOk(rowOpt2);
        assert.equal(Number(rowOpt1.voteCount), 2);
        assert.equal(Number(rowOpt2.voteCount), 1);
    });

    test('deduplicates hard-auth votes across two users sharing the same userHash (latest wins)', async function () {
        const [user1, user2] = await Promise.all([createTestUser(), createTestUser()]);

        const topic = await Topic.create({
            title: 'Hard Vote UserHash Dedup Topic',
            creatorId: user1.id,
            visibility: Topic.VISIBILITY.private,
            status: Topic.STATUSES.voting,
            padUrl: 'https://pad.test/p/' + uuid.v4()
        });
        await TopicMemberUser.create({
            topicId: topic.id,
            userId: user1.id,
            level: TopicMemberUser.LEVELS.admin
        });

        const vote = await Vote.create({
            authType: Vote.AUTH_TYPES.hard,
            type: Vote.TYPES.regular
        });
        await TopicVote.create({ topicId: topic.id, voteId: vote.id });

        const [opt1, opt2] = await Promise.all([
            VoteOption.create({ voteId: vote.id, value: 'Yes' }),
            VoteOption.create({ voteId: vote.id, value: 'No' })
        ]);

        const sharedUserHash = 'a'.repeat(64);
        await insertVoteListRow({
            voteId: vote.id,
            userId: user1.id,
            optionId: opt1.id,
            optionGroupId: 'hard1111',
            userHash: sharedUserHash,
            timestamp: new Date('2026-12-06T12:00:00.000Z')
        });
        await insertVoteListRow({
            voteId: vote.id,
            userId: user2.id,
            optionId: opt2.id,
            optionGroupId: 'hard2222',
            userHash: sharedUserHash,
            timestamp: new Date('2026-12-06T12:00:01.000Z')
        });

        const results = await voteService.getVoteResults(vote.id, user2.id);
        assert.equal(results.length, 1);
        assert.equal(Number(results[0].votersCount), 1);
        assert.equal(results[0].optionId, opt2.id);
        assert.equal(String(results[0].voteCount), '1');
    });
});
