'use strict';

const { injectReplacements } = require('sequelize/lib/utils/sql');
const DomainError = require('../../shared/utils/DomainError');

/**
 * CommentTargetAdapter implementation for the `ideation` domain (Idea targets).
 *
 * @param {object} app Express/container application instance
 * @returns {object}
 */
module.exports = function createIdeaCommentTargetAdapter (app) {
    const models = app.get('models');
    const db = models.sequelize;
    const emailLib = app.get('email');

    const Idea = models.Idea;
    const Ideation = models.Ideation;
    const Topic = models.Topic;
    const IdeaComment = models.IdeaComment;

    const buildParentInclude = (parentRef = {}, paranoidParent = false) => ({
        model: Idea,
        where: { id: parentRef.ideaId },
        required: true,
        ...(paranoidParent ? { paranoid: false } : {}),
        include: [{
            model: Ideation,
            where: { id: parentRef.ideationId },
            required: true,
            ...(paranoidParent ? { paranoid: false } : {}),
            include: [{
                model: Topic,
                where: { id: parentRef.topicId },
                required: true,
                ...(paranoidParent ? { paranoid: false } : {})
            }]
        }]
    });

    const verifyTargetForCreate = async (parentRef = {}) => {
        const parentInstance = await Idea.findOne({
            where: {
                id: parentRef.ideaId
            },
            include: [{
                model: Ideation,
                where: { id: parentRef.ideationId },
                required: true,
                include: [{
                    model: Topic,
                    where: { id: parentRef.topicId },
                    required: true
                }]
            }]
        });

        if (!parentInstance) {
            throw DomainError.notFound();
        }

        const ideation = parentInstance.Ideation;
        if (ideation && (ideation.disableReplies || ideation.allowAnonymous)) {
            throw DomainError.forbidden('Replies are disabled for this ideation', 40300);
        }

        if (parentInstance.deadline && new Date(parentInstance.deadline) < new Date()) {
            throw DomainError.forbidden();
        }

        return { parentInstance };
    };

    const verifyTargetForList = async (parentRef = {}) => {
        const idea = await Idea.findOne({
            where: { id: parentRef.ideaId },
            include: [{
                model: Ideation,
                where: { id: parentRef.ideationId },
                required: true,
                include: [{
                    model: Topic,
                    where: { id: parentRef.topicId },
                    required: true
                }]
            }],
            attributes: ['id']
        });

        if (!idea) {
            throw DomainError.notFound();
        }
    };

    const linkCommentToTarget = async (commentId, parentRef = {}, transaction) => {
        await IdeaComment.create({
            commentId,
            ideaId: parentRef.ideaId
        }, { transaction });
    };

    const buildListSql = ({ where, orderByComments, parentRef, filteredTypes, safeLimit, safeOffset, userId }) => {
        const tableName = IdeaComment.tableName;
        const selectSql = injectReplacements(`
            SELECT ct.id, ct.type, ct.parent, ct.subject, ct.text, jm."ideaId" AS "ideaId", ct.edits, ct.creator, ct."deletedBy", ct."deletedReasonType", ct."deletedReasonText", ct.report, ct.votes, ct."createdAt", ct."updatedAt", ct."deletedAt", ct.replies::jsonb
            FROM "${tableName}" jm
            JOIN "Comments" c ON c.id = jm."commentId" AND c.id = c."parentId"
            JOIN pg_temp.getCommentTree(jm."commentId") ct ON ct.id = ct.id
            WHERE jm."ideaId" = :parentId
            ${where}
            ORDER BY ${orderByComments}
            LIMIT :limit OFFSET :offset
        `, db.dialect, {
            types: filteredTypes,
            parentId: parentRef.ideaId,
            limit: safeLimit,
            offset: safeOffset,
            userId
        });

        const countSql = `
            SELECT c.type, COUNT(c.type)
            FROM "${tableName}" jm
            JOIN "Comments" c ON jm."commentId" = c.id
            WHERE jm."ideaId" = :parentId
            GROUP BY c.type;
        `;

        return {
            selectSql,
            countSql,
            countReplacements: { parentId: parentRef.ideaId }
        };
    };

    const buildVoteCountSql = (parentRef, commentId, userId) => {
        const tableName = IdeaComment.tableName;
        const tcSelect = `
            SELECT dc."commentId", COALESCE(cvu.count, 0) as "up.count", COALESCE(cvd.count, 0) as "down.count"
            FROM "${tableName}" dc
            LEFT JOIN ( SELECT "commentId", COUNT(value) as count FROM "CommentVotes" WHERE "commentId" = :commentId AND value > 0 GROUP BY "commentId") cvu ON dc."commentId" = cvu."commentId"
            LEFT JOIN ( SELECT "commentId", COUNT(value) as count FROM "CommentVotes" WHERE "commentId" = :commentId AND value < 0 GROUP BY "commentId") cvd ON dc."commentId" = cvd."commentId"
            WHERE dc."ideaId" = :parentId AND dc."commentId" = :commentId
            GROUP BY dc."commentId", cvu.count, cvd.count
        `;

        return {
            tcSelect,
            replacements: { parentId: parentRef.ideaId, commentId, userId }
        };
    };

    const getModerateInclude = () => [];

    const resolveActivityTarget = async (comment, parentRef = {}, transaction) => {
        const idea = await Idea.findOne({
            where: { id: parentRef.ideaId },
            transaction
        });
        if (idea) {
            idea.topicId = parentRef.topicId;
            if (idea.dataValues) {
                idea.dataValues.topicId = parentRef.topicId;
            }
            return idea;
        }
        return await Topic.findOne({
            where: { id: parentRef.topicId },
            transaction
        });
    };

    const sendReportEmail = async (commentId, report) => {
        await emailLib.sendIdeaCommentReport(commentId, report);
    };

    return {
        parentIdParam: 'ideaId',
        joinParentIdField: 'ideaId',
        buildParentInclude,
        verifyTargetForCreate,
        verifyTargetForList,
        linkCommentToTarget,
        buildListSql,
        buildVoteCountSql,
        getModerateInclude,
        resolveActivityTarget,
        sendReportEmail
    };
};
