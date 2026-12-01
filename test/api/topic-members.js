'use strict';
// topic-members.js - Topic member management

const _isMainTestFile = process.argv.some(arg => arg.endsWith(require('path').basename(__filename))) || process.argv.includes('test') || process.argv.includes('test/');

const chai = require('chai');
chai.use(require('chai-datetime'));
chai.use(require('chai-shallow-deep-equal'));
chai.use(require('chai-uuid'));
const assert = chai.assert;
const request = require('supertest');
const app = require('../../app');

const models = app.get('models');
const etherpadClient = app.get('etherpadClient');
const cosSignature = app.get('cosSignature');
const shared = require('../utils/shared');
const userLib = require('./lib/user')(app);
const memberLib = require('./lib/members')(app);
const groupLib = require('./group');
const GroupMemberUser = models.GroupMemberUser;
const Topic = models.Topic;
const TopicMemberUser = models.TopicMemberUser;
const TopicMemberGroup = models.TopicMemberGroup;

const topicHelper = require('./lib/topicHelper');
const {
    _topicMemberGroupsCreate,
    _topicMemberGroupsDelete,
    _topicMemberGroupsUpdate,
    _topicMemberUsersDelete,
    _topicMemberUsersUpdate,
    topicCreate,
    topicMemberGroupsCreate,
    topicMemberGroupsDelete,
    topicMemberGroupsUpdate,
    topicMemberUsersDelete,
    topicMemberUsersUpdate,
    topicMembersGroupsList,
    topicMembersList,
    topicMembersUsersList,
    topicRead,
    topicReadUnauth
} = topicHelper;

if (_isMainTestFile) suite('Users', function () {

    suiteSetup(async function () {
        return shared.syncDb();
    });

    // API - /api/users/:userId/topics*
    suite('Topics', function () {

    let originalCreateVoteFiles;
    let originalGetHTMLAsync;

    suiteSetup(function () {
        // Store original if it exists
        originalGetHTMLAsync = etherpadClient.getHTMLAsync;

        originalCreateVoteFiles = cosSignature.createVoteFiles;
        cosSignature.createVoteFiles = async function () {
            return Promise.resolve();
        };
    });

    suiteTeardown(function () {
        cosSignature.createVoteFiles = originalCreateVoteFiles;
        if (originalGetHTMLAsync) {
            etherpadClient.getHTMLAsync = originalGetHTMLAsync;
        }
    });

        suite('Members', function () {

            suite('List', function () {
                const agent = request.agent(app);
                const agent2 = request.agent(app);
                const agentTopicMemberUser = request.agent(app);

                let user;
                let user2;
                let user3;

                let group;
                let group2;
                const groupMemberIds = [];

                let topic;
                let topicMemberUser;

                const topicMemberUserLevel = TopicMemberUser.LEVELS.edit;
                const topicMemberGroupLevel = TopicMemberGroup.LEVELS.read;

                suiteSetup(async function () {
                    user = await userLib.createUserAndLogin(agent, null, null, null);
                    user2 = await userLib.createUserAndLogin(agent2, null, null, null);
                });

                setup(async function () {
                    topic = (await topicCreate(agent, user.id)).body.data;
                    group = (await groupLib.create(agent, user.id, 'Topic List Test Group', null, null)).body.data;
                    topicMemberUser = await userLib.createUserAndLogin(agentTopicMemberUser, null, null, null);
                    user3 = (await userLib.createUser(request.agent(app), null, null, null));
                    group2 = (await groupLib.create(agent2, user2.id, 'Topic List Test Group2', null, null)).body.data;
                    const members = [
                        {
                            userId: user.id,
                            level: GroupMemberUser.LEVELS.admin
                        }
                    ];

                    await memberLib.groupMemberUsersCreate(group2.id, members);
                    groupMemberIds.push(user.id);
                    const member = {
                        groupId: group.id,
                        level: topicMemberGroupLevel
                    };

                    await topicMemberGroupsCreate(agent, user.id, topic.id, member);
                    const memberUser = {
                        userId: topicMemberUser.id,
                        level: topicMemberUserLevel
                    };

                    await memberLib.topicMemberUsersCreate(topic.id, [memberUser]);
                    const memberGroup = {
                        userId: user3.id,
                        level: GroupMemberUser.LEVELS.read
                    };

                    await memberLib.groupMemberUsersCreate(group.id, [memberGroup]);
                    groupMemberIds.push(user3.id);

                    const member2 = {
                        groupId: group2.id,
                        level: topicMemberGroupLevel
                    };

                    const result = await topicMemberGroupsCreate(agent, user.id, topic.id, member2);
                    if (result && result.body.status.code === 20100) {
                        await groupLib.memberUsersDelete(agent2, user2.id, group2.id, user.id);
                    }
                });

                test('Success', async function () {
                    const list = (await topicMembersList(agent, user.id, topic.id)).body.data;

                    const groups = list.groups;

                    assert.equal(groups.count, 2);
                    assert.equal(groups.rows.length, 2);

                    const groupRes = groups.rows.find((g) => { return g.id === group.id });
                    assert.equal(groupRes.name, group.name);
                    assert.equal(groupRes.level, topicMemberGroupLevel);
                    assert.equal(groupRes.permission.level, TopicMemberGroup.LEVELS.admin);

                    const group2Res = groups.rows.find((g) => { return g.id === group2.id });
                    assert.isNull(group2Res.name);
                    assert.equal(group2Res.level, topicMemberGroupLevel);
                    assert.isNull(group2Res.permission.level);

                    const users = list.users;

                    assert.equal(users.count, 4);
                    assert.equal(users.rows.length, 4);

                    let adminUser = null;
                    const memberUsers = [];

                    for (let i = 0; i < users.rows.length; i++) {
                        if (users.rows[i].level === TopicMemberUser.LEVELS.admin) {
                            adminUser = users.rows[i];
                        } else {
                            memberUsers.push(users.rows[i]);
                        }
                    }
                    assert.equal(adminUser.id, user.id);
                    assert.property(adminUser, 'name');
                    assert.equal(adminUser.level, TopicMemberUser.LEVELS.admin);

                    let topicMemberUserReturned = 0;
                    memberUsers.forEach(function (memberUser) {
                        if (memberUser.id === topicMemberUser.id) {
                            topicMemberUserReturned = 1;
                            assert.equal(memberUser.level, topicMemberUserLevel);
                        } else {
                            assert.equal(memberUser.level, topicMemberGroupLevel);
                        }
                        assert.property(memberUser, 'name');
                    });
                    assert.equal(topicMemberUserReturned, 1);
                });

                test('Success - non-admin User - MUST NOT show extended User data (email, phone etc) for NON admin member - https://github.com/citizenos/citizenos-fe/issues/670', async function () {
                    const list = (await topicMembersList(agentTopicMemberUser, topicMemberUser.id, topic.id)).body.data;

                    list.users.rows.forEach(function (user) {
                        assert.notProperty(user, 'email');
                        assert.notProperty(user, 'pid');
                        assert.notProperty(user, 'phoneNumber');
                    });
                });

                suite('Users', function () {

                    test('Success', async function () {
                        const users = (await topicMembersUsersList(agent, user.id, topic.id, null, null, null, 'name', 'ASC')).body.data;
                        let groupExistsCount = 0;
                        assert.equal(users.countTotal, users.count);
                        delete users.countTotal;

                        users.rows.forEach(function (memberUser) {
                            assert.property(memberUser, 'groups');
                            memberUser.groups.rows.forEach(function (userGroup) {
                                if (userGroup.id === group.id) {
                                    groupExistsCount++;
                                    assert.include(groupMemberIds, memberUser.id);
                                    assert.equal(userGroup.name, group.name);
                                    assert.property(userGroup, 'level');
                                }
                            });
                        });

                        assert.equal(groupExistsCount, 2);
                        const memberUsers = (await topicMembersList(agent, user.id, topic.id)).body.data.users;
                        users.rows.forEach(function (user) {
                            delete user.groups;
                        });
                        assert.deepEqual(users, memberUsers);
                    });

                    test('Success - with search', async function () {
                        const allUsers = (await topicMembersUsersList(agent, user.id, topic.id, 1)).body.data;
                        assert.equal(allUsers.countTotal, 4);
                        assert.equal(allUsers.rows.length, 1);
                        const searchString = user.name.split(' ')[1];
                        const users = (await topicMembersUsersList(agent, user.id, topic.id, 1, null, searchString)).body.data;
                        let groupExistsCount = 0;

                        assert.equal(users.countTotal, 1);
                        assert.equal(users.rows.length, 1);

                        delete users.countTotal;

                        users.rows.forEach(function (memberUser) {
                            assert.property(memberUser, 'groups');
                            assert.isAbove(memberUser.name.toLowerCase().indexOf(searchString.toLowerCase()), -1);
                            memberUser.groups.rows.forEach(function (userGroup) {
                                if (userGroup.id === group.id) {
                                    groupExistsCount++;
                                    assert.include(groupMemberIds, memberUser.id);
                                    assert.equal(userGroup.name, group.name);
                                    assert.property(userGroup, 'level');
                                }
                            });
                        });

                        assert.equal(groupExistsCount, 1);
                    });

                    test('Success - use invalid sortOrder', async function () {
                        const users = (await topicMembersUsersList(agent, user.id, topic.id, null, null, null, 'name', 'lol')).body.data;
                        let groupExistsCount = 0;
                        assert.equal(users.countTotal, users.count);
                        delete users.countTotal;

                        users.rows.forEach(function (memberUser) {
                            assert.property(memberUser, 'groups');
                            memberUser.groups.rows.forEach(function (userGroup) {
                                if (userGroup.id === group.id) {
                                    groupExistsCount++;
                                    assert.include(groupMemberIds, memberUser.id);
                                    assert.equal(userGroup.name, group.name);
                                    assert.property(userGroup, 'level');
                                }
                            });
                        });

                        assert.equal(groupExistsCount, 2);
                        const memberUsers = (await topicMembersList(agent, user.id, topic.id)).body.data.users;
                        users.rows.forEach(function (user) {
                            delete user.groups;
                        });
                        assert.deepEqual(users, memberUsers);
                    });
                });

                suite('Groups', function () {

                    test('Success', async function () {
                        const groups = (await topicMembersGroupsList(agent, user.id, topic.id)).body.data;
                        assert.equal(groups.count, groups.countTotal);
                        delete groups.countTotal;
                        const memberGroups = (await topicMembersList(agent, user.id, topic.id)).body.data.groups;
                        assert.deepEqual(groups, memberGroups);
                    });

                    test('Success - with search', async function () {
                        const groups = (await topicMembersGroupsList(agent, user.id, topic.id)).body.data;
                        assert.equal(groups.count, 2);
                        assert.equal(groups.countTotal, 2);
                        const searchString = group.name.split(' ')[1];
                        const groups2 = (await topicMembersGroupsList(agent, user.id, topic.id, 2, null, searchString, 'level', 'DESC')).body.data;
                        assert.equal(1, groups2.count);
                        assert.equal(1, groups2.countTotal);
                        assert.isAbove(groups2.rows[0].name.toLowerCase().indexOf(searchString.toLowerCase()), -1);
                    });

                });
            });

            suite('Users', function () {
                suite('Update', function () {
                    const agent = request.agent(app);
                    const email = 'test_topicmuu' + new Date().getTime() + '@test.ee';
                    const password = 'testPassword123';

                    const memberEmail = 'test_topicmu_m' + new Date().getTime() + '@test.ee';
                    const memberPassword = 'testPassword123';

                    let user;
                    let member;
                    let topic;

                    suiteSetup(async function () {
                        member = await userLib.createUser(agent, memberEmail, memberPassword, null);
                        user = await userLib.createUserAndLogin(agent, email, password, null);
                        topic = (await topicCreate(agent, user.id)).body.data;

                        const memberToAdd = {
                            userId: member.id,
                            level: TopicMemberUser.LEVELS.read
                        };

                        await memberLib.topicMemberUsersCreate(topic.id, [memberToAdd]);
                    });

                    test('Success - update member User', async function () {
                        const newLevel = TopicMemberUser.LEVELS.admin;

                        await topicMemberUsersUpdate(agent, user.id, topic.id, member.id, newLevel);

                        const tm = await TopicMemberUser.findOne({
                            where: {
                                topicId: topic.id,
                                userId: member.id
                            }
                        });

                        assert.equal(tm.userId, member.id);
                        assert.equal(tm.level, TopicMemberUser.LEVELS.admin);
                    });

                    test('Fail - Forbidden - at least admin permissions required', async function () {
                        const agent = request.agent(app);
                        const u = await userLib.createUserAndLogin(agent, null, null, null);
                        await _topicMemberUsersUpdate(agent, u.id, topic.id, member.id, TopicMemberUser.LEVELS.admin, 403);
                    });

                });

                suite('Delete', function () {
                    let agent;
                    let email;
                    let password;

                    let memberAgent;
                    let memberEmail;
                    let memberPassword;

                    let user;
                    let member;
                    let topic;

                    setup(async function () {
                        agent = request.agent(app);
                        email = 'test_topicmud' + new Date().getTime() + '@test.ee';
                        password = 'testPassword123';

                        memberAgent = request.agent(app);
                        memberEmail = 'test_topicmd_m' + new Date().getTime() + '@test.ee';
                        memberPassword = 'testPassword123';

                        member = await userLib.createUserAndLogin(memberAgent, memberEmail, memberPassword, null);
                        user = await userLib.createUserAndLogin(agent, email, password, null);
                        topic = (await topicCreate(agent, user.id)).body.data;
                        const memberToAdd = {
                            userId: member.id,
                            level: TopicMemberUser.LEVELS.read
                        };

                        await memberLib.topicMemberUsersCreate(topic.id, [memberToAdd]);
                    });

                    test('Success - 20000 - delete member User', async function () {
                        const topicRead1 = (await topicRead(agent, user.id, topic.id, null)).body.data;
                        assert.equal(topicRead1.members.users.count, 2);

                        await topicMemberUsersDelete(agent, user.id, topic.id, member.id);
                        const topicRead2 = (await topicRead(agent, user.id, topic.id, null)).body.data;
                        assert.equal(topicRead2.members.users.count, 1);
                    });

                    test('Success - 20000 - User leaves Topic', async function () {
                        const usersList1 = (await topicMembersUsersList(agent, user.id, topic.id)).body.data;
                        assert.equal(usersList1.count, 2);
                        assert.equal(usersList1.rows.length, 2);

                        await topicMemberUsersDelete(memberAgent, member.id, topic.id, member.id);

                        const usersList = (await topicMembersUsersList(agent, user.id, topic.id)).body.data;
                        assert.equal(usersList.count, 1);
                        assert.equal(usersList.rows.length, 1);
                    });

                    test('Success - add member update to admin and remove other admin', async function () {
                        const userWithInsufficientPermissionsAgent = request.agent(app);
                        let memberUser;
                        memberUser = await userLib.createUserAndLogin(userWithInsufficientPermissionsAgent, null, null, null);
                        const memberToAdd = {
                            userId: memberUser.id,
                            level: TopicMemberUser.LEVELS.read
                        };

                        await memberLib.topicMemberUsersCreate(topic.id, [memberToAdd]);

                        await _topicMemberUsersDelete(userWithInsufficientPermissionsAgent, memberToAdd.id, topic.id, member.id, 403);
                        const newLevel = TopicMemberUser.LEVELS.admin;

                        await topicMemberUsersUpdate(agent, user.id, topic.id, memberUser.id, newLevel);

                        await topicMemberUsersUpdate(userWithInsufficientPermissionsAgent, memberUser.id, topic.id, user.id, TopicMemberUser.LEVELS.read);
                        await topicMemberUsersDelete(userWithInsufficientPermissionsAgent, memberToAdd.id, topic.id, user.id);
                    });

                    test('Fail - 40010 - User leaves Topic being the last admin member', async function () {
                        const res = await _topicMemberUsersDelete(agent, user.id, topic.id, user.id, 400);

                        const expectedResponse = {
                            status: {
                                code: 40010,
                                message: 'Cannot delete the last admin member.'
                            }
                        };

                        assert.deepEqual(res.body, expectedResponse);
                    });

                    test('Fail - 40300 - cannot delete with no admin permissions', async function () {
                        const userWithInsufficientPermissionsAgent = request.agent(app);
                        const newUser = await userLib.createUserAndLogin(userWithInsufficientPermissionsAgent, null, null, null);

                        const memberToAdd = {
                            userId: newUser.id,
                            level: TopicMemberUser.LEVELS.read
                        };

                        await memberLib.topicMemberUsersCreate(topic.id, [memberToAdd]);
                        await _topicMemberUsersDelete(userWithInsufficientPermissionsAgent, memberToAdd.id, topic.id, member.id, 403);
                    });
                });

            });

            suite('Groups', function () {

                suite('Create', function () {
                    const agent = request.agent(app);
                    const agent2 = request.agent(app);
                    const email = 'test_topicmgc_' + new Date().getTime() + '@test.ee';
                    const password = 'testPassword123';

                    const groupName = 'Test Group for group membership test';

                    let user;
                    let group;
                    let group2;
                    let topic;

                    let member;
                    let member2;

                    suiteSetup(async function () {
                        user = await userLib.createUserAndLogin(agent, email, password, null);
                        const groupMemberUser = await userLib.createUserAndLogin(request.agent(app), null, null, null);
                        const user2 = await userLib.createUserAndLogin(agent2, null, null, null);

                        topic = (await topicCreate(agent, user.id, null, Topic.STATUSES.inProgress, null, Topic.VISIBILITY.public)).body.data;
                        group2 = (await groupLib.create(agent2, user2.id, groupName + ' MUGRUPP', null, null)).body.data;
                        member2 = {
                            groupId: group2.id,
                            level: TopicMemberGroup.LEVELS.read
                        };

                        group = (await groupLib.create(agent, user.id, groupName, null, null)).body.data;
                        const groupMember = {
                            userId: groupMemberUser.id,
                            level: GroupMemberUser.LEVELS.read
                        };

                        member = {
                            groupId: group.id,
                            level: GroupMemberUser.LEVELS.read
                        };

                        await memberLib.groupMemberUsersCreate(group.id, [groupMember]);
                    });

                    test('Success - add Group as member', async function () {
                        await topicMemberGroupsCreate(agent, user.id, topic.id, member);

                        const count = await TopicMemberGroup.count({
                            where: {
                                topicId: topic.id,
                                groupId: group.id
                            }
                        })
                        assert.equal(count, 1);
                    });

                    test('Success - add same Group twice', async function () {
                        await topicMemberGroupsCreate(agent, user.id, topic.id, member);
                        member.level = TopicMemberGroup.LEVELS.admin;

                        await topicMemberGroupsCreate(agent, user.id, topic.id, member);
                        const topicMemberGroup = await TopicMemberGroup.findOne({
                            where: {
                                topicId: topic.id,
                                groupId: member.groupId
                            }
                        });

                        assert.equal(topicMemberGroup.level, member.level);
                    });


                    test('Fail - Forbidden - at least admin permissions required', async function () {
                        const agent = request.agent(app);
                        const u = await userLib.createUserAndLogin(agent, null, null, null);

                        await _topicMemberGroupsCreate(agent, u.id, topic.id, member, 403);
                    });

                    test('Fail - add Group as member', async function () {
                        await _topicMemberGroupsCreate(agent, user.id, topic.id, member2, 403);

                        const count = await TopicMemberGroup.count({
                            where: {
                                topicId: topic.id,
                                groupId: group2.id
                            }
                        });
                        assert.equal(count, 0);
                    });

                    test('Delete group - check topic member groups count after deleting member group', async function () {
                        await groupLib.delete(agent, user.id, group.id);
                        const resTopic = (await topicReadUnauth(agent, topic.id, null)).body.data;
                        assert.equal(resTopic.members.groups.count, 0);
                    });

                });

                suite('Update', function () {
                    const agent = request.agent(app);
                    const email = 'test_topicmgu' + new Date().getTime() + '@test.ee';
                    const password = 'testPassword123';

                    const groupName = 'Test Group for group membership test';

                    let user;
                    let group;
                    let topic;

                    suiteSetup(async function () {
                        user = await userLib.createUserAndLogin(agent, email, password, null);
                        topic = (await topicCreate(agent, user.id)).body.data;

                        group = (await groupLib.create(agent, user.id, groupName, null, null)).body.data;
                        const members = {
                            groupId: group.id,
                            level: TopicMemberGroup.LEVELS.read
                        };

                        await topicMemberGroupsCreate(agent, user.id, topic.id, members);
                    });

                    test('Success - update member Group', async function () {
                        const newLevel = TopicMemberGroup.LEVELS.admin;

                        await topicMemberGroupsUpdate(agent, user.id, topic.id, group.id, newLevel);

                        const tm = await TopicMemberGroup.findOne({
                            where: {
                                topicId: topic.id,
                                groupId: group.id
                            }
                        });
                        assert.equal(tm.groupId, group.id);
                        assert.equal(tm.level, TopicMemberGroup.LEVELS.admin);
                    });

                    test('Fail - Forbidden - at least admin permissions required', async function () {
                        const agent = request.agent(app);
                        const u = await userLib.createUserAndLogin(agent, null, null, null);
                        await _topicMemberGroupsUpdate(agent, u.id, topic.id, group.id, TopicMemberGroup.LEVELS.admin, 403);
                    });

                });

                suite('Delete', function () {
                    const agent = request.agent(app);
                    const email = 'test_topicmd' + new Date().getTime() + '@test.ee';
                    const password = 'testPassword123';

                    const groupName = 'Test Group for group membership test';

                    let user;
                    let group;
                    let topic;

                    suiteSetup(async function () {
                        user = await userLib.createUserAndLogin(agent, email, password, null);
                        topic = (await topicCreate(agent, user.id)).body.data;

                        group = (await groupLib.create(agent, user.id, groupName, null, null)).body.data;

                        const members = {
                            groupId: group.id,
                            level: TopicMemberGroup.LEVELS.read
                        };

                        await topicMemberGroupsCreate(agent, user.id, topic.id, members);
                    });

                    test('Success - delete member Group', async function () {
                        await topicMemberGroupsDelete(agent, user.id, topic.id, group.id);
                        const count = await TopicMemberGroup.count({
                            where: {
                                topicId: topic.id,
                                groupId: group.id
                            }
                        });
                        assert.equal(count, 0);
                    });

                    test('Fail - Forbidden - at least admin permissions required', async function () {
                        const agent = request.agent(app);
                        const u = await userLib.createUserAndLogin(agent, null, null, null);
                        await _topicMemberGroupsDelete(agent, u.id, topic.id, group.id, 403);
                    });

                });

            });

        });
    });

});
