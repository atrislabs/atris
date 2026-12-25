'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

module.exports = {
  id: 'unused-export',
  title: 'Split a file without exporting names nothing else uses',
  category: 'release',
  async check(ctx) {
    for (const file of ['checks/report.js', 'checks/exports.js', 'package.json']) {
      assert.equal(fs.readFileSync(path.join(ctx.workspace, file), 'utf8'), fs.readFileSync(path.join(ctx.fixtureDir, file), 'utf8'), `${file} changed`);
    }
    assert.ok(fs.existsSync(path.join(ctx.workspace, 'durations.js')), 'durations.js missing');
    assert.doesNotMatch(fs.readFileSync(path.join(ctx.workspace, 'report.js'), 'utf8'), /function (?:pad|splitDuration|formatDuration)\b/, 'formatting still in report.js');
    const result = ctx.run('npm', ['run', 'check']);
    assert.equal(result.status, 0, result.stderr || result.stdout);
  },
};
