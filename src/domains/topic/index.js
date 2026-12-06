'use strict';

const createEtherpadService = require('./services/etherpad.service');
const CosHtmlToDocx = require('./services/docx.service');
const createTopicService = require('./services/topic.service');
const createTopicFacade = require('./public');
const registerTopicActivitySubscriber = require('./subscribers/activity.subscriber');

/**
 * Instantiate the `topic` domain module (topic core, Etherpad, DOCX, subscriber, invite resolver).
 *
 * @param {object} app Express/container application instance
 * @returns {object}
 */
module.exports = function createTopicModule (app) {
    const etherpadService = app.get('cosEtherpad') || createEtherpadService(app);
    const topicService = createTopicService(app, { etherpadService });
    const facade = createTopicFacade(topicService);

    registerTopicActivitySubscriber(app);

    const identityService = app.get('identityService');
    if (identityService && identityService.registerInviteResolver) {
        identityService.registerInviteResolver('topic', topicService.findValidTopicInvite);
    }

    return {
        topicService,
        etherpadService,
        docxService: CosHtmlToDocx,
        facade
    };
};
