'use strict';

const path = require('path');
const DomainError = require('../../../shared/utils/DomainError');

/**
 * Topic attachment workflows.
 *
 * @param {object} app Express/container application instance
 * @param {object} deps Dependencies from topicService
 * @param {Function} deps.getById Topic lookup helper
 * @param {Function} deps.getTopicAttachments Raw SQL topic attachments query helper
 * @returns {object}
 */
module.exports = function createTopicAttachmentsService (app, { getById, getTopicAttachments }) {
    const config = app.get('config');
    const models = app.get('models');
    const db = models.sequelize;
    const Topic = models.Topic;
    const TopicAttachment = models.TopicAttachment;
    const Attachment = models.Attachment;
    const cosActivities = app.get('cosActivities');
    const cosUpload = app.get('cosUpload');

    const uploadTopicAttachment = async function ({ topicId, userId, ip, methodPath, uploadFile }) {
        const attachmentLimit = config.attachments.limit || 5;
        const topic = await getById(topicId, null, {
            include: [Attachment]
        });

        if (!topic) {
            throw DomainError.badRequest('Matching topic not found', 1);
        }
        if (topic.Attachments && topic.Attachments.length >= attachmentLimit) {
            throw DomainError.badRequest('Topic attachment limit reached', 2);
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

        data.creatorId = userId;
        data.source = Attachment.SOURCES.upload;
        let attachment = Attachment.build(data);

        await db.transaction(async function (t) {
            attachment = await attachment.save({ transaction: t });
            await TopicAttachment.create(
                {
                    topicId: topicId,
                    attachmentId: attachment.id
                },
                {
                    transaction: t
                }
            );
            await cosActivities.addActivity(
                attachment,
                {
                    type: 'User',
                    id: userId,
                    ip: ip
                },
                null,
                topic,
                methodPath,
                t
            );
        });

        return attachment.toJSON();
    };

    const createTopicAttachment = async function ({ topicId, userId, name, type, source, size, link, ip, methodPath }) {
        const attachmentLimit = config.attachments.limit || 5;
        if (source !== Attachment.SOURCES.upload && !link) {
            throw DomainError.badRequest('Missing attachment link');
        }
        if (!name) {
            throw DomainError.badRequest('Missing attachment name');
        }

        const topic = await getById(topicId, null, {
            include: [Attachment]
        });
        if (!topic) {
            throw DomainError.badRequest('Matching topic not found', 1);
        }
        if (topic.Attachments && topic.Attachments.length >= attachmentLimit) {
            throw DomainError.badRequest('Topic attachment limit reached', 2);
        }

        const { validateExternalAttachmentUrl } = app.get('util');
        if (!Object.values(Attachment.SOURCES).includes(source) || source === Attachment.SOURCES.upload || !validateExternalAttachmentUrl(source, link)) {
            throw DomainError.badRequest('Invalid link source');
        }

        let attachment = Attachment.build({
            name: name,
            type: type,
            size: size,
            source: source,
            creatorId: userId,
            link: link
        });

        await db.transaction(async function (t) {
            attachment = await attachment.save({ transaction: t });
            await TopicAttachment.create(
                {
                    topicId: topicId,
                    attachmentId: attachment.id
                },
                {
                    transaction: t
                }
            );
            await cosActivities.addActivity(
                attachment,
                {
                    type: 'User',
                    id: userId,
                    ip: ip
                },
                null,
                topic,
                methodPath,
                t
            );
        });

        return attachment.toJSON();
    };

    const updateTopicAttachment = async function ({ topicId, attachmentId, name, userId, ip, methodPath }) {
        if (!name) {
            throw DomainError.badRequest('Missing attachment name');
        }

        const attachment = await Attachment.findOne({
            where: {
                id: attachmentId
            },
            include: [{
                model: Topic,
                where: { id: topicId },
                required: true
            }]
        });

        if (!attachment) {
            throw DomainError.notFound();
        }

        attachment.name = name;

        await db.transaction(async function (t) {
            const topic = attachment.Topics[0];
            if (attachment.dataValues) {
                delete attachment.dataValues.Topics;
            }

            await cosActivities.updateActivity(
                attachment,
                topic,
                {
                    type: 'User',
                    id: userId,
                    ip: ip
                },
                methodPath,
                t
            );

            await attachment.save({
                transaction: t
            });
        });

        return attachment.toJSON();
    };

    const deleteTopicAttachment = async function ({ topicId, attachmentId, userId, ip, methodPath }) {
        const attachment = await Attachment.findOne({
            where: {
                id: attachmentId
            },
            include: [{
                model: Topic,
                where: { id: topicId },
                required: true
            }]
        });

        if (!attachment) {
            throw DomainError.notFound();
        }

        const topic = attachment.Topics[0];
        if (attachment.dataValues) {
            delete attachment.dataValues.Topics;
        }

        await db.transaction(async function (t) {
            if (attachment.source === Attachment.SOURCES.upload) {
                const link = new URL(attachment.link);
                await cosUpload.delete(link.pathname);
            }
            await cosActivities.deleteActivity(attachment, topic, {
                type: 'User',
                id: userId,
                ip: ip
            }, methodPath, t);

            await attachment.destroy({ transaction: t });
        });
    };

    const listTopicAttachments = async function (topicId) {
        const attachments = await getTopicAttachments(topicId);

        return {
            count: attachments.length,
            rows: attachments
        };
    };

    const readTopicAttachment = async function ({ topicId, attachmentId, download }) {
        const attachment = await Attachment.findOne({
            where: {
                id: attachmentId
            },
            include: [{
                model: Topic,
                where: { id: topicId },
                required: true,
                attributes: ['id']
            }]
        });

        if (!attachment) {
            throw DomainError.notFound();
        }
        if (attachment.dataValues) {
            delete attachment.dataValues.Topics;
        }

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
        uploadTopicAttachment,
        createTopicAttachment,
        updateTopicAttachment,
        deleteTopicAttachment,
        listTopicAttachments,
        readTopicAttachment
    };
};
