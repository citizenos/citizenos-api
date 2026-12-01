'use strict';

module.exports = function (app) {
    const config = app.get('config');
    const Busboy = app.get('busboy');
    const StreamUpload = app.get('stream_upload');
    const path = require('path');
    const logger = app.get('logger');
    const uuid = app.get('uuid');
    const cosS3 = app.get('cosS3');
    const ssrf = require('./ssrf');
    const fs = require('fs');

    const _drainStream = function (stream) {
        stream.on('readable', stream.read.bind(stream));
    };

    const _upload = function (req, folderName, filename) {
        const appDir = __dirname.replace('/libs', '/public/uploads');

        const baseFolder = config.storage.baseFolder || appDir;
        const baseURL = config.storage.baseURL || (config.url.api + '/uploads/');

        let subFolder = folderName || '';
        const uploader = new StreamUpload({
            extensions: config.storage.allowedFileTypes,
            types: config.storage.allowedMimeTypes,
            maxSize: config.storage.maxFileSize,
            baseFolder: baseFolder,
            storage: config.storage
        });

        const storageConfig = config.storage;
        let busboy;
        if (storageConfig) {
            return new Promise(function (resolve, reject) {
                try {
                    busboy = Busboy({
                        headers: req.headers,
                        limits: {
                            fileSize: config.storage.maxFileSize
                        }
                    });
                } catch (error) {
                    logger.error('UPLOAD ERROR', error);

                    return reject(error);
                }

                let isDone = false;
                let uploadResult;
                const newFileName = filename || uuid.v4();
                let accessPath = '';
                const formdata = {};
                let errors = false;
                busboy.on('field', function (key, value) {
                    formdata[key] = value;
                });
                busboy.on('file', function (name, file, info) {
                    const { filename, mimeType } = info;
                    let savedFilename = path.join(subFolder, newFileName + path.extname(filename));
                    if (!config.storage.type || config.storage.type === 'local') {
                        accessPath = new URL(savedFilename, baseURL);
                        savedFilename = path.join(baseFolder, savedFilename);
                    }

                    file.on('error', function (error) {
                        if (!errors) {
                            busboy.emit('error', error);
                            errors = true;
                        }
                    });

                    file.on('limit', function () {
                        if (!errors) {
                            uploader.deletePartials();
                            const error = new Error('File too large');
                            console.error('ERROR', error);
                            error.type = 'fileSize';
                            error.statusCode = 403;
                            busboy.emit('error', error);
                            errors = true;
                        }
                    });

                    uploadResult = uploader.upload(file, {
                        type: mimeType,
                        filename: savedFilename
                    });
                });

                busboy.on('error', function (error) {
                    logger.error('UPLOAD ERROR', error);
                    if (isDone) return;
                    isDone = true;

                    req.unpipe(busboy);
                    _drainStream(req);
                    busboy.removeAllListeners();

                    return reject(error);
                });
                busboy.on('finish', async function () {
                    if (isDone) return;
                    if (!uploadResult) {
                        isDone = true;
                        const err = new Error('Missing file in upload request');
                        err.status = 400;
                        err.statusCode = 400;
                        return reject(err);
                    }
                    try {
                        const data = await uploadResult;
                        isDone = true;
                        if (accessPath) {
                            data.filename = accessPath.href;
                        }
                        const safeUploadData = {
                            link: data.filename,
                            size: data.size
                        };
                        if (formdata.name !== undefined) {
                            safeUploadData.name = formdata.name;
                        }
                        if (formdata.type !== undefined) {
                            safeUploadData.type = formdata.type;
                        }
                        return resolve(safeUploadData);
                    } catch (err) {
                        isDone = true;
                        return reject(err);
                    }
                });
                req.pipe(busboy);
            });
        }

    };

    const _delete = async function (pathname) {
        if (!pathname || typeof pathname !== 'string') {
            return;
        }
        const storageType = config.storage?.type?.toLowerCase();
        if (storageType === 's3') {
            const normalized = pathname.replace(/^\/+/, '');
            if (!normalized || normalized.includes('..')) {
                throw new Error('Invalid upload delete path');
            }
            return cosS3.deleteFile(normalized);
        } else if (storageType === 'local') {
            const appDir = __dirname.replace('/libs', '/public');
            const baseFolder = config.storage.baseFolder || appDir;
            const resolvedBase = path.resolve(baseFolder);
            const cleanRelative = pathname.replace(/^\/+/, '');
            const resolvedTarget = path.resolve(resolvedBase, cleanRelative);

            if (!resolvedTarget.startsWith(resolvedBase + path.sep)) {
                throw new Error('Invalid upload delete path traversal attempt');
            }

            return fs.unlinkAsync(resolvedTarget);
        }
    };

    const _isAllowedDownloadUrl = async function (fileUrl) {
        try {
            await ssrf.validateOutboundUrl(fileUrl, config, { requireAllowlist: true });
            return true;
        } catch {
            return false;
        }
    };

    return {
        upload: _upload,
        delete: _delete,
        isAllowedDownloadUrl: _isAllowedDownloadUrl
    };
};
