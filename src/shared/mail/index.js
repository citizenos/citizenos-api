'use strict';

const createEmailClient = require('./emailClient');
const { SAFE_TEMPLATE_NAME_RE, createMailTemplates } = require('./templates');

/**
 * Shared DB-free mail transport and template infrastructure module.
 * Phase 1 Task 4 of docs/DOMAIN_MODULARIZATION_PLAN.md.
 *
 * @param {object} app Express app
 * @returns {object} Mail transport & template helpers
 */
module.exports = function createMailModule(app) {
    const config = app.get('config');
    const urlLib = app.get('urlLib');
    const fs = app.get('fs');
    const logger = app.get('logger');
    const templateRoot = app.get('EMAIL_TEMPLATE_ROOT');
    const templateRootLocal = app.get('EMAIL_TEMPLATE_ROOT_LOCAL');

    const emailClient = createEmailClient(config.email);
    const templates = createMailTemplates({
        config,
        urlLib,
        fs,
        logger,
        templateRoot,
        templateRootLocal
    });

    return {
        SAFE_TEMPLATE_NAME_RE,
        emailClient,
        defaultOptions: templates.defaultOptions,
        getDefaultOptions: templates.getDefaultOptions,
        resolveTemplate: templates.resolveTemplate,
        handleAllPromises: templates.handleAllPromises
    };
};
