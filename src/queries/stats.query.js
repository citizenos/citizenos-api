'use strict';

/**
 * Read-only platform statistics query.
 *
 * @param {object} app Express/container application instance
 * @returns {object}
 */
module.exports = function createStatsQuery (app) {
    const db = app.get('models').sequelize;

    const getPlatformStats = async function () {
        // Raw SQL: aggregates platform-wide entity counts across domains
        const [results] = await db.query(
            `
            SELECT
            (
                SELECT COUNT(*) FROM "Topics" WHERE title IS NOT NULL
            ) AS "topicsCreated",
            (
                SELECT COUNT(*) FROM "VoteLists"
            ) AS "votesCast",
            (
                SELECT COUNT(*) FROM "Ideas"
            ) AS "ideasProposed",
            (
                SELECT COUNT(*) FROM "Groups"
            ) AS "groupsCreated",
            (
                SELECT COUNT(*) FROM "Users"
            ) AS "usersCreated"
            ; `,
            {
                type: db.QueryTypes.SELECT,
                raw: true,
                nest: true
            }
        );

        return results;
    };

    return {
        getPlatformStats
    };
};
