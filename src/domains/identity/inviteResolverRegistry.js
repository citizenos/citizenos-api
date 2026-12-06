'use strict';

/**
 * Dependency Inversion registry allowing external domains (e.g. topic, group)
 * to register invite validators without identity importing their models.
 *
 * @returns {object}
 */
module.exports = function createInviteResolverRegistry () {
    const resolvers = new Map();

    const register = function (type, resolverFn) {
        if (!type || typeof type !== 'string') {
            throw new Error('Invite resolver type must be a non-empty string');
        }
        if (typeof resolverFn !== 'function') {
            throw new Error(`Invite resolver for "${type}" must be a function`);
        }
        resolvers.set(type, resolverFn);
    };

    const resolveValidInvite = async function (inviteId, userId) {
        if (!inviteId || typeof inviteId !== 'string') {
            return null;
        }
        for (const resolverFn of resolvers.values()) {
            const invite = await resolverFn(inviteId, userId);
            if (invite) {
                return invite;
            }
        }

        return null;
    };

    const listTypes = function () {
        return Array.from(resolvers.keys());
    };

    return {
        register,
        resolveValidInvite,
        listTypes
    };
};
