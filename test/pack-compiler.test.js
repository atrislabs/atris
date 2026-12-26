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

test('mission placeholders may repeat but cannot nest or reinterpret answers', async t => {
  const { root } = project(t);
  const nested = source.replace('{{focus}}', '{{fo{{audience}}cus}} and {{focus}}');
  await assert.rejects(compile(nested, { root, answers }), /separate/);
  const repeated = source.replace('{{focus}}', '{{focus}} and {{focus}}');
  const preview = await compile(repeated, { root, answers: { ...answers, focus: '{{audience}}' } });
  assert.equal(preview.mission, 'Prepare a private release summary for operators explaining {{audience}} and {{audience}}.');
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
  const waiting = compile(source, { root, answers });
  const clock = t.mock.method(Date, 'now', () => Date.parse(receipt.expires_at));
  assert.equal((await waiting).receipt.verdict, 'stale');
  clock.mock.restore();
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

test('observe pins the target, refreshes Element once and leaves the mission unaccepted', t => {
  const { root, dir, env } = project(t);
  const repo = 'atrislabs/atris';
  const file = path.join(root, 'ci.md');
  fs.writeFileSync(file, source);
  const calls = path.join(dir, 'calls');
  fs.writeFileSync(path.join(dir, 'gh'), `#!/usr/bin/env node
    require('node:fs').appendFileSync(${JSON.stringify(calls)}, JSON.stringify(process.argv.slice(2)) + '\\n');
    if (process.env.BAD_SOURCE) process.exit(1);
    const runs = Array.from({ length: 20 }, (_, i) => ({ id: 100-i, run_attempt: 1,
      repository: { full_name: 'atrislabs/atris' }, status: 'completed', conclusion: 'success' }));
    if (process.env.RETRY) runs[3].run_attempt = 2;
    console.log(JSON.stringify({ workflow_runs: runs, total_count: 20 }));
  `, { mode: 0o700 });
  const flags = ['--target', repo, '--answer', 'audience=operators', '--answer', 'focus=private topic'];
  function cli(code, args, extra = {}) {
    const result = spawnSync(process.execPath, [path.join(__dirname, '../bin/atris.js'),
      'pack', 'observe', 'ci.md', ...args, '--json'], { cwd: root, encoding: 'utf8',
      env: { ...env, PATH: [dir, path.dirname(process.execPath)].join(path.delimiter), ...extra }, timeout: 15000 });
    assert.equal(result.status, code, result.stderr + result.stdout);
    assert.doesNotMatch(result.stdout, /private topic/);
    return JSON.parse(result.stdout);
  }
  for (const args of [flags.slice(2), flags.slice(0, 2), ['--target', 'other/repo', ...flags.slice(2)],
    ...['--target', '--accept', '--send', '--html', '--activate'].map(option => [...flags, option])]) {
    assert.equal(cli(2, args).ok, false);
  }
  assert.equal(fs.existsSync(calls), false);
  const receipt = cli(0, flags);
  assert.equal(receipt.accepted, false);
  assert.equal(receipt.active, false);
  assert.equal(receipt.evidence.verdict, 'passed');
  assert.equal(receipt.manifest_sha256, require('node:crypto').createHash('sha256').update(source).digest('hex'));
  assert.deepEqual(JSON.parse(fs.readFileSync(calls, 'utf8')), ['api', '--hostname', 'github.com',
    'repos/atrislabs/atris/actions/workflows/ci.yml/runs?per_page=20']);
  const saved = () => JSON.parse(fs.readFileSync(path.join(root, '.atris/state/element-check-ci.json')));
  assert.deepEqual(saved(), receipt.evidence);
  const miss = cli(1, flags, { RETRY: 'yes' });
  assert.equal(miss.evidence.observation.value, 3);
  assert.equal(miss.evidence.verdict, 'failed');
  assert.deepEqual(saved(), miss.evidence);
  assert.equal(cli(2, flags, { BAD_SOURCE: 'yes' }).evidence.verdict, 'unknown');
  assert.equal(saved().observation, null);
});

test('observing a network cannot select another business or execute a test', async t => {
  const { root } = project(t);
  const { observeAdapter } = require('../lib/element-check');
  fs.mkdirSync(path.join(root, '.atris'), { recursive: true });
  fs.writeFileSync(path.join(root, '.atris/business.json'), JSON.stringify({ business_id: 'pine' }));
  const calls = [];
  const deps = { token: 'test', runCheck() { calls.push('command'); },
    apiRequestJson: async (route, opts) => {
      calls.push([route, opts.method]);
      const team = { kind: 'team', id: 'pine', networks: [{ slug: 'founders', state: 'in' }] };
      return { ok: true, data: route === '/computers' ? { computers: [team] } : { groups: [{ you: { member: true } }] } };
    } };
  await assert.rejects(observeAdapter(root, 'networks', 'other', deps), /target/);
  await assert.rejects(observeAdapter(root, 'test', 'custom.test.js', deps), /target/);
  assert.deepEqual(calls, []);
  const result = await observeAdapter(root, 'networks', 'pine', deps);
  assert.equal(result.verdict, 'passed');
  const manifest = source.replace('ci atrislabs/atris', 'networks').replace('consecutive runs', 'networks');
  let token = deps.token;
  t.mock.method(require('../utils/auth'), 'readActiveCredentials', () => ({ token }));
  const saved = await compile(manifest, { root, answers });
  assert.equal(saved.receipt.verdict, 'passed');
  token = 'another-test-session';
  const switched = await compile(manifest, { root, answers });
  assert.equal(switched.receipt.verdict, 'unknown');
  assert.equal(switched.receipt.value, null);
  assert.equal(switched.receipt.observed_at, null);
  assert.doesNotMatch(switched.page, /target met|1 \/ 1/);
  assert.deepEqual(calls, [['/computers', 'GET'], ['/networks/founders/groups', 'GET']]);
});

test('a pack rechecks the business link when the interview ends', async t => {
  const { root } = project(t);
  const file = path.join(root, '.atris/business.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ business_id: 'pine' }));
  const manifest = source.replace('ci atrislabs/atris', 'networks').replace('consecutive runs', 'networks');
  const preview = compile(manifest, { root, answers });
  fs.writeFileSync(file, JSON.stringify({ business_id: 'oak' }));
  await assert.rejects(preview, /business changed/);
});

test('relinking during a network check stops further reads and preserves the new project result', async t => {
  const { root } = project(t);
  const { observeAdapter } = require('../lib/element-check');
  const file = path.join(root, '.atris/business.json');
  const saved = path.join(root, '.atris/state/element-check-networks.json');
  fs.mkdirSync(path.dirname(saved), { recursive: true });
  const link = business_id => fs.writeFileSync(file, JSON.stringify({ business_id }));
  const groupRoute = '/networks/founders/groups';
  for (const switchAt of ['/computers', groupRoute]) {
    link('pine');
    const calls = [];
    const result = await observeAdapter(root, 'networks', 'pine', { token: 'fixture', apiRequestJson: async route => {
      calls.push(route);
      if (route === switchAt) {
        link('oak');
        fs.writeFileSync(saved, 'new result');
      }
      const computers = [{ kind: 'team', id: 'pine', networks: [{ slug: 'founders', state: 'in' }] }];
      return { ok: true, data: route === '/computers' ? { computers } : { groups: [{ you: { member: true } }] } };
    } });
    assert.deepEqual(calls, switchAt === '/computers' ? ['/computers'] : ['/computers', groupRoute]);
    assert.equal(result.verdict, 'unknown');
    assert.equal(result.observation, null);
    assert.equal(fs.readFileSync(saved, 'utf8'), 'new result');
  }
});
