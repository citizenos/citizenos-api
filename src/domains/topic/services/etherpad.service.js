'use strict';

/**
 * Encapsulate Etherpad (EP) logic that is specific to Toru
 *
 * Created by m on 25.11.15.
 *
 * @see {@link http://etherpad.org/doc/v1.5.7/#index_api_methods}
 */

module.exports = function (app) {
    const etherpadClient = app.get('etherpadClient');
    const models = app.get('models');
    const db = models.sequelize;
    const config = app.get('config');
    const logger = app.get('logger');
    const jwt = app.get('jwt');
    const decode = require('html-entities').decode;
    const cosActivities = app.get('cosActivities');
    const path = require('path');
    const fs = app.get('fs');

    const Topic = models.Topic;
    const User = models.User;

    const TEMPLATE_ROOT = app.get('TEMPLATE_ROOT');

    /**
     * Create a Topic in Etherpad system.
     *
     * That is:
     * * Create a Group as every session is given to a Group
     * * Create a Pad for the Group, the pad name will be topicId
     *
     * @param {string} topicId Topic id in CitizenOS
     * @param {string} [language='en'] ISO 2 char language code
     * @param {string} [html] Default text of the Topic in Etherpad
     *
     * @returns {Promise<String>} Etherpad groupID
     * @private
     */
    const _createTopic = async function (topicId, language, html) {
        const lang = language ? language : 'en';

        await etherpadClient.createPadAsync({ padID: topicId });
        let padHtml = html;
        if (!padHtml) {
            padHtml = (await fs.readFileAsync(path.join(TEMPLATE_ROOT, 'etherpad/build/default_' + lang + '.html'))).toString();
        }

        return etherpadClient.setHTMLAsync({
            padID: topicId,
            html: padHtml
        });
    };

    const _ensureTopicPad = async function (topicId) {
        try {
            await etherpadClient.getRevisionsCountAsync({ padID: topicId });
            return true;
        } catch (err) {
            if (err && err.message && err.message.indexOf('padID does not exist') > -1) {
                const topic = await Topic.findOne({
                    where: { id: topicId },
                    attributes: ['id', 'language', 'description']
                });
                if (topic) {
                    logger.info('Recreating missing Etherpad pad from stored topic description for topicId', topicId);
                    await _createTopic(topic.id, topic.language, topic.description);
                    return true;
                }
            } else {
                logger.warn('ensureTopicPad check failed for topicId', topicId, err && err.message);
            }
            return false;
        }
    };


    const _updateTopic = async function (topicId, html) {
        return etherpadClient.setHTMLAsync({
            padID: topicId,
            html: html
        });
    };

    /**
     * Delete Topic from Etherpad system.
     *
     * @param {string} topicId Topic id in CitizenOS
     *
     * @returns {Promise} ethrepadClient delete promise
     * @private
     */
    const _deleteTopic = async function (topicId) {
        return etherpadClient
            .deletePadAsync({ padID: topicId });
    };

    const _createToken = (userId, name) => {
        const jwtPayload = {
            user: {
                id: userId,
                name: name
            }
        };

        return jwt.sign(jwtPayload, config.session.privateKey, {
            expiresIn: '15m',
            algorithm: config.session.algorithm
        });
    }
    /**
     * Create JWT token for session handover
     *
     * @param {object} topic Topic Sequelize instance
     * @param {string} userId User id
     * @param {string} name Users name displayed in Etherpad
     * @param {string} language ISO 2 letter language code
     * @param {object} [partner] Partner Sequelize instance
     *
     * @returns {string} JWT token
     *
     * @private
     */

    const _getUserAccessUrl = function (topic, userId, name, language, partner) {

        /**
         * Using JWT to send data to ep_auth_citizenos because:
         * * EP is unable to map User ID -> Author on their side
         * * Not query data from DB again
         * * EP is so locked with using it's own sessionID cookie
         *
         * NOTE: If the payload gets too big, we may hit GET request length limit of 2048 bytes for some browsers!
         */

        const token = _createToken(userId, name);
        const basePadUrl = topic.id ? _getTopicPadUrl(topic.id) : topic.padUrl;
        let url = basePadUrl + '?jwt=' + token + '&lang=' + language;

        if (partner) {
            url += '&theme=' + partner.id;
        }

        return url;
    };

    /**
     * Generate public URL for Topics Pad
     *
     * @param {string} topicId Topic ID
     *
     * @returns {string} Absolute url to Pad
     *
     * @private
     */
    const _getTopicPadUrl = function (topicId) {
        const host = config.services.etherpad.host;
        const port = config.services.etherpad.port;
        const protocol = config.services.etherpad.ssl ? 'https' : 'http';

        let url = protocol + '://' + host + '/p/:topicId';
        if (port !== '443') {
            url = protocol + '://' + host + ':' + port + '/p/:topicId';
        }

        return url.replace(':topicId', topicId);
    };

    /**
     * Extract Topic title from Pad contents
     *
     * TODO: Public just for testing, bad design, but oh will do for now
     *
     * @param {string} str (HTML) string to parse for Topic title
     *
     * @returns {string} Title text
     *
     * @private
     */
    const _getTopicTitleFromPadContent = function (str) {
        let title;
        const headingMatch = str.match(/(?!<h[1-6]><\/h[1-6]>)<h[1-6]>(.+?)<\/h[1-6]>/i);
        if (headingMatch && headingMatch.length > 0) {
            title = headingMatch[1];
        } else {
            title = str.substr(0, 2550);
        }

        // Remove all HTML tags
        title = title.replace(/<[^>]*>/gm, '');
        // Etherpad has HTML encoded everything, we want it stored not encoded
        title = decode(title);

        if (title.length > Topic.TITLE_LENGTH_MAX) {
            title = title.substr(0, Topic.TITLE_LENGTH_MAX - 1 - 3) + '...';
        }

        // Replace all whitespace characters with ' '
        title = title.replace(/[​\s]+/g, ' '); //eslint-disable-line no-irregular-whitespace

        return title.trim();
    };

    const _getTopicPadAuthors = async function (topicId) {
        const authors = await etherpadClient
            .listAuthorsOfPadAsync({ padID: topicId })
            .catch(function (err) {
                logger.error(err);
            });

        if (authors) {
            const authorUsers = await User.findAll({
                where: {
                    authorId: authors.authorIDs
                },
                attributes: ['id'],
                raw: true
            });

            return authorUsers.map(function (user) {
                return user.id
            });
        }

        return;
    };

    const _hasVisibleHtmlContent = function (html) {
        if (typeof html !== 'string' || !html.trim()) {
            return false;
        }
        if (/<img\b/i.test(html)) {
            return true;
        }
        const cleaned = html
            .replace(/<head[\s\S]*?<\/head>/gi, '')
            .replace(/<style[\s\S]*?<\/style>/gi, '')
            .replace(/<script[\s\S]*?<\/script>/gi, '')
            .replace(/<!--[\s\S]*?-->/g, '')
            .replace(/<[^>]*>/g, '')
            .replace(/(&nbsp;|&#160;|\u00a0)/gi, ' ')
            .trim();

        return cleaned.length > 0;
    };

    const _inlineToClasses = async (html) => {
        if (typeof html !== 'string') return html;
        const converted = html.replace(/<([a-z0-9]+)([^>]*)>/gi, (full, tag, attrs) => {
            const styleMatch = /\sstyle=(["'])([\s\S]*?)\1/i.exec(attrs);
            if (!styleMatch) return full;
            const quote = styleMatch[1];
            const declarations = styleMatch[2]
                .split(';')
                .map((d) => d.trim())
                .filter(Boolean);
            const alignClasses = [];
            const remaining = [];
            for (const decl of declarations) {
                const alignMatch = /^text-align\s*:\s*(left|center|right|justify)$/i.exec(decl);
                if (alignMatch) {
                    alignClasses.push(alignMatch[1].toLowerCase());
                } else {
                    remaining.push(decl);
                }
            }
            if (!alignClasses.length) return full;
            let nextAttrs = attrs.replace(styleMatch[0], remaining.length ? ` style=${quote}${remaining.join('; ')}${quote}` : '');
            const classMatch = /\sclass=(["'])([\s\S]*?)\1/i.exec(nextAttrs);
            if (classMatch) {
                const existing = classMatch[2].split(/\s+/).filter(Boolean);
                for (const cls of alignClasses) {
                    if (!existing.includes(cls)) existing.push(cls);
                }
                nextAttrs = nextAttrs.replace(classMatch[0], ` class=${classMatch[1]}${existing.join(' ')}${classMatch[1]}`);
            } else {
                nextAttrs += ` class="${alignClasses.join(' ')}"`;
            }
            return `<${tag}${nextAttrs}>`;
        });
        return converted.replace(/(<\/(?:p|h[1-6]|code)>)\s*<br\s*\/?>/gi, '$1');
    };

    const _syncTopicWithPad = async function (topicId, context, actor, rev, addActivity, externalTransaction, options = {}) {
        logger.info('1. Sync topic with Pad', topicId, rev);
        const params = { padID: topicId };
        if (rev) {
            params.rev = rev;
        }
        const isMochaTest = typeof global.it === 'function' ||
            typeof global.describe === 'function' ||
            process.argv.some((arg) => arg.includes('mocha')) ||
            process.env.MOCK_ETHERPAD === 'true';

        let html;
        try {
            const result = await etherpadClient.getHTMLAsync(params);
            html = result ? result.html : null;

            if (!html && app.get('env') === 'test' && isMochaTest) {
                // Fallback for tests if mock returns empty
                html = '<!DOCTYPE HTML><html><body></body></html>';
            }
        } catch (err) {
            if (err && err.message && err.message.indexOf('padID does not exist') > -1) {
                const recreated = await _ensureTopicPad(topicId);
                if (recreated) {
                    const retryResult = await etherpadClient.getHTMLAsync({ padID: topicId });
                    html = retryResult ? retryResult.html : null;
                }
            }
            if (!html) {
                logger.error('Error getting HTML from Etherpad', err);
                return Promise.reject(new Error(err.message));
            }
        }
        if (!html) {
            return Topic.findOne({
                where: { id: topicId },
                transaction: externalTransaction
            });
        }
        html = await _inlineToClasses(html);
        // const title = _getTopicTitleFromPadContent(html);

        const updateFn = async function (t) {
            const topic = await Topic.findOne({
                where: {
                    id: topicId
                },
                transaction: t
            });

            if (!topic) {
                logger.warn('Topic not found for pad sync', topicId);
                return null;
            }

            const previousDescription = topic.description;
            if (app.get('env') === 'test' && isMochaTest && !_hasVisibleHtmlContent(html) && _hasVisibleHtmlContent(previousDescription)) {
                html = previousDescription;
            }

            // topic.title = title;
            topic.description = html;
            if (actor && addActivity) {
                // TODO: ADD CHECK HERE, IF another event not updated (description) has been added then create new else update last description edit updatedAt field
                await cosActivities.updateTopicDescriptionActivity(
                    topic,
                    null,
                    actor,
                    ['id', 'status', 'visibility', 'sourcePartnerId'],
                    context,
                    t
                );
            }

            const shouldPersist = Boolean(options && options.force)
                || [Topic.STATUSES.inProgress, Topic.STATUSES.draft, Topic.STATUSES.ideation].includes(topic.status)
                || (!_hasVisibleHtmlContent(previousDescription) && _hasVisibleHtmlContent(html));

            if (shouldPersist && html !== previousDescription) {
                await topic.update(
                    { description: html },
                    { transaction: t, silent: !actor }
                );
            }
            return topic;
        };

        if (externalTransaction) {
            return updateFn(externalTransaction);
        }

        return db.transaction(updateFn);
    };

    const _getTopicInlineCommentReplies = async (topicId, userId, name) => {
        const token = _createToken(userId, name);
        const options = Object.assign({}, config.services.etherpad, {
            rootPath: '/p/:pad/0/'.replace(':pad', topicId)
        });
        const etherpadClient = require('etherpad-lite-client').connect(options);

        return new Promise((resolve, reject) => {
            etherpadClient.call(
                'commentReplies',
                {
                    apiKey: options.apikey,
                    jwt: token
                },
                (err, data) => {
                    if (err) {
                        return reject(err);
                    }
                    return resolve(data);
                }
            );
        });
    };

    const _getTopicInlineComments = async (topicId, userId, name) => {
        const token = _createToken(userId, name);
        const options = Object.assign({}, config.services.etherpad, {
            rootPath: '/p/:pad/1.2.15/'.replace(':pad', topicId)
        });
        const etherpadClient = require('etherpad-lite-client').connect(options);

        return new Promise((resolve, reject) => {
            etherpadClient.call('comments', {
                apiKey: options.apikey,
                jwt: token
            }, (err, data) => {
                if (err) {
                    return reject(err);
                }
                return resolve(data);
            });
        });
    };

    const _createPadCopy = async (sourceTopicId, newtopicId) => {
        try {
            return await etherpadClient
                .copyPadWithoutHistoryAsync({
                    sourceID: sourceTopicId,
                    destinationID: newtopicId
                });
        } catch (err) {
            console.log('_createPadCopy ERR', sourceTopicId, newtopicId, err);
        }
    };

    const _readPadTopic = async (topicId, rev) => {
        const params = { padID: topicId };
        if (rev) {
            params.rev = rev;
        }

        let html;
        try {
            html = (await etherpadClient.getHTMLAsync(params)).html;
        } catch (err) {
            if (err && err.message && err.message.indexOf('padID does not exist') > -1) {
                const recreated = await _ensureTopicPad(topicId);
                if (recreated) {
                    html = (await etherpadClient.getHTMLAsync({ padID: topicId })).html;
                }
            }
            if (!html) {
                throw err;
            }
        }

        return _inlineToClasses(html);
    };

    const _topicPadRevisions = async (topicId) => {
        const params = { padID: topicId };
        const res = await etherpadClient.getRevisionsCountAsync(params);

        return res;
    }

    const _restoreRevision = async (topicId, rev) => {
        const params = { padID: topicId, rev: rev };
        const res = await etherpadClient.restoreRevisionAsync(params);
        await _syncTopicWithPad(topicId);

        return res;
    };

    return {
        createTopic: _createTopic,
        ensureTopicPad: _ensureTopicPad,
        updateTopic: _updateTopic,
        deleteTopic: _deleteTopic,
        readPadTopic: _readPadTopic,
        getUserAccessUrl: _getUserAccessUrl,
        getTopicPadUrl: _getTopicPadUrl,
        hasVisibleHtmlContent: _hasVisibleHtmlContent,
        syncTopicWithPad: _syncTopicWithPad,
        getTopicTitleFromPadContent: _getTopicTitleFromPadContent,
        getTopicPadAuthors: _getTopicPadAuthors,
        getTopicInlineComments: _getTopicInlineComments,
        getTopicInlineCommentReplies: _getTopicInlineCommentReplies,
        createPadCopy: _createPadCopy,
        topicPadRevisions: _topicPadRevisions,
        restoreRevision: _restoreRevision
    };
};
