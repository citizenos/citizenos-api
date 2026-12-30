'use strict';

const path = require('path');
const _ = require('lodash');

const MAX_TEMPLATE_CACHE_SIZE = 200;
const SAFE_TEMPLATE_NAME_RE = /^[a-zA-Z0-9_-]{1,64}$/;
const SAFE_LANGUAGE_RE = /^[a-z]{2}(-[a-z]{2})?$/;

/**
 * Pure DB-free email template resolution, default branding options, and send-promise aggregator.
 * Phase 1 Task 4 of docs/DOMAIN_MODULARIZATION_PLAN.md.
 *
 * @param {object} deps Dependencies
 * @returns {object} Mail templates & helpers
 */
const createMailTemplates = function ({
    config,
    urlLib,
    fs,
    logger,
    templateRoot,
    templateRootLocal
}) {
    const emailHeaderLogoName = 'logo.png';
    const emailFooterImageName = 'together.png';
    let emailHeaderLogo = path.join(templateRoot, 'images/logo-email.png');
    const emailFooterImage = path.join(templateRoot, 'images/together.png');
    if (templateRootLocal && fs.existsSync(path.join(templateRootLocal, 'images/logo-email.png'))) {
        emailHeaderLogo = path.join(templateRootLocal, 'images/logo-email.png');
    }
    if (logger && typeof logger.debug === 'function') {
        logger.debug('Using email header logo from', emailHeaderLogo);
    }

    // Default e-mail sending options common to all e-mails
    // NOTE: ALWAYS CLONE (_.cloneDeep) this, do not modify!
    const defaultOptions = {
        images: [
            {
                name: emailHeaderLogoName,
                file: emailHeaderLogo
            },
            {
                name: emailFooterImageName,
                file: emailFooterImage
            }
        ],
        styles: config.email.styles,
        linkedData: {
            footerLinks: {
                linkToPlatform: config.email.linkToPlatform || urlLib.getFe(),
                linkToPrivacyPolicy: config.email.linkToPrivacyPolicy
            }
        },
        provider: {
            merge: {} // TODO: empty merge required until fix - https://github.com/bevacqua/campaign-mailgun/issues/1
        }
    };

    const socialItems = ['Twitter', 'LinkedIn', 'Facebook', 'Instagram', 'YouTube', 'GitHub'];
    socialItems.forEach((item) => {
        defaultOptions.images.push({
            name: `${item}.png`,
            file: path.join(templateRoot, `images/${item}.png`)
        });
    });

    const templateCache = new Map();

    const resolveTemplate = (template, language) => {
        if (typeof template !== 'string' || !SAFE_TEMPLATE_NAME_RE.test(template)) {
            throw new Error('Invalid email template name');
        }

        const rawLang = typeof language === 'string' ? language.toLowerCase() : 'en';
        const lang = SAFE_LANGUAGE_RE.test(rawLang) ? rawLang : 'en';

        const resolvedRoot = path.resolve(templateRoot);
        const pathTemplate = path.resolve(resolvedRoot, 'build', `${template}_${lang}.html`);
        const pathTemplateFallback = path.resolve(resolvedRoot, `${template}.html`);
        const pathTranslations = path.resolve(resolvedRoot, 'languages', `${lang}.json`);
        const pathTranslationsFallback = path.resolve(resolvedRoot, 'languages', 'en.json');

        for (const p of [pathTemplate, pathTemplateFallback, pathTranslations, pathTranslationsFallback]) {
            if (!p.startsWith(resolvedRoot + path.sep)) {
                throw new Error('Invalid email template path');
            }
        }

        const cachedTemplateObj = templateCache.get(pathTemplate);
        if (cachedTemplateObj) {
            return cachedTemplateObj;
        }

        const templateObj = {
            body: null,
            translations: null,
            language: lang
        };

        try {
            templateObj.body = fs.readFileSync(pathTemplate, { encoding: 'utf8' });
        } catch (e) {
            if (logger) {
                logger.debug(e);
                logger.warn('Could not read template using fallback instead!', pathTemplate, pathTemplateFallback);
            }
            templateObj.body = fs.readFileSync(pathTemplateFallback, { encoding: 'utf8' });
        }

        let fallbackTranslations = null;
        if (lang !== 'en') {
            try {
                fallbackTranslations = JSON.parse(fs.readFileSync(pathTranslationsFallback, { encoding: 'utf8' }));
            } catch (fallbackErr) {
                if (logger) {
                    logger.debug(fallbackErr);
                }
            }
        }

        try {
            const langTranslations = JSON.parse(fs.readFileSync(pathTranslations, { encoding: 'utf8' }));
            templateObj.translations = fallbackTranslations
                ? _.defaultsDeep({}, langTranslations, fallbackTranslations)
                : langTranslations;
        } catch (e) {
            if (logger) {
                logger.debug(e);
                logger.warn('Could not read translations using fallback instead!', pathTemplate, pathTemplateFallback);
            }
            templateObj.translations = fallbackTranslations || JSON.parse(fs.readFileSync(pathTranslationsFallback, { encoding: 'utf8' }));
        }

        if (templateCache.size >= MAX_TEMPLATE_CACHE_SIZE) {
            const oldestKey = templateCache.keys().next().value;
            templateCache.delete(oldestKey);
        }
        templateCache.set(pathTemplate, templateObj);

        return templateObj;
    };

    const handleAllPromises = async (emailPromises) => {
        const errors = [];
        const done = [];
        const results = await Promise.allSettled(emailPromises);
        results.forEach((inspection) => {
            if (inspection.status === 'rejected') {
                if (logger) {
                    logger.error('FAILED:', inspection.reason);
                }
                errors.push(inspection);
            } else if (inspection.value && inspection.value.status === 'rejected') {
                if (logger) {
                    logger.error('FAILED:', inspection.value.reason);
                }
                errors.push(inspection.value);
            } else {
                if (Array.isArray(inspection.value)) {
                    inspection.value.forEach((result) => {
                        if (result.status === 'ERROR') {
                            if (logger) {
                                logger.error('ERROR e-mail:', result.message);
                            }
                            errors.push({
                                state: 'rejected',
                                value: result.message
                            });
                        } else if (result.status === 'rejected') {
                            if (logger) {
                                logger.error('ERROR e-mail :', result.reason);
                            }
                            errors.push(result.reason);
                        }
                    });
                } else {
                    done.push({
                        state: 'success',
                        value: inspection.value
                    });
                }
            }
        });

        return {
            done,
            errors
        };
    };

    return {
        defaultOptions,
        getDefaultOptions: () => _.cloneDeep(defaultOptions),
        resolveTemplate,
        handleAllPromises
    };
};

module.exports = {
    SAFE_TEMPLATE_NAME_RE,
    createMailTemplates
};
