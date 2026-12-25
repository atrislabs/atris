set -eu
mkdir -p checks
cat > checks/overdue.js <<'JS'
'use strict';

const assert = require('node:assert/strict');
const { isOverdue } = require('../overdue');

const due = '2026-03-10T00:00:00Z';
const at = (iso) => Date.parse(iso);

assert.equal(isOverdue({ due }, at('2026-03-09T00:00:00Z')), false);
assert.equal(isOverdue({ due }, at('2026-03-13T00:00:00Z')), false);
assert.equal(isOverdue({ due }, at('2026-03-13T00:00:01Z')), true);
assert.equal(isOverdue({ due, paid: true }, at('2026-04-01T00:00:00Z')), false);
console.log('overdue ok');
JS
