'use strict';

// Increase MaxListeners to prevent warnings during large test suites where Supertest attaches many listeners
require('events').EventEmitter.defaultMaxListeners = 100;
const express = require('express');
const session = require('express-session');
const path = require('path');
const cookieParser = require('cookie-parser');
const cors = require('cors');
const morgan = require('morgan');
const fs = require('fs');
const helmet = require('helmet');
const swaggerUi = require('swagger-ui-express');
const swaggerDocument = require('../../swagger.json');
const SlowDown = require('express-slow-down');
const { rateLimit } = require('express-rate-limit');
const passport = require('passport');

const createRuntime = require('./createRuntime');
const createVoteReminderJob = require('../domains/activity/jobs/voteReminder.job');
const createIpRetentionJob = require('../domains/activity/jobs/ipRetention.job');
const requestIdMiddleware = require('../../libs/middleware/requestId');
const { HEADER_NAME: REQUEST_ID_HEADER, getRequestId, runWithRequestId } = require('../shared/utils/requestContext');

const API_ROUTE_DOMAINS = Object.freeze({
    'activity.js': ['queries', 'activity'],
    'auth.js': ['identity'],
    'discussion.js': ['discussion', 'comments'],
    'group.js': ['group'],
    'ideation.js': ['ideation'],
    'invite.js': ['identity'],
    'news.js': ['queries'],
    'partner.js': ['identity'],
    'search.js': ['queries'],
    'stats.js': ['queries'],
    'topic.js': ['topic'],
    'user.js': ['identity'],
    'vote.js': ['votes']
});

const INTERNAL_API_ROUTE_DOMAINS = Object.freeze({
    'feedback.js': ['activity'],
    'notification.js': ['topic', 'activity'],
    'report.js': ['activity'],
    'topic.js': ['topic'],
    'users.js': ['identity']
});

function hasEnabledDomain (domainsList, enabledDomains) {
    return domainsList.some((domainName) => enabledDomains.has(domainName));
}

/**
 * Express HTTP application composition root.
 * Phase 4 of docs/DOMAIN_MODULARIZATION_PLAN.md: shares non-HTTP runtime wiring with createWorker.js
 * and gates route mounting & subscriber registration by ENABLED_DOMAINS / EVENT_DELIVERY_MODE.
 *
 * @param {object} [options] Optional createRuntime overrides
 * @returns {object} Express app
 */
function createApp (options = {}) {
    const app = express();

    const { enabledDomains, eventDeliveryMode } = createRuntime({
        app,
        enabledDomains: options.enabledDomains,
        eventDeliveryMode: options.eventDeliveryMode,
        registerSubscribers: options.registerSubscribers,
        redis: options.redis,
        connectRedis: options.connectRedis,
        checkEtherpad: options.checkEtherpad
    });

    const config = app.get('config');
    const logger = app.get('logger');
    const APP_ROOT = app.get('APP_ROOT');
    const PUBLIC_ROOT = app.get('PUBLIC_ROOT');

    app.set('trust proxy', config.api?.trustProxy ?? 1);
    app.use(helmet({
        contentSecurityPolicy: false,
        crossOriginResourcePolicy: false
    }));

    const redisHelper = app.get('redis') || {};
    const getRateLimitStore = typeof redisHelper.getRateLimitStore === 'function' ? redisHelper.getRateLimitStore : () => undefined;
    const getSpeedLimitStore = typeof redisHelper.getSpeedLimitStore === 'function' ? redisHelper.getSpeedLimitStore : () => undefined;
    let rateLimiterCounter = 0;
    let speedLimiterCounter = 0;

    const rateLimiter = function (allowedRequests, blockTime, skipSuccess) {
        const prefix = `rl:${++rateLimiterCounter}:`;
        const limiter = rateLimit({
            store: getRateLimitStore(prefix),
            windowMs: blockTime || (15 * 60 * 1000), // default 15 minutes
            limit: allowedRequests || 100,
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
    app.set('x-powered-by', false);
    app.use(requestIdMiddleware);

    if (['development', 'test'].includes(app.get('env')) || config.api?.enableSwagger === true) {
        app.use('/documentation', swaggerUi.serve, swaggerUi.setup(swaggerDocument));
    }

    const morganFormatSpec = config.logging.morgan.format;
    const morganFormat = typeof morganFormatSpec === 'function'
        ? morganFormatSpec
        : (typeof morgan[morganFormatSpec] === 'function'
            ? morgan[morganFormatSpec]
            : morgan.compile(typeof morgan[morganFormatSpec] === 'string' ? morgan[morganFormatSpec] : morganFormatSpec));
    const reqLogger = morgan(function (tokens, req, res) { // HTTP request logger - https://github.com/expressjs/morgan
        const line = morganFormat(tokens, req, res);
        if (line != null) {
            const logLine = `${line}\n`;
            if (req.id && !getRequestId()) {
                runWithRequestId(req.id, () => logger.info(logLine));
            } else {
                logger.info(logLine);
            }
        }
        return null;
    });
    app.use(reqLogger);

    // Authentication with Passport - http://passportjs.org/guide/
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
    const exposedHeaders = Array.isArray(corsOptions.exposedHeaders)
        ? corsOptions.exposedHeaders.slice()
        : (corsOptions.exposedHeaders ? [corsOptions.exposedHeaders] : []);
    if (!exposedHeaders.some((header) => String(header).toLowerCase() === REQUEST_ID_HEADER.toLowerCase())) {
        exposedHeaders.push(REQUEST_ID_HEADER);
    }
    corsOptions.exposedHeaders = exposedHeaders;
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

    // Lightweight health/liveness endpoint active regardless of ENABLED_DOMAINS
    app.get('/healthz', function (req, res) {
        res.status(200).json({
            status: 'ok',
            domains: Array.from(enabledDomains),
            eventDeliveryMode
        });
    });

    // Mount API routes matching enabledDomains
    const routesApi = path.join(APP_ROOT, 'routes/api') + '/';
    const apiRouteFiles = fs.readdirSync(routesApi).filter((file) => file.endsWith('.js'));
    const unlistedApiRoutes = apiRouteFiles.filter((file) => !Object.prototype.hasOwnProperty.call(API_ROUTE_DOMAINS, file));
    if (unlistedApiRoutes.length) {
        throw new Error('API route files missing from API_ROUTE_DOMAINS in createApp.js: ' + unlistedApiRoutes.join(', '));
    }
    Object.entries(API_ROUTE_DOMAINS).forEach(([file, domains]) => {
        if (hasEnabledDomain(domains, enabledDomains)) {
            require(routesApi + file)(app);
        }
    });

    // Mount internal API routes matching enabledDomains
    const routesApiInternal = path.join(APP_ROOT, 'routes/api/internal') + '/';
    const internalRouteFiles = fs.readdirSync(routesApiInternal).filter((file) => file.endsWith('.js'));
    const unlistedInternalRoutes = internalRouteFiles.filter((file) => !Object.prototype.hasOwnProperty.call(INTERNAL_API_ROUTE_DOMAINS, file));
    if (unlistedInternalRoutes.length) {
        throw new Error('Internal API route files missing from INTERNAL_API_ROUTE_DOMAINS in createApp.js: ' + unlistedInternalRoutes.join(', '));
    }
    Object.entries(INTERNAL_API_ROUTE_DOMAINS).forEach(([file, domains]) => {
        if (hasEnabledDomain(domains, enabledDomains)) {
            const registerRoute = require(routesApiInternal + file);
            if (file === 'notification.js') {
                registerRoute(app, { enabledDomains });
            } else {
                registerRoute(app);
            }
        }
    });

    const enableInlineVoteReminder = options.enableInlineVoteReminder ?? (process.env.ENABLE_INLINE_VOTE_REMINDER === 'true');
    if (enableInlineVoteReminder && enabledDomains.has('votes')) {
        const voteReminderCron = options.voteReminderCron ?? (process.env.VOTE_REMINDER_CRON || '* * * * *');
        const voteReminderJob = createVoteReminderJob(app);
        voteReminderJob.start(voteReminderCron);
        const cronTasks = app.get('cronTasks') || [];
        cronTasks.push(voteReminderJob);
        app.set('cronTasks', cronTasks);
        if (logger && typeof logger.info === 'function') {
            logger.info('Inline voteReminder job enabled in HTTP process', { voteReminderCron });
        }
    }

    const enableInlineIpRetention = options.enableInlineIpRetention ?? (process.env.ENABLE_INLINE_IP_RETENTION === 'true');
    if (enableInlineIpRetention && enabledDomains.has('activity')) {
        const ipRetentionCron = options.ipRetentionCron ?? (process.env.IP_RETENTION_CRON || '0 3 * * *');
        const ipRetentionJob = createIpRetentionJob(app);
        ipRetentionJob.start(ipRetentionCron);
        const cronTasks = app.get('cronTasks') || [];
        cronTasks.push(ipRetentionJob);
        app.set('cronTasks', cronTasks);
        if (logger && typeof logger.info === 'function') {
            logger.info('Inline ipRetention job enabled in HTTP process', { ipRetentionCron });
        }
    }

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
