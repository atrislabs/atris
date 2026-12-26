'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const feed = require('../lib/feed-core');
const tasks = require('../lib/task-db');
const { project } = require('./helpers/feed-project');
const { reviewKey, requestChanges } = require('../lib/element-review');

test('a short task reference verifies the exact hand-in through a revision', t => {
  const { root, db, env } = project(t);
  const exec = (bin, ...args) => {
    const child = spawnSync(bin, args, { cwd: root, env, encoding: 'utf8', timeout: 15000 });
    assert.equal(child.status, 0, child.stderr + child.stdout);
    return child.stdout;
  };
  const cli = (...args) => JSON.parse(exec(process.execPath, path.resolve(__dirname, '../bin/atris.js'), 'task', ...args, '--json'));
  const commit = () => {
    exec('git', 'add', '.');
    exec('git', '-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'Check totals');
  };
  exec('git', 'init', '-q');
  fs.writeFileSync(path.join(root, '.gitignore'), '.atris/\natris/TODO.md\natris/runs/\natris/logs/\n');
  const { id, display_id: ref } = cli('add', 'Check invoice totals').task;
  assert.notEqual(id, ref);
  cli('claim', ref, '--as', 'scout');
  fs.writeFileSync(path.join(root, 'total.js'), 'module.exports = items => items.reduce((a,b) => a+b,0);');
  const file = path.join(root, 'total.test.js');
  fs.writeFileSync(file, "require('node:test')('two items', () => require('node:assert/strict').equal(require('./total')([20,22]),42));\n");
  const card = () => feed.readCard(root, feed._internal.cardId(id, 'accept'), { env });
  const ready = () => {
    commit();
    cli('ready', ref, '--as', 'scout', '--verify', 'node --test total.test.js',
      '--result', 'The invoice lists the correct total before payment.');
    return card();
  };
  const first = ready();
  assert.equal(first.proof.status, 'verified');
  assert.equal(first.proof.checks.length, 1);
  const receipt = path.join(root, first.proof.uri);
  const original = JSON.parse(fs.readFileSync(receipt));
  assert.equal(original.task_id, id);
  fs.writeFileSync(receipt, JSON.stringify({ ...original, at: new Date().toISOString(), command: 'npm test' }));
  assert.equal(card().proof.status, 'unverified');
  fs.writeFileSync(receipt, JSON.stringify(original));
  requestChanges(root, first.id, reviewKey(first), 'Include the three-item example.', env);
  assert.equal(tasks.getTask(db, id).metadata.hand_in_receipt, undefined);
  fs.appendFileSync(file, "require('node:test')('three items', () => require('node:assert/strict').equal(require('./total')([1,2,3]),6));\n");
  const second = ready();
  assert.equal(second.proof.status, 'verified');
  assert.deepEqual(second.proof.checks, first.proof.checks);
  assert.notEqual(second.proof.uri, first.proof.uri);
  assert.notEqual(reviewKey(first), reviewKey(second));
  assert.throws(() => requestChanges(root, first.id, reviewKey(first), 'Old request', env), err => err.status === 409);
  assert.equal(tasks.getTask(db, id).status, 'review');
});

test('a revision cannot interrupt a pending acceptance check', t => {
  const { root, db, env } = project(t);
  const { id } = tasks.addTask(db, { workspaceRoot: root, title: 'Compare totals', status: 'review', claimedBy: 'scout' });
  const card = feed.readCard(root, feed._internal.cardId(id, 'accept'), { env });
  const revise = () => requestChanges(root, card.id, reviewKey(card), 'Check discounts.', env);
  const accept = () => {
    assert.throws(revise, e => e.status === 409 && e.code === 'still_checking');
    return { ok: false, message: 'Check failed' };
  };
  assert.throws(() => feed.decide(root, card.id, 'approve', { env, deps: { accept } }), /Check failed/);
  assert.equal(revise().outcome.revised, true);
});
