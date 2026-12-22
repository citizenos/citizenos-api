'use strict';

const { injectReplacements } = require('sequelize/lib/utils/sql');
const DomainError = require('../../shared/utils/DomainError');

/**
 * CommentTargetAdapter implementation for the `discussion` domain.
 *
 * @param {object} app Express/container application instance
 * @returns {object}
 */
module.exports = function createDiscussionCommentTargetAdapter (app) {
    const models = app.get('models');
    const db = models.sequelize;
    const emailLib = app.get('email');

    const Discussion = models.Discussion;
    const Topic = models.Topic;
    const TopicDiscussion = models.TopicDiscussion;
    const DiscussionComment = models.DiscussionComment;

    const buildParentInclude = (parentRef = {}, paranoidParent = false) => {
        const discussionWhere = parentRef.discussionId ? { id: parentRef.discussionId } : undefined;
        return {
            model: Discussion,
            ...(discussionWhere ? { where: discussionWhere } : {}),
            required: true,
            ...(paranoidParent ? { paranoid: false } : {}),
            include: [{
                model: Topic,
                where: { id: parentRef.topicId },
                required: true,
                ...(paranoidParent ? { paranoid: false } : {})
            }]
        };
    };

    const verifyTargetForCreate = async (parentRef = {}) => {
        const parentInstance = await Discussion.findOne({
            where: {
                id: parentRef.discussionId
            },
            include: [{
                model: Topic,
                where: { id: parentRef.topicId }
            }]
        });

        if (!parentInstance || !parentInstance.Topics.length) {
            throw DomainError.notFound();
        }

        if (parentInstance.deadline && new Date(parentInstance.deadline) < new Date()) {
            throw DomainError.forbidden();
        }

        return { parentInstance };
    };

    const verifyTargetForList = async (parentRef = {}) => {
        if (parentRef.discussionId) {
            const topicDiscussion = await TopicDiscussion.findOne({
                where: { topicId: parentRef.topicId, discussionId: parentRef.discussionId }
            });
            if (!topicDiscussion) {
                throw DomainError.notFound();
            }
        }
    };

    const linkCommentToTarget = async (commentId, parentRef = {}, transaction) => {
        await DiscussionComment.create({
            commentId,
            discussionId: parentRef.discussionId
        }, { transaction });
    };

    const buildListSql = ({ where, orderByComments, parentRef, filteredTypes, safeLimit, safeOffset }) => {
        const tableName = DiscussionComment.tableName;
        const selectSql = injectReplacements(`
            SELECT ct.id, ct.type, ct.parent, ct.subject, ct.text, jm."discussionId", ct.edits, ct.creator, ct."deletedBy", ct."deletedReasonType", ct."deletedReasonText", ct.report, ct.votes, ct."createdAt", ct."updatedAt", ct."deletedAt", ct.replies::jsonb
            FROM "${tableName}" jm
            JOIN "TopicDiscussions" td ON td."discussionId" = jm."discussionId"
            JOIN "Comments" c ON c.id = jm."commentId" AND c.id = c."parentId"
            JOIN pg_temp.getCommentTree(jm."commentId") ct ON ct.id = ct.id
            WHERE td."topicId" = :topicId
            ${where}
            ORDER BY ${orderByComments}
            LIMIT :limit OFFSET :offset
        `, db.dialect, {
            types: filteredTypes,
            topicId: parentRef.topicId,
            limit: safeLimit,
            offset: safeOffset
        });

        const countFilter = parentRef.discussionId ? ' AND jm."discussionId" = :discussionId' : '';
        const countSql = `
            SELECT c.type, COUNT(c.type)
            FROM "${tableName}" jm
            JOIN "TopicDiscussions" td ON td."discussionId" = jm."discussionId"
            JOIN "Comments" c ON jm."commentId" = c.id
            WHERE td."topicId" = :topicId${countFilter}
            GROUP BY c.type;
        `;

        return {
            selectSql,
            countSql,
            countReplacements: parentRef.discussionId
                ? { topicId: parentRef.topicId, discussionId: parentRef.discussionId }
                : { topicId: parentRef.topicId }
        };
    };

    const buildVoteCountSql = (parentRef, commentId, userId) => {
        const tableName = DiscussionComment.tableName;
        const tcSelect = `
            SELECT dc."commentId", COALESCE(cvu.count, 0) as "up.count", COALESCE(cvd.count, 0) as "down.count"
            FROM "${tableName}" dc
            JOIN "TopicDiscussions" td ON td."discussionId" = dc."discussionId"
            LEFT JOIN ( SELECT "commentId", COUNT(value) as count FROM "CommentVotes" WHERE "commentId" = :commentId AND value > 0 GROUP BY "commentId") cvu ON dc."commentId" = cvu."commentId"
            LEFT JOIN ( SELECT "commentId", COUNT(value) as count FROM "CommentVotes" WHERE "commentId" = :commentId AND value < 0 GROUP BY "commentId") cvd ON dc."commentId" = cvd."commentId"
            WHERE td."topicId" = :topicId AND dc."commentId" = :commentId
            GROUP BY dc."commentId", cvu.count, cvd.count
        `;

        return {
            tcSelect,
            replacements: { topicId: parentRef.topicId, commentId, userId }
        };
    };

    const getModerateInclude = () => [{ model: Discussion, include: [Topic] }];

    const resolveActivityTarget = async (comment, parentRef = {}, transaction, { stripParent = false, stripTopicField = false } = {}) => {
        if (comment && comment.Discussions && comment.Discussions[0] && comment.Discussions[0].Topics && comment.Discussions[0].Topics[0]) {
            const topic = comment.Discussions[0].Topics[0];
            if (stripParent && comment.dataValues) {
                delete comment.dataValues.Discussions;
            }
            if (stripTopicField) {
                delete comment.Topic;
            }
            return topic;
        }

        return await Topic.findOne({
            where: { id: parentRef.topicId },
            transaction
        });
    };

    const sendReportEmail = async (commentId, report) => {
        await emailLib.sendCommentReport(commentId, report);
    };

    return {
        parentIdParam: 'discussionId',
        joinParentIdField: 'discussionId',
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
