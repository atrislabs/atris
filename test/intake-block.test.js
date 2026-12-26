'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const readline = require('node:readline');
const { EventEmitter } = require('node:events');
const { spawnSync } = require('node:child_process');
const { collect } = require('../lib/intake-block');
const { meet } = require('../lib/intake-packs.json');

function scratch(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-intake-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function drill(t, code, ...args) {
  const cwd = scratch(t);
  const env = { ...process.env, HOME: cwd, ATRIS_SKIP_UPDATE_CHECK: '1' };
  delete env.ATRIS_HOME;
  const r = spawnSync(process.execPath, [path.resolve(__dirname, '../bin/atris.js'),
    'wish', 'drill', ...args, '--json'], { cwd, env, encoding: 'utf8', timeout: 15000 });
  assert.equal(r.status, code, r.stderr + r.stdout);
  assert.deepEqual(fs.readdirSync(cwd), []);
  return JSON.parse(r.stdout);
}

test('a vague wish returns the next question and accepts answers as flags', t => {
  const first = drill(t, 2, 'grow');
  assert.deepEqual(first.missing, ['--outcome', '--audience', '--scope', '--evidence']);
  assert.match(first.question, /\?$/);
  const next = drill(t, 2, 'grow', '--outcome=bookings');
  assert.equal(next.question, 'who is this for?');
  assert.equal(next.answers.outcome, 'bookings');
  const done = drill(t, 0, 'grow', '--outcome', 'bookings', '--audience', 'dentists',
    '--scope', 'one office', '--evidence', 'ten bookings');
  assert.equal(done.draft, 'grow\noutcome: bookings\nfor: dentists\nfirst step: one office\nevidence: ten bookings');
  assert.equal(done.saved, false);
  assert.equal(done.dispatched, false);
});

test('a testable wish skips unnecessary prompts', t => {
  assert.equal(drill(t, 0, 'add unit tests for tax').draft, 'add unit tests for tax');
  assert.deepEqual(drill(t, 2, 'fix the pricing page for customers').missing, ['--evidence']);
});

test('drafts refuse dispatch and missing input', t => {
  assert.deepEqual(drill(t, 2).missing, ['idea']);
  for (const arg of ['--cloud', '--scope', '--dispatch']) assert.equal(drill(t, 2, 'grow', arg).ok, false);
});

test('a draft in an existing workspace skips usage writes even with leading flags', t => {
  const cwd = scratch(t);
  fs.mkdirSync(path.join(cwd, '.atris'));
  for (const flags of [['--json'], ['--json', '--cloud']]) {
    const r = spawnSync(process.execPath, [path.resolve(__dirname, '../bin/atris.js'),
      'wish', ...flags, 'drill', 'add unit tests for tax'], { cwd, encoding: 'utf8', timeout: 15000 });
    assert.equal(r.status, flags.length === 1 ? 0 : 2, r.stderr + r.stdout);
    assert.equal(JSON.parse(r.stdout).ok, flags.length === 1);
    assert.deepEqual(fs.readdirSync(path.join(cwd, '.atris')), []);
  }
});

test('invalid packs fail before asking anything', async () => {
  for (const field of [{}, { key: '__proto__', question: '?' }, meet[0]]) {
    await assert.rejects(collect([meet[0], field], { interactive: false }), /invalid interview field/);
  }
});

function terminal(t, answer) {
  const prompts = [];
  t.mock.method(readline, 'createInterface', () => {
    const rl = new EventEmitter();
    rl.close = () => rl.emit('close');
    rl.question = (q, cb) => {
      prompts.push(q);
      const result = answer(q);
      if (result === null) rl.close();
      else cb(result);
    };
    return rl;
  });
  return prompts;
}

test('meet skips supplied answers and stops on EOF', async t => {
  const prompts = terminal(t, q => q.includes('make happen') ? 'grow' : null);
  const result = await require('../commands/interview').runPlainInterview({
    fields: meet, args: ['--name', 'Jo'], input: { isTTY: true },
  });
  assert.deepEqual(prompts, meet.slice(1).map(f => f.question));
  assert.deepEqual(result.answers, { name: 'Jo', want: 'grow' });
  assert.equal(result.cancelled, true);
});

test('theme creation requires an intentional answer at save', async t => {
  const cwd = scratch(t);
  const before = process.cwd();
  const tty = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY');
  t.after(() => {
    process.chdir(before);
    if (tty) Object.defineProperty(process.stdin, 'isTTY', tty);
    else delete process.stdin.isTTY;
  });
  process.chdir(cwd);
  Object.defineProperty(process.stdin, 'isTTY', { configurable: true, value: true });
  t.mock.method(console, 'log', () => {});
  let confirm;
  const prompts = terminal(t, q => q.includes('save this theme') ? confirm : '');
  for (confirm of [null, 'no', 'maybe']) {
    assert.equal(await require('../commands/theme').run(['create']), 0);
    assert.match(prompts.at(-1), /save this theme/);
    assert.deepEqual(fs.readdirSync(cwd), []);
  }
});
