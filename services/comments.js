'use strict';

const path = require('path');
const DomainError = require('../src/shared/utils/DomainError');

module.exports = function (app) {
    const config = app.get('config');
    const models = app.get('models');
    const db = models.sequelize;
    const { injectReplacements } = require('sequelize/lib/utils/sql');
    const emailLib = app.get('email');
    const cosActivities = app.get('cosActivities');
    const cosUpload = app.get('cosUpload');

    const Topic = models.Topic;
    const Comment = models.Comment;
    const CommentVote = models.CommentVote;
    const Report = models.Report;
    const CommentReport = models.CommentReport;
    const Attachment = models.Attachment;
    const CommentAttachment = models.CommentAttachment;
    const User = models.User;

    // commentsService is registered before topicService alphabetically, so app.get('topicService') is not yet available at factory time
    const topicService = () => app.get('topicService');

    /**
     * Create a generalized comments service factory.
     * contextOptions is expected to have:
     * - parentModel (e.g. models.Discussion or models.Idea)
     * - parentIdParam (e.g. 'discussionId' or 'ideaId')
     * - joinModel (e.g. models.DiscussionComment or models.IdeaComment)
     * - joinParentIdField (e.g. 'discussionId' or 'ideaId')
     * - contextName (e.g. 'Discussion' or 'Idea')
     * - topicRelationModel (e.g. models.TopicDiscussion, optional)
     * - listByTopic (boolean) if true, lists comments by topicId (Discussion style), else by parentId (Idea style)
     */
    const CONTEXT_DEFAULTS = {
        Discussion: {
            parentModel: models.Discussion,
            joinModel: models.DiscussionComment
        },
        Idea: {
            parentModel: models.Idea,
            joinModel: models.IdeaComment
        }
    };

    return function (contextOptions) {
        const defaults = CONTEXT_DEFAULTS[contextOptions.contextName] || {};
        const {
            parentModel = defaults.parentModel,
            parentIdParam,
            joinModel = defaults.joinModel,
            joinParentIdField,
            contextName,
            listByTopic
        } = contextOptions;

        const getActivityContextStr = (activityContext) => (
            activityContext ? (activityContext.method + ' ' + activityContext.path) : ''
        );

        const buildParentInclude = (parentRef = {}, paranoidParent = false) => {
            if (contextName === 'Discussion') {
                const discussionWhere = parentRef.discussionId ? { id: parentRef.discussionId } : undefined;
                return {
                    model: models.Discussion,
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
            }
            return {
                model: models.Idea,
                where: { id: parentRef.ideaId },
                required: true,
                ...(paranoidParent ? { paranoid: false } : {}),
                include: [{
                    model: models.Ideation,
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
            };
        };

        const verifyCommentCreator = async function ({ commentId, userId, parentRef }) {
            if (!userId) {
                throw DomainError.unauthorised();
            }

            const comment = await Comment.findOne({
                where: {
                    id: commentId,
                    creatorId: userId,
                    deletedAt: null
                },
                include: [buildParentInclude(parentRef)]
            });

            if (!comment) {
                throw DomainError.forbidden('Insufficient permissions');
            }

            return comment;
        };

        const createComment = async function ({ parentRef = {}, parentId, parentVersion, type, subject, text, userId, activityContext }) {
            const topicId = parentRef.topicId;
            const contextParentId = parentRef[parentIdParam];
            let resolvedType = type;
            let resolvedSubject = subject;

            let parentInstance;
            if (contextName === 'Discussion') {
                parentInstance = await parentModel.findOne({
                    where: {
                        id: contextParentId
                    },
                    include: [
                        {
                            model: Topic,
                            where: { id: topicId }
                        }
                    ]
                });

                if (!parentInstance || !parentInstance.Topics.length) {
                    throw DomainError.notFound();
                }
            } else if (contextName === 'Idea') {
                parentInstance = await parentModel.findOne({
                    where: {
                        id: contextParentId
                    },
                    include: [{
                        model: models.Ideation,
                        where: { id: parentRef.ideationId },
                        required: true,
                        include: [{
                            model: Topic,
                            where: { id: topicId },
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
            }

            if (parentInstance.deadline && new Date(parentInstance.deadline) < new Date()) {
                throw DomainError.forbidden();
            }

            const edits = [
                {
                    text: text,
                    subject: resolvedSubject,
                    createdAt: (new Date()).toISOString(),
                    type: resolvedType
                }
            ];

            if (parentId) {
                resolvedSubject = null;
                resolvedType = Comment.TYPES.reply;
                edits[0].type = resolvedType;
            }

            const comment = Comment.build({
                type: resolvedType,
                subject: resolvedSubject,
                text: text,
                parentId: parentId,
                creatorId: userId,
                edits: edits
            });

            if (parentVersion) {
                comment.parentVersion = parentVersion;
            }

            const activityContextStr = getActivityContextStr(activityContext);
            let resObj;

            await db.transaction(async function (t) {
                await comment.save({ transaction: t });
                const topic = await Topic.findOne({
                    where: {
                        id: topicId
                    },
                    transaction: t
                });

                if (parentId) {
                    const parentComment = await Comment.findOne({
                        where: {
                            id: parentId
                        },
                        include: [buildParentInclude(parentRef)],
                        transaction: t
                    });

                    if (parentComment) {
                        await cosActivities.replyActivity(
                            comment,
                            parentComment,
                            topic,
                            {
                                type: 'User',
                                id: userId,
                                ip: activityContext?.ip
                            },
                            activityContextStr,
                            t
                        );
                    } else {
                        throw DomainError.notFound();
                    }
                } else {
                    await cosActivities.createActivity(
                        comment,
                        topic,
                        {
                            type: 'User',
                            id: userId,
                            ip: activityContext?.ip
                        },
                        activityContextStr,
                        t
                    );
                }

                await topicService().addUserAsMember(userId, topic.id, t);

                const joinCreateData = {
                    commentId: comment.id
                };
                joinCreateData[joinParentIdField] = contextParentId;

                await joinModel.create(joinCreateData, { transaction: t });

                await Topic.increment('commentCount', {
                    where: { id: topicId },
                    transaction: t
                });

                // Raw SQL: Complex query with aggregations/subqueries requiring raw SQL
                const c = await db.query(
                    `
                            UPDATE "Comments"
                                SET edits = jsonb_set(edits, '{0,createdAt}', to_jsonb("createdAt"))
                                WHERE id = :commentId
                                RETURNING *;
                        `,
                    {
                        replacements: { commentId: comment.id },
                        type: db.QueryTypes.UPDATE,
                        raw: true,
                        nest: true,
                        transaction: t
                    }
                );

                c[0][0].edits.forEach(function (edit) {
                    edit.createdAt = new Date(edit.createdAt).toJSON();
                });

                const resComment = await Comment.build(c[0][0]);
                const creator = await User.findOne({
                    where: { id: userId },
                    attributes: ['id', 'imageUrl', 'name']
                });

                resObj = resComment.toJSON();
                resObj.creator = creator.toJSON();
                resObj[joinParentIdField] = contextParentId;
                resObj.replies = { rows: [], count: 0 };
                resObj.votes = { up: { count: 0, selected: false }, down: { count: 0, selected: false }, count: 0 };
            });

            return resObj;
        };

        const listComments = async function ({ parentRef = {}, limit, offset, types, orderBy, userId = null, isModerator = false }) {
            if (listByTopic && parentRef.discussionId) {
                const topicDiscussion = await models.TopicDiscussion.findOne({
                    where: { topicId: parentRef.topicId, discussionId: parentRef.discussionId }
                });
                if (!topicDiscussion) {
                    throw DomainError.notFound();
                }
            } else if (!listByTopic) {
                const idea = await models.Idea.findOne({
                    where: { id: parentRef[parentIdParam] },
                    include: [{
                        model: models.Ideation,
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
            }

            const safeLimit = Math.min(Math.max(parseInt(limit, 10) || 15, 1), 100);
            const safeOffset = Math.max(parseInt(offset, 10) || 0, 0);
            const orderByValues = {
                rating: 'rating',
                popularity: 'popularity',
                date: 'date'
            };
            let orderByComments = '"createdAt" DESC';
            let orderByReplies = '"createdAt" ASC';
            let dataForModerator = '';
            let where = '';
            let filteredTypes = types;
            if (filteredTypes && !Array.isArray(filteredTypes)) {
                filteredTypes = [filteredTypes];
                filteredTypes = filteredTypes.filter((type) => Comment.TYPES[type]);
            }

            if (filteredTypes && filteredTypes.length) {
                where += ' AND ct.type IN (:types) ';
            }

            if (userId && isModerator) {
                dataForModerator = `
                    , 'email', u.email
                `;
            }

            switch (orderBy) {
                case orderByValues.rating:
                    orderByComments = `votes->'up'->'count' DESC, votes->'up'->'count' ASC, "createdAt" DESC`;
                    orderByReplies = `votes->'up'->'count' DESC, votes->'up'->'count' ASC, "createdAt" ASC`;
                    break;
                case orderByValues.popularity:
                    orderByComments = `votes->'count' DESC, "createdAt" DESC`;
                    orderByReplies = `votes->'count' DESC, "createdAt" ASC`;
                    break;
            }

            const commentRelationSql = injectReplacements(`
                WITH RECURSIVE commentRelations AS (
                    SELECT
                        c.id,
                        c.type::text,
                        jsonb_build_object('id', c."parentId",'version',c."parentVersion") as parent,
                        c.subject,
                        c.text,
                        pg_temp.editCreatedAtToJson(c.edits) as edits,
                        jsonb_build_object('id', u.id,'name',u.name, 'imageUrl', u."imageUrl" ${dataForModerator}) as creator,
                        CASE
                            WHEN c."deletedById" IS NOT NULL THEN jsonb_build_object('id', c."deletedById", 'name', dbu.name )
                            ELSE jsonb_build_object('id', c."deletedById")
                        END as "deletedBy",
                        c."deletedReasonType"::text,
                        c."deletedReasonText",
                        jsonb_build_object('id', c."deletedByReportId") as report,
                        jsonb_build_object('up', jsonb_build_object('count', COALESCE(cvu.sum, 0), 'selected', COALESCE(cvus.selected, false)), 'down', jsonb_build_object('count', COALESCE(cvd.sum, 0), 'selected', COALESCE(cvds.selected, false)), 'count', COALESCE(cvu.sum, 0) + COALESCE(cvd.sum, 0)) as votes,
                        to_char(c."createdAt" at time zone 'UTC', :dateFormat) as "createdAt",
                        to_char(c."updatedAt" at time zone 'UTC', :dateFormat) as "updatedAt",
                        to_char(c."deletedAt" at time zone 'UTC', :dateFormat) as "deletedAt",
                        0 AS depth
                        FROM "Comments" c
                        LEFT JOIN "Users" u ON (u.id = c."creatorId")
                        LEFT JOIN "UserConnections" uc ON (u.id = uc."userId" AND uc."connectionId" = 'esteid')
                        LEFT JOIN "Users" dbu ON (dbu.id = c."deletedById")
                        LEFT JOIN (
                            SELECT SUM(value), "commentId" FROM "CommentVotes" WHERE value > 0 GROUP BY "commentId"
                        ) cvu ON (cvu."commentId" = c.id)
                        LEFT JOIN (
                            SELECT "commentId", value, true AS selected FROM "CommentVotes" WHERE value > 0 AND "creatorId"=:userId
                        ) cvus ON (c.id = cvus."commentId")
                        LEFT JOIN (
                            SELECT SUM(ABS(value)), "commentId" FROM "CommentVotes" WHERE value < 0 GROUP BY "commentId"
                        ) cvd ON (cvd."commentId" = c.id)
                        LEFT JOIN (
                            SELECT "commentId", true AS selected FROM "CommentVotes" WHERE value < 0 AND "creatorId"=:userId
                        ) cvds ON (c.id = cvds."commentId")
                        WHERE c.id = $1
                    UNION ALL
                    SELECT
                        c.id,
                        c.type::text,
                        jsonb_build_object('id', c."parentId",'version',c."parentVersion") as parent,
                        c.subject,
                        c.text,
                        pg_temp.editCreatedAtToJson(c.edits) as edits,
                        jsonb_build_object('id', u.id,'name',u.name, 'imageUrl', u."imageUrl" ${dataForModerator}) as creator,
                        CASE
                            WHEN c."deletedById" IS NOT NULL THEN jsonb_build_object('id', c."deletedById", 'name', dbu.name )
                            ELSE jsonb_build_object('id', c."deletedById")
                        END as "deletedBy",
                        c."deletedReasonType"::text,
                        c."deletedReasonText",
                        jsonb_build_object('id', c."deletedByReportId") as report,
                        jsonb_build_object('up', jsonb_build_object('count', COALESCE(cvu.sum, 0), 'selected', COALESCE(cvus.selected, false)), 'down', jsonb_build_object('count', COALESCE(cvd.sum, 0), 'selected', COALESCE(cvds.selected, false)), 'count', COALESCE(cvu.sum, 0) + COALESCE(cvd.sum, 0)) as votes,
                        to_char(c."createdAt" at time zone 'UTC', :dateFormat) as "createdAt",
                        to_char(c."updatedAt" at time zone 'UTC', :dateFormat) as "updatedAt",
                        to_char(c."deletedAt" at time zone 'UTC', :dateFormat) as "deletedAt",
                        commentRelations.depth + 1
                        FROM "Comments" c
                        JOIN commentRelations ON c."parentId" = commentRelations.id AND c.id != c."parentId"
                        LEFT JOIN "Users" u ON (u.id = c."creatorId")
                        LEFT JOIN "UserConnections" uc ON (u.id = uc."userId" AND uc."connectionId" = 'esteid')
                        LEFT JOIN "Users" dbu ON (dbu.id = c."deletedById")
                        LEFT JOIN (
                            SELECT SUM(value), "commentId" FROM "CommentVotes" WHERE value > 0 GROUP BY "commentId"
                        ) cvu ON (cvu."commentId" = c.id)
                        LEFT JOIN (
                            SELECT "commentId", value, true AS selected FROM "CommentVotes" WHERE value > 0 AND "creatorId" = :userId
                        ) cvus ON (cvus."commentId" = c.id)
                        LEFT JOIN (
                            SELECT SUM(ABS(value)), "commentId" FROM "CommentVotes" WHERE value < 0 GROUP BY "commentId"
                        ) cvd ON (cvd."commentId" = c.id)
                        LEFT JOIN (
                            SELECT "commentId", true AS selected FROM "CommentVotes" WHERE value < 0 AND "creatorId" = :userId
                        ) cvds ON (cvds."commentId" = c.id)
                ),`, db.dialect, {
                userId: userId,
                dateFormat: 'YYYY-MM-DDThh24:mi:ss.msZ'
            });

            const queryTemplate = `
                CREATE OR REPLACE FUNCTION pg_temp.editCreatedAtToJson(jsonb)
                    RETURNS jsonb
                    AS $$ SELECT array_to_json(array(SELECT jsonb_build_object('subject', r.subject, 'text', r.text,'createdAt', to_char(r."createdAt" at time zone 'UTC', 'YYYY-MM-DDThh24:mi:ss.msZ'), 'type', r.type) FROM jsonb_to_recordset($1) as r(subject text, text text, "createdAt" timestamptz, type text)))::jsonb
                $$ LANGUAGE SQL;

                CREATE OR REPLACE FUNCTION pg_temp.orderReplies(json)
                    RETURNS json
                    AS $$ SELECT array_to_json(array( SELECT row_to_json(r.*) FROM json_to_recordset($1)
                        AS
                        r(id uuid, type text, parent jsonb, subject text, text text, edits jsonb, creator jsonb, "deletedBy" jsonb, "deletedReasonType" text, "deletedReasonText" text, report jsonb, votes jsonb, "createdAt" text, "updatedAt" text, "deletedAt" text, replies jsonb)
                        GROUP BY r.*, r."createdAt", r.votes
                        ORDER BY ${orderByReplies}))
                $$ LANGUAGE SQL;

                CREATE OR REPLACE FUNCTION pg_temp.getCommentTree(uuid)
                    RETURNS TABLE(
                            "id" uuid, type text, parent jsonb, subject text, text text, edits jsonb, creator jsonb, "deletedBy" jsonb, "deletedReasonType" text, "deletedReasonText" text, report jsonb, votes jsonb, "createdAt" text, "updatedAt" text, "deletedAt" text, replies jsonb)
                        AS $$
                            ${commentRelationSql}
                            maxdepth AS ( SELECT max(depth) maxdepth FROM commentRelations ),
                            rootTree as (
                                SELECT c.* FROM commentRelations c, maxdepth WHERE depth = maxdepth
                                UNION ALL
                                SELECT c.* FROM commentRelations c, rootTree WHERE c.id = (rootTree.parent->>'id')::uuid AND rootTree.id != (rootTree.parent->>'id')::uuid
                            ),
                            commentTree AS (
                                SELECT c.id, c.type, c.parent, c.subject, c.text, pg_temp.editCreatedAtToJson(c.edits) as edits, c.creator, c."deletedBy", c."deletedReasonType", c."deletedReasonText", c.report, c.votes, c."createdAt", c."updatedAt", c."deletedAt", c.depth, jsonb_build_object('count',0, 'rows', json_build_array()) replies
                                    FROM commentRelations c, maxdepth WHERE c.depth = maxdepth
                                UNION ALL
                                SELECT (commentRelations).*, jsonb_build_object('rows', pg_temp.orderReplies(array_to_json(array_cat(array_agg(commentTree), array(SELECT t FROM (SELECT l.*, jsonb_build_object('count',0, 'rows', json_build_array()) replies FROM commentRelations l, maxdepth WHERE (l.parent->>'id')::uuid = (commentRelations).id AND l.depth < maxdepth AND l.id NOT IN (SELECT id FROM rootTree) ORDER BY l."createdAt" ASC) r JOIN pg_temp.getCommentTree(r.id) t ON r.id = t.id)))), 'count', array_length((array_cat(array_agg(commentTree), array(SELECT t FROM (SELECT l.* FROM commentRelations l, maxdepth WHERE (l.parent->>'id')::uuid = (commentRelations).id AND l.depth < maxdepth AND l.id NOT IN (SELECT id FROM rootTree) ORDER BY l."createdAt" ASC) r JOIN pg_temp.getCommentTree(r.id) t ON r.id = t.id))), 1)) replies
                        FROM (
                            SELECT commentRelations, commentTree FROM commentRelations
                            JOIN commentTree ON ((commentTree.parent->>'id')::uuid = commentRelations.id AND (commentTree.parent->>'id')::uuid != commentTree.id)
                            ORDER BY commentTree."createdAt" ASC
                        ) v GROUP BY v.commentRelations )
                        SELECT id, type, parent::jsonb, subject, text, edits::jsonb, creator::jsonb, "deletedBy", "deletedReasonType", "deletedReasonText", report, votes::jsonb, "createdAt", "updatedAt", "deletedAt", replies::jsonb
                        FROM commentTree WHERE id = $1 ORDER BY ${orderByComments}
                    $$ LANGUAGE SQL;
            `;

            let selectSql = '';
            let countSql = '';
            const tableName = joinModel.tableName;

            if (listByTopic) {
                // Specific for Discussions
                selectSql = injectReplacements(`
                    SELECT ct.id, ct.type, ct.parent, ct.subject, ct.text, jm."${joinParentIdField}", ct.edits, ct.creator, ct."deletedBy", ct."deletedReasonType", ct."deletedReasonText", ct.report, ct.votes, ct."createdAt", ct."updatedAt", ct."deletedAt", ct.replies::jsonb
                    FROM "${tableName}" jm
                    JOIN "TopicDiscussions" td ON td."discussionId" = jm."discussionId"
                    JOIN "Comments" c ON c.id = jm."commentId" AND c.id = c."parentId"
                    JOIN pg_temp.getCommentTree(jm."commentId") ct ON ct.id = ct.id
                    WHERE td."topicId" = :topicId
                    ${where}
                    ORDER BY ${orderByComments}
                    LIMIT :limit OFFSET :offset
                `, db.dialect, {
                    types: filteredTypes, topicId: parentRef.topicId, limit: safeLimit, offset: safeOffset
                });
                countSql = `
                    SELECT c.type, COUNT(c.type)
                    FROM "${tableName}" jm
                    JOIN "TopicDiscussions" td ON td."discussionId" = jm."discussionId"
                    JOIN "Comments" c ON jm."commentId" = c.id
                    WHERE td."topicId" = :topicId
                    GROUP BY c.type;
                `;
            } else {
                // Specific for Ideas
                selectSql = injectReplacements(`
                    SELECT ct.id, ct.type, ct.parent, ct.subject, ct.text, jm."${joinParentIdField}" AS "${joinParentIdField}", ct.edits, ct.creator, ct."deletedBy", ct."deletedReasonType", ct."deletedReasonText", ct.report, ct.votes, ct."createdAt", ct."updatedAt", ct."deletedAt", ct.replies::jsonb
                    FROM "${tableName}" jm
                    JOIN "Comments" c ON c.id = jm."commentId" AND c.id = c."parentId"
                    JOIN pg_temp.getCommentTree(jm."commentId") ct ON ct.id = ct.id
                    WHERE jm."${joinParentIdField}" = :parentId
                    ${where}
                    ORDER BY ${orderByComments}
                    LIMIT :limit OFFSET :offset
                `, db.dialect, {
                    types: filteredTypes, parentId: parentRef[parentIdParam], limit: safeLimit, offset: safeOffset, userId: userId
                });
                countSql = `
                    SELECT c.type, COUNT(c.type)
                    FROM "${tableName}" jm
                    JOIN "Comments" c ON jm."commentId" = c.id
                    WHERE jm."${joinParentIdField}" = :parentId
                    GROUP BY c.type;
                `;
            }

            // Raw SQL: Complex query with aggregations/subqueries requiring raw SQL
            const commentsQuery = db.query(`${queryTemplate} ${selectSql}`, { type: db.QueryTypes.SELECT, raw: true, nest: true });
            const countReplacements = listByTopic ? { topicId: parentRef.topicId } : { parentId: parentRef[parentIdParam] };
            // Raw SQL: Complex query with aggregations/subqueries requiring raw SQL
            const commentCountQuery = db.query(countSql, { replacements: countReplacements });

            const [comments, commentsCount] = await Promise.all([commentsQuery, commentCountQuery]);

            if (joinParentIdField) {
                const setJoinId = (jId, reply) => {
                    reply[joinParentIdField] = jId;
                    if (reply.replies.rows.length) {
                        reply.replies.rows.forEach((r) => setJoinId(jId, r));
                    }
                };
                comments.forEach((comment) => {
                    const jId = comment[joinParentIdField];
                    comment.replies.rows.forEach((reply) => setJoinId(jId, reply));
                });
            }

            const countRes = { pro: 0, con: 0, poi: 0, reply: 0, total: 0 };
            if (commentsCount.length) {
                commentsCount[0].forEach((item) => {
                    countRes[item.type] = item.count;
                });
            }
            countRes.total = countRes.pro + countRes.con + countRes.poi + countRes.reply;

            return { count: countRes, rows: comments };
        };

        const deleteComment = async function ({ parentRef = {}, commentId, userId, activityContext }) {
            const activityContextStr = getActivityContextStr(activityContext);

            await db.transaction(async function (t) {
                const comment = await Comment.findOne({
                    where: { id: commentId },
                    include: [buildParentInclude(parentRef)]
                });
                if (!comment) {
                    throw DomainError.notFound();
                }

                let topicConfig;
                if (parentModel.name === 'Discussion') {
                    topicConfig = comment.Discussions[0].Topics[0];
                } else { // Ideas context
                    topicConfig = await Topic.findOne({ where: { id: parentRef.topicId } });
                }

                comment.deletedById = userId;
                await comment.save({ transaction: t });

                await cosActivities.deleteActivity(
                    comment,
                    topicConfig,
                    { type: 'User', id: userId, ip: activityContext?.ip },
                    activityContextStr,
                    t
                );

                await Comment.destroy({
                    where: { id: commentId },
                    transaction: t
                });
            });
        };

        const updateComment = async function ({ parentRef = {}, commentId, subject, text, type, userId, activityContext }) {
            let resolvedType = type;

            const comment = await Comment.findOne({
                where: { id: commentId },
                include: [buildParentInclude(parentRef)]
            });
            if (!comment) {
                throw DomainError.notFound();
            }

            const now = (new Date()).toISOString();
            const edits = comment.edits;

            if (text === comment.text && subject === comment.subject && resolvedType === comment.type) {
                return;
            }
            if (!resolvedType || comment.type === Comment.TYPES.reply) {
                resolvedType = comment.type;
            }
            edits.push({ text: text, subject: subject, createdAt: now, type: resolvedType });
            comment.set('edits', null);
            comment.set('edits', edits);
            comment.subject = subject;
            comment.text = text;
            comment.type = resolvedType;

            const activityContextStr = getActivityContextStr(activityContext);

            await db.transaction(async function (t) {
                let topicConfig;
                if (parentModel.name === 'Discussion') {
                    topicConfig = comment.Discussions[0].Topics[0];
                    delete comment.Topic;
                } else {
                    topicConfig = await Topic.findOne({ where: { id: parentRef.topicId } });
                }

                await cosActivities.updateActivity(
                    comment,
                    topicConfig,
                    { type: 'User', id: userId, ip: activityContext?.ip },
                    activityContextStr,
                    t
                );

                await comment.save({ transaction: t });

                // Raw SQL: Complex query with aggregations/subqueries requiring raw SQL
                await db.query(`UPDATE "Comments" SET edits = jsonb_set(edits, '{${comment.edits.length - 1}, createdAt }', to_jsonb("updatedAt")) WHERE id = :commentId RETURNING *;`,
                    {
                        replacements: { commentId },
                        type: db.QueryTypes.UPDATE,
                        raw: true,
                        nest: true,
                        transaction: t
                    }
                );
            });
        };

        const createReport = async function ({ parentRef = {}, commentId, type, text, userId, activityContext }) {
            const comment = await Comment.findOne({
                where: { id: commentId },
                include: [buildParentInclude(parentRef)]
            });
            if (!comment) {
                throw DomainError.notFound();
            }

            const activityContextStr = getActivityContextStr(activityContext);
            let createdReport;

            await db.transaction(async function (t) {
                const report = await Report.create(
                    { type, text, creatorId: userId, creatorIp: activityContext?.ip },
                    { transaction: t }
                );
                await cosActivities.addActivity(
                    report,
                    { type: 'User', id: userId, ip: activityContext?.ip },
                    null,
                    comment,
                    activityContextStr,
                    t
                );
                await CommentReport.create(
                    { commentId: commentId, reportId: report.id },
                    { transaction: t }
                );

                if (parentModel.name === 'Idea') {
                    await emailLib.sendIdeaCommentReport(commentId, report);
                } else {
                    await emailLib.sendCommentReport(commentId, report);
                }

                createdReport = report;
            });

            return createdReport;
        };

        const readReport = async function ({ parentRef = {}, commentId, reportId }) {
            const commentInHierarchy = await Comment.findOne({
                where: { id: commentId },
                include: [buildParentInclude(parentRef, true)],
                attributes: ['id'],
                paranoid: false
            });
            if (!commentInHierarchy) {
                throw DomainError.notFound();
            }
            // Raw SQL: Complex query with aggregations/subqueries requiring raw SQL
            const results = await db.query(
                `
                        SELECT r."id", r."type", r."text", r."createdAt", c."id" as "comment.id", c.subject as "comment.subject", c."text" as "comment.text"
                        FROM "Reports" r
                        LEFT JOIN "CommentReports" cr ON (cr."reportId" = r.id)
                        LEFT JOIN "Comments" c ON (c.id = cr."commentId")
                        WHERE r.id = :reportId AND c.id = :commentId AND r."deletedAt" IS NULL
                    ;`,
                {
                    replacements: { commentId, reportId },
                    type: db.QueryTypes.SELECT,
                    raw: true,
                    nest: true
                }
            );
            if (!results || !results.length) {
                throw DomainError.notFound();
            }

            return results[0];
        };

        const moderateReport = async function ({ parentRef = {}, commentId, reportId, type, text, moderatorUserId, activityContext }) {
            if (!type) {
                throw DomainError.badRequest({ type: 'Property type is required' });
            }

            const commentInHierarchy = await Comment.findOne({
                where: { id: commentId },
                include: [buildParentInclude(parentRef)],
                attributes: ['id']
            });
            if (!commentInHierarchy) {
                throw DomainError.notFound();
            }

            // Raw SQL: Complex query with aggregations/subqueries requiring raw SQL
            const commentReport = (await db.query(
                `
                        SELECT c."id" as "comment.id", c."updatedAt" as "comment.updatedAt", r."id" as "report.id", r."createdAt" as "report.createdAt"
                        FROM "CommentReports" cr
                        LEFT JOIN "Reports" r ON (r.id = cr."reportId")
                        LEFT JOIN "Comments" c ON (c.id = cr."commentId")
                        WHERE cr."commentId" = :commentId AND cr."reportId" = :reportId AND c."deletedAt" IS NULL AND r."deletedAt" IS NULL
                    ;`,
                {
                    replacements: { commentId, reportId },
                    type: db.QueryTypes.SELECT,
                    raw: true,
                    nest: true
                }
            ))[0];

            if (!commentReport) {
                throw DomainError.notFound();
            }

            let comment = commentReport.comment;
            const report = commentReport.report;

            if (comment.updatedAt.getTime() > report.createdAt.getTime()) {
                throw DomainError.badRequest('Report has become invalid cause comment has been updated after the report', 10);
            }

            const includeOpt = [];
            if (parentModel.name === 'Discussion') {
                includeOpt.push({ model: parentModel, include: [Topic] });
            }

            comment = await Comment.findOne({
                where: { id: comment.id },
                include: includeOpt
            });

            let topicConfig;
            if (parentModel.name === 'Discussion') {
                topicConfig = comment.Discussions[0].Topics[0];
                delete comment.dataValues.Discussions;
            } else {
                topicConfig = await Topic.findOne({ where: { id: parentRef.topicId } });
            }

            comment.deletedById = moderatorUserId;
            comment.deletedAt = db.fn('NOW');
            comment.deletedReasonType = type;
            comment.deletedReasonText = text;
            comment.deletedByReportId = report.id;

            const activityContextStr = getActivityContextStr(activityContext);

            await db.transaction(async function (t) {
                await cosActivities.updateActivity(
                    comment,
                    topicConfig,
                    { type: 'Moderator', id: moderatorUserId, ip: activityContext?.ip },
                    activityContextStr,
                    t
                );

                let c = (await Comment.update(
                    { deletedById: moderatorUserId, deletedAt: db.fn('NOW'), deletedReasonType: type, deletedReasonText: text, deletedByReportId: report.id },
                    { where: { id: comment.id }, returning: true, transaction: t }
                ))[1];

                c = Comment.build(c.dataValues);

                await cosActivities.deleteActivity(c, topicConfig, { type: 'Moderator', id: moderatorUserId, ip: activityContext?.ip }, activityContextStr, t);
            });
        };

        const createVote = async function ({ parentRef = {}, commentId, value, userId, activityContext }) {
            const parsedValue = parseInt(value, 10);
            const comment = await Comment.findOne({
                where: { id: commentId },
                include: [buildParentInclude(parentRef)]
            });
            if (!comment) {
                throw DomainError.notFound();
            }

            const activityContextStr = getActivityContextStr(activityContext);
            let voteResult;

            await db.transaction(async function (t) {
                const vote = await CommentVote.findOne({
                    where: { commentId: commentId, creatorId: userId },
                    transaction: t
                });

                await topicService().addUserAsMember(userId, parentRef.topicId, t);

                if (vote) {
                    vote.value = (vote.value === parsedValue) ? 0 : parsedValue;
                    vote.topicId = parentRef.topicId;

                    await cosActivities.updateActivity(
                        vote,
                        comment,
                        { type: 'User', id: userId, ip: activityContext?.ip },
                        activityContextStr,
                        t
                    );
                    await vote.save({ transaction: t });
                } else {
                    const cv = await CommentVote.create(
                        { commentId: commentId, creatorId: userId, value: value },
                        { transaction: t }
                    );
                    const c = Comment.build(JSON.parse(JSON.stringify(comment)));
                    c.topicId = parentRef.topicId;

                    await cosActivities.createActivity(
                        cv,
                        c,
                        { type: 'User', id: userId, ip: activityContext?.ip },
                        activityContextStr,
                        t
                    );
                }

                const tableName = joinModel.tableName;
                let tcSelect = '';
                if (listByTopic) {
                    tcSelect = `
                        SELECT dc."commentId", COALESCE(cvu.count, 0) as "up.count", COALESCE(cvd.count, 0) as "down.count"
                        FROM "${tableName}" dc
                        JOIN "TopicDiscussions" td ON td."discussionId" = dc."discussionId"
                        LEFT JOIN ( SELECT "commentId", COUNT(value) as count FROM "CommentVotes" WHERE value > 0 GROUP BY "commentId") cvu ON dc."commentId" = cvu."commentId"
                        LEFT JOIN ( SELECT "commentId", COUNT(value) as count FROM "CommentVotes"  WHERE value < 0 GROUP BY "commentId") cvd ON dc."commentId" = cvd."commentId"
                        WHERE td."topicId" = :topicId AND dc."commentId" = :commentId
                        GROUP BY dc."commentId", cvu.count, cvd.count
                    `;
                } else {
                    tcSelect = `
                        SELECT dc."commentId", COALESCE(cvu.count, 0) as "up.count", COALESCE(cvd.count, 0) as "down.count"
                        FROM "${tableName}" dc
                        LEFT JOIN ( SELECT "commentId", COUNT(value) as count FROM "CommentVotes" WHERE value > 0 GROUP BY "commentId") cvu ON dc."commentId" = cvu."commentId"
                        LEFT JOIN ( SELECT "commentId", COUNT(value) as count FROM "CommentVotes"  WHERE value < 0 GROUP BY "commentId") cvd ON dc."commentId" = cvd."commentId"
                        WHERE dc."${joinParentIdField}" = :parentId AND dc."commentId" = :commentId
                        GROUP BY dc."commentId", cvu.count, cvd.count
                    `;
                }

                // Raw SQL: Complex query with aggregations/subqueries requiring raw SQL
                const results = await db.query(
                    `
                    SELECT tc."up.count", tc."down.count", COALESCE(cvus.selected, false) as "up.selected", COALESCE(cvds.selected, false) as "down.selected"
                    FROM ( ${tcSelect} ) tc
                    LEFT JOIN (SELECT "commentId", "creatorId", value, true AS selected FROM "CommentVotes" WHERE value > 0 AND "creatorId" = :userId) cvus ON (tc."commentId" = cvus."commentId")
                    LEFT JOIN (SELECT "commentId", "creatorId", value, true AS selected FROM "CommentVotes" WHERE value < 0 AND "creatorId" = :userId) cvds ON (tc."commentId" = cvds."commentId");
                    `,
                    {
                        replacements: listByTopic
                            ? { topicId: parentRef.topicId, commentId: commentId, userId: userId }
                            : { parentId: parentRef[parentIdParam], commentId: commentId, userId: userId },
                        type: db.QueryTypes.SELECT,
                        raw: true,
                        nest: true,
                        transaction: t
                    }
                );

                voteResult = results && results.length ? results[0] : null;
            });

            if (!voteResult) {
                throw DomainError.notFound();
            }

            return voteResult;
        };

        const listVotes = async function ({ parentRef = {}, commentId }) {
            const comment = await Comment.findOne({
                where: { id: commentId },
                include: [buildParentInclude(parentRef)],
                attributes: ['id']
            });
            if (!comment) {
                throw DomainError.notFound();
            }
            // Raw SQL: Complex query with aggregations/subqueries requiring raw SQL
            const results = await db.query(`
                SELECT u.name, u."imageUrl", CAST(CASE WHEN cv.value=1 Then 'up' ELSE 'down' END AS VARCHAR(5)) AS vote, cv."createdAt", cv."updatedAt"
                FROM "CommentVotes" cv
                LEFT JOIN "Users" u ON u.id = cv."creatorId"
                WHERE cv."commentId" = :commentId AND cv.value <> 0;
            `, {
                replacements: { commentId },
                type: db.QueryTypes.SELECT,
                raw: true,
                nest: true
            });

            return { rows: results, count: results.length };
        };

        const addCommentAttachment = async ({ parentRef = {}, commentId, userId, type, uploadFile, activityContext }) => {
            const attachmentLimit = config.attachments.limit || 5;
            const topicId = parentRef.topicId;

            const comment = await Comment.findOne({
                where: { id: commentId },
                include: [Attachment, buildParentInclude(parentRef)]
            });
            if (!comment) {
                throw DomainError.notFound();
            }
            if (comment.creatorId !== userId) {
                throw DomainError.forbidden('Insufficient permissions');
            }
            if (comment.Attachments && comment.Attachments.length >= attachmentLimit) {
                throw DomainError.badRequest('Argument attachment limit reached', 2);
            }

            let data;
            try {
                data = await uploadFile(`${topicId}_${commentId}`);
            } catch (err) {
                if (err.type && (err.type === 'fileSize' || err.type === 'fileType')) {
                    throw DomainError.forbidden(err.message);
                }
                throw err;
            }

            data.creatorId = userId;
            data.source = Attachment.SOURCES.upload;
            let attachment = Attachment.build(data);
            const activityContextStr = getActivityContextStr(activityContext);

            await db.transaction(async function (t) {
                attachment = await attachment.save({ transaction: t });
                await CommentAttachment.create(
                    { commentId: commentId, attachmentId: attachment.id, type: type || CommentAttachment.ATTACHMENT_TYPES.file },
                    { transaction: t }
                );
                await cosActivities.addActivity(
                    attachment,
                    { type: 'User', id: userId, ip: activityContext?.ip },
                    null,
                    comment,
                    activityContextStr,
                    t
                );
            });

            return attachment.toJSON();
        };

        const uploadCommentAttachment = async function (params) {
            return addCommentAttachment(params);
        };

        const uploadCommentImage = async function (params) {
            return addCommentAttachment(Object.assign({}, params, { type: CommentAttachment.ATTACHMENT_TYPES.image }));
        };

        const createCommentAttachment = async function ({ parentRef = {}, commentId, userId, name, type, source, size, link, activityContext }) {
            const attachmentLimit = config.attachments.limit || 5;
            if (source !== Attachment.SOURCES.upload && !link) {
                throw DomainError.badRequest('Missing attachment link');
            }
            if (!name) {
                throw DomainError.badRequest('Missing attachment name');
            }

            const comment = await Comment.findOne({
                where: { id: commentId },
                include: [Attachment, buildParentInclude(parentRef)]
            });
            if (!comment) {
                throw DomainError.notFound();
            }
            if (comment.creatorId !== userId) {
                throw DomainError.forbidden('Insufficient permissions');
            }
            if (comment.Attachments && comment.Attachments.length >= attachmentLimit) {
                throw DomainError.badRequest('Argument attachment limit reached', 2);
            }

            const { validateExternalAttachmentUrl } = app.get('util');
            if (!Object.values(Attachment.SOURCES).includes(source) || source === Attachment.SOURCES.upload || !validateExternalAttachmentUrl(source, link)) {
                throw DomainError.badRequest('Invalid link source');
            }

            let attachment = Attachment.build({ name, type, size, source, creatorId: userId, link });
            const activityContextStr = getActivityContextStr(activityContext);

            await db.transaction(async function (t) {
                attachment = await attachment.save({ transaction: t });
                await CommentAttachment.create(
                    { commentId: commentId, attachmentId: attachment.id, type: CommentAttachment.ATTACHMENT_TYPES.file },
                    { transaction: t }
                );
                await cosActivities.addActivity(
                    attachment,
                    { type: 'User', id: userId, ip: activityContext?.ip },
                    null,
                    comment,
                    activityContextStr,
                    t
                );
            });

            return attachment.toJSON();
        };

        const updateCommentAttachment = async function ({ parentRef = {}, commentId, attachmentId, userId, name, activityContext }) {
            if (!name) {
                throw DomainError.badRequest('Missing attachment name');
            }

            const attachment = await Attachment.findOne({
                where: { id: attachmentId },
                include: [{
                    model: Comment,
                    where: { id: commentId, creatorId: userId },
                    required: true,
                    include: [buildParentInclude(parentRef)]
                }]
            });
            if (!attachment) {
                throw DomainError.notFound();
            }

            const comment = attachment.Comments[0];
            delete attachment.dataValues.Comments;
            attachment.name = name;
            const activityContextStr = getActivityContextStr(activityContext);

            await db.transaction(async function (t) {
                await cosActivities.updateActivity(
                    attachment,
                    comment,
                    { type: 'User', id: userId, ip: activityContext?.ip },
                    activityContextStr,
                    t
                );
                await attachment.save({ transaction: t });
            });

            return attachment.toJSON();
        };

        const deleteCommentAttachment = async function ({ parentRef = {}, commentId, attachmentId, userId, activityContext }) {
            const attachment = await Attachment.findOne({
                where: { id: attachmentId },
                include: [{
                    model: Comment,
                    where: { id: commentId, creatorId: userId },
                    required: true,
                    include: [buildParentInclude(parentRef)]
                }]
            });
            if (!attachment) {
                throw DomainError.notFound();
            }

            const comment = attachment.Comments[0];
            delete attachment.dataValues.Comments;
            const activityContextStr = getActivityContextStr(activityContext);

            await db.transaction(async function (t) {
                if (attachment.source === Attachment.SOURCES.upload) {
                    const link = new URL(attachment.link);
                    await cosUpload.delete(link.pathname);
                }
                await cosActivities.deleteActivity(
                    attachment,
                    comment,
                    { type: 'User', id: userId, ip: activityContext?.ip },
                    activityContextStr,
                    t
                );
                await attachment.destroy({ transaction: t });
            });
        };

        const getCommentAttachments = async (commentId, type) => {
            // Raw SQL: Complex query with aggregations/subqueries requiring raw SQL
            return await db.query(`
                SELECT a.id, a.name, a.size, a.source, a.type, a.link, a."createdAt", c.id as "creator.id", c.name as "creator.name"
                FROM "CommentAttachments" ca
                JOIN "Attachments" a ON a.id = ca."attachmentId"
                JOIN "Users" c ON c.id = a."creatorId"
                WHERE ca."commentId" = :commentId AND ca.type=:type AND a."deletedAt" IS NULL;`,
                { replacements: { commentId: commentId, type: type || CommentAttachment.ATTACHMENT_TYPES.file }, type: db.QueryTypes.SELECT, raw: true, nest: true }
            );
        };

        const commentAttachmentsList = async function ({ parentRef = {}, commentId, type }) {
            const comment = await Comment.findOne({
                where: { id: commentId },
                include: [buildParentInclude(parentRef)],
                attributes: ['id']
            });
            if (!comment) {
                throw DomainError.notFound();
            }
            const attachments = await getCommentAttachments(commentId, type);

            return { count: attachments.length, rows: attachments };
        };

        const readAttachment = async function ({ parentRef = {}, commentId, attachmentId, download }) {
            const attachment = await Attachment.findOne({
                where: { id: attachmentId },
                include: [{
                    model: Comment,
                    where: { id: commentId },
                    required: true,
                    include: [buildParentInclude(parentRef)]
                }]
            });
            if (!attachment) {
                throw DomainError.notFound();
            }

            delete attachment.dataValues.Comments;
            if (attachment.source === Attachment.SOURCES.upload && download) {
                const allowed = await cosUpload.isAllowedDownloadUrl(attachment.link);
                if (!allowed) {
                    throw DomainError.badRequest('Invalid attachment download URL');
                }
                const fileUrl = new URL(attachment.link);
                let filename = attachment.name;
                if (filename.split('.').length <= 1 || path.extname(filename) !== `.${attachment.type}`) {
                    filename += '.' + attachment.type;
                }
                const requestOptions = {
                    hostname: fileUrl.hostname,
                    path: fileUrl.pathname,
                    port: fileUrl.port
                };
                if (app.get('env') === 'development' || app.get('env') === 'test') {
                    requestOptions.rejectUnauthorized = false;
                }

                return {
                    download: true,
                    filename,
                    requestOptions
                };
            }

            return {
                download: false,
                attachment: attachment.toJSON()
            };
        };

        return {
            verifyCommentCreator,
            createComment,
            listComments,
            deleteComment,
            updateComment,
            createReport,
            readReport,
            moderateReport,
            createVote,
            listVotes,
            uploadCommentAttachment,
            uploadCommentImage,
            createCommentAttachment,
            updateCommentAttachment,
            deleteCommentAttachment,
            commentAttachmentsList,
            readAttachment
        };
    };
};
