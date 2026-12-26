'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { discover, assign, splitParent } = require('../scripts/ci-test-shard');
const { fullGroups } = require('../scripts/ci-test-plan');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-test-groups-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function write(root, file, content) {
  fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  fs.writeFileSync(path.join(root, file), content);
}

function enableActions(t) {
  const actions = process.env.GITHUB_ACTIONS;
  process.env.GITHUB_ACTIONS = 'true';
  t.after(() => {
    if (actions === undefined) delete process.env.GITHUB_ACTIONS;
    else process.env.GITHUB_ACTIONS = actions;
  });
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
  const shards = assign(files, fullGroups, undefined, { split: true });
  assert.deepEqual(shards.flatMap(s => s.files).sort(), files);
  const costs = shards.map(s => s.milliseconds);
  assert.ok(Math.max(...costs) / Math.min(...costs) < 1.05, costs.join(', '));
  const splitParents = new Set(files.map(f => splitParent(f)).filter(Boolean));
  assert.ok(splitParents.size >= 6);
  for (const parent of splitParents) {
    const parts = files.filter(f => f === parent || splitParent(f) === parent);
    assert.equal(new Set(parts.map(f => shards.findIndex(s => s.files.includes(f)))).size, parts.length, parts.join(', '));
    // One missing or misnumbered part would drop its share of the tests.
    const total = parts.length;
    const own = fs.readFileSync(path.join(__dirname, '..', parent), 'utf8');
    assert.ok(own.includes(`.splitTests('1/${total}'`), `${parent} has ${total} files`);
    for (let i = 2; i <= total; i++) {
      const file = parent.replace(/\.test\.([cm]?[jt]s)$/, `.part-${i}.test.$1`);
      assert.ok(fs.readFileSync(path.join(__dirname, '..', file), 'utf8').includes(`runPart('../${path.basename(parent)}', '${i}/${total}')`), file);
    }
  }
});

test('parts with their own recorded costs use them and the parent carries the rest', () => {
  const files = ['test/big.test.js', 'test/big.part-2.test.js', 'test/big.part-3.test.js'];
  const weights = { 'test/big.test.js': 9000, 'test/big.part-2.test.js': 2000, 'test/big.part-3.test.js': 1000 };
  const costs = (w) => Object.fromEntries(assign(files, 3, w, { split: true }).map(s => [s.files[0], s.milliseconds]));
  assert.deepEqual(costs(weights), { 'test/big.test.js': 6000, 'test/big.part-2.test.js': 2000, 'test/big.part-3.test.js': 1000 });
  // One part without a record: the file is shared out evenly, as before.
  delete weights['test/big.part-3.test.js'];
  assert.deepEqual(costs(weights), { 'test/big.test.js': 3000, 'test/big.part-2.test.js': 3000, 'test/big.part-3.test.js': 3000 });
});

test('a split file runs every test and describe block in exactly one part', (t) => {
  const root = fixture(t);
  write(root, 'helper.cjs', fs.readFileSync(path.join(__dirname, 'helpers/test-part.js')));
  write(root, 'test/big.test.js', `
const test = require('../helper.cjs').splitTests('1/3', { first: /shared/ });
const ran = (name) => () => console.log('ran ' + name);
test('one', ran('one'));
test('shared a', ran('shared a'));
test.describe('group', () => { test('inside a', ran('inside a')); test('inside shared b', ran('inside shared b')); });
test('two', ran('two'));
test('shared c', ran('shared c'));
test.suite('group two', () => { test('inside c', ran('inside c')); });
`);
  const seen = [];
  const env = { ...process.env, ATRIS_TEST_SPLIT: '1' };
  delete env.NODE_TEST_CONTEXT;
  for (let i = 1; i <= 3; i++) {
    if (i > 1) write(root, `test/big.part-${i}.test.js`, `require('../helper.cjs').runPart('./test/big.test.js', '${i}/3');\n`);
    const run = spawnSync(process.execPath, [i === 1 ? 'test/big.test.js' : `test/big.part-${i}.test.js`], { cwd: root, env, encoding: 'utf8' });
    assert.equal(run.status, 0, run.stdout + run.stderr);
    seen.push([...run.stdout.matchAll(/^(?:# )?ran (.*)$/gm)].map(m => m[1]));
  }
  assert.deepEqual(seen, [['shared a', 'shared c'], ['one', 'two'], ['inside a', 'inside shared b', 'inside c']]);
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
  enableActions(t);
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

test('Actions identifies the failed file even without access to runner logs', t => {
  const root = fixture(t);
  write(root, 'test/bad,%2C.test.js', "require('node:test')('private title', () => { throw Error('private value'); });");
  write(root, 'test/good.test.js', "require('node:test')('passes', () => {});");
  enableActions(t);
  const result = runGroup(root, '1/1');
  assert.equal(result.status, 1);
  assert.deepEqual(result.stdout.split('\n').filter(line => line.startsWith('::error ')), [
    '::error file=test/bad%2C%252C.test.js::Test file failed',
  ]);
});

test('Actions locates the failed assertion in a split parent without publishing its details', t => {
  const root = fixture(t);
  write(root, 'test/motion,%2C.part-6.test.js', "require('./motion,%2C.test.js');");
  write(root, 'test/motion,%2C.test.js', [
    "if (require.main !== module) require('node:test')('private title', () => {",
    "  const assert = require('node:assert/strict');",
    "  assert.equal(1, 2, 'private value');",
    "});",
  ].join('\n'));
  enableActions(t);
  const result = runGroup(root, '1/1');
  assert.equal(result.status, 1, result.stdout + result.stderr);
  const lines = result.stdout.split('\n').filter(line => line.startsWith('::error '));
  assert.deepEqual(lines, ['::error file=test/motion%2C%252C.test.js,line=3::Assertion failed (part 6)']);
  const timings = [...result.stdout.matchAll(/^ci-file-timing (.+)$/gm)].map(match => JSON.parse(match[1]));
  assert.deepEqual(timings.filter(row => !row[2]).map(row => row[0]), ['test/motion,%2C.part-6.test.js']);
});

test('an assertion in another module keeps the annotation on its scheduled file', t => {
  const root = fixture(t);
  write(root, 'private.js', "require('node:assert/strict').fail('private value');");
  write(root, 'test/from-helper.test.js', "require('node:test')('private title', () => require('../private'));");
  enableActions(t);
  const result = runGroup(root, '1/1');
  assert.equal(result.status, 1);
  const lines = result.stdout.split('\n').filter(line => line.startsWith('::error '));
  assert.equal(lines.length, 1);
  assert.match(lines[0], /^::error file=test\/from-helper\.test\.js(?:,line=1::Assertion failed|::Test file failed)$/);
});
