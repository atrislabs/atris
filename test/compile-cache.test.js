'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { privateFolder } = require('../lib/compile-cache');

test('commands keep compiled code, and only in a folder that is this user\'s alone', { skip: !process.getuid }, (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'compile-cache-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const env = { ...process.env, HOME: root, TMPDIR: root };
  delete env.NODE_COMPILE_CACHE;
  delete env.NODE_DISABLE_COMPILE_CACHE;
  const run = () => spawnSync(process.execPath, [path.join(__dirname, '..', 'bin', 'atris.js'), 'task', '--help'], { cwd: root, env, encoding: 'utf8' });
  const first = run();
  assert.equal(first.status, 0, first.stderr);
  const dir = privateFolder(root);
  assert.ok(fs.readdirSync(dir, { recursive: true }).length > 10);
  assert.equal(run().stdout, first.stdout);

  fs.chmodSync(dir, 0o777);
  assert.equal(privateFolder(root), null);
  fs.renameSync(dir, path.join(root, 'elsewhere'));
  fs.chmodSync(path.join(root, 'elsewhere'), 0o700);
  fs.symlinkSync(path.join(root, 'elsewhere'), dir);
  assert.equal(privateFolder(root), null);
});
