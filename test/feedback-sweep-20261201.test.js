const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const cli = path.resolve(__dirname, '../bin/atris.js');
function workspace(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'feedback-sweep-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'atris'), { recursive: true });
  return root;
}
function run(root, args, extra = {}) {
  return spawnSync(process.execPath, [cli, ...args], { cwd: root, encoding: 'utf8', timeout: 20000, env: { ...process.env, HOME: root, ATRIS_SKIP_UPDATE_CHECK: '1', ...extra } });
}
test('feedback help describes account and business scope', t => {
  const result = run(workspace(t), ['feedback', '--help']);
  assert.equal(result.status, 0);
  assert.match(result.stdout, /feedback submit "message" --account/);
  assert.match(result.stdout, /feedback list --account/);
  assert.match(result.stdout, /--business <slug>/);
});
test('feedback resolve rejects unknown trailing flags', t => {
  const result = run(workspace(t), ['feedback', 'resolve', '12345678', 'Fixed', '--timeout=300', '--account']);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /unknown.*--timeout=300/i);
  for (const verb of ['close', 'delete', 'list']) {
    const rejected = run(workspace(t), ['feedback', verb, '12345678', '--timeout=300', '--account']);
    assert.notEqual(rejected.status, 0);
    assert.match(rejected.stderr, /unknown.*--timeout=300/i);
  }
  const quoted = run(workspace(t), ['feedback', 'resolve', '12345678', 'Fixed the issue', '--account']);
  assert.match(quoted.stderr, /Not logged in/);
});
test('mission dry run reports a plan without writing state', t => {
  for (const json of [false, true]) {
    const root = workspace(t);
    fs.writeFileSync(path.join(root, 'atris', 'now.md'), 'original\n');
    const args = ['mission', 'run', 'dry check', '--owner', 'tester', '--engine', 'codex', '--budget', 'quick', '--dry-run'];
    if (json) args.push('--json');
    const result = run(root, args);
    assert.equal(result.status, 0, result.stderr || result.stdout);
    if (json) assert.equal(JSON.parse(result.stdout).action, 'mission_run_dry_run');
    else assert.match(result.stdout, /dry.check/i);
    assert.deepEqual(fs.readdirSync(path.join(root, 'atris')), ['now.md']);
    assert.equal(fs.readFileSync(path.join(root, 'atris', 'now.md'), 'utf8'), 'original\n');
    assert.equal(fs.existsSync(path.join(root, '.atris')), false);
  }
});
test('scratch task writes preserve real workspace views', t => {
  const nonTmpBase = path.resolve(__dirname, '..');
  for (const envKey of ['ATRIS_TASKS_DB', 'ATRIS_TEST_STATE_DIR']) {
    const root = fs.mkdtempSync(path.join(nonTmpBase, '.tmp-feedback-sweep-ws-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    fs.mkdirSync(path.join(root, 'atris'), { recursive: true });
    const scratch = workspace(t);
    const todo = path.join(root, 'atris', 'TODO.md');
    const projection = path.join(root, '.atris', 'state', 'tasks.projection.json');
    fs.mkdirSync(path.dirname(projection), { recursive: true });
    fs.writeFileSync(todo, 'original todo\n');
    fs.writeFileSync(projection, 'original projection\n');
    const value = envKey === 'ATRIS_TASKS_DB' ? path.join(scratch, 'tasks.db') : scratch;
    const result = run(root, ['task', 'delegate', 'scratch task', '--to', 'tester', '--json'], { [envKey]: value });
    assert.equal(result.status, 0, result.stderr || result.stdout);
    assert.equal(fs.readFileSync(todo, 'utf8'), 'original todo\n');
    assert.equal(fs.readFileSync(projection, 'utf8'), 'original projection\n');
  }
});

test('existing and due mission dry runs leave mission state untouched', t => {
  for (const due of [false, true]) for (const json of [false, true]) {
    const root = workspace(t);
    const state = path.join(root, '.atris', 'state');
    fs.mkdirSync(state, { recursive: true });
    const mission = { id: 'mission-dry-existing', objective: 'Finish the useful work', owner: 'tester', status: 'planning', runner: 'claude', cadence: '1m', verifier: 'true', always_on: true, created_at: '2020-01-01T00:00:00Z', updated_at: '2020-01-01T00:00:00Z', human_asks: [], task_ids: [] };
    fs.writeFileSync(path.join(state, 'missions.jsonl'), JSON.stringify(mission) + '\n');
    fs.writeFileSync(path.join(state, 'mission_events.jsonl'), 'existing events\n');
    fs.writeFileSync(path.join(state, 'codex_goal.json'), 'existing goal\n');
    fs.writeFileSync(path.join(root, 'atris', 'now.md'), 'existing now\n');
    const files = [path.join(state, 'missions.jsonl'), path.join(state, 'mission_events.jsonl'), path.join(state, 'codex_goal.json'), path.join(root, 'atris', 'now.md')];
    const before = files.map(file => fs.readFileSync(file, 'utf8'));
    const args = ['mission', 'run', due ? '--due' : mission.id, '--dry-run'];
    if (json) args.push('--json');
    const result = run(root, args);
    assert.equal(result.status, 0, result.stderr || result.stdout);
    if (json) assert.equal(JSON.parse(result.stdout).action, 'mission_run_dry_run');
    else assert.match(result.stdout, /Mission dry run/);
    assert.deepEqual(files.map(file => fs.readFileSync(file, 'utf8')), before);
  }
});
test('shared task-view guard allows workspace databases and temporary workspaces', t => {
  const { isScratchTaskViewBlocked, writeFileAtomic } = require('../lib/json-file');
  const nonTmpRoot = fs.mkdtempSync(path.join(path.resolve(__dirname, '..'), '.tmp-feedback-sweep-guard-'));
  t.after(() => fs.rmSync(nonTmpRoot, { recursive: true, force: true }));
  const view = path.join(nonTmpRoot, '.atris', 'state', 'tasks.projection.json');
  const oldDb = process.env.ATRIS_TASKS_DB;
  const oldState = process.env.ATRIS_TEST_STATE_DIR;
  t.after(() => {
    if (oldDb === undefined) delete process.env.ATRIS_TASKS_DB; else process.env.ATRIS_TASKS_DB = oldDb;
    if (oldState === undefined) delete process.env.ATRIS_TEST_STATE_DIR; else process.env.ATRIS_TEST_STATE_DIR = oldState;
  });
  delete process.env.ATRIS_TEST_STATE_DIR;
  process.env.ATRIS_TASKS_DB = path.join(nonTmpRoot, '.atris', 'tasks.db');
  assert.equal(isScratchTaskViewBlocked(view), false);
  writeFileAtomic(view, 'allowed');
  assert.equal(fs.readFileSync(view, 'utf8'), 'allowed');
  process.env.ATRIS_TASKS_DB = path.join(fs.realpathSync(workspace(t)), 'tasks.db');
  assert.equal(isScratchTaskViewBlocked(view), true);
  writeFileAtomic(view, 'blocked');
  assert.equal(fs.readFileSync(view, 'utf8'), 'allowed');
  delete process.env.ATRIS_TASKS_DB;
  process.env.ATRIS_TEST_STATE_DIR = fs.realpathSync(workspace(t));
  assert.equal(isScratchTaskViewBlocked(view), true);
  assert.equal(isScratchTaskViewBlocked(path.join(os.tmpdir(), 'example', 'atris', 'TODO.md')), false);
});
