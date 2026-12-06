'use strict';

/**
 * Partner lookup workflows within the identity domain.
 *
 * @param {object} app Express/container application instance
 * @returns {object}
 */
module.exports = function createPartnerService (app) {
    const models = app.get('models');
    const Partner = models.Partner;

    const getPartnerById = async function (partnerId) {
        return await Partner.findOne({
            where: {
                id: partnerId
            }
        });
    };

    return {
        getPartnerById
    };
};
