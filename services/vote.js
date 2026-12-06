'use strict';

const DomainError = require('../src/shared/utils/DomainError');

module.exports = function (app) {
    const cosActivities = app.get('cosActivities');
    const cosSignature = app.get('cosSignature');
    const logger = app.get('logger');
    const config = app.get('config');
    const cryptoLib = app.get('cryptoLib');
    const crypto = app.get('crypto');
    const smartId = app.get('eid')?.smartId || app.get('smartId');
    const mobileId = app.get('eid')?.mobileId || app.get('mobileId');
    const certTrust = app.get('eid')?.certTrust || app.get('certTrust');
    const jwt = app.get('jwt');
    const cosJwt = app.get('cosJwt');
    const urlLib = app.get('urlLib');
    const util = app.get('util');
    const emailLib = app.get('email');
    const moment = app.get('moment') || require('moment');

    const getAuthHelpers = () => app.get('authHelpers');
    const models = app.get('models');
    const db = models.sequelize;
    const Topic = models.Topic;
    const Vote = models.Vote;
    const VoteOption = models.VoteOption;
    const VoteUserContainer = models.VoteUserContainer;
    const UserConnection = models.UserConnection;
    const VoteList = models.VoteList;
    const VoteDelegation = models.VoteDelegation;
    const TopicMemberUser = models.TopicMemberUser;
    const { injectReplacements } = require('sequelize/lib/utils/sql');
    const Op = db.Sequelize.Op;
    const User = models.User;
    const topicService = () => app.get('topicService');
    const getAccessService = () => app.get('accessService') || app.get('permissionsService');
    const TopicVote = models.TopicVote;
    const cosEtherpad = app.get('cosEtherpad');
    const sanitizeFilename = app.get('sanitizeFilename');

    const createDataHash = (dataToHash) => {
        const hmac = crypto.createHmac('sha256', config.encryption.salt);

        hmac.update(dataToHash);

        return hmac.digest('hex');
    };

    const _checkAuthenticatedUser = async function (userId, personalInfo, transaction) {
        const userConnections = await UserConnection.findAll({
            where: {
                connectionId: {
                    [Op.in]: [
                        UserConnection.CONNECTION_IDS.esteid,
                        UserConnection.CONNECTION_IDS.smartid
                    ]
                },
                userId: userId
            },
            order: [['updatedAt', 'DESC']],
            transaction
        });

        for (const userConnection of userConnections) {
            let personId = personalInfo.pid;
            let connectionUserId = userConnection.connectionUserId;
            if (personId && personId.indexOf('PNO') > -1) {
                personId = personId.replace(/^PNO[A-Z]{2}-/, '');
            }
            const country = (personalInfo.country || personalInfo.countryCode);
            const idPattern = `PNO${country}-${personId}`;
            if (connectionUserId && connectionUserId.indexOf('PNO') > -1) {
                connectionUserId = connectionUserId.replace(/^PNO[A-Z]{2}-/, '');
            }
            if (!userConnection.connectionData || (userConnection.connectionData.country || userConnection.connectionData.countryCode)) {
                if (userConnection.connectionUserId !== idPattern) {
                    throw new Error('User account already connected to another PID.');
                }
            }
            const conCountry = (userConnection.connectionData && (userConnection.connectionData.country || userConnection.connectionData.countryCode)) || country;
            const connectionUserPattern = `PNO${conCountry}-${connectionUserId}`;
            if (connectionUserPattern !== idPattern) {
                throw new Error('User account already connected to another PID.');
            }
        }

        return userConnections;
    };

    const _extractCachedSmartIdDocumentNumber = function (userConnections, pid, countryCode) {
        const normalizedPid = String(pid || '').replace(/^PNO[A-Z]{2}-/, '');
        const normalizedCountry = String(countryCode || '').toUpperCase();
        if (!normalizedPid || !normalizedCountry || !Array.isArray(userConnections) || !userConnections.length) {
            return null;
        }
        const expectedPrefix = `PNO${normalizedCountry}-${normalizedPid}-`;
        const ordered = [
            ...userConnections.filter((uc) => uc.connectionId === UserConnection.CONNECTION_IDS.smartid),
            ...userConnections.filter((uc) => uc.connectionId !== UserConnection.CONNECTION_IDS.smartid)
        ];
        for (const uc of ordered) {
            const docNum = uc?.connectionData?.documentNumber;
            if (typeof docNum === 'string' && docNum.startsWith(expectedPrefix)) {
                return docNum;
            }
        }
        return null;
    };

    const _findCachedSmartIdDocumentNumber = async function (userId, pid, countryCode, existingConnections) {
        if (Array.isArray(existingConnections)) {
            return _extractCachedSmartIdDocumentNumber(existingConnections, pid, countryCode);
        }
        if (!userId) {
            const normalizedPid = String(pid || '').replace(/^PNO[A-Z]{2}-/, '');
            const normalizedCountry = String(countryCode || '').toUpperCase();
            if (!normalizedPid || !normalizedCountry) {
                return null;
            }
            const conns = await UserConnection.findAll({
                where: {
                    connectionId: {
                        [Op.in]: [
                            UserConnection.CONNECTION_IDS.smartid,
                            UserConnection.CONNECTION_IDS.esteid
                        ]
                    },
                    connectionUserId: {
                        [Op.in]: [`PNO${normalizedCountry}-${normalizedPid}`, normalizedPid]
                    }
                },
                order: [['updatedAt', 'DESC']]
            });
            return _extractCachedSmartIdDocumentNumber(conns, normalizedPid, normalizedCountry);
        }
        return null;
    };

    const handleTopicVoteHard = async function (vote, { topicId, userId: initialUserId, certificate, pid, phoneNumber, countryCode, activityContext }) {
        try {
            const flowStartMs = Date.now();
            const voteId = vote.id;
            let userId = initialUserId || null;

            let personalInfo;
            let signingMethod;
            let cachedDocumentNumber = null;

            if (!certificate && !(pid && (phoneNumber || countryCode))) {
                throw DomainError.badRequest('Vote with hard authentication requires users certificate when signing with ID card OR phoneNumber+pid when signing with mID', 9);
            }

            if (pid && countryCode) {
                signingMethod = Vote.SIGNING_METHODS.smartId;
                if (!smartId) {
                    throw new Error('Smart-ID service is not configured');
                }
                const authUserConnections = userId ? await _checkAuthenticatedUser(userId, { pid, countryCode }) : null;
                cachedDocumentNumber = await _findCachedSmartIdDocumentNumber(userId, pid, countryCode, authUserConnections);
            } else if (certificate) {
                signingMethod = Vote.SIGNING_METHODS.idCard;
            } else {
                signingMethod = Vote.SIGNING_METHODS.mid;
                if (!mobileId) {
                    throw new Error('Mobile-ID service is not configured');
                }
            }

            let baseFilesMs = 0;
            let baseContainerFiles = null;
            if (signingMethod !== Vote.SIGNING_METHODS.idCard) {
                const baseFilesStartMs = Date.now();
                // Ensure and commit all base vote container files (document.docx, __metainfo.html, option files) BEFORE any e-ID call
                baseContainerFiles = await db.transaction(function (t) {
                    return cosSignature.ensureVoteBaseFiles(vote, vote.VoteOptions, t);
                });
                baseFilesMs = Date.now() - baseFilesStartMs;
            }

            const certStartMs = Date.now();
            let certificateInfo;
            let smartIdcertificate;
            let smartIdCertResult = null;
            let smartIdDocumentNumber = null;
            let mobileIdCertificate;
            const signingTime = new Date();
            let certFormat = 'base64';
            if (signingMethod === Vote.SIGNING_METHODS.smartId) {
                smartIdCertResult = await cosSignature.getSmartIdCertificate(pid, countryCode, cachedDocumentNumber);
                smartIdcertificate = smartIdCertResult?.certificate;
                smartIdDocumentNumber = smartIdCertResult?.documentNumber || null;
                if (typeof smartIdcertificate !== 'string' || !smartIdcertificate.trim()) {
                    const endResult = smartIdCertResult?.sessionData?.result?.endResult || smartIdCertResult?.sessionData?.state;
                    if (endResult === 'USER_REFUSED' || endResult === 'TIMEOUT') {
                        throw DomainError.badRequest('User has cancelled the signing process', 10);
                    }
                    throw new Error('Smart-ID certificate retrieval failed');
                }
                certificateInfo = {
                    certificate: smartIdcertificate,
                    format: 'pem'
                };
            } else if (signingMethod === Vote.SIGNING_METHODS.idCard) {
                const issuers = config.services?.signature?.certificates?.issuers || config.services?.mobileId?.issuers || config.services?.smartId?.issuers;
                await require('mobiil-id-rest/dist/validator').validateCert(certificate, issuers, 'hex');
                certTrust.verifyCertificateChain(certificate, 'hex');
                certificateInfo = {
                    certificate: certificate,
                    format: 'der'
                };
                certFormat = 'hex';
            } else {
                mobileIdCertificate = await mobileId.getUserCertificate(pid, phoneNumber);

                if (mobileIdCertificate.data && mobileIdCertificate.data.result === 'NOT_FOUND') {
                    throw DomainError.notFound();
                }
                certificateInfo = {
                    certificate: mobileIdCertificate,
                    format: 'pem'
                };
            }
            const certMs = Date.now() - certStartMs;

            if (signingMethod === Vote.SIGNING_METHODS.smartId) {
                personalInfo = await require('smart-id-rest/dist/validator').getCertUserData(certificateInfo.certificate);
                if (smartIdDocumentNumber) {
                    personalInfo.documentNumber = smartIdDocumentNumber;
                }
            } else {
                personalInfo = await require('mobiil-id-rest/dist/validator').getCertUserData(certificateInfo.certificate, certFormat);
                if (signingMethod === Vote.SIGNING_METHODS.mid) {
                    personalInfo.phoneNumber = phoneNumber;
                }
            }

            const prepareStartMs = Date.now();
            let signInitResponse;
            let prepared;
            await db.transaction(async function (t) { // Commit all user, VoteContainerFile (hääl.docx), and Signature rows BEFORE triggering external signing
                // Authenticated User
                if (userId) {
                    await _checkAuthenticatedUser(userId, personalInfo, t);
                } else { // Un-authenticated User, find or create one.
                    const user = (await getAuthHelpers().getUserByPersonalId(personalInfo, UserConnection.CONNECTION_IDS.esteid, activityContext, t))[0];
                    userId = user.id;
                }

                if (signingMethod === Vote.SIGNING_METHODS.idCard) {
                    signInitResponse = await cosSignature.signInitIdCard(voteId, userId, vote.VoteOptions, signingTime, certificate, t);
                } else {
                    const certValue = signingMethod === Vote.SIGNING_METHODS.smartId ? smartIdcertificate : mobileIdCertificate;
                    prepared = await cosSignature.prepareSigningContainer(
                        voteId,
                        userId,
                        vote.VoteOptions,
                        signingTime,
                        certValue,
                        'base64',
                        t,
                        { vote, baseContainerFiles }
                    );
                }
            });
            const prepareMs = Date.now() - prepareStartMs;

            const signStartMsBeg = Date.now();
            if (signingMethod === Vote.SIGNING_METHODS.smartId) {
                try {
                    signInitResponse = await cosSignature.startSmartIdSigning(pid, countryCode, prepared.signableHash, smartIdDocumentNumber);
                } catch (err) {
                    await cosSignature.cleanupPreparedSigning(voteId, prepared.signatureId, prepared.hash);
                    throw err;
                }
                const signStartMs = Date.now() - signStartMsBeg;
                signInitResponse.signatureId = prepared.signatureId;
                signInitResponse.personalInfo = personalInfo;
                signInitResponse.hash = prepared.hash;
                logger.info('Smart-ID vote signing initialized', {
                    voteId,
                    usedCachedDocumentNumber: Boolean(smartIdCertResult?.usedCachedDocumentNumber),
                    usedDocumentEndpoint: Boolean(signInitResponse?.usedDocumentEndpoint),
                    baseFilesMs,
                    certMs,
                    prepareMs,
                    signStartMs,
                    totalMs: Date.now() - flowStartMs
                });
            } else if (signingMethod === Vote.SIGNING_METHODS.mid) {
                try {
                    signInitResponse = await cosSignature.startMobileIdSigning(pid, personalInfo.phoneNumber, prepared.signableHash);
                } catch (err) {
                    await cosSignature.cleanupPreparedSigning(voteId, prepared.signatureId, prepared.hash);
                    throw err;
                }
                signInitResponse.signatureId = prepared.signatureId;
                signInitResponse.personalInfo = personalInfo;
                signInitResponse.hash = prepared.hash;
            }

            const sessionData = {
                voteOptions: vote.VoteOptions,
                signingTime: signingTime,
                signingMethod,
                userId: userId, // Required for un-authenticated signing.
                topicId: topicId,
                voteId: voteId // saves one run of "handleTopicVotePreconditions" in the /sign
            };

            if (signInitResponse.sessionId) {
                sessionData.sessionId = signInitResponse.sessionId;
                sessionData.hash = signInitResponse.hash;
                sessionData.personalInfo = signInitResponse.personalInfo;
                sessionData.signatureId = signInitResponse.signatureId;
            } else {
                switch (signInitResponse.statusCode) {
                    case 0:
                        // Common to MID and ID-card signing
                        sessionData.personalInfo = personalInfo;
                        sessionData.hash = signInitResponse.hash;
                        sessionData.signableHash = signInitResponse.signableHash;
                        sessionData.signatureId = signInitResponse.signatureId;
                        break;
                    case 101:
                        if (prepared) await cosSignature.cleanupPreparedSigning(voteId, prepared.signatureId, prepared.hash);
                        throw DomainError.badRequest('Invalid input parameters.', 20);
                    case 301:
                        if (prepared) await cosSignature.cleanupPreparedSigning(voteId, prepared.signatureId, prepared.hash);
                        throw DomainError.badRequest('User is not a Mobile-ID client. Please double check phone number and/or id code.', 21);
                    case 302:
                        if (prepared) await cosSignature.cleanupPreparedSigning(voteId, prepared.signatureId, prepared.hash);
                        throw DomainError.badRequest('User certificates are revoked or suspended.', 22);
                    case 303:
                        if (prepared) await cosSignature.cleanupPreparedSigning(voteId, prepared.signatureId, prepared.hash);
                        throw DomainError.badRequest('User certificate is not activated.', 23);
                    case 304:
                        if (prepared) await cosSignature.cleanupPreparedSigning(voteId, prepared.signatureId, prepared.hash);
                        throw DomainError.badRequest('User certificate is suspended.', 24);
                    case 305:
                        if (prepared) await cosSignature.cleanupPreparedSigning(voteId, prepared.signatureId, prepared.hash);
                        throw DomainError.badRequest('User certificate is expired.', 25);
                    default:
                        if (prepared) await cosSignature.cleanupPreparedSigning(voteId, prepared.signatureId, prepared.hash);
                        logger.error('Unhandled DDS status code', signInitResponse.statusCode);
                        throw DomainError.internal();
                }
            }

            // Send JWT with state and expect it back in /sign /status - https://trello.com/c/ZDN2WomW/287-bug-id-card-signing-does-not-work-for-some-users
            // Wrapping sessionDataEncrypted in object, otherwise jwt.sign "expiresIn" will not work - https://github.com/auth0/node-jsonwebtoken/issues/166
            const sessionDataEncrypted = { sessionDataEncrypted: cryptoLib.encrypt(config.session.secret, sessionData) };
            const token = jwt.sign(sessionDataEncrypted, config.session.privateKey, {
                expiresIn: '5m',
                algorithm: config.session.algorithm
            });

            if (signingMethod === Vote.SIGNING_METHODS.idCard) {
                return {
                    statusCode: 1,
                    data: {
                        signedInfoDigest: signInitResponse.signableHash,
                        signedInfoHashType: cryptoLib.getHashType(signInitResponse.signableHash),
                        token: token
                    }
                };
            }

            return {
                statusCode: 1,
                data: {
                    challengeID: signInitResponse.challengeID,
                    token: token
                }
            };
        } catch (error) {
            if (error.isDomainError) {
                throw error;
            }
            switch (error.message) {
                case 'Personal ID already connected to another user account.':
                    throw DomainError.badRequest(error.message, 30);
                case 'User account already connected to another PID.':
                    throw DomainError.badRequest(error.message, 31);
                case 'Invalid signature':
                case 'Invalid vote signature.':
                    throw DomainError.badRequest(error.message, 32);
                case 'Invalid certificate issuer':
                case 'Certificate issuer is not trusted.':
                case 'Certificate is not valid for client authentication.':
                    throw DomainError.badRequest(error.message, 33);
                case 'Certificate not active':
                    throw DomainError.badRequest(error.message, 34);
                case 'phoneNumber must contain of + and numbers(8-30)':
                    throw DomainError.badRequest(error.message, 21);
                case 'nationalIdentityNumber must contain of 11 digits':
                    throw DomainError.badRequest(error.message, 22);
                case 'Bad Request':
                    throw DomainError.badRequest();
                case 'Not Found':
                    throw DomainError.notFound();
                default:
                    logger.error('handleTopicVoteHard unhandled error', error);
                    throw DomainError.badRequest('Bad Request');
            }
        }
    };

    const topicDownloadBdocFinal = async function ({ topicId, voteId, include, accept, userId, activityContext }) {
        const topic = await Topic
            .findOne({
                where: {
                    id: topicId
                },
                include: [
                    {
                        model: Vote,
                        where: {
                            id: voteId,
                            authType: Vote.AUTH_TYPES.hard
                        }
                    }
                ]
            });

        if (!topic || !topic.Votes || !topic.Votes.length) {
            throw DomainError.notFound();
        }
        const vote = topic.Votes[0];

        // TODO: Once we implement the the "endDate>now -> followUp" we can remove Topic.STATUSES.voting check
        if ((vote.endsAt && vote.endsAt.getTime() > new Date().getTime() && topic.status === Topic.STATUSES.voting) || topic.status === Topic.STATUSES.voting) {
            throw DomainError.badRequest('The Vote has not ended.');
        }

        await cosActivities
            .downloadFinalContainerActivity({
                voteId,
                topicId
            }, {
                type: 'User',
                id: userId || '',
                ip: activityContext?.ip
            },
                activityContext ? (activityContext.method + ' ' + activityContext.path) : ''
            );

        if (accept === 'application/x-7z-compressed') {
            return {
                stream: await cosSignature.getFinalBdoc(topicId, voteId, include, true),
                filename: 'final.7z',
                contentType: 'application/x-7z-compressed'
            };
        }

        return {
            stream: await cosSignature.getFinalBdoc(topicId, voteId, include),
            filename: 'final.bdoc',
            contentType: 'application/vnd.etsi.asic-e+zip'
        };
    };

    /**
     * Download final vote Zip container
     */

    const topicDownloadZipFinal = async function ({ topicId, voteId }) {
        const topic = await Topic.findOne({
            where: {
                id: topicId
            },
            include: [
                {
                    model: Vote,
                    where: {
                        id: voteId,
                        authType: Vote.AUTH_TYPES.soft
                    }
                }
            ]
        });

        if (!topic || !topic.Votes || !topic.Votes.length) {
            throw DomainError.notFound();
        }
        const vote = topic.Votes[0];

        // TODO: Once we implement the the "endDate>now -> followUp" we can remove Topic.STATUSES.voting check
        if ((vote.endsAt && vote.endsAt.getTime() > new Date().getTime() && topic.status === Topic.STATUSES.voting) || topic.status === Topic.STATUSES.voting) {
            throw DomainError.badRequest('The Vote has not ended.');
        }

        return {
            stream: await cosSignature.getFinalZip(topicId, voteId, true),
            filename: 'final.zip',
            contentType: 'application/zip'
        };
    };


    const handleHardVotingFinalization = async (isAuthenticated, ip, userId, topicId, voteId, idSignFlowData, context, transaction) => {
        // Store vote options
        const voteOptions = idSignFlowData.voteOptions;
        const optionGroupId = util.randomString(8);

        let connectionUserId = idSignFlowData.personalInfo.pid;
        if (connectionUserId.indexOf('PNO') === -1) {
            const country = (idSignFlowData.personalInfo.country || idSignFlowData.personalInfo.countryCode);
            connectionUserId = `PNO${country}-${connectionUserId}`;
        }

        const userHash = createDataHash(voteId + connectionUserId);

        voteOptions.forEach((o) => {
            o.voteId = voteId;
            o.userId = userId;
            o.optionGroupId = optionGroupId;
            o.optionId = o.optionId || o.id;
            o.userHash = userHash;
        });

        // Authenticated User signing, check the user connection
        if (isAuthenticated) {
            await _checkAuthenticatedUser(userId, idSignFlowData.personalInfo, transaction);
        }

        await handleVoteLists(ip, userId, topicId, voteId, voteOptions, context, transaction);

        await UserConnection.upsert(
            {
                userId: userId,
                connectionId: UserConnection.CONNECTION_IDS.esteid,
                connectionUserId,
                connectionData: idSignFlowData.personalInfo
            },
            {
                transaction: transaction
            }
        );
    };

    const handleTopicVoteSign = async function ({ topicId, voteId, token, signatureValue, authenticatedUserId, activityContext }) {
        if (!token) {
            logger.warn('Missing required parameter "token"', activityContext?.ip, activityContext?.path);

            throw DomainError.badRequest('Missing required parameter "token"');
        }

        if (!signatureValue) {
            throw DomainError.badRequest('Missing signature', 1);
        }

        let tokenData;
        let idSignFlowData;

        try {
            tokenData = jwt.verify(token, config.session.publicKey, { algorithms: [config.session.algorithm] });
            idSignFlowData = cryptoLib.decrypt(config.session.secret, tokenData.sessionDataEncrypted);
        } catch (err) {
            if (err.name === 'TokenExpiredError') {
                logger.info('loginCheck - JWT token has expired', activityContext?.method, activityContext?.path, err);

                throw DomainError.unauthorised('JWT token has expired');
            } else {
                logger.warn('loginCheck - JWT error', activityContext?.method, activityContext?.path, err.message);

                throw DomainError.unauthorised('Invalid JWT token');
            }
        }

        if (!idSignFlowData || voteId !== idSignFlowData.voteId || (idSignFlowData.topicId && topicId !== idSignFlowData.topicId)) {
            logger.warn('Invalid token provider for vote.', voteId, idSignFlowData?.voteId, topicId, idSignFlowData?.topicId);

            throw DomainError.badRequest('Invalid token for the vote');
        }

        if (authenticatedUserId && idSignFlowData.userId && authenticatedUserId !== idSignFlowData.userId) {
            throw DomainError.forbidden('Invalid token for user');
        }

        const tv = await TopicVote.findOne({ where: { topicId: topicId, voteId: voteId } });
        if (!tv) {
            throw DomainError.notFound();
        }

        const userId = authenticatedUserId || idSignFlowData.userId; // Auth has User in session, but un-authenticated in idSignFlowData
        const activityContextStr = activityContext ? (activityContext.method + ' ' + activityContext.path) : '';

        try {
            const voteOptions = idSignFlowData.voteOptions;
            const optionIds = voteOptions.map(function (elem) {
                return elem.optionId;
            });

            const voteOptionsResult = await VoteOption.findAll({
                where: {
                    id: optionIds,
                    voteId: voteId
                }
            });
            const signedDocument = await cosSignature.signUserBdoc(
                idSignFlowData.voteId,
                idSignFlowData.userId,
                voteOptionsResult,
                idSignFlowData.signatureId,
                Buffer.from(signatureValue, 'hex').toString('base64'),
                idSignFlowData.hash
            );

            let connectionUserId = idSignFlowData.personalInfo.pid;

            if (connectionUserId.indexOf('PNO') === -1) {
                const country = (idSignFlowData.personalInfo.country || idSignFlowData.personalInfo.countryCode);
                connectionUserId = `PNO${country}-${connectionUserId}`;
            }

            await db.transaction(async function (t) {
                await handleHardVotingFinalization(Boolean(authenticatedUserId), activityContext?.ip, userId, topicId, voteId, idSignFlowData, activityContextStr, t);

                await VoteUserContainer.destroy({
                    where: {
                        voteId,
                        PID: connectionUserId
                    },
                    force: true,
                    transaction: t
                });

                await topicService().addUserAsMember(idSignFlowData.userId, topicId, t);

                await VoteUserContainer.upsert(
                    {
                        userId: userId,
                        voteId: voteId,
                        container: signedDocument.signedDocData,
                        PID: connectionUserId
                    },
                    {
                        transaction: t
                    }
                );
            });

            return {
                bdocUri: getBdocURL({
                    userId: userId,
                    topicId: topicId,
                    voteId: voteId,
                    type: 'user'
                })
            };
        } catch (e) {
            if (e.isDomainError) {
                throw e;
            }
            if (e.name === 'ValidationError') {
                throw DomainError.badRequest(e.message, 32);
            }
            switch (e.message) {
                case 'Personal ID already connected to another user account.':
                    throw DomainError.badRequest(e.message, 30);
                case 'User account already connected to another PID.':
                    throw DomainError.badRequest(e.message, 31);
            }
            throw e;
        }
    };

    const handleTopicVoteStatus = async function ({ topicId, voteId, token, timeoutMs = 5000, authenticatedUserId, activityContext }) {
        if (!token) {
            logger.warn('Missing required parameter "token"', activityContext?.ip, activityContext?.path);

            throw DomainError.badRequest('Missing required parameter "token"');
        }

        let tokenData;
        let idSignFlowData;
        try {
            tokenData = jwt.verify(token, config.session.publicKey, { algorithms: [config.session.algorithm] });
            idSignFlowData = cryptoLib.decrypt(config.session.secret, tokenData.sessionDataEncrypted);
        } catch (err) {
            if (err.name === 'TokenExpiredError') {
                logger.info('loginCheck - JWT token has expired', activityContext?.method, activityContext?.path, err);

                throw DomainError.unauthorised('JWT token has expired');
            } else {
                logger.warn('loginCheck - JWT error', activityContext?.method, activityContext?.path, err.message);

                throw DomainError.unauthorised('Invalid JWT token');
            }
        }

        if (!idSignFlowData || voteId !== idSignFlowData.voteId || (idSignFlowData.topicId && topicId !== idSignFlowData.topicId)) {
            logger.warn('Invalid token provider for vote status.', voteId, idSignFlowData?.voteId, topicId, idSignFlowData?.topicId);

            throw DomainError.badRequest('Invalid token for the vote');
        }

        if (authenticatedUserId && idSignFlowData.userId && authenticatedUserId !== idSignFlowData.userId) {
            throw DomainError.forbidden('Invalid token for user');
        }

        const tv = await TopicVote.findOne({ where: { topicId: topicId, voteId: voteId } });
        if (!tv) {
            throw DomainError.notFound();
        }

        const userId = authenticatedUserId || idSignFlowData.userId;
        const activityContextStr = activityContext ? (activityContext.method + ' ' + activityContext.path) : '';
        try {
            const statusStartMs = Date.now();
            let signedDocInfo;
            if (idSignFlowData.signingMethod === Vote.SIGNING_METHODS.smartId) {
                signedDocInfo = await cosSignature.getSmartIdSignedDoc(idSignFlowData.sessionId, idSignFlowData.signatureId, idSignFlowData.voteId, idSignFlowData.userId, idSignFlowData.voteOptions, idSignFlowData.hash, timeoutMs);
            } else {
                signedDocInfo = await cosSignature.getMobileIdSignedDoc(idSignFlowData.sessionId, idSignFlowData.signatureId, idSignFlowData.voteId, idSignFlowData.userId, idSignFlowData.voteOptions, idSignFlowData.hash, timeoutMs);
            }

            if (signedDocInfo && signedDocInfo.status === 'RUNNING') {
                return {
                    status: 'RUNNING',
                    isClosed: false,
                    message: 'Signing in progress',
                    statusCode: 1
                };
            }

            const signDocMs = Date.now() - statusStartMs;
            const dbCommitStartMs = Date.now();
            await db.transaction(async function (t) {
                await handleHardVotingFinalization(Boolean(authenticatedUserId), activityContext?.ip, userId, topicId, voteId, idSignFlowData, activityContextStr, t);
                let connectionUserId = idSignFlowData.personalInfo.pid;

                if (connectionUserId.indexOf('PNO') === -1) {
                    const country = (idSignFlowData.personalInfo.country || idSignFlowData.personalInfo.countryCode);
                    connectionUserId = `PNO${country}-${connectionUserId}`;
                }

                await VoteUserContainer.destroy({
                    where: {
                        voteId,
                        PID: connectionUserId
                    },
                    force: true,
                    transaction: t
                });

                await VoteUserContainer.upsert(
                    {
                        userId: userId,
                        voteId: voteId,
                        container: signedDocInfo.signedDocData,
                        PID: connectionUserId
                    },
                    {
                        transaction: t,
                        logging: false
                    }
                );

                if (!authenticatedUserId) {
                    // When starting signing with Mobile-ID we have no full name, thus we need to fetch and update
                    await User
                        .update(
                            {
                                name: db.fn('initcap', idSignFlowData.personalInfo.firstName + ' ' + idSignFlowData.personalInfo.lastName)
                            },
                            {
                                where: {
                                    id: userId,
                                    name: null
                                },
                                limit: 1, // SAFETY
                                transaction: t
                            }
                        );
                }
            });
            const dbCommitMs = Date.now() - dbCommitStartMs;

            logger.info('Vote signing completed', {
                voteId,
                signingMethod: idSignFlowData.signingMethod,
                signDocMs,
                dbCommitMs,
                totalMs: Date.now() - statusStartMs
            });

            const isClosed = await _handleVoteAutoCloseConditions(voteId, topicId, userId);
            const data = {
                bdocUri: getBdocURL({
                    userId: userId,
                    topicId: topicId,
                    voteId: voteId,
                    type: 'user'
                })
            };
            if (isClosed) {
                return {
                    status: 'COMPLETED',
                    isClosed: true,
                    message: 'Signing has been completed and vote is now closed',
                    statusCode: 2,
                    data
                };
            }

            return {
                status: 'COMPLETED',
                isClosed: false,
                message: 'Signing has been completed',
                statusCode: 2,
                data
            };
        } catch (err) {
            if (err.isDomainError) {
                throw err;
            }
            if (err.name === 'ValidationError') {
                throw DomainError.badRequest(err.message, 32);
            }
            let statusCode;
            if (err.result && err.result.endResult) {
                statusCode = err.result.endResult;
            } else if (err.result && !err.result.endResult) {
                statusCode = err.result;
            } else {
                statusCode = err.state;
            }
            switch (err.message) {
                case 'Personal ID already connected to another user account.':
                    throw DomainError.badRequest(err.message, 30);
                case 'User account already connected to another PID.':
                    throw DomainError.badRequest(err.message, 31);
            }
            switch (statusCode) {
                case 'RUNNING':
                    return {
                        status: 'RUNNING',
                        isClosed: false,
                        message: 'Signing in progress',
                        statusCode: 1
                    };
                case 'USER_CANCELLED':
                    throw DomainError.badRequest('User has cancelled the signing process', 10);
                case 'USER_REFUSED':
                    throw DomainError.badRequest('User has cancelled the signing process', 10);
                case 'SIGNATURE_HASH_MISMATCH':
                    throw DomainError.badRequest('Signature is not valid', 12);
                case 'NOT_MID_CLIENT':
                    throw DomainError.badRequest('Mobile-ID functionality of the phone is not yet ready', 13);
                case 'PHONE_ABSENT':
                    throw DomainError.badRequest('Delivery of the message was not successful, mobile phone is probably switched off or out of coverage;', 14);
                case 'DELIVERY_ERROR':
                    throw DomainError.badRequest('Other error when sending message (phone is incapable of receiving the message, error in messaging server etc.)', 15);
                case 'SIM_ERROR':
                    throw DomainError.badRequest('SIM application error.', 16);
                case 'TIMEOUT':
                    logger.error('There was a timeout, i.e. end user did not confirm or refuse the operation within maximum time frame allowed (can change, around two minutes).', statusCode);
                    throw DomainError.badRequest('There was a timeout, i.e. end user did not confirm or refuse the operation within maximum time frame allowed (can change, around two minutes).', 10);
                default:
                    logger.error('Unknown status code when trying to sign with mobile', statusCode, err);
                    throw err;
            }
        }
    };


    const handleTopicVoteSoft = async function (vote, { topicId, userId, options, activityContext }) {
        const voteId = vote.id;
        const rawOptions = Array.isArray(options) ? options : [];
        const voteOptions = [...new Map(rawOptions.map(item =>
            [item['optionId'], item])).values()];
        const activityContextStr = activityContext ? (activityContext.method + ' ' + activityContext.path) : '';

        await db
            .transaction(async function (t) {
                // Store vote options
                await topicService().addUserAsMember(userId, topicId, t);

                const optionGroupId = util.randomString(8);

                voteOptions.forEach((o) => {
                    o.voteId = voteId;
                    o.userId = userId;
                    o.optionGroupId = optionGroupId;
                });

                await handleVoteLists(activityContext?.ip, userId, topicId, voteId, voteOptions, activityContextStr, t);
            });

        const isClosed = await _handleVoteAutoCloseConditions(voteId, topicId, userId);

        return { isClosed };
    };

    const handleTopicVotePreconditions = async function ({ topicId, voteId, options }) {
        const rawOptions = Array.isArray(options) ? options : [];
        const voteOptions = [...new Map(rawOptions.map(item =>
            [item['optionId'], item])).values()];
        let isSingelOption = false;
        let normalizedOptions = voteOptions;

        const vote = await Vote
            .findOne({
                where: { id: voteId },
                include: [
                    {
                        model: Topic,
                        where: { id: topicId }
                    },
                    {
                        model: VoteOption,
                        where: { id: voteOptions.map(o => o.optionId) },
                        required: false
                    }
                ]
            });

        if (!vote) {
            throw DomainError.notFound();
        }

        if (vote.endsAt && new Date() > vote.endsAt) {
            throw DomainError.badRequest('The Vote has ended.');
        }

        if (!vote.VoteOptions.length) {
            throw DomainError.badRequest('Invalid option');
        }
        const singleOptions = vote.VoteOptions.filter((option) => {
            const optVal = option.value.toLowerCase();

            return optVal === 'neutral' || optVal === 'veto';
        });
        if (singleOptions.length) {
            for (let i = 0; i < voteOptions.length; i++) {
                const isOption = singleOptions.find(opt => opt.id === voteOptions[i].optionId);

                if (isOption) {
                    isSingelOption = true;
                    normalizedOptions = [{ optionId: isOption.id }];
                }
            }
        }

        if (!isSingelOption && (!voteOptions || !Array.isArray(voteOptions) || voteOptions.length > vote.maxChoices || voteOptions.length < vote.minChoices)) {
            throw DomainError.badRequest('The options must be an array of minimum :minChoices and maximum :maxChoices options.'
                .replace(':minChoices', vote.minChoices)
                .replace(':maxChoices', vote.maxChoices));
        }

        return {
            vote,
            options: normalizedOptions
        };
    };

    const _handleVoteAutoCloseConditions = async (voteId, topicId, userId) => {
        const vote = await Vote
            .findOne({
                where: { id: voteId },
                include: [
                    {
                        model: Topic,
                        where: { id: topicId }
                    }
                ]
            });

        if (vote.autoClose) {
            const promises = vote.autoClose.map(async (condition) => {
                if (condition.enabled && condition.value === Vote.AUTO_CLOSE.allMembersVoted) {
                    const topicMembers = await topicService().getAllTopicMembers(topicId, userId, false);
                    const voteResults = await getVoteResults(voteId, userId);
                    if (voteResults.length && topicMembers.users.count === voteResults[0].votersCount) {
                        vote.endsAt = (new Date()).toISOString();
                        await vote.save();

                        return true;
                    }
                }
            });
            const isClosed = await Promise.all(promises);

            return isClosed.includes(true);
        } else {
            return false;
        }
    };

    const handleVoteLists = async (ip, userId, topicId, voteId, voteOptions, context, transaction) => {
        await VoteList.destroy({
            where: {
                voteId,
                userId
            },
            force: true,
            transaction: transaction
        });
        const voteListPromise = VoteList.bulkCreate(
            voteOptions,
            {
                fields: ['optionId', 'voteId', 'userId', 'optionGroupId', 'userHash'],
                transaction: transaction
            });
        const topicPromise = Topic.findOne({
            where: {
                id: topicId
            },
            transaction: transaction
        });
        const [voteList, topic] = await Promise.all([voteListPromise, topicPromise]);
        const vl = [];
        let tc = JSON.parse(JSON.stringify(topic.dataValues));
        tc.description = null;
        tc = Topic.build(tc);

        voteList.forEach(function (el, key) {
            delete el.dataValues.optionId;
            delete el.dataValues.optionGroupId;
            el = VoteList.build(el.dataValues);
            vl[key] = el;
        });
        const actor = {
            type: 'User',
            ip: ip
        };
        if (userId) {
            actor.id = userId;
        }
        const activityPromise = cosActivities.createActivity(vl, tc, actor, context, transaction);

        // Delete delegation if you are voting - TODO: why is this here? You cannot delegate when authType === 'hard'
        const destroyDelegation = VoteDelegation
            .destroy({
                where: {
                    voteId: voteId,
                    byUserId: userId
                },
                force: true,
                transaction: transaction
            });
        await Promise.all([activityPromise, destroyDelegation]);
    };

    const getBdocURL = function (params) {
        const userId = params.userId;
        const topicId = params.topicId;
        const voteId = params.voteId;
        const type = params.type;

        let path;
        const tokenPayload = {};
        const tokenOptions = {
            expiresIn: '1d'
        };

        if (type === 'user') {
            path = '/api/users/self/topics/:topicId/votes/:voteId/downloads/bdocs/user';
        }

        if (type === 'final') {
            path = '/api/users/self/topics/:topicId/votes/:voteId/downloads/bdocs/final';
        }

        if (type === 'goverment') {
            tokenOptions.expiresIn = '30d';
            path = '/api/topics/:topicId/votes/:voteId/downloads/bdocs/final';
        }

        if (userId) {
            tokenPayload.userId = userId;
        }

        path = path
            .replace(':topicId', topicId)
            .replace(':voteId', voteId);

        const urlOptions = {
            token: cosJwt.getTokenRestrictedUse(tokenPayload, 'GET ' + path, tokenOptions)
        };

        if (type === 'goverment') {
            urlOptions.accept = 'application/x-7z-compressed';
        }

        return urlLib.getApi(path, null, urlOptions);
    };

    const getZipURL = function (params) {
        const userId = params.userId;
        const topicId = params.topicId;
        const voteId = params.voteId;
        const type = params.type;

        let path;
        const tokenPayload = {};
        const tokenOptions = {
            expiresIn: '1d'
        };

        if (type === 'final') {
            path = '/api/users/self/topics/:topicId/votes/:voteId/downloads/zip/final';
        }
        if (userId) {
            tokenPayload.userId = userId;
        }

        path = path
            .replace(':topicId', topicId)
            .replace(':voteId', voteId);

        const urlOptions = {
            token: cosJwt.getTokenRestrictedUse(tokenPayload, 'GET ' + path, tokenOptions)
        };

        urlOptions.accept = 'application/x-7z-compressed';

        return urlLib.getApi(path, null, urlOptions);
    };

    const getVoteResults = async function (voteId, userId) {
        let includeVoted = '';
        if (userId) {
            includeVoted = ',(SELECT true FROM votes WHERE "userId" = :userId AND "optionId" = v."optionId") as "selected" ';
        }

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
                        SELECT DISTINCT ON (vl."userId")
                            vl."voteId",
                            vl."userId",
                            vl."optionGroupId",
                            vl."updatedAt"
                        FROM "VoteLists" vl
                        WHERE vl."voteId" = :voteId
                        AND vl."deletedAt" IS NULL
                        ORDER BY vl."userId", vl."updatedAt" DESC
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
                    SUM(v."voteCount") as "voteCount",
                    v."optionId",
                    v."voteId",
                    (SELECT vc.count + vd.count + dt.count
                        FROM (
                            SELECT COUNT (*) FROM (
                                SELECT DISTINCT ON ("userId")
                                     "userId"
                                FROM votes_with_delegations
                                WHERE "byUserId" IS NULL
                            ) nd
                        ) vc
                        JOIN (
                            SELECT COUNT(*) FROM (
                                SELECT "byUserId" FROM votes_with_delegations WHERE "byUserId" IS NOT NULL GROUP BY "byUserId"
                                ) d
                        ) vd ON vd."count" = vd."count"
                        JOIN (
                        SELECT COUNT(*) FROM (
                            SELECT vl."userId" FROM "VoteLists" vl JOIN votes_with_delegations vd ON vd."userId" = vl."userId" WHERE vd."byUserId" IS NOT NULL GROUP BY vl."userId"
                            ) dt
                        ) dt ON dt."count" = dt."count"
                    ) AS "votersCount",
                    vo."value"
                    ${includeVoted}
                FROM (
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
                LEFT JOIN "VoteOptions" vo ON (v."optionId" = vo."id")
                GROUP BY v."optionId", v."voteId", vo."value"
        ;`;

        return db
            .query(sql,
                {
                    replacements: {
                        voteId: voteId,
                        userId: userId
                    },
                    type: db.QueryTypes.SELECT,
                    raw: true
                }
            );
    };

    const getAllVotesResults = async (userId) => {
        const { join, where } = getAccessService().buildUserTopicAccessFilter('t', userId);
        let select = '';
        if (userId) {
            select = injectReplacements(', (SELECT true FROM pg_temp.votes(v."voteId") WHERE "userId" = :userId AND "optionId" = v."optionId") as "selected" ', db.dialect, { userId });
        }
        const query = `
                        CREATE OR REPLACE FUNCTION pg_temp.delegations(uuid)
                            RETURNS TABLE("voteId" uuid, "toUserId" uuid, "byUserId" uuid, depth INT)
                                AS $$
                                    WITH  RECURSIVE q ("voteId", "toUserId", "byUserId", depth)
                                        AS
                                            (
                                            SELECT
                                                vd."voteId",
                                                vd."toUserId",
                                                vd."byUserId",
                                                1
                                            FROM "VoteDelegations" vd
                                            WHERE vd."voteId" = $1
                                              AND vd."deletedAt" IS NULL
                                            UNION ALL
                                            SELECT
                                                vd."voteId",
                                                vd."toUserId",
                                                dc."byUserId",
                                                dc.depth+1
                                            FROM q dc, "VoteDelegations" vd
                                            WHERE vd."byUserId" = dc."toUserId"
                                              AND vd."voteId" = dc."voteId"
                                              AND vd."deletedAt" IS NULL
                                            )
                            SELECT * FROM q; $$
                        LANGUAGE SQL;
                        CREATE OR REPLACE FUNCTION pg_temp.indirect_delegations(uuid)
                            RETURNS TABLE("voteId" uuid, "toUserId" uuid, "byUserId" uuid, depth int)
                                AS $$
                                    SELECT DISTINCT ON("byUserId")
                                        "voteId",
                                        "toUserId",
                                        "byUserId",
                                        depth
                                    FROM pg_temp.delegations($1)
                                    ORDER BY "byUserId", depth DESC; $$
                            LANGUAGE SQL;
                        CREATE OR REPLACE FUNCTION pg_temp.vote_groups(uuid)
                            RETURNS TABLE ("voteId" uuid, "userId" uuid, "optionGroupId" character varying , "updatedAt" timestamp with time zone)
                            AS $$
                            SELECT DISTINCT ON (vl."userId")
                                vl."voteId",
                                vl."userId",
                                vl."optionGroupId",
                                vl."updatedAt"
                            FROM "VoteLists" vl
                            WHERE vl."voteId" = $1
                                AND vl."deletedAt" IS NULL
                            ORDER BY vl."userId", vl."updatedAt" DESC
                              ; $$
                            LANGUAGE SQL;
                        CREATE OR REPLACE FUNCTION pg_temp.votes(uuid)
                            RETURNS TABLE ("voteId" uuid, "userId" uuid, "optionId" uuid, "optionGroupId" character varying)
                            AS $$
                                SELECT
                                    vl."voteId",
                                    vl."userId",
                                    vl."optionId",
                                    vl."optionGroupId"
                                FROM "VoteLists" vl
                                JOIN pg_temp.vote_groups($1) vg ON (vl."voteId" = vg."voteId" AND vl."optionGroupId" = vg."optionGroupId")
                                JOIN "Votes" vo ON vo.id = vl."voteId"
                                WHERE vo."authType"='${Vote.AUTH_TYPES.soft}' AND vl."voteId" = $1
                                UNION ALL
                                SELECT
                                    vl."voteId",
                                    vl."userId",
                                    vl."optionId",
                                    vl."optionGroupId"
                                FROM "VoteLists" vl
                                JOIN pg_temp.vote_groups($1) vg ON (vl."voteId" = vg."voteId" AND vl."optionGroupId" = vg."optionGroupId")
                                JOIN "Votes" vo ON vo.id = vl."voteId"
                                WHERE vo."authType"='${Vote.AUTH_TYPES.hard}' AND vl."voteId" = $1
                                AND vl."userId" IN (
                                    SELECT "userId" FROM (
                                        SELECT DISTINCT ON (vl."userHash")
                                        vl."userId",
                                        vl."userHash",
                                        MAX(vl."updatedAt")
                                        FROM "VoteLists" vl
                                        WHERE vl."voteId" = $1
                                        GROUP BY vl."userId", vl."userHash", vl."updatedAt" ORDER BY vl."userHash", vl."updatedAt" DESC
                                    ) vu
                                )
                                $$
                            LANGUAGE SQL;
                        CREATE OR REPLACE FUNCTION pg_temp.votes_with_delegations(uuid)
                            RETURNS TABLE ("voteId" uuid, "userId" uuid, "optionId" uuid, "optionGroupId" varchar(8), depth int)
                            AS $$
                                SELECT
                                    v."voteId",
                                    v."userId",
                                    v."optionId",
                                    v."optionGroupId",
                                    id."depth"
                                FROM pg_temp.votes($1) v
                                LEFT JOIN pg_temp.indirect_delegations($1) id ON (v."userId" = id."toUserId")
                                WHERE v."userId" NOT IN (SELECT "byUserId" FROM pg_temp.indirect_delegations($1) WHERE "voteId"=v."voteId");
                                $$
                            LANGUAGE SQL;
                        CREATE OR REPLACE FUNCTION pg_temp.get_vote_results (uuid)
                            RETURNS TABLE ("voteCount" bigint, "optionId" uuid, "optionGroupId" varchar(8), "voteId" uuid)
                            AS $$
                                SELECT
                                    COUNT(v."optionId") + 1 as "voteCount",
                                    v."optionId",
                                    v."optionGroupId",
                                    v."voteId"
                                FROM pg_temp.votes_with_delegations($1) v
                                WHERE v.depth IS NOT NULL
                                GROUP BY v."optionId", v."optionGroupId", v."voteId"

                                UNION ALL

                                SELECT
                                    COUNT(v."optionId") as "voteCount",
                                    v."optionId",
                                    v."optionGroupId",
                                    v."voteId"
                                FROM pg_temp.votes_with_delegations($1) v
                                WHERE v.depth IS NULL
                                GROUP BY v."optionId", v."optionGroupId", v."voteId"; $$
                            LANGUAGE SQL;
                        CREATE OR REPLACE FUNCTION pg_temp.get_voters_count (uuid)
                            RETURNS TABLE ("votersCount" bigint)
                            AS $$
                                SELECT COUNT(*) as "votersCount" FROM
                                (
                                    SELECT "userId" FROM (
                                        SELECT DISTINCT ON (vl."userHash")
                                        vl."userId",
                                        vl."userHash",
                                        MAX(vl."updatedAt")
                                        FROM "VoteLists" vl
                                        WHERE vl."voteId" = $1
                                        GROUP BY vl."userId", vl."userHash", vl."updatedAt" ORDER BY vl."userHash", vl."updatedAt" DESC
                                    ) vu
                                ) c
                             $$
                            LANGUAGE SQL;

                        SELECT
                            SUM(v."voteCount") as "voteCount",
                            vc."votersCount",
                            v."optionId",
                            v."voteId",
                            vo."value",
                            vo."ideaId"
                            ${select}
                        FROM "Topics" t
                        LEFT JOIN "TopicVotes" tv
                            ON tv."topicId" = t.id AND tv."deletedAt" IS NULL
                        LEFT JOIN pg_temp.get_vote_results(tv."voteId") v ON v."voteId" = tv."voteId"
                        LEFT JOIN "VoteOptions" vo ON v."optionId" = vo.id
                        LEFT JOIN pg_temp.get_voters_count(tv."voteId") vc ON vc."votersCount" = vc."votersCount"
                        ${join}
                        WHERE  t."deletedAt" IS NULL
                        AND v."optionId" IS NOT NULL
                        AND v."voteId" IS NOT NULL
                        AND vo."value" IS NOT NULL
                        ${where}
                        GROUP BY v."optionId", v."voteId", vo."value", vo."ideaId", vc."votersCount"
                    ;`;

        return db
            .query(
                query,
                {
                    type: db.QueryTypes.SELECT,
                    raw: true
                }
            );
    };

    const createTopicVote = async function (topicId, userId, voteData, voteOptions, activityContext) {
        if (!voteOptions || !Array.isArray(voteOptions) || voteOptions.length < 2) {
            const err = new Error('At least 2 vote options are required');
            err.code = 1;
            err.validationError = true;
            throw err;
        }

        const authType = voteData.authType || Vote.AUTH_TYPES.soft;
        const delegationIsAllowed = voteData.delegationIsAllowed || false;

        // We cannot allow too similar options, otherwise the options are not distinguishable in the signed file
        if (authType === Vote.AUTH_TYPES.hard) {
            const voteOptionValues = voteOptions.map(o => sanitizeFilename(o.value).toLowerCase());

            const uniqueValues = voteOptionValues.filter((value, index, array) => {
                return array.indexOf(value) === index;
            });
            if (uniqueValues.length !== voteOptions.length) {
                const err = new Error('Vote options are too similar');
                err.code = 2;
                err.validationError = true;
                throw err;
            }

            const reservedPrefix = VoteOption.RESERVED_PREFIX;
            uniqueValues.forEach(function (value) {
                if (value.substr(0, 2) === reservedPrefix) {
                    const err = new Error('Vote option not allowed due to usage of reserved prefix "' + reservedPrefix + '"');
                    err.code = 4;
                    err.validationError = true;
                    throw err;
                }
            });
        }

        if (authType === Vote.AUTH_TYPES.hard && delegationIsAllowed) {
            const err = new Error('Delegation is not allowed for authType "' + authType + '"');
            err.code = 3;
            err.validationError = true;
            throw err;
        }

        const vote = Vote.build({
            minChoices: voteData.minChoices || 1,
            maxChoices: voteData.maxChoices || 1,
            delegationIsAllowed: voteData.delegationIsAllowed || false,
            endsAt: voteData.endsAt,
            description: voteData.description,
            type: voteData.type || Vote.TYPES.regular,
            authType: authType,
            autoClose: voteData.autoClose,
            reminderTime: voteData.reminderTime
        });

        const topic = await Topic.findOne({
            where: {
                id: topicId
            }
        });

        if (!topic) {
            const err = new Error('Topic not found');
            err.status = 404;
            throw err;
        }

        try {
            const syncedTopic = await cosEtherpad.syncTopicWithPad(topic.id);
            if (syncedTopic && cosEtherpad.hasVisibleHtmlContent(syncedTopic.description)) {
                topic.description = syncedTopic.description;
            }
        } catch (err) {
            logger.warn('Failed to sync topic with Etherpad before vote creation, falling back to DB topic', topic.id, err.message);
        }

        await db.transaction(async function (t) {
            let voteOptionsCreated;

            await cosActivities.createActivity(
                vote,
                null,
                {
                    type: 'User',
                    id: userId,
                    ip: activityContext.ip
                },
                activityContext.method + ' ' + activityContext.path,
                t
            );

            await vote.save({ transaction: t });

            const voteOptionPromises = [];
            voteOptions.forEach((o) => {
                o.voteId = vote.id;
                const vopt = VoteOption.build(o);
                voteOptionPromises.push(vopt.validate());
            });

            await Promise.all(voteOptionPromises);

            voteOptionsCreated = await VoteOption.bulkCreate(
                voteOptions,
                {
                    fields: ['id', 'voteId', 'value', 'ideaId'], // Deny updating other fields like "updatedAt", "createdAt"...
                    returning: true,
                    transaction: t
                }
            );

            await cosActivities.createActivity(
                voteOptionsCreated,
                null,
                {
                    type: 'User',
                    id: userId,
                    ip: activityContext.ip
                },
                activityContext.method + ' ' + activityContext.path,
                t
            );

            await TopicVote.create(
                {
                    topicId: topicId,
                    voteId: vote.id
                },
                { transaction: t }
            );

            await cosActivities.createActivity(
                vote,
                topic,
                {
                    type: 'User',
                    id: userId,
                    ip: activityContext.ip
                },
                activityContext.method + ' ' + activityContext.path,
                t
            );

            if (topic.status !== Topic.STATUSES.draft) {
                topic.status = Topic.STATUSES.voting;
            }

            await cosActivities.updateActivity(
                topic,
                null,
                {
                    type: 'User',
                    id: userId,
                    ip: activityContext.ip
                },
                activityContext.method + ' ' + activityContext.path,
                t
            );

            const resTopic = await topic.save({
                returning: true,
                transaction: t
            });

            vote.dataValues.VoteOptions = [];
            voteOptionsCreated.forEach(function (option) {
                vote.dataValues.VoteOptions.push(option.dataValues);
            });

            await cosSignature.createVoteFiles(resTopic, vote, voteOptionsCreated, t);
        });

        return vote;
    };

    const createDelegation = async function (topicId, voteId, byUserId, toUserId, partnerId, activityContext) {
        if (byUserId === toUserId) {
            const err = new Error('Cannot delegate to self.');
            err.code = 1;
            err.validationError = true;
            throw err;
        }

        const hasAccess = await topicService()._hasPermission(topicId, toUserId, TopicMemberUser.LEVELS.read, false, null, null, partnerId);

        if (!hasAccess) {
            const err = new Error('Cannot delegate Vote to User who does not have access to this Topic.');
            err.code = 2;
            err.validationError = true;
            throw err;
        }

        const vote = await Vote.findOne({
            where: {
                id: voteId
            },
            include: [
                {
                    model: Topic,
                    where: { id: topicId }
                }
            ]
        });
        if (!vote) {
            const err = new Error('Vote not found');
            err.status = 404;
            throw err;
        }
        if (!vote.delegationIsAllowed) {
            const err = new Error();
            err.validationError = true;
            throw err;
        }
        if (vote.endsAt && new Date() > vote.endsAt) {
            const err = new Error('The Vote has ended.');
            err.validationError = true;
            throw err;
        }

        await db.transaction(async function (t) {
            try {
                let result = await db.query(`
                    WITH
                        RECURSIVE delegation_chains("voteId", "toUserId", "byUserId", depth) AS (
                            SELECT
                                "voteId",
                                "toUserId",
                                "byUserId",
                                1
                            FROM "VoteDelegations" vd
                            WHERE vd."voteId" = :voteId
                                AND vd."byUserId" = :toUserId
                                AND vd."deletedAt" IS NULL
                            UNION ALL
                            SELECT
                                vd."voteId",
                                vd."toUserId",
                                dc."byUserId",
                                dc.depth + 1
                            FROM delegation_chains dc, "VoteDelegations" vd
                            WHERE vd."voteId" = dc."voteId"
                                AND vd."byUserId" = dc."toUserId"
                                AND vd."deletedAt" IS NULL
                        ),
                        cyclicDelegation AS (
                            SELECT
                                0
                            FROM delegation_chains
                            WHERE "byUserId" = :toUserId
                                AND "toUserId" = :byUserId
                            LIMIT 1
                        ),
                        upsert AS (
                            UPDATE "VoteDelegations"
                            SET "toUserId" = :toUserId,
                                "updatedAt" = CURRENT_TIMESTAMP
                            WHERE "voteId" = :voteId
                            AND "byUserId" = :byUserId
                            AND 1 = 1 / COALESCE((SELECT * FROM cyclicDelegation), 1)
                            AND "deletedAt" IS NULL
                            RETURNING *
                        )
                    INSERT INTO "VoteDelegations" ("voteId", "toUserId", "byUserId", "createdAt", "updatedAt")
                        SELECT :voteId, :toUserId, :byUserId, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
                        WHERE NOT EXISTS (SELECT * FROM upsert)
                            AND 1 = 1 / COALESCE((SELECT * FROM cyclicDelegation), 1)
                    RETURNING *
                    ;`,
                    {
                        replacements: {
                            voteId: voteId,
                            toUserId: toUserId,
                            byUserId: byUserId
                        },
                        raw: true,
                        transaction: t
                    }
                );
                const delegation = VoteDelegation.build(result[0][0]);
                await cosActivities
                    .createActivity(
                        delegation,
                        vote,
                        {
                            type: 'User',
                            id: byUserId,
                            ip: activityContext.ip
                        },
                        activityContext.method + ' ' + activityContext.path,
                        t
                    );
            } catch (err) {
                // HACK: Forcing division by zero when cyclic delegation is detected. Cannot use result check as both update and cyclic return [].
                if (err.parent && err.parent.code === '22012') {
                    // Cyclic delegation detected.
                    const newErr = new Error('Sorry, you cannot delegate your vote to this person.');
                    newErr.validationError = true;
                    throw newErr;
                }

                // Don't hide other errors
                throw err;
            }
        });
    };

    const deleteDelegation = async function (topicId, voteId, userId, activityContext) {
        const vote = await Vote
            .findOne({
                where: { id: voteId },
                include: [
                    {
                        model: Topic,
                        where: { id: topicId }
                    }
                ]
            });

        if (!vote) {
            const err = new Error('Vote was not found for given topic');
            err.status = 404;
            err.code = 1;
            throw err;
        }

        if (vote.endsAt && new Date() > vote.endsAt) {
            const err = new Error('The Vote has ended.');
            err.code = 1;
            err.validationError = true;
            throw err;
        }

        const voteDelegation = await VoteDelegation
            .findOne({
                where: {
                    voteId: voteId,
                    byUserId: userId
                }
            });

        if (!voteDelegation) {
            const err = new Error('Delegation was not found');
            err.status = 404;
            err.code = 2;
            throw err;
        }

        await db
            .transaction(async function (t) {
                await cosActivities
                    .deleteActivity(
                        voteDelegation,
                        vote,
                        {
                            type: 'User',
                            id: userId,
                            ip: activityContext.ip
                        },
                        activityContext.method + ' ' + activityContext.path,
                        t
                    );

                await voteDelegation
                    .destroy({
                        force: true,
                        transaction: t
                    });
            });
    };

    const readTopicVote = async function (topicId, voteId, userId, topicContext) {
        const voteInfo = await Vote.findOne({
            where: { id: voteId },
            include: [
                {
                    model: Topic,
                    where: { id: topicId }
                },
                VoteOption,
                {
                    model: VoteDelegation,
                    where: {
                        voteId: voteId,
                        byUserId: userId
                    },
                    attributes: ['id'],
                    required: false,
                    include: [
                        {
                            model: User
                        }
                    ]
                }
            ]
        });

        if (!voteInfo) {
            return null;
        }

        const voteResults = await getVoteResults(voteId, userId);
        let hasVoted = false;
        if (voteResults && voteResults.length) {
            voteInfo.dataValues.VoteOptions.forEach(function (option) {
                const result = voteResults.find((o) => o.optionId === option.id);

                if (result) {
                    const voteCount = parseInt(result.voteCount, 10);
                    if (voteCount) {
                        option.dataValues.voteCount = voteCount;
                    }
                    if (result.selected) {
                        option.dataValues.selected = result.selected;
                        hasVoted = true;
                    }
                }
            });

            voteInfo.dataValues.votersCount = voteResults[0].votersCount;
        }

        if (hasVoted && voteInfo.authType === Vote.AUTH_TYPES.hard) {
            voteInfo.dataValues.downloads = {
                bdocVote: getBdocURL({
                    userId: userId,
                    topicId: topicId,
                    voteId: voteId,
                    type: 'user'
                })
            };
        }

        if (topicContext && topicContext.permissions.level === TopicMemberUser.LEVELS.admin && [Topic.STATUSES.followUp, Topic.STATUSES.closed].indexOf(topicContext.status) > -1) {
            if (!voteInfo.dataValues.downloads) {
                voteInfo.dataValues.downloads = {};
            }
            const voteFinalURLParams = {
                userId: userId,
                topicId: topicId,
                voteId: voteId,
                type: 'final'
            };
            if (voteInfo.authType === Vote.AUTH_TYPES.hard) {
                voteInfo.dataValues.downloads.bdocFinal = getBdocURL(voteFinalURLParams);
            } else {
                voteInfo.dataValues.downloads.zipFinal = getZipURL(voteFinalURLParams);
            }
        }

        return voteInfo;
    };

    const readPublicTopicVote = async function (topicId, voteId) {
        const voteInfo = await Vote.findOne({
            where: { id: voteId },
            include: [
                {
                    model: Topic,
                    where: { id: topicId }
                },
                VoteOption
            ]
        });

        if (!voteInfo) {
            return null;
        }

        const voteResults = await getVoteResults(voteId);
        if (voteResults && voteResults.length) {
            voteInfo.dataValues.VoteOptions.forEach((option) => {
                const result = voteResults.find((o) => o.optionId === option.id);
                if (result) {
                    option.dataValues.voteCount = parseInt(result.voteCount, 10);
                    if (result.selected) {
                        option.dataValues.selected = result.selected;
                    }
                }
            });
            voteInfo.dataValues.votersCount = voteResults[0].votersCount;
        }

        return voteInfo;
    };

    const updateTopicVote = async function (topicId, voteId, body, userId, activityContext) {
        let fields = ['endsAt', 'reminderTime'];

        const topic = await Topic.findOne({
            where: {
                id: topicId
            },
            include: [
                {
                    model: Vote,
                    where: {
                        id: voteId
                    }
                }
            ]
        });

        if (!topic || !topic.Votes || !topic.Votes.length) {
            const err = new Error('Vote was not found for given topic');
            err.status = 404;
            throw err;
        }
        if (topic.status === Topic.STATUSES.draft) {
            fields = fields.concat(['minChoices', 'maxChoices', 'description', 'type', 'authType', 'autoClose', 'delegationIsAllowed']);
        }
        const voteOptions = body.options;

        if (Array.isArray(voteOptions) && voteOptions.length < 2) {
            const err = new Error('At least 2 vote options are required');
            err.code = 1;
            err.validationError = true;
            throw err;
        }
        const vote = topic.Votes[0];

        if (topic.status === Topic.STATUSES.draft) {
            try {
                const syncedTopic = await cosEtherpad.syncTopicWithPad(topic.id);
                if (syncedTopic && cosEtherpad.hasVisibleHtmlContent(syncedTopic.description)) {
                    topic.description = syncedTopic.description;
                }
            } catch (err) {
                logger.warn('Failed to sync topic with Etherpad before vote update, falling back to DB topic', topic.id, err.message);
            }
        }

        await db.transaction(async function (t) {
            fields.forEach(function (field) {
                if (Object.keys(body).indexOf(field) > -1) {
                    vote[field] = body[field];
                }
            });
            await cosActivities.updateActivity(
                vote,
                topic,
                {
                    type: 'User',
                    id: userId,
                    ip: activityContext.ip
                },
                activityContext.method + ' ' + activityContext.path,
                t
            );

            const createPromises = [];
            if (voteOptions && voteOptions.length && topic.status === Topic.STATUSES.draft) {
                try {
                    await VoteOption.destroy({
                        where: {
                            voteId: vote.id
                        },
                        force: true,
                        transaction: t
                    });
                } catch (e) {
                    logger.error('Vote Option delete fail', e);
                }
                if (vote.authType === Vote.AUTH_TYPES.hard) {
                    const voteOptionValues = voteOptions.map((o) => sanitizeFilename(o.value).toLowerCase());

                    const uniqueValues = voteOptionValues.filter((value, index, array) => {
                        return array.indexOf(value) === index;
                    });
                    if (uniqueValues.length !== voteOptions.length) {
                        const err = new Error('Vote options are too similar');
                        err.code = 2;
                        err.validationError = true;
                        throw err;
                    }

                    const reservedPrefix = VoteOption.RESERVED_PREFIX;
                    for (const value of uniqueValues) {
                        if (value.substr(0, 2) === reservedPrefix) {
                            const err = new Error('Vote option not allowed due to usage of reserved prefix "' + reservedPrefix + '"');
                            err.code = 4;
                            err.validationError = true;
                            throw err;
                        }
                    }
                }

                voteOptions.forEach((o) => {
                    o.voteId = vote.id;
                    const vopt = VoteOption.build(o);
                    createPromises.push(vopt.validate());
                });
            }
            let voteOptionsCreated = null;
            if (createPromises.length) {
                await Promise.all(createPromises);
                voteOptionsCreated = await VoteOption.bulkCreate(
                    voteOptions,
                    {
                        fields: ['id', 'voteId', 'value'],
                        returning: true,
                        transaction: t
                    }
                );
                await cosActivities.createActivity(
                    voteOptionsCreated,
                    null,
                    {
                        type: 'User',
                        id: userId,
                        ip: activityContext.ip
                    },
                    activityContext.method + ' ' + activityContext.path,
                    t
                );
            }

            await vote.save({
                transaction: t
            });

            if (topic.status === Topic.STATUSES.draft && vote.authType === Vote.AUTH_TYPES.hard) {
                const finalVoteOptions = voteOptionsCreated || await VoteOption.findAll({
                    where: { voteId: vote.id },
                    transaction: t
                });
                if (finalVoteOptions.length > 0) {
                    await cosSignature.createVoteFiles(topic, vote, finalVoteOptions, t);
                }
            }
        });

        return Vote.findOne({
            where: { id: voteId },
            include: [
                {
                    model: Topic,
                    where: { id: topicId }
                },
                VoteOption
            ]
        });
    };

    const getUserVoteContainer = async function (voteId, userId) {
        return VoteUserContainer.findOne({
            where: {
                userId: userId,
                voteId: voteId
            }
        });
    };

    const sendPendingVoteReminders = async function () {
        try {
            const votes = await Vote.findAll({
                where: {
                    reminderTime: {
                        [Op.lte]: new Date()
                    },
                    [Op.or]: [
                        { endsAt: { [Op.gt]: new Date() } },
                        { endsAt: null }
                    ],
                    reminderSent: null
                }
            });

            const accessService = getAccessService();

            for (const vote of votes) {
                const [claimed] = await Vote.update(
                    { reminderSent: moment() },
                    { where: { id: vote.id, reminderSent: null } }
                );
                if (!claimed) continue;

                const topicVote = await TopicVote.findOne({ where: { voteId: vote.id } });
                if (!topicVote) continue;

                const allMembers = await accessService.getEffectiveTopicMembers(topicVote.topicId);
                const votedRows = await VoteList.findAll({
                    where: { voteId: vote.id },
                    attributes: ['userId'],
                    raw: true
                });
                const votedUserIds = new Set(votedRows.map((r) => r.userId));
                const users = allMembers.filter((u) => !votedUserIds.has(u.id));

                const voteResult = await getVoteResults(vote.id);
                vote.votersCount = 0;
                if (voteResult.length) {
                    vote.votersCount = voteResult[0].votersCount;
                }
                if (users && users.length) {
                    await emailLib.sendVoteReminder(users, vote, topicVote.topicId);
                }
            }
        } catch (err) {
            logger.error('Cron error', err);
        }
    };

    return {
        AUTH_TYPES: Vote.AUTH_TYPES,
        createTopicVote,
        readTopicVote,
        readPublicTopicVote,
        updateTopicVote,
        getUserVoteContainer,
        sendPendingVoteReminders,
        handleTopicVotePreconditions,
        handleTopicVoteHard,
        handleTopicVoteSoft,
        handleTopicVoteSign,
        handleTopicVoteStatus,
        topicDownloadBdocFinal,
        topicDownloadZipFinal,
        getVoteResults,
        getBdocURL,
        getZipURL,
        getAllVotesResults,
        createDelegation,
        deleteDelegation
    };
};

