'use strict';


module.exports = function (app) {
    const jsonpatch = require('fast-json-patch');
    const _ = require('lodash');
    const models = app.get('models');
    const db = models.sequelize;
    const Topic = models.Topic;
    const User = models.User;
    const Request = models.Request;
    const logger = app.get('logger');
    const getAccessService = () => app.get('accessService') || app.get('permissionsService');

    const parseActivity = async function (activity) {
        if (activity.data.type === 'Update' && Array.isArray(activity.data.result)) {
            const resultItems = [];
            if (activity.data.origin['@type'] === 'Topic') {
                activity.data.origin.description = null;
            }
            const resultObject = _.cloneDeep(activity.data.origin);
            activity.data.resultObject = jsonpatch.applyPatch(resultObject, activity.data.result).newDocument;
            activity.data.result.forEach(function (item) {
                const field = item.path.split('/')[1];
                if (['deletedById', 'deletedByReportId', 'edits'].indexOf(field) > -1) {
                    item = null;
                } else {
                    const change = _.find(resultItems, function (resItem) {
                        return resItem.path.indexOf(field) > -1;
                    });

                    if (!change) {
                        resultItems.push(item);
                    } else if (item.value) {
                        if (!Array.isArray(change.value)) {
                            change.value = [change.value];
                        }
                        change.value.push(item.value);
                    }
                }
            });
            activity.data.result = resultItems;
        }
        buildActivityString(activity);
        activity = await getActivityValues(activity);
        return activity;
    }
    const getActivityUsers = async function (data, values) {
        if (data.actor) {
            values.userName = data.actor.name;
            if (!data.actor.name) {
                if (data.actor.id) {
                    const actor = await User.findOne({ where: { id: data.actor.id } });
                    values.userName = actor?.name;
                } else {
                    values.userName = 'Anonymous';
                }
            }
        }
        Object.values(data).forEach((value) => {
            if (!value || typeof value !== 'object') return;
            values.userName2 = value.userName || value[0]?.userName;
            if (value['@type'] === 'User') {
                return values.userName2 = value.name;
            } else if (Array.isArray(value) && value.length > 0 && value[0] && typeof value[0] === 'object' && value[0]['@type'] === 'User') {
                values.userName2 = value[0].name;
            }
        });
    };

    const getActivityTopicTitle = async function (data, topicIds) {
        const target = data.target;
        const origin = data.origin;
        if (['Topic', 'VoteFinalContainer'].indexOf(data['@type']) > -1 && data.title) {
            return data.title;
        }
        if (data.object && data.object['@type'] === 'Topic' && data.object.title) {
            return data.object.title;
        }
        if (data.resultObject && data.resultObject['@type'] === 'Topic' && data.resultObject.title) {
            return data.resultObject.title;
        }
        if (data.object && data.object.object && data.object.object['@type'] === 'Topic' && data.object.object.title) {
            return data.object.object.title;
        }
        const primaryObject = Array.isArray(data.object) ? data.object[0] : data.object;
        const title = data?.topicTitle || primaryObject?.topicTitle || target?.title || target?.topicTitle || origin?.title || origin?.topicTitle;
        if (title) return title;

        if (!Array.isArray(topicIds) || !topicIds.length) {
            return null;
        }

        const topic = await Topic.findOne({
            where: {
                id: topicIds
            },
            attributes: ['title']
        });

        return topic?.title;
    };

    const getActivityDescription = function (dataobject, data) {
        if (dataobject && (dataobject['@type'] === 'Comment' || dataobject.text)) {
            return dataobject.text;
        }
        if (data.target && data.target['@type'] === 'Comment') {
            return data.target.text;
        }
    };

    const getActivityGroupName = function (data) {
        let groupName = null;
        Object.values(data).forEach((value) => {
            if (!value || typeof value !== 'object') return;
            if (value.groupName) {
                groupName = value.groupName;
            } else if (value['@type'] === 'Group') {
                groupName = value.name;
            } else if (Array.isArray(value) && value.length > 0 && value[0] && typeof value[0] === 'object' && value[0]['@type'] === 'Group') {
                groupName = value[0].name;
            }
        });
        return groupName;
    };

    const getActivityAttachmentName = function (dataobject) {
        if (dataobject && (dataobject['@type'] === 'Attachment' || dataobject.name)) {
            return dataobject.name;
        }
    };

    const getAactivityUserConnectionName = function (dataobject) {
        if (dataobject && dataobject['@type'] === 'UserConnection') {
            return 'NOTIFICATION_USERCONNECTION_CONNECTION_NAME_:connectionId'
                .replace(':connectionId', dataobject.connectionId)
                .toUpperCase();
        }
    };

    const getActivityUserLevel = function (data, values) {
        let levelKeyPrefix = 'NOTIFICATIONS.NOTIFICATION_TOPIC_LEVELS_';
        let levelKey;

        if (data.actor?.level) {
            levelKey = levelKeyPrefix + data.actor.level;
        } else if (data.target?.level) { // Invite to Topic has target User - https://github.com/citizenos/citizenos-fe/issues/112
            levelKey = levelKeyPrefix + data.target.level;
        }

        if (levelKey && levelKey !== levelKeyPrefix) {
            values.accessLevel = levelKey.toUpperCase();
        }
    };

    const getCategoryTranslationKeys = function (catInput) {
        if (Array.isArray(catInput)) {
            const translationKeys = [];
            catInput.forEach(function (category) {
                translationKeys.push(`TXT_TOPIC_CATEGORY_${category.toUpperCase()}`);
            });

            return translationKeys;
        }

        return 'TXT_TOPIC_CATEGORY_' + catInput.toUpperCase();
    };

    const getUpdatedTranslations = function (activity) {
        activity.values.groupItems = activity.values.groupItems || {};
        activity.data.result.forEach((item) => {
            if (!item || !item.path) return;
            const fieldName = item.path.split('/')[1];
            let previousValue = activity.data.origin[fieldName];
            let newValue = activity.data.resultObject[fieldName];
            let previousValueKey = null;
            let newValueKey = null;
            let fieldNameKey = null;
            const originType = activity.data.origin['@type'];
            if (['Topic', 'Comment', 'CommentVote'].indexOf(originType) > -1) {
                fieldNameKey = `NOTIFICATIONS.NOTIFICATION_${originType.toUpperCase()}_FIELD_${fieldName.toUpperCase()}`;
            }

            if (Array.isArray(previousValue) && previousValue.length === 0) {
                previousValue = '';
            }

            if (previousValue || newValue) {
                if (originType === 'Topic') {
                    if (fieldName === 'status' || fieldName === 'visibility') {
                        if (previousValue) {
                            previousValueKey = `NOTIFICATIONS.NOTIFICATION_TOPIC_FIELD_${fieldName.toUpperCase()}_${previousValue.toUpperCase()}`;
                        }
                        if (newValue) {
                            newValueKey = `NOTIFICATIONS.NOTIFICATION_TOPIC_FIELD_${fieldName.toUpperCase()}_${newValue.toUpperCase()}`;
                        }
                    }
                    if (fieldName === 'categories') {
                        if (previousValue) {
                            previousValueKey = getCategoryTranslationKeys(previousValue);
                        }
                        if (newValue) {
                            newValueKey = getCategoryTranslationKeys(newValue);
                        }
                    }
                }

                if (originType === 'CommentVote' && fieldName === 'value') {
                    const values = {
                        '-1': 'DOWN',
                        0: 'REMOVE',
                        1: 'UP'
                    }
                    if (previousValue === 0 || previousValue) {
                        previousValueKey = `NOTIFICATIONS.NOTIFICATION_COMMENTVOTE_FIELD_VALUE_${values[previousValue]}`;
                    }
                    if (newValue === 0 || newValue) {
                        newValueKey = `NOTIFICATIONS.NOTIFICATION_COMMENTVOTE_FIELD_VALUE_${values[newValue]}`;
                    }
                }

                if (originType === 'Comment' && newValue) {
                    newValueKey = `NOTIFICATION_COMMENT_FIELD_${fieldName.toUpperCase()}_${String(newValue).toUpperCase()}`
                }
            }
            activity.values.previousValue = previousValueKey || previousValue;
            if (fieldNameKey) {
                activity.values.groupItems[fieldNameKey] = {
                    previousValue: previousValueKey || previousValue,
                    newValue: newValueKey || newValue
                };
            }
            activity.values.newValue = newValueKey || newValue;
        });

        const groupKeys = Object.keys(activity.values.groupItems);
        activity.values.groupCount = groupKeys.length;
        if (groupKeys.length > 1) {
            activity.string += '_USERACTIVITYGROUP';
        } else if (groupKeys.length === 1) {
            activity.values.fieldName = groupKeys[0];
            if (activity.data.origin?.['@type'] === 'Topic' && groupKeys[0] === 'NOTIFICATIONS.NOTIFICATION_TOPIC_FIELD_STATUS') {
                activity.string += '_STATUS';
            }
        }
    };

    const getActivityValues = async function (activity) {
        const values = {};
        if (activity.data.object) {
            let dataobject = activity.data.object;
            if (Array.isArray(dataobject)) {
                dataobject = dataobject[0];
            }
            await getActivityUsers(activity.data, values);
            values.topicTitle = await getActivityTopicTitle(activity.data, activity.topicIds);
            values.description = getActivityDescription(dataobject, activity.data);
            values.groupName = getActivityGroupName(activity.data);
            values.attachmentName = getActivityAttachmentName(dataobject);
            values.connectionName = getAactivityUserConnectionName(dataobject);
            getActivityUserLevel(activity.data, values);

            if (dataobject['@type'] === 'CommentVote' && activity.data.type === 'Create') {
                let str = 'NOTIFICATIONS.NOTIFICATION_COMMENTVOTE_FIELD_VALUE_';
                let val = 'UP';
                if (dataobject.value === -1) {
                    val = 'DOWN';
                } else if (dataobject.value === 0) {
                    val = 'REMOVE';
                }
                values.reaction = str + val;
            }
        }
        activity.values = values;
        if (activity.data.type === 'Update') {
            getUpdatedTranslations(activity);
        }

        return activity;
    };

    const buildActivityString = function (activity) {
        const keys = Object.keys(activity.data);
        const stringparts = ['NOTIFICATION'];
        if (keys.indexOf('actor') > -1) {
            stringparts.push(activity.data.actor.type);
        }

        if (keys.indexOf('type') > -1) {
            stringparts.push(activity.data.type);
        }

        // TODO: Maybe should implement recursive checking of "object", "origin", "target"  right now hardcoded to 2 levels because of Invite/Accept - https://github.com/citizenos/citizenos-fe/issues/112
        if (keys.indexOf('object') > -1) {
            if (Array.isArray(activity.data.object)) {
                stringparts.push(activity.data.object[0]['@type']);
            } else if (activity.data.object['@type']) {
                stringparts.push(activity.data.object['@type']);
            } else {
                stringparts.push(activity.data.object.type);
            }

            if (activity.data.object.object) { // Originally created to support Accept activity - https://www.w3.org/TR/activitystreams-vocabulary/#dfn-accept
                stringparts.push(activity.data.object.object['@type']);
            }
        }

        if (keys.indexOf('origin') > -1) {
            if (keys.indexOf('object') > -1 && (Array.isArray(activity.data.object) && activity.data.object[0]['@type'] === activity.data.origin['@type']
                || activity.data.object['@type'] === activity.data.origin['@type'])) { //ignore duplicate stringparts
            } else if (Array.isArray(activity.data.origin)) {
                stringparts.push(activity.data.origin[0]['@type']);
            } else {
                stringparts.push(activity.data.origin['@type']);
            }
            if (activity.data.object && activity.data.object['@type'] && activity.data.result?.length && activity.data.result[0]?.path?.indexOf('level') > -1 && activity.data.result[0]?.value === 'none') {
                stringparts.push('none');
            }
        }

        if (keys.indexOf('target') > -1 && activity.data.target) {
            const primaryObjectType = Array.isArray(activity.data.object)
                ? activity.data.object[0]?.['@type']
                : activity.data.object?.['@type'];
            if (!(activity.data.type === 'Update' && activity.data.target['@type'] === primaryObjectType)) {
                stringparts.push(activity.data.target['@type']);
            }
        }

        if (keys.indexOf('inReplyTo') > -1) {
            stringparts.push('IN_REPLY_TO');
            stringparts.push(activity.data.inReplyTo['@type'])
        }

        if (activity.data.object && activity.data.object['@type'] && activity.data.object['@type'] === 'CommentVote' && activity.data.type !== 'Delete') {
            let val = 'up';
            if ((activity.data.resultObject && activity.data.resultObject.value === -1) || (!activity.data.resultObject && activity.data.object.value === -1)) {
                val = 'down';
            }
            if (activity.data.resultObject && activity.data.resultObject.value === 0) {
                val = 'remove';
            }
            stringparts.push(val);
        }
        activity.string = `NOTIFICATIONS.${stringparts.join('_').toUpperCase()}`;
        /*   if (Object.keys(activity.values?.groupItems).length > 1) {
               activity.string += '_USERACTIVITYGROUP';
           }*/
        return activity.string;
    };

    const getGroupMemberUsers = async (groupIds, activityType) => {
        try {
            const memberIds = await getAccessService().getGroupMemberUserIds(groupIds);
            if (!memberIds.length) return [];
            const matchedUsers = await filterUsersBySettings(memberIds, [], groupIds, activityType);
            return matchedUsers.map((u) => u.id);
        } catch (err) {
            logger.error(err);
            return [];
        }
    };
    const getTopicMemberUsers = async (topicIds, activityType) => {
        try {
            const memberIds = await getAccessService().getTopicMemberUserIds(topicIds);
            if (!memberIds.length) return [];
            const matchedUsers = await filterUsersBySettings(memberIds, topicIds, [], activityType);
            return matchedUsers.map((u) => u.id);
        } catch (err) {
            logger.error(err);
            return [];
        }
    };

    const ACTIVITY_TYPE_PREFERENCE_ALIASES = {
        IdeationIdea: ['Idea', 'IdeationIdea'],
        IdeationFolder: ['TopicIdeation', 'Ideation', 'IdeationFolder', 'Folder'],
        Folder: ['TopicIdeation', 'Ideation', 'Folder'],
        FolderIdea: ['TopicIdeation', 'Ideation', 'Idea', 'FolderIdea'],
        TopicComment: ['TopicComment', 'DiscussionComment'],
        TopicDiscussion: ['TopicDiscussion', 'Discussion'],
        TopicIdeation: ['TopicIdeation', 'Ideation'],
        TopicVote: ['TopicVoteList', 'TopicVote'],
        VoteDelegation: ['TopicVoteList', 'VoteDelegation']
    };

    const getPreferenceKeys = (activityType) => {
        if (!activityType) return [];
        return ACTIVITY_TYPE_PREFERENCE_ALIASES[activityType] || [activityType];
    };

    const isDraftActivity = (activity) => {
        const data = activity?.data;
        if (!data || !data.object) return false;
        const obj = Array.isArray(data.object) ? data.object[0] : data.object;
        if (!obj || typeof obj !== 'object') return false;

        if (data.type === 'Update' && Array.isArray(data.result)) {
            const statusPatch = [...data.result].reverse().find((item) => item && item.path === '/status');
            if (statusPatch && statusPatch.value !== undefined) {
                return statusPatch.value === 'draft';
            }
            return obj.status === 'draft';
        }

        return obj.status === 'draft';
    };

    const filterUsersBySettings = async (userIds, topicIds, groupIds, activityType) => {
        userIds = userIds.filter((item) => typeof item === 'string' && item.length > 0);
        try {
            const hasTopics = Array.isArray(topicIds) && topicIds.length > 0;
            const hasGroups = Array.isArray(groupIds) && groupIds.length > 0;
            const preferenceKeys = getPreferenceKeys(activityType);
            if (!userIds.length || (!hasTopics && !hasGroups) || !preferenceKeys.length) return [];
            const conditions = [];
            if (hasTopics) conditions.push(`usn."topicId" IN (:topicIds)`);
            if (hasGroups) conditions.push(`usn."groupId" IN (:groupIds)`);
            const where = `(${conditions.join(' OR ')})`;
            const preferenceCondition = preferenceKeys
                .map((key, idx) => `usn.preferences->> :prefKey${idx} = 'true'`)
                .join(' OR ');
            const replacements = {
                userIds,
                topicIds,
                groupIds
            };
            preferenceKeys.forEach((key, idx) => {
                replacements[`prefKey${idx}`] = key;
            });

            const users = await db
                .query(`
                SELECT DISTINCT
                    u.id,
                    u.name,
                    u.language,
                    u.email
                FROM "Users" u
                JOIN
                    "UserNotificationSettings" usn
                    ON usn."userId" = u.id
                AND ${where}
                AND (${preferenceCondition}) AND usn."allowNotifications" = true AND usn."deletedAt" IS NULL
                AND u.id IN (:userIds)
            ;`,
                    {
                        replacements,
                        type: db.QueryTypes.SELECT,
                        raw: true,
                        nest: true
                    });

            return users;
        } catch (err) {
            logger.error(err);
            return [];
        }
    };

    const getActivityType = (activity) => {
        let target = activity.data.target?.['@type'] || '';
        if (!target && activity.data.type === 'Delete') {
            target = activity.data.origin?.['@type'] || '';
        }
        const object = activity.data.object?.['@type'] || (activity.data.object?.[0] && activity.data.object[0]['@type']) || (activity.data.object?.object && activity.data.object.object['@type']) || '';

        if (object.indexOf(target) > -1) {
            return object;
        }

        return (`${target}${object}`);
    }

    const getRelatedUsers = async (activity) => {
        const activityType = getActivityType(activity);

        getRelatedItemIds(activity);
        let users = activity.userIds || [];
        if (activity.topicIds?.length) {
            const topicusers = await getTopicMemberUsers(activity.topicIds, activityType);
            users = users.concat(topicusers);
        }
        if (activity.groupIds?.length) {
            const groupUsers = await getGroupMemberUsers(activity.groupIds, activityType);
            users = users.concat(groupUsers);
        }

        if (users.length) {
            users = Array.from(new Set(users));
            users = await filterUsersBySettings(users, activity.topicIds, activity.groupIds, activityType);
        }

        if (activity.data.object['@type'] === 'Request' && ['Accept', 'Reject'].indexOf(activity.data.type) > -1) {
            const request = await Request.findOne({
                where: {
                    id: activity.data.object.id
                },
                include: [
                    {
                        model: User,
                        attributes: ['id', 'name', 'email', 'imageUrl', 'language'],
                        as: 'creator',
                        required: true
                    }
                ]
            });
            if (request?.creator && !users.some((u) => u.id === request.creator.id)) {
                users.push(request.creator.toJSON ? request.creator.toJSON() : request.creator);
            }
        }

        users = users.filter((user) => {
            return user.id !== activity.actorId;
        });

        return users;
    }

    const getRelatedItemIds = (activity) => {
        const needsTopicIds = !activity.topicIds?.length;
        const needsGroupIds = !activity.groupIds?.length;
        if (!needsTopicIds && !needsGroupIds) return;
        if (!activity.topicIds) activity.topicIds = [];
        if (!activity.groupIds) activity.groupIds = [];
        Object.values(activity.data).forEach((value) => {
            if (!value || typeof value !== 'object') return;
            if (needsTopicIds) {
                if (value.topicId && !activity.topicIds.includes(value.topicId)) activity.topicIds.push(value.topicId);
                if (value['@type'] === 'Topic' && value.id && !activity.topicIds.includes(value.id)) activity.topicIds.push(value.id);
                if (value.object?.['@type'] === 'Topic' && value.object.id && !activity.topicIds.includes(value.object.id)) activity.topicIds.push(value.object.id);
            }
            if (needsGroupIds) {
                if (value.groupId && !activity.groupIds.includes(value.groupId)) activity.groupIds.push(value.groupId);
                if (value['@type'] === 'Group' && value.id && !activity.groupIds.includes(value.id)) activity.groupIds.push(value.id);
                if (value.object?.['@type'] === 'Group' && value.object.id && !activity.groupIds.includes(value.object.id)) activity.groupIds.push(value.object.id);
            }
        });
    };

    const _getIdeationTopicIds = async (activity) => {
        const ideationTypes = ['Idea', 'Ideation', 'IdeaVote', 'TopicIdeation', 'IdeaComment', 'Folder', 'FolderIdea'];
        if (!activity.topicIds?.length && (ideationTypes.indexOf(activity.data.object?.['@type']) > -1 || ideationTypes.indexOf(activity.data.target?.['@type']) > -1 || ideationTypes.indexOf(activity.data.origin?.['@type']) > -1)) {
            activity.topicIds = activity.topicIds || [];
            let ideationId = null;
            if (activity.data.object?.ideationId || activity.data.target?.ideationId || activity.data.origin?.ideationId) {
                ideationId = activity.data.object?.ideationId || activity.data.target?.ideationId || activity.data.origin?.ideationId;
            } else if (activity.data.object?.['@type'] === 'Ideation') {
                ideationId = activity.data.object.id;
            } else if (activity.data.target?.['@type'] === 'Ideation') {
                ideationId = activity.data.target.id;
            } else if (activity.data.origin?.['@type'] === 'Ideation') {
                ideationId = activity.data.origin.id;
            }

            if (ideationId) {
                const topicIdeation = await models.TopicIdeation.findOne({
                    where: {
                        ideationId: ideationId
                    },
                    attributes: ['topicId']
                });
                if (topicIdeation?.topicId) {
                    activity.topicIds.push(topicIdeation.topicId);
                }
            }
        }
    };

    const _getDiscussionTopicIds = async (activity) => {
        const discussionTypes = ['Discussion', 'DiscussionComment', 'DiscussionVote'];
        if (!activity.topicIds?.length && (discussionTypes.indexOf(activity.data.object?.['@type']) > -1 || discussionTypes.indexOf(activity.data.target?.['@type']) > -1)) {
            activity.topicIds = activity.topicIds || [];
            let discussionId = null;
            if (activity.data.object?.discussionId || activity.data.target?.discussionId) {
                discussionId = activity.data.object?.discussionId || activity.data.target?.discussionId;
            } else if (activity.data.object?.['@type'] === 'Discussion') {
                discussionId = activity.data.object.id;
            } else if (activity.data.target?.['@type'] === 'Discussion') {
                discussionId = activity.data.target.id;
            }

            if (discussionId) {
                const topicDiscussion = await models.TopicDiscussion.findOne({
                    where: {
                        discussionId: discussionId
                    },
                    attributes: ['topicId']
                });
                if (topicDiscussion?.topicId) {
                    activity.topicIds.push(topicDiscussion.topicId);
                }
            }
        }
    };

    const sendActivityNotifications = async (activity) => {
        try {
            if (!activity || !activity.data) return;
            if (isDraftActivity(activity)) return;
            await _getIdeationTopicIds(activity);
            await _getDiscussionTopicIds(activity);
            if ((['Accept', 'Join', 'Leave'].indexOf(activity.data.type) > -1 && activity.data.object && activity.data.object['@type'] !== 'Request')) return;
            getRelatedItemIds(activity);
            const users = await getRelatedUsers(activity);
            if (!users?.length) return;
            const activityRes = await parseActivity(activity);
            const emailLib = app.get('email');
            return emailLib.sendTopicNotification(activityRes, users);
        } catch (err) {
            logger.error('Notification sending failed: ', err);
        }

    };

    return {
        buildActivityString,
        getActivityValues,
        sendActivityNotifications,
        getRelatedUsers
    }
}