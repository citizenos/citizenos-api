'use strict';

const fs = require('fs');
const path = require('path');

let cachedBaseDbUrl;
const initialNodeConfig = process.env.NODE_CONFIG;

/**
 * Reads only `DATABASE_URL` from `.env` without polluting `process.env`
 * with Docker-only overrides such as `REDIS_URL=redis://host.docker.internal:6379`.
 */
function readDatabaseUrlFromDotEnv() {
    const envPath = path.join(__dirname, '.env');
    if (!fs.existsSync(envPath)) {
        return undefined;
    }

    const lines = fs.readFileSync(envPath, 'utf8').split(/\r?\n/);
    for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line || line.startsWith('#')) {
            continue;
        }
        const eqIdx = line.indexOf('=');
        if (eqIdx === -1) {
            continue;
        }
        const key = line.slice(0, eqIdx).trim();
        if (key !== 'DATABASE_URL') {
            continue;
        }
        let val = line.slice(eqIdx + 1).trim();
        if (
            (val.startsWith('"') && val.endsWith('"')) ||
            (val.startsWith('\'') && val.endsWith('\''))
        ) {
            val = val.slice(1, -1);
        } else {
            const commentIdx = val.search(/\s+#/);
            if (commentIdx !== -1) {
                val = val.slice(0, commentIdx).trim();
            }
        }
        return val || undefined;
    }
    return undefined;
}

/**
 * Replaces the database path segment while preserving query parameters.
 */
function swapDatabaseName(baseUrl, dbName) {
    const parsed = new URL(baseUrl);
    parsed.pathname = `/${dbName}`;
    return parsed.toString();
}

/**
 * Builds a grunt-exec config for running a test target against its own database.
 *
 * Each worker database is named citizenos_test_<workerName>.
 * Before running parallel tests, create the databases once with:
 *   bash scripts/test-parallel-setup.sh
 *
 * @param {string} workerName - Short identifier, e.g. 'auth', 'topic_crud'
 * @param {string} target     - File or directory relative to repo root
 * @param {string[]} [extraArgs] - Additional Mocha CLI flags
 */
function parallelTestTask(workerName, target, extraArgs = []) {
    return {
        cmd: function () {
            if (!cachedBaseDbUrl) {
                cachedBaseDbUrl = process.env.DATABASE_URL || readDatabaseUrlFromDotEnv();
            }
            if (!cachedBaseDbUrl) {
                throw new Error('DATABASE_URL must be set (in environment or .env) before running test:parallel.');
            }

            process.env.NODE_ENV = 'test';
            process.env.FORCE_DB_SYNC = '0';
            process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
            process.env.DATABASE_URL = swapDatabaseName(cachedBaseDbUrl, `citizenos_test_${workerName}`);
            process.env.NODE_CONFIG = initialNodeConfig || JSON.stringify({
                session: { cookie: { secure: false } }
            });

            return [
                './node_modules/.bin/mocha',
                '--timeout 120000',
                '--expose-gc',
                '--check-leaks',
                '--trace-deprecation',
                '--reporter spec',
                '--exit',
                '--ui tdd',
                ...extraArgs,
                target
            ].join(' ');
        }
    };
}

module.exports = function (grunt) {

    // Project configuration.
    grunt.initConfig({
        pkg: grunt.file.readJSON('package.json'),
        concurrent: {
            dev: {
                tasks: ['exec:start', 'watch'],
                options: {
                    logConcurrentOutput: true
                }
            },
            // Run all test suites in parallel, each against its own database.
            // Prerequisites: run `bash scripts/test-parallel-setup.sh` once first.
            test: {
                tasks: [
                    'exec:test_auth',
                    'exec:test_topic_attachments_reports',
                    'exec:test_topic_crud',
                    'exec:test_topic_invites',
                    'exec:test_topic_join',
                    'exec:test_topic_list',
                    'exec:test_topic_members',
                    'exec:test_topic_public',
                    'exec:test_topic_votes',
                    'exec:test_group',
                    'exec:test_discussion',
                    'exec:test_ideation',
                    'exec:test_user',
                    'exec:test_search',
                    'exec:test_activity',
                    'exec:test_partner',
                    'exec:test_invite',
                    'exec:test_upload',
                    'exec:test_security_audit',
                    'exec:test_stability_regression',
                    'exec:test_internal_notification',
                    'exec:test_internal_report',
                    'exec:test_libs',
                ],
                options: {
                    logConcurrentOutput: true,
                    limit: 6 // cap parallel processes to avoid overwhelming postgres/CI
                }
            }
        },
        exec: {
            start: { cmd: 'npm start' },
            test: { cmd: 'npm test' },

            // Per-suite parallel test workers
            test_auth: parallelTestTask('auth', 'test/api/auth.js'),
            test_topic_attachments_reports: parallelTestTask('topic_attachments_reports', 'test/api/topic-attachments-reports.js'),
            test_topic_crud: parallelTestTask('topic_crud', 'test/api/topic-crud.js'),
            test_topic_invites: parallelTestTask('topic_invites', 'test/api/topic-invites.js'),
            test_topic_join: parallelTestTask('topic_join', 'test/api/topic-join.js'),
            test_topic_list: parallelTestTask('topic_list', 'test/api/topic-list.js'),
            test_topic_members: parallelTestTask('topic_members', 'test/api/topic-members.js'),
            test_topic_public: parallelTestTask('topic_public', 'test/api/topic-public.js'),
            test_topic_votes: parallelTestTask('topic_votes', 'test/api/topic-votes.js'),
            test_group: parallelTestTask('group', 'test/api/group.js'),
            test_discussion: parallelTestTask('discussion', 'test/api/discussion.js'),
            test_ideation: parallelTestTask('ideation', 'test/api/ideation.js'),
            test_user: parallelTestTask('user', 'test/api/user.js'),
            test_search: parallelTestTask('search', 'test/api/search.js'),
            test_activity: parallelTestTask('activity', 'test/api/activity.js'),
            test_partner: parallelTestTask('partner', 'test/api/partner.js'),
            test_invite: parallelTestTask('invite', 'test/api/invite.js'),
            test_upload: parallelTestTask('upload', 'test/api/upload.js'),
            test_security_audit: parallelTestTask('security_audit', 'test/api/security-audit.js'),
            test_stability_regression: parallelTestTask('stability_regression', 'test/api/stability-regression.js'),
            test_internal_notification: parallelTestTask('internal_notification', 'test/api/internal/notification.js'),
            test_internal_report: parallelTestTask('internal_report', 'test/api/internal/report.js'),
            test_libs: parallelTestTask('libs', 'test/libs/', ['--recursive']),
        },
        eslint: {
            dev: {
                src: ['**/*.js', '!node_modules/**', '!actions-runner/**', '!docs/**', '!coverage/**', '!dist/**', '!build/**']
            }
        },
        plantuml: {
            dev: {
                src: ['docs/src/schematics/*.puml'],
                dest: 'docs/imgs/schematics',
                options: {
                    format: 'svg'
                }
            }
        },
        markdown_toc: {
            dev: {
                src: ['./README.md']
            }
        },
        watch: {
            eslint: {
                files: ['**/*.js', '!node_modules/**'],
                tasks: ['eslint']
            },
            plantuml: {
                files: ['docs/src/schematics/**'],
                tasks: ['plantuml']
            },
            markdown_toc: {
                files: ['./README.md'],
                tasks: ['markdown_toc'],
                options: {
                    debounceDelay: 5000
                }
            }
        }
    });

    // Load the plugins
    grunt.loadNpmTasks('grunt-eslint');
    grunt.loadNpmTasks('grunt-contrib-watch');
    grunt.loadNpmTasks('grunt-concurrent');
    grunt.loadNpmTasks('grunt-exec');
    grunt.loadNpmTasks('grunt-plantuml');

    // Default task(s).
    grunt.registerTask('default', ['concurrent:dev']);
    grunt.registerTask('start', ['concurrent:dev']);
    grunt.registerTask('test', ['exec:test']);
    grunt.registerTask('test:parallel', ['concurrent:test']);
    grunt.registerTask('docs', ['plantuml:dev', 'markdown_toc:dev']);

};

