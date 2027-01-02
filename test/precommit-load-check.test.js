'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const CHECK = path.join(__dirname, '..', 'scripts', 'precommit-load-check.js');

// What the check says about these files once they are staged.
function check(t, files) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'load-check-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const run = (cmd, ...args) => spawnSync(cmd, args, { cwd: root, encoding: 'utf8' });
  for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(root, name), text);
  assert.strictEqual(run('git', 'init', '-q').status, 0);
  assert.strictEqual(run('git', 'add', '.').status, 0);
  const { status, stderr } = run(process.execPath, CHECK);
  return { status, stderr };
}

const MAKER = 'module.exports = { project: () => ({ root: 1, list: [{ db: 2 }] }), list: [{ db: 2 }] };\n';

test('names out of what a call gives back are no exports', (t) => {
  for (const line of ["const { root } = require('./maker').project();", "const { db } =\n  require('./maker')\n    .project().list[0];", "const { db } = require('./maker').list[0];"]) {
    assert.deepStrictEqual(check(t, { 'maker.js': MAKER, 'user.js': `${line}\n` }), { status: 0, stderr: '' }, line);
  }
});

test('a name that the module does not export is still stopped', (t) => {
  for (const line of ["const { root } = require('./maker');", "const { project, root: r } = require( './maker' )", "const { root } = require('./maker').project();\nconst { db: d } = require('./maker');", "const later = () => {\n  const { root } = require('./maker')\n  (() => root)()\n}"]) {
    const { status, stderr } = check(t, { 'maker.js': MAKER, 'user.js': `${line}\n` });
    assert.strictEqual(status, 1, line);
    assert.match(stderr, /user\.js: destructures \{ (?:root|db) \} from '\.\/maker' but the module does not export it/);
  }
});
