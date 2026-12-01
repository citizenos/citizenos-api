'use strict';
// topic-attachments-reports.js - Attachments, Reports, Mentions

const _isMainTestFile = process.argv.some(arg => arg.endsWith(require('path').basename(__filename))) || process.argv.includes('test') || process.argv.includes('test/');

const chai = require('chai');
chai.use(require('chai-datetime'));
chai.use(require('chai-shallow-deep-equal'));
chai.use(require('chai-uuid'));
const assert = chai.assert;
const request = require('supertest');
const app = require('../../app');

const models = app.get('models');
const _ = app.get('lodash');
const fs = app.get('fs');
const etherpadClient = app.get('etherpadClient');
const cosSignature = app.get('cosSignature');
const validator = app.get('validator');
const path = require('path');
const shared = require('../utils/shared');
const userLib = require('./lib/user')(app);
const Moderator = models.Moderator;
const Topic = models.Topic;
const Attachment = models.Attachment;
const Report = models.Report;

const topicHelper = require('./lib/topicHelper');
const {
    _topicAttachmentAdd,
    _topicAttachmentDelete,
    _topicAttachmentRead,
    _topicAttachmentReadUnauth,
    _topicAttachmentUpdate,
    _topicReportCreate,
    _topicReportModerate,
    _topicReportRead,
    _topicReportsResolve,
    _topicReportsReview,
    _uploadAttachmentFile,
    topicAttachmentAdd,
    topicAttachmentDelete,
    topicAttachmentList,
    topicAttachmentListUnauth,
    topicAttachmentRead,
    topicAttachmentReadUnauth,
    topicAttachmentUpdate,
    topicCreate,
    topicMentionList,
    topicReportCreate,
    topicReportModerate,
    topicReportRead,
    topicReportsResolve,
    topicReportsReview,
    uploadAttachmentFile
} = topicHelper;

if (_isMainTestFile) suite('Users', function () {

    suiteSetup(async function () {
        return shared.syncDb();
    });

    // API - /api/users/:userId/topics*
    suite('Topics', function () {

    let originalCreateVoteFiles;
    let originalGetHTMLAsync;

    suiteSetup(function () {
        // Store original if it exists
        originalGetHTMLAsync = etherpadClient.getHTMLAsync;

        originalCreateVoteFiles = cosSignature.createVoteFiles;
        cosSignature.createVoteFiles = async function () {
            return Promise.resolve();
        };
    });

    suiteTeardown(function () {
        cosSignature.createVoteFiles = originalCreateVoteFiles;
        if (originalGetHTMLAsync) {
            etherpadClient.getHTMLAsync = originalGetHTMLAsync;
        }
    });

        suite.skip('Mentions', function () {

            suite('Read', function () {

                const agent = request.agent(app);

                let user;
                let topic;
                let mention1;

                suiteSetup(async function () {
                    user = await userLib.createUserAndLogin(agent, null, null, null);
                    topic = (await topicCreate(agent, user.id, null, Topic.STATUSES.inProgress, null, null, null, 'banana')).body.data;
                    mention1 = (await topicMentionList(agent, user.id, topic.id)).body.data.rows[0];
                });

                test('Success - cached result', async function () {
                    const list = (await topicMentionList(agent, user.id, topic.id)).body.data;
                    const mentions = list.rows;

                    assert.isTrue(list.count > 0);
                    assert.equal(list.count, mentions.length);

                    // Mention
                    const m1 = _.find(mentions, { id: mention1.id });
                    assert.deepEqual(m1, mention1);
                });

            });
        });

        suite('Attachments', function () {
            const creatorAgent = request.agent(app);
            const agent = request.agent(app);
            let creator;
            let user;
            let topic;
            let topic2;

            setup(async function () {
                creator = await userLib.createUserAndLogin(creatorAgent, null, null, null);
                user = await userLib.createUserAndLogin(agent);
                topic = (await topicCreate(creatorAgent, creator.id, null, Topic.STATUSES.inProgress, null, Topic.VISIBILITY.public)).body.data;
                topic2 = (await topicCreate(creatorAgent, creator.id, null, Topic.STATUSES.inProgress, null, Topic.VISIBILITY.private)).body.data;
            });

            suite('Create', function () {
                test('Success', async function () {
                    const expectedAttachment = {
                        name: 'testfilename.pdf',
                        source: 'dropbox',
                        link: `https://www.dropbox.com/s/6schppqdg5qfofe/Getting%20Started.pdf?dl=0`,
                        type: '.pdf',
                        size: 1000,
                        creatorId: creator.id
                    };

                    const attachment = (await topicAttachmentAdd(creatorAgent, creator.id, topic.id, expectedAttachment.name, expectedAttachment.link, expectedAttachment.source, expectedAttachment.type, expectedAttachment.size)).body.data;
                    assert.property(attachment, 'id');
                    assert.property(attachment, 'createdAt');
                    assert.equal(attachment.name, expectedAttachment.name);
                    assert.equal(attachment.link, expectedAttachment.link);
                    assert.equal(attachment.source, expectedAttachment.source);
                    assert.equal(attachment.type, expectedAttachment.type);
                    assert.equal(attachment.size, expectedAttachment.size);
                    assert.equal(attachment.creatorId, creator.id);
                });

                test('Fail, no link', async function () {
                    const expectedAttachment = {
                        name: 'testfilename.pdf',
                        source: 'dropbox',
                        link: '',
                        type: '.pdf',
                        size: 1000,
                        creatorId: creator.id
                    };

                    const resBody = (await _topicAttachmentAdd(creatorAgent, creator.id, topic.id, expectedAttachment.name, expectedAttachment.link, expectedAttachment.source, expectedAttachment.type, expectedAttachment.size, 400)).body;
                    const expectedBody = {
                        status: {
                            code: 40000,
                            message: "Missing attachment link"
                        }
                    };
                    assert.deepEqual(resBody, expectedBody);
                });
            });

            suite('Read', function () {
                let attachment;

                setup(async function () {
                    const expectedAttachment = {
                        name: 'testfilename.pdf',
                        source: 'dropbox',
                        link: `https://www.dropbox.com/s/6schppqdg5qfofe/Getting%20Started.pdf?dl=0`,
                        type: '.pdf',
                        creatorId: creator.id
                    };
                    attachment = (await topicAttachmentAdd(creatorAgent, creator.id, topic.id, expectedAttachment.name, expectedAttachment.link, expectedAttachment.source, expectedAttachment.type, expectedAttachment.size)).body.data;
                });

                test('Success', async function () {
                    const readAttachment = (await topicAttachmentRead(creatorAgent, creator.id, topic.id, attachment.id)).body.data;

                    assert.equal(readAttachment.id, attachment.id);
                    assert.equal(readAttachment.createdAt, attachment.createdAt);
                    assert.equal(readAttachment.name, attachment.name);
                    assert.equal(readAttachment.link, attachment.link);
                    assert.equal(readAttachment.source, attachment.source);
                    assert.equal(readAttachment.type, attachment.type);
                    assert.equal(readAttachment.size, attachment.size);
                    assert.equal(readAttachment.creatorId, attachment.creatorId);
                });

                test('Unauth - Success', async function () {
                    const readAttachment = (await topicAttachmentReadUnauth(agent, topic.id, attachment.id)).body.data;

                    assert.equal(readAttachment.id, attachment.id);
                    assert.equal(readAttachment.createdAt, attachment.createdAt);
                    assert.equal(readAttachment.name, attachment.name);
                    assert.equal(readAttachment.link, attachment.link);
                    assert.equal(readAttachment.source, attachment.source);
                    assert.equal(readAttachment.type, attachment.type);
                    assert.equal(readAttachment.size, attachment.size);
                    assert.equal(readAttachment.creatorId, attachment.creatorId);
                });

                test('Unauth- Fail', async function () {
                    const result = (await _topicAttachmentReadUnauth(agent, topic2.id, attachment.id, 404)).body;
                    const expectedResponse = {
                        status: {
                            code: 40400,
                            message: 'Not Found'
                        }
                    };

                    assert.deepEqual(result, expectedResponse);
                });
            });

            suite('Update', function () {
                let attachment;

                setup(async function () {
                    const expectedAttachment = {
                        name: 'testfilename.pdf',
                        source: 'dropbox',
                        link: `https://www.dropbox.com/s/6schppqdg5qfofe/Getting%20Started.pdf?dl=0`,
                        type: '.pdf',
                        creatorId: creator.id
                    };
                    attachment = (await topicAttachmentAdd(creatorAgent, creator.id, topic.id, expectedAttachment.name, expectedAttachment.link, expectedAttachment.source, expectedAttachment.type, expectedAttachment.size)).body.data;
                });

                test('Success', async function () {
                    const updateAttachment = (await topicAttachmentUpdate(creatorAgent, creator.id, topic.id, attachment.id, 'newTestFilename')).body.data;
                    assert.property(updateAttachment, 'id');
                    assert.property(updateAttachment, 'createdAt');
                    assert.equal(updateAttachment.name, 'newTestFilename');
                    assert.equal(updateAttachment.link, attachment.link);
                    assert.equal(updateAttachment.type, attachment.type);
                    assert.equal(updateAttachment.source, attachment.source);
                    assert.equal(updateAttachment.size, attachment.size);
                    assert.equal(updateAttachment.creatorId, creator.id);
                });

                test('Update attachment - Fail - Missing attachment name', async function () {
                    const resBody = (await _topicAttachmentUpdate(creatorAgent, creator.id, topic.id, attachment.id, '', 400)).body;
                    const expectedBody = {
                        status: {
                            code: 40000,
                            message: "Missing attachment name"
                        }
                    };
                    assert.deepEqual(resBody, expectedBody);
                });
            });

            suite('Delete', function () {
                let attachment;

                setup(async function () {
                    const expectedAttachment = {
                        name: 'testfilename.pdf',
                        source: 'dropbox',
                        link: `https://www.dropbox.com/s/6schppqdg5qfofe/Getting%20Started.pdf?dl=0`,
                        type: '.pdf',
                        creatorId: creator.id
                    };
                    attachment = (await topicAttachmentAdd(creatorAgent, creator.id, topic.id, expectedAttachment.name, expectedAttachment.link, expectedAttachment.source, expectedAttachment.type, expectedAttachment.size)).body.data;
                });

                test('Success', async function () {
                    const resBody = (await topicAttachmentDelete(creatorAgent, creator.id, topic.id, attachment.id)).body;
                    const expectedBody = {
                        status: {
                            code: 20000
                        }
                    };
                    assert.deepEqual(resBody, expectedBody);
                    const list = (await topicAttachmentList(creatorAgent, creator.id, topic.id)).body.data;

                    assert.equal(list.count, 0);
                    assert.equal(list.rows.length, 0);
                });

                test('Fail - unauthorized', async function () {
                    const resBody = (await _topicAttachmentDelete(agent, user.id, topic.id, attachment.id, 403)).body;
                    const expectedBody = {
                        status: {
                            code: 40300,
                            message: "Insufficient permissions"
                        }
                    };
                    assert.deepEqual(resBody, expectedBody);
                });

            });

            suite('Upload', function () {
                test('Success', async function () {
                    const expectedAttachment = {
                        name: 'test.txt',
                        source: 'upload',
                        type: '.txt',
                        size: 1000,
                        creatorId: creator.id,
                        file: path.join(__dirname, '/uploads/test.txt')
                    };

                    const attachment = (await uploadAttachmentFile(creatorAgent, creator.id, topic.id, expectedAttachment)).body.data;
                    assert.equal(attachment.name, expectedAttachment.name);
                    assert.equal(attachment.creatorId, expectedAttachment.creatorId);
                    assert.equal(attachment.name, expectedAttachment.name);
                    assert.equal(attachment.name, expectedAttachment.name);
                });

                test('Fail - invalid format', async function () {
                    const expectedAttachment = {
                        name: 'test.txt',
                        source: 'upload',
                        type: '.txt',
                        size: 1000,
                        creatorId: creator.id,
                        file: path.join(__dirname, '/uploads/test.exe')
                    };

                    const resBody = (await _uploadAttachmentFile(creatorAgent, creator.id, topic.id, expectedAttachment, 403)).body;
                    assert.deepEqual(resBody, {
                        "status": {
                            "code": 40300,
                            "message": "File type application/x-msdos-program is invalid"
                        }
                    })
                });

                test('Fail - invalid format .exe with text/plain header', async function () {
                    const attachment = {
                        name: 'test.txt',
                        source: 'upload',
                        type: '.txt',
                        size: 1000,
                        creatorId: creator.id,
                        file: path.join(__dirname, '/uploads/test.exe')
                    };

                    const request = creatorAgent
                        .post('/api/users/:userId/topics/:topicId/attachments/upload'
                            .replace(':userId', creator.id)
                            .replace(':topicId', topic.id));

                    Object.keys(attachment).forEach(function (key) {
                        request.field(key, attachment[key])
                    });

                    const res = await request
                        .attach("name", attachment.file, { contentType: 'text/plain' })
                        .set('Content-Type', 'multipart/form-data')
                        .expect(403);

                    assert.deepEqual(res.body, {
                        "status": {
                            "code": 40300,
                            "message": "File type text/plain is invalid"
                        }
                    });
                });

                test('Fail - invalid format .exe with .txt filename', async function () {
                    const file = path.join(__dirname, '/uploads/test.exe');

                    const request = creatorAgent
                        .post('/api/users/:userId/topics/:topicId/attachments/upload'
                            .replace(':userId', creator.id)
                            .replace(':topicId', topic.id));

                    request.field('folder', 'test');

                    const res = await request
                        .attach("name", file, { contentType: 'text/plain' })
                        .set('Content-Type', 'multipart/form-data')
                        .expect(403);

                    assert.deepEqual(res.body, {
                        "status": {
                            "code": 40300,
                            "message": "File type text/plain is invalid"
                        }
                    });
                });

                test('Fail - invalid format file without extension', async function () {
                    const file = path.join(__dirname, '/uploads/test');

                    const request = creatorAgent
                        .post('/api/users/:userId/topics/:topicId/attachments/upload'
                            .replace(':userId', creator.id)
                            .replace(':topicId', topic.id));

                    request.field('folder', 'test');

                    return request
                        .attach("name", file, { contentType: 'text/plain' })
                        .set('Content-Type', 'multipart/form-data')
                        .expect(403);
                });

            });

            suite('List', function () {
                let attachment;

                setup(async function () {
                    const expectedAttachment = {
                        name: 'testfilename.pdf',
                        source: 'dropbox',
                        link: `https://www.dropbox.com/s/6schppqdg5qfofe/Getting%20Started.pdf?dl=0`,
                        type: '.pdf',
                        creatorId: creator.id
                    };
                    attachment = (await topicAttachmentAdd(creatorAgent, creator.id, topic.id, expectedAttachment.name, expectedAttachment.link, expectedAttachment.source, expectedAttachment.type, expectedAttachment.size)).body.data;
                });

                test('Success', async function () {
                    const list = (await topicAttachmentList(creatorAgent, creator.id, topic.id)).body.data;
                    const listAttachment = list.rows[0];

                    assert.equal(list.count, 1);
                    assert.property(listAttachment, 'id');
                    assert.property(listAttachment, 'createdAt');
                    assert.equal(listAttachment.name, attachment.name);
                    assert.equal(listAttachment.link, attachment.link);
                    assert.equal(listAttachment.type, attachment.type);
                    assert.equal(listAttachment.size, attachment.size);
                    assert.equal(listAttachment.creator.id, creator.id);
                });

                test('Success unauth', async function () {
                    const list = (await topicAttachmentListUnauth(creatorAgent, topic.id)).body.data;
                    assert.equal(list.count, 1);
                    const listAttachment = list.rows[0];
                    assert.property(listAttachment, 'id');
                    assert.property(listAttachment, 'createdAt');
                    assert.equal(listAttachment.name, attachment.name);
                    assert.equal(listAttachment.link, attachment.link);
                    assert.equal(listAttachment.type, attachment.type);
                    assert.equal(listAttachment.source, attachment.source);
                    assert.equal(listAttachment.size, attachment.size);
                    assert.equal(listAttachment.creator.id, creator.id);
                });
            });

            suite('BOLA / Cross-topic', function () {
                let victimAgent;
                let attackerAgent;
                let victim;
                let attacker;
                let victimTopic;
                let attackerTopic;
                let victimAttachment;
                let uploadedFilePath;

                setup(async function () {
                    victimAgent = request.agent(app);
                    attackerAgent = request.agent(app);
                    victim = await userLib.createUserAndLogin(victimAgent);
                    attacker = await userLib.createUserAndLogin(attackerAgent);

                    victimTopic = (await topicCreate(victimAgent, victim.id, null, Topic.STATUSES.inProgress, null, Topic.VISIBILITY.private)).body.data;
                    attackerTopic = (await topicCreate(attackerAgent, attacker.id, null, Topic.STATUSES.inProgress, null, Topic.VISIBILITY.public)).body.data;

                    victimAttachment = (await uploadAttachmentFile(victimAgent, victim.id, victimTopic.id, {
                        name: 'victim-topic.txt',
                        source: 'upload',
                        type: '.txt',
                        size: 1000,
                        file: path.join(__dirname, '/uploads/test.txt')
                    })).body.data;
                    uploadedFilePath = path.join(__dirname, '../../public', new URL(victimAttachment.link).pathname);
                    assert.isTrue(fs.existsSync(uploadedFilePath));
                });

                teardown(async function () {
                    if (victimAttachment && await Attachment.findByPk(victimAttachment.id)) {
                        await topicAttachmentDelete(victimAgent, victim.id, victimTopic.id, victimAttachment.id);
                    }
                });

                test('Fail - 404 - confused deputy cannot PUT, DELETE, or GET foreign topic attachment via own topic', async function () {
                    await _topicAttachmentUpdate(attackerAgent, attacker.id, attackerTopic.id, victimAttachment.id, 'pwned', 404);
                    await _topicAttachmentDelete(attackerAgent, attacker.id, attackerTopic.id, victimAttachment.id, 404);
                    await _topicAttachmentRead(attackerAgent, attacker.id, attackerTopic.id, victimAttachment.id, 404);
                    await _topicAttachmentReadUnauth(request.agent(app), attackerTopic.id, victimAttachment.id, 404);

                    const dbAttachment = await Attachment.findByPk(victimAttachment.id);
                    assert.isNotNull(dbAttachment);
                    assert.equal(dbAttachment.name, 'victim-topic.txt');
                    assert.isTrue(fs.existsSync(uploadedFilePath));
                });
            });
        });

        suite('Reports', function () {

            suite('Create', function () {
                const agentCreator = request.agent(app);
                const agentReporter = request.agent(app);
                const agentModerator = request.agent(app);

                const emailCreator = 'creator_' + Math.random().toString(36).replace(/[^a-z0-9]+/g, '') + 'A1@topicreportest.com';
                const emailReporter = 'reporter_' + Math.random().toString(36).replace(/[^a-z0-9]+/g, '') + 'A1@topicreportest.com';
                const emailModerator = 'moderator_' + Math.random().toString(36).replace(/[^a-z0-9]+/g, '') + 'A1@topicreportest.com';

                let userCreator;
                let userReporter;
                let userModerator;

                let topic;

                suiteSetup(async function () {
                    userCreator = await userLib.createUserAndLogin(agentCreator, emailCreator, null, null);
                    userModerator = await userLib.createUserAndLogin(agentModerator, emailModerator, null, null);
                    userReporter = await userLib.createUserAndLogin(agentReporter, emailReporter, null, null);
                    topic = (await topicCreate(agentCreator, userCreator.id, 'TOPIC TITLE FOR SPAM REPORTING', Topic.STATUSES.inProgress, '<html><head></head><body><h2>TOPIC TITLE FOR SPAM REPORTING</h2></body></html>', Topic.VISIBILITY.public)).body.data;

                    return Moderator.create({
                        userId: userModerator.id
                    });
                });

                test('Success', async function () {
                    const reportType = Report.TYPES.spam;
                    const reportText = 'Topic spam report test';

                    const reportResult = (await topicReportCreate(agentReporter, topic.id, reportType, reportText)).body.data;
                    assert.isTrue(validator.isUUID(reportResult.id));
                    assert.equal(reportResult.type, reportType);
                    assert.equal(reportResult.text, reportText);
                    assert.property(reportResult, 'createdAt');
                    assert.equal(reportResult.creator.id, userReporter.id);
                });

                test('Fail - 40001 - Topic has already been reported. No duplicate reports.', async function () {
                    const reportType = Report.TYPES.spam;
                    const reportText = 'Topic spam report test';

                    const resBodyStatus = (await _topicReportCreate(agentReporter, topic.id, reportType, reportText, 400)).body.status;
                    const expectedStatus = {
                        code: 40001,
                        message: 'Topic has already been reported. Only one active report is allowed at the time to avoid overloading the moderators'
                    };

                    assert.deepEqual(resBodyStatus, expectedStatus);
                });

                test('Fail - 40400 - Can\'t report a private Topic', async function () {
                    const reportType = Report.TYPES.hate;
                    const reportText = 'Topic hate speech report for private Topic test';

                    const topic = (await topicCreate(agentCreator, userCreator.id, null, Topic.STATUSES.inProgress, null, Topic.VISIBILITY.private)).body.data;
                    return _topicReportCreate(agentReporter, topic.id, reportType, reportText, 404);
                });


                test('Fail - 40100 - Authentication is required', async function () {
                    const reportType = Report.TYPES.hate;
                    const reportText = 'Topic hate speech report for private Topic test';

                    const topic = (await topicCreate(agentCreator, userCreator.id, null, Topic.STATUSES.inProgress, null, Topic.VISIBILITY.private)).body.data;
                    return _topicReportCreate(request.agent(app), topic.id, reportType, reportText, 401);
                });

            });

            suite('Read', function () {
                const agentCreator = request.agent(app);
                const agentReporter = request.agent(app);
                const agentModerator = request.agent(app);

                const emailCreator = 'creator_' + Math.random().toString(36).replace(/[^a-z0-9]+/g, '') + 'A1@topicreportest.com';
                const emailReporter = 'reporter_' + Math.random().toString(36).replace(/[^a-z0-9]+/g, '') + 'A1@topicreportest.com';
                const emailModerator = 'moderator_' + Math.random().toString(36).replace(/[^a-z0-9]+/g, '') + 'A1@topicreportest.com';

                const topicTitle = 'Topic report test';
                const topicDescription = '<!DOCTYPE HTML><html><body><h1>Topic report test</h1><br>Topic report test desc<br><br></body></html>'
                    .replace(':topicTitle', topicTitle);

                const reportType = Report.TYPES.hate;
                const reportText = 'Topic hate speech report test';

                let userCreator;
                let userModerator;

                let topic;
                let report;

                suiteSetup(async function () {
                    userCreator = await userLib.createUserAndLogin(agentCreator, emailCreator, null, null);
                    userModerator = await userLib.createUserAndLogin(agentModerator, emailModerator, null, null);
                    await userLib.createUserAndLogin(agentReporter, emailReporter, null, null);
                    topic = (await topicCreate(agentCreator, userCreator.id, topicTitle, Topic.STATUSES.inProgress, topicDescription, Topic.VISIBILITY.public)).body.data;
                    report = (await topicReportCreate(agentReporter, topic.id, reportType, reportText)).body.data;
                    // Create a moderator in DB so that the Moderation email flow is executed

                    return Moderator.create({
                        userId: userModerator.id
                    });
                });

                test('Success', async function () {
                    const reportResult = (await topicReportRead(agentModerator, topic.id, report.id)).body.data;
                    assert.equal(reportResult.id, report.id);
                    assert.equal(reportResult.type, report.type);
                    assert.equal(reportResult.text, report.text);
                    assert.equal(reportResult.createdAt, report.createdAt);

                    // FIXME: MAY NOT want to output moderator info
                    assert.isNotNull(reportResult.moderator);
                    assert.property(reportResult.moderator, 'id');

                    assert.property(reportResult, 'moderatedReasonText');
                    assert.property(reportResult, 'moderatedReasonType');

                    const reportResultTopic = reportResult.topic;

                    assert.equal(reportResultTopic.id, topic.id);
                    assert.equal(reportResultTopic.title, topicTitle);
                    assert.equal(reportResultTopic.description, topicDescription); // DOH, whatever you do Etherpad adds extra <br>
                });

                test('Fail - 40100 - Only moderators can read a report', async function () {
                    _topicReportRead(agentCreator, topic.id, report.id, 401);
                });
            });

            suite('Moderate', function () {
                const agentCreator = request.agent(app);
                const agentReporter = request.agent(app);
                const agentModerator = request.agent(app);

                const emailCreator = 'creator_' + Math.random().toString(36).replace(/[^a-z0-9]+/g, '') + 'A1@topicreportest.com';
                const emailReporter = 'reporter_' + Math.random().toString(36).replace(/[^a-z0-9]+/g, '') + 'A1@topicreportest.com';
                const emailModerator = 'moderator_' + Math.random().toString(36).replace(/[^a-z0-9]+/g, '') + 'A1@topicreportest.com';

                const topicTitle = 'Topic report test';
                const topicDescription = '<!DOCTYPE HTML><html><body><h1>c</h1><br>Topic report test desc<br><br></body></html>'
                    .replace(':topicTitle', topicTitle);

                const reportType = Report.TYPES.hate;
                const reportText = 'Topic hate speech report test';

                let userCreator;
                let userModerator;

                let topic;
                let report;

                suiteSetup(async function () {
                    userCreator = await userLib.createUserAndLogin(agentCreator, emailCreator, null, null);
                    userModerator = await userLib.createUserAndLogin(agentModerator, emailModerator, null, null);
                    await userLib.createUserAndLogin(agentReporter, emailReporter, null, null);

                    return Moderator.create({
                        userId: userModerator.id
                    });
                });

                setup(async function () {
                    topic = (await topicCreate(agentCreator, userCreator.id, topicTitle, Topic.STATUSES.inProgress, topicDescription, Topic.VISIBILITY.public)).body.data;
                    report = (await topicReportCreate(agentReporter, topic.id, reportType, reportText)).body.data;
                });

                test('Success', async function () {
                    const type = Report.TYPES.spam;
                    const text = 'Test: contains spam.';

                    const moderateResult = (await topicReportModerate(agentModerator, topic.id, report.id, type, text)).body.data;
                    const reportReadResult = (await topicReportRead(agentModerator, topic.id, report.id)).body.data
                    delete reportReadResult.topic; // No Topic info returned in moderation result

                    assert.deepEqual(moderateResult, reportReadResult);
                });

                test('Fail - 40012 - Report has become invalid cause the report has been already moderated', async function () {
                    const type = Report.TYPES.spam;
                    const text = 'Test: contains spam.';

                    await topicReportModerate(agentModerator, topic.id, report.id, type, text);
                    const resBody = (await _topicReportModerate(agentModerator, topic.id, report.id, type, text, 400)).body;
                    const expectedBody = {
                        status: {
                            code: 40012,
                            message: 'Report has become invalid cause the report has been already moderated'
                        }
                    };
                    assert.deepEqual(resBody, expectedBody);
                });

                test('Fail - 40000 - type cannot be null', async function () {
                    const type = null;
                    const text = 'Test: contains spam.';

                    const resBody = (await _topicReportModerate(agentModerator, topic.id, report.id, type, text, 400)).body;
                    const expectedBody = {
                        status: { code: 40000 },
                        errors: {
                            moderatedReasonType: 'TopicReport.moderatedReasonType cannot be null when moderator is set'
                        }
                    };
                    assert.deepEqual(resBody, expectedBody);
                });

                test('Fail - 40000 - text cannot be null', async function () {
                    const type = Report.TYPES.spam;
                    const text = null;

                    const resBody = (await _topicReportModerate(agentModerator, topic.id, report.id, type, text, 400)).body;
                    const expectedBody = {
                        status: { code: 40000 },
                        errors: {
                            moderatedReasonText: 'Text can be 1 to 2048 characters long.'
                        }
                    };
                    assert.deepEqual(resBody, expectedBody);
                });

                test('Fail - 40100 - Moderation only allowed for Moderators', async function () {
                    const type = Report.TYPES.spam;
                    const text = null;

                    return _topicReportModerate(agentCreator, topic.id, report.id, type, text, 401);
                });
            });

            suite('Review', function () {
                const agentCreator = request.agent(app);
                const agentReporter = request.agent(app);
                const agentModerator = request.agent(app);

                const emailCreator = 'creator_' + Math.random().toString(36).replace(/[^a-z0-9]+/g, '') + 'A1@topicreportest.com';
                const emailReporter = 'reporter_' + Math.random().toString(36).replace(/[^a-z0-9]+/g, '') + 'A1@topicreportest.com';
                const emailModerator = 'moderator_' + Math.random().toString(36).replace(/[^a-z0-9]+/g, '') + 'A1@topicreportest.com';

                const topicTitle = 'Topic report test';
                const topicDescription = '<!DOCTYPE HTML><html><body><h1>Topic report test</h1><br>Topic report test desc<br><br></body></html>'
                    .replace(':topicTitle', topicTitle);

                const reportType = Report.TYPES.hate;
                const reportText = 'Topic hate speech report test';

                let userCreator;
                let userModerator;
                let userReporter;

                let topic;
                let report;

                suiteSetup(async function () {
                    userCreator = await userLib.createUserAndLogin(agentCreator, emailCreator, null, null);
                    userModerator = await userLib.createUserAndLogin(agentModerator, emailModerator, null, null);
                    userReporter = await userLib.createUserAndLogin(agentReporter, emailReporter, null, null);

                    topic = (await topicCreate(agentCreator, userCreator.id, topicTitle, Topic.STATUSES.inProgress, topicDescription, Topic.VISIBILITY.public)).body.data;

                    report = (await topicReportCreate(agentReporter, topic.id, reportType, reportText)).body.data;

                    const type = Report.TYPES.spam;
                    const text = 'Test: contains spam.';

                    // Create a moderator in DB so that the Moderation email flow is executed
                    await Moderator.create({ userId: userModerator.id });
                    await topicReportModerate(agentModerator, topic.id, report.id, type, text);
                });

                test('Success', async function () {
                    topicReportsReview(agentCreator, userCreator.id, topic.id, report.id, 'Please review, I have made many changes');
                });

                test('Fail - 40300 - Unauthorized, restricted to Users with access', async function () {
                    _topicReportsReview(agentReporter, userReporter.id, topic.id, report.id, 'Please review, I have made many changes', 403);
                });

                test('Fail - 40001 - Missing required parameter "text"', async function () {
                    const resBody = (await _topicReportsReview(agentCreator, userCreator.id, topic.id, report.id, undefined, 400)).body;
                    const expectedBody = {
                        status: {
                            code: 40001,
                            message: 'Bad request'
                        },
                        errors: { text: 'Parameter "text" has to be between 10 and 4000 characters' }
                    };

                    assert.deepEqual(resBody, expectedBody);
                });

                test('Fail - 40001 - Review text too short', async function () {
                    const resBody = (await _topicReportsReview(agentCreator, userCreator.id, topic.id, report.id, 'x', 400)).body;
                    const expectedBody = {
                        status: {
                            code: 40001,
                            message: 'Bad request'
                        },
                        errors: { text: 'Parameter "text" has to be between 10 and 4000 characters' }
                    };

                    assert.deepEqual(resBody, expectedBody);
                });

                test('Fail - 40001 - Review text too long', async function () {
                    const text = new Array(4002).join('a');
                    const resBody = (await _topicReportsReview(agentCreator, userCreator.id, topic.id, report.id, text, 400)).body;

                    const expectedBody = {
                        status: {
                            code: 40001,
                            message: 'Bad request'
                        },
                        errors: { text: 'Parameter "text" has to be between 10 and 4000 characters' }
                    };

                    assert.deepEqual(resBody, expectedBody);
                });

                test('Fail - 40300 - Review requests are only allowed for Topic members', async function () {
                    return _topicReportsReview(agentReporter, userReporter.id, topic.id, report.id, 'Please review, I have made many changes', 403);
                });
            });

            suite('Resolve', function () {
                const agentCreator = request.agent(app);
                const agentReporter = request.agent(app);
                const agentModerator = request.agent(app);

                const emailCreator = 'creator_' + Math.random().toString(36).replace(/[^a-z0-9]+/g, '') + 'A1@topicreportest.com';
                const emailReporter = 'reporter_' + Math.random().toString(36).replace(/[^a-z0-9]+/g, '') + 'A1@topicreportest.com';
                const emailModerator = 'moderator_' + Math.random().toString(36).replace(/[^a-z0-9]+/g, '') + 'A1@topicreportest.com';

                const topicTitle = 'Topic report test';
                const topicDescription = '<!DOCTYPE HTML><html><body><h1>Topic report test</h1><br>Topic report test desc<br><br></body></html>'
                    .replace(':topicTitle', topicTitle);

                const reportType = Report.TYPES.hate;
                const reportText = 'Topic hate speech report test';

                let userCreator;
                let userModerator;

                let topic;
                let report;

                suiteSetup(async function () {
                    userCreator = await userLib.createUserAndLogin(agentCreator, emailCreator, null, null);
                    userModerator = await userLib.createUserAndLogin(agentModerator, emailModerator, null, null);
                    await userLib.createUserAndLogin(agentReporter, emailReporter, null, null);

                    topic = (await topicCreate(agentCreator, userCreator.id, topicTitle, Topic.STATUSES.inProgress, topicDescription, Topic.VISIBILITY.public)).body.data;

                    report = (await topicReportCreate(agentReporter, topic.id, reportType, reportText)).body.data;

                    const type = Report.TYPES.spam;
                    const text = 'Test: contains spam.';

                    // Create a moderator in DB so that the Moderation email flow is executed
                    await Moderator.create({ userId: userModerator.id });
                    await topicReportModerate(agentModerator, topic.id, report.id, type, text);
                });

                test('Success', async function () {
                    return topicReportsResolve(agentModerator, topic.id, report.id);
                });

                test('Fail - 40100 - Only Moderators can resolve a report', async function () {
                    return _topicReportsResolve(agentReporter, topic.id, report.id, 401);
                });
            });
        });
    });

});
