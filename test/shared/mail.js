'use strict';

const { assert } = require('chai');

suite('Shared Mail Module (src/shared/mail)', function () {
    const app = require('../../app');
    const mail = app.get('mail');

    test('app registers mail bundle with emailClient matching app.get("emailClient")', function () {
        assert.isObject(mail);
        assert.strictEqual(app.get('emailClient'), mail.emailClient);
        assert.isObject(mail.defaultOptions);
        assert.isFunction(mail.getDefaultOptions);
        assert.isFunction(mail.resolveTemplate);
        assert.isFunction(mail.handleAllPromises);
    });

    test('resolveTemplate loads template and falls back cleanly on unknown language', function () {
        const enTemplate = mail.resolveTemplate('helpRequest', 'en');
        assert.isString(enTemplate.body);
        assert.isAbove(enTemplate.body.length, 0);
        assert.isObject(enTemplate.translations);
        assert.equal(enTemplate.language, 'en');

        const unknownLang = mail.resolveTemplate('helpRequest', 'zz');
        assert.isString(unknownLang.body);
        assert.isObject(unknownLang.translations);
    });

    test('resolveTemplate rejects path traversal and invalid template names', function () {
        assert.throws(() => mail.resolveTemplate('../secret', 'en'), /Invalid email template name/);
        assert.throws(() => mail.resolveTemplate('foo/bar', 'en'), /Invalid email template name/);
        assert.throws(() => mail.resolveTemplate('', 'en'), /Invalid email template name/);
    });

    test('getDefaultOptions returns a deep clone without mutating defaultOptions', function () {
        const cloned = mail.getDefaultOptions();
        cloned.provider.merge.testKey = 'mutated';
        cloned.images.push({ name: 'extra.png', file: '/tmp/extra.png' });

        assert.isUndefined(mail.defaultOptions.provider.merge.testKey);
        assert.isFalse(mail.defaultOptions.images.some((img) => img.name === 'extra.png'));
    });

    test('handleAllPromises separates fulfilled and rejected outcomes', async function () {
        const res = await mail.handleAllPromises([
            Promise.resolve({ id: 'ok-1' }),
            Promise.reject(new Error('smtp-down')),
            Promise.resolve([{ status: 'ERROR', message: 'bad-recipient' }])
        ]);

        assert.equal(res.done.length, 1);
        assert.deepEqual(res.done[0].value, { id: 'ok-1' });
        assert.equal(res.errors.length, 2);
    });
});
