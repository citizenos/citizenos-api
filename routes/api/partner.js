'use strict';

module.exports = function (app) {
    const partnerService = app.get('partnerService');
    const topicService = app.get('topicService');

    /**
     * Get Partner info
     */
    app.get('/api/partners/:partnerId', async function (req, res, next) {
        try {
            const partner = await partnerService.getPartnerById(req.params.partnerId);
            if (!partner) {
                return res.notFound();
            }

            return res.ok(partner.toJSON());
        } catch (err) {
            return next(err);
        }
    });

    /**
     * Get Partner Topic mapping
     *
     * Enables Partner to map its object id to CitizenOS topic
     */
    app.get('/api/partners/:partnerId/topics/:sourcePartnerObjectId', async function (req, res, next) {
        try {
            const mapping = await topicService.findByPartnerObjectId(req.params.partnerId, req.params.sourcePartnerObjectId);
            if (!mapping) {
                return res.notFound();
            }

            return res.ok(mapping);
        } catch (err) {
            return next(err);
        }
    });
};
