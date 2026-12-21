'use strict';

const DomainError = require('../../../shared/utils/DomainError');
const { parseLimit, parseOffset } = require('../../../shared/utils/pagination');

/**
 * Group member user listing queries.
 *
 * @param {object} app Express/container application instance
 * @returns {object}
 */
module.exports = function createGroupMembersService (app) {
    const models = app.get('models');
    const db = models.sequelize;
    const Group = models.Group;
    const GroupMemberUser = models.GroupMemberUser;

    const listPublicMemberUsers = async function ({ groupId, offset, limit, search, order, sortOrder }) {
        const group = await Group.findOne({
            where: {
                id: groupId,
                visibility: Group.VISIBILITY.public
            },
            attributes: ['id']
        });
        if (!group) {
            throw DomainError.notFound();
        }

        const limitDefault = 10;
        const limitMax = 100;
        const safeOffset = parseOffset(offset, 0);
        const safeLimit = parseLimit(limit, limitDefault, limitMax, { overMaxStrategy: 'clamp' });

        let safeSortOrder = sortOrder || 'ASC';
        if (safeSortOrder && ['asc', 'desc'].indexOf(safeSortOrder.toLowerCase()) === -1) {
            safeSortOrder = 'ASC';
        }

        const join = '';
        let sortSql = ' ORDER BY ';
        let where = '';
        if (search) {
            where = ' WHERE member.name ILIKE :search ';
        }
        if (order) {
            switch (order) {
                case 'name':
                    sortSql += ` member.name ${safeSortOrder} `;
                    break;
                case 'level':
                    sortSql += ` member."level"::"enum_GroupMemberUsers_level" ${safeSortOrder} `;
                    break;
                default:
                    sortSql += ' member.name ASC ';
            }
        } else {
            sortSql += ' member.name ASC ';
        }

        // Raw SQL: Complex query with aggregations/subqueries requiring raw SQL
        const members = await db
            .query(
                `
                SELECT
                    member.id,
                    member.name,
                    member.company,
                    member."imageUrl",
                    member.level,
                    member.invite,
                    MAX(a."updatedAt") AS "latestActivity",
                    count(*) OVER()::integer AS "countTotal"
                FROM (
                    SELECT
                            u.id,
                            u.name,
                            u.company,
                            u."imageUrl",
                            gm.level::text,
                            '{}' as invite
                        FROM "GroupMemberUsers" gm
                        JOIN "Users" u ON (u.id = gm."userId")
                        WHERE gm."groupId" = :groupId
                        AND gm."deletedAt" IS NULL
                        GROUP BY u.id, gm.level
                    ${join}
                ) as member
                LEFT JOIN "Activities" a ON member.id::text = a."actorId" AND ARRAY[:groupId] <@  a."groupIds"
                ${where}
                GROUP BY member.id, member.name, member.company, member."imageUrl", member.invite, member.level
                ${sortSql}
                    LIMIT :limit
                    OFFSET :offset
                    ;`,
                {
                    replacements: {
                        groupId,
                        limit: safeLimit,
                        offset: safeOffset,
                        search: `%${search}%`
                    },
                    type: db.QueryTypes.SELECT,
                    raw: true
                }
            );
        let countTotal = 0;
        if (members?.length) {
            countTotal = members[0].countTotal;
            members.forEach(function (member) {
                if (!member.invite) {
                    delete member.invite;
                }
                delete member.countTotal;
            });
        }

        return {
            countTotal,
            count: members.length,
            rows: members
        };
    };

    const listAuthMemberUsers = async function ({ groupId, isAdmin = false, offset, limit, search, orderBy, order, include }) {
        const limitDefault = 10;
        const limitMax = 100;
        const safeOffset = parseOffset(offset, 0);
        const safeLimit = parseLimit(limit, limitDefault, limitMax, { overMaxStrategy: 'clamp' });

        let safeSortOrder = order || 'ASC';
        if (safeSortOrder && ['asc', 'desc'].indexOf(safeSortOrder.toLowerCase()) === -1) {
            safeSortOrder = 'ASC';
        }

        let includeArr = include;
        if (includeArr && !Array.isArray(includeArr)) {
            includeArr = [includeArr];
        }
        let join = '';
        if (includeArr && isAdmin) {
            if (includeArr.indexOf('invite') > -1) {
                join += `
                UNION
                SELECT
                    u.id,
                    u.name,
                    u.company,
                    u.email,
                    u."imageUrl",
                    giu.level::text,
                    to_jsonb(giu) as invite
                FROM "GroupInviteUsers" giu
                JOIN "Users" u ON u.id = giu."userId"
                LEFT JOIN "UserConnections" uc ON (uc."userId" = giu."userId" AND uc."connectionId" = 'esteid')
                WHERE giu."groupId" = :groupId AND giu."deletedAt" IS NULL AND giu."expiresAt" > NOW()
                AND NOT EXISTS (
                    SELECT 1 FROM "GroupMemberUsers" gmu
                    WHERE gmu."groupId" = giu."groupId"
                      AND gmu."userId" = giu."userId"
                      AND gmu."deletedAt" IS NULL
                )
                GROUP BY giu.id, giu."creatorId", giu.level, giu."groupId", u.id
                `;
            }
        }

        let sortSql = ' ORDER BY ';
        let where = '';
        if (search) {
            where += ' WHERE member.name ILIKE :search ';
        }
        if (orderBy) {
            switch (orderBy) {
                case 'name':
                    sortSql += ` member.name ${safeSortOrder} `;
                    break;
                case 'level':
                    sortSql += ` member."level"::"enum_GroupMemberUsers_level" ${safeSortOrder} `;
                    break;
                default:
                    sortSql += ' member.name ASC ';
            }
        } else {
            sortSql += ' member.name ASC ';
        }

        let dataForAdmin = '';
        if (isAdmin) {
            dataForAdmin = `
            member.email,
            `;
        }
        // Raw SQL: Complex query with aggregations/subqueries requiring raw SQL
        const members = await db
            .query(
                `
                SELECT
                    member.id,
                    member.name,
                    member.company,
                    member."imageUrl",
                    member.level,
                    member.invite,
                    MAX(a."updatedAt") AS "latestActivity",
                    ${dataForAdmin}
                    count(*) OVER()::integer AS "countTotal"
                FROM (
                    SELECT
                            u.id,
                            u.name,
                            u.company,
                            u.email,
                            u."imageUrl",
                            gm.level::text,
                            '{}' as invite
                        FROM "GroupMemberUsers" gm
                        JOIN "Users" u ON (u.id = gm."userId")
                        WHERE gm."groupId" = :groupId
                        AND gm."deletedAt" IS NULL
                        GROUP BY u.id, gm.level
                    ${join}
                ) as member
                LEFT JOIN "Activities" a ON member.id::text = a."actorId" AND ARRAY[:groupId] <@  a."groupIds"
                LEFT JOIN "UserConnections" uc ON (uc."userId" = member.id AND uc."connectionId" = 'esteid')
                ${where}
                GROUP BY member.id, member.name, member.company, member.email, member."imageUrl", member.invite, member.level, uc."connectionData"
                ${sortSql}
                    LIMIT :limit
                    OFFSET :offset
                    ;`,
                {
                    replacements: {
                        groupId,
                        limit: safeLimit,
                        offset: safeOffset,
                        search: `%${search}%`
                    },
                    type: db.QueryTypes.SELECT,
                    raw: true
                }
            );

        let countTotal = 0;
        if (members?.length) {
            countTotal = members[0].countTotal;
            members.forEach(function (member) {
                if (!member.invite) {
                    delete member.invite;
                }
                if (!isAdmin || Object.keys(GroupMemberUser.LEVELS).indexOf('admin') === -1) {
                    delete member.email;
                } else if (member.invite?.id && member.email) {
                    member.email = member.email.replace(/^(.).*(?=@)/, '$1*****');
                }

                delete member.countTotal;
            });
        }

        return {
            countTotal,
            count: members.length,
            rows: members
        };
    };

    return {
        listPublicMemberUsers,
        listAuthMemberUsers
    };
};
