'use strict';

const BARE_ATRIS_FLAGS = new Set(['--yes', '-y', '--json', '--verbose']);

function isBareAtrisFlag(token) {
  return BARE_ATRIS_FLAGS.has(String(token || ''));
}

module.exports = { isBareAtrisFlag };
