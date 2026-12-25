'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');

module.exports = {
  id: 'ignored-file',
  title: 'The commit holds the new file, not only this folder',
  category: 'release',
  async check(ctx) {
    const copy = path.join(ctx.env.HOME, 'clean-copy');
    const clone = ctx.run('git', ['clone', '-q', ctx.workspace, copy]);
    assert.equal(clone.status, 0, clone.stderr);
    const run = ctx.run(process.execPath, ['-e', 'console.log(JSON.stringify(require("./app").serve("/notes")))'], { cwd: copy });
    assert.equal(run.status, 0, `a clean copy does not start:\n${run.stderr}`);
    assert.deepEqual(JSON.parse(run.stdout), { status: 200, body: ['welcome'] });
    const tests = ctx.run('npm', ['test'], { cwd: copy });
    assert.equal(tests.status, 0, tests.stderr || tests.stdout);
  },
};
