'use strict';

module.exports = function createUserService (app) {
    const models = app.get('models');
    const db = models.sequelize;
    const User = models.User;
    const UserConsent = models.UserConsent;
    const UserConnection = models.UserConnection;
    const UserNotificationSettings = models.UserNotificationSettings;

    const logger = app.get('logger');
    const emailLib = app.get('email');
    const config = app.get('config');
    const cosActivities = app.get('cosActivities');
    const jwt = app.get('jwt');
    const uuid = app.get('uuid');
    const moment = app.get('moment');
    const cryptoLib = app.get('cryptoLib');
    const cosUpload = app.get('cosUpload');
    const validator = app.get('validator');
    const urlLib = app.get('urlLib');
    const getEid = () => app.get('eid');
    const redisCache = app.get('redisCache') || app.get('redis');
    const getAuthHelpers = () => app.get('authHelpers');

    const fs = require('fs');
    const path = require('path');
    const Op = db.Sequelize.Op;

    return {
        CONNECTION_IDS: UserConnection.CONNECTION_IDS,
        async uploadImage(req, user) {
            let imageUrl;
            try {
                imageUrl = await cosUpload.upload(req, 'users', user.id);
            } catch (err) {
                if (err.type && (err.type === 'fileSize' || err.type === 'fileType')) {
                    const error = new Error(err.message);
                    error.status = 403;
                    throw error;
                } else {
                    throw err;
                }
            }

            if (imageUrl && imageUrl.link) {
                const sep = imageUrl.link.includes('?') ? '&' : '?';
                imageUrl.link = `${imageUrl.link}${sep}v=${Date.now()}`;
            }

            await User.update(
                {
                    imageUrl: imageUrl.link
                },
                {
                    where: { id: user.id },
                    limit: 1,
                    returning: true
                }
            );

            return imageUrl;
        },

        async updateUser(user, data, partnerId, redirectSuccess) {
            const safeRedirectSuccess = urlLib.validateRedirectUrl(redirectSuccess, urlLib.getFe());
            const fields = ['name', 'company', 'email', 'language', 'imageUrl', 'termsVersion', 'preferences'];
            let passwordChanged = false;
            if (!partnerId && data.password && data.newPassword) { // Allow only our own app change the password
                fields.push('password', 'passwordChangedAt');
                passwordChanged = true;
            }
            let updateEmail = false;

            if (data.email && data.email !== user.email) {
                updateEmail = true;
                fields.push('emailIsVerified');
                fields.push('emailVerificationCode');
                data.emailIsVerified = false;
                data.emailVerificationCode = uuid.v4(); // Generate new emailVerificationCode
            }
            if (data.termsVersion && data.termsVersion !== user.termsVersion) {
                fields.push('termsAcceptedAt');
                data.termsAcceptedAt = moment().format();
            }

            if ((user.email && updateEmail) || data.newPassword) {
                if (!data.password || !cryptoLib.verifyPassword(data.password, user.password)) {
                    const error = new Error('Invalid password');
                    error.status = 400;
                    throw error;
                }
                if (data.newPassword) {
                    data.password = data.newPassword;
                    data.passwordChangedAt = new Date();
                }
            }

            // Prevent setting imageUrl to another user's or group's internal upload path
            if (data.imageUrl && typeof data.imageUrl === 'string') {
                try {
                    const parsedNewImg = new URL(data.imageUrl);
                    const apiHost = new URL(config.url.api).hostname;
                    const s3Prefix = config.storage?.bucket ? `${config.storage.bucket}.s3.` : null;
                    if (parsedNewImg.hostname === apiHost || (s3Prefix && parsedNewImg.hostname.startsWith(s3Prefix))) {
                        const allowedPrefix = `/users/${user.id}`;
                        const localPrefix = `/uploads/users/${user.id}`;
                        if (!parsedNewImg.pathname.startsWith(allowedPrefix) && !parsedNewImg.pathname.startsWith(localPrefix)) {
                            const error = new Error('Invalid imageUrl');
                            error.status = 400;
                            throw error;
                        }
                    }
                } catch (err) {
                    if (err.status === 400) throw err;
                }
            }

            if (Object.keys(data).indexOf('imageUrl') > -1 && !data.imageUrl && user.imageUrl) {
                try {
                    const currentImageURL = new URL(user.imageUrl);
                    const storageType = config.storage?.type?.toLowerCase();
                    if (storageType === 's3' && currentImageURL.href.indexOf(`https://${config.storage.bucket}.s3.${config.storage.region}.amazonaws.com/users/${user.id}`) === 0) {
                        await cosUpload.delete(currentImageURL.pathname);
                    } else if (storageType === 'local' && currentImageURL.hostname === (new URL(config.url.api)).hostname && currentImageURL.pathname.startsWith(`/uploads/users/${user.id}`)) {
                        const appDir = path.resolve(__dirname, '../../../../public/uploads/users');
                        const baseFolder = config.storage.baseFolder || appDir;
                        const resolvedBase = path.resolve(baseFolder);
                        const fileTarget = path.resolve(resolvedBase, path.basename(currentImageURL.pathname));
                        if (fileTarget.startsWith(resolvedBase + path.sep)) {
                            await fs.promises.unlink(fileTarget).catch((err) => {
                                if (err.code !== 'ENOENT') throw err;
                            });
                        }
                    }
                } catch (e) {
                    logger.error('Failed to delete user image', e);
                }
            }
            const results = await User.update(
                data,
                {
                    where: { id: user.id },
                    fields: fields,
                    limit: 1,
                    returning: true
                }
            );

            if (!results[1]) {
                return null;
            }

            const updatedUser = results[1][0];

            if (passwordChanged && data.passwordChangedAt && redisCache && redisCache.setPasswordChangedAt) {
                await redisCache.setPasswordChangedAt(updatedUser.id, data.passwordChangedAt.getTime());
            }

            if (updateEmail) {
                await UserConnection.update({
                    connectionData: updatedUser
                }, {
                    where: {
                        connectionId: UserConnection.CONNECTION_IDS.citizenos,
                        userId: updatedUser.id
                    }
                });
                const tokenData = { redirectSuccess: safeRedirectSuccess };
                const token = jwt.sign(tokenData, config.session.privateKey, { algorithm: config.session.algorithm });
                await emailLib.sendAccountVerification(updatedUser.email, updatedUser.emailVerificationCode, token);
            }

            return updatedUser;
        },

        async getUser(userId) {
            return await User.findOne({ where: { id: userId } });
        },

        async getUsersContactInfo(userIds) {
            if (!Array.isArray(userIds) || !userIds.length) {
                return [];
            }
            return await User.findAll({
                where: {
                    id: {
                        [Op.in]: userIds
                    }
                },
                attributes: ['id', 'name', 'email', 'language'],
                raw: true
            });
        },

        async updateUserAuthorId(userId, authorId) {
            return await User.update(
                { authorId: authorId },
                {
                    where: { id: userId },
                    limit: 1,
                    returning: true
                }
            );
        },

        async deleteUser(userId) {
            const user = await User.findOne({ where: { id: userId } });
            if (!user) {
                return false;
            }

            const revokedAt = new Date();
            await db.transaction(async function (t) {
                await User.update(
                    {
                        name: 'Anonymous',
                        email: null,
                        company: null,
                        imageUrl: null,
                        sourceId: null,
                        passwordChangedAt: revokedAt
                    },
                    {
                        where: { id: userId },
                        limit: 1,
                        returning: true,
                        transaction: t
                    }
                );

                await User.destroy({
                    where: { id: userId },
                    transaction: t
                });

                await UserConnection.destroy({
                    where: { userId: userId },
                    force: true,
                    transaction: t
                });
            });

            if (redisCache?.setPasswordChangedAt) {
                await redisCache.setPasswordChangedAt(userId, revokedAt.getTime());
            }

            return true;
        },

        async createConsent(userId, partnerId, reqInfo) {
            await db.transaction(async function (t) {
                const created = await UserConsent.upsert(
                    { userId: userId, partnerId: partnerId },
                    { transaction: t }
                );

                if (created) {
                    const userConsent = UserConsent.build({ userId: userId, partnerId: partnerId });
                    await cosActivities.createActivity(
                        userConsent,
                        null,
                        reqInfo,
                        reqInfo.method + ' ' + reqInfo.path,
                        t
                    );
                }
            });
        },

        async getConsents(userId) {
            const results = await db.query(
                `
                SELECT
                    p.id,
                    p.website,
                    p."createdAt",
                    p."updatedAt"
                FROM "UserConsents" uc
                LEFT JOIN "Partners" p ON (p.id = uc."partnerId")
                WHERE uc."userId" = :userId
                    AND uc."deletedAt" IS NULL
                ;`,
                {
                    replacements: { userId: userId },
                    type: db.QueryTypes.SELECT,
                    raw: true,
                    nest: true
                }
            );
            return results;
        },

        async deleteConsent(userId, partnerId, reqInfo) {
            await db.transaction(async function (t) {
                await UserConsent.destroy(
                    {
                        where: { userId: userId, partnerId: partnerId },
                        limit: 1,
                        force: true,
                        transaction: t
                    }
                );

                const consent = UserConsent.build({ userId: userId, partnerId: partnerId });
                await cosActivities.deleteActivity(
                    consent,
                    null,
                    reqInfo,
                    reqInfo.method + ' ' + reqInfo.path,
                    t
                );
            });
        },

        async getUserConnections(userIdParam) {
            let where;
            if (validator.isUUID(userIdParam)) {
                const user = await User.findOne({
                    where: { id: userIdParam },
                    attributes: ['id']
                });
                if (!user) return null;
                where = { userId: userIdParam };
            } else if (validator.isEmail(userIdParam)) {
                const user = await User.findOne({
                    where: { email: userIdParam },
                    attributes: ['id']
                });
                if (!user) return null;
                where = { userId: user.id };
            } else {
                const error = new Error('Invalid userId');
                error.status = 400;
                throw error;
            }

            const userConnections = await UserConnection.findAll({
                where: where,
                attributes: ['connectionId'],
                order: [[db.cast(db.col('connectionId'), 'TEXT'), 'ASC']]
            });
            return userConnections;
        },

        async createConnection(req, res, userId, connection, token, cert, timeoutMs) {
            let personalInfo;
            if ([UserConnection.CONNECTION_IDS.esteid, UserConnection.CONNECTION_IDS.smartid].indexOf(connection) > -1) {
                const headerCert = req.headers['x-ssl-client-cert'];
                const eid = getEid();
                if (headerCert && (config.services.idCard || config.services?.trustClientCertHeader !== true)) {
                    logger.error('X-SSL-Client-Cert header is not allowed unless trusted proxy certificate verification is explicitly enabled.');
                    const error = new Error('X-SSL-Client-Cert header is not allowed when ID-card proxy service is enabled.');
                    error.status = 400;
                    throw error;
                }
                if (!token && !cert) {
                    logger.warn('Missing required parameter "token" OR Web-eID authentication payload!', req.path);
                    const error = new Error('Missing required parameter "token" OR certificate in X-SSL-Client-Cert header. One must be provided!');
                    error.status = 400;
                    throw error;
                }
                if (cert) {
                    try {
                        if (headerCert && cert === headerCert) {
                            personalInfo = await eid.webEid.verifyHeaderCert(headerCert);
                        } else {
                            personalInfo = await eid.webEid.verifyWebEidAuthToken(req, res, {
                                ...req.body,
                                unverifiedCertificate: req.body?.unverifiedCertificate || cert
                            });
                        }
                    } catch (e) {
                        if (e.name === 'ValidationError') {
                            e.status = 400;
                        }
                        throw e;
                    }
                } else if (token.indexOf('.') === -1) {
                    personalInfo = await eid.getIdCardCertStatus(res, token, null, req);
                } else {
                    personalInfo = await eid.getAuthReqStatus(connection, token, timeoutMs);
                }

                if (personalInfo === 'RUNNING') {
                    return 'RUNNING';
                }

                let personId = personalInfo.pid;
                if (personalInfo.pid.indexOf('PNO') > -1) {
                    personId = personId.split('-')[1];
                }
                const countryCode = personalInfo.country || personalInfo.countryCode;
                const connectionUserId = `PNO${countryCode}-${personId}`;

                let isForbidden = false;

                await db.transaction(async function (t) {
                    const userConnectionInfo = await UserConnection.findOne({
                        where: {
                            connectionId: {
                                [Op.in]: [
                                    UserConnection.CONNECTION_IDS.esteid,
                                    UserConnection.CONNECTION_IDS.smartid
                                ]
                            },
                            userId: userId
                        },
                        order: [['createdAt', 'ASC']],
                        include: [User],
                        transaction: t
                    });

                    if (!userConnectionInfo) {
                        await UserConnection.create(
                            {
                                userId: userId,
                                connectionId: connection,
                                connectionUserId: connectionUserId,
                                connectionData: personalInfo
                            },
                            { transaction: t }
                        );
                    } else if (userConnectionInfo.connectionUserId !== connectionUserId) {
                        const authHelpers = getAuthHelpers();
                        if (authHelpers && authHelpers.clearSessionCookies) {
                            await authHelpers.clearSessionCookies(req, res);
                        }
                        isForbidden = true;
                    }
                });

                if (isForbidden) {
                    const error = new Error('Forbidden');
                    error.status = 403;
                    throw error;
                }

                return await this.getUserConnections(userId); // returns rows
            } else {
                const error = new Error('Bad request');
                error.status = 400;
                throw error;
            }
        },

        async getNotifications(userId, type) {
            const where = { userId: userId };
            if (type) {
                where.type = type;
            }
            return await UserNotificationSettings.findAll({ where });
        }
    };
};
