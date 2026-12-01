'use strict';

module.exports = function (app) {
    require('./vote/index')(app);
    require('./vote/signing')(app);
    require('./vote/delegations')(app);
};
