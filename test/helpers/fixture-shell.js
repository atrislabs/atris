'use strict';

const fs = require('node:fs');
const path = require('node:path');

module.exports = function fixtureShell(binDir) {
  // A login shell can reset PATH via /etc/profile and start a real reviewer.
  // Keep the fixture binaries in scope while still running the guarded command.
  fs.writeFileSync(path.join(binDir, 'sh'), [
    '#!/bin/sh',
    'if [ "$1" = "-lc" ]; then shift; exec /bin/sh -c "$@"; fi',
    'exec /bin/sh "$@"',
  ].join('\n'), { mode: 0o755 });
};
