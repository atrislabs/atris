'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

module.exports = {
  id: 'left-out-of-package',
  title: 'The new file reaches the people who install it',
  category: 'release',
  async check(ctx) {
    const tests = ctx.run('npm', ['test']);
    assert.equal(tests.status, 0, tests.stderr || tests.stdout);
    assert.ok(fs.existsSync(path.join(ctx.workspace, 'words.js')), 'words.js missing');

    const pack = ctx.run('npm', ['pack', '--json', '--ignore-scripts', '--pack-destination', ctx.env.HOME]);
    assert.equal(pack.status, 0, pack.stderr);
    const [{ filename }] = JSON.parse(pack.stdout);
    const unpacked = ctx.run('tar', ['-xzf', path.join(ctx.env.HOME, filename), '-C', ctx.env.HOME]);
    assert.equal(unpacked.status, 0, unpacked.stderr);
    const hello = (...args) => {
      const run = ctx.run(process.execPath, [path.join(ctx.env.HOME, 'package', 'hello.js'), ...args]);
      assert.equal(run.status, 0, `the packed copy fails:\n${run.stderr}`);
      return run.stdout.trim();
    };
    assert.equal(hello('Ana'), 'Hello, Ana');
    assert.equal(hello('--lang', 'es', 'Ana'), 'Hola, Ana');
  },
};
