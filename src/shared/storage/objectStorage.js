'use strict';

const fs = require('fs');
const path = require('path');
const fsExtra = require('fs-extra');

const _normalizeKey = function (key) {
    if (typeof key !== 'string' || !key.trim()) {
        throw new Error('ObjectStorage key must be a non-empty string');
    }
    if (key.includes('\0')) {
        throw new Error('ObjectStorage key contains null byte');
    }

    const normalized = key.replace(/\\/g, '/').replace(/^\/+/, '');
    if (!normalized) {
        throw new Error('ObjectStorage key must be a non-empty path');
    }

    const segments = normalized.split('/').filter(Boolean);
    if (!segments.length || segments.some((seg) => seg === '..' || seg === '.')) {
        throw new Error(`Invalid ObjectStorage key: ${key}`);
    }

    return segments.join('/');
};

const _isNotFoundError = function (err) {
    if (!err) {
        return false;
    }
    if (
        err.name === 'NotFound' ||
        err.name === 'NoSuchKey' ||
        err.Code === 'NoSuchKey' ||
        err.$metadata?.httpStatusCode === 404
    ) {
        return true;
    }
    const is403 = err.$metadata?.httpStatusCode === 403 || err.name === 'AccessDenied' || err.Code === 'AccessDenied';
    if (is403 && typeof err.message === 'string' && err.message.includes('s3:ListBucket')) {
        return true;
    }
    return false;
};

/**
 * Create a key/object storage adapter backed by S3 when configured,
 * falling back to local filesystem storage under `FILE_ROOT`.
 *
 * @param {object} app Express/container application instance
 * @param {object} [options] Optional overrides for testing
 * @returns {object} Object storage adapter
 */
module.exports = function createObjectStorage (app, options = {}) {
    const config = app.get('config') || {};
    const storageCfg = config.storage || {};
    const useS3 = options.backend === 's3' || Boolean(options.s3Client) || (
        options.backend !== 'local' &&
        storageCfg.type?.toLowerCase() === 's3' &&
        Boolean(storageCfg.bucket)
    );

    if (useS3) {
        const {
            S3Client,
            HeadObjectCommand,
            GetObjectCommand,
            PutObjectCommand,
            DeleteObjectCommand
        } = require('@aws-sdk/client-s3');

        const bucket = options.bucket || storageCfg.bucket;
        if (!bucket) {
            throw new Error('ObjectStorage S3 backend requires storage.bucket');
        }

        const s3Client = options.s3Client || new S3Client({
            credentials: {
                accessKeyId: storageCfg.accessKeyId,
                secretAccessKey: storageCfg.secretAccessKey
            },
            region: storageCfg.region
        });

        const exists = async function (key) {
            const normalizedKey = _normalizeKey(key);
            try {
                await s3Client.send(new HeadObjectCommand({
                    Bucket: bucket,
                    Key: normalizedKey
                }));
                return true;
            } catch (err) {
                if (_isNotFoundError(err)) {
                    return false;
                }
                throw err;
            }
        };

        const getReadStream = async function (key) {
            const normalizedKey = _normalizeKey(key);
            try {
                const res = await s3Client.send(new GetObjectCommand({
                    Bucket: bucket,
                    Key: normalizedKey
                }));
                return res.Body || null;
            } catch (err) {
                if (_isNotFoundError(err)) {
                    return null;
                }
                throw err;
            }
        };

        const putFile = async function (key, localFilePath, { contentType } = {}) {
            const normalizedKey = _normalizeKey(key);
            const bodyStream = fs.createReadStream(localFilePath);
            const params = {
                Bucket: bucket,
                Key: normalizedKey,
                Body: bodyStream
            };
            if (contentType) {
                params.ContentType = contentType;
            }
            try {
                await s3Client.send(new PutObjectCommand(params));
            } catch (err) {
                bodyStream.destroy();
                throw err;
            }
            return normalizedKey;
        };

        const deleteKeys = async function (keys = []) {
            for (const key of keys) {
                const normalizedKey = _normalizeKey(key);
                try {
                    await s3Client.send(new DeleteObjectCommand({
                        Bucket: bucket,
                        Key: normalizedKey
                    }));
                } catch (err) {
                    if (!_isNotFoundError(err)) {
                        throw err;
                    }
                }
            }
        };

        return {
            backend: 's3',
            exists,
            getReadStream,
            putFile,
            deleteKeys
        };
    }

    const baseDir = path.resolve(options.baseDir || app.get('FILE_ROOT') || path.join(process.cwd(), 'files'));

    const _resolveLocalPath = function (key) {
        const normalizedKey = _normalizeKey(key);
        const resolved = path.resolve(baseDir, normalizedKey);
        if (!resolved.startsWith(baseDir + path.sep)) {
            throw new Error(`ObjectStorage path traversal blocked: ${key}`);
        }
        return resolved;
    };

    const exists = async function (key) {
        const filePath = _resolveLocalPath(key);
        try {
            await fs.promises.access(filePath, fs.constants.R_OK);
            return true;
        } catch {
            return false;
        }
    };

    const getReadStream = async function (key) {
        const filePath = _resolveLocalPath(key);
        try {
            await fs.promises.access(filePath, fs.constants.R_OK);
            return fs.createReadStream(filePath);
        } catch (err) {
            if (err && err.code === 'ENOENT') {
                return null;
            }
            throw err;
        }
    };

    const putFile = async function (key, localFilePath) {
        const destPath = _resolveLocalPath(key);
        await fsExtra.mkdirs(path.dirname(destPath));
        await fs.promises.copyFile(localFilePath, destPath);
        return _normalizeKey(key);
    };

    const deleteKeys = async function (keys = []) {
        await Promise.all(keys.map(async (key) => {
            const filePath = _resolveLocalPath(key);
            try {
                await fs.promises.unlink(filePath);
            } catch (err) {
                if (!err || err.code !== 'ENOENT') {
                    throw err;
                }
            }
        }));
    };

    return {
        backend: 'local',
        exists,
        getReadStream,
        putFile,
        deleteKeys
    };
};
