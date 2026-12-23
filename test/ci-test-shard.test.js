'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { discover, assign, splitParent } = require('../scripts/ci-test-shard');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-test-groups-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function write(root, file, content) {
  fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  fs.writeFileSync(path.join(root, file), content);
}

function runGroup(root, ...args) {
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  delete env.ATRIS_TEST_SPLIT;
  return spawnSync(process.execPath, ['-e',
    'process.exitCode = require(process.argv[1]).main(process.argv.slice(3), process.argv[2])',
    path.join(__dirname, '../scripts/ci-test-shard.js'), root, ...args],
  { encoding: 'utf8', timeout: 30000, env });
}

test('eight groups preserve native discovery, new tests, helpers, and split test parts', (t) => {
  const root = fixture(t);
  const files = ['test/example.test.js', 'test/helpers/helper.js', 'scripts/test.js',
    'nested/test/sample.cjs', 'test-new.js', 'example_test.js', 'other.test.mjs',
    'test/sample.ts', 'test/sample.mts', 'test/sample.cts'];
  for (const file of files) write(root, file, `console.log('ran ${file}');\n`);
  write(root, 'node_modules/ignored/test.js', "throw Error('must not run');");
  write(root, 'nested/node_modules/pkg/test.js', "throw Error('must not run');");
  write(root, 'unrelated.js', "throw Error('must not run');");
  // Use the real split helper, so the complete set must survive the same env
  // and file separation used by the workflow.
  write(root, 'helper.cjs', fs.readFileSync(path.join(__dirname, 'helpers/test-part.js')));
  write(root, 'test/commands.test.js', `
const test = require('../helper.cjs').splitTests('1/4');
for (let i = 0; i < 12; i++) test('case ' + i, () => console.log('case-ran ' + i));
`);
  for (let i = 2; i <= 4; i++) write(root, `test/commands.part-${i}.test.js`,
    `require('../helper.cjs').runPart('./test/commands.test.js', '${i}/4');\n`);
  const env = { ...process.env, ATRIS_TEST_SPLIT: '1' };
  delete env.NODE_TEST_CONTEXT;
  const native = spawnSync(process.execPath, ['--test'], {
    cwd: root, encoding: 'utf8', env,
  });
  assert.equal(native.status, 0, native.stdout + native.stderr);
  const discovered = discover(root);
  assert.deepEqual(discovered, [...files, 'test/commands.test.js',
    ...[2, 3, 4].map(i => `test/commands.part-${i}.test.js`)].sort());
  const shards = assign(discovered, 8, {}, { split: true });
  assert.deepEqual(shards.flatMap(s => s.files).sort(), discovered);
  const output = [];
  for (let i = 1; i <= 8; i++) {
    const run = runGroup(root, `${i}/8`);
    assert.equal(run.status, 0, run.stdout + run.stderr);
    output.push(run.stdout);
  }
  const markers = text => text.split('\n').flatMap(line => {
    const match = /^(?:# )?((?:ran|case-ran) .*)$/.exec(line);
    return match ? [match[1]] : [];
  }).sort();
  assert.deepEqual(markers(output.join('\n')), markers(native.stdout));
  assert.equal(markers(native.stdout).length, files.length + 12);
});

test('recorded GitHub costs are balanced without losing a discovered file', () => {
  const files = discover(path.join(__dirname, '..'));
  const shards = assign(files, 8, undefined, { split: true });
  assert.deepEqual(shards.flatMap(s => s.files).sort(), files);
  const costs = shards.map(s => s.milliseconds);
  assert.ok(Math.max(...costs) / Math.min(...costs) < 1.05, costs.join(', '));
  // Largest first onto the lightest shard puts the eight heaviest unsplit
  // files on eight different shards. Split families are checked separately:
  // their parent no longer carries the whole-file cost on one worker.
  const durations = require('./ci-file-durations.json');
  const splitParents = new Set(files.map(f => splitParent(f)).filter(Boolean));
  const expensive = Object.keys(durations)
    .filter(f => files.includes(f) && !splitParent(f) && !splitParents.has(f))
    .sort((x, y) => durations[y] - durations[x])
    .slice(0, 8);
  assert.equal(expensive.length, 8);
  assert.equal(new Set(expensive.map(f => shards.findIndex(s => s.files.includes(f)))).size, expensive.length, expensive.join(', '));
  for (const family of ['autoland', 'commands-6', 'first-minute', 'gm-phone-hands', 'gm-phone-motion', 'held-autosweep', 'mission-status', 'task-ready-work-root']) {
    const parts = files.filter(f => new RegExp(`(^|/)${family}(?:\\.part-\\d+)?\\.test\\.js$`).test(f));
    assert.equal(parts.length, 8);
    assert.equal(new Set(parts.map(f => shards.findIndex(s => s.files.includes(f)))).size, 8, parts.join(', '));
  }
});

test('unsplit groups count a split parent at its whole-file cost', () => {
  const files = ['test/autoland.test.js', 'test/autoland.part-2.test.js', 'test/light.test.js'];
  const weights = { 'test/autoland.test.js': 8000, 'test/light.test.js': 1000 };
  const total = shards => shards.reduce((sum, shard) => sum + shard.milliseconds, 0);
  assert.equal(total(assign(files, 2, weights)), 10000);
  assert.equal(total(assign(files, 2, weights, { split: true })), 9000);
});

test('the real runner queues the expensive file before the alphabetically first file', (t) => {
  const root = fixture(t);
  write(root, 'test/a.test.js', "require('node:test')('light fixture', () => {});");
  write(root, 'test/gm-phone-health.test.js', "require('node:test')('heavy fixture', () => {});");
  write(root, 'test/helpers/plain.js', "console.log('plain helper ran');");
  const actions = process.env.GITHUB_ACTIONS;
  process.env.GITHUB_ACTIONS = 'true';
  t.after(() => {
    if (actions === undefined) delete process.env.GITHUB_ACTIONS;
    else process.env.GITHUB_ACTIONS = actions;
  });
  const run = runGroup(root, '1/1');
  assert.equal(run.status, 0, run.stdout + run.stderr);
  assert.deepEqual(run.stdout.match(/(?:heavy|light) fixture/g), ['heavy fixture', 'light fixture']);
  const timings = [...run.stdout.matchAll(/^ci-file-timing (.+)$/gm)].map(match => JSON.parse(match[1]));
  const expected = ['test/a.test.js', 'test/gm-phone-health.test.js', 'test/helpers/plain.js'];
  assert.deepEqual(timings.map(([file]) => file).sort(), expected);
  assert.ok(timings.every(([, ms, success]) => Number.isFinite(ms) && ms >= 0 && success === true));
});

test('a failing real test returns failure and an empty group runs nothing', (t) => {
  const root = fixture(t);
  write(root, 'test/fail.test.js', "require('node:test')('fails', () => { throw Error('expected failure'); });");
  const failure = runGroup(root, '1/8');
  assert.equal(failure.status, 1, failure.stdout + failure.stderr);
  assert.match(failure.stdout, /expected failure/);
  assert.equal(runGroup(root, '8/8').status, 0);
  assert.equal(runGroup(root, '0/8').status, 1);
  assert.equal(runGroup(root, '1/0').status, 1);
  assert.equal(runGroup(root, '1/8', 'extra').status, 1);
});
