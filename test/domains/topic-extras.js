'use strict';

const { assert } = require('chai');

const DomainError = require('../../src/shared/utils/DomainError');
const createTopicAttachmentsService = require('../../src/domains/topic/services/topicAttachments.service');
const createTopicPreferencesService = require('../../src/domains/topic/services/topicPreferences.service');
const createTopicReportsService = require('../../src/domains/topic/services/topicReports.service');
const createTopicEventsService = require('../../src/domains/topic/services/topicEvents.service');

const createStubApp = (overrides = {}) => {
    const models = overrides.models || {};
    if (!models.sequelize) {
        models.sequelize = {
            transaction: async (fn) => fn({}),
            query: async () => [],
            QueryTypes: { SELECT: 'SELECT' },
            fn: (name) => name
        };
    }

    const services = Object.assign({
        env: 'test',
        config: { attachments: { limit: 5 } },
        models,
        cosActivities: {
            addActivity: async () => {},
            createActivity: async () => {},
            updateActivity: async () => {},
            deleteActivity: async () => {}
        },
        cosUpload: {
            delete: async () => {},
            isAllowedDownloadUrl: async () => true
        },
        email: {
            sendTopicReport: async () => {},
            sendTopicReportModerate: async () => {},
            sendTopicReportReview: async () => {},
            sendTopicReportResolve: async () => {}
        },
        util: {
            validateExternalAttachmentUrl: () => true
        }
    }, overrides);

    services.models = models;

    return {
        get: (key) => services[key]
    };
};

suite('Express-free topic domain services (attachments, preferences, reports, events)', function () {
    suite('topicAttachments.service', function () {
        test('uploadTopicAttachment throws 40001 when topic is missing', async function () {
            const app = createStubApp({
                models: {
                    Topic: {},
                    TopicAttachment: {},
                    Attachment: { SOURCES: { upload: 'upload' } }
                }
            });
            const service = createTopicAttachmentsService(app, {
                getById: async () => null,
                getTopicAttachments: async () => []
            });

            let caught = null;
            try {
                await service.uploadTopicAttachment({
                    topicId: 'topic-1',
                    userId: 'user-1',
                    ip: '127.0.0.1',
                    methodPath: 'POST /upload',
                    uploadFile: async () => ({})
                });
            } catch (err) {
                caught = err;
            }
            assert.instanceOf(caught, DomainError);
            assert.equal(caught.status, 400);
            assert.equal(caught.code, 40001);
        });

        test('uploadTopicAttachment throws 40002 when attachment limit is reached', async function () {
            const app = createStubApp({
                config: { attachments: { limit: 2 } },
                models: {
                    Topic: {},
                    TopicAttachment: {},
                    Attachment: { SOURCES: { upload: 'upload' } }
                }
            });
            const service = createTopicAttachmentsService(app, {
                getById: async () => ({ id: 'topic-1', Attachments: [{ id: '1' }, { id: '2' }] }),
                getTopicAttachments: async () => []
            });

            let caught = null;
            try {
                await service.uploadTopicAttachment({
                    topicId: 'topic-1',
                    userId: 'user-1',
                    ip: '127.0.0.1',
                    methodPath: 'POST /upload',
                    uploadFile: async () => ({})
                });
            } catch (err) {
                caught = err;
            }
            assert.instanceOf(caught, DomainError);
            assert.equal(caught.status, 400);
            assert.equal(caught.code, 40002);
        });

        test('uploadTopicAttachment maps fileSize and fileType errors to 40300 DomainError', async function () {
            const app = createStubApp({
                models: {
                    Topic: {},
                    TopicAttachment: {},
                    Attachment: { SOURCES: { upload: 'upload' } }
                }
            });
            const service = createTopicAttachmentsService(app, {
                getById: async () => ({ id: 'topic-1', Attachments: [] }),
                getTopicAttachments: async () => []
            });

            for (const type of ['fileSize', 'fileType']) {
                let caught = null;
                try {
                    await service.uploadTopicAttachment({
                        topicId: 'topic-1',
                        userId: 'user-1',
                        ip: '127.0.0.1',
                        methodPath: 'POST /upload',
                        uploadFile: async () => {
                            const err = new Error(`Bad ${type}`);
                            err.type = type;
                            throw err;
                        }
                    });
                } catch (err) {
                    caught = err;
                }
                assert.instanceOf(caught, DomainError);
                assert.equal(caught.status, 403);
                assert.equal(caught.code, 40300);
                assert.equal(caught.message, `Bad ${type}`);
            }
        });

        test('createTopicAttachment throws 40000 on missing link, missing name, or invalid external source', async function () {
            const app = createStubApp({
                models: {
                    Topic: {},
                    TopicAttachment: {},
                    Attachment: {
                        SOURCES: {
                            upload: 'upload',
                            dropbox: 'dropbox'
                        }
                    }
                },
                util: {
                    validateExternalAttachmentUrl: () => false
                }
            });
            const service = createTopicAttachmentsService(app, {
                getById: async () => ({ id: 'topic-1', Attachments: [] }),
                getTopicAttachments: async () => []
            });

            let errNoLink = null;
            try {
                await service.createTopicAttachment({
                    topicId: 'topic-1',
                    userId: 'user-1',
                    name: 'file.pdf',
                    source: 'dropbox',
                    link: ''
                });
            } catch (err) {
                errNoLink = err;
            }
            assert.instanceOf(errNoLink, DomainError);
            assert.equal(errNoLink.code, 40000);

            let errNoName = null;
            try {
                await service.createTopicAttachment({
                    topicId: 'topic-1',
                    userId: 'user-1',
                    name: '',
                    source: 'dropbox',
                    link: 'https://dropbox.com/file'
                });
            } catch (err) {
                errNoName = err;
            }
            assert.instanceOf(errNoName, DomainError);
            assert.equal(errNoName.code, 40000);

            let errInvalidSource = null;
            try {
                await service.createTopicAttachment({
                    topicId: 'topic-1',
                    userId: 'user-1',
                    name: 'file.pdf',
                    source: 'dropbox',
                    link: 'https://evil.example.com/file'
                });
            } catch (err) {
                errInvalidSource = err;
            }
            assert.instanceOf(errInvalidSource, DomainError);
            assert.equal(errInvalidSource.code, 40000);
        });

        test('readTopicAttachment returns download metadata, validates URL, and handles metadata reads', async function () {
            let allowUrl = true;
            const attachmentRecord = {
                id: 'att-1',
                name: 'doc',
                type: 'pdf',
                source: 'upload',
                link: 'https://s3.example.com:8443/bucket/doc.pdf',
                dataValues: { Topics: [{ id: 'topic-1' }] },
                toJSON: () => ({ id: 'att-1', name: 'doc', type: 'pdf', source: 'upload' })
            };
            const app = createStubApp({
                models: {
                    Topic: {},
                    TopicAttachment: {},
                    Attachment: {
                        SOURCES: { upload: 'upload' },
                        findOne: async () => attachmentRecord
                    }
                },
                cosUpload: {
                    isAllowedDownloadUrl: async () => allowUrl
                }
            });
            const service = createTopicAttachmentsService(app, {
                getById: async () => null,
                getTopicAttachments: async () => []
            });

            const downloadRes = await service.readTopicAttachment({
                topicId: 'topic-1',
                attachmentId: 'att-1',
                download: 'true'
            });
            assert.isTrue(downloadRes.download);
            assert.equal(downloadRes.filename, 'doc.pdf');
            assert.deepEqual(downloadRes.requestOptions, {
                hostname: 's3.example.com',
                path: '/bucket/doc.pdf',
                port: '8443',
                rejectUnauthorized: false
            });

            const metaRes = await service.readTopicAttachment({
                topicId: 'topic-1',
                attachmentId: 'att-1',
                download: false
            });
            assert.isFalse(metaRes.download);
            assert.deepEqual(metaRes.attachment, { id: 'att-1', name: 'doc', type: 'pdf', source: 'upload' });

            allowUrl = false;
            let errDisallowed = null;
            try {
                await service.readTopicAttachment({
                    topicId: 'topic-1',
                    attachmentId: 'att-1',
                    download: 'true'
                });
            } catch (err) {
                errDisallowed = err;
            }
            assert.instanceOf(errDisallowed, DomainError);
            assert.equal(errDisallowed.code, 40000);
        });
    });

    suite('topicPreferences.service', function () {
        test('upsertUserTopicNotificationSettings adds member only for public non-draft topics and throws 40400 when missing', async function () {
            let memberAddedCalls = 0;
            let currentTopic = { id: 'topic-1', visibility: 'public', status: 'inProgress' };
            const createdSettings = { id: 'set-1', allowNotifications: true };

            const app = createStubApp({
                models: {
                    Topic: {
                        VISIBILITY: { public: 'public', private: 'private' },
                        STATUSES: { draft: 'draft', inProgress: 'inProgress' }
                    },
                    TopicFavourite: {},
                    UserNotificationSettings: {
                        findOne: async () => null,
                        create: async () => createdSettings
                    }
                }
            });
            const service = createTopicPreferencesService(app, {
                getById: async () => currentTopic,
                addUserAsMember: async () => {
                    memberAddedCalls++;
                }
            });

            await service.upsertUserTopicNotificationSettings({
                userId: 'user-1',
                actorUserId: 'user-1',
                topicId: 'topic-1',
                settings: { allowNotifications: true },
                ip: '127.0.0.1',
                methodPath: 'PUT /notificationsettings'
            });
            assert.equal(memberAddedCalls, 1);

            currentTopic = { id: 'topic-2', visibility: 'private', status: 'inProgress' };
            await service.upsertUserTopicNotificationSettings({
                userId: 'user-1',
                actorUserId: 'user-1',
                topicId: 'topic-2',
                settings: { allowNotifications: true },
                ip: '127.0.0.1',
                methodPath: 'PUT /notificationsettings'
            });
            assert.equal(memberAddedCalls, 1);

            currentTopic = { id: 'topic-3', visibility: 'public', status: 'draft' };
            await service.upsertUserTopicNotificationSettings({
                userId: 'user-1',
                actorUserId: 'user-1',
                topicId: 'topic-3',
                settings: { allowNotifications: true },
                ip: '127.0.0.1',
                methodPath: 'PUT /notificationsettings'
            });
            assert.equal(memberAddedCalls, 1);

            currentTopic = null;
            let errNotFound = null;
            try {
                await service.upsertUserTopicNotificationSettings({
                    userId: 'user-1',
                    actorUserId: 'user-1',
                    topicId: 'topic-missing',
                    settings: {}
                });
            } catch (err) {
                errNotFound = err;
            }
            assert.instanceOf(errNotFound, DomainError);
            assert.equal(errNotFound.status, 404);
            assert.equal(errNotFound.code, 40400);
        });

        test('listUserTopicNotificationSettings clamps limit and builds count/rows', async function () {
            const capturedLimits = [];
            let queryResult = [{ topicId: 't-1', countTotal: 42 }];

            const app = createStubApp({
                models: {
                    Topic: {},
                    TopicFavourite: {},
                    UserNotificationSettings: {},
                    sequelize: {
                        QueryTypes: { SELECT: 'SELECT' },
                        query: async (sql, opts) => {
                            capturedLimits.push(opts.replacements.limit);
                            return queryResult;
                        }
                    }
                }
            });
            const service = createTopicPreferencesService(app, {
                getById: async () => null,
                addUserAsMember: async () => {}
            });

            const resHigh = await service.listUserTopicNotificationSettings({
                userId: 'user-1',
                limit: '500'
            });
            assert.equal(capturedLimits[0], 100);
            assert.deepEqual(resHigh, { count: 42, rows: queryResult });

            queryResult = [];
            const resLow = await service.listUserTopicNotificationSettings({
                userId: 'user-1',
                limit: '-5'
            });
            assert.equal(capturedLimits[1], 10);
            assert.deepEqual(resLow, { count: 0, rows: [] });
        });
    });

    suite('topicReports.service', function () {
        test('createTopicReport throws 40001 when active unresolved report exists', async function () {
            const app = createStubApp({
                models: {
                    TopicReport: {
                        count: async () => 1
                    }
                }
            });
            const service = createTopicReportsService(app, { getById: async () => null });

            let caught = null;
            try {
                await service.createTopicReport({
                    topicId: 'topic-1',
                    type: 'abuse',
                    text: 'spam',
                    creatorId: 'user-1',
                    creatorIp: '127.0.0.1'
                });
            } catch (err) {
                caught = err;
            }
            assert.instanceOf(caught, DomainError);
            assert.equal(caught.status, 400);
            assert.equal(caught.code, 40001);
        });

        test('moderateTopicReport throws 40400 when missing, 40011 when resolved, and 40012 when already moderated', async function () {
            let topicVal = { id: 'topic-1' };
            let reportVal = null;

            const app = createStubApp({
                models: {
                    TopicReport: {
                        findOne: async () => reportVal
                    }
                }
            });
            const service = createTopicReportsService(app, { getById: async () => topicVal });

            let errMissing = null;
            try {
                await service.moderateTopicReport({ topicId: 'topic-1', reportId: 'rep-1' });
            } catch (err) {
                errMissing = err;
            }
            assert.instanceOf(errMissing, DomainError);
            assert.equal(errMissing.code, 40400);

            reportVal = { id: 'rep-1', resolvedById: 'mod-1' };
            let errResolved = null;
            try {
                await service.moderateTopicReport({ topicId: 'topic-1', reportId: 'rep-1' });
            } catch (err) {
                errResolved = err;
            }
            assert.instanceOf(errResolved, DomainError);
            assert.equal(errResolved.code, 40011);

            reportVal = { id: 'rep-1', resolvedById: null, moderatedById: 'mod-2' };
            let errModerated = null;
            try {
                await service.moderateTopicReport({ topicId: 'topic-1', reportId: 'rep-1' });
            } catch (err) {
                errModerated = err;
            }
            assert.instanceOf(errModerated, DomainError);
            assert.equal(errModerated.code, 40012);
        });

        test('reviewTopicReport throws 40001 with errors.text when text length is invalid', async function () {
            const app = createStubApp({
                models: {
                    TopicReport: {}
                }
            });
            const service = createTopicReportsService(app, { getById: async () => null });

            for (const badText of ['short', 'x'.repeat(4001)]) {
                let caught = null;
                try {
                    await service.reviewTopicReport({
                        topicId: 'topic-1',
                        reportId: 'rep-1',
                        text: badText
                    });
                } catch (err) {
                    caught = err;
                }
                assert.instanceOf(caught, DomainError);
                assert.equal(caught.status, 400);
                assert.equal(caught.code, 40001);
                assert.equal(caught.message, 'Bad request');
                assert.deepEqual(caught.errors, {
                    text: 'Parameter "text" has to be between 10 and 4000 characters'
                });
            }
        });
    });

    suite('topicEvents.service', function () {
        test('createTopicEvent throws 40300 on closed topic and omits actor.id when userId is absent', async function () {
            let currentTopic = { id: 'topic-1', status: 'closed' };
            const recordedActors = [];

            const app = createStubApp({
                models: {
                    Topic: {
                        STATUSES: { closed: 'closed', followUp: 'followUp' },
                        findOne: async () => currentTopic
                    },
                    TopicEvent: {
                        create: async (data) => ({
                            toJSON: () => Object.assign({ id: 'evt-1' }, data)
                        })
                    }
                },
                cosActivities: {
                    createActivity: async (event, topic, actor) => {
                        recordedActors.push(actor);
                    }
                }
            });
            const service = createTopicEventsService(app);

            let errClosed = null;
            try {
                await service.createTopicEvent({
                    topicId: 'topic-1',
                    subject: 'Sub',
                    text: 'Body',
                    userId: 'user-1',
                    ip: '127.0.0.1',
                    methodPath: 'POST /events'
                });
            } catch (err) {
                errClosed = err;
            }
            assert.instanceOf(errClosed, DomainError);
            assert.equal(errClosed.status, 403);
            assert.equal(errClosed.code, 40300);

            currentTopic = { id: 'topic-1', status: 'followUp' };
            const created = await service.createTopicEvent({
                topicId: 'topic-1',
                subject: '3rd-party',
                text: 'Body',
                ip: '10.0.0.1',
                methodPath: 'POST /events'
            });
            assert.equal(created.id, 'evt-1');
            assert.deepEqual(recordedActors[0], { type: 'User', ip: '10.0.0.1' });
            assert.isUndefined(recordedActors[0].id);
        });

        test('deleteTopicEvent throws 40400 when event is not found', async function () {
            const app = createStubApp({
                models: {
                    Topic: {},
                    TopicEvent: {
                        findOne: async () => null
                    }
                }
            });
            const service = createTopicEventsService(app);

            let caught = null;
            try {
                await service.deleteTopicEvent({
                    topicId: 'topic-1',
                    eventId: 'evt-missing',
                    userId: 'user-1',
                    ip: '127.0.0.1',
                    methodPath: 'DELETE /events'
                });
            } catch (err) {
                caught = err;
            }
            assert.instanceOf(caught, DomainError);
            assert.equal(caught.status, 404);
            assert.equal(caught.code, 40400);
        });
    });
});
