'use strict';
/**
 * All emails sent by the system
 */

module.exports = function (app) {
    const emailClient = app.get('emailClient');
    const logger = app.get('logger');
    const models = app.get('models');
    const db = models.sequelize;
    //  const Promise = app.get('Promise');
    const urlLib = app.get('urlLib');
    const _ = app.get('lodash');
    const config = app.get('config');
    const path = require('path');
    const moment = app.get('moment');
    const cosJwt = app.get('cosJwt');
    const Mustache = require('mustache');
    const getAccessService = () => app.get('accessService') || app.get('permissionsService');

    const User = models.User;
    const Topic = models.Topic;
    const Group = models.Group;
    const TopicMemberUser = models.TopicMemberUser;
    const GroupMemberUser = models.GroupMemberUser;

    const templateRoot = app.get('EMAIL_TEMPLATE_ROOT');
    const mail = app.get('mail');
    const SAFE_TEMPLATE_NAME_RE = mail.SAFE_TEMPLATE_NAME_RE;
    const EMAIL_OPTIONS_DEFAULT = mail.defaultOptions;
    const resolveTemplate = mail.resolveTemplate;
    const handleAllPromises = mail.handleAllPromises;

    const renderPlainText = (templateStr, view) => {
        if (!templateStr) return '';
        return Mustache.render(templateStr, view, {}, {
            escape: (value) => String(value).replace(/[\r\n]+/g, ' ')
        });
    };

    /**
     * Get Topic Member Users, be it directly or through Groups
     *
     * @param {string} topicId Topic Id
     * @param {string} [levelMin=TopicMember.LEVELS.admin] One of TopicMember.LEVELS
     *
     * @returns {Promise<Array>} Array of topic members
     *
     * @private
     */
    const _getTopicMemberUsers = (topicId, levelMin) => {
        let levelMinimum = TopicMemberUser.LEVELS.admin;

        if (levelMin && TopicMemberUser.LEVELS[levelMin]) {
            levelMinimum = levelMin;
        }

        return getAccessService().getEffectiveTopicMembers(topicId, {
            levelMin: levelMinimum,
            requireEmail: true
        });
    };


    /**
     * Get Group Member Users, be it directly or through Groups
     *
     * @param {string} groupId Topic Id
     * @param {string} [levelMin=TopicMember.LEVELS.admin] One of TopicMember.LEVELS
     *
     * @returns {Promise<Array>} Array of topic members
     *
     * @private
     */
    const _getGroupMemberUsers = (groupId, levelMin) => {
        let levelMinimum = GroupMemberUser.LEVELS.admin;

        if (levelMin && GroupMemberUser.LEVELS[levelMin]) {
            levelMinimum = levelMin;
        }

        return getAccessService().getEffectiveGroupMembers(groupId, {
            levelMin: levelMinimum
        });
    };

    /**
     * Get Moderator list
     *
     * @param {String} [sourcePartnerId] Source partner id - UUID
     *
     * @returns {Promise} Array of incomplete User objects
     *
     * @private
     */
    const _getModerators = (sourcePartnerId) => {
        return getAccessService().getModerators(sourcePartnerId);
    };

    /**
     * Send help request email
     */

    const _sendHelpRequest = async (debugData) => {
        const template = resolveTemplate('helpRequest');
        const safeReplyTo = typeof debugData?.email === 'string'
            ? debugData.email.replace(/[\r\n]/g, '')
            : undefined;
        const emailOptions = Object.assign(
            _.cloneDeep(EMAIL_OPTIONS_DEFAULT), // Deep clone to guarantee no funky business messing with the class level defaults, cant use Object.assign({}.. as this is not a deep clone.
            {
                subject: 'Help request',
                to: [config.email.supportTo || 'support@citizenos.com'],
                replyTo: safeReplyTo,
                linkedData: Object.assign(_.cloneDeep(EMAIL_OPTIONS_DEFAULT.linkedData), {
                    translations: template.translations,
                }),
                provider: _.cloneDeep(EMAIL_OPTIONS_DEFAULT.provider),
            }
        );

        const ALLOWED_HELP_FIELDS = ['email', 'description', 'userAgent', 'platform', 'height', 'width', 'location', 'userId'];
        ALLOWED_HELP_FIELDS.forEach((key) => {
            if (debugData && Object.prototype.hasOwnProperty.call(debugData, key) && debugData[key] !== undefined) {
                emailOptions[key] = debugData[key];
            }
        });

        // https://github.com/bevacqua/campaign#email-sending-option
        return emailClient.sendString(template.body, emailOptions);
    }

    /**
     * Send feedback email
     */

    const _sendFeedback = async (data) => {
        const template = resolveTemplate('feedback');
        const emailOptions = Object.assign(
            _.cloneDeep(EMAIL_OPTIONS_DEFAULT), // Deep clone to guarantee no funky business messing with the class level defaults, cant use Object.assign({}.. as this is not a deep clone.
            {
                subject: 'Feedback',
                to: [config.email.feedbackTo || 'support@citizenos.com'],
                linkedData: Object.assign(_.cloneDeep(EMAIL_OPTIONS_DEFAULT.linkedData), {
                    translations: template.translations,
                }),
                provider: _.cloneDeep(EMAIL_OPTIONS_DEFAULT.provider),
                message: data.message,
                userId: data.userId
            }
        );

        // https://github.com/bevacqua/campaign#email-sending-option
        return emailClient.sendString(template.body, emailOptions);
    }
    /**
     * Send e-mail verification email.
     *
     * @param {string|Array} to To e-mail(s)
     * @param {string} emailVerificationCode Account verification code
     * @param {string} [token] JWT token representing the state
     *
     * @returns {Promise} Promise
     *
     * @private
     */
    const _sendAccountVerification = async (to, emailVerificationCode, token) => {
        const users = await User
            .findAll({
                where: db.where(db.fn('lower', db.col('email')), db.fn('lower', to))
            })
        const promisesToResolve = [];

        users.forEach((user) => {
            const template = resolveTemplate('accountVerification', user.language);
            const linkVerify = urlLib.getApi('/api/auth/verify/:code', { code: emailVerificationCode }, { token: token });

            const emailOptions = Object.assign(
                _.cloneDeep(EMAIL_OPTIONS_DEFAULT), // Deep clone to guarantee no funky business messing with the class level defaults, cant use Object.assign({}.. as this is not a deep clone.
                {
                    subject: template.translations.ACCOUNT_VERIFICATION.SUBJECT,
                    to: user.email,
                    //Placeholders
                    toUser: user,
                    linkVerify: linkVerify
                }
            );

            emailOptions.linkedData.translations = template.translations;
            // https://github.com/bevacqua/campaign#email-sending-option
            const userEmailPromise = emailClient.sendString(template.body, emailOptions);

            promisesToResolve.push(userEmailPromise);
        });

        return handleAllPromises(promisesToResolve);
    };

    /**
     * Send password reset e-mail
     *
     * @param {(string|Array)} to To e-mail(s)
     * @param {string} passwordResetCode Account password reset code
     *
     * @returns {Promise} Promise
     *
     * @private
     */
    const _sendPasswordReset = async (to, passwordResetCode) => {
        const users = await User
            .findAll({
                where: db.where(db.fn('lower', db.col('email')), db.fn('lower', to))
            })
        const promisesToResolve = [];
        users.forEach((user) => {
            const template = resolveTemplate('passwordReset', user.language);
            const emailOptions = Object.assign(
                _.cloneDeep(EMAIL_OPTIONS_DEFAULT), // Deep clone to guarantee no funky business messing with the class level defaults, cant use Object.assign({}.. as this is not a deep clone.
                {
                    subject: template.translations.PASSWORD_RESET.SUBJECT,
                    to: user.email,
                    //Placeholders..
                    toUser: user,
                    linkReset: urlLib.getFe('/account/password/reset/:passwordResetCode', { passwordResetCode: passwordResetCode }, { email: user.email })
                }
            );

            emailOptions.linkedData.translations = template.translations;
            const userEmailPromise = emailClient.sendString(template.body, emailOptions);

            promisesToResolve.push(userEmailPromise);
        });

        return handleAllPromises(promisesToResolve);
    };

    /**
     * Send Topic invite e-mail
     *
     * @param {Array<TopicInviteUser>} invites TopicInviteUser instances
     *
     * @returns {Promise} Promise
     *
     * @private
     */
    const _sendTopicMemberUserInviteCreate = async (invites) => {
        if (!invites || !Array.isArray(invites)) {
            return Promise.reject(new Error('Missing one or more required parameters'));
        }

        if (!invites.length) {
            logger.warn('Got empty invites list, no emails will be sent.');

            return Promise.resolve();
        }

        // We assume that all TopicInviteUser instances are created at once, thus having the same topicId and creatorId
        const fromUserPromise = User.findOne({ // From User
            where: {
                id: invites[0].creatorId
            },
            attributes: ['id', 'name']
        });

        const topicPromise = Topic.findOne({
            where: {
                id: invites[0].topicId
            },
            attributes: ['id', 'title', 'visibility', 'status']
        });

        const toUsersPromise = User.findAll({
            where: {
                id: {
                    [db.Sequelize.Op.in]: invites.map(invite => invite.userId)
                }
            },
            attributes: ['id', 'email', 'language', 'name'],
            raw: true
        });
        const memberCount = await TopicMemberUser.count({
            where: {
                topicId: invites[0].topicId
            }
        });
        const lastActivity = await db
            .query(`
                 SELECT "createdAt"
                 FROM "Activities"
                 WHERE :topicId =ANY("topicIds")
                 ORDER BY "createdAt" DESC
                 LIMIT 1;
            ;`,
                {
                    replacements: {
                        topicId: invites[0].topicId,
                    },
                    type: db.QueryTypes.SELECT,
                    raw: true,
                    nest: true
                }
            );
        const [fromUser, topic, toUsers] = await Promise.all([fromUserPromise, topicPromise, toUsersPromise]);
        const statusKey = `TXT_TOPIC_STATUS_${topic.status.toUpperCase()}`;
        let templateName = 'inviteTopic';
        let linkToApplication = urlLib.getFe();
        let message = invites[0].inviteMessage;
        let customStyles = EMAIL_OPTIONS_DEFAULT.styles;

        const emailsSendPromises = toUsers.map((toUser) => {
            if (!toUser.email) {
                logger.info('Skipping invite e-mail to user as there is no email on the profile', toUser.email);
                return Promise.resolve();
            }

            const template = resolveTemplate(templateName, toUser.language);

            // Handle Partner links
            const topicObject = topic.toJSON ? topic.toJSON() : { ...topic };
            const fallbackTitle = template.translations.INVITE_TOPIC?.UNTITLED_TOPIC || 'Untitled topic';
            const displayTitle = (typeof topic.title === 'string' && topic.title.trim()) ? topic.title : fallbackTitle;
            const subject = renderPlainText(template.translations.INVITE_TOPIC.SUBJECT, {
                fromUser,
                topicTitle: displayTitle
            });
            const invite = invites.find((i) => { return i.userId === toUser.id });
            const linkViewInvite = urlLib.getFe('/topics/:topicId/invites/users/:inviteId', { // FIXME: Do we want to go through /api/invite/view?
                inviteId: invite.id,
                topicId: topic.id
            });

            topicObject.title = displayTitle;
            topicObject.status = template.translations[statusKey];
            const linkedData = _.cloneDeep(EMAIL_OPTIONS_DEFAULT.linkedData);
            linkedData.translations = template.translations;
            const images = [
                {
                    name: 'Warning.png',
                    file: path.join(templateRoot, 'images/Warning.png')
                }].concat(EMAIL_OPTIONS_DEFAULT.images);
            const emailOptions = {
                // from: from, - comes from emailClient.js configuration
                subject: subject,
                to: toUser.email,
                images: images,
                toUser: toUser,
                message: message,
                fromUser: fromUser,
                topic: topicObject,
                linkViewTopic: linkViewInvite,
                memberCount: memberCount,
                latestActivity: lastActivity[0]?.createdAt ? moment(lastActivity[0].createdAt).format('YYYY-MM-DD hh:mm') : '',
                linkToApplication: linkToApplication,
                provider: _.cloneDeep(EMAIL_OPTIONS_DEFAULT.provider),
                styles: customStyles,
                linkToPlatformText: template.translations.LAYOUT.LINK_TO_PLATFORM,
                linkedData
            };

            return emailClient.sendString(template.body, emailOptions);
        });

        return handleAllPromises(emailsSendPromises);
    };

    /**
     * Send Topic invite e-mail all members of the Groups
     *
     * @param {(string|Array)} toGroupIds Group ID-s for which Members the invite will be sent.
     * @param {string} fromUserId From User ID
     * @param {string} topicId Topic ID
     *
     * @returns {Promise} Promise
     *
     * @private
     */
    const _sendTopicMemberGroupCreate = async (toGroupIds, fromUserId, topicId) => {
        if (!toGroupIds || !fromUserId || !topicId) {
            return Promise.reject(new Error('Missing one or more required parameters'));
        }

        if (!Array.isArray(toGroupIds)) {
            toGroupIds = [toGroupIds];
        }

        if (!toGroupIds.length) {
            logger.info('Got empty receivers list, no emails will be sent.');

            return Promise.resolve();
        }

        const toUsersPromise = db
            .query(`
                     SELECT DISTINCT ON (gm."userId")
                        gm."userId",
                        u."email",
                        u."language",
                        u.name
                     FROM "GroupMemberUsers" gm
                     LEFT JOIN "Users" u ON (gm."userId" = u.id)
                     WHERE gm."groupId"::text IN (:toGroupIds)
                     AND gm."userId" != :fromUserId
                     AND gm."deletedAt" IS NULL
                ;`,
                {
                    replacements: {
                        toGroupIds: toGroupIds,
                        fromUserId: fromUserId
                    },
                    type: db.QueryTypes.SELECT,
                    raw: true,
                    nest: true
                }
            );

        const fromUserPromise = User.findOne({
            where: {
                id: fromUserId
            }
        });

        const topicPromise = Topic.findOne({
            where: {
                id: topicId
            }
        });

        const [toUsers, fromUserRes, topicRes] = await Promise
            .all([toUsersPromise, fromUserPromise, topicPromise])
        const fromUser = fromUserRes.toJSON();
        const topic = topicRes.toJSON();
        if (toUsers && toUsers.length) {
            const promisesToResolve = [];
            const memberCount = await TopicMemberUser.count({
                where: {
                    topicId: topicId
                }
            });
            const lastActivity = await db
                .query(`
                     SELECT "createdAt"
                     FROM "Activities"
                     WHERE :topicId =ANY("topicIds")
                     ORDER BY "createdAt" DESC
                     LIMIT 1;
                ;`,
                    {
                        replacements: {
                            topicId: topicId,
                        },
                        type: db.QueryTypes.SELECT,
                        raw: true,
                        nest: true
                    }
                );
            toUsers.forEach((user) => {
                const topicObject = Object.assign({}, topic);
                if (user.email) {
                    const template = resolveTemplate('inviteTopic', user.language);
                    const fallbackTitle = template.translations.INVITE_TOPIC?.UNTITLED_TOPIC || 'Untitled topic';
                    const displayTitle = (typeof topic.title === 'string' && topic.title.trim()) ? topic.title : fallbackTitle;
                    const subject = renderPlainText(template.translations.INVITE_TOPIC.SUBJECT, {
                        fromUser,
                        topicTitle: displayTitle
                    });

                    const linkViewTopic = urlLib.getApi('/api/invite/view', null, {
                        email: user.email,
                        topicId: topic.id
                    });

                    topicObject.title = displayTitle;
                    const statusKey = `TXT_TOPIC_STATUS_${topic.status.toUpperCase()}`;
                    topicObject.status = template.translations[statusKey];
                    const images = [
                        {
                            name: 'Warning.png',
                            file: path.join(templateRoot, 'images/Warning.png')
                        }].concat(EMAIL_OPTIONS_DEFAULT.images);
                    const emailOptions = Object.assign(
                        _.cloneDeep(EMAIL_OPTIONS_DEFAULT),
                        {
                            subject: subject,
                            to: user.email,
                            images,
                            toUser: user,
                            fromUser: fromUser,
                            topic: topicObject,
                            topicTitle: displayTitle,
                            linkViewTopic: linkViewTopic,
                            memberCount: memberCount,
                            latestActivity: lastActivity[0]?.createdAt ? moment(lastActivity[0].createdAt).format('YYYY-MM-DD hh:mm') : ''
                        }
                    );
                    emailOptions.linkedData.translations = template.translations;
                    const sendEmailPromise = emailClient.sendString(template.body, emailOptions);

                    promisesToResolve.push(sendEmailPromise);
                }
            });

            return handleAllPromises(promisesToResolve);
        } else {
            logger.info('No Topic Group member User invite emails to be sent as filtering resulted in empty e-mail address list.');
        }

    };


    /**
     * Send Group invite e-mail
     *
     * @param {Array<GroupInviteUser>} invites GroupInviteUser instances
     *
     * @returns {Promise} Promise
     *
     * @private
     */
    const _sendGroupMemberUserInviteCreate = async (invites) => {
        if (!invites || !Array.isArray(invites)) {
            return Promise.reject(new Error('Missing one or more required parameters'));
        }

        if (!invites.length) {
            logger.warn('Got empty invites list, no emails will be sent.');

            return Promise.resolve();
        }

        // We assume that all TopicInviteUser instances are created at once, thus having the same topicId and creatorId
        const fromUserPromise = User.findOne({ // From User
            where: {
                id: invites[0].creatorId
            },
            attributes: ['id', 'name']
        });

        const groupPromise = Group.findOne({
            where: {
                id: invites[0].groupId
            },
            attributes: ['id', 'name', 'visibility', 'description', 'imageUrl']
        });
        const memberCount = await GroupMemberUser.count({
            where: {
                groupId: invites[0].groupId
            }
        });
        const lastActivity = await db
            .query(`
                 SELECT "createdAt"
                 FROM "Activities"
                 WHERE :groupId =ANY("groupIds")
                 ORDER BY "createdAt" DESC
                 LIMIT 1;
            ;`,
                {
                    replacements: {
                        groupId: invites[0].groupId,
                    },
                    type: db.QueryTypes.SELECT,
                    raw: true,
                    nest: true
                }
            );

        const toUsersPromise = User.findAll({
            where: {
                id: {
                    [db.Sequelize.Op.in]: invites.map(invite => invite.userId)
                }
            },
            attributes: ['id', 'email', 'language', 'name'],
            raw: true
        });
        const [fromUser, group, toUsers] = await Promise.all([fromUserPromise, groupPromise, toUsersPromise]);
        let templateName = 'inviteGroup';
        let linkToApplication = urlLib.getFe();
        let message = invites[0].inviteMessage;
        let customStyles = EMAIL_OPTIONS_DEFAULT.styles;

        const emailsSendPromises = toUsers.map((toUser) => {
            if (!toUser.email) {
                logger.info('Skipping invite e-mail to user as there is no email on the profile', toUser.email);
                return Promise.resolve();
            }

            const template = resolveTemplate(templateName, toUser.language);
            const groupObject = group.toJSON ? group.toJSON() : { ...group };
            const subject = renderPlainText(template.translations.INVITE_GROUP.SUBJECT, {
                fromUser,
                group: groupObject
            });
            const invite = invites.find((i) => { return i.userId === toUser.id });
            const linkViewInvite = urlLib.getFe('/groups/:groupId/invites/users/:inviteId', {
                inviteId: invite.id,
                groupId: group.id
            });

            const linkedData = _.cloneDeep(EMAIL_OPTIONS_DEFAULT.linkedData);
            linkedData.translations = template.translations;
            const images = [
                {
                    name: 'Warning.png',
                    file: path.join(templateRoot, 'images/Warning.png')
                }].concat(EMAIL_OPTIONS_DEFAULT.images);

            const emailOptions = {
                // from: from, - comes from emailClient.js configuration
                subject: subject,
                to: toUser.email,
                images: images,
                toUser: toUser,
                message,
                fromUser: fromUser,
                group: groupObject,
                memberCount: memberCount,
                latestActivity: lastActivity[0]?.createdAt ? moment(lastActivity[0].createdAt).format('YYYY-MM-DD hh:mm') : '',
                linkViewGroup: linkViewInvite,
                linkToApplication: linkToApplication,
                provider: _.cloneDeep(EMAIL_OPTIONS_DEFAULT.provider),
                styles: customStyles,
                linkToPlatformText: template.translations.LAYOUT.LINK_TO_PLATFORM,
                linkedData
            };

            return emailClient.sendString(template.body, emailOptions);
        });

        return handleAllPromises(emailsSendPromises);
    };

    /**
     * Send Group invite e-mail
     *
     * @param {(string|Array)} toUserIds User ID-s
     * @param {string} fromUserId From User ID
     * @param {string} groupId Group ID
     *
     * @returns {Promise} Promise
     *
     * @private
     */
    const _sendGroupMemberUserCreate = async (toUserIds, fromUserId, groupId) => {
        if (!toUserIds || !fromUserId || !groupId) {
            return Promise.reject(new Error('Missing one or more required parameters'));
        }

        if (!Array.isArray(toUserIds)) {
            toUserIds = [toUserIds];
        }

        if (!toUserIds.length) {
            logger.info('Got empty receivers list, no emails will be sent.');

            return;
        }

        const toUsersPromise = User.findAll({
            where: {
                id: toUserIds
            },
            attributes: ['email', 'language', 'name'],
            raw: true
        });

        const fromUserPromise = User.findOne({
            where: {
                id: fromUserId
            }
        });

        const groupPromise = Group.findOne({
            where: {
                id: groupId
            }
        });

        const [toUsers, fromUsersRes, groupRes] = await Promise
            .all([toUsersPromise, fromUserPromise, groupPromise])

        const fromUser = fromUsersRes.toJSON();
        const group = groupRes.toJSON();

        if (toUsers && toUsers.length) {
            const promisesToResolve = [];

            toUsers.forEach((user) => {
                if (user.email) {
                    const template = resolveTemplate('inviteGroup', user.language);

                    const subject = renderPlainText(template.translations.INVITE_GROUP.SUBJECT, {
                        fromUser,
                        group
                    });
                    const images = [
                        {
                            name: 'Warning.png',
                            file: path.join(templateRoot, 'images/Warning.png')
                        }].concat(EMAIL_OPTIONS_DEFAULT.images);
                    const emailOptions = Object.assign(
                        _.cloneDeep(EMAIL_OPTIONS_DEFAULT),
                        {
                            subject: subject,
                            to: user.email,
                            images,
                            //Placeholders..
                            toUser: user,
                            fromUser: fromUser,
                            group: group,
                            linkViewGroup: urlLib.getApi(
                                '/api/invite/view',
                                null,
                                {
                                    email: user.email,
                                    groupId: group.id
                                }
                            )
                        }
                    );
                    emailOptions.linkedData.translations = template.translations;
                    const userEmailPromise = emailClient.sendString(template.body, emailOptions);

                    promisesToResolve.push(userEmailPromise);
                }
            });

            return handleAllPromises(promisesToResolve);
        } else {
            logger.info('No Group member User invite emails to be sent as filtering resulted in empty e-mail address list.');

            return Promise.resolve();
        }
    };

    /**
     * Send topic comment report related e-mails
     *
     * @param {string} commentId Comment id
     * @param {object} report Report Sequelize instance
     *
     * @returns {Promise} Comment report result
     *
     * @private
     */
    const _sendCommentReport = async (commentId, report) => {
        let moderators;
        const [commentInfo] = await db
            .query(
                `
                    SELECT
                        dc."commentId" as "comment.id",
                        c."subject" as "comment.subject",
                        c."text" as "comment.text",
                        c."updatedAt" as "comment.updatedAt",
                        u."name" as "comment.creator.name",
                        u."email" as "comment.creator.email",
                        u."language" as "comment.creator.language",
                        t."id" as "topic.id",
                        t."title" as "topic.title",
                        t."sourcePartnerId" as "topic.sourcePartnerId",
                        t."visibility" as "topic.visibility"
                    FROM "DiscussionComments" dc
                        JOIN "TopicDiscussions" td ON (td."discussionId" = dc."discussionId")
                        JOIN "Topics" t ON (t.id = td."topicId")
                        JOIN "Comments" c ON (c.id = dc."commentId")
                        JOIN "Users" u ON (u.id = c."creatorId")
                    WHERE dc."commentId" = :commentId
                `,
                {
                    replacements: {
                        commentId: commentId
                    },
                    type: db.QueryTypes.SELECT,
                    raw: true,
                    nest: true
                }
            );
        moderators = await _getTopicMemberUsers(commentInfo.topic.id, TopicMemberUser.LEVELS.admin);
        if (commentInfo.topic.visibility === Topic.VISIBILITY.public) {
            logger.debug('Topic is public, sending e-mails to registered partner moderators', commentInfo);

            moderators = moderators.concat(await _getModerators(commentInfo.topic.sourcePartnerId));
        }
        const promisesToResolve = [];

        // Comment creator e-mail - TODO: Comment back in when comment editing goes live!
        let commentCreatorInformed = true;
        if (commentInfo.comment.creator.email) {
            const template = resolveTemplate('reportCommentCreator', commentInfo.comment.creator.language);
            const linkViewTopic = urlLib.getFe('/topics/:topicId', { topicId: commentInfo.topic.id });

            const emailOptions = Object.assign(
                _.cloneDeep(EMAIL_OPTIONS_DEFAULT),
                {
                    subject: template.translations.REPORT_COMMENT_CREATOR.SUBJECT,
                    to: commentInfo.comment.creator.email,
                    //Placeholders
                    comment: commentInfo.comment,
                    topic: commentInfo.topic,
                    toUser: commentInfo.comment.creator,
                    report: {
                        type: template.translations.REPORT_COMMENT.REPORT_TYPE[report.type.toUpperCase()],
                        text: report.text
                    },
                    linkViewTopic: linkViewTopic,
                    linkViewModerationGuidelines: config.email.linkViewModerationGuidelines
                }
            );
            emailOptions.images.push(
                {
                    name: 'icon_argument.png',
                    file: path.join(templateRoot, 'images/Discussions.png')
                });
            emailOptions.linkedData.translations = template.translations;
            const promiseCreatorEmail = emailClient.sendString(template.body, emailOptions);

            promisesToResolve.push(promiseCreatorEmail);
        } else {
            logger.info('Comment reported, but no e-mail could be sent to creator as there is no e-mail in the profile', commentInfo);
            commentCreatorInformed = false;
        }

        if (moderators) {
            const linkModerate = urlLib.getFe(
                '/topics/:topicId/comments/:commentId/reports/:reportId/moderate',
                {
                    topicId: commentInfo.topic.id,
                    commentId: commentInfo.comment.id,
                    reportId: report.id
                }
            );

            moderators.forEach((moderator) => {
                if (moderator.email) {
                    const template = resolveTemplate('reportCommentModerator', moderator.language);

                    const token = cosJwt.getTokenRestrictedUse(
                        {
                            userId: moderator.id
                        },
                        [
                            'POST /api/topics/:topicId/comments/:commentId/reports/:reportId/moderate'
                                .replace(':topicId', commentInfo.topic.id)
                                .replace(':commentId', commentInfo.comment.id)
                                .replace(':reportId', report.id),
                            'GET /api/topics/:topicId/comments/:commentId/reports/:reportId'
                                .replace(':topicId', commentInfo.topic.id)
                                .replace(':commentId', commentInfo.comment.id)
                                .replace(':reportId', report.id)
                        ]
                    );

                    const emailOptions = Object.assign(
                        _.cloneDeep(EMAIL_OPTIONS_DEFAULT),
                        {
                            subject: template.translations.REPORT_COMMENT_MODERATOR.SUBJECT,
                            to: moderator.email,
                            userModerator: moderator,
                            //Placeholders...
                            comment: commentInfo.comment,
                            topic: commentInfo.topic,
                            report: {
                                type: template.translations.REPORT_COMMENT.REPORT_TYPE[report.type.toUpperCase()],
                                text: report.text
                            },
                            linkModerate: linkModerate + '?token=' + encodeURIComponent(token),
                            isUserNotified: commentCreatorInformed,
                            linkViewModerationGuidelines: config.email.linkViewModerationGuidelines
                        }
                    );
                    emailOptions.images.push(
                        {
                            name: 'icon_argument.png',
                            file: path.join(templateRoot, 'images/Discussions.png')
                        });
                    emailOptions.linkedData.translations = template.translations;
                    const promiseModeratorEmail = emailClient.sendString(template.body, emailOptions);

                    promisesToResolve.push(promiseModeratorEmail);
                }
            });
        }

        return handleAllPromises(promisesToResolve);
    };

    /**
     * Send idea comment report related e-mails
     *
     * @param {string} commentId Comment id
     * @param {object} report Report Sequelize instance
     *
     * @returns {Promise} Comment report result
     *
     * @private
     */
    const _sendIdeaCommentReport = async (commentId, report) => {
        let moderators;
        const [commentInfo] = await db
            .query(
                `
                    SELECT
                    ic."commentId" as "comment.id",
                        c."subject" as "comment.subject",
                        c."text" as "comment.text",
                        c."updatedAt" as "comment.updatedAt",
                        u."name" as "comment.creator.name",
                        u."email" as "comment.creator.email",
                        u."language" as "comment.creator.language",
                        t."id" as "topic.id",
                        i."ideationId" as "ideation.id",
                        i."id" as "idea.id",
                        t."title" as "topic.title",
                        t."sourcePartnerId" as "topic.sourcePartnerId",
                        t."visibility" as "topic.visibility"
                    FROM "IdeaComments" ic
                        JOIN "Ideas" i ON i."id" = ic."ideaId"
                        JOIN "TopicIdeations" ti ON ti."ideationId" = i."ideationId"
                        JOIN "Topics" t ON (t.id = ti."topicId")
                        JOIN "Comments" c ON (c.id = ic."commentId")
                        JOIN "Users" u ON (u.id = c."creatorId")
                    WHERE ic."commentId" = :commentId
                `,
                {
                    replacements: {
                        commentId: commentId
                    },
                    type: db.QueryTypes.SELECT,
                    raw: true,
                    nest: true
                }
            );

        moderators = await _getTopicMemberUsers(commentInfo.topic.id, TopicMemberUser.LEVELS.admin);
        if (commentInfo.topic.visibility === Topic.VISIBILITY.public) {
            logger.debug('Topic is public, sending e-mails to registered partner moderators', commentInfo);

            moderators = moderators.concat(await _getModerators(commentInfo.topic.sourcePartnerId));
        }

        const promisesToResolve = [];

        // Comment creator e-mail - TODO: Comment back in when comment editing goes live!
        let commentCreatorInformed = true;
        if (commentInfo.comment.creator.email) {
            const template = resolveTemplate('reportIdeaCommentCreator', commentInfo.comment.creator.language);
            const linkViewTopic = urlLib.getFe('/topics/:topicId', { topicId: commentInfo.topic.id });

            const emailOptions = Object.assign(
                _.cloneDeep(EMAIL_OPTIONS_DEFAULT),
                {
                    subject: template.translations.REPORT_IDEA_COMMENT_CREATOR.SUBJECT,
                    to: commentInfo.comment.creator.email,
                    //Placeholders
                    comment: commentInfo.comment,
                    topic: commentInfo.topic,
                    toUser: commentInfo.comment.creator,
                    report: {
                        type: template.translations.REPORT_COMMENT.REPORT_TYPE[report.type.toUpperCase()],
                        text: report.text
                    },
                    linkViewTopic: linkViewTopic,
                    linkViewModerationGuidelines: config.email.linkViewModerationGuidelines
                }
            );
            emailOptions.images.push(
                {
                    name: 'icon_argument.png',
                    file: path.join(templateRoot, 'images/Discussions.png')
                });
            emailOptions.linkedData.translations = template.translations;
            const promiseCreatorEmail = emailClient.sendString(template.body, emailOptions);

            promisesToResolve.push(promiseCreatorEmail);
        } else {
            logger.info('Comment reported, but no e-mail could be sent to creator as there is no e-mail in the profile', commentInfo);
            commentCreatorInformed = false;
        }

        if (moderators) {
            const linkModerate = urlLib.getFe(
                '/topics/:topicId/ideation/:ideationId/ideas/:ideaId/comments/:commentId/reports/:reportId/moderate',
                {
                    topicId: commentInfo.topic.id,
                    commentId: commentInfo.comment.id,
                    ideationId: commentInfo.ideation.id,
                    ideaId: commentInfo.idea.id,
                    reportId: report.id
                }
            );

            moderators.forEach((moderator) => {
                if (moderator.email) {
                    const template = resolveTemplate('reportIdeaCommentModerator', moderator.language);

                    const token = cosJwt.getTokenRestrictedUse(
                        {
                            userId: moderator.id
                        },
                        [
                            'POST /api/topics/:topicId/ideations/:ideationId/ideas/:ideaId/comments/:commentId/reports/:reportId/moderate'
                                .replace(':topicId', commentInfo.topic.id)
                                .replace(':commentId', commentInfo.comment.id)
                                .replace(':ideationId', commentInfo.ideation.id)
                                .replace(':ideaId', commentInfo.idea.id)
                                .replace(':reportId', report.id)
                            ,
                            'GET /api/topics/:topicId/ideations/:ideationId/ideas/:ideaId/comments/:commentId/reports/:reportId'
                                .replace(':topicId', commentInfo.topic.id)
                                .replace(':commentId', commentInfo.comment.id)
                                .replace(':ideationId', commentInfo.ideation.id)
                                .replace(':ideaId', commentInfo.idea.id)
                                .replace(':reportId', report.id)
                        ]
                    );

                    const emailOptions = Object.assign(
                        _.cloneDeep(EMAIL_OPTIONS_DEFAULT),
                        {
                            subject: template.translations.REPORT_IDEA_COMMENT_MODERATOR.SUBJECT,
                            to: moderator.email,
                            userModerator: moderator,
                            //Placeholders...
                            comment: commentInfo.comment,
                            topic: commentInfo.topic,
                            report: {
                                type: template.translations.REPORT_COMMENT.REPORT_TYPE[report.type.toUpperCase()],
                                text: report.text
                            },
                            linkModerate: linkModerate + '?token=' + encodeURIComponent(token),
                            isUserNotified: commentCreatorInformed,
                            linkViewModerationGuidelines: config.email.linkViewModerationGuidelines
                        }
                    );
                    emailOptions.images.push(
                        {
                            name: 'icon_argument.png',
                            file: path.join(templateRoot, 'images/Discussions.png')
                        });
                    emailOptions.linkedData.translations = template.translations;
                    const promiseModeratorEmail = emailClient.sendString(template.body, emailOptions);

                    promisesToResolve.push(promiseModeratorEmail);
                }
            });
        }

        return handleAllPromises(promisesToResolve);
    };

    /**
     * Send idea report related e-mails
     *
     * @param {string} ideaId Idea id
     * @param {object} report Report Sequelize instance
     *
     * @returns {Promise} Idea report result
     *
     * @private
     */
    const _sendIdeaReport = async (ideaId, report) => {
        let moderators;
        const [ideaInfo] = await db
            .query(
                `
                    SELECT
                        i."id" as "idea.id",
                        i."statement" as "idea.statement",
                        i."description" as "idea.description",
                        i."updatedAt" as "idea.updatedAt",
                        u."name" as "idea.author.name",
                        u."email" as "idea.author.email",
                        u."language" as "idea.author.language",
                        t."id" as "topic.id",
                        i."ideationId" as "ideation.id",
                        t."title" as "topic.title",
                        t."sourcePartnerId" as "topic.sourcePartnerId",
                        t."visibility" as "topic.visibility"
                    FROM "Ideas" i
                        JOIN "TopicIdeations" ti ON ti."ideationId" = i."ideationId"
                        JOIN "Topics" t ON (t.id = ti."topicId")
                        LEFT JOIN "Users" u ON (u.id = i."authorId")
                    WHERE i."id" = :ideaId
                `,
                {
                    replacements: {
                        ideaId: ideaId
                    },
                    type: db.QueryTypes.SELECT,
                    raw: true,
                    nest: true
                }
            );


        moderators = await _getTopicMemberUsers(ideaInfo.topic.id, TopicMemberUser.LEVELS.admin);
        if (ideaInfo.topic.visibility === Topic.VISIBILITY.public) {
            logger.debug('Topic is public, sending e-mails to registered partner moderators', ideaInfo);

            moderators = moderators.concat(await _getModerators(ideaInfo.topic.sourcePartnerId));
        }

        const promisesToResolve = [];

        // Comment creator e-mail - TODO: Comment back in when comment editing goes live!
        let ideaAuthorInformed = true;
        if (ideaInfo.idea.author?.email) {
            const template = resolveTemplate('reportIdeaCreator', ideaInfo.idea.author.language);
            const linkViewTopic = urlLib.getFe('/topics/:topicId', { topicId: ideaInfo.topic.id });

            const emailOptions = Object.assign(
                _.cloneDeep(EMAIL_OPTIONS_DEFAULT),
                {
                    subject: template.translations.REPORT_IDEA_CREATOR.SUBJECT,
                    to: ideaInfo.idea.author.email,
                    //Placeholders
                    idea: ideaInfo.idea,
                    topic: ideaInfo.topic,
                    toUser: ideaInfo.idea.author,
                    report: {
                        type: template.translations.REPORT_COMMENT.REPORT_TYPE[report.type.toUpperCase()],
                        text: report.text
                    },
                    linkViewTopic: linkViewTopic,
                    linkViewModerationGuidelines: config.email.linkViewModerationGuidelines
                }
            );
            emailOptions.images.push(
                {
                    name: 'icon_ideation.png',
                    file: path.join(templateRoot, 'images/Ideation.png')
                });
            emailOptions.linkedData.translations = template.translations;
            const promiseCreatorEmail = emailClient.sendString(template.body, emailOptions);

            promisesToResolve.push(promiseCreatorEmail);
        } else {
            logger.info('Idea reported, but no e-mail could be sent to author as there is no e-mail in the profile', ideaInfo);
            ideaAuthorInformed = false;
        }

        if (moderators) {
            const linkModerate = urlLib.getFe(
                '/topics/:topicId/ideation/:ideationId/ideas/:ideaId/reports/:reportId/moderate',
                {
                    topicId: ideaInfo.topic.id,
                    ideationId: ideaInfo.ideation.id,
                    ideaId: ideaInfo.idea.id,
                    reportId: report.id
                }
            );

            moderators.forEach((moderator) => {
                if (moderator.email) {
                    const template = resolveTemplate('reportIdeaModerator', moderator.language);

                    const token = cosJwt.getTokenRestrictedUse(
                        {
                            userId: moderator.id
                        },
                        [
                            'POST /api/topics/:topicId/ideations/:ideationId/ideas/:ideaId/reports/:reportId/moderate'
                                .replace(':topicId', ideaInfo.topic.id)
                                .replace(':ideationId', ideaInfo.ideation.id)
                                .replace(':ideaId', ideaInfo.idea.id)
                                .replace(':reportId', report.id)
                            ,
                            'GET /api/topics/:topicId/ideations/:ideationId/ideas/:ideaId/reports/:reportId'
                                .replace(':topicId', ideaInfo.topic.id)
                                .replace(':ideationId', ideaInfo.ideation.id)
                                .replace(':ideaId', ideaInfo.idea.id)
                                .replace(':reportId', report.id)
                        ]
                    );

                    const emailOptions = Object.assign(
                        _.cloneDeep(EMAIL_OPTIONS_DEFAULT),
                        {
                            subject: template.translations.REPORT_IDEA_MODERATOR.SUBJECT,
                            to: moderator.email,
                            userModerator: moderator,
                            //Placeholders...
                            idea: ideaInfo.idea,
                            topic: ideaInfo.topic,
                            report: {
                                type: template.translations.REPORT_COMMENT.REPORT_TYPE[report.type.toUpperCase()],
                                text: report.text
                            },
                            linkModerate: linkModerate + '?token=' + encodeURIComponent(token),
                            isUserNotified: ideaAuthorInformed,
                            linkViewModerationGuidelines: config.email.linkViewModerationGuidelines
                        }
                    );
                    emailOptions.images.push(
                        {
                            name: 'icon_ideation.png',
                            file: path.join(templateRoot, 'images/Ideation.png')
                        });
                    emailOptions.linkedData.translations = template.translations;
                    const promiseModeratorEmail = emailClient.sendString(template.body, emailOptions);

                    promisesToResolve.push(promiseModeratorEmail);
                }
            });
        }

        return handleAllPromises(promisesToResolve);
    };

    const _sendIdeaReportModerate = async (ideaId, report) => {
        const [ideaInfo] = await db
            .query(
                `
                    SELECT
                        i."id" as "idea.id",
                        i."statement" as "idea.statement",
                        i."description" as "idea.description",
                        i."updatedAt" as "idea.updatedAt",
                        u."id" as "idea.author.id",
                        u."name" as "idea.author.name",
                        u."email" as "idea.author.email",
                        u."language" as "idea.author.language",
                        t."id" as "topic.id",
                        i."ideationId" as "ideation.id",
                        t."title" as "topic.title"
                    FROM "Ideas" i
                        JOIN "TopicIdeations" ti ON ti."ideationId" = i."ideationId"
                        JOIN "Topics" t ON (t.id = ti."topicId")
                        LEFT JOIN "Users" u ON (u.id = i."authorId")
                    WHERE i."id" = :ideaId
                `,
                {
                    replacements: {
                        ideaId
                    },
                    type: db.QueryTypes.SELECT,
                    raw: true,
                    nest: true
                }
            );

        if (!ideaInfo) {
            return { done: [], errors: [] };
        }

        const linkViewTopic = urlLib.getFe('/topics/:topicId/ideation/:ideationId/ideas/:ideaId', {
            topicId: ideaInfo.topic.id,
            ideationId: ideaInfo.ideation.id,
            ideaId: ideaInfo.idea.id
        });
        const reasonTypeKey = report?.type ? String(report.type).toUpperCase() : '';
        const promisesToResolve = [];

        if (ideaInfo.idea?.author?.email) {
            const template = resolveTemplate('reportIdeaModerateCreator', ideaInfo.idea.author.language || 'en');
            const moderatedReasonType = template.translations.REPORT_COMMENT?.REPORT_TYPE?.[reasonTypeKey] || report?.type || '';

            const emailOptions = Object.assign(
                _.cloneDeep(EMAIL_OPTIONS_DEFAULT),
                {
                    subject: handleTranslation(template.translations, 'REPORT_IDEA_MODERATE_CREATOR.SUBJECT'),
                    to: ideaInfo.idea.author.email,
                    idea: ideaInfo.idea,
                    topic: ideaInfo.topic,
                    toUser: ideaInfo.idea.author,
                    report: {
                        moderatedReasonType,
                        moderatedReasonText: report?.text || ''
                    },
                    linkViewTopic,
                    linkViewModerationGuidelines: config.email.linkViewModerationGuidelines
                }
            );
            emailOptions.images.push(
                {
                    name: 'icon_ideation.png',
                    file: path.join(templateRoot, 'images/Ideation.png')
                }
            );
            emailOptions.linkedData.translations = template.translations;
            promisesToResolve.push(emailClient.sendString(template.body, emailOptions));
        } else {
            logger.info('Idea moderated, skipping creator e-mail as idea author has no email', ideaId);
        }

        const reporterId = report?.creatorId;
        if (reporterId && reporterId !== ideaInfo.idea?.author?.id) {
            const reporter = await User.findOne({
                where: { id: reporterId },
                attributes: ['id', 'name', 'email', 'language'],
                raw: true
            });
            if (reporter?.email) {
                const template = resolveTemplate('reportIdeaModerateReporter', reporter.language || 'en');
                const moderatedReasonType = template.translations.REPORT_COMMENT?.REPORT_TYPE?.[reasonTypeKey] || report?.type || '';

                const reporterEmailOptions = Object.assign(
                    _.cloneDeep(EMAIL_OPTIONS_DEFAULT),
                    {
                        subject: handleTranslation(template.translations, 'REPORT_IDEA_MODERATE_REPORTER.SUBJECT'),
                        to: reporter.email,
                        idea: ideaInfo.idea,
                        topic: ideaInfo.topic,
                        userReporter: reporter,
                        report: {
                            id: report?.id || '',
                            moderatedReasonType,
                            moderatedReasonText: report?.text || ''
                        },
                        linkViewTopic,
                        linkViewModerationGuidelines: config.email.linkViewModerationGuidelines
                    }
                );
                reporterEmailOptions.images.push(
                    {
                        name: 'icon_ideation.png',
                        file: path.join(templateRoot, 'images/Ideation.png')
                    }
                );
                reporterEmailOptions.linkedData.translations = template.translations;
                promisesToResolve.push(emailClient.sendString(template.body, reporterEmailOptions));
            }
        }

        if (!promisesToResolve.length) {
            return { done: [], errors: [] };
        }

        return handleAllPromises(promisesToResolve);
    };

    const _sendCommentReportModerate = async (commentId, report) => {
        const [commentInfo] = await db
            .query(
                `
                    SELECT
                        c."id" as "comment.id",
                        c."subject" as "comment.subject",
                        c."text" as "comment.text",
                        u."id" as "comment.creator.id",
                        u."name" as "comment.creator.name",
                        u."email" as "comment.creator.email",
                        u."language" as "comment.creator.language",
                        COALESCE(td."topicId", ti."topicId") as "topic.id",
                        COALESCE(t_disc."title", t_idea."title") as "topic.title",
                        i."ideationId" as "ideation.id",
                        i."id" as "idea.id"
                    FROM "Comments" c
                        LEFT JOIN "Users" u ON (u.id = c."creatorId")
                        LEFT JOIN "DiscussionComments" dc ON (dc."commentId" = c.id)
                        LEFT JOIN "TopicDiscussions" td ON (td."discussionId" = dc."discussionId")
                        LEFT JOIN "Topics" t_disc ON (t_disc.id = td."topicId")
                        LEFT JOIN "IdeaComments" ic ON (ic."commentId" = c.id)
                        LEFT JOIN "Ideas" i ON (i.id = ic."ideaId")
                        LEFT JOIN "TopicIdeations" ti ON (ti."ideationId" = i."ideationId")
                        LEFT JOIN "Topics" t_idea ON (t_idea.id = ti."topicId")
                    WHERE c.id = :commentId
                `,
                {
                    replacements: { commentId },
                    type: db.QueryTypes.SELECT,
                    raw: true,
                    nest: true
                }
            );

        if (!commentInfo || !commentInfo.topic?.id) {
            logger.info('Comment moderated, skipping e-mail as comment topic could not be resolved', commentId);
            return { done: [], errors: [] };
        }

        const linkViewTopic = commentInfo.idea?.id && commentInfo.ideation?.id
            ? urlLib.getFe('/topics/:topicId/ideation/:ideationId/ideas/:ideaId', {
                topicId: commentInfo.topic.id,
                ideationId: commentInfo.ideation.id,
                ideaId: commentInfo.idea.id
            })
            : urlLib.getFe('/topics/:topicId', { topicId: commentInfo.topic.id });

        const reasonTypeKey = report?.type ? String(report.type).toUpperCase() : '';
        const promisesToResolve = [];

        if (commentInfo.comment?.creator?.email) {
            const template = resolveTemplate('reportCommentModerateCreator', commentInfo.comment.creator.language || 'en');
            const moderatedReasonType = template.translations.REPORT_COMMENT?.REPORT_TYPE?.[reasonTypeKey] || report?.type || '';

            const emailOptions = Object.assign(
                _.cloneDeep(EMAIL_OPTIONS_DEFAULT),
                {
                    subject: handleTranslation(template.translations, 'REPORT_COMMENT_MODERATE_CREATOR.SUBJECT'),
                    to: commentInfo.comment.creator.email,
                    comment: commentInfo.comment,
                    topic: commentInfo.topic,
                    toUser: commentInfo.comment.creator,
                    report: {
                        moderatedReasonType,
                        moderatedReasonText: report?.text || ''
                    },
                    linkViewTopic,
                    linkViewModerationGuidelines: config.email.linkViewModerationGuidelines
                }
            );
            emailOptions.images.push(
                {
                    name: 'icon_argument.png',
                    file: path.join(templateRoot, 'images/Discussions.png')
                }
            );
            emailOptions.linkedData.translations = template.translations;
            promisesToResolve.push(emailClient.sendString(template.body, emailOptions));
        }

        const reporterId = report?.creatorId;
        if (reporterId && reporterId !== commentInfo.comment?.creator?.id) {
            const reporter = await User.findOne({
                where: { id: reporterId },
                attributes: ['id', 'name', 'email', 'language'],
                raw: true
            });
            if (reporter?.email) {
                const template = resolveTemplate('reportCommentModerateReporter', reporter.language || 'en');
                const moderatedReasonType = template.translations.REPORT_COMMENT?.REPORT_TYPE?.[reasonTypeKey] || report?.type || '';

                const reporterEmailOptions = Object.assign(
                    _.cloneDeep(EMAIL_OPTIONS_DEFAULT),
                    {
                        subject: handleTranslation(template.translations, 'REPORT_COMMENT_MODERATE_REPORTER.SUBJECT'),
                        to: reporter.email,
                        comment: commentInfo.comment,
                        topic: commentInfo.topic,
                        userReporter: reporter,
                        report: {
                            id: report?.id || '',
                            moderatedReasonType,
                            moderatedReasonText: report?.text || ''
                        },
                        linkViewTopic,
                        linkViewModerationGuidelines: config.email.linkViewModerationGuidelines
                    }
                );
                reporterEmailOptions.images.push(
                    {
                        name: 'icon_argument.png',
                        file: path.join(templateRoot, 'images/Discussions.png')
                    }
                );
                reporterEmailOptions.linkedData.translations = template.translations;
                promisesToResolve.push(emailClient.sendString(template.body, reporterEmailOptions));
            }
        }

        if (!promisesToResolve.length) {
            return { done: [], errors: [] };
        }

        return handleAllPromises(promisesToResolve);
    };

    /**
     * Send Topic report related e-mails
     *
     * @param {object} topicReport TopicReport Sequelize instance
     *
     * @returns {Promise} Topic report result
     *
     * @private
     *
     * @see Citizen OS Topic moderation 1 - https://app.citizenos.com/en/topics/ac8b66a4-ca56-4d02-8406-5e19da73d7ce
     *
     */
    const _sendTopicReport = async (topicReport) => {
        const infoFetchPromises = [];

        // Get the topic info
        infoFetchPromises.push(Topic.findOne({
            where: {
                id: topicReport.topicId
            }
        }));

        // Get reporters info
        infoFetchPromises.push(User.findOne({
            where: {
                id: topicReport.creatorId
            }
        }));

        // Get Topic edit/admin Member list
        infoFetchPromises.push(_getTopicMemberUsers(topicReport.topicId, TopicMemberUser.LEVELS.edit));

        const [topic, userReporter, topicMemberList] = await Promise.all(infoFetchPromises);
        const topicModerators = await _getModerators(topic.sourcePartnerId);

        const linkViewTopic = urlLib.getFe('/topics/:topicId', { topicId: topic.id });

        const sendEmailPromises = [];

        if (userReporter.email) {
            // 1.1 To the User (reporter) who reported the topic - https://app.citizenos.com/en/topics/ac8b66a4-ca56-4d02-8406-5e19da73d7ce
            const sendReporterEmail = async () => {
                const template = resolveTemplate('reportTopicReportReporter', userReporter.language);
                const subject = template.translations.REPORT_TOPIC_REPORT_REPORTER.SUBJECT
                    .replace('{{report.id}}', topicReport.id);

                const emailOptions = Object.assign(
                    _.cloneDeep(EMAIL_OPTIONS_DEFAULT),
                    {
                        subject: subject,
                        to: userReporter.email,
                        //Placeholders
                        userReporter: userReporter,
                        report: {
                            id: topicReport.id,
                            type: template.translations.REPORT.REPORT_TYPE[topicReport.type.toUpperCase()],
                            text: topicReport.text
                        },
                        topic: topic,
                        linkViewTopic: linkViewTopic,
                        linkViewModerationGuidelines: config.email.linkViewModerationGuidelines
                    }
                );
                emailOptions.linkedData.translations = template.translations;

                return await emailClient.sendString(template.body, emailOptions);
            };
            sendEmailPromises.push(sendReporterEmail());
        } else {
            logger.info('Could not send e-mail to Topic reporter because e-mail address does not exist', userReporter.id);
        }

        // 1.2. To admin/edit Members of the topic - https://app.citizenos.com/en/topics/ac8b66a4-ca56-4d02-8406-5e19da73d7ce?argumentsPage=1
        topicMemberList.forEach((topicMemberUser) => {
            if (topicMemberUser.email) {
                const sendTopicMemberEmail = async () => {
                    const template = resolveTemplate('reportTopicReportMember', topicMemberUser.language);
                    const subject = template.translations.REPORT_TOPIC_REPORT_MEMBER.SUBJECT
                        .replace('{{report.id}}', topicReport.id);

                    const emailOptions = Object.assign(
                        _.cloneDeep(EMAIL_OPTIONS_DEFAULT),
                        {
                            subject: subject,
                            to: topicMemberUser.email,
                            //Placeholders
                            userMember: topicMemberUser,
                            report: {
                                id: topicReport.id,
                                type: template.translations.REPORT.REPORT_TYPE[topicReport.type.toUpperCase()],
                                text: topicReport.text
                            },
                            topic: topic,
                            linkViewTopic: linkViewTopic,
                            linkViewModerationGuidelines: config.email.linkViewModerationGuidelines
                        }
                    );
                    emailOptions.linkedData.translations = template.translations;

                    return await emailClient.sendString(template.body, emailOptions);
                };
                sendEmailPromises.push(sendTopicMemberEmail());
            } else {
                logger.info('Could not send e-mail to Topic member because e-mail address does not exist', topicMemberUser.id);
            }
        });

        // 1.3 To the Moderators - https://app.citizenos.com/en/topics/ac8b66a4-ca56-4d02-8406-5e19da73d7ce?argumentsPage=1
        topicModerators.forEach((userModerator) => {
            if (userModerator.email) {
                const sendTopicModeratorEmail = async () => {
                    const template = resolveTemplate('reportTopicReportModerator', userModerator.language);
                    const subject = template.translations.REPORT_TOPIC_REPORT_MODERATOR.SUBJECT
                        .replace('{{report.id}}', topicReport.id);

                    const emailOptions = Object.assign(
                        _.cloneDeep(EMAIL_OPTIONS_DEFAULT),
                        {
                            subject: subject,
                            to: userModerator.email,
                            //Placeholders
                            userModerator: userModerator,
                            report: {
                                id: topicReport.id,
                                type: template.translations.REPORT.REPORT_TYPE[topicReport.type.toUpperCase()],
                                text: topicReport.text
                            },
                            topic: topic,
                            linkViewTopic: linkViewTopic,
                            linkViewModerationGuidelines: config.email.linkViewModerationGuidelines
                        }
                    );
                    emailOptions.linkedData.translations = template.translations;

                    return await emailClient.sendString(template.body, emailOptions);
                };
                sendEmailPromises.push(sendTopicModeratorEmail());
            } else {
                logger.info('Could not send e-mail to Topic Moderator because e-mail address does not exist', userModerator.id);
            }
        });

        return handleAllPromises(sendEmailPromises);
    };

    /**
     * Send Topic report moderation related e-mails
     *
     * @param {object} topicReport TopicReport Sequelize instance
     *
     * @returns {Promise} Topic report moderate email sending result
     *
     * @private
     *
     * @see Citizen OS Topic moderation 2 - https://app.citizenos.com/en/topics/ac8b66a4-ca56-4d02-8406-5e19da73d7ce
     *
     */
    const _sendTopicReportModerate = async (topicReport) => {
        const infoFetchPromises = [];
        const topic = topicReport.topic;

        // Get reporters info
        infoFetchPromises.push(User.findOne({
            where: {
                id: topicReport.creator.id
            }
        }));

        // Get Topic member Users
        infoFetchPromises.push(_getTopicMemberUsers(topic.id, TopicMemberUser.LEVELS.edit));

        const [userReporter, topicMemberList] = await Promise.all(infoFetchPromises);

        const linkViewTopic = urlLib.getFe('/topics/:topicId', { topicId: topic.id });

        const sendEmailPromiseses = [];

        // 2.1 To the User (reporter) who reported the topic - https://app.citizenos.com/en/topics/ac8b66a4-ca56-4d02-8406-5e19da73d7ce
        if (userReporter?.email) {
            const sendReporterEmail = async () => {
                const template = resolveTemplate('reportTopicModerateReporter', userReporter.language);
                const subject = template.translations.REPORT_TOPIC_MODERATE_REPORTER.SUBJECT
                    .replace('{{report.id}}', topicReport.id);

                const emailOptions = Object.assign(
                    _.cloneDeep(EMAIL_OPTIONS_DEFAULT),
                    {
                        subject: subject,
                        to: userReporter.email,
                        //Placeholders
                        userReporter: userReporter,
                        report: {
                            id: topicReport.id,
                            moderatedReasonType: template.translations.REPORT.REPORT_TYPE[topicReport.moderatedReasonType.toUpperCase()],
                            moderatedReasonText: topicReport.moderatedReasonText,
                            createdAt: moment(topicReport.createdAt).locale(template.language).format('LLL Z')
                        },
                        topic: topic,
                        linkViewTopic: linkViewTopic,
                        linkViewModerationGuidelines: config.email.linkViewModerationGuidelines
                    }
                );
                emailOptions.linkedData.translations = template.translations;

                emailOptions.images.push(
                    {
                        name: 'icon_info.png',
                        file: path.join(templateRoot, 'images/Information.png')
                    });
                return await emailClient.sendString(template.body, emailOptions);
            };
            sendEmailPromiseses.push(sendReporterEmail());
        } else {
            logger.info('Could not send e-mail to Topic reporter because e-mail address does not exist', userReporter?.id);
        }

        // 2.2 To admin/edit Members of the topic - https://app.citizenos.com/en/topics/ac8b66a4-ca56-4d02-8406-5e19da73d7ce?argumentsPage=1
        topicMemberList.forEach((topicMemberUser) => {
            if (topicMemberUser.email) {
                const sendTopicMemberEmail = async () => {
                    const template = resolveTemplate('reportTopicModerateMember', topicMemberUser.language);
                    const subject = template.translations.REPORT_TOPIC_MODERATE_MEMBER.SUBJECT
                        .replace('{{report.id}}', topicReport.id);

                    const emailOptions = Object.assign(
                        _.cloneDeep(EMAIL_OPTIONS_DEFAULT),
                        {
                            subject: subject,
                            to: topicMemberUser.email,
                            //Placeholders
                            userMember: topicMemberUser,
                            report: {
                                id: topicReport.id,
                                moderatedReasonType: template.translations.REPORT.REPORT_TYPE[topicReport.moderatedReasonType.toUpperCase()],
                                moderatedReasonText: topicReport.moderatedReasonText,
                                createdAt: moment(topicReport.createdAt).locale(template.language).format('LLL Z')
                            },
                            topic: topic,
                            linkViewTopic: linkViewTopic,
                            linkViewModerationGuidelines: config.email.linkViewModerationGuidelines
                        }
                    );
                    emailOptions.linkedData.translations = template.translations;

                    return await emailClient.sendString(template.body, emailOptions);
                };
                sendEmailPromiseses.push(sendTopicMemberEmail());
            } else {
                logger.info('Could not send e-mail to Topic member because e-mail address does not exist', topicMemberUser.id);
            }
        });

        return handleAllPromises(sendEmailPromiseses);
    };

    /**
     * Send Topic report review related e-mails
     *
     * @param {object} topicReport TopicReport Sequelize instance
     * @param {string} reviewRequestText Review request text
     *
     * @returns {Promise} Topic report review email result
     *
     * @private
     *
     * @see Citizen OS Topic moderation 3 - https://app.citizenos.com/en/topics/ac8b66a4-ca56-4d02-8406-5e19da73d7ce
     */
    const _sendTopicReportReview = async (topicReport, reviewRequestText) => {
        const topic = await Topic.findOne({
            where: {
                id: topicReport.topicId
            }
        });

        const topicModerators = await _getModerators(topic.sourcePartnerId);

        const linkViewTopic = urlLib.getFe('/topics/:topicId', { topicId: topic.id });
        const sendEmailPromises = [];

        topicModerators.forEach((userModerator) => {
            if (userModerator.email) {
                const sendTopicModeratorEmail = async () => {
                    const template = resolveTemplate('reportTopicReportReviewModerator', userModerator.language);
                    const subject = template.translations.REPORT_TOPIC_REPORT_REVIEW_MODERATOR.SUBJECT
                        .replace('{{report.id}}', topicReport.id);

                    const emailOptions = Object.assign(
                        _.cloneDeep(EMAIL_OPTIONS_DEFAULT),
                        {
                            subject: subject,
                            to: userModerator.email,
                            //Placeholders
                            userModerator: userModerator,
                            report: {
                                id: topicReport.id,
                                moderatedReasonType: template.translations.REPORT.REPORT_TYPE[topicReport.moderatedReasonType.toUpperCase()],
                                moderatedReasonText: topicReport.moderatedReasonText
                            },
                            topic: topic,
                            reviewRequestText: reviewRequestText,
                            linkViewTopic: linkViewTopic,
                            linkViewModerationGuidelines: config.email.linkViewModerationGuidelines
                        }
                    );
                    emailOptions.linkedData.translations = template.translations;

                    return emailClient.sendString(template.body, emailOptions);
                };
                sendEmailPromises.push(sendTopicModeratorEmail());
            } else {
                logger.info('Could not send e-mail to Topic Moderator because e-mail address does not exist', userModerator.id);
            }
        });

        return await Promise.all(sendEmailPromises);
    };

    /**
     * Send Topic report resolve related e-mails
     *
     * @param {object} topicReport TopicReport Sequelize instance
     *
     * @returns {Promise} Topic report resolve email result
     *
     * @private
     *
     * @see Citizen OS Topic moderation 4 - https://app.citizenos.com/en/topics/ac8b66a4-ca56-4d02-8406-5e19da73d7ce
     */
    const _sendTopicReportResolve = async (topicReport) => {
        const infoFetchPromises = [];

        // Topic info
        infoFetchPromises.push(Topic.findOne({
            where: {
                id: topicReport.topicId
            }
        }));

        // Get reporters info
        infoFetchPromises.push(User.findOne({
            where: {
                id: topicReport.creatorId
            }
        }));

        // Get Topic edit/admin Member list
        infoFetchPromises.push(_getTopicMemberUsers(topicReport.topicId, TopicMemberUser.LEVELS.edit));

        const [topic, userReporter, topicMemberList] = await Promise.all(infoFetchPromises);

        const linkViewTopic = urlLib.getFe('/topics/:topicId', { topicId: topic.id });


        const sendEmailPromises = [];

        // 4.1 To the User (reporter) who reported the topic - https://app.citizenos.com/en/topics/ac8b66a4-ca56-4d02-8406-5e19da73d7ce
        if (userReporter.email) {
            const sendReporterEmail = async () => {
                const template = resolveTemplate('reportTopicReportResolveReporter', userReporter.language);
                const subject = template.translations.REPORT_TOPIC_REPORT_RESOLVE_REPORTER.SUBJECT
                    .replace('{{report.id}}', topicReport.id);

                const emailOptions = Object.assign(
                    _.cloneDeep(EMAIL_OPTIONS_DEFAULT),
                    {
                        subject: subject,
                        to: userReporter.email,
                        //Placeholders
                        userReporter: userReporter,
                        report: {
                            createdAt: moment(topicReport.createdAt).locale(template.language).format('LLL Z')
                        },
                        topic: topic,
                        linkViewTopic: linkViewTopic,
                        linkViewModerationGuidelines: config.email.linkViewModerationGuidelines
                    }
                );
                emailOptions.linkedData.translations = template.translations;

                return await emailClient.sendString(template.body, emailOptions);
            };
            sendEmailPromises.push(sendReporterEmail());
        } else {
            logger.info('Could not send e-mail to Topic reporter because e-mail address does not exist', userReporter.id);
        }


        // 4.2 To admin/edit Members of the topic - https://app.citizenos.com/en/topics/ac8b66a4-ca56-4d02-8406-5e19da73d7ce?argumentsPage=1
        topicMemberList.forEach((topicMemberUser) => {
            if (topicMemberUser.email) {
                const sendTopicMemberEmail = async () => {
                    const template = resolveTemplate('reportTopicReportResolveMember', topicMemberUser.language);
                    const subject = template.translations.REPORT_TOPIC_REPORT_RESOLVE_MEMBER.SUBJECT
                        .replace('{{report.id}}', topicReport.id);

                    const emailOptions = Object.assign(
                        _.cloneDeep(EMAIL_OPTIONS_DEFAULT),
                        {
                            subject: subject,
                            to: topicMemberUser.email,
                            //Placeholders
                            userMember: topicMemberUser,
                            topic: topic,
                            linkViewTopic: linkViewTopic,
                            linkViewModerationGuidelines: config.email.linkViewModerationGuidelines
                        }
                    );
                    emailOptions.linkedData.translations = template.translations;

                    return await emailClient.sendString(template.body, emailOptions);
                };
                sendEmailPromises.push(sendTopicMemberEmail());
            } else {
                logger.info('Could not send e-mail to Topic member because e-mail address does not exist', topicMemberUser.id);
            }
        });

        return await handleAllPromises(sendEmailPromises);
    };
    const flattenObj = (obj, parent, res = {}) => {
        for (const key of Object.keys(obj)) {
            const propName = parent ? parent + '.' + key : key;
            if (typeof obj[key] === 'object') {
                flattenObj(obj[key], propName, res);
            } else {
                res[propName] = obj[key];
            }
        }
        return res;
    }
    const handleTranslation = (translations, key) => {
        if (!translations || typeof key !== 'string' || !key) return false;
        let translationsUsed = flattenObj(translations);
        const translation = translationsUsed[key];
        if (translation && translation.indexOf('@:') === 0) {
            return translationsUsed[translation.substring(2)];
        }
        if (translation === undefined) return '';

        return translation;
    }
    const _sendTopicNotification = async (notification, users) => {
        const promisesToResolve = [];
        const hasTopicId = Boolean(notification.topicIds?.length && notification.topicIds[0]);
        let isVisible = hasTopicId;
        let groupLink;
        if (notification.groupIds?.length) {
            const group = await Group.findOne({
                where: {
                    id: notification.groupIds[0]
                }
            });
            groupLink = urlLib.getFe('/groups/:groupId', { groupId: notification.groupIds[0] });
            notification.values.groupLink = groupLink;
            if (group) {
                notification.values.groupName = group.name;
            }
        }
        let linkViewTopic = hasTopicId
            ? urlLib.getFe('/topics/:topicId', { topicId: notification.topicIds[0] })
            : (groupLink || urlLib.getFe('/'));
        const linkGeneralNotificationSettings = `${urlLib.getFe('/account')}#notifications`;
        const linkTopicNotificationSettings = hasTopicId ? `${linkViewTopic}?notificationSettings` : linkGeneralNotificationSettings;
        if (hasTopicId && ['Comment', 'CommentVote'].indexOf(notification.data.object?.['@type']) > -1) {
            linkViewTopic += `?commentId=${notification.data.object.commentId || notification.data.object.id}`;
        }

        if (notification.data.type === 'Delete' && notification.data.object?.['@type'] === 'Topic') {
            isVisible = false;
        }
        users.forEach((user) => {
            const template = resolveTemplate('topicNotification', user.language || 'en');
            const translateValues = { ...notification.values };
            let notificationText = '';
            for (const [key, value] of Object.entries(notification.values)) {
                translateValues[key] = handleTranslation(template.translations, value) || value;
            }
            const mainTemplate = handleTranslation(template.translations, notification.string);
            if (mainTemplate) {
                notificationText += Mustache.render(mainTemplate, translateValues);
            }
            if (notification.values.groupItems && Object.keys(notification.values.groupItems).length > 1) {
                const baseString = notification.string.replace(/_USERACTIVITYGROUP$/, '');
                for (const [field, fieldChange] of Object.entries(notification.values.groupItems)) {
                    const fallbackField = field.split('_').pop().toLowerCase();
                    const itemValues = {
                        ...translateValues,
                        fieldName: handleTranslation(template.translations, field) || fallbackField,
                        previousValue: handleTranslation(template.translations, fieldChange?.previousValue) || fieldChange?.previousValue,
                        newValue: handleTranslation(template.translations, fieldChange?.newValue) || fieldChange?.newValue
                    };
                    const statusString = `${baseString}_STATUS`;
                    const itemKey = (field === 'NOTIFICATIONS.NOTIFICATION_TOPIC_FIELD_STATUS' && handleTranslation(template.translations, statusString))
                        ? statusString
                        : baseString;
                    const itemTemplate = handleTranslation(template.translations, itemKey);
                    if (itemTemplate) {
                        notificationText += '<p>' + Mustache.render(itemTemplate, itemValues) + '</p>';
                    }
                }
            }
            if (!notificationText || !notificationText.trim()) {
                logger.warn('Skipping empty topic notification email for string:', notification.string);
                return;
            }
            const images = [
                {
                    name: 'Warning.png',
                    file: path.join(templateRoot, 'images/Warning.png')
                }].concat(EMAIL_OPTIONS_DEFAULT.images);

            const emailOptions = Object.assign(
                _.cloneDeep(EMAIL_OPTIONS_DEFAULT), // Deep clone to guarantee no funky business messing with the class level defaults, cant use Object.assign({}.. as this is not a deep clone.
                {
                    subject: renderPlainText(handleTranslation(template.translations, 'NOTIFICATIONS.SUBJECT'), translateValues),
                    to: user.email,
                    toUser: user,
                    images,
                    userName: user.name,
                    linkViewTopic,
                    groupLink,
                    isVisible: isVisible,
                    linkTopicNotificationSettings,
                    linkGeneralNotificationSettings,
                    notificationText,
                    topicTitle: notification.values.topicTitle
                }
            );

            emailOptions.linkedData.translations = template.translations;
            const userEmailPromise = emailClient.sendString(template.body, emailOptions);

            promisesToResolve.push(userEmailPromise);
        });
        return handleAllPromises(promisesToResolve);
    };

    const _sendVoteReminder = async (users, vote, topicId) => {
        let topicRes = await db.query(`
                SELECT id, title, muc.count as "members.users.count" FROM "Topics" t
                LEFT JOIN (
                    SELECT tmu."topicId", COUNT(tmu."memberId") AS "count" FROM (
                        SELECT
                            tmuu."topicId",
                            tmuu."userId" AS "memberId"
                        FROM "TopicMemberUsers" tmuu
                        WHERE tmuu."deletedAt" IS NULL
                        UNION
                        SELECT
                            tmg."topicId",
                            gm."userId" AS "memberId"
                        FROM "TopicMemberGroups" tmg
                            LEFT JOIN "GroupMemberUsers" gm ON (tmg."groupId" = gm."groupId")
                            JOIN "Groups" gr on gr.id = tmg."groupId"
                        WHERE tmg."deletedAt" IS NULL
                        AND gm."deletedAt" IS NULL
                        AND gr."deletedAt" IS NULL
                    ) AS tmu GROUP BY "topicId"
                ) AS muc ON (muc."topicId" = t.id)
                WHERE t.id = :topicId
            ;`, {
            replacements: {
                topicId: topicId
            },
            type: db.QueryTypes.SELECT,
            raw: true,
            nest: true
        });
        const topic = topicRes[0];
        const linkViewTopic = urlLib.getFe('/topics/:topicId', { topicId: topicId });
        const linkToApplication = urlLib.getFe();
        let templateName = 'voteReminder';
        let customStyles = EMAIL_OPTIONS_DEFAULT.styles;

        const emailsSendPromises = users.map((toUser) => {
            if (!toUser.email) {
                logger.info('Skipping invite e-mail to user as there is no email on the profile', toUser.email);
                return Promise.resolve();
            }

            const template = resolveTemplate(templateName, toUser.language);

            // Handle Partner links
            // TODO: could use Mu here...
            const subject = template.translations.VOTE_REMINDER.SUBJECT

            // In case Topic has no title, just show the full url.
            topic.title = topic.title ? topic.title : linkViewTopic;

            const linkedData = _.cloneDeep(EMAIL_OPTIONS_DEFAULT.linkedData);
            linkedData.translations = template.translations;
            const images = [
                {
                    name: 'Warning.png',
                    file: path.join(templateRoot, 'images/Warning.png')
                },
                {
                    name: 'Voting.png',
                    file: path.join(templateRoot, 'images/Voting.png')
                }].concat(EMAIL_OPTIONS_DEFAULT.images);
            let daysLeft;
            let voteEndsAt;
            if (vote.endsAt) {
                daysLeft = moment(vote.endsAt).diff(moment(), 'days'),
                    voteEndsAt = `${moment(vote.endsAt).format('YYYY-MM-DD HH:mm')} GMT+00:00`;
            }
            // votesCountRequired - add when vote settings support required vote count
            const emailOptions = {
                // from: from, - comes from emailClient.js configuration
                subject: subject,
                to: toUser.email,
                images: images,
                toUser: toUser,
                voteCount: (vote.votersCount || 0),
                topic: topic,
                daysLeft: daysLeft,
                voteEndsAt: voteEndsAt,
                linkViewTopic: linkViewTopic,
                linkToApplication: linkToApplication,
                provider: _.cloneDeep(EMAIL_OPTIONS_DEFAULT.provider),
                styles: customStyles,
                linkToPlatformText: template.translations.LAYOUT.LINK_TO_PLATFORM,
                linkedData
            };

            return emailClient.sendString(template.body, emailOptions);
        });

        return handleAllPromises(emailsSendPromises);
    };
    const _sendNewsletter = async (templateName) => {
        if (typeof templateName !== 'string' || !SAFE_TEMPLATE_NAME_RE.test(templateName)) {
            throw new Error('Invalid newsletter template name');
        }
        const timer = ms => new Promise(res => setTimeout(res, ms));

        try {
            const linkToApplication = urlLib.getFe();
            let customStyles = EMAIL_OPTIONS_DEFAULT.styles;

            let usersCount = (await db.query(`
            SELECT COUNT(u.id)
            FROM "Users" u
            WHERE NOT EXISTS (
                SELECT 1 FROM "UserNewsletters" un
                WHERE un."userId" = u.id
                AND un."newsletterName" = :templateName
            )
            AND u.email IS NOT NULL
            AND u."deletedAt" IS NULL;
        `, {
                replacements: {
                    templateName
                },
                type: db.QueryTypes.SELECT,
                raw: true,
                nested: true
            }))[0].count;
            if (usersCount > 5000) {
                usersCount = 5000;
            }
            const maxLoops = Math.ceil(usersCount / 50);
            let loop = 0;

            logger.info('Sending newsletter batch count', templateName, usersCount, maxLoops);

            while (loop < maxLoops) {
                const users = (await db.query(`
                    SELECT u.id, u.name, u.language, u.email
                    FROM "Users" u
                    WHERE NOT EXISTS (
                        SELECT 1 FROM "UserNewsletters" un
                        WHERE un."userId" = u.id
                        AND un."newsletterName" = :templateName
                    )
                    AND u.email IS NOT NULL
                    AND u."deletedAt" IS NULL
                    ORDER BY u.id ASC
                    LIMIT 50;
                `, {
                    replacements: {
                        templateName
                    },
                    type: db.QueryTypes.SELECT,
                    raw: true,
                    nested: true
                }));
                if (!users.length) {
                    break;
                }
                const emailsSendPromises = users.map(async (toUser) => {
                    if (!toUser.email) {
                        logger.info('Skipping invite e-mail to user as there is no email on the profile', toUser.email);
                        return Promise.resolve();
                    }

                    await models.UserNewsletter.create({
                        userId: toUser.id,
                        newsletterName: templateName
                    });

                    const template = resolveTemplate(templateName, toUser.language);

                    // Handle Partner links
                    // TODO: could use Mu here...
                    const subject = template.translations.NEWSLETTER?.SUBJECT || 'Changes in the Citizen OS Platform User Experience'
                    const linkedData = _.cloneDeep(EMAIL_OPTIONS_DEFAULT.linkedData);
                    linkedData.translations = template.translations;
                    const images = [
                        {
                            name: 'ideation.jpg',
                            file: path.join(templateRoot, 'images/newsletter/ideation.jpg')
                        }].concat(EMAIL_OPTIONS_DEFAULT.images);
                    const emailOptions = {
                        // from: from, - comes from emailClient.js configuration
                        subject: subject,
                        to: toUser.email,
                        images: images,
                        toUser: toUser,
                        linkToApplication: linkToApplication,
                        provider: _.cloneDeep(EMAIL_OPTIONS_DEFAULT.provider),
                        styles: customStyles,
                        linkToPlatformText: template.translations.LAYOUT.LINK_TO_PLATFORM,
                        linkedData
                    };

                    return emailClient.sendString(template.body, emailOptions);
                });

                await handleAllPromises(emailsSendPromises);
                await timer(2000); //Delay between sending e-mails
                loop++;
            }
        } catch (err) {
            logger.error('NEWSLETTER ERROR', err);
        }
    };

    const _sendRequestAddTopicGroup = async (request) => {
        const group = await Group.findOne({
            where: {
                id: request.groupId
            }
        });
        const topic = await Topic.findOne({
            where: {
                id: request.topicId
            }
        });

        const fromUser = await User.findOne({
            where: {
                id: request.creatorId
            }
        })
        const groupAdmins = await _getGroupMemberUsers(request.groupId, 'admin');
        const linkViewTopic = urlLib.getFe('/topics/:topicId', { topicId: topic.id });
        const linkToApplication = urlLib.getFe();
        let templateName = 'addTopicGroup';
        let customStyles = EMAIL_OPTIONS_DEFAULT.styles;

        const linkAcceptTopic = urlLib.getApi('/api/users/self/groups/:groupId/requests/topics/:requestId/accept', { groupId: group.id, requestId: request.id });
        const linkRejectTopic = urlLib.getApi('/api/users/self/groups/:groupId/requests/topics/:requestId/reject', { groupId: group.id, requestId: request.id });

        const emailsSendPromises = groupAdmins.map((toUser) => {
            if (!toUser.email) {
                logger.info('Skipping invite e-mail to user as there is no email on the profile', toUser.email);
                return Promise.resolve();
            }

            const template = resolveTemplate(templateName, toUser.language);

            const subject = renderPlainText(handleTranslation(template.translations, 'REQUEST_ADD_TOPIC_TO_GROUP.SUBJECT'), { group });
            const topicObject = topic.toJSON ? topic.toJSON() : { ...topic };
            // In case Topic has no title, just show fallback.
            topicObject.title = (typeof topic.title === 'string' && topic.title.trim())
                ? topic.title
                : (template.translations.INVITE_TOPIC?.UNTITLED_TOPIC || 'Untitled topic');

            const linkedData = _.cloneDeep(EMAIL_OPTIONS_DEFAULT.linkedData);
            linkedData.translations = template.translations;

            const token = cosJwt.getTokenRestrictedUse(
                {
                    userId: toUser.id
                },
                [
                    'GET /api/users/self/groups/:groupId/requests/topics/:requestId/accept'
                        .replace(':groupId', group.id)
                        .replace(':topicId', topic.id)
                        .replace(':requestId', request.id),
                    'GET /api/users/self/groups/:groupId/requests/topics/:requestId/reject'
                        .replace(':groupId', group.id)
                        .replace(':topicId', topic.id)
                        .replace(':requestId', request.id)
                ]
            );

            // votesCountRequired - add when vote settings support required vote count
            const emailOptions = {
                // from: from, - comes from emailClient.js configuration
                subject: subject,
                to: toUser.email,
                images: EMAIL_OPTIONS_DEFAULT.images,
                toUser: toUser,
                fromUser,
                group: group,
                level: template.translations['TXT_TOPIC_LEVELS_' + request.level.toUpperCase()],
                visibility: handleTranslation(template.translations, 'TXT_TOPIC_VISIBILITY_' + topic.visibility.toUpperCase()),
                topic: topicObject,
                message: request.text,
                linkAcceptTopic: linkAcceptTopic + '?token=' + encodeURIComponent(token),
                linkRejectTopic: linkRejectTopic + '?token=' + encodeURIComponent(token),
                linkViewTopic: linkViewTopic,
                linkToApplication: linkToApplication,
                provider: _.cloneDeep(EMAIL_OPTIONS_DEFAULT.provider),
                styles: customStyles,
                linkToPlatformText: template.translations.LAYOUT.LINK_TO_PLATFORM,
                linkedData
            };

            return emailClient.sendString(template.body, emailOptions);
        });

        return handleAllPromises(emailsSendPromises);

    };

    return {
        sendAccountVerification: _sendAccountVerification,
        sendPasswordReset: _sendPasswordReset,
        sendTopicMemberUserInviteCreate: _sendTopicMemberUserInviteCreate,
        sendTopicMemberGroupCreate: _sendTopicMemberGroupCreate,
        sendGroupMemberUserInviteCreate: _sendGroupMemberUserInviteCreate,
        sendTopicReport: _sendTopicReport,
        sendTopicReportModerate: _sendTopicReportModerate,
        sendTopicReportReview: _sendTopicReportReview,
        sendTopicReportResolve: _sendTopicReportResolve,
        sendGroupMemberUserCreate: _sendGroupMemberUserCreate,
        sendCommentReport: _sendCommentReport,
        sendCommentReportModerate: _sendCommentReportModerate,
        sendIdeaCommentReport: _sendIdeaCommentReport,
        sendIdeaReport: _sendIdeaReport,
        sendIdeaReportModerate: _sendIdeaReportModerate,
        sendHelpRequest: _sendHelpRequest,
        sendVoteReminder: _sendVoteReminder,
        sendTopicNotification: _sendTopicNotification,
        sendFeedback: _sendFeedback,
        sendNewsletter: _sendNewsletter,
        sendRequestAddTopicGroup: _sendRequestAddTopicGroup
    };
};
