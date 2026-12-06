'use strict';

/**
 * VoteOptions.ideaId -> Ideas.id: deleting an Idea must not cascade-delete the VoteOption.
 * VoteOption.value keeps the option text, so the link can safely be nulled instead.
 * (docs/DOMAIN_MODULARIZATION_PLAN.md, Faas 0: decouple votes from ideation)
 */
const recreateConstraint = async (queryInterface, onDelete) => {
    await queryInterface.sequelize.query('ALTER TABLE public."VoteOptions" DROP CONSTRAINT IF EXISTS "VoteOptions_ideaId_fkey";');
    await queryInterface.sequelize.query(
        `ALTER TABLE public."VoteOptions"
            ADD CONSTRAINT "VoteOptions_ideaId_fkey" FOREIGN KEY ("ideaId")
            REFERENCES public."Ideas"(id) ON UPDATE CASCADE ON DELETE ${onDelete};`
    );
};

module.exports = {
    up: async (queryInterface) => {
        await recreateConstraint(queryInterface, 'SET NULL');
    },

    down: async (queryInterface) => {
        await recreateConstraint(queryInterface, 'CASCADE');
    }
};
