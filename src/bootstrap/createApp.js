'use strict';

const config = require('config');

// Increase MaxListeners to prevent warnings during large test suites where Supertest attaches many listeners
require('events').EventEmitter.defaultMaxListeners = 100;
const express = require('express');
const session = require('express-session');
const path = require('path');
const cookieParser = require('cookie-parser');
const cors = require('cors');
const log4js = require('log4js');
const models = require('../../db/models');
const QueryStream = require('pg-query-stream');
const morgan = require('morgan');
const lodash = require('lodash');
const Promise = require('bluebird');
const moment = require('moment');
const mu = require('mu2');
const fs = require('fs');
const querystring = require('querystring');
const fsExtra = require('fs-extra');
const sanitizeFilename = require('sanitize-filename');
const uuid = require('uuid');
const jwt = require('jsonwebtoken');
const fastCsv = require('fast-csv');
const Bdoc = require('../../libs/bdoc');
const superagent = require('superagent');
const helmet = require('helmet');
const SevenZip = require('node-7z');
const swaggerUi = require('swagger-ui-express');
const swaggerDocument = require('../../swagger.json');
const Busboy = require('busboy');
const StreamUpload = require('stream_upload');
const SlowDown = require('express-slow-down');
const rateLimit = require('express-rate-limit')

/**
 * Express application composition root.
 * Phase 0 of docs/DOMAIN_MODULARIZATION_PLAN.md: behaviour is identical to the former monolithic app.js.
 *
 * @returns {object} Express app
 */
function createApp() {
const app = express();
    const container = require('./container')(app);
app.set('trust proxy', config.api?.trustProxy ?? 1);
app.use(helmet({
    contentSecurityPolicy: false,
    crossOriginResourcePolicy: false
}));
app.set('redis', require('../../libs/redis')(app));
app.set('redisCache', app.get('redis'));

const { getRateLimitStore, getSpeedLimitStore } = app.get('redis');
let rateLimiterCounter = 0;
let speedLimiterCounter = 0;

const rateLimiter = function (allowedRequests, blockTime, skipSuccess) {
    const prefix = `rl:${++rateLimiterCounter}:`;
    const limiter = rateLimit({
        store: getRateLimitStore(prefix),
        windowMs: blockTime || (15 * 60 * 1000), // default 15 minutes
        max: allowedRequests || 100,
        skipSuccessfulRequests: skipSuccess || false,
        statusCode: 429,
        requestWasSuccessful: function (req, res) {
            return res.statusCode < 400;
        },
        handler: function (req, res) {
            if (logger) {
                logger.warn('express-rate-limit', 'RATE LIMIT HIT!', `${req.method} ${req.path}`, req.ip);
            }
            if (typeof res.tooManyRequests === 'function') {
                return res.tooManyRequests('Too many requests');
            }
            return res.status(429).json({
                status: {
                    code: 42900,
                    message: 'Too many requests'
                }
            });
        },
        message: 'Too many requests'
    });

    const middleware = function (req, res, next) {
        if (app.get('env') === 'test' && process.env.ENABLE_RATE_LIMIT !== 'true') {
            return next();
        }
        return limiter(req, res, next);
    };
    middleware.storePrefix = prefix;
    return middleware;
};

const speedLimiter = function (allowedRequests, skipSuccess, blockTime, delay) {
    const prefix = `sl:${++speedLimiterCounter}:`;
    const resolvedSkipSuccess = skipSuccess ?? true;
    const limiter = SlowDown.slowDown({
        store: getSpeedLimitStore(prefix),
        windowMs: blockTime || (15 * 60 * 1000), // default 15 minutes
        delayAfter: allowedRequests || 15, // allow 15 requests per 15 minutes, then...
        delayMs: () => delay || 1000, // response time increases by default 1s per request
        skipSuccessfulRequests: resolvedSkipSuccess,
        handler: (req) => {
            logger.warn('express-slow-down', 'RATE LIMIT HIT!', `${req.method} ${req.path}`, req.ip, req.rateLimit);
        }
    });

    const middleware = function (req, res, next) {
        if (app.get('env') === 'test' && process.env.ENABLE_RATE_LIMIT !== 'true') {
            return next();
        }
        return limiter(req, res, next);
    };
    middleware.storePrefix = prefix;
    middleware.skipSuccessfulRequests = resolvedSkipSuccess;
    return middleware;
};

app.set('rateLimiter', rateLimiter);
app.set('speedLimiter', speedLimiter);
if (['development', 'test'].includes(app.get('env')) || config.api?.enableSwagger === true) {
    app.use('/documentation', swaggerUi.serve, swaggerUi.setup(swaggerDocument));
}

app.set('x-powered-by', false);

// App settings
const APP_ROOT = path.join(__dirname, '../..');
const PUBLIC_ROOT = path.join(APP_ROOT, 'public');
const FILE_ROOT = path.join(APP_ROOT, 'files');
const TEMPLATE_ROOT = path.join(APP_ROOT, 'views');
const EMAIL_TEMPLATE_ROOT = path.join(APP_ROOT, 'views/emails');
const EMAIL_TEMPLATE_ROOT_LOCAL = path.join(APP_ROOT, 'config/emails');

app.set('APP_ROOT', APP_ROOT);
app.set('PUBLIC_ROOT', PUBLIC_ROOT);
app.set('FILE_ROOT', FILE_ROOT);
app.set('TEMPLATE_ROOT', TEMPLATE_ROOT);
app.set('EMAIL_TEMPLATE_ROOT', EMAIL_TEMPLATE_ROOT);
app.set('EMAIL_TEMPLATE_ROOT_LOCAL', EMAIL_TEMPLATE_ROOT_LOCAL);

// Init "services"
if (typeof config.logging === 'string') {
    config.logging = JSON.parse(config.logging); // Support JSON string from ENV
}
log4js.configure(config.logging.log4js);
const util = require('../../libs/util');
const logger = util.wrapLogger(log4js.getLogger(app.settings.env));

app.set('logger', logger);
app.set('config', config);

const reqLogger = morgan(config.logging.morgan.format, { // HTTP request logger - https://github.com/expressjs/morgan
    stream: {
        write: function (str) {
            logger.info(str);
        }
    }
});
app.use(reqLogger);

const etherpadClient = require('etherpad-lite-client').connect(config.services.etherpad);

const isMochaTest = typeof global.it === 'function' ||
    typeof global.describe === 'function' ||
    process.argv.some((arg) => arg.includes('mocha')) ||
    process.env.MOCK_ETHERPAD === 'true';

if (app.get('env') === 'test' && isMochaTest) {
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
        // Default mock that can be overridden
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

if (config.storage?.type.toLowerCase() === 's3') {
    const cosS3 = require('../../libs/cosS3')(app);
    app.set('cosS3', cosS3);
}

const storage = require('../shared/storage')(app);
container.register('storage', storage);
container.register('objectStorage', storage.objectStorage);

app.set('url', require('url'));
app.set('lodash', lodash);
app.set('validator', require('validator'));
app.set('Promise', Promise);
app.set('fs', fs);
app.set('crypto', require('crypto'));
app.set('querystring', querystring);
app.set('fsExtra', fsExtra);
app.set('sanitizeFilename', sanitizeFilename);
app.set('uuid', uuid);
app.set('jwt', jwt);
app.set('fastCsv', fastCsv);
app.set('Bdoc', Bdoc);
app.set('etherpadClient', etherpadClient);
app.set('superagent', superagent);
app.set('moment', moment);
app.set('SevenZip', SevenZip);
app.set('busboy', Busboy);
app.set('stream_upload', StreamUpload);

mu.root = TEMPLATE_ROOT;
app.set('mu', mu);

app.set('models', models);
app.set('QueryStream', QueryStream);

const accessService = require('../domains/access')(app);
container.register('accessService', accessService);
container.register('permissionsService', accessService);

const eventBus = require('./eventBus')(app);
container.register('eventBus', eventBus);

app.set('urlLib', require('../../libs/url')(config));
app.set('util', require('../../libs/util'));
app.set('cosJwt', require('../../libs/cosJwt')(app));
app.set('cosUpload', require('../../libs/cosUpload')(app));
app.set('ssrf', require('../../libs/ssrf'));
app.set('cryptoLib', require('../../libs/crypto'));

const eid = require('../shared/eid')(app);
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
const mail = require('../shared/mail')(app);
container.register('mail', mail);
container.register('emailClient', mail.emailClient);

const createActivityModule = require('../domains/activity');
const activityModule = createActivityModule(app);
container.register('activityFacade', activityModule.facade);
container.register('activityService', activityModule.activityService);
container.register('activityLogService', activityModule.activityLogService);
container.register('cosActivities', activityModule.cosActivitiesService);
container.register('notifications', activityModule.notificationsService);
container.register('email', activityModule.emailComposerService);

// Authentication with Passport - http://passportjs.org/guide/
const passport = require('passport');
app.set('passport', passport);
require('../../libs/passport/index')(app).init();

// Configure middleware
app.use(cookieParser());
app.use(express.json({ type: ['application/json', 'application/csp-report'] }));
app.use(express.urlencoded({ extended: false }));

// CORS
const corsOptions = JSON.parse(JSON.stringify(config.api.cors));
const corsPaths = corsOptions.paths;
delete corsOptions.paths; // Remove the paths just in case it will conflict with CORS MW options now or in the future
corsOptions.origin.forEach(function (pattern, i) {
    corsOptions.origin[i] = new RegExp(pattern, 'i');
});
const corsMiddleware = cors(corsOptions);
app.use(corsPaths, corsMiddleware); // CORS
app.options(corsPaths, corsMiddleware); // Enable CORS preflight - https://github.com/expressjs/cors#enabling-cors-pre-flight

// Static
app.use(express.static(PUBLIC_ROOT));
app.use('/static', express.static(PUBLIC_ROOT)); // If you move static below session definition, static will also generate a session

// Response handler
app.use(require('../../libs/middleware/response'));

// Load public and private key to config. Keys are used for signing JWT tokens
const sessionPrivateKey = config.session.privateKey;
if (!sessionPrivateKey || sessionPrivateKey.indexOf('PRIVATE KEY') < 0) {
    throw new Error('Invalid configuration! Invalid value for "session.privateKey".');
}

const sessionPublicKey = config.session.publicKey;
if (!sessionPublicKey || sessionPublicKey.indexOf('PUBLIC KEY') < 0) {
    throw new Error('Invalid configuration! Invalid value for "session.publicKey".');
}

const cookieSecret = config.session.secret;
if (!cookieSecret) {
    throw new Error('Invalid configuration! Missing required value for "session.secret". See https://github.com/expressjs/session#secret');
}

const cosApiKey = config.api.key;
if (!cosApiKey) {
    throw new Error('Invalid configuration! Missing required value for "api.key". Must be something unique.');
}
const buildSessionConfig = function (baseSessionConfig) {
    const cfg = Object.assign({}, baseSessionConfig);
    cfg.name = 'sessionID';
    cfg.cookie = Object.assign({}, baseSessionConfig.cookie, {
        secure: baseSessionConfig.cookie?.secure === true ? true : 'auto'
    });

    return cfg;
};
app.set('buildSessionConfig', buildSessionConfig);

const sessionConfig = buildSessionConfig(config.session);
if (app.get('env') === 'production' && !sessionConfig.store) {
    logger.warn('express-session is using MemoryStore in production; configure rateLimit.storageType="redis" to use RedisStore.');
}
app.use(session(sessionConfig));
// Cache control for API requests, fixes IE not re-validating eTags - https://trello.com/c/t45AGz4y/372-bug-mobiil-id-login-and-signing-does-not-work-on-ie11-due-to-caching-issues
app.use(/^\/api\/.*/, function (req, res, next) {
    res.set('Expires', -1);
    res.set('Cache-Control', 'must-revalidate, private');
    next();
});

// Enable sessions for API path
app.use(/^\/api\/.*/, require('../../libs/middleware/authTokenParser'));
app.use(/^\/api\/auth\/.*/, passport.initialize());
app.set('middleware.loginCheck', require('../../libs/middleware/loginCheck'));
app.set('middleware.expressRateLimitInput', require('../../libs/middleware/expressRateLimitInput')(app));
app.set('middleware.authApiKey', require('../../libs/middleware/authApiKey'));
app.set('middleware.authTokenRestrictedUse', require('../../libs/middleware/authTokenRestrictedUse'));
app.set('middleware.partnerParser', require('../../libs/middleware/partnerParser')(app));
app.set('middleware.uuidValidator', require('../../libs/middleware/uuidValidator')(app));
app.set('middleware.deprecated', require('../../libs/middleware/deprecated'));
app.set('middleware.asyncMiddleware', require('../../libs/middleware/asyncMiddleware'));

// Bot header logger
app.use(require('../../libs/middleware/botHeaderLogger'));

const createIdentityModule = require('../domains/identity');
const identityModule = createIdentityModule(app);
container.register('identityService', identityModule.facade);
container.register('authService', identityModule.authService);
container.register('authHelpers', identityModule.authService);
container.register('userService', identityModule.userService);
container.register('partnerService', identityModule.partnerService);

const createTopicModule = require('../domains/topic');
const topicModule = createTopicModule(app);
container.register('cosEtherpad', topicModule.etherpadService);
container.register('cosHtmlToDocx', topicModule.docxService);
container.register('topicFacade', topicModule.facade);
container.register('topicService', topicModule.topicService);

const createCommentsModule = require('../domains/comments');
const commentsModule = createCommentsModule(app);
container.register('commentsFacade', commentsModule.facade);
container.register('commentsService', commentsModule.commentsService);

const createDiscussionModule = require('../domains/discussion');
const discussionModule = createDiscussionModule(app);
container.register('discussionFacade', discussionModule.facade);
container.register('discussionService', discussionModule.discussionService);

const createIdeationModule = require('../domains/ideation');
const ideationModule = createIdeationModule(app);
container.register('ideationFacade', ideationModule.facade);
container.register('ideationService', ideationModule.ideationService);

const createVotesModule = require('../domains/votes');
const votesModule = createVotesModule(app);
container.register('votesFacade', votesModule.facade);
container.register('voteService', votesModule.voteService);
container.register('cosSignature', votesModule.signingService);

const createGroupModule = require('../domains/group');
const groupModule = createGroupModule(app);
container.register('groupFacade', groupModule.facade);
container.register('groupService', groupModule.groupService);

// Services are registered in an explicit order (formerly alphabetical fs.readdirSync).
// Keep this list in sync with services/*.js; a service is exposed as `<name>Service`.
const MIGRATED_SERVICES = ['activity', 'activityLog', 'auth', 'comments', 'discussion', 'group', 'ideation', 'permissions', 'search', 'topic', 'user', 'vote'];
const SERVICES = [];
const unlistedServices = fs.readdirSync(path.join(APP_ROOT, 'services'))
    .filter((f) => f.endsWith('.js') && !SERVICES.includes(path.basename(f, '.js')) && !MIGRATED_SERVICES.includes(path.basename(f, '.js')));
if (unlistedServices.length) {
    throw new Error('Services missing from SERVICES list in createApp.js: ' + unlistedServices.join(', '));
}
SERVICES.forEach(function (name) {
    container.register(name + 'Service', require(path.join(APP_ROOT, 'services', name))(app));
});

const searchQuery = require('../queries/search.query')(app);
container.register('searchQuery', searchQuery);
container.register('searchService', searchQuery);

const topicReadModelQuery = require('../queries/topicReadModel.query')(app);
container.register('topicReadModelQuery', topicReadModelQuery);

const groupTopicsQuery = require('../queries/groupTopics.query')(app);
container.register('groupTopicsQuery', groupTopicsQuery);

const statsQuery = require('../queries/stats.query')(app);
container.register('statsQuery', statsQuery);

// Load all API routes
const routesApi = path.join(APP_ROOT, 'routes/api') + '/';
fs.readdirSync(routesApi).forEach(function (file) {
    if (!file.match(/\.js$/)) { // Exclude folders
        return;
    }
    require(routesApi + file)(app);
});

// Load all internal API routes
const routesApiInternal = path.join(APP_ROOT, 'routes/api/internal') + '/';
fs.readdirSync(routesApiInternal).forEach(function (file) {
    if (!file.match(/\.js$/)) { // Exclude folders
        return;
    }
    require(routesApiInternal + file)(app);
});

app.get('/favicon.ico', function (req, res) {
    res.sendFile(path.join(PUBLIC_ROOT, 'imgs/favicon.ico'));
});

// Allow direct linking in the FE
app.get('/', function (req, res) {
    res.sendFile(path.join(PUBLIC_ROOT, 'index.html'));
});

// Error handling middleware. Must be the last in the chain
app.use(require('../../libs/sequelize/middleware/error')); //  Map Sequelize errors to user friendly responses.
app.use(require('../../libs/middleware/error'));

    return app;
}

module.exports = createApp;
