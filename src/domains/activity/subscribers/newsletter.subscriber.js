'use strict';

/**
 * Activity domain subscriber for `activity.newsletterRequested` events.
 * Allows `/api/newsletter` to enqueue or trigger newsletter batches asynchronously via EventBus/Outbox.
 *
 * @param {object} app Express/runtime app
 * @param {object} [deps] Optional injected dependencies
 * @param {object} [deps.emailComposer] Email composer service instance
 * @returns {Function} Unsubscribe function
 */
module.exports = function registerNewsletterSubscriber (app, { emailComposer } = {}) {
    const eventBus = app.get('eventBus');
    if (!eventBus || typeof eventBus.subscribe !== 'function') {
        return () => {};
    }
    const getEmailComposer = () => emailComposer || app.get('email');

    return eventBus.subscribe('activity.newsletterRequested', async (envelope) => {
        const newsletterName = envelope?.payload?.newsletterName;
        if (typeof newsletterName !== 'string' || !newsletterName.trim()) {
            return;
        }

        const resolvedEmail = getEmailComposer();
        if (resolvedEmail && typeof resolvedEmail.sendNewsletter === 'function') {
            return resolvedEmail.sendNewsletter(newsletterName);
        }
    });
};
