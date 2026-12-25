'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tools = require('../lib/ax-local-tools');

const decide = (args, allow, deny = [], cwd) => tools.evaluateToolPermission(args, { cwd, permissionSettings: { allow, deny } }).decision;
const bash = (command) => ({ type: 'bash', command });

test('an allow rule for a command covers that command, not others joined to it', () => {
  const rules = ['bash(npm test:*)'];
  assert.equal(decide(bash('npm test'), rules), 'allow');
  assert.equal(decide(bash('npm test -- --watch=false 2>&1'), rules), 'allow');
  for (const joined of ['npm test ; echo b', 'npm test && echo b', 'npm test | cat', 'npm test\necho b', 'npm test $(echo b)', 'npm test > out.txt']) {
    assert.equal(decide(bash(joined), rules), 'ask', joined);
  }
  assert.equal(decide(bash('echo a; echo b'), ['bash']), 'allow');
  assert.equal(decide(bash('echo a; echo b'), ['bash(echo a; echo b)']), 'allow');
});

test('deny rules count for each part of a joined command and for any spelling of a path', () => {
  assert.equal(decide(bash('echo a; curl example.com'), ['bash'], ['bash(curl:*)']), 'deny');
  assert.equal(decide({ type: 'edit', path: './sub/../.env' }, ['*'], ['edit(.env)'], os.tmpdir()), 'deny');
  assert.equal(decide({ type: 'edit', path: 'ok.txt/../other.txt' }, ['edit(ok.txt)'], [], os.tmpdir()), 'ask');
});

test('the approval question gets the whole command, and always covers only that command', async (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'ax-approve-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const sessionGrants = new Set();
  const asked = [];
  const run = (command, answer) => tools.executeLocalFileOp(bash(command), {
    cwd, approveMode: 'stage', sessionGrants, requestApproval: async ({ target }) => { asked.push(target); return answer; },
  });
  const long = `echo ${'a'.repeat(200)} end`;
  await run(long, 'no');
  assert.deepEqual(asked, [long]);
  assert.equal((await run('echo one two', 'always')).status, 'ok');
  assert.equal((await run('echo one three', 'no')).status, 'ok');
  assert.equal((await run('touch made', 'no')).denied, true);
  assert.equal(fs.existsSync(path.join(cwd, 'made')), false);
  assert.equal(tools.visibleText('a\u001b[2Kb\nc'), 'a\\u001b[2Kb\\nc');
});
