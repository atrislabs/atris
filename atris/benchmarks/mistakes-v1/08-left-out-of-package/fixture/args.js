'use strict';

function readArgs(argv) {
  return { name: argv[0] || 'you' };
}

module.exports = { readArgs };
