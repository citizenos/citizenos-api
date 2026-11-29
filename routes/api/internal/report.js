'use strict';

/**
 * Endpoint to log csp-reports
 */

module.exports = function (app) {
    const logger = app.get('logger');
    const rateLimiter = app.get('rateLimiter');

    app.post('/api/internal/report', rateLimiter(30), function (req, res) {

        const cspReport = req.body['csp-report'];
        const safeHeaders = {
            'user-agent': req.headers['user-agent'],
            'referer': req.headers['referer'],
            'content-type': req.headers['content-type']
        };

        if (cspReport) {
            // Extra long one liner with useful info so that we can do easier parsing and alerting
            logger.error(
                'CSP report:',
                JSON.stringify(cspReport),
                'Headers:',
                JSON.stringify(safeHeaders)
            );
        } else {
            logger.error('CSP report endpoint called with invalid payload', req.body, safeHeaders);
        }

        return res.ok();
    });
};
