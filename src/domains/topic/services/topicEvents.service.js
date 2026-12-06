'use strict';

const DomainError = require('../../../shared/utils/DomainError');

/**
 * Topic follow-up events workflows.
 *
 * @param {object} app Express/container application instance
 * @returns {object}
 */
module.exports = function createTopicEventsService (app) {
    const models = app.get('models');
    const db = models.sequelize;
    const Topic = models.Topic;
    const TopicEvent = models.TopicEvent;
    const cosActivities = app.get('cosActivities');

    const createTopicEvent = async function ({ topicId, subject, text, userId, ip, methodPath }) {
        const topic = await Topic.findOne({
            where: {
                id: topicId
            }
        });
        if (!topic) {
            throw DomainError.notFound();
        }
        if (topic.status === Topic.STATUSES.closed) {
            throw DomainError.forbidden();
        }

        return await db.transaction(async function (t) {
            const event = await TopicEvent.create(
                {
                    topicId: topicId,
                    subject: subject,
                    text: text
                },
                {
                    transaction: t
                }
            );
            const actor = {
                type: 'User',
                ip: ip
            };

            if (userId) {
                actor.id = userId;
            }

            await cosActivities.createActivity(
                event,
                topic,
                actor,
                methodPath,
                t
            );

            return event.toJSON();
        });
    };

    const updateTopicEvent = async function ({ topicId, eventId, subject, text, userId, ip, methodPath }) {
        const topic = await Topic.findOne({
            where: {
                id: topicId
            }
        });
        if (!topic) {
            throw DomainError.notFound();
        }
        if (topic.status === Topic.STATUSES.closed) {
            throw DomainError.forbidden();
        }

        const event = await TopicEvent.findOne({
            where: {
                id: eventId,
                topicId: topicId
            }
        });
        if (!event) {
            throw DomainError.notFound();
        }

        return await db.transaction(async function (t) {
            event.set({
                subject: subject,
                text: text
            });

            await cosActivities.updateActivity(event, topic, {
                type: 'User',
                id: userId,
                ip: ip
            }, methodPath, t);

            await event.save({ transaction: t });

            return event.toJSON();
        });
    };

    const listTopicEvents = async function (topicId) {
        const events = await TopicEvent.findAll({
            where: {
                topicId: topicId
            },
            order: [['createdAt', 'DESC']]
        });

        return {
            count: events.length,
            rows: events
        };
    };

    const deleteTopicEvent = async function ({ topicId, eventId, userId, ip, methodPath }) {
        const event = await TopicEvent.findOne({
            where: {
                id: eventId,
                topicId: topicId
            },
            include: [Topic]
        });

        if (!event) {
            throw DomainError.notFound();
        }

        await db.transaction(async function (t) {
            await cosActivities.deleteActivity(event, event.Topic, {
                type: 'User',
                id: userId,
                ip: ip
            }, methodPath, t);

            await TopicEvent.destroy({
                where: {
                    id: eventId,
                    topicId: topicId
                },
                transaction: t
            });
        });
    };

    return {
        createTopicEvent,
        updateTopicEvent,
        listTopicEvents,
        deleteTopicEvent
    };
};
