'use strict';

const { assert } = require('chai');

const DomainError = require('../../src/shared/utils/DomainError');
const createIdeationAttachmentsService = require('../../src/domains/ideation/services/ideationAttachments.service');
const createIdeationReportsService = require('../../src/domains/ideation/services/ideationReports.service');

const createStubApp = (overrides = {}) => {
    const models = overrides.models || {};
    if (!models.sequelize) {
        models.sequelize = {
            transaction: async (fn) => fn({})
        };
    }

    const services = Object.assign({
        env: 'test',
        config: { attachments: { limit: 5 } },
        models,
        cosActivities: {
            createActivity: async () => {},
            updateActivity: async () => {},
            deleteActivity: async () => {},
            addActivity: async () => {}
        },
        cosUpload: {
            delete: async () => {},
            isAllowedDownloadUrl: async () => true
        },
        email: {
            sendIdeaReport: async () => {}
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

suite('Express-free ideation domain services (attachments & reports)', function () {
    suite('ideationAttachments.service', function () {
        test('listIdeaAttachments enforces draft ownership and returns count/rows when authorized', async function () {
            let currentIdea = null;
            const app = createStubApp({
                models: {
                    Ideation: {},
                    Topic: {},
                    IdeaAttachment: {},
                    Attachment: {},
                    Idea: {
                        findOne: async () => currentIdea
                    }
                }
            });
            const service = createIdeationAttachmentsService(app, {
                getAttachments: async () => [{ id: 'att-1', name: 'spec.pdf' }]
            });

            let errMissing = null;
            try {
                await service.listIdeaAttachments({ topicId: 't-1', ideationId: 'idn-1', ideaId: 'idea-1', userId: 'u-1' });
            } catch (err) {
                errMissing = err;
            }
            assert.instanceOf(errMissing, DomainError);
            assert.equal(errMissing.code, 40400);

            currentIdea = { id: 'idea-1', status: 'draft', authorId: 'u-other' };
            let errDraftOther = null;
            try {
                await service.listIdeaAttachments({ topicId: 't-1', ideationId: 'idn-1', ideaId: 'idea-1', userId: 'u-1' });
            } catch (err) {
                errDraftOther = err;
            }
            assert.instanceOf(errDraftOther, DomainError);
            assert.equal(errDraftOther.code, 40400);

            currentIdea = { id: 'idea-1', status: 'draft', authorId: 'u-1' };
            const draftOwnedRes = await service.listIdeaAttachments({ topicId: 't-1', ideationId: 'idn-1', ideaId: 'idea-1', userId: 'u-1' });
            assert.deepEqual(draftOwnedRes, { count: 1, rows: [{ id: 'att-1', name: 'spec.pdf' }] });

            currentIdea = { id: 'idea-1', status: 'published', authorId: 'u-other' };
            const pubRes = await service.listIdeaAttachments({ topicId: 't-1', ideationId: 'idn-1', ideaId: 'idea-1', userId: 'u-1' });
            assert.deepEqual(pubRes, { count: 1, rows: [{ id: 'att-1', name: 'spec.pdf' }] });
        });

        test('uploadIdeaAttachment enforces owner rules (normal/draft/anonymous), limits, upload errors, and anonymous fields', async function () {
            const createdRecords = [];
            let currentIdea = null;

            const app = createStubApp({
                config: { attachments: { limit: 2 } },
                models: {
                    Ideation: {},
                    Topic: {},
                    Idea: {
                        findOne: async () => currentIdea
                    },
                    IdeaAttachment: {
                        ATTACHMENT_TYPES: { file: 'file', image: 'image' },
                        create: async () => {}
                    },
                    Attachment: {
                        SOURCES: { upload: 'upload' },
                        create: async (data) => {
                            createdRecords.push(data);
                            return {
                                toJSON: () => Object.assign({ id: 'att-1' }, data)
                            };
                        }
                    }
                }
            });
            const service = createIdeationAttachmentsService(app, { getAttachments: async () => [] });

            currentIdea = {
                id: 'idea-1',
                status: 'published',
                authorId: 'u-owner',
                sessionId: 'sess-owner',
                Attachments: [],
                Ideation: { allowAnonymous: false }
            };
            let errForbidden = null;
            try {
                await service.uploadIdeaAttachment({
                    topicId: 't-1',
                    ideationId: 'idn-1',
                    ideaId: 'idea-1',
                    userId: 'u-other',
                    sessToken: 'sess-owner',
                    uploadFile: async () => ({})
                });
            } catch (err) {
                errForbidden = err;
            }
            assert.instanceOf(errForbidden, DomainError);
            assert.equal(errForbidden.code, 40300);

            // Anonymous published idea uses sessToken, not authorId
            currentIdea.Ideation.allowAnonymous = true;
            const anonUpload = await service.uploadIdeaAttachment({
                topicId: 't-1',
                ideationId: 'idn-1',
                ideaId: 'idea-1',
                userId: 'u-other',
                sessToken: 'sess-owner',
                ip: '127.0.0.1',
                methodPath: 'POST /upload',
                uploadFile: async () => ({ name: 'doc.pdf', link: 'https://s3/doc.pdf' })
            });
            assert.equal(anonUpload.id, 'att-1');
            assert.isNull(createdRecords[0].creatorId);
            assert.equal(createdRecords[0].sessionId, 'sess-owner');

            // Draft idea in anonymous ideation still uses authorId (not sessToken)
            currentIdea = {
                id: 'idea-2',
                status: 'draft',
                authorId: 'u-owner',
                sessionId: 'sess-other',
                Attachments: [],
                Ideation: { allowAnonymous: true }
            };
            let errAnonDraftWrongUser = null;
            try {
                await service.uploadIdeaAttachment({
                    topicId: 't-1',
                    ideationId: 'idn-1',
                    ideaId: 'idea-2',
                    userId: 'u-other',
                    sessToken: 'sess-other',
                    uploadFile: async () => ({})
                });
            } catch (err) {
                errAnonDraftWrongUser = err;
            }
            assert.instanceOf(errAnonDraftWrongUser, DomainError);
            assert.equal(errAnonDraftWrongUser.code, 40300);

            // Limit reached -> 40002
            currentIdea = {
                id: 'idea-3',
                status: 'published',
                authorId: 'u-owner',
                Attachments: [{ id: '1' }, { id: '2' }],
                Ideation: { allowAnonymous: false }
            };
            let errLimit = null;
            try {
                await service.uploadIdeaAttachment({
                    topicId: 't-1',
                    ideationId: 'idn-1',
                    ideaId: 'idea-3',
                    userId: 'u-owner',
                    uploadFile: async () => ({})
                });
            } catch (err) {
                errLimit = err;
            }
            assert.instanceOf(errLimit, DomainError);
            assert.equal(errLimit.code, 40002);

            // Upload errors fileSize/fileType -> 40300
            currentIdea.Attachments = [];
            for (const type of ['fileSize', 'fileType']) {
                let errUpload = null;
                try {
                    await service.uploadIdeaAttachment({
                        topicId: 't-1',
                        ideationId: 'idn-1',
                        ideaId: 'idea-3',
                        userId: 'u-owner',
                        uploadFile: async () => {
                            const err = new Error(`Invalid ${type}`);
                            err.type = type;
                            throw err;
                        }
                    });
                } catch (err) {
                    errUpload = err;
                }
                assert.instanceOf(errUpload, DomainError);
                assert.equal(errUpload.code, 40300);
                assert.equal(errUpload.message, `Invalid ${type}`);
            }
        });

        test('createIdeaAttachment throws 40000 on missing link, missing name, or invalid source', async function () {
            const currentIdea = {
                id: 'idea-1',
                status: 'published',
                authorId: 'u-1',
                Attachments: [],
                Ideation: { allowAnonymous: false }
            };
            const app = createStubApp({
                models: {
                    Ideation: {},
                    Topic: {},
                    IdeaAttachment: {},
                    Idea: { findOne: async () => currentIdea },
                    Attachment: { SOURCES: { upload: 'upload', dropbox: 'dropbox' } }
                },
                util: { validateExternalAttachmentUrl: () => false }
            });
            const service = createIdeationAttachmentsService(app, { getAttachments: async () => [] });

            for (const payload of [
                { name: 'file.pdf', source: 'dropbox', link: '' },
                { name: '', source: 'dropbox', link: 'https://dropbox.com/f' },
                { name: 'file.pdf', source: 'dropbox', link: 'https://bad.example.com/f' }
            ]) {
                let caught = null;
                try {
                    await service.createIdeaAttachment(Object.assign({
                        topicId: 't-1',
                        ideationId: 'idn-1',
                        ideaId: 'idea-1',
                        userId: 'u-1'
                    }, payload));
                } catch (err) {
                    caught = err;
                }
                assert.instanceOf(caught, DomainError);
                assert.equal(caught.code, 40000);
            }
        });

        test('readIdeaAttachment guards drafts, validates download URL, and formats download vs metadata', async function () {
            let allowUrl = true;
            let attachmentRecord = {
                id: 'att-1',
                name: 'notes',
                type: 'txt',
                source: 'upload',
                link: 'https://s3.example.com:8443/bucket/notes.txt',
                Ideas: [{ id: 'idea-1', status: 'draft', authorId: 'u-owner' }],
                dataValues: { Ideas: [] },
                toJSON: () => ({ id: 'att-1', name: 'notes', type: 'txt', source: 'upload' })
            };
            const app = createStubApp({
                models: {
                    Ideation: {},
                    Topic: {},
                    IdeaAttachment: {},
                    Idea: {},
                    Attachment: {
                        SOURCES: { upload: 'upload' },
                        findOne: async () => attachmentRecord
                    }
                },
                cosUpload: {
                    isAllowedDownloadUrl: async () => allowUrl
                }
            });
            const service = createIdeationAttachmentsService(app, { getAttachments: async () => [] });

            let errDraftNonOwner = null;
            try {
                await service.readIdeaAttachment({
                    topicId: 't-1',
                    ideationId: 'idn-1',
                    ideaId: 'idea-1',
                    attachmentId: 'att-1',
                    userId: 'u-other',
                    download: false
                });
            } catch (err) {
                errDraftNonOwner = err;
            }
            assert.instanceOf(errDraftNonOwner, DomainError);
            assert.equal(errDraftNonOwner.code, 40400);

            const downloadRes = await service.readIdeaAttachment({
                topicId: 't-1',
                ideationId: 'idn-1',
                ideaId: 'idea-1',
                attachmentId: 'att-1',
                userId: 'u-owner',
                download: '1'
            });
            assert.isTrue(downloadRes.download);
            assert.equal(downloadRes.filename, 'notes.txt');
            assert.deepEqual(downloadRes.requestOptions, {
                hostname: 's3.example.com',
                path: '/bucket/notes.txt',
                port: '8443',
                rejectUnauthorized: false
            });

            const metaRes = await service.readIdeaAttachment({
                topicId: 't-1',
                ideationId: 'idn-1',
                ideaId: 'idea-1',
                attachmentId: 'att-1',
                userId: 'u-owner',
                download: false
            });
            assert.isFalse(metaRes.download);
            assert.deepEqual(metaRes.attachment, { id: 'att-1', name: 'notes', type: 'txt', source: 'upload' });

            allowUrl = false;
            let errDisallowed = null;
            try {
                await service.readIdeaAttachment({
                    topicId: 't-1',
                    ideationId: 'idn-1',
                    ideaId: 'idea-1',
                    attachmentId: 'att-1',
                    userId: 'u-owner',
                    download: '1'
                });
            } catch (err) {
                errDisallowed = err;
            }
            assert.instanceOf(errDisallowed, DomainError);
            assert.equal(errDisallowed.code, 40000);
        });
    });

    suite('ideationReports.service', function () {
        test('createIdeaReport throws 40400 when idea missing and creates report, join, activity, and email on success', async function () {
            let verifiedIdea = null;
            const sentEmails = [];
            const activities = [];
            const joins = [];

            const app = createStubApp({
                models: {
                    Report: {
                        create: async (data) => Object.assign({ id: 'rep-1' }, data)
                    },
                    IdeaReport: {
                        create: async (data) => joins.push(data)
                    }
                },
                cosActivities: {
                    addActivity: async (report, actor, target, parent, methodPath) => {
                        activities.push({ reportId: report.id, actor, parentId: parent.id, methodPath });
                    }
                },
                email: {
                    sendIdeaReport: async (ideaId, report) => sentEmails.push({ ideaId, reportId: report.id })
                }
            });
            const service = createIdeationReportsService(app, {
                verifyIdeaInTopic: async () => verifiedIdea
            });

            let errNotFound = null;
            try {
                await service.createIdeaReport({
                    topicId: 't-1',
                    ideationId: 'idn-1',
                    ideaId: 'idea-missing',
                    type: 'abuse',
                    text: 'Inappropriate',
                    userId: 'u-1',
                    ip: '127.0.0.1',
                    methodPath: 'POST /reports'
                });
            } catch (err) {
                errNotFound = err;
            }
            assert.instanceOf(errNotFound, DomainError);
            assert.equal(errNotFound.code, 40400);

            verifiedIdea = { id: 'idea-1' };
            const report = await service.createIdeaReport({
                topicId: 't-1',
                ideationId: 'idn-1',
                ideaId: 'idea-1',
                type: 'abuse',
                text: 'Inappropriate',
                userId: 'u-1',
                ip: '127.0.0.1',
                methodPath: 'POST /reports'
            });
            assert.equal(report.id, 'rep-1');
            assert.deepEqual(joins, [{ ideaId: 'idea-1', reportId: 'rep-1' }]);
            assert.equal(activities.length, 1);
            assert.equal(activities[0].parentId, 'idea-1');
            assert.deepEqual(sentEmails, [{ ideaId: 'idea-1', reportId: 'rep-1' }]);
        });
    });
});
