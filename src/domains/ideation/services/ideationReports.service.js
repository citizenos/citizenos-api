'use strict';

const DomainError = require('../../../shared/utils/DomainError');

/**
 * Ideation idea report workflows.
 *
 * @param {object} app Express/container application instance
 * @param {object} deps Dependencies from ideationService
 * @param {Function} deps.verifyIdeaInTopic Idea hierarchy lookup helper
 * @returns {object}
 */
module.exports = function createIdeationReportsService (app, { verifyIdeaInTopic }) {
    const models = app.get('models');
    const db = models.sequelize;
    const Report = models.Report;
    const IdeaReport = models.IdeaReport;
    const cosActivities = app.get('cosActivities');
    const emailLib = app.get('email');

    const createIdeaReport = async function ({ topicId, ideationId, ideaId, type, text, userId, ip, methodPath }) {
        const idea = await verifyIdeaInTopic(topicId, ideationId, ideaId);
        if (!idea) {
            throw DomainError.notFound();
        }

        return await db.transaction(async (t) => {
            const report = await Report.create({
                type: type,
                text: text,
                creatorId: userId,
                creatorIp: ip
            }, { transaction: t });

            await IdeaReport.create({
                ideaId: idea.id,
                reportId: report.id
            }, { transaction: t });

            await cosActivities.addActivity(
                report,
                { type: 'User', id: userId, ip: ip },
                null,
                idea,
                methodPath,
                t
            );

            await emailLib.sendIdeaReport(idea.id, report);

            return report;
        });
    };

    return {
        createIdeaReport
    };
};
