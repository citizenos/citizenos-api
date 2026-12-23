'use strict';

const DomainError = require('../../../shared/utils/DomainError');

/**
 * Topic report and moderation workflows.
 *
 * @param {object} app Express/container application instance
 * @param {object} deps Dependencies from topicService
 * @param {Function} deps.getById Topic lookup helper
 * @returns {object}
 */
module.exports = function createTopicReportsService (app, { getById }) {
    const models = app.get('models');
    const db = models.sequelize;
    const TopicReport = models.TopicReport;
    const emailLib = app.get('email');

    const createTopicReport = async function ({ topicId, type, text, creatorId, creatorIp }) {
        const activeReportsCount = await TopicReport.count({
            where: {
                topicId: topicId,
                resolvedById: null
            }
        });

        if (activeReportsCount) {
            throw DomainError.badRequest(
                'Topic has already been reported. Only one active report is allowed at the time to avoid overloading the moderators',
                1
            );
        }

        return await db.transaction(async function (t) {
            const topicReport = await TopicReport.create(
                {
                    topicId: topicId,
                    type: type,
                    text: text,
                    creatorId: creatorId,
                    creatorIp: creatorIp
                },
                {
                    transaction: t
                }
            );

            await emailLib.sendTopicReport(topicReport);

            return topicReport;
        });
    };

    const readTopicReport = async function ({ topicId, reportId }) {
        // Raw SQL: joins TopicReports with Topics using nested alias mapping
        const topicReports = await db.query(
            `
                SELECT
                    tr."id",
                    tr."type",
                    tr."text",
                    tr."createdAt",
                    tr."creatorId" as "creator.id",
                    tr."moderatedById" as "moderator.id",
                    tr."moderatedReasonText",
                    tr."moderatedReasonType",
                    tr."moderatedAt",
                    t."id" as "topic.id",
                    t."title" as "topic.title",
                    t."description" as "topic.description",
                    t."updatedAt" as "topic.updatedAt"
                FROM "TopicReports" tr
                LEFT JOIN "Topics" t ON (t.id = tr."topicId")
                WHERE tr.id = :id
                AND t.id = :topicId
                AND tr."deletedAt" IS NULL
            ;`,
            {
                replacements: {
                    topicId: topicId,
                    id: reportId
                },
                type: db.QueryTypes.SELECT,
                raw: true,
                nest: true
            }
        );

        const topicReport = topicReports[0];

        if (!topicReport) {
            throw DomainError.notFound();
        }

        return topicReport;
    };

    const moderateTopicReport = async function ({ topicId, reportId, moderatedById, type, text }) {
        const topic = await getById(topicId);

        const topicReportRead = await TopicReport.findOne({
            where: {
                id: reportId,
                topicId: topicId
            }
        });

        if (!topic || !topicReportRead) {
            throw DomainError.notFound();
        }

        if (topicReportRead.resolvedById) {
            throw DomainError.badRequest('Report has become invalid cause the report has been already resolved', 11);
        }

        if (topicReportRead.moderatedById) {
            throw DomainError.badRequest('Report has become invalid cause the report has been already moderated', 12);
        }

        return await db.transaction(async function (t) {
            topicReportRead.moderatedById = moderatedById;
            topicReportRead.moderatedAt = db.fn('NOW');
            topicReportRead.moderatedReasonType = type || '';
            topicReportRead.moderatedReasonText = text || '';
            const topicReportSaved = await topicReportRead.save({
                transaction: t,
                returning: true
            });

            await emailLib.sendTopicReportModerate(Object.assign(
                {},
                topicReportSaved.toJSON(),
                {
                    topic: topic
                }
            ));

            return topicReportSaved;
        });
    };

    const reviewTopicReport = async function ({ topicId, reportId, text }) {
        if (!text || text.length < 10 || text.length > 4000) {
            throw DomainError.badRequest(null, 1, { text: 'Parameter "text" has to be between 10 and 4000 characters' });
        }

        const topicReport = await TopicReport.findOne({
            where: {
                topicId: topicId,
                id: reportId
            }
        });

        if (!topicReport) {
            throw DomainError.notFound('Topic report not found');
        }

        if (!topicReport.moderatedReasonType || topicReport.resolvedAt) {
            throw DomainError.badRequest('Topic report is not pending review');
        }

        await emailLib.sendTopicReportReview(topicReport, text);
    };

    const resolveTopicReport = async function ({ topicId, reportId, resolvedById }) {
        const topicReport = await TopicReport.update(
            {
                resolvedById: resolvedById,
                resolvedAt: db.fn('NOW')
            },
            {
                where: {
                    topicId: topicId,
                    id: reportId
                },
                returning: true
            }
        );

        await emailLib.sendTopicReportResolve(topicReport[1][0]);
    };

    return {
        createTopicReport,
        readTopicReport,
        moderateTopicReport,
        reviewTopicReport,
        resolveTopicReport
    };
};
