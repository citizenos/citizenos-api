'use strict';

const DomainError = require('../../../shared/utils/DomainError');

/**
 * Topic-to-Group membership request workflows.
 *
 * @param {object} app Express/container application instance
 * @returns {object}
 */
module.exports = function createGroupRequestsService (app) {
    const models = app.get('models');
    const db = models.sequelize;
    const Op = db.Sequelize.Op;
    const cosActivities = app.get('cosActivities');
    const emailLib = app.get('email');
    const getAccessService = () => app.get('accessService') || app.get('permissionsService');

    const Group = models.Group;
    const Topic = models.Topic;
    const User = models.User;
    const TopicMemberGroup = models.TopicMemberGroup;
    const GroupMemberUser = models.GroupMemberUser;
    const Request = models.Request;

    const getActivityContextStr = (activityContext) => (
        activityContext ? (activityContext.method + ' ' + activityContext.path) : ''
    );

    const createTopicRequests = async function ({ groupId, userId, topics: rawTopics, activityContext }) {
        let topics = rawTopics;
        const type = 'addTopicGroup';

        if (!Array.isArray(topics)) {
            topics = [topics];
        }
        if (!topics.length) {
            throw DomainError.badRequest();
        }
        const message = topics[0].text;
        const activityContextStr = getActivityContextStr(activityContext);

        // Need the Group just for the activity
        const group = await Group.findOne({
            where: {
                id: groupId
            }
        });
        if (!group) {
            throw DomainError.notFound('Group not found');
        }

        let createdRequests = [];
        const requestsToEmail = [];
        const accessService = getAccessService();

        await db.transaction(async (t) => {
            const createRequestPromises = topics.map(async (request) => {
                const hasAccess = await accessService._topicPermission(request.topicId, userId, TopicMemberGroup.LEVELS.admin);
                if (hasAccess && hasAccess.topic.permissions.level === TopicMemberGroup.LEVELS.admin) {
                    const topicMember = await TopicMemberGroup.findOne({
                        where: {
                            topicId: request.topicId,
                            groupId: groupId
                        },
                        transaction: t
                    });
                    if (!topicMember) {
                        const data = {
                            type,
                            creatorId: userId,
                            topicId: request.topicId,
                            groupId: groupId,
                            text: message,
                            level: request.level
                        };
                        const existing = await Request.findOne({
                            where: {
                                creatorId: userId,
                                topicId: request.topicId,
                                groupId: groupId,
                                acceptedAt: {
                                    [Op.eq]: null
                                },
                                rejectedAt: {
                                    [Op.eq]: null
                                }
                            },
                            transaction: t
                        });
                        if (existing) {
                            data.id = existing.id;
                        }
                        const newRequest = await Request.upsert(data, { transaction: t });
                        const topic = await Topic.findOne({ where: { id: request.topicId }, transaction: t });
                        await cosActivities.offerActivity(
                            topic,
                            group,
                            {
                                type: 'User',
                                id: userId,
                                ip: activityContext?.ip
                            },
                            activityContextStr,
                            t
                        );

                        requestsToEmail.push(newRequest[0]);
                        const resObject = newRequest[0].toJSON();
                        resObject.topic = {
                            id: topic.id,
                            title: topic.title,
                            visibility: topic.visibility,
                            creator: {}
                        };
                        return resObject;
                    }
                }
            });

            createdRequests = await Promise.all(createRequestPromises);
            createdRequests = createdRequests.filter((res) => !!res);
        });

        for (const reqItem of requestsToEmail) {
            try {
                await emailLib.sendRequestAddTopicGroup(reqItem);
            } catch (emailErr) {
                app.get('logger')?.error('Failed to send request add topic group email:', emailErr);
            }
        }

        if (!createdRequests.length) {
            throw DomainError.badRequest('No requests were created. Possibly because no valid topicId-s were provided.', 1);
        }

        return {
            count: createdRequests.length,
            rows: createdRequests
        };
    };

    const listTopicRequests = async function ({ groupId }) {
        return Request.findAndCountAll({
            where: {
                groupId: groupId,
                topicId: {
                    [Op.ne]: null
                },
                acceptedAt: {
                    [Op.eq]: null
                },
                rejectedAt: {
                    [Op.eq]: null
                }
            },
            include: [
                {
                    model: User,
                    as: 'creator',
                    attributes: ['id', 'name', 'company']
                },
                {
                    model: Topic,
                    attributes: ['id', 'title', 'visibility', 'creatorId'],
                    required: true,
                    include: [
                        {
                            model: User,
                            as: 'creator',
                            attributes: ['id', 'name', 'company']
                        }
                    ]
                }
            ]
        });
    };

    const getTopicRequest = async function ({ groupId, requestId, userId }) {
        const { _groupPermission: _hasPermission } = getAccessService();
        const isGroupAdmin = await _hasPermission(groupId, userId, GroupMemberUser.LEVELS.admin);
        const request = await Request.findOne({
            where: {
                id: requestId,
                groupId: groupId
            },
            include: [
                {
                    model: Topic,
                    attributes: ['id', 'title'],
                    required: true
                }
            ]
        });

        if (!request) {
            throw DomainError.notFound();
        }

        if (request.creatorId === userId || isGroupAdmin) {
            return request.toJSON();
        }

        throw DomainError.forbidden('Insufficient permissions');
    };

    const updateTopicRequest = async function ({ groupId, requestId, level, userId }) {
        if (!level || !Object.values(TopicMemberGroup.LEVELS).includes(level)) {
            throw DomainError.badRequest(`Invalid level "${level}"`);
        }

        const request = await Request.findOne({
            where: {
                id: requestId,
                groupId: groupId
            }
        });

        if (!request) {
            throw DomainError.notFound();
        }

        const isTopicAdmin = await getAccessService()._topicPermission(request.topicId, userId, TopicMemberGroup.LEVELS.admin, false);
        const levels = Object.values(TopicMemberGroup.LEVELS);
        const currentIdx = levels.indexOf(request.level);
        const nextIdx = levels.indexOf(level);

        if (isTopicAdmin || request.creatorId === userId) {
            request.level = level;
            await request.save();
            return request;
        }

        const { _groupPermission: _hasPermission } = getAccessService();
        const isGroupAdmin = await _hasPermission(groupId, userId, GroupMemberUser.LEVELS.admin);
        if (isGroupAdmin && nextIdx <= currentIdx) {
            request.level = level;
            await request.save();
            return request;
        }

        throw DomainError.forbidden('Insufficient permissions');
    };

    const deleteTopicRequest = async function ({ groupId, requestId, userId }) {
        const { _groupPermission: _hasPermission } = getAccessService();
        const isGroupAdmin = await _hasPermission(groupId, userId, GroupMemberUser.LEVELS.admin);
        const request = await Request.findOne({
            where: {
                id: requestId,
                groupId: groupId
            }
        });

        if (!request) {
            throw DomainError.notFound();
        }

        if (request.creatorId === userId || isGroupAdmin) {
            await request.destroy();
            return;
        }

        throw DomainError.forbidden('Insufficient permissions');
    };

    const acceptTopicRequest = async function ({ groupId, requestId, userId, activityContext }) {
        const activityContextStr = getActivityContextStr(activityContext);
        let foundRequest;

        await db.transaction(async (t) => {
            const request = await Request.findOne({
                where: {
                    id: requestId,
                    groupId: groupId
                },
                transaction: t
            });
            if (!request) {
                throw DomainError.notFound();
            }
            foundRequest = request;

            if (request.acceptedAt === null && request.rejectedAt === null) {
                const group = await Group.findOne({
                    where: {
                        id: request.groupId
                    }
                });
                const topic = await Topic.findOne({
                    where: {
                        id: request.topicId
                    },
                    attributes: ['id', 'title']
                });

                const existingMember = await TopicMemberGroup.findOne({
                    where: {
                        groupId: request.groupId,
                        topicId: request.topicId
                    },
                    paranoid: false,
                    transaction: t
                });
                if (existingMember) {
                    if (existingMember.deletedAt) {
                        await existingMember.restore({ transaction: t });
                    }
                    existingMember.level = request.level;
                    await existingMember.save({ transaction: t });
                } else {
                    await TopicMemberGroup.create({
                        groupId: request.groupId,
                        topicId: request.topicId,
                        level: request.level
                    }, { transaction: t });
                }

                request.acceptedAt = new Date();
                await request.save({
                    transaction: t
                });

                await cosActivities.acceptRequestActivity(
                    request,
                    topic,
                    {
                        type: 'User',
                        id: userId,
                        ip: activityContext?.ip
                    },
                    group,
                    activityContextStr,
                    t
                );
            }
        });

        return foundRequest;
    };

    const rejectTopicRequest = async function ({ groupId, requestId, userId, activityContext }) {
        const activityContextStr = getActivityContextStr(activityContext);
        let foundRequest;

        await db.transaction(async (t) => {
            const request = await Request.findOne({
                where: {
                    id: requestId,
                    groupId: groupId
                },
                transaction: t
            });
            if (!request) {
                throw DomainError.notFound();
            }
            foundRequest = request;

            if (request.acceptedAt === null && request.rejectedAt === null) {
                const group = await Group.findOne({
                    where: {
                        id: request.groupId
                    }
                });
                const topic = await Topic.findOne({
                    where: {
                        id: request.topicId
                    },
                    attributes: ['id', 'title']
                });

                request.rejectedAt = new Date();
                await request.save({
                    transaction: t
                });

                await cosActivities.rejectRequestActivity(
                    request,
                    topic,
                    {
                        type: 'User',
                        id: userId,
                        ip: activityContext?.ip
                    },
                    group,
                    activityContextStr,
                    t
                );
            }
        });

        return foundRequest;
    };

    return {
        createTopicRequests,
        listTopicRequests,
        getTopicRequest,
        updateTopicRequest,
        deleteTopicRequest,
        acceptTopicRequest,
        rejectTopicRequest
    };
};
