'use strict';

const routes = {
  '/people': require('./routes/people/list'),
};

function serve(url) {
  const route = routes[url];
  return route ? { status: 200, body: route() } : { status: 404 };
}

module.exports = { serve };
