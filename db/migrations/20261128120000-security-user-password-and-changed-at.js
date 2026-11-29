'use strict';

module.exports = {
    up: async (queryInterface, Sequelize) => {
        const table = await queryInterface.describeTable('Users');

        await queryInterface.changeColumn('Users', 'password', {
            type: Sequelize.STRING(255),
            allowNull: true
        });

        if (!table.passwordChangedAt) {
            await queryInterface.addColumn('Users', 'passwordChangedAt', {
                type: Sequelize.DATE,
                allowNull: true
            });
        }
    },

    down: async (queryInterface, Sequelize) => {
        const table = await queryInterface.describeTable('Users');

        if (table.passwordChangedAt) {
            await queryInterface.removeColumn('Users', 'passwordChangedAt');
        }

        await queryInterface.changeColumn('Users', 'password', {
            type: Sequelize.STRING(64),
            allowNull: true
        });
    }
};
