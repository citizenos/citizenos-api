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
 * @param {object} [options] Optional module settings
 * @param {boolean} [options.registerSubscribers=true] Whether to register EventBus subscribers in this process
 * @returns {object}
 */
module.exports = function createTopicModule (app, { registerSubscribers = true } = {}) {
    const etherpadService = app.get('cosEtherpad') || createEtherpadService(app);
    const topicService = createTopicService(app, { etherpadService });
    const facade = createTopicFacade(topicService);

    if (registerSubscribers) {
        registerTopicActivitySubscriber(app);
    }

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
