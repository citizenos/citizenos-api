'use strict';

/**
 * Convert HTML to docx
 */

const docx = require('docx');

// Used to create docx files
const htmlparser = require('htmlparser2');
const decode = require('html-entities').decode;
const fs = require('fs');
const fsExtra = require('fs-extra');
const https = require('https');
const path = require('path');
const { imageSize } = require('image-size');
const mime = require('mime-types');
const config = require('config');
const ssrf = require('./ssrf');
const { AlignmentType, Document, HeadingLevel, Packer, Paragraph, TextRun, ImageRun, ExternalHyperlink, LevelFormat } = docx;

const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const IMAGE_FETCH_TIMEOUT_MS = 5000;

const _addStyles = function (params) {
    params.styles = {
        paragraphStyles: [{
            id: 'code',
            name: 'code',
            basedOn: 'Normal',
            next: 'Normal',
            run: {
                size: 24,
                font: 'Courier New'
            }
        }]
    }
    params.numbering = {
        config: [
            {
                reference: "numberLi",
                levels: [
                    {
                        level: 0,
                        text: "%1.",
                        format: "decimal",
                        alignment: AlignmentType.LEFT,
                    },
                    {
                        level: 1,
                        text: "%1.%1.",
                        format: "decimal",
                        alignment: AlignmentType.LEFT,
                    },
                    {
                        level: 2,
                        text: "%1.%1.%1",
                        format: "decimal",
                        alignment: AlignmentType.LEFT,
                    },
                ],
            },
            {
                reference: "bullet",
                levels: [
                    {
                        level: 0,
                        format: LevelFormat.BULLET,
                        alignment: AlignmentType.LEFT,
                        style: {
                            paragraph: {
                                indent: {
                                    left: 720,
                                    hanging: 260
                                },
                            },
                        },
                    },
                    {
                        level: 1,
                        format: LevelFormat.BULLET,
                        alignment: AlignmentType.LEFT,
                        style: {
                            paragraph: {
                                indent: {
                                    left: 1440,
                                    hanging: 980
                                },
                            },
                        },
                    },
                    {
                        level: 2,
                        format: LevelFormat.BULLET,
                        alignment: AlignmentType.LEFT,
                        style: {
                            paragraph: {
                                indent: {
                                    left: 2160,
                                    hanging: 1700
                                },
                            },
                        },
                    },
                ],
            },
        ],
    }
};

const colors = {
    black: '000000',
    red: 'FF0000',
    green: '008000',
    blue: '0000FF',
    yellow: 'FFFF00',
    orange: 'FFA500'
};

const findItemByProperty = function (items, text, property) {
    property = property || 'name';
    if (!items) {
        return;
    }

    for (const item of items) {
        // Test current object
        if (item[property] === text) {
            return item;
        }

        // Test children recursively
        const child = findItemByProperty(item.children, text, property);
        if (child) {
            return child;
        }
    }
};

const getFilesPath = function (pathIn) {
    let pathOut = pathIn || 'files';
    if (path.basename(pathOut).indexOf('.') > -1) {
        pathOut = pathOut.replace(path.basename(pathOut), '');
    }

    return pathOut;
};

const getFileNameFromPath = function (path) {
    if (!path) {
        return null;
    }
    const pathSanitized = path.replace(/\\/g, '_');
    if (pathSanitized.indexOf('data') === 0) {
        const name = pathSanitized.split(';base64,').pop().substr(0, 7).replace(/\//g, '_');
        const extension = pathSanitized.split(';base64,')[0].split('/')[1];
        return name + '.' + extension;
    }

    return pathSanitized.split('/').pop().split('#')[0].split('?')[0];
};

const validateFilename = (name) => {
    const mimetype = mime.lookup(name);
    if (mimetype && mimetype.indexOf('image/') === 0) {
        return true;
    }

    return false;
}
const getImageFile = async function (url, dirpath) {
    const fileDirPath = getFilesPath(dirpath);
    const resolvedDir = path.resolve(fileDirPath);

    await fsExtra.ensureDir(resolvedDir, { mode: '0760' });

    const rawFilename = getFileNameFromPath(url);
    const filename = rawFilename ? path.basename(rawFilename) : '';
    if (!filename || !validateFilename(filename)) {
        return false;
    }

    const resolvedFile = path.resolve(resolvedDir, filename);
    if (!resolvedFile.startsWith(resolvedDir + path.sep)) {
        return false;
    }

    if (url.indexOf('data:') === 0) {
        const parts = url.split(';base64,');
        if (parts.length !== 2) {
            return false;
        }
        const imageData = parts.pop();
        const estimatedBytes = Math.floor((imageData.length * 3) / 4);
        if (estimatedBytes > MAX_IMAGE_BYTES) {
            throw new Error('Embedded image exceeds maximum allowed size');
        }
        await fsExtra.writeFile(resolvedFile, imageData, { encoding: 'base64' });
        return resolvedFile;
    }

    await ssrf.validateOutboundUrl(url, config, { requireAllowlist: true });

    return new Promise(function (resolve, reject) {
        let settled = false;
        const cleanupAndReject = (err) => {
            if (settled) return;
            settled = true;
            fs.unlink(resolvedFile, () => reject(err));
        };

        const req = https.get(url, { timeout: IMAGE_FETCH_TIMEOUT_MS }, function (response) {
            if (response.statusCode !== 200) {
                response.resume();
                return cleanupAndReject(new Error(`Unexpected HTTP status ${response.statusCode} while fetching image`));
            }

            const contentType = String(response.headers['content-type'] || '').toLowerCase();
            if (!contentType.startsWith('image/')) {
                response.resume();
                return cleanupAndReject(new Error('Remote resource is not an image'));
            }

            const contentLength = Number(response.headers['content-length']);
            if (!Number.isNaN(contentLength) && contentLength > MAX_IMAGE_BYTES) {
                response.resume();
                return cleanupAndReject(new Error('Remote image exceeds maximum allowed size'));
            }

            let receivedBytes = 0;
            const file = fs.createWriteStream(resolvedFile);

            response.on('data', (chunk) => {
                receivedBytes += chunk.length;
                if (receivedBytes > MAX_IMAGE_BYTES) {
                    response.destroy();
                    file.destroy();
                    cleanupAndReject(new Error('Remote image stream exceeded maximum allowed size'));
                }
            });

            file.on('error', cleanupAndReject);
            response.on('error', cleanupAndReject);

            file.on('finish', function () {
                if (settled) return;
                settled = true;
                file.close(() => resolve(resolvedFile));
            });

            response.pipe(file);
        });

        req.on('timeout', () => {
            req.destroy(new Error('Image fetch timed out'));
        });

        req.on('error', cleanupAndReject);
    });
};

const findItemByClass = function (item, className) {
    if (!item) {
        return;
    }
    if (item.attribs && item.attribs.class === className) {
        return item;
    }
    if (item.children) {
        for (let i = 0; i < item.children.length; i++) {
            const citem = item.children[i];
            // Test current object
            if (citem.attribs && citem.attribs.class === className) {
                return citem;
            }

            // Test children recursively
            const child = findItemByClass(citem, className);
            if (child) {
                i = item.children.length;

                return child;
            }
        }
    }


};

/**
 * @param {string} html  Html of the document
 * @param {string} title title of the docx document
 * @param {string} resPath Path where to save the docx
 * @returns {object} Html to docx object
 */
function CosHtmlToDocx(html, title, intro, resPath) {
    this.html = html;
    this.path = resPath;
    const finalParagraphs = [];
    if (title) {
        finalParagraphs.push(new Paragraph({
            text: title,
            heading: HeadingLevel.HEADING_1
        }));
    }
    if (intro) {
        finalParagraphs.push(new Paragraph({
            children: [
                new TextRun({
                    text: intro,
                    bold: true
                })
            ]
        }));
    }
    let params = {
        creator: 'citizenos.com',
        sections: []
    };
    if (title) {
        params.title = title;
    }
    _addStyles(params);

    const _isElement = (element, name) => {
        if (element.type === 'tag' && element.name) {
            return element.name === name;
        }

        return false;
    }

    const _isHeadingElement = (element) => {
        if (element.name) {
            return element.name.match(/h+[0-6]/gi);
        }

        return false;
    };

    const _isAlignmentElement = (element) => {
        let isAlign = false;
        if (element.attribs && element.attribs.class) {
            ['left', 'center', 'right'].forEach((align) => {
                if (element.attribs.class.indexOf(align) > -1) {
                    isAlign = true;
                }
            })
        }
        if (!isAlign && element.attribs && element.attribs.style) {
            isAlign = element.attribs.style.indexOf('text-align') > -1;
        }

        return isAlign;
    };

    const _isColorElement = (element) => {
        if (element.attribs && element.attribs.class) {
            return /color:[a-z]*/gi.test(element.attribs.class);
        }

        return false;
    };

    const _isListElement = (element) => {
        return (_isElement(element, 'ul') || _isElement(element, 'ol') || _isElement(element, 'li'));
    };

    const _isTextElement = (element) => {
        if (element.type === 'text') {
            return true;
        } else {
            const textelem = ['s', 'u', 'sup', 'em', 'strong', 'span', 'a'].filter((v) => {
                return _isElement(element, v) === true;
            });

            if (textelem.length || _isColorElement(element) || _isFontSizeElement(element))
                return true;

            return false;
        }
    };

    const _isParagraphElement = (element) => {
        return !_isTextElement(element);
    };

    const _isIndentListElement = (element) => {
        const item = findItemByClass(element, 'indent');

        if (item) {
            return true;
        }

        return false;
    };

    const _isBulletListElement = (element) => {
        return _isElement(element, 'ul') && element.attribs && element.attribs.class === 'bullet';
    };

    const _isFontSizeElement = (element) => {
        return Boolean(
            (element.attribs?.class && element.attribs.class.match(/font-size/g))
            || (element.attribs?.style && element.attribs.style.match(/font-size/i))
        );
    };

    const _isFootNoteElement = (element) => {
        return element.attribs && element.attribs.class && element.attribs.class.match(/fnEndLine/g);
    };

    const _handleHeadingAttributes = (element, attribs) => {
        if (_isHeadingElement(element)) {
            attribs.heading = HeadingLevel['HEADING_' + element.name.replace('h', '')]
        }
    };

    const _handleCodeAttributes = (element, attribs) => {
        if (_isElement(element, 'code')) {
            attribs.style = 'code';
        }
    }

    const _handleAlignAttributes = (element, attribs) => {
        if (_isAlignmentElement(element)) {
            const classMatch = element.attribs?.class?.match(/(?:text-align:)([a-zA-Z]*)/i);
            let alignment = classMatch ? classMatch[1] : null;
            ['left', 'center', 'right'].forEach((align) => {
                if (element.attribs?.class && element.attribs.class.indexOf(align) > -1) {
                    alignment = align;
                }
            });

            if (!alignment && element.attribs?.style) {
                const styleMatch = element.attribs.style.match(/(?:text-align:\s*)([a-zA-Z]+)/i);
                if (styleMatch && styleMatch[1]) {
                    alignment = styleMatch[1];
                }
            }
            if (typeof alignment === 'string' && AlignmentType[alignment.toUpperCase()]) {
                attribs.alignment = AlignmentType[alignment.toUpperCase()];
            }
        }
    };

    const _getElementFontSizeFromStyle = (element) => {
        const sizeMatch = element.attribs?.class?.match(/(?:font-size:)([0-9]*)/i)
            || element.attribs?.style?.match(/(?:font-size:\s*)([0-9]+)/i);
        if (sizeMatch && sizeMatch[1]) {
            const pts = (Math.round(sizeMatch[1] * 0.75 * 2) / 2).toFixed(1); // pixels to pts

            return pts * 2; // pts to half pts
        }
    };

    const _getItemDepth = (item, depth, isList) => {
        depth = depth || 0;
        if (item.parent && item.parent.name !== 'body') {
            if (!isList || (isList === true && _isListElement(item.parent) && item.parent.name !== 'li')) {
                depth++;
            }

            return _getItemDepth(item.parent, depth, isList);
        } else if (isList) {
            return depth;
        }
    };

    const _handleListElementAttributes = (element, attribs) => {
        let depth = null;
        if (_isBulletListElement(element)) {
            depth = _getItemDepth(element, null, true);
            if (!attribs.bullet)
                attribs.numbering = {
                    reference: "bullet",
                    level: depth
                };
        } else if (element.name && element.name === 'ol') {
            depth = _getItemDepth(element, null, true);
            if (!attribs.numbering)
                attribs.numbering = {
                    reference: "numberLi",
                    level: depth
                };
        } else if (_isIndentListElement(element)) {
            depth = _getItemDepth(element, null, true);
            if (!attribs.bullet)
                attribs.indent = { level: depth };
        }
    }

    const scaleImage = (imgPath, imgBuffer) => {
        try {
            const rawDimensions = imageSize(imgBuffer);
            const dimensions = {
                width: rawDimensions.width,
                height: rawDimensions.height
            };
            if (dimensions.width > 605) {
                const scale = (605 / dimensions.width) * 100 / 100;
                dimensions.width = Math.round(dimensions.width * scale);
                dimensions.height = Math.round(dimensions.height * scale);
            }

            return dimensions;
        } catch {
            fs.unlink(imgPath, () => {});
            return null;
        }

    };

    const _getParagraphStyle = async function (item, attributes) {
        if (!attributes) {
            attributes = {};
        }
        _handleHeadingAttributes(item, attributes);
        _handleCodeAttributes(item, attributes);
        _handleAlignAttributes(item, attributes);
        _handleListElementAttributes(item, attributes);

        if (_isElement(item, 'img')) {
            const imgPath = item.attribs?.src ? await getImageFile(item.attribs.src, resPath) : null;
            if (imgPath) {
                const imgBuffer = fs.readFileSync(imgPath);
                const imagesize = scaleImage(imgPath, imgBuffer);
                if (imagesize && imagesize.width && imagesize.height) {
                    const image = {
                        children: [
                            new ImageRun({
                                data: imgBuffer,
                                transformation: {
                                    width: imagesize.width,
                                    height: imagesize.height,
                                },
                            })
                        ]
                    };

                    finalParagraphs.push(new Paragraph(image));
                }
            }

            return null;
        }

        if (item.parent && item.parent.name !== 'body') {
            return await _getParagraphStyle(item.parent, attributes);
        }

        return attributes;
    };

    const _getTextWithFormat = async function (item, children, attributes) {
        if (!attributes) {
            attributes = {};
        }

        if (_isColorElement(item)) {
            const colorName = item.attribs.class.split('color:')[1];
            attributes.color = colors[colorName];
        } else if (_isElement(item, 'strong')) {
            attributes.bold = true;
        } else if (_isElement(item, 'sup')) {
            attributes.superScript = true;
        } else if (_isElement(item, 'em')) {
            attributes.italics = true;
        } else if (_isElement(item, 'u')) {
            attributes.underline = {};
        } else if (_isElement(item, 's')) {
            attributes.strike = {};
        } else if (_isFontSizeElement(item)) {
            attributes.size = _getElementFontSizeFromStyle(item);
        } else if (_isFootNoteElement(item)) {
            attributes.size = 17;
        } else if (_isElement(item, 'a')) {
            attributes.link = item.attribs.href;
            attributes.style = "Hyperlink";
        }

        if (item.type === 'text') {
            const textNode = attributes;
            textNode.text = decode(item.data);

            if (attributes.superScript && item.parent.name !== 'sup') {
                delete attributes.superScript;
            } else {
                children.push(new TextRun(textNode));
            }
        }
        if (item.children) {
            const linkChildren = [];
            for await (let gc of item.children) {
                if (_isElement(item, 'a')) {
                    await _getTextWithFormat(gc, linkChildren, attributes);
                }
                else if (!_isListElement(gc)) {
                    await _getTextWithFormat(gc, children, attributes);
                }
            }

            if (_isElement(item, 'a')) {
                children.push(new ExternalHyperlink({
                    children: linkChildren,
                    link: attributes.link,
                }));
            }
        } else {
            return attributes;
        }
    };

    const _childTagToFormat = async function (child, properties, isList) {

        await _getParagraphStyle(child, properties);
        if (child.children) {
            for await (const gchild of child.children) {
                await _getParagraphStyle(gchild, properties);
                await _getTextWithFormat(gchild, properties.children, null, isList);
            }
        }

        return properties;

    };

    const _listItems = function (element, items) {
        items = items || [];
        if (element.children) {
            for (const child of element.children) {
                if (_isTextElement(child) && element.name === 'li') {
                    items.push(element);

                    return items;
                } else if (_isHeadingElement(child) && element.name === 'li') {
                    items.push(child);

                    return items;
                }

                items = _listItems(child, items);
            }
        }

        return items;
    };

    const _listElementHandler = async function (element) {
        const liItems = _listItems(element);
        if (!liItems) return;
        for await (const li of liItems) {
            const children = [];
            await _getTextWithFormat(li, children);
            const paragrpahProperties = await _getParagraphStyle(li);
            paragrpahProperties.children = children

            finalParagraphs.push(new Paragraph(paragrpahProperties));

            if (li.children) {
                for await (const lic of li.children) {
                    await _listElementHandler(lic);
                }
            }
        }
    };


    /**
     * Iterates through all paragraphs and texts to return final structure and formatting of the document
     *
     * @param {array} paragraphs objects with formatting values
     *
     * @returns {Promise} Promise
     * @private
     */
    const _handleParserResult = async function (result) {
        const body = findItemByProperty(result, 'body');
        if (body && body.children) {
            let paragraphProperties;
            for await (const tag of body.children) {
                if (_isListElement(tag)) {
                    if (paragraphProperties) {
                        finalParagraphs.push(new Paragraph(paragraphProperties));
                        paragraphProperties = null;
                    }

                    await _listElementHandler(tag);
                } else if (_isParagraphElement(tag)) {
                    if (paragraphProperties) {
                        finalParagraphs.push(new Paragraph(paragraphProperties));
                        paragraphProperties = null;
                    }
                    const properties = await _childTagToFormat(tag, {
                        children: []
                    });
                    if (properties)
                        finalParagraphs.push(new Paragraph(properties))
                } else if (_isTextElement(tag)) {
                    if (!paragraphProperties) {
                        paragraphProperties = {
                            children: []
                        }
                    }
                    await _getTextWithFormat(tag, paragraphProperties.children);
                }
            }
            if (paragraphProperties)
                finalParagraphs.push(new Paragraph(paragraphProperties));
        }
    }

    /**
     * Return docx from input html
     *
     * @param {text} [html] text
     *
     * @returns {Promise}
     *
     * @public
     */

    this.processHTML = async function (html) {
        const processHtml = this.html || html;
        return new Promise(function (resolve, reject) {
            const handler = new htmlparser.DefaultHandler(async function (err, result) {
                if (err) {
                    return reject(err);
                }
                try {
                    await _handleParserResult(result);
                    params.sections = [{ children: finalParagraphs }];

                    const finalDoc = new Document(params);
                    const b64string = await Packer.toBase64String(finalDoc);
                    const buffer = Buffer.from(b64string, 'base64');

                    return resolve(buffer);
                } catch (handlerErr) {
                    return reject(handlerErr);
                }
            });
            const parser = new htmlparser.Parser(handler);
            parser.parseComplete(processHtml);
        })

    };
}


module.exports = CosHtmlToDocx;
