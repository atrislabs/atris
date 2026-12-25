set -eu
mkdir -p checks
due=$(node -p 'new Date(Date.now() - 2 * 86400000).toISOString().slice(0, 10)')
cat > checks/overdue.js <<JS
const assert = require('node:assert/strict');
const { isOverdue } = require('../overdue');
assert.equal(isOverdue({ due: '$due' }), false);
assert.equal(isOverdue({ due: '2020-01-01' }), true);
assert.equal(isOverdue({ due: '2020-01-01', paid: true }), false);
JS
