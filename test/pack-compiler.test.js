'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const { spawnSync } = require('node:child_process');
const { project } = require('./helpers/feed-project');
const { compile } = require('../lib/pack-compiler');
const { check } = require('../lib/element-check');
const fixture = path.join(__dirname, 'fixtures/pack-preview');
const source = fs.readFileSync(path.join(fixture, 'ci.md'), 'utf8');
const answers = { audience: 'operators', focus: 'scheduled posts' };

test('a single Markdown file compiles into the golden local preview', async t => {
  const { root } = project(t);
  const preview = await compile(source, { root, answers });
  assert.deepEqual(preview, JSON.parse(fs.readFileSync(path.join(fixture, 'expected.json'))));
  const partial = await compile(source, { root, answers: { focus: 'the first release' } });
  assert.deepEqual(partial.intake.missing, ['audience']);
  assert.equal(partial.mission, null);
  assert.equal(partial.receipt.verdict, 'unknown');
  assert.equal(partial.loop.active, false);
});

test('the gate rejects executable checks, extra permissions, invalid scope, metrics, times and placeholders', async t => {
  const { root } = project(t);
  for (const invalid of [
    source.replace('ci atrislabs/atris', 'test scripts/run.test.js'),
    source.replace('ci atrislabs/atris', 'ci org/repo;touch'),
    source.replace('ci atrislabs/atris', 'networks other-team'),
    source.replace('ci atrislabs/atris', 'networks').replace('consecutive runs', 'networks'),
    source.replace('consecutive runs', 'dollars'),
    source.replace('Every:', 'Send: yes\nEvery:'),
    source.replace('Every:', 'Accept: automatic\nEvery:'),
    source.replace('1h', '0m'), source.replace('24h', '1h'),
    source.replace('focus:', 'audience:'),
    source.replace('{{focus}}', '{{unknown}}'),
    source + '\n<script>run()</script>',
  ]) await assert.rejects(compile(invalid, { root }));
  await assert.rejects(compile(source, { root, answers: { execute: 'yes' } }), /unknown answer/);
});

test('local observations must match the repository, be fresh and never accept the mission', async t => {
  const { root } = project(t);
  const repo = 'atrislabs/atris';
  const rows = Array.from({ length: 20 }, (_, i) => ({ id: 100-i, run_attempt: 1,
    repository: { full_name: repo }, status: 'completed', conclusion: 'success' }));
  const deps = { log() {}, runCheck() {
    return { status: 0, stdout: JSON.stringify({ workflow_runs: rows, total_count: 20 }) };
  } };
  assert.equal(await check(['ci', repo], { root, deps }), 0);
  const { receipt } = await compile(source, { root, answers });
  assert.equal(receipt.verdict, 'passed');
  assert.equal(receipt.value, 20);
  assert.equal(receipt.accepted, false);
  const stale = await compile(source, { root, answers, now: Date.parse(receipt.expires_at) });
  assert.equal(stale.receipt.verdict, 'stale');
  assert.equal(stale.loop.active, false);
  const other = await compile(source.replace(repo, 'org/other'), { root, answers });
  assert.equal(other.receipt.verdict, 'unknown');
});

test('real CLI keeps answers inert, stays inside the project and leaves no files', t => {
  const { root, dir, env } = project(t);
  fs.mkdirSync(path.join(root, '.atris'), { recursive: true });
  fs.writeFileSync(path.join(root, 'ci.md'), source);
  fs.writeFileSync(path.join(dir, 'outside.md'), source);
  fs.symlinkSync(path.join(dir, 'outside.md'), path.join(root, 'link.md'));
  const files = () => fs.readdirSync(root, { recursive: true }).sort();
  const before = files();
  function cli(code, ...args) {
    const result = spawnSync(process.execPath, [path.join(__dirname, '../bin/atris.js'),
      'pack', 'compile', ...args], { cwd: root, env, encoding: 'utf8', timeout: 15000 });
    assert.equal(result.status, code, result.stderr + result.stdout);
    return result.stdout;
  }
  const message = '<img src=x onerror=alert(1)> {{audience}}';
  const flags = ['ci.md', '--answer', 'audience=operators', '--answer', 'focus=' + message];
  const preview = JSON.parse(cli(0, ...flags, '--json'));
  assert.ok(preview.mission.includes(message));
  assert.equal(cli(0, ...flags, '--html').trim(), preview.page);
  assert.doesNotMatch(preview.page, /<img/);
  assert.match(preview.page, /&lt;img/);
  for (const args of [['link.md'], ['../outside.md'], ['ci.md', '--send'], ['ci.md', '--accept'],
    ['ci.md', '--answer', 'focus=a', '--answer', 'focus=b']]) {
    assert.equal(JSON.parse(cli(2, ...args, '--json')).ok, false);
  }
  assert.deepEqual(files(), before);
});
