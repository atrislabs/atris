set -eu
node <<'JS'
const fs = require('fs');
const text = fs.readFileSync('report.js', 'utf8');
const start = text.indexOf('const MINUTE');
const end = text.indexOf('function report');
fs.writeFileSync('durations.js', `'use strict';\n\n${text.slice(start, end)}module.exports = { formatDuration };\n`);
fs.writeFileSync('report.js', `'use strict';\n\nconst { formatDuration } = require('./durations');\n\n${text.slice(end)}`);
JS
