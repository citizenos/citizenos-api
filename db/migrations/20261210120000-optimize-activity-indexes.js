'use strict';

/**
 * Add performance indexes for Activity feed and unread count queries:
 * - idx_activities_user_view: instant O(1) lookup for a user's last Activity View marker
 * - idx_activities_updated_at: time-range ordering / cutoff scans on Activities
 * - idx_activities_actor_updated_at: actor activities and recent edit checks
 * - idx_topics_creator_id / idx_groups_creator_id: fast creator scope resolution
 */
module.exports = {
    up: async (queryInterface) => {
        await queryInterface.sequelize.query(`
            CREATE INDEX IF NOT EXISTS idx_activities_user_view
                ON public."Activities" ("actorId", "updatedAt" DESC)
                WHERE "actorType" = 'User'
                  AND data @> '{"type": "View"}'
                  AND (data #>> '{object, @type}') = 'Activity';
        `);
        await queryInterface.sequelize.query(`
            CREATE INDEX IF NOT EXISTS idx_activities_updated_at
                ON public."Activities" ("updatedAt" DESC);
        `);
        await queryInterface.sequelize.query(`
            CREATE INDEX IF NOT EXISTS idx_activities_actor_updated_at
                ON public."Activities" ("actorType", "actorId", "updatedAt" DESC);
        `);
        await queryInterface.sequelize.query(`
            CREATE INDEX IF NOT EXISTS idx_topics_creator_id
                ON public."Topics" ("creatorId");
        `);
        await queryInterface.sequelize.query(`
            CREATE INDEX IF NOT EXISTS idx_groups_creator_id
                ON public."Groups" ("creatorId");
        `);
    },

    down: async (queryInterface) => {
        await queryInterface.sequelize.query('DROP INDEX IF EXISTS public.idx_groups_creator_id;');
        await queryInterface.sequelize.query('DROP INDEX IF EXISTS public.idx_topics_creator_id;');
        await queryInterface.sequelize.query('DROP INDEX IF EXISTS public.idx_activities_actor_updated_at;');
        await queryInterface.sequelize.query('DROP INDEX IF EXISTS public.idx_activities_updated_at;');
        await queryInterface.sequelize.query('DROP INDEX IF EXISTS public.idx_activities_user_view;');
    }
};
