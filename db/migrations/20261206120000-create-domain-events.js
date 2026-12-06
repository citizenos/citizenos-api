'use strict';

/**
 * Create DomainEvents table for the Transactional Outbox pattern
 * (docs/DOMAIN_MODULARIZATION_PLAN.md, Phase 1 Task 3).
 */
module.exports = {
    up: async (queryInterface, Sequelize) => {
        await queryInterface.createTable('DomainEvents', {
            id: {
                type: Sequelize.UUID,
                primaryKey: true,
                allowNull: false,
                defaultValue: Sequelize.UUIDV4
            },
            type: {
                type: Sequelize.STRING(128),
                allowNull: false
            },
            payload: {
                type: Sequelize.JSONB,
                allowNull: false,
                defaultValue: {}
            },
            status: {
                type: Sequelize.STRING(24),
                allowNull: false,
                defaultValue: 'pending'
            },
            attempts: {
                type: Sequelize.INTEGER,
                allowNull: false,
                defaultValue: 0
            },
            lastError: {
                type: Sequelize.TEXT,
                allowNull: true
            },
            processedAt: {
                type: Sequelize.DATE,
                allowNull: true
            },
            createdAt: {
                type: Sequelize.DATE,
                allowNull: false
            },
            updatedAt: {
                type: Sequelize.DATE,
                allowNull: false
            }
        });

        await queryInterface.sequelize.query(
            'CREATE INDEX IF NOT EXISTS idx_domain_events_pending_created_at ON public."DomainEvents" ("createdAt") WHERE status = \'pending\';'
        );
        await queryInterface.sequelize.query(
            'CREATE INDEX IF NOT EXISTS idx_domain_events_type_created_at ON public."DomainEvents" ("type", "createdAt");'
        );
    },

    down: async (queryInterface) => {
        await queryInterface.sequelize.query('DROP INDEX IF EXISTS public.idx_domain_events_type_created_at;');
        await queryInterface.sequelize.query('DROP INDEX IF EXISTS public.idx_domain_events_pending_created_at;');
        await queryInterface.dropTable('DomainEvents');
    }
};
