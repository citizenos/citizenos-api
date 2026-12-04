'use strict';

/**
 * Dependency container (transition adapter).
 *
 * Phase 0 of docs/DOMAIN_MODULARIZATION_PLAN.md: registrations are still mirrored to
 * `app.set/get`, so every existing `app.get('xService')` call keeps working while modules
 * are moved to explicit dependency passing.
 *
 * @param {object} app Express app
 * @returns {{register: Function, get: Function, has: Function}} container
 */
module.exports = function createContainer(app) {
    const registry = new Map();

    return {
        register(name, instance) {
            registry.set(name, instance);
            app.set(name, instance);

            return instance;
        },
        get(name) {
            if (!registry.has(name)) {
                throw new Error(`Container: "${name}" is not registered`);
            }

            return registry.get(name);
        },
        has(name) {
            return registry.has(name);
        }
    };
};
