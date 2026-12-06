'use strict';


module.exports = function (app) {
    const logger = app.get('logger');
    const models = app.get('models');
    const util = app.get('util');
    const fs = app.get('fs');
    const config = app.get('config');
    const fsExtra = app.get('fsExtra');
    const mu = app.get('mu');
    const sanitizeFilename = app.get('sanitizeFilename');
    const moment = app.get('moment');
    const fastCsv = app.get('fastCsv');
    const db = models.sequelize;
    const QueryStream = app.get('QueryStream');
    const Bdoc = app.get('Bdoc');
    const SevenZip = app.get('SevenZip');
    const CosHtmlToDocx = app.get('cosHtmlToDocx');
    const cosEtherpad = app.get('cosEtherpad');
    const certTrust = app.get('eid')?.certTrust || app.get('certTrust');
    const Hades = require('undersign');
    const Xades = require('undersign/xades');
    const smartId = app.get('eid')?.smartId || app.get('smartId');
    const mobileId = app.get('eid')?.mobileId || app.get('mobileId');
    const { SmartIdError } = require('smart-id-rest/dist/errors');
    const { getVerificationCode } = require('smart-id-rest/dist/utils');
    const { prepareCert, validateCert } = require('smart-id-rest/dist/validator');
    const Crypto = require('crypto');
    const Certificate = require('undersign/lib/certificate');
    const Asic = require('undersign/lib/asic');
    const Tsl = require('undersign/lib/tsl');
    let tslCertificates;

    const Op = db.Sequelize.Op;
    const tslPath = config.services.signature.certificates.tsl;

    if (Array.isArray(tslPath)) {
        tslPath.forEach(function (path) {
            const tsl = Tsl.parse(fs.readFileSync(path));
            if (!tslCertificates) {
                tslCertificates = tsl.certificates;
            } else {
                tsl.certificates.forEach(tslCertificates.add.bind(tslCertificates))
            }
        });
    } else {
        const tsl = tslPath && Tsl.parse(fs.readFileSync(tslPath))
        tslCertificates = tsl.certificates;
    }

    const hades = new Hades({
        certificates: tslCertificates,
        timemarkUrl: config.services.signature.timemarkUrl,
        timestampUrl: config.services.signature.timestampUrl
    });


    const VoteContainerFile = models.VoteContainerFile;
    const Vote = models.Vote;
    const Topic = models.Topic;
    const Signature = models.Signature;
    const FILE_CREATE_MODE = '0760';

    const TOPIC_FILE = {
        template: 'bdoc/document.html',
        name: 'document.docx',
        mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
    };

    const METAINFO_FILE = {
        template: 'bdoc/metainfo.html',
        name: '__metainfo.html',
        mimeType: 'text/html'
    };

    const SIGNATURE_FILE = {
        template: 'bdoc/hääl.html',
        name: 'hääl.docx',
        mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
    };

    const VOTE_OPTION_FILE = {
        template: 'bdoc/voteOption.html',
        name: ':value.html', // ":value" is a placeholder to replace with sanitized file name
        mimeType: 'text/html'
    };

    const USERINFO_FILE = {
        template: 'bdoc/userinfo.html',
        name: '__userinfo.html',
        mimeType: 'text/html'
    };

    const VOTE_RESULTS_FILE = {
        name: 'votes.csv',
        mimeType: 'text/csv'
    };

    const USER_BDOC_FILE = {
        name: ':pid.bdoc',
        mimeType: 'application/vnd.etsi.asic-e+zip'
    };

    const VOTE_RESULTS_GRAPH_FILE = {
        template: 'bdoc/results_graph.html',
        name: 'graph.html',
        mimeType: 'text/html'
    };


    /**
     * Get absolute path to Topic directory where all topic related files are stored
     *
     * @param {string} topicId Topic ID
     *
     * @returns {string} Absolute path to Topic vote files
     *
     * @private
     */
    const _getTopicFileDir = function (topicId) {
        return app.get('FILE_ROOT') + '/' + topicId;
    };

    /**
     * Get absolute path to Topic Vote directory where all vote BDOC containers are stored
     *
     * @param {string} topicId Topic ID
     * @param {string} voteId Vote ID
     *
     * @returns {string} Absolute path to Topic vote files
     *
     * @private
     */
    const _getVoteFileDir = function (topicId, voteId, include) {
        const path = _getTopicFileDir(topicId) + '/' + voteId;
        if (include && Array.isArray(include) && include.indexOf('csv') > -1) {
            return path + '/includecsv';
        }

        return path;
    };

    /**
     * Get the file name for specific VoteOption
     *
     * @param {Object} voteOption VoteOption Sequelize instance
     *
     * @returns {string} File name
     *
     * @private
     */
    const _getVoteOptionFileName = function (voteOption) {
        const sanitizedfileName = sanitizeFilename(voteOption.value);

        if (!sanitizedfileName.length) {
            throw Error('Nothing left after sanitizing the optionValue: ' + voteOption.value);
        }

        return VOTE_OPTION_FILE.name.replace(':value', sanitizedfileName);
    };

    /**
     * Get absolute path to Topic vote files that are to be part of BDOC container
     *
     * @param {string} topicId Topic ID
     * @param {string} voteId Vote ID
     *
     * @returns {string} Absolute path to Topic vote files
     *
     * @private
     */
    const _getVoteFileSourceDir = function (topicId, voteId) {
        return _getVoteFileDir(topicId, voteId) + '/source';
    };

    /**
     * Create the Topic (document) file
     *
     * @param {Object} topic Topic Sequelize instance
     * @param {Object} vote Vote Sequelize instance
     * @param {Object} transaction Sequelize transaction
     *
     * @returns {Promise} Vote container file
     *
     * @private
     */
    const _createTopicFile = async function (topic, vote, transaction) {
        let descriptionHtml = topic.description;
        if (cosEtherpad && !cosEtherpad.hasVisibleHtmlContent(descriptionHtml) && topic.id) {
            try {
                const padHtml = await cosEtherpad.readPadTopic(topic.id);
                if (cosEtherpad.hasVisibleHtmlContent(padHtml)) {
                    descriptionHtml = padHtml;
                    topic.description = padHtml;
                    await Topic.update(
                        { description: padHtml },
                        {
                            where: { id: topic.id },
                            transaction: transaction
                        }
                    );
                }
            } catch (err) {
                logger.warn('Failed to backfill empty topic description from Etherpad during document.docx creation', topic.id, err.message);
            }
        }

        const destinationDir = _getVoteFileSourceDir(topic.id, vote.id);

        await fsExtra
            .mkdirsAsync(destinationDir, FILE_CREATE_MODE);
        const filePath = destinationDir + '/' + TOPIC_FILE.name;
        const doc = new CosHtmlToDocx(descriptionHtml, topic.title, topic.intro, filePath);

        const docxBuffer = await doc.processHTML();

        await VoteContainerFile.create(
            {
                voteId: vote.id,
                fileName: TOPIC_FILE.name,
                mimeType: TOPIC_FILE.mimeType,
                content: docxBuffer
            },
            {
                transaction: transaction
            }
        );

        return fsExtra
            .removeAsync(_getTopicFileDir(topic.id))
            .catch(function () {
                logger.warn('Failed to clean up temporary Topic files', destinationDir);
            });
    };

    /**
     * Create the metainfo file
     *
     * @param {Object} topic Topic Sequelize instance
     * @param {Object} vote Vote Sequelize instance
     * @param {Object} transaction Sequelize transaction
     *
     * @returns {Promise} Vote container file
     *
     * @private
     */
    const _createMetainfoFile = async function (topic, vote, transaction) {
        const templateStream = mu.compileAndRender(METAINFO_FILE.template, {
            topic: topic,
            vote: vote
        });

        const templateBuffer = await util.streamToBuffer(templateStream);

        return VoteContainerFile.create(
            {
                voteId: vote.id,
                fileName: METAINFO_FILE.name,
                mimeType: METAINFO_FILE.mimeType,
                content: templateBuffer
            },
            {
                transaction: transaction
            }
        );
    };

    /**
     * Create a file for given VoteOption
     *
     * @param {Object} vote Vote Sequelize instance
     * @param {Object} voteOption Vote option Sequelize instance
     * @param {Object} transaction Sequelize transaction
     *
     * @returns {Promise} Promise
     * @private
     */
    const _createVoteOptionFile = async function (vote, voteOption, transaction) {
        const templateStream = mu.compileAndRender(VOTE_OPTION_FILE.template, voteOption);

        const templateBuffer = await util.streamToBuffer(templateStream);

        return VoteContainerFile.create(
            {
                voteId: vote.id,
                fileName: _getVoteOptionFileName(voteOption),
                mimeType: VOTE_OPTION_FILE.mimeType,
                content: templateBuffer
            },
            {
                transaction: transaction
            }
        );
    };

    /**
     * Create all Vote related files
     *
     * Files are:
     * * document.html - The document (topic) itself. Using document as User friendly name in the container
     * * option(s).html - One file for each Vote option
     *
     * @param {Object} topic Topic Sequelize instance
     * @param {Object} vote Vote Sequelize instance
     * @param {Object[]} voteOptions Array of VoteOption Sequelize instances
     * @param {Object} transaction Sequelize transaction
     *
     * @returns {Promise} Promise
     * @private
     */
    const _createVoteFiles = async function (topic, vote, voteOptions, transaction) {
        if (!topic || !vote || !voteOptions) {
            throw Error('Missing one or more required parameters!');
        }

        await VoteContainerFile.destroy({
            where: {
                voteId: vote.id,
                hash: null
            },
            force: true,
            transaction: transaction
        });

        // Topic (document file)
        await _createTopicFile(topic, vote, transaction);
        // Metainfo file
        await _createMetainfoFile(topic, vote, transaction);

        // Each option file
        for await (const voteOption of voteOptions) {
            await _createVoteOptionFile(vote, voteOption, transaction);
        }

    };

    const _ensureVoteBaseFiles = async function (vote, voteOptions, transaction) {
        const existingFiles = await VoteContainerFile.findAll({
            where: {
                voteId: vote.id,
                hash: null
            },
            transaction
        });

        const topic = vote.Topics && vote.Topics[0];
        if (!topic) {
            return existingFiles;
        }

        const existingNames = new Set(existingFiles.map((file) => file.fileName));
        let createdAny = false;

        if (!existingNames.has(TOPIC_FILE.name)) {
            await _createTopicFile(topic, vote, transaction);
            createdAny = true;
        }

        if (!existingNames.has(METAINFO_FILE.name)) {
            await _createMetainfoFile(topic, vote, transaction);
            createdAny = true;
        }

        for (const voteOption of (voteOptions || [])) {
            const optionFileName = _getVoteOptionFileName(voteOption);
            if (!existingNames.has(optionFileName)) {
                await _createVoteOptionFile(vote, voteOption, transaction);
                existingNames.add(optionFileName);
                createdAny = true;
            }
        }

        if (!createdAny) {
            return existingFiles;
        }

        return VoteContainerFile.findAll({
            where: {
                voteId: vote.id,
                hash: null
            },
            transaction
        });
    };

    const _getUserContainer = async function (voteId, userId, voteOptions, hash) {
        const container = new Asic();
        const chosenVoteOptionFileNames = voteOptions.map(_getVoteOptionFileName);

        const voteContainerFiles = await VoteContainerFile
            .findAll({
                where: {
                    voteId: voteId,
                    hash: null
                }
            });
        voteContainerFiles.forEach(function (voteContainerFile) {
            const fileName = voteContainerFile.fileName;
            const mimeType = voteContainerFile.mimeType;
            const content = voteContainerFile.content;

            switch (voteContainerFile.fileName) {
                case TOPIC_FILE.name:
                case METAINFO_FILE.name:
                    break;
                default:
                    // Must be option file
                    if (chosenVoteOptionFileNames.indexOf(fileName) === -1) {
                        //Skip the option that User did not choose
                        return;
                    }
            }
            container.add(fileName, content, mimeType);
        });

        // Require the exact voter vote file matching the signed XAdES hash
        const voteFile = await VoteContainerFile.findOne({
            where: {
                voteId: voteId,
                hash
            }
        });
        if (!voteFile) {
            throw new Error(`Vote file with hash ${hash} not found for vote ${voteId}`);
        }
        container.add(voteFile.fileName, voteFile.content, voteFile.mimeType);

        return new Promise(function (resolve, reject) {
            let finalData = '';
            const mufileStream = mu
                .compileAndRender(USERINFO_FILE.template, { user: { id: userId } });
            mufileStream
                .on('data', function (data) {
                    finalData += data.toString();
                });
            mufileStream
                .on('error', reject);
            mufileStream
                .on('end', function () {
                    container.add(USERINFO_FILE.name, finalData, 'text/html');

                    return resolve(container);
                });
        });
    };

    const _createUserBdoc = async function (voteId, userId, voteOptions, signingTime, cert, certFormat, transaction, preloaded = {}) {
        try {
            let containerFiles = [];
            const certificate = new Certificate(Buffer.from(cert, certFormat));
            const subject = certificate.subject.reduce(
                (accumulator, currentValue) => {
                    const entry = Object.entries(currentValue);
                    accumulator[entry[0][0]] = entry[0][1];
                    return accumulator;
                },
                {},
            );
            const user = {
                name: `${subject.givenName} ${subject.surname}`,
                pid: (subject.serialNumber.indexOf('PNO') === 0) ? subject.serialNumber.substring(6, subject.serialNumber.length) : subject.serialNumber
            };
            const chosenVoteOptionFileNames = voteOptions.map(_getVoteOptionFileName);

            const voteContainerFiles = preloaded.baseContainerFiles
                || await VoteContainerFile.findAll({
                    where: {
                        voteId: voteId,
                        hash: null
                    },
                    transaction
                });

            voteContainerFiles.forEach(function (voteContainerFile) {
                const fileName = voteContainerFile.fileName;
                const mimeType = voteContainerFile.mimeType;
                const content = voteContainerFile.content;
                switch (voteContainerFile.fileName) {
                    case TOPIC_FILE.name:
                    case METAINFO_FILE.name:
                        break;
                    default:
                        // Must be option file
                        if (chosenVoteOptionFileNames.indexOf(fileName) === -1) {
                            //Skip the option that User did not choose
                            return;
                        }
                }

                containerFiles.push({
                    path: fileName,
                    type: mimeType,
                    hash: Crypto.createHash('sha256').update(content).digest()
                });
            });
            const vote = (preloaded.vote && preloaded.vote.Topics && preloaded.vote.Topics[0])
                ? preloaded.vote
                : await Vote.findOne({
                    where: {
                        id: voteId
                    },
                    include: [Topic],
                    transaction
                });
            const topic = vote.Topics[0];

            const getSignatureOptionValue = function (opt) {
                let value = opt;
                switch (opt) {
                    case 'Yes':
                        value = 'Jah';
                        break;
                    case 'No':
                        value = 'Ei';
                        break;
                    case 'Veto':
                        value = 'Veto';
                        break;
                    case 'Neutral':
                        value = 'Erapooletu';
                        break;
                    default:
                        return value;
                }
                return value;
            };

            const hash = await new Promise((resolve, reject) => {
                let finalData = '';
                const templateStream = mu.compileAndRender(SIGNATURE_FILE.template, {
                    topic: topic,
                    user: user,
                    vote: vote,
                    signingTime: `${moment(signingTime).format('YYYY-MM-DD HH:mm')}`,
                    voteOptions: voteOptions.map((voteOption) => '<b>' + util.escapeHtml(String(getSignatureOptionValue(voteOption.value) || '')) + '</b>').join(', ')
                });

                templateStream
                    .on('data', function (data) {
                        finalData += data.toString();
                    });
                templateStream
                    .on('error', reject);
                templateStream
                    .on('end', async function () {
                        try {
                            const doc = new CosHtmlToDocx(finalData);
                            const docxBuffer = await doc.processHTML();
                            const hash = Crypto.createHash('sha256').update(docxBuffer).digest();
                            containerFiles.push({
                                path: SIGNATURE_FILE.name,
                                type: SIGNATURE_FILE.mimeType,
                                hash: hash
                            });
                            const hashString = hash.toString('base64');
                            await VoteContainerFile.create(
                                {
                                    voteId: vote.id,
                                    fileName: SIGNATURE_FILE.name,
                                    mimeType: SIGNATURE_FILE.mimeType,
                                    content: docxBuffer,
                                    hash: hashString
                                },
                                {
                                    transaction: transaction
                                }
                            );
                            return resolve(hashString);
                        } catch (err) {
                            return reject(err);
                        }
                    });
            });

            const files = await new Promise(function (resolve, reject) {
                let finalData = '';
                const mufileStream = mu
                    .compileAndRender(USERINFO_FILE.template, { user: { id: userId } });

                mufileStream
                    .on('data', function (data) {
                        finalData += data.toString();
                    });
                mufileStream
                    .on('error', reject);
                mufileStream
                    .on('end', function () {
                        containerFiles.push({
                            path: USERINFO_FILE.name,
                            type: 'text/html',
                            hash: Crypto.createHash('sha256').update(Buffer.from(finalData)).digest()
                        });

                        return resolve(containerFiles);
                    });
            });

            return { xades: hades.new(certificate, files, { policy: 'bdoc' }), hash };
        } catch (e) {
            logger.error(e);
            throw e;
        }
    };

    const _prepareSigningContainer = async function (voteId, userId, voteOptions, signingTime, certificate, certFormat, transaction, preloaded) {
        const { xades, hash } = await _createUserBdoc(voteId, userId, voteOptions, signingTime, certificate, certFormat, transaction, preloaded);
        const signableHash = xades.signableHash;
        const signatureData = await Signature.create(
            { data: xades.toString() },
            { transaction }
        );

        return {
            hash,
            signableHash,
            signatureId: signatureData.id
        };
    };

    const _isMethodOverridden = function (target, methodName) {
        if (!target || typeof target[methodName] !== 'function') {
            return true;
        }
        const proto = Object.getPrototypeOf(target);
        if (proto && typeof proto[methodName] === 'function') {
            return target[methodName] !== proto[methodName];
        }
        return true;
    };

    const _wrapSmartIdError = function (error) {
        if (error && error.response && error.response.data) {
            return new SmartIdError(
                error.response.data.message || error.message,
                error.response.data.code || error.response.status
            );
        }
        return error;
    };

    const _pollSmartIdSession = async function (sessionId, { timeoutMs = 5000, maxWaitMs = 25000 } = {}) {
        const deadline = Date.now() + maxWaitMs;
        let sessionData;

        while (Date.now() < deadline) {
            sessionData = await smartId.getSessionStatus(sessionId, timeoutMs);
            if (!sessionData || sessionData.state !== 'RUNNING') {
                return sessionData;
            }
        }

        return { state: 'RUNNING', result: { endResult: 'TIMEOUT' } };
    };

    const _requestSmartIdCertByPath = async function (path) {
        try {
            const response = await smartId.client.post(path, {
                relyingPartyUUID: smartId.options.relyingPartyUUID,
                relyingPartyName: smartId.options.relyingPartyName
            });
            const data = response.data;
            if (data && data.sessionID) {
                const sessionData = await _pollSmartIdSession(data.sessionID);
                if (sessionData && sessionData.cert && sessionData.cert.value) {
                    validateCert(prepareCert(sessionData.cert.value, 'base64'), smartId.options.issuers);
                    return {
                        certificate: sessionData.cert.value,
                        documentNumber: sessionData.result?.documentNumber || null,
                        sessionData
                    };
                }
                return {
                    certificate: null,
                    documentNumber: sessionData?.result?.documentNumber || null,
                    sessionData
                };
            }
            throw new SmartIdError(data?.message || 'Certificate choice failed', data?.code);
        } catch (error) {
            throw _wrapSmartIdError(error);
        }
    };

    const _getSmartIdCertificate = async function (pid, countryCode = 'EE', cachedDocumentNumber = null) {
        if (!smartId) throw new Error('Smart-ID service is not configured');

        // Preserve compatibility with tests that stub smartId.getUserCertificate directly
        if (_isMethodOverridden(smartId, 'getUserCertificate') || !smartId.client || !smartId.options) {
            const res = await smartId.getUserCertificate(pid, countryCode);
            if (typeof res === 'string') {
                return {
                    certificate: res,
                    documentNumber: null,
                    usedCachedDocumentNumber: false
                };
            }
            if (res && typeof res.certificate === 'string') {
                return {
                    certificate: res.certificate,
                    documentNumber: res.documentNumber || null,
                    usedCachedDocumentNumber: Boolean(res.usedCachedDocumentNumber)
                };
            }
            return {
                certificate: null,
                documentNumber: res?.result?.documentNumber || null,
                sessionData: res,
                usedCachedDocumentNumber: false
            };
        }

        if (typeof cachedDocumentNumber === 'string' && cachedDocumentNumber.trim()) {
            try {
                const certRes = await _requestSmartIdCertByPath(`/certificatechoice/document/${encodeURIComponent(cachedDocumentNumber)}`);
                if (certRes.certificate) {
                    return {
                        ...certRes,
                        documentNumber: certRes.documentNumber || cachedDocumentNumber,
                        usedCachedDocumentNumber: true
                    };
                }
                logger.warn('Smart-ID cached documentNumber certificate lookup failed, falling back to PNO certificatechoice', {
                    countryCode,
                    reason: certRes?.sessionData?.result?.endResult || certRes?.sessionData?.state
                });
            } catch (err) {
                logger.warn('Smart-ID cached documentNumber certificate lookup failed, falling back to PNO certificatechoice', {
                    countryCode,
                    reason: err?.message
                });
            }
        }

        const pnoRes = await _requestSmartIdCertByPath(`/certificatechoice/pno/${encodeURIComponent(countryCode)}/${encodeURIComponent(pid)}`);
        return {
            ...pnoRes,
            usedCachedDocumentNumber: false
        };
    };

    const _startSmartIdSigning = async function (pid, countryCode, signableHash, documentNumber = null) {
        if (!smartId) throw new Error('Smart-ID service is not configured');

        const hashBase64 = Buffer.isBuffer(signableHash) ? signableHash.toString('base64') : String(signableHash);

        if (documentNumber && smartId.client && smartId.options && !_isMethodOverridden(smartId, 'signature')) {
            try {
                const response = await smartId.client.post(`/signature/document/${encodeURIComponent(documentNumber)}`, {
                    relyingPartyUUID: smartId.options.relyingPartyUUID,
                    relyingPartyName: smartId.options.relyingPartyName,
                    hash: hashBase64,
                    hashType: 'SHA256'
                });
                const data = response.data;
                if (data && data.sessionID) {
                    const challengeID = await getVerificationCode(hashBase64, 'base64');
                    return {
                        sessionId: data.sessionID,
                        challengeID,
                        sessionHash: hashBase64,
                        documentNumber,
                        usedDocumentEndpoint: true
                    };
                }
                throw new SmartIdError(data?.message || 'Signature request failed', data?.code);
            } catch (error) {
                const httpStatus = error?.response?.status;
                if (httpStatus === 404 || httpStatus === 405 || httpStatus === 501) {
                    logger.warn('Smart-ID /signature/document endpoint unsupported, falling back to /signature/pno', {
                        status: httpStatus
                    });
                } else {
                    throw _wrapSmartIdError(error);
                }
            }
        }

        const res = await smartId.signature(pid, countryCode, hashBase64);
        return Object.assign({}, res, {
            documentNumber: documentNumber || null,
            usedDocumentEndpoint: false
        });
    };

    const _startMobileIdSigning = async function (pid, phoneNumber, signableHash) {
        if (!mobileId) throw new Error('Mobile-ID service is not configured');

        return mobileId.signature(pid, phoneNumber, signableHash.toString('base64'));
    };

    const _cleanupPreparedSigning = async function (voteId, signatureId, hash) {
        try {
            if (signatureId) {
                await Signature.destroy({
                    where: { id: signatureId },
                    force: true
                });
            }
            if (voteId && hash) {
                await VoteContainerFile.destroy({
                    where: {
                        voteId,
                        hash
                    },
                    force: true
                });
            }
        } catch (cleanupErr) {
            logger.warn('Failed to clean up prepared signing artifacts', cleanupErr.message);
        }
    };


    /**
     * Initialize ID-card signing
     *
     * Creates the User BDOC container and initiates signing with ID card
     *
     * @param {string} voteId Vote ID
     * @param {string} userId User ID
     * @param {Object[]} voteOptions Array of selected vote options
     * @param {string} certificate Hex encoded DER certificate
     * @param {Object} transaction Sequelize Transaction
     *
     * @returns {Promise<Object>} Sign response
     *
     * @private
     */
    const _signInitIdCard = async function (voteId, userId, voteOptions, signingTime, certificate, transaction) {
        const { hash, signableHash, signatureId } = await _prepareSigningContainer(voteId, userId, voteOptions, signingTime, certificate, 'hex', transaction);
        const personalInfo = await require('mobiil-id-rest/dist/validator').getCertUserData(certificate, 'hex');

        return {
            statusCode: 0,
            personalInfo,
            hash,
            signableHash: signableHash.toString('hex'),
            signatureId
        };
    };

    /**
     * Initialize mobile signing
     *
     * Creates the User BDOC container and initiates signing with mobile ID
     *
     * @param {string} voteId Vote ID
     * @param {string} userId User ID
     * @param {Object[]} voteOptions Array of selected vote options
     * @param {string} pid Personal identification code
     * @param {string} phoneNumber Phone number
     * @param {Object} transaction Sequelize Transaction
     *
     * @return {Promise<Object>} Sign init response
     *
     * @private
     */
    const _signInitMobile = async function (voteId, userId, voteOptions, signingTime, pid, phoneNumber, certificate, transaction) {
        if (!mobileId) throw new Error('Mobile-ID service is not configured');
        const { hash, signableHash, signatureId } = await _prepareSigningContainer(voteId, userId, voteOptions, signingTime, certificate, 'base64', transaction);
        const personalInfo = await require('mobiil-id-rest/dist/validator').getCertUserData(certificate, 'base64');
        const response = await _startMobileIdSigning(pid, phoneNumber, signableHash);
        response.signatureId = signatureId;
        response.personalInfo = personalInfo;
        response.hash = hash;

        return response;
    };

    /**
     * Initialize Smart-ID signing
     *
     * Creates the User BDOC container and initiates signing with Smart-ID
     *
     * @param {string} voteId Vote ID
     * @param {string} userId User ID
     * @param {Object[]} voteOptions Array of selected vote options
     * @param {string} pid Personal identification code
     * @param {string} countryCode Country code
     * @param {Object} transaction Sequelize Transaction
     *
     * @return {Promise<Object>} Sign init response
     *
     * @private
     */
    const _signInitSmartId = async function (voteId, userId, voteOptions, signingTime, pid, countryCode, certificate, transaction, documentNumber = null) {
        if (!smartId) throw new Error('Smart-ID service is not configured');
        const { hash, signableHash, signatureId } = await _prepareSigningContainer(voteId, userId, voteOptions, signingTime, certificate, 'base64', transaction);
        const personalInfo = await require('smart-id-rest/dist/validator').getCertUserData(certificate);
        const response = await _startSmartIdSigning(pid, countryCode, signableHash, documentNumber);
        response.signatureId = signatureId;
        response.personalInfo = personalInfo;
        response.hash = hash;

        return response;
    };

    const _resolveOcspTimemarkUrl = function (certOcspUrl, configuredTimemarkUrl) {
        if (!certOcspUrl || typeof certOcspUrl !== 'string') {
            return { primaryUrl: configuredTimemarkUrl, fallbackUrl: null };
        }
        let certParsed;
        let configuredParsed;
        try {
            certParsed = new URL(certOcspUrl);
        } catch {
            return { primaryUrl: configuredTimemarkUrl, fallbackUrl: null };
        }
        if (certParsed.protocol !== 'http:' && certParsed.protocol !== 'https:') {
            return { primaryUrl: configuredTimemarkUrl, fallbackUrl: null };
        }
        try {
            configuredParsed = configuredTimemarkUrl ? new URL(configuredTimemarkUrl) : null;
        } catch {
            configuredParsed = null;
        }
        const certHost = certParsed.hostname.toLowerCase();
        const configuredHost = configuredParsed ? configuredParsed.hostname.toLowerCase() : '';
        // Use the certificate's own AIA OCSP URL when it belongs to a different trust provider (e.g. Zetes eidpki.ee vs SK sk.ee)
        if (configuredHost && configuredHost.endsWith('.sk.ee') && !certHost.endsWith('.sk.ee')) {
            return { primaryUrl: certOcspUrl, fallbackUrl: null };
        }
        return {
            primaryUrl: configuredTimemarkUrl || certOcspUrl,
            fallbackUrl: configuredTimemarkUrl && certOcspUrl !== configuredTimemarkUrl ? certOcspUrl : null
        };
    };

    const _validateOcspResponseStatus = function (ocspRes) {
        const certStatus = ocspRes && ocspRes.certificates && ocspRes.certificates[0] && ocspRes.certificates[0].status;
        if (certStatus !== 'good') {
            const err = new Error('Certificate OCSP status is not good: ' + (certStatus || 'unknown'));
            err.name = 'ValidationError';
            throw err;
        }
        return ocspRes;
    };

    const _getOcspResponse = async function (xades) {
        const certOcspUrl = xades.certificate && xades.certificate.ocspUrl;
        const { primaryUrl, fallbackUrl } = _resolveOcspTimemarkUrl(certOcspUrl, config.services.signature.timemarkUrl);
        const primaryHades = primaryUrl === config.services.signature.timemarkUrl
            ? hades
            : hades.with({ timemarkUrl: primaryUrl });
        try {
            const ocspRes = await primaryHades.timemark(xades);
            const certStatus = ocspRes && ocspRes.certificates && ocspRes.certificates[0] && ocspRes.certificates[0].status;
            if (certStatus === 'unknown' && fallbackUrl) {
                const fallbackRes = await hades.with({ timemarkUrl: fallbackUrl }).timemark(xades);
                return _validateOcspResponseStatus(fallbackRes);
            }
            return _validateOcspResponseStatus(ocspRes);
        } catch (err) {
            if (fallbackUrl && err.name !== 'ValidationError') {
                logger.warn('Primary timemarkUrl OCSP failed, falling back to certificate AIA ocspUrl', fallbackUrl, err.message);
                const fallbackRes = await hades.with({ timemarkUrl: fallbackUrl }).timemark(xades);
                return _validateOcspResponseStatus(fallbackRes);
            }
            throw err;
        }
    };

    const _handleSigningResult = async function (voteId, userId, voteOptions, signatureId, signature, hash) {
        try {
            const signatureData = await Signature
                .findOne({
                    where: {
                        id: signatureId
                    }
                });

            if (!signatureData) {
                throw new Error(`Signature data not found for ID: ${signatureId}`);
            }

            const xades = Xades.parse(signatureData.data);
            const signatureBuffer = Buffer.from(signature, 'base64');
            const isValidSignature = certTrust.verifyDataSignature(
                xades.certificate.toBuffer(),
                Buffer.from(xades.signable, 'utf8'),
                signatureBuffer,
                xades.signableHashAlgorithm || 'sha256'
            );
            if (!isValidSignature) {
                const err = new Error('Invalid vote signature.');
                err.name = 'ValidationError';
                throw err;
            }
            xades.setSignature(signatureBuffer);
            const [timestamp, ocspResponse, container] = await Promise.all([
                hades.timestamp(xades),
                _getOcspResponse(xades),
                _getUserContainer(voteId, userId, voteOptions, hash)
            ]);
            xades.setTimestamp(timestamp);
            xades.setOcspResponse(ocspResponse);

            const signedDocData = await new Promise(function (resolve, reject) {
                const chunks = [];
                container.addSignature(xades);
                const streamData = container.toStream();

                streamData.on('data', function (data) {
                    chunks.push(data);
                });

                streamData.on('error', reject);

                streamData.on('end', function () {
                    const buff = Buffer.concat(chunks);
                    return resolve(buff);
                });

                container.end();
            });

            return {
                signedDocData
            };
        } catch (error) {
            logger.error('Error in _handleSigningResult:', error);
            throw error;
        }
    };

    const _getSmartIdSignedDoc = async function (sessionId, signatureId, voteId, userId, voteOptions, hash, timeoutMs) {
        try {
            if (!smartId) throw new Error('Smart-ID service is not configured');
            const signResult = await smartId.statusSign(sessionId, timeoutMs);
            if (signResult && signResult.signature) {
                return _handleSigningResult(voteId, userId, voteOptions, signatureId, signResult.signature.value, hash);
            }
            if (signResult && signResult.state === 'RUNNING') {
                return { status: 'RUNNING' };
            }

            logger.error(signResult);
            return Promise.reject(signResult);
        } catch (error) {
            logger.error(error);
            throw error;
        }
    };

    const _getMobileIdSignedDoc = async function (sessionId, signatureId, voteId, userId, voteOptions, hash, timeoutMs) {
        try {
            if (!mobileId) throw new Error('Mobile-ID service is not configured');
            const signResult = await mobileId.statusSign(sessionId, timeoutMs);
            if (signResult && signResult.signature) {
                return _handleSigningResult(voteId, userId, voteOptions, signatureId, signResult.signature.value, hash);
            }
            if (signResult && signResult.state === 'RUNNING') {
                return { status: 'RUNNING' };
            }

            logger.error(signResult);
            return Promise.reject(signResult);
        } catch (error) {
            logger.error(error);
            throw error;
        }
    };

    const _signUserBdoc = function (voteId, userId, voteOptions, signatureId, signatureValue, hash) {
        return _handleSigningResult(voteId, userId, voteOptions, signatureId, signatureValue, hash);
    };

    const _generateFinalCSV = async function (voteId, type, finalContainer) {
        let fromSql;
        const connectionManager = db.connectionManager;
        const connection = await connectionManager.getConnection();

        switch (type) {
            case 'bdoc':
                fromSql = `SELECT
                    o."timestamp",
                    o."PID",
                    o."fullName",
                    array_agg(o."optionValue") AS "optionValues"
                    FROM (
                        SELECT
                            v."createdAt" as "timestamp",
                            uc."connectionUserId" as "PID",
                            (uc."connectionData"::json->>'firstName') || ' ' || (uc."connectionData"::json->>'lastName') as "fullName",
                            vo.value as "optionValue"
                        FROM votes v
                        JOIN "UserConnections" uc ON (uc."userId" = v."userId" AND uc."connectionId" = 'esteid')
                        JOIN "VoteOptions" vo ON (vo."id" = v."optionId")
                        ORDER BY v."createdAt" DESC
                    ) o
                    GROUP BY o."timestamp", o."PID", o."fullName"`;
                break;
            case 'zip':
                fromSql = `SELECT
                    o."timestamp",
                    o."userId",
                    o.name,
                    array_agg(o."optionValue") AS "optionValues"
                    FROM (
                        SELECT
                            v."createdAt" as "timestamp",
                            v."userId",
                            u.name,
                            vo.value as "optionValue"
                            FROM votes v
                            JOIN "Users" u ON (u.id = v."userId")
                            JOIN "VoteOptions" vo ON (vo."id" = v."optionId")
                        ORDER BY v."createdAt" DESC
                    ) o
                    GROUP BY o."timestamp", o."userId", o.name`;
                break;
        }

        const query = new QueryStream(
            `WITH
            vote_groups("voteId", "userId", "optionGroupId", "updatedAt") AS (
                SELECT DISTINCT ON (vl."userId") vl."voteId", vl."userId", vli."optionGroupId", vl."updatedAt"
                FROM (
                    SELECT DISTINCT ON (vl."userId", MAX(vl."updatedAt"))
                    vl."userId",
                    vl."voteId",
                    MAX(vl."updatedAt") as "updatedAt"
                    FROM "VoteLists" vl
                    WHERE vl."voteId" = $1
                    AND vl."deletedAt" IS NULL
                    GROUP BY
                        vl."userId",
                        vl."voteId"
                    ORDER BY MAX(vl."updatedAt") DESC
                ) vl
                JOIN "VoteLists" vli
                    ON vli."userId" = vl."userId"
                    AND vl."voteId" = vli."voteId"
                    AND vli."updatedAt" = vl."updatedAt"
                LEFT JOIN "UserConnections" uc
                ON uc."userId" = vl."userId"
                AND uc."connectionId" = 'esteid'
                WHERE vl."voteId" = $1
                    AND vl."userId" NOT IN
                    (
                    SELECT DISTINCT
                            uc."connectedUser"
                            FROM (
                                SELECT
                                    vl."userId",
                                    vl."updatedAt"
                                FROM "VoteLists" vl
                                WHERE vl."voteId" = $1
                                AND vl."deletedAt" IS NULL
                                ORDER BY vl."updatedAt" DESC
                            ) vl
                            JOIN (
                                SELECT DISTINCT ON (uc."userId")
                                    uc."userId",
                                    uci."userId" as "connectedUser",
                                    uc."connectionId", uc."connectionUserId"
                                FROM "UserConnections" uc
                                JOIN "UserConnections" uci
                                    ON uc."connectionId" = uci."connectionId"
                                    AND uc."connectionUserId" = uci."connectionUserId"
                                    AND uc."userId" <> uci."userId"
                            ) uc ON uc."userId" = vl."userId"
                            JOIN (
                                SELECT
                                    vl."userId",
                                    vl."updatedAt"
                                FROM "VoteLists" vl
                                WHERE vl."voteId" = $1
                                AND vl."deletedAt" IS NULL
                                ORDER BY vl."updatedAt" DESC
                            ) vli
                            ON uc."connectedUser" = vli."userId"
                            AND vli."updatedAt" < vl."updatedAt"
                    )
            ),
            votes("voteId", "userId", "optionId", "optionGroupId") AS (
                SELECT
                    vl."voteId",
                    vl."userId",
                    vl."optionId",
                    vl."optionGroupId",
                    vl."createdAt"
                FROM "VoteLists" vl
                JOIN vote_groups vg ON (vl."voteId" = vg."voteId" AND vl."userId" = vg."userId" AND vl."optionGroupId" = vg."optionGroupId")
                WHERE vl."voteId" = $1
            )
                ${fromSql}
            ;`,
            [voteId]
        );

        const stream = connection.query(query);

        const csvStream = fastCsv.format({
            headers: true,
            rowDelimiter: '\r\n'
        });

        finalContainer.append(csvStream, {
            name: VOTE_RESULTS_FILE.name,
            mimeType: VOTE_RESULTS_FILE.mimeType
        });

        stream.on('data', function (voteResult) {
            voteResult.optionFileName = [];

            for (const optionValue of voteResult.optionValues) {
                voteResult.optionFileName.push(_getVoteOptionFileName({ value: optionValue }));

            }

            csvStream.write(util.sanitizeCsvRow(voteResult));
        });

        stream.on('error', function (err) {
            logger.error('_generateFinalContainer', 'Generating vote CSV FAILED', err);

            csvStream.end();
            connectionManager.releaseConnection(connection);
        });

        stream.on('end', function () {
            logger.debug('_generateFinalContainer', 'Generating vote CSV succeeded');

            csvStream.end();
            connectionManager.releaseConnection(connection);
        });
    };

    const _generateResultGraphPDF = async function (voteId, finalContainer) {
        let sql = `
            WITH
            RECURSIVE delegations("voteId", "toUserId", "byUserId", depth) AS (
                SELECT
                        "voteId",
                        "toUserId",
                        "byUserId",
                            1
                        FROM "VoteDelegations" vd
                        WHERE vd."voteId" = :voteId
                            AND vd."deletedAt" IS NULL

                        UNION ALL

                        SELECT
                            vd."voteId",
                            vd."toUserId",
                            dc."byUserId",
                            dc.depth+1
                        FROM delegations dc, "VoteDelegations" vd
                        WHERE vd."byUserId" = dc."toUserId"
                            AND vd."voteId" = dc."voteId"
                            AND vd."deletedAt" IS NULL
                    ),
                    indirect_delegations("voteId", "toUserId", "byUserId", depth) AS (
                        SELECT DISTINCT ON("byUserId")
                            "voteId",
                            "toUserId",
                            "byUserId",
                            depth
                        FROM delegations
                        ORDER BY "byUserId", depth DESC
                    ),
                    vote_groups("voteId", "userId", "optionGroupId", "updatedAt") AS (
                        SELECT DISTINCT ON (vl."userId") vl."voteId", vl."userId", vli."optionGroupId", vl."updatedAt"
                        FROM (
                            SELECT DISTINCT ON (vl."userHash", MAX(vl."updatedAt"))
                            vl."userId",
                            vl."voteId",
                            MAX(vl."updatedAt") as "updatedAt"
                            FROM "VoteLists" vl
                            WHERE vl."voteId" = :voteId
                            AND vl."deletedAt" IS NULL
                            GROUP BY vl."userHash", vl."userId", vl."voteId"
                            ORDER BY MAX(vl."updatedAt") DESC
                        ) vl
                        JOIN "VoteLists" vli
                        ON
                            vli."userId" = vl."userId"
                            AND vl."voteId" = vli."voteId"
                            AND vli."updatedAt" = vl."updatedAt"
                        WHERE vl."voteId" = :voteId
                    ),
                    votes("voteId", "userId", "optionId", "optionGroupId") AS (
                        SELECT
                            vl."voteId",
                            vl."userId",
                            vl."optionId",
                            vl."optionGroupId"
                        FROM "VoteLists" vl
                        JOIN vote_groups vg ON (vl."voteId" = vg."voteId" AND vl."optionGroupId" = vg."optionGroupId")
                        JOIN "Votes" v ON v.id = vl."voteId"
                        WHERE v."authType"='${Vote.AUTH_TYPES.soft}' AND vl."voteId" = :voteId
                        UNION ALL
                        SELECT
                            vl."voteId",
                            vl."userId",
                            vl."optionId",
                            vl."optionGroupId"
                        FROM "VoteLists" vl
                        JOIN vote_groups vg ON (vl."voteId" = vg."voteId" AND vl."optionGroupId" = vg."optionGroupId")
                        JOIN "Votes" v ON v.id = vl."voteId"
                        WHERE v."authType"='${Vote.AUTH_TYPES.hard}' AND vl."voteId" = :voteId
                        AND vl."userId" IN (
                            SELECT "userId" FROM (
                                SELECT DISTINCT ON (vl."userHash")
                                vl."userId",
                                vl."userHash",
                                MAX(vl."updatedAt")
                                FROM "VoteLists" vl
                                WHERE vl."voteId" = :voteId
                                GROUP BY vl."userId", vl."userHash", vl."updatedAt" ORDER BY vl."userHash", vl."updatedAt" DESC
                            ) vu
                        )
                    ),
                    votes_with_delegations("voteId", "userId", "optionId", "optionGroupId", "byUserId", depth) AS (
                        SELECT
                            v."voteId",
                            v."userId",
                            v."optionId",
                            v."optionGroupId",
                            id."byUserId",
                            id."depth"
                        FROM votes v
                        LEFT JOIN indirect_delegations id ON (v."userId" = id."toUserId")
                        WHERE v."userId" NOT IN (SELECT "byUserId" FROM indirect_delegations WHERE "voteId"=v."voteId")
                    )

                SELECT
                    COALESCE(SUM(v."voteCount"), 0) as "voteCount",
                    v."optionId",
                    vo."value"
                FROM "VoteOptions" vo
                LEFT JOIN (
                    SELECT
                        COUNT(v."optionId") + 1 as "voteCount",
                        v."optionId",
                        v."optionGroupId",
                        v."voteId"
                    FROM votes_with_delegations v
                    WHERE v.depth IS NOT NULL
                    GROUP BY v."optionId", v."optionGroupId", v."voteId"

                    UNION ALL

                    SELECT
                        COUNT(v."optionId") as "voteCount",
                        v."optionId",
                        v."optionGroupId",
                        v."voteId"
                    FROM votes_with_delegations v
                    WHERE v.depth IS NULL
                    GROUP BY v."optionId", v."optionGroupId", v."voteId"
                ) v
                ON (v."optionId" = vo."id")
                WHERE vo."voteId" = :voteId
                GROUP BY v."optionId", v."voteId", vo."value"
        ;`;

        const voteResult = await db.query(
            sql,
            {
                replacements: {
                    voteId: voteId
                },
                type: db.QueryTypes.SELECT,
                raw: true
            }
        );
        const topic = await db.query(
            `SELECT
                t.title
            FROM "Topics" t
            JOIN "TopicVotes" tv ON t.id = tv."topicId"
            WHERE tv."voteId" = :voteId
            ;`,
            {
                replacements: {
                    voteId: voteId
                },
                type: db.QueryTypes.SELECT,
                raw: true
            }
        );

        const vote = await Vote.findOne({
            where: {
                id: voteId
            },
            attribute: ['description']
        });
        return new Promise(function (resolve) {
            let rows = '';
            let totalVotes = 0;
            let winner;
            voteResult.forEach(function (row) {
                row.voteCount = parseInt(row.voteCount);
                if (!winner || row.voteCount > winner) {
                    winner = row.voteCount
                }

                totalVotes += row.voteCount;
            });

            voteResult.forEach(function (row) {
                let activeClass = '';
                if (row.voteCount === winner) {
                    activeClass = 'active';
                }
                const percentage = ((row.voteCount / totalVotes) * 100);

                const numericPercentage = Number(percentage);
                const safePercentage = Number.isFinite(numericPercentage) ? numericPercentage : 0;
                const safeVoteCount = Number(row.voteCount) || 0;

                rows += `
                <div class="graph_item">
                    <div class="graph_bar ${activeClass}" style="width: ${safePercentage}%;" >
                    </div>
                    <div class="grap_item_info">
                        <span class="bold">${safeVoteCount}</span>
                        <span>•</span>
                        <span>${util.escapeHtml(String(row.value || ''))}</span>
                    </div>
                </div>
                `;
            })

            let finalData = '';
            let title = vote.description;

            if (!title) {
                title = topic[0].title;
            }
            const mufileStream = mu
                .compileAndRender(VOTE_RESULTS_GRAPH_FILE.template, { rows: rows, title: title })

            mufileStream
                .on('data', function (data) {
                    finalData += data.toString();
                });

            mufileStream
                .on('end', async function () {
                    finalContainer.append(finalData, {
                        name: VOTE_RESULTS_GRAPH_FILE.name,
                        mimeType: VOTE_RESULTS_GRAPH_FILE.mimeType
                    });

                    return resolve();
                });
        });
    }

    const _generateFinalContainer = async function (topicId, voteId, type, include, wrap) {
        const voteFileDir = _getVoteFileDir(topicId, voteId, include);
        const finalContainerPath = `${voteFileDir}/final.${type}`;
        const finalZipPath = `${voteFileDir}/final.7z`;

        let finalContainerFileStream; // File write stream
        let finalContainer;

        const finalContainerDownloadPath = wrap ? finalZipPath : finalContainerPath;
        try {
            /*Delete all vote files related to the voteId*/
            await VoteContainerFile.destroy({
                where: {
                    voteId: voteId,
                    hash: { [Op.ne]: null }
                },
                force: true
            });
            await fs.accessAsync(finalContainerDownloadPath, fs.R_OK);
            logger.info('_generateFinalContainer', 'Cache hit for final BDOC file', finalContainerDownloadPath);

            return fs.createReadStream(finalContainerDownloadPath);
        } catch (err) {
            logger.debug(err);
            try {
                logger.info('_generateFinalContainer', 'Cache miss for final BDOC file', finalContainerDownloadPath);
                await fsExtra.mkdirsAsync(voteFileDir);

                finalContainerFileStream = fs.createWriteStream(finalContainerPath);
                finalContainer = new Bdoc(finalContainerFileStream);

                logger.debug('_generateFinalContainer', 'Vote file dir created', voteFileDir);

                const voteContainerFiles = await VoteContainerFile.findAll({
                    where: {
                        voteId: voteId,
                        fileName: { [Op.ne]: SIGNATURE_FILE.name }
                    }
                });

                voteContainerFiles.forEach(function (voteContainerFile) {
                    const fileName = voteContainerFile.fileName;
                    const mimeType = voteContainerFile.mimeType;
                    const content = voteContainerFile.content;

                    logger.debug('_generateFinalContainer', 'Adding file to final BDOC', fileName, mimeType, content.length);

                    return finalContainer.append(content, {
                        name: fileName,
                        mimeType: mimeType
                    });
                });

                if (type === 'bdoc') {
                    logger.debug('_generateFinalContainer', 'Adding User votes to final BDOC');

                    logger.debug('_generateFinalContainer', 'Run query stream for User vote containers');

                    const connectionManager = db.connectionManager;
                    const connection = await connectionManager.getConnection();
                    let released = false;
                    const release = () => {
                        if (!released) {
                            released = true;
                            connectionManager.releaseConnection(connection);
                        }
                    };

                    try {
                        await new Promise(function (resolve, reject) {
                            const query = new QueryStream(`
                                SELECT
                                    container,
                                    "PID"
                                FROM "VoteUserContainers"
                                WHERE "voteId" = $1
                                ORDER BY "updatedAt" DESC
                                ;`,
                                [voteId]
                            );
                            const stream = connection.query(query);

                            stream.on('data', function (data) {
                                logger.debug('_generateFinalContainer', 'Add data', data.container.length);

                                const pid = data.PID;
                                const userbdocContainer = data.container;

                                finalContainer.append(userbdocContainer, {
                                    name: USER_BDOC_FILE.name.replace(':pid', pid),
                                    mimeType: USER_BDOC_FILE.mimeType
                                });
                            });

                            finalContainerFileStream.on('error', function (err) {
                                logger.error('_generateFinalContainer', 'Adding files to final BDOC FAILED', err);
                                release();

                                return reject(err);
                            });

                            stream.on('error', function (err) {
                                release();

                                logger.error('_generateFinalContainer', 'Reading PG query stream failed', err);

                                return reject(err);
                            });

                            stream.on('end', function () {
                                release();

                                logger.debug('_generateFinalContainer', 'Adding files to final BDOC ENDED');

                                return resolve();
                            });
                        });
                    } finally {
                        release();
                    }
                }

                logger.debug('_generateFinalContainer', 'Generating vote CSV');

                if (type !== 'bdoc' || (include && include.indexOf('csv') > -1)) {
                    await _generateFinalCSV(voteId, type, finalContainer);
                    await _generateResultGraphPDF(voteId, finalContainer);

                    finalContainer.finalize();
                } else {
                    finalContainer.finalize();
                }

                await util.streamToPromise(finalContainerFileStream);
                let docPath = finalContainerPath;

                if (wrap) {
                    logger.debug('_generateFinalContainer', 'Wrapping final BDOC');

                    // Wrap the BDOC in 7Zip
                    await util.streamToPromise(SevenZip.add(finalZipPath, [finalContainerPath]));
                    logger.debug('_generateFinalContainer', 'Wrapping final BDOC succeeded', finalZipPath);
                    docPath = finalZipPath;
                } else {
                    logger.debug('_generateFinalContainer', 'Not wrapping final BDOC', finalContainerPath);
                }

                logger.debug('_generateFinalContainer', 'Final BDOC generated successfully', docPath);

                return fs.createReadStream(docPath);
            } catch (err) {
                logger.error('Failed to generate final BDOC', err);

                // Clean up zip file that was created as it may be corrupted, best effort removing the file
                await Promise.all([
                    fsExtra.remove(finalContainerPath).catch(() => {}),
                    fsExtra.remove(finalZipPath).catch(() => {})
                ]);

                throw err;
            }
        }
    };

    /**
     * Get the final BDOC container
     *
     * @param {string} topicId Topic ID
     * @param {string} voteId Vote ID
     * @param {boolean} [wrap=false] Wrap in 7zip archive
     *
     * @return {Promise<Stream.Readable>} Final BDOC file stream
     *
     * @private
     */
    const _getFinalBdoc = function (topicId, voteId, include, wrap) {
        return _generateFinalContainer(topicId, voteId, 'bdoc', include, wrap);
    };

    /**
     * Get the final zip container
     *
     * @param {string} topicId Topic ID
     * @param {string} voteId Vote ID
     *
     * @return {Promise<Stream.Readable>} Final zip file stream
     *
     * @private
     */

    const _getFinalZip = function (topicId, voteId) {
        return _generateFinalContainer(topicId, voteId, 'zip');
    };

    /**
     * Delete the generated final BDOC container from the disk.
     *
     * @param {string} topicId Topic ID
     * @param {string} voteId Vote ID
     *
     * @return {Promise} Deletion result
     *
     * @private
     */
    const _deleteFinalBdoc = async function (topicId, voteId) {
        const voteFileDir = _getVoteFileDir(topicId, voteId);
        const voteFileDirCsv = _getVoteFileDir(topicId, voteFileDir, ['csv']);
        [voteFileDir, voteFileDirCsv].forEach(async (dir) => {
            const finalBdocPath = dir + '/final.bdoc';

            try {
                await fs.statAsync(finalBdocPath);
                await fs.unlinkAsync(finalBdocPath);
            } catch (e) {
                logger.log(e.message);
            }
        });

    };

    return {
        ensureVoteBaseFiles: _ensureVoteBaseFiles,
        prepareSigningContainer: _prepareSigningContainer,
        getUserContainer: _getUserContainer,
        getSmartIdCertificate: _getSmartIdCertificate,
        startSmartIdSigning: _startSmartIdSigning,
        startMobileIdSigning: _startMobileIdSigning,
        cleanupPreparedSigning: _cleanupPreparedSigning,
        signInitIdCard: _signInitIdCard,
        signInitSmartId: _signInitSmartId,
        signInitMobile: _signInitMobile,
        signUserBdoc: _signUserBdoc,
        getSmartIdSignedDoc: _getSmartIdSignedDoc,
        getMobileIdSignedDoc: _getMobileIdSignedDoc,
        getFinalBdoc: _getFinalBdoc,
        getFinalZip: _getFinalZip,
        deleteFinalBdoc: _deleteFinalBdoc,
        createVoteFiles: _createVoteFiles,
        resolveOcspTimemarkUrl: _resolveOcspTimemarkUrl,
        validateOcspResponseStatus: _validateOcspResponseStatus
    };
};
