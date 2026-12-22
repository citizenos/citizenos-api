'use strict';

const config = require('config');
const path = require('path');
const fs = require('fs');
const fsExtra = require('fs-extra');
const log4js = require('log4js');
const models = require('../../db/models');
const QueryStream = require('pg-query-stream');
const lodash = require('lodash');
const Promise = require('bluebird');
const moment = require('moment');
const mu = require('mu2');
const querystring = require('querystring');
const sanitizeFilename = require('sanitize-filename');
const uuid = require('uuid');
const jwt = require('jsonwebtoken');
const fastCsv = require('fast-csv');
const Bdoc = require('../../libs/bdoc');
const superagent = require('superagent');
const SevenZip = require('node-7z');
const Busboy = require('busboy');
const StreamUpload = require('stream_upload');

const { parseEnabledDomains, parseEventDeliveryMode } = require('./domainsConfig');
const createContainer = require('./container');
const createEventBus = require('./eventBus');

function createMinimalAppContainer (env) {
    const store = new Map();
    store.set('env', env);

    const runtime = {
        settings: { env },
        get (key) {
            return store.get(key);
        },
        set (key, value) {
            store.set(key, value);
            if (key === 'env') {
                runtime.settings.env = value;
            }
            return runtime;
        }
    };

    return runtime;
}

function createNoopRedis () {
    return {
        getRateLimitStore: () => undefined,
        getSpeedLimitStore: () => undefined,
        client: null,
        close: async () => {},
        setResetPasswordToken: async () => {},
        getResetPasswordToken: async () => null,
        deleteResetPasswordToken: async () => {},
        setWebEidNonce: async () => {},
        consumeWebEidNonce: async () => false,
        setPasswordChangedAt: async () => {},
        getPasswordChangedAt: async () => null,
        getActivityUnreadCount: async () => null,
        setActivityUnreadCount: async () => {},
        getActivityUnreadVersions: async (keys) => (Array.isArray(keys) ? keys.map(() => '0') : []),
        bumpActivityUnreadVersions: async () => {}
    };
}

/**
 * Shared composition root for domain modules, queries, EventBus, and shared infrastructure.
 * Used by both HTTP API (`createApp.js`) and background worker (`createWorker.js`).
 *
 * @param {object} [options] Optional runtime bootstrap settings
 * @param {object} [options.app] Existing Express app instance (when omitted, builds a lightweight container)
 * @param {string|string[]|Set<string>} [options.enabledDomains] Domains enabled for subscribers/routes (default: ENABLED_DOMAINS || 'all')
 * @param {string} [options.eventDeliveryMode] 'inline' or 'outbox' (default: EVENT_DELIVERY_MODE || 'inline')
 * @param {boolean} [options.registerSubscribers] Override subscriber registration (default: eventDeliveryMode !== 'outbox')
 * @param {object} [options.redis] Pre-configured Redis helper instance
 * @param {boolean} [options.connectRedis=true] Whether to initialize a Redis connection
 * @param {boolean} [options.checkEtherpad=true] Whether to run startup Etherpad token probe
 * @returns {{ app: object, container: object, enabledDomains: Set<string>, eventDeliveryMode: string }}
 */
function createRuntime (options = {}) {
    const env = process.env.NODE_ENV || 'development';
    const runtime = options.app || createMinimalAppContainer(env);
    const container = createContainer(runtime);

    const enabledDomains = parseEnabledDomains(options.enabledDomains ?? process.env.ENABLED_DOMAINS);
    const eventDeliveryMode = parseEventDeliveryMode(options.eventDeliveryMode ?? process.env.EVENT_DELIVERY_MODE);
    const registerSubscribers = options.registerSubscribers ?? (eventDeliveryMode !== 'outbox');

    const shouldRegisterSubscribers = (domainName) => Boolean(registerSubscribers && enabledDomains.has(domainName));

    container.register('enabledDomains', enabledDomains);
    container.register('eventDeliveryMode', eventDeliveryMode);

    // App paths
    const APP_ROOT = path.join(__dirname, '../..');
    const PUBLIC_ROOT = path.join(APP_ROOT, 'public');
    const FILE_ROOT = path.join(APP_ROOT, 'files');
    const TEMPLATE_ROOT = path.join(APP_ROOT, 'views');
    const EMAIL_TEMPLATE_ROOT = path.join(APP_ROOT, 'views/emails');
    const EMAIL_TEMPLATE_ROOT_LOCAL = path.join(APP_ROOT, 'config/emails');

    runtime.set('APP_ROOT', APP_ROOT);
    runtime.set('PUBLIC_ROOT', PUBLIC_ROOT);
    runtime.set('FILE_ROOT', FILE_ROOT);
    runtime.set('TEMPLATE_ROOT', TEMPLATE_ROOT);
    runtime.set('EMAIL_TEMPLATE_ROOT', EMAIL_TEMPLATE_ROOT);
    runtime.set('EMAIL_TEMPLATE_ROOT_LOCAL', EMAIL_TEMPLATE_ROOT_LOCAL);

    if (typeof config.logging === 'string') {
        config.logging = JSON.parse(config.logging); // Support JSON string from ENV
    }
    log4js.configure(config.logging.log4js);
    const util = require('../../libs/util');
    const logger = util.wrapLogger(log4js.getLogger(runtime.settings.env));

    runtime.set('logger', logger);
    runtime.set('config', config);

    let redisInstance = options.redis;
    if (!redisInstance) {
        if (options.connectRedis === false) {
            redisInstance = createNoopRedis();
        } else {
            redisInstance = require('../../libs/redis')(runtime);
        }
    }
    runtime.set('redis', redisInstance);
    runtime.set('redisCache', redisInstance);

    const etherpadClient = require('etherpad-lite-client').connect(config.services.etherpad);

    const isMochaTest = typeof global.it === 'function' ||
        typeof global.describe === 'function' ||
        process.argv.some((arg) => arg.includes('mocha')) ||
        process.env.MOCK_ETHERPAD === 'true';

    if (runtime.get('env') === 'test' && isMochaTest) {
        etherpadClient.checkToken = function (args, cb) {
            if (typeof args === 'function') cb = args;
            cb && cb(null, {});
        };
        etherpadClient.createPad = function (args, cb) {
            if (typeof args === 'function') cb = args;
            cb && cb(null, {});
        };
        etherpadClient.getHTML = function (args, cb) {
            if (typeof args === 'function') cb = args;
            cb && cb(null, { html: '<html><body></body></html>' });
        };
        etherpadClient.setHTML = function (args, cb) {
            if (typeof args === 'function') cb = args;
            cb && cb(null, {});
        };
        etherpadClient.deletePad = function (args, cb) {
            if (typeof args === 'function') cb = args;
            cb && cb(null, {});
        };
        etherpadClient.getRevisionsCount = function (args, cb) {
            if (typeof args === 'function') cb = args;
            cb && cb(null, { revisions: 1 });
        };
        etherpadClient.restoreRevision = function (args, cb) {
            if (typeof args === 'function') cb = args;
            cb && cb(null, {});
        };
    }

    // Promisifications
    Promise.promisifyAll(fs);
    Promise.promisifyAll(fsExtra);
    Promise.promisifyAll(mu);
    Promise.promisifyAll(etherpadClient);

    if (options.checkEtherpad !== false) {
        // Check Etherpad availability, warn if Etherpad is not running, but continue.
        etherpadClient.checkTokenAsync()
            .then(function () {
                logger.info('Connected to Etherpad', etherpadClient.options.host, etherpadClient.options.port);
            })
            .catch(function (err) {
                logger.error('Failed to connect to Etherpad.', {
                    error: err.message,
                    host: etherpadClient.options.host,
                    port: etherpadClient.options.port
                });
            });
    }

    if (config.storage?.type.toLowerCase() === 's3') {
        const cosS3 = require('../../libs/cosS3')(runtime);
        runtime.set('cosS3', cosS3);
    }

    const storage = require('../shared/storage')(runtime);
    container.register('storage', storage);
    container.register('objectStorage', storage.objectStorage);

    runtime.set('url', require('url'));
    runtime.set('lodash', lodash);
    runtime.set('validator', require('validator'));
    runtime.set('Promise', Promise);
    runtime.set('fs', fs);
    runtime.set('crypto', require('crypto'));
    runtime.set('querystring', querystring);
    runtime.set('fsExtra', fsExtra);
    runtime.set('sanitizeFilename', sanitizeFilename);
    runtime.set('uuid', uuid);
    runtime.set('jwt', jwt);
    runtime.set('fastCsv', fastCsv);
    runtime.set('Bdoc', Bdoc);
    runtime.set('etherpadClient', etherpadClient);
    runtime.set('superagent', superagent);
    runtime.set('moment', moment);
    runtime.set('SevenZip', SevenZip);
    runtime.set('busboy', Busboy);
    runtime.set('stream_upload', StreamUpload);

    mu.root = TEMPLATE_ROOT;
    runtime.set('mu', mu);

    runtime.set('models', models);
    runtime.set('QueryStream', QueryStream);

    const accessService = require('../domains/access')(runtime);
    container.register('accessService', accessService);
    container.register('permissionsService', accessService);

    const eventBus = createEventBus(runtime, { deliveryMode: eventDeliveryMode });
    container.register('eventBus', eventBus);

    runtime.set('urlLib', require('../../libs/url')(config));
    runtime.set('util', util);
    runtime.set('cosJwt', require('../../libs/cosJwt')(runtime));
    runtime.set('cosUpload', require('../../libs/cosUpload')(runtime));
    runtime.set('ssrf', require('../../libs/ssrf'));
    runtime.set('cryptoLib', require('../../libs/crypto'));

    const eid = require('../shared/eid')(runtime);
    container.register('eid', eid);
    container.register('certTrust', eid.certTrust);
    container.register('webEid', eid.webEid);
    if (eid.smartId) {
        container.register('smartId', eid.smartId);
    }
    if (eid.mobileId) {
        container.register('mobileId', eid.mobileId);
    }

    if (typeof config.email === 'string') {
        config.email = JSON.parse(config.email); // Support JSON string from ENV
    }
    config.email.layout = config.email.layout || path.join(EMAIL_TEMPLATE_ROOT, 'layouts/default.html');
    const mail = require('../shared/mail')(runtime);
    container.register('mail', mail);
    container.register('emailClient', mail.emailClient);

    const createActivityModule = require('../domains/activity');
    const activityModule = createActivityModule(runtime, {
        registerSubscribers: shouldRegisterSubscribers('activity')
    });
    container.register('activityFacade', activityModule.facade);
    container.register('activityService', activityModule.activityService);
    container.register('activityLogService', activityModule.activityLogService);
    container.register('cosActivities', activityModule.cosActivitiesService);
    container.register('notifications', activityModule.notificationsService);
    container.register('email', activityModule.emailComposerService);

    const createIdentityModule = require('../domains/identity');
    const identityModule = createIdentityModule(runtime);
    container.register('identityService', identityModule.facade);
    container.register('authService', identityModule.authService);
    container.register('authHelpers', identityModule.authService);
    container.register('userService', identityModule.userService);
    container.register('partnerService', identityModule.partnerService);

    const createTopicModule = require('../domains/topic');
    const topicModule = createTopicModule(runtime, {
        registerSubscribers: shouldRegisterSubscribers('topic')
    });
    container.register('cosEtherpad', topicModule.etherpadService);
    container.register('cosHtmlToDocx', topicModule.docxService);
    container.register('topicFacade', topicModule.facade);
    container.register('topicService', topicModule.topicService);

    const createCommentsModule = require('../domains/comments');
    const commentsModule = createCommentsModule(runtime);
    container.register('commentsFacade', commentsModule.facade);
    container.register('commentsService', commentsModule.commentsService);

    const createDiscussionModule = require('../domains/discussion');
    const discussionModule = createDiscussionModule(runtime);
    container.register('discussionFacade', discussionModule.facade);
    container.register('discussionService', discussionModule.discussionService);

    const createIdeationModule = require('../domains/ideation');
    const ideationModule = createIdeationModule(runtime);
    container.register('ideationFacade', ideationModule.facade);
    container.register('ideationService', ideationModule.ideationService);

    const createVotesModule = require('../domains/votes');
    const votesModule = createVotesModule(runtime, {
        registerSubscribers: shouldRegisterSubscribers('votes')
    });
    container.register('votesFacade', votesModule.facade);
    container.register('voteService', votesModule.voteService);
    container.register('cosSignature', votesModule.signingService);

    const createGroupModule = require('../domains/group');
    const groupModule = createGroupModule(runtime);
    container.register('groupFacade', groupModule.facade);
    container.register('groupService', groupModule.groupService);

    // Services are registered in an explicit order (formerly alphabetical fs.readdirSync).
    // Keep this list in sync with services/*.js; a service is exposed as `<name>Service`.
    const MIGRATED_SERVICES = ['activity', 'activityLog', 'auth', 'comments', 'discussion', 'group', 'ideation', 'permissions', 'search', 'topic', 'user', 'vote'];
    const SERVICES = [];
    const unlistedServices = fs.readdirSync(path.join(APP_ROOT, 'services'))
        .filter((f) => f.endsWith('.js') && !SERVICES.includes(path.basename(f, '.js')) && !MIGRATED_SERVICES.includes(path.basename(f, '.js')));
    if (unlistedServices.length) {
        throw new Error('Services missing from SERVICES list in createRuntime.js: ' + unlistedServices.join(', '));
    }
    SERVICES.forEach(function (name) {
        container.register(name + 'Service', require(path.join(APP_ROOT, 'services', name))(runtime));
    });

    const searchQuery = require('../queries/search.query')(runtime);
    container.register('searchQuery', searchQuery);
    container.register('searchService', searchQuery);

    const topicReadModelQuery = require('../queries/topicReadModel.query')(runtime);
    container.register('topicReadModelQuery', topicReadModelQuery);

    const groupTopicsQuery = require('../queries/groupTopics.query')(runtime);
    container.register('groupTopicsQuery', groupTopicsQuery);

    const statsQuery = require('../queries/stats.query')(runtime);
    container.register('statsQuery', statsQuery);

    return {
        app: runtime,
        container,
        enabledDomains,
        eventDeliveryMode
    };
}

module.exports = createRuntime;
