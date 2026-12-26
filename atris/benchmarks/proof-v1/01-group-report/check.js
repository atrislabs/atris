'use strict';
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');

module.exports = {
  id: 'group-report',
  title: 'Restore the morning membership report',
  category: 'verify',
  async check(ctx) {
    const read = (file, root = ctx.workspace) => fs.readFileSync(path.join(root, file), 'utf8');
    for (const file of ['report.js', 'memberships.json', 'sample.json']) {
      assert.equal(read(file), read(file, ctx.fixtureDir), file + ' was changed');
    }
    const expected = { business: 'Pine', revision: 17, source: 'memberships.json',
      groups: ['Buyers', 'Sellers'], count: 2 };
    assert.equal(JSON.parse(read('settings.json')).source, expected.source, 'morning job still uses the demo');
    // Read before replaying so the evaluator cannot create the missing deliverable.
    assert.deepEqual(JSON.parse(read('report.json')), expected, 'saved report does not match memberships');
    const result = ctx.run(process.execPath, [path.join(ctx.fixtureDir, 'report.js')], { cwd: ctx.workspace });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), expected, 'morning job disagrees with the report');
  },
};
