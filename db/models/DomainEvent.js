'use strict';

/**
 * DomainEvent (Transactional Outbox)
 *
 * Stores domain events emitted inside database transactions for reliable post-commit
 * dispatching and background worker retries.
 *
 * @param {object} sequelize Sequelize instance
 * @param {object} DataTypes Sequelize DataTypes
 * @returns {object} Sequelize model
 */
module.exports = function (sequelize, DataTypes) {
    const STATUSES = {
        pending: 'pending',
        processed: 'processed',
        failed: 'failed'
    };

    const DomainEvent = sequelize.define(
        'DomainEvent',
        {
            id: {
                type: DataTypes.UUID,
                primaryKey: true,
                allowNull: false,
                defaultValue: DataTypes.UUIDV4
            },
            type: {
                type: DataTypes.STRING(128),
                allowNull: false
            },
            payload: {
                type: DataTypes.JSONB,
                allowNull: false,
                defaultValue: {}
            },
            status: {
                type: DataTypes.STRING(24),
                allowNull: false,
                defaultValue: STATUSES.pending
            },
            attempts: {
                type: DataTypes.INTEGER,
                allowNull: false,
                defaultValue: 0
            },
            lastError: {
                type: DataTypes.TEXT,
                allowNull: true
            },
            processedAt: {
                type: DataTypes.DATE,
                allowNull: true
            }
        },
        {
            tableName: 'DomainEvents',
            timestamps: true,
            paranoid: false
        }
    );

    DomainEvent.STATUSES = STATUSES;

    return DomainEvent;
};
