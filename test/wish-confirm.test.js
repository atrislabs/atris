'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { confirmStep, isConfirmQuestion, readConfirmAnswer } = require('../lib/wish-confirm');
const { readWishes } = require('../lib/wish-store');

const BIN = path.join(__dirname, '..', 'bin', 'atris.js');

function workspace(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wish-confirm-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const bin = path.join(root, 'fakebin');
  for (const dir of ['home', 'fakebin', 'project/atris']) fs.mkdirSync(path.join(root, dir), { recursive: true });
  fs.writeFileSync(path.join(root, 'project/atris/atris.md'), '# project\n');
  for (const engine of ['claude', 'codex']) {
    fs.writeFileSync(path.join(bin, engine), '#!/bin/sh\necho "1.0.0"\n', { mode: 0o755 });
  }
  const project = path.join(root, 'project');
  const wish = (...args) => spawnSync(process.execPath, [BIN, 'wish', ...args], {
    cwd: project,
    encoding: 'utf8',
    env: { ...process.env, HOME: path.join(root, 'home'), PATH: `${bin}:${process.env.PATH}`, ATRIS_SKIP_UPDATE_CHECK: '1' },
  });
  return { project, wish, only: () => readWishes(project)[0] };
}

const REFUND = 'refund the last three orders from the shop, customers complained about the cracked mugs';

test('a step that spends, publishes or deletes is named', () => {
  assert.strictEqual(confirmStep(REFUND), 'spend');
  assert.strictEqual(confirmStep('Delete the old customer records from the live database, anything before 2022'), 'delete');
  assert.strictEqual(confirmStep('make the banner blue and then deploy it to production'), 'publish');
});

test('building, drafting, forbidding and ordinary email start without a yes', () => {
  for (const text of [
    'fix the delete button on the settings page',
    'write tests for the publish command',
    'never delete customer records',
    "draft a post about pricing, don't publish it",
    'delete the unused import in auth.js',
    'deploy the branch to staging',
    'email all the parents that the school trip moved to friday',
  ]) assert.strictEqual(confirmStep(text), null, text);
});

test('only a clear yes counts as a yes', () => {
  for (const said of ['yes', 'Yes, go ahead', 'do it']) assert.strictEqual(readConfirmAnswer(said), 'yes', said);
  for (const said of ['no', "don't", 'never mind']) assert.strictEqual(readConfirmAnswer(said), 'no', said);
  for (const said of ['ok wait', 'yes but not the 2021 ones', 'which ones?', 'only the test ones']) {
    assert.strictEqual(readConfirmAnswer(said), 'unclear', said);
  }
});

test('the wish waits, an unclear answer asks again, and yes starts it', (t) => {
  const { wish, only } = workspace(t);
  wish(REFUND);
  assert.strictEqual(only().status, 'needs_input');
  assert.ok(isConfirmQuestion(only().questions[0]));
  assert.ok(!only().mission_id);

  for (let i = 0; i < 2; i += 1) {
    wish('answer', 'the mugs were blue');
    assert.strictEqual(only().status, 'needs_input');
  }

  const yes = wish('answer', 'yes');
  assert.strictEqual(only().status, 'delegated', yes.stdout + yes.stderr);
});

test('no closes the wish and nothing starts', (t) => {
  const { wish, only } = workspace(t);
  wish(REFUND);
  const no = wish('answer', 'no');
  assert.match(no.stdout, /did not start/);
  assert.strictEqual(only().status, 'closed');
  assert.ok(!only().mission_id);
});

test('a qualified yes leaves the original wish waiting without adding new instructions', t => {
  const { wish, only } = workspace(t);
  wish(REFUND);
  for (const reply of ['yes if the customer agrees', 'yes, but only the first order', 'yes, cancel that', 'yes — also publish the receipts']) {
    const result = wish('answer', reply);
    assert.strictEqual(only().status, 'needs_input', reply);
    assert.strictEqual(result.status, 1);
    assert.ok(!only().confirmed && !only().mission_id);
    assert.deepStrictEqual(only().answers || [], []);
  }
  wish('answer', 'Yes, go ahead!');
  assert.strictEqual(only().status, 'delegated');
});

test('numbered grant returns the original question in JSON for a conditional reply', t => {
  const { wish, only } = workspace(t);
  wish(REFUND);
  const before = only();
  const result = wish('grant', '1', 'sure, after my review', '--json');
  assert.strictEqual(result.status, 1, result.stdout + result.stderr);
  const pending = JSON.parse(result.stdout);
  assert.strictEqual(pending.wish_id, before.id);
  assert.strictEqual(pending.status, 'needs_input');
  assert.deepStrictEqual(pending.questions, before.questions);
  assert.match(pending.notice, /nothing started/);
  assert.deepStrictEqual(only(), before);
});

test('a second pending approval needs a stable target, including after a list row disappears', t => {
  const { project, wish } = workspace(t);
  const first = wish(REFUND);
  assert.match(first.stdout, /atris wish answer '#1'/);
  wish('Delete the old customer records from the live database, anything before 2022');
  const before = readWishes(project);
  assert.strictEqual(before.length, 2);
  for (const args of [['answer', 'yes'], ['answer', 'no'], ['answer', 'wish-', 'yes'], ['grant', '1', 'yes']]) {
    const reply = wish(...args, '--json');
    assert.strictEqual(reply.status, 2, reply.stdout + reply.stderr);
    const data = JSON.parse(reply.stdout);
    assert.strictEqual(data.action, 'choose_wish');
    assert.deepStrictEqual(data.choices.map(c => c.wish_id), before.map(row => row.id));
    assert.deepStrictEqual(readWishes(project), before);
  }
  const prompt = wish('answer', 'yes');
  assert.match(prompt.stderr, /atris wish answer '#2'/);
  assert.strictEqual(wish('answer', '#1', 'no').status, 0);
  assert.strictEqual(wish('grant', '1', 'yes').status, 2);
  assert.strictEqual(readWishes(project)[1].status, 'needs_input');
  assert.strictEqual(wish('answer', '#2', 'yes').status, 0);
  assert.deepStrictEqual(readWishes(project).map(w => w.status), ['closed','delegated']);
});

test('a reused wish number cannot redirect a reply even when the original is closed', t => {
  const { project, wish, only } = workspace(t);
  wish(REFUND);
  const original = only();
  const append = require('../lib/wish-store').appendWishRecord;
  append(project, { ...original, status: 'closed' });
  append(project, { ...original, id: 'wish-another-refund' });
  const result = wish('answer', '#1', 'yes', '--json');
  assert.strictEqual(result.status, 2);
  assert.strictEqual(JSON.parse(result.stdout).choices[0].ref, 'wish-another-refund');
  assert.strictEqual(wish('answer', 'wish-another-refund', 'no').status, 0);
  assert.deepStrictEqual(readWishes(project).map(w => w.status), ['closed','closed']);
});
