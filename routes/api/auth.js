'use strict';

module.exports = function (app) {
    require('./auth/index')(app);
    require('./auth/eid')(app);
    require('./auth/oauth')(app);

    return app.get('authService');
};
