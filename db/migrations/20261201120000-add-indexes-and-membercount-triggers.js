'use strict';

const INDEX_STATEMENTS = [
    'CREATE INDEX IF NOT EXISTS idx_group_member_users_group_id ON public."GroupMemberUsers" ("groupId");',
    'CREATE INDEX IF NOT EXISTS idx_topic_votes_vote_id ON public."TopicVotes" ("voteId");',
    'CREATE INDEX IF NOT EXISTS idx_topic_discussions_discussion_id ON public."TopicDiscussions" ("discussionId");',
    'CREATE INDEX IF NOT EXISTS idx_topic_ideations_ideation_id ON public."TopicIdeations" ("ideationId");',
    'CREATE INDEX IF NOT EXISTS idx_topic_invite_users_topic_id ON public."TopicInviteUsers" ("topicId");',
    'CREATE INDEX IF NOT EXISTS idx_topic_invite_users_user_id ON public."TopicInviteUsers" ("userId");',
    'CREATE INDEX IF NOT EXISTS idx_group_invite_users_group_id ON public."GroupInviteUsers" ("groupId");',
    'CREATE INDEX IF NOT EXISTS idx_group_invite_users_user_id ON public."GroupInviteUsers" ("userId");',
    'CREATE INDEX IF NOT EXISTS idx_topic_favourites_user_id ON public."TopicFavourites" ("userId");',
    'DO $$ BEGIN IF to_regclass(\'public."TopicPins"\') IS NOT NULL THEN CREATE INDEX IF NOT EXISTS idx_topic_pins_user_id ON public."TopicPins" ("userId"); END IF; END $$;',
    'CREATE INDEX IF NOT EXISTS idx_group_favourites_user_id ON public."GroupFavourites" ("userId");',
    'CREATE INDEX IF NOT EXISTS idx_token_revocations_expires_at ON public."TokenRevocations" ("expiresAt");',
    'CREATE INDEX IF NOT EXISTS idx_ideas_ideation_status_deleted ON public."Ideas" ("ideationId", "status", "deletedAt");',
    'CREATE INDEX IF NOT EXISTS idx_discussion_comments_comment_id ON public."DiscussionComments" ("commentId");',
    'CREATE INDEX IF NOT EXISTS idx_idea_comments_comment_id ON public."IdeaComments" ("commentId");',
    'CREATE INDEX IF NOT EXISTS idx_vote_options_vote_id ON public."VoteOptions" ("voteId");',
    'CREATE INDEX IF NOT EXISTS idx_topic_events_topic_id ON public."TopicEvents" ("topicId");',
    'CREATE INDEX IF NOT EXISTS idx_votes_pending_reminder ON public."Votes" ("reminderTime") WHERE "reminderSent" IS NULL;',
    'CREATE INDEX IF NOT EXISTS idx_requests_group_topic ON public."Requests" ("groupId", "topicId");'
];

const INDEX_NAMES = [
    'idx_group_member_users_group_id',
    'idx_topic_votes_vote_id',
    'idx_topic_discussions_discussion_id',
    'idx_topic_ideations_ideation_id',
    'idx_topic_invite_users_topic_id',
    'idx_topic_invite_users_user_id',
    'idx_group_invite_users_group_id',
    'idx_group_invite_users_user_id',
    'idx_topic_favourites_user_id',
    'idx_topic_pins_user_id',
    'idx_group_favourites_user_id',
    'idx_token_revocations_expires_at',
    'idx_ideas_ideation_status_deleted',
    'idx_discussion_comments_comment_id',
    'idx_idea_comments_comment_id',
    'idx_vote_options_vote_id',
    'idx_topic_events_topic_id',
    'idx_votes_pending_reminder',
    'idx_requests_group_topic'
];

module.exports = {
    up: async (queryInterface) => {
        for (const statement of INDEX_STATEMENTS) {
            await queryInterface.sequelize.query(statement);
        }

        await queryInterface.sequelize.query(`
            CREATE OR REPLACE FUNCTION public.recalculate_topic_member_count(p_topic_id uuid)
            RETURNS void
            LANGUAGE plpgsql
            AS $$
            BEGIN
                IF p_topic_id IS NULL THEN
                    RETURN;
                END IF;
                UPDATE "Topics" t
                SET "memberCount" = (
                    SELECT COUNT(DISTINCT member_id)::integer
                    FROM (
                        SELECT tmu."userId" AS member_id
                        FROM "TopicMemberUsers" tmu
                        WHERE tmu."topicId" = p_topic_id
                          AND tmu."deletedAt" IS NULL
                        UNION
                        SELECT gmu."userId" AS member_id
                        FROM "TopicMemberGroups" tmg
                        JOIN "GroupMemberUsers" gmu ON gmu."groupId" = tmg."groupId"
                        JOIN "Groups" g ON g.id = tmg."groupId"
                        WHERE tmg."topicId" = p_topic_id
                          AND tmg."deletedAt" IS NULL
                          AND gmu."deletedAt" IS NULL
                          AND g."deletedAt" IS NULL
                    ) members
                )
                WHERE t.id = p_topic_id;
            END;
            $$;
        `);

        await queryInterface.sequelize.query(`
            CREATE OR REPLACE FUNCTION public.trg_sync_topic_member_count_by_topic()
            RETURNS trigger
            LANGUAGE plpgsql
            AS $$
            BEGIN
                IF TG_OP = 'DELETE' THEN
                    PERFORM public.recalculate_topic_member_count(OLD."topicId");
                    RETURN OLD;
                END IF;

                IF TG_OP = 'UPDATE' AND OLD."topicId" IS DISTINCT FROM NEW."topicId" THEN
                    PERFORM public.recalculate_topic_member_count(OLD."topicId");
                END IF;

                PERFORM public.recalculate_topic_member_count(NEW."topicId");
                RETURN NEW;
            END;
            $$;
        `);

        await queryInterface.sequelize.query(`
            CREATE OR REPLACE FUNCTION public.trg_sync_topic_member_count_by_group()
            RETURNS trigger
            LANGUAGE plpgsql
            AS $$
            DECLARE
                v_group_id uuid;
                rec RECORD;
            BEGIN
                IF TG_TABLE_NAME = 'Groups' THEN
                    v_group_id := COALESCE(NEW.id, OLD.id);
                ELSE
                    v_group_id := COALESCE(NEW."groupId", OLD."groupId");
                END IF;

                IF v_group_id IS NULL THEN
                    RETURN COALESCE(NEW, OLD);
                END IF;

                FOR rec IN
                    SELECT DISTINCT "topicId"
                    FROM "TopicMemberGroups"
                    WHERE "groupId" = v_group_id
                      AND "deletedAt" IS NULL
                LOOP
                    PERFORM public.recalculate_topic_member_count(rec."topicId");
                END LOOP;

                RETURN COALESCE(NEW, OLD);
            END;
            $$;
        `);

        await queryInterface.sequelize.query(`
            DROP TRIGGER IF EXISTS trg_topic_member_users_member_count ON public."TopicMemberUsers";
            CREATE TRIGGER trg_topic_member_users_member_count
            AFTER INSERT OR UPDATE OF "deletedAt", "topicId" OR DELETE ON public."TopicMemberUsers"
            FOR EACH ROW
            EXECUTE FUNCTION public.trg_sync_topic_member_count_by_topic();
        `);

        await queryInterface.sequelize.query(`
            DROP TRIGGER IF EXISTS trg_topic_member_groups_member_count ON public."TopicMemberGroups";
            CREATE TRIGGER trg_topic_member_groups_member_count
            AFTER INSERT OR UPDATE OF "deletedAt", "topicId" OR DELETE ON public."TopicMemberGroups"
            FOR EACH ROW
            EXECUTE FUNCTION public.trg_sync_topic_member_count_by_topic();
        `);

        await queryInterface.sequelize.query(`
            DROP TRIGGER IF EXISTS trg_group_member_users_member_count ON public."GroupMemberUsers";
            CREATE TRIGGER trg_group_member_users_member_count
            AFTER INSERT OR UPDATE OF "deletedAt", "groupId" OR DELETE ON public."GroupMemberUsers"
            FOR EACH ROW
            EXECUTE FUNCTION public.trg_sync_topic_member_count_by_group();
        `);

        await queryInterface.sequelize.query(`
            DROP TRIGGER IF EXISTS trg_groups_member_count ON public."Groups";
            CREATE TRIGGER trg_groups_member_count
            AFTER UPDATE OF "deletedAt" OR DELETE ON public."Groups"
            FOR EACH ROW
            EXECUTE FUNCTION public.trg_sync_topic_member_count_by_group();
        `);

        await queryInterface.sequelize.query(`
            UPDATE "Topics" t
            SET "memberCount" = COALESCE(muc.count, 0)
            FROM (
                SELECT t2.id AS "topicId", COUNT(DISTINCT members."memberId")::integer AS count
                FROM "Topics" t2
                LEFT JOIN (
                    SELECT tmu."topicId", tmu."userId" AS "memberId"
                    FROM "TopicMemberUsers" tmu
                    WHERE tmu."deletedAt" IS NULL
                    UNION
                    SELECT tmg."topicId", gmu."userId" AS "memberId"
                    FROM "TopicMemberGroups" tmg
                    JOIN "GroupMemberUsers" gmu ON gmu."groupId" = tmg."groupId"
                    JOIN "Groups" g ON g.id = tmg."groupId"
                    WHERE tmg."deletedAt" IS NULL
                      AND gmu."deletedAt" IS NULL
                      AND g."deletedAt" IS NULL
                ) members ON members."topicId" = t2.id
                GROUP BY t2.id
            ) muc
            WHERE t.id = muc."topicId";
        `);
    },

    down: async (queryInterface) => {
        await queryInterface.sequelize.query('DROP TRIGGER IF EXISTS trg_groups_member_count ON public."Groups";');
        await queryInterface.sequelize.query('DROP TRIGGER IF EXISTS trg_group_member_users_member_count ON public."GroupMemberUsers";');
        await queryInterface.sequelize.query('DROP TRIGGER IF EXISTS trg_topic_member_groups_member_count ON public."TopicMemberGroups";');
        await queryInterface.sequelize.query('DROP TRIGGER IF EXISTS trg_topic_member_users_member_count ON public."TopicMemberUsers";');

        await queryInterface.sequelize.query('DROP FUNCTION IF EXISTS public.trg_sync_topic_member_count_by_group();');
        await queryInterface.sequelize.query('DROP FUNCTION IF EXISTS public.trg_sync_topic_member_count_by_topic();');
        await queryInterface.sequelize.query('DROP FUNCTION IF EXISTS public.recalculate_topic_member_count(uuid);');

        for (const indexName of INDEX_NAMES) {
            await queryInterface.sequelize.query(`DROP INDEX IF EXISTS public.${indexName};`);
        }
    }
};
