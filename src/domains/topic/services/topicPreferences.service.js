'use strict';

const DomainError = require('../../../shared/utils/DomainError');
const { parseLimit, parseOffset } = require('../../../shared/utils/pagination');

/**
 * Topic user preferences (favourites and notification settings) workflows.
 *
 * @param {object} app Express/container application instance
 * @param {object} deps Dependencies from topicService
 * @param {Function} deps.getById Topic lookup helper
 * @param {Function} deps.addUserAsMember Idempotent participant helper
 * @returns {object}
 */
module.exports = function createTopicPreferencesService (app, { getById, addUserAsMember }) {
    const models = app.get('models');
    const db = models.sequelize;
    const Topic = models.Topic;
    const TopicFavourite = models.TopicFavourite;
    const UserNotificationSettings = models.UserNotificationSettings;
    const cosActivities = app.get('cosActivities');

    const addTopicFavourite = async function ({ topicId, userId }) {
        await db.transaction(async function (t) {
            await TopicFavourite.findOrCreate({
                where: {
                    topicId: topicId,
                    userId: userId
                },
                transaction: t
            });
        });
    };

    const removeTopicFavourite = async function ({ topicId, userId }) {
        const topicFavourite = await TopicFavourite.findOne({
            where: {
                userId: userId,
                topicId: topicId
            }
        });

        if (topicFavourite) {
            await db.transaction(async function (t) {
                await TopicFavourite.destroy({
                    where: {
                        userId: userId,
                        topicId: topicId
                    },
                    transaction: t
                });
            });
        }
    };

    const listUserTopicNotificationSettings = async function ({ userId, partnerId, orderBy, order, offset, limit, search }) {
        let sortOrder = order || 'ASC';
        if (sortOrder && ['asc', 'desc'].indexOf(sortOrder.toLowerCase()) === -1) {
            sortOrder = 'ASC';
        }

        let sortSql = ' ORDER BY ';
        if (orderBy) {
            switch (orderBy) {
                case 'title':
                    sortSql += ` t.title ${sortOrder} `;
                    break;
                default:
                    sortSql += ' t.title ASC ';
            }
        } else {
            sortSql = '';
        }

        const limitDefault = 10;
        const limitMax = 100;
        const parsedOffset = parseOffset(offset, 0);
        const parsedLimit = parseLimit(limit, limitDefault, limitMax, { overMaxStrategy: 'clamp' });

        let title = search;
        let where = `t."deletedAt" IS NULL
                    AND t.title IS NOT NULL
                    AND t.status NOT IN ('closed', 'draft')
                    AND NOT EXISTS (
                        SELECT 1 FROM "TopicReports" tr
                        WHERE tr."topicId" = t.id
                            AND tr."moderatedAt" IS NOT NULL
                            AND tr."resolvedAt" IS NULL
                            AND tr."deletedAt" IS NULL
                    )
                    AND COALESCE(tmup.level, tmgp.level, 'none')::"enum_TopicMemberUsers_level" > 'none' `;
        if (title) {
            title = `%${search}%`;
            where += ' AND t.title ILIKE :title ';
        }

        if (partnerId) {
            where += ' AND t."sourcePartnerId" = :partnerId ';
        }

        // Raw SQL: aggregates direct and group topic permissions alongside notification settings and window count
        const query = `
                SELECT
                     t.id AS "topicId",
                     t.title,
                     t.status,
                     t."sourcePartnerId",
                     t."sourcePartnerObjectId",
                     usn."allowNotifications",
                     usn."preferences",
                     count(*) OVER()::integer AS "countTotal"
                FROM "Topics" t
                LEFT JOIN (
                    SELECT
                        tmu."topicId",
                        tmu."userId",
                        tmu.level::text AS level
                    FROM "TopicMemberUsers" tmu
                    WHERE tmu."deletedAt" IS NULL
                ) AS tmup ON (tmup."topicId" = t.id AND tmup."userId" = :userId)
                LEFT JOIN (
                    SELECT
                        tmg."topicId",
                        gm."userId",
                        MAX(tmg.level)::text AS level
                    FROM "TopicMemberGroups" tmg
                        JOIN "Groups" g ON (g.id = tmg."groupId" AND g."deletedAt" IS NULL)
                        LEFT JOIN "GroupMemberUsers" gm ON (tmg."groupId" = gm."groupId")
                    WHERE tmg."deletedAt" IS NULL
                    AND gm."deletedAt" IS NULL
                    GROUP BY "topicId", "userId"
                ) AS tmgp ON (tmgp."topicId" = t.id AND tmgp."userId" = :userId)
                LEFT JOIN "UserNotificationSettings" usn ON usn."userId" = :userId AND usn."topicId" = t.id
                WHERE ${where}
                ${sortSql}
                LIMIT :limit
                OFFSET :offset
            ;`;
        const userSettings = await db.query(
            query,
            {
                replacements: {
                    userId: userId,
                    title: title,
                    partnerId,
                    offset: parsedOffset,
                    limit: parsedLimit
                },
                type: db.QueryTypes.SELECT,
                raw: true,
                nest: true
            }
        );

        if (userSettings.length) {
            return {
                count: userSettings[0].countTotal,
                rows: userSettings
            };
        }

        return {
            count: 0,
            rows: []
        };
    };

    const getUserTopicNotificationSettings = async function ({ userId, topicId }) {
        const userSettings = await UserNotificationSettings.findOne({
            where: {
                userId: userId,
                topicId: topicId
            }
        });

        return userSettings || {};
    };

    const upsertUserTopicNotificationSettings = async function ({ userId, actorUserId, topicId, settings, ip, methodPath }) {
        const allowedFields = ['topicId', 'allowNotifications', 'preferences'];
        const finalSettings = {};
        const sourceSettings = settings || {};

        Object.keys(sourceSettings).forEach((key) => {
            if (allowedFields.indexOf(key) > -1) finalSettings[key] = sourceSettings[key];
        });
        finalSettings.userId = userId;
        finalSettings.topicId = topicId;

        return await db.transaction(async function (t) {
            const topic = await getById(topicId);
            if (!topic) {
                throw DomainError.notFound();
            }

            if (topic.visibility === Topic.VISIBILITY.public && topic.status !== Topic.STATUSES.draft) {
                await addUserAsMember(userId, topicId, t);
            }

            let userSettings = await UserNotificationSettings.findOne({
                where: {
                    userId,
                    topicId
                }
            });
            if (!userSettings) {
                const savedSettings = await UserNotificationSettings.create(
                    finalSettings,
                    {
                        transaction: t
                    }
                );
                await cosActivities.createActivity(savedSettings, topic, {
                    type: 'User',
                    id: actorUserId,
                    ip: ip
                }, methodPath, t);
                userSettings = savedSettings;
            } else {
                userSettings.set(finalSettings);

                await cosActivities.updateActivity(userSettings, topic, {
                    type: 'User',
                    id: actorUserId,
                    ip: ip
                }, methodPath, t);

                await userSettings.save({ transaction: t });
            }

            return userSettings;
        });
    };

    const deleteUserTopicNotificationSettings = async function ({ userId, actorUserId, topicId, ip, methodPath }) {
        const topicPromise = getById(topicId);
        const userSettingsPromise = UserNotificationSettings.findOne({
            where: {
                userId: userId,
                topicId: topicId
            }
        });
        const [userSettings, topic] = await Promise.all([userSettingsPromise, topicPromise]);

        await UserNotificationSettings.destroy({
            where: {
                userId: userId,
                topicId: topicId
            },
            force: true
        });

        if (userSettings && topic) {
            await cosActivities.deleteActivity(userSettings, topic, {
                type: 'User',
                id: actorUserId,
                ip: ip
            }, methodPath);
        }
    };

    return {
        addTopicFavourite,
        removeTopicFavourite,
        listUserTopicNotificationSettings,
        getUserTopicNotificationSettings,
        upsertUserTopicNotificationSettings,
        deleteUserTopicNotificationSettings
    };
};
