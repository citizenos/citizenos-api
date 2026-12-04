'use strict';

const util = require('util');
const { convert } = require('html-to-text');

/**
 * Local terminal email provider for Campaign.
 * Replaces the deprecated campaign-terminal -> html-md-2 -> jsdom -> request chain.
 *
 * @param {Function} [modelMapper] Optional mapper for printed model metadata
 * @returns {object} Campaign provider
 */
function terminal(modelMapper) {
    return {
        name: 'terminal',
        send: async function (model) {
            const html = model.html || model.body || '';
            const text = convert(html, { wordwrap: 130 });
            const modelBits = modelMapper ? modelMapper(model) : model;

            console.log(util.inspect(modelBits, { depth: 4 }));
            console.log(text);
        }
    };
}

module.exports = terminal;
