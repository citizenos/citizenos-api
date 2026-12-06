'use strict';

const path = require('path');
const DomainError = require('../../../shared/utils/DomainError');

/**
 * Ideation idea attachment workflows.
 *
 * @param {object} app Express/container application instance
 * @param {object} deps Dependencies from ideationService
 * @param {Function} deps.getAttachments Idea attachments query helper
 * @returns {object}
 */
module.exports = function createIdeationAttachmentsService (app, { getAttachments }) {
    const config = app.get('config');
    const models = app.get('models');
    const db = models.sequelize;
    const Ideation = models.Ideation;
    const Topic = models.Topic;
    const Idea = models.Idea;
    const IdeaAttachment = models.IdeaAttachment;
    const Attachment = models.Attachment;
    const cosActivities = app.get('cosActivities');
    const cosUpload = app.get('cosUpload');

    const ideaHierarchyInclude = (topicId, ideationId) => [{
        model: Ideation,
        where: { id: ideationId },
        required: true,
        include: [{
            model: Topic,
            where: { id: topicId },
            required: true
        }]
    }];

    const isIdeaOwner = (idea, ideation, userId, sessToken) => {
        if (!ideation.allowAnonymous || idea.status === 'draft') {
            return idea.authorId === userId;
        }
        return Boolean(sessToken && idea.sessionId === sessToken);
    };

    const listIdeaAttachments = async function ({ topicId, ideationId, ideaId, userId, type }) {
        const idea = await Idea.findOne({
            where: { id: ideaId },
            include: ideaHierarchyInclude(topicId, ideationId),
            attributes: ['id', 'status', 'authorId']
        });

        if (!idea || (idea.status === 'draft' && idea.authorId !== userId)) {
            throw DomainError.notFound();
        }

        const attachments = await getAttachments(ideaId, type);

        return {
            count: attachments.length,
            rows: attachments
        };
    };

    const uploadIdeaAttachment = async function ({ topicId, ideationId, ideaId, userId, sessToken, attachmentType, ip, methodPath, uploadFile }) {
        const attachmentLimit = config.attachments.limit || 5;
        const idea = await Idea.findOne({
            where: { id: ideaId },
            include: [Attachment, ...ideaHierarchyInclude(topicId, ideationId)]
        });

        if (!idea) {
            throw DomainError.notFound();
        }
        const ideation = idea.Ideation;
        if (!isIdeaOwner(idea, ideation, userId, sessToken)) {
            throw DomainError.forbidden();
        }
        if (idea.Attachments && idea.Attachments.length >= attachmentLimit) {
            throw DomainError.badRequest('Idea attachment limit reached', 2);
        }

        let data;
        try {
            data = await uploadFile();
        } catch (err) {
            if (err && err.type && (err.type === 'fileSize' || err.type === 'fileType')) {
                throw DomainError.forbidden(err.message);
            }
            throw err;
        }

        data.creatorId = (ideation && ideation.allowAnonymous) ? null : userId;
        if (ideation && ideation.allowAnonymous) data.sessionId = sessToken;
        data.source = Attachment.SOURCES.upload;

        return await db.transaction(async (t) => {
            const attachment = await Attachment.create(data, { transaction: t });
            await IdeaAttachment.create({
                ideaId: ideaId,
                attachmentId: attachment.id,
                type: attachmentType || IdeaAttachment.ATTACHMENT_TYPES.file
            }, { transaction: t });
            await cosActivities.createActivity(
                attachment,
                idea,
                { type: 'User', id: (ideation && ideation.allowAnonymous) ? null : userId, ip: ip },
                methodPath,
                t
            );

            return attachment.toJSON();
        });
    };

    const createIdeaAttachment = async function ({ topicId, ideationId, ideaId, userId, sessToken, name, type, source, size, link, ip, methodPath }) {
        const attachmentLimit = config.attachments.limit || 5;
        const idea = await Idea.findOne({
            where: { id: ideaId },
            include: [Attachment, ...ideaHierarchyInclude(topicId, ideationId)]
        });

        if (!idea) {
            throw DomainError.notFound();
        }
        const ideation = idea.Ideation;
        if (!isIdeaOwner(idea, ideation, userId, sessToken)) {
            throw DomainError.forbidden();
        }
        if (idea.Attachments && idea.Attachments.length >= attachmentLimit) {
            throw DomainError.badRequest('Idea attachment limit reached', 2);
        }
        if (source !== Attachment.SOURCES.upload && !link) {
            throw DomainError.badRequest('Missing attachment link');
        }
        if (!name) {
            throw DomainError.badRequest('Missing attachment name');
        }

        const { validateExternalAttachmentUrl } = app.get('util');
        if (!Object.values(Attachment.SOURCES).includes(source) || source === Attachment.SOURCES.upload || !validateExternalAttachmentUrl(source, link)) {
            throw DomainError.badRequest('Invalid link source');
        }

        const data = { name, type, size, source, link };
        data.creatorId = (ideation && ideation.allowAnonymous) ? null : userId;
        if (ideation && ideation.allowAnonymous) data.sessionId = sessToken;

        return await db.transaction(async (t) => {
            const attachment = await Attachment.create(data, { transaction: t });
            await IdeaAttachment.create({
                ideaId: ideaId,
                attachmentId: attachment.id,
                type: IdeaAttachment.ATTACHMENT_TYPES.file
            }, { transaction: t });
            await cosActivities.createActivity(
                attachment,
                idea,
                { type: 'User', id: (ideation && ideation.allowAnonymous) ? null : userId, ip: ip },
                methodPath,
                t
            );

            return attachment.toJSON();
        });
    };

    const updateIdeaAttachment = async function ({ topicId, ideationId, ideaId, attachmentId, name, userId, sessToken, ip, methodPath }) {
        if (!name) {
            throw DomainError.badRequest('Missing attachment name');
        }

        const attachment = await Attachment.findOne({
            where: { id: attachmentId },
            include: [{
                model: Idea,
                where: { id: ideaId },
                required: true,
                include: ideaHierarchyInclude(topicId, ideationId)
            }]
        });

        if (!attachment) {
            throw DomainError.notFound();
        }
        const idea = attachment.Ideas[0];
        const ideation = idea.Ideation;
        if (attachment.dataValues) {
            delete attachment.dataValues.Ideas;
        }

        if (!isIdeaOwner(idea, ideation, userId, sessToken)) {
            throw DomainError.forbidden();
        }

        attachment.name = name;

        return await db.transaction(async (t) => {
            await cosActivities.updateActivity(
                attachment,
                idea,
                { type: 'User', id: (ideation && ideation.allowAnonymous) ? null : userId, ip: ip },
                methodPath,
                t
            );
            await attachment.save({ transaction: t });

            return attachment.toJSON();
        });
    };

    const deleteIdeaAttachment = async function ({ topicId, ideationId, ideaId, attachmentId, userId, sessToken, ip, methodPath }) {
        const attachment = await Attachment.findOne({
            where: { id: attachmentId },
            include: [{
                model: Idea,
                where: { id: ideaId },
                required: true,
                include: ideaHierarchyInclude(topicId, ideationId)
            }]
        });

        if (!attachment) {
            throw DomainError.notFound();
        }
        const idea = attachment.Ideas[0];
        const ideation = idea.Ideation;
        if (attachment.dataValues) {
            delete attachment.dataValues.Ideas;
        }

        if (!isIdeaOwner(idea, ideation, userId, sessToken)) {
            throw DomainError.forbidden();
        }

        await db.transaction(async (t) => {
            if (attachment.source === Attachment.SOURCES.upload) {
                const link = new URL(attachment.link);
                await cosUpload.delete(link.pathname);
            }
            await cosActivities.deleteActivity(
                attachment,
                idea,
                { type: 'User', id: (ideation && ideation.allowAnonymous) ? null : userId, ip: ip },
                methodPath,
                t
            );
            await attachment.destroy({ transaction: t });
        });
    };

    const readIdeaAttachment = async function ({ topicId, ideationId, ideaId, attachmentId, userId, download }) {
        const attachment = await Attachment.findOne({
            where: { id: attachmentId },
            include: [{
                model: Idea,
                where: { id: ideaId },
                required: true,
                include: ideaHierarchyInclude(topicId, ideationId)
            }]
        });

        if (!attachment) {
            throw DomainError.notFound();
        }
        const idea = attachment.Ideas[0];
        if (idea.status === 'draft' && idea.authorId !== userId) {
            throw DomainError.notFound();
        }
        if (attachment.dataValues) {
            delete attachment.dataValues.Ideas;
        }

        if (attachment.source === Attachment.SOURCES.upload && download) {
            const allowed = await cosUpload.isAllowedDownloadUrl(attachment.link);
            if (!allowed) {
                throw DomainError.badRequest('Invalid attachment download URL');
            }
            const fileUrl = new URL(attachment.link);
            let filename = attachment.name;
            if (!filename.includes('.') || path.extname(filename) !== `.${attachment.type}`) {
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
        listIdeaAttachments,
        uploadIdeaAttachment,
        createIdeaAttachment,
        updateIdeaAttachment,
        deleteIdeaAttachment,
        readIdeaAttachment
    };
};
