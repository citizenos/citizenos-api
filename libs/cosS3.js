'use strict';

module.exports = function (app) {
    const config = app.get('config');
    const logger = app.get('logger');

    const {
        getSignedUrl
    } = require('@aws-sdk/s3-request-presigner');

    const {
        PutObjectCommand,
        DeleteObjectCommand,
        S3Client
    } = require('@aws-sdk/client-s3');

    const credentials = {
        accessKeyId: config.storage.accessKeyId,
        secretAccessKey: config.storage.secretAccessKey
    };

    const s3Client = new S3Client({
        credentials: credentials,
        region: config.storage.region
    });

    const _getSignedUrl = async function (filename, params) {
        try {
            const bucket = config.storage.bucket;

            const s3Params = {
                Bucket: bucket,
                Key: filename
            };

            const expiresIn = Number(config.storage.signedUrlExpiresIn) || 900;
            const data = await getSignedUrl(s3Client, new PutObjectCommand(Object.assign(s3Params, params)), {
                expiresIn
            });

            return {
                signedRequest: data,
                url: 'https://' + bucket + '.s3.amazonaws.com/' + filename,
                filename: filename
            };
        } catch (err) {
            logger.error(err);
            throw err;
        }

    };

    const _deleteFile = async function (filename) {
        const bucket = config.storage.bucket;

        const command = new DeleteObjectCommand({
            Bucket: bucket,
            Key: filename
        });

        return s3Client.send(command);
    };


    return {
        getSignedUrl: _getSignedUrl,
        deleteFile: _deleteFile
    }
};