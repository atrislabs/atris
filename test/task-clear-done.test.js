'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { runCli } = require('./helpers/task-admin-cli');

const taskStore = require('../lib/task-db');

const { hasNodeSqlite: probeNodeSqlite } = require('./helpers/node-sqlite');
const hasNodeSqlite = () => probeNodeSqlite({ NODE_NO_WARNINGS: '1' });

function makeWorkspace() {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'atris-clear-done-test-')));
  fs.mkdirSync(path.join(dir, 'atris'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'atris', 'TODO.md'), [
    '# TODO.md',
    '',
    '## Backlog',
    '',
    '(Empty)',
    '',
    '## In Progress',
    '',
    '(Empty)',
    '',
    '## Review',
    '',
    '(Empty)',
    '',
    '## Completed',
    '',
    '(Empty)',
    '',
  ].join('\n'), 'utf8');
  return dir;
}

function cleanupWorkspace(dir) {
  taskStore.close();
  fs.rmSync(dir, { recursive: true, force: true });
}

function addDoneTask(db, dir, title, completedAt) {
  const created = taskStore.addTask(db, {
    title,
    tag: 'clear-done-test',
    workspaceRoot: dir,
  });
  const done = taskStore.doneTask(db, {
    id: created.id,
    status: 'done',
    actor: 'tester',
    proof: `verified ${title}`,
  });
  assert.equal(done.updated, true);
  db.prepare('UPDATE tasks SET done_at = ?, updated_at = ? WHERE id = ?')
    .run(completedAt, completedAt, created.id);
  return created.id;
}

test('task clear-done archives completed rows oldest first and leaves active rows', () => {
  if (!hasNodeSqlite()) return;
  const dir = makeWorkspace();
  const dbPath = path.join(dir, 'tasks.db');
  const env = { ATRIS_TASKS_DB: dbPath, ATRIS_AGENT_ID: 'codex' };
  try {
    const db = taskStore.open(dbPath);
    const olderAt = Date.now() - 20 * 24 * 60 * 60 * 1000;
    const newerAt = Date.now() - 2 * 24 * 60 * 60 * 1000;
    const olderId = addDoneTask(db, dir, 'Old completed task', olderAt);
    const newerId = addDoneTask(db, dir, 'New completed task', newerAt);
    const openId = taskStore.addTask(db, {
      title: 'Open task stays visible',
      tag: 'clear-done-test',
      workspaceRoot: dir,
    }).id;
    const reviewId = taskStore.addTask(db, {
      title: 'Review task stays visible',
      tag: 'clear-done-test',
      workspaceRoot: dir,
      status: 'review',
      claimedBy: 'tester',
    }).id;
    taskStore.close();

    const swept = runCli(['task', 'clear-done', '--json'], { cwd: dir, env });
    assert.equal(swept.status, 0, swept.stderr);
    const payload = JSON.parse(swept.stdout);
    assert.equal(payload.count, 2);
    assert.deepEqual(payload.sample.map(row => row.title), ['Old completed task', 'New completed task']);
    assert.equal(payload.reason, 'cleared by clear-done sweep');

    const checkedDb = taskStore.open(dbPath);
    const older = taskStore.getTask(checkedDb, olderId);
    const newer = taskStore.getTask(checkedDb, newerId);
    assert.equal(older.status, 'archived');
    assert.equal(newer.status, 'archived');
    assert.equal(older.done_at, olderAt);
    assert.equal(older.metadata.archived_from, 'done');
    assert.equal(older.metadata.archived_reason, 'cleared by clear-done sweep');
    assert.equal(taskStore.getTask(checkedDb, openId).status, 'open');
    assert.equal(taskStore.getTask(checkedDb, reviewId).status, 'review');
    const eventTypes = taskStore.listTaskEvents(checkedDb, { taskId: olderId, limit: 20 })
      .map(event => event.event_type);
    assert.ok(eventTypes.includes('completed'));
    assert.ok(eventTypes.includes('archived'));
    taskStore.close();

    const todo = fs.readFileSync(path.join(dir, 'atris', 'TODO.md'), 'utf8');
    assert.match(todo, /Open task stays visible/);
    assert.match(todo, /Review task stays visible/);
    assert.doesNotMatch(todo, /Old completed task|New completed task/);
  } finally {
    cleanupWorkspace(dir);
  }
});

test('task clear-done dry-run reports a sample and changes nothing', () => {
  if (!hasNodeSqlite()) return;
  const dir = makeWorkspace();
  const dbPath = path.join(dir, 'tasks.db');
  const env = { ATRIS_TASKS_DB: dbPath, ATRIS_AGENT_ID: 'codex' };
  try {
    const db = taskStore.open(dbPath);
    const doneId = addDoneTask(db, dir, 'Dry-run completed task', Date.now() - 10_000);
    const eventsBefore = taskStore.listTaskEvents(db, { taskId: doneId, limit: 20 }).length;
    taskStore.close();
    const todoPath = path.join(dir, 'atris', 'TODO.md');
    const todoBefore = fs.readFileSync(todoPath, 'utf8');
    const projectionPath = path.join(dir, '.atris', 'state', 'tasks.projection.json');
    assert.equal(fs.existsSync(projectionPath), false);

    const humanPreview = runCli(['task', 'clear-done', '--dry-run'], { cwd: dir, env });
    assert.equal(humanPreview.status, 0, humanPreview.stderr);
    assert.match(humanPreview.stdout, /clear-done dry-run: 1 completed task\(s\) would be archived\./);
    assert.match(humanPreview.stdout, /Dry-run completed task/);

    const preview = runCli(['task', 'clear-done', '--dry-run', '--json'], { cwd: dir, env });
    assert.equal(preview.status, 0, preview.stderr);
    const payload = JSON.parse(preview.stdout);
    assert.equal(payload.dry_run, true);
    assert.equal(payload.count, 1);
    assert.equal(payload.sample[0].title, 'Dry-run completed task');

    const checkedDb = taskStore.open(dbPath);
    assert.equal(taskStore.getTask(checkedDb, doneId).status, 'done');
    assert.equal(taskStore.listTaskEvents(checkedDb, { taskId: doneId, limit: 20 }).length, eventsBefore);
    taskStore.close();
    assert.equal(fs.readFileSync(todoPath, 'utf8'), todoBefore);
    assert.equal(fs.existsSync(projectionPath), false);
  } finally {
    cleanupWorkspace(dir);
  }
});

test('task clear-done before filter drops only old completed rows from status', () => {
  if (!hasNodeSqlite()) return;
  const dir = makeWorkspace();
  const dbPath = path.join(dir, 'tasks.db');
  const env = { ATRIS_TASKS_DB: dbPath, ATRIS_AGENT_ID: 'codex' };
  try {
    const db = taskStore.open(dbPath);
    const oldId = addDoneTask(db, dir, 'Old enough to clear', Date.now() - 10 * 24 * 60 * 60 * 1000);
    const recentId = addDoneTask(db, dir, 'Recent completed task stays', Date.now() - 24 * 60 * 60 * 1000);
    taskStore.close();

    const before = runCli(['status', '--json'], { cwd: dir, env });
    assert.equal(before.status, 0, before.stderr);
    assert.equal(JSON.parse(before.stdout).completed.length, 2);

    const swept = runCli(['task', 'clear-done', '--before', '5', '--json'], { cwd: dir, env });
    assert.equal(swept.status, 0, swept.stderr);
    const sweptPayload = JSON.parse(swept.stdout);
    assert.equal(sweptPayload.count, 1);
    assert.equal(sweptPayload.sample[0].title, 'Old enough to clear');

    const after = runCli(['status', '--json'], { cwd: dir, env });
    assert.equal(after.status, 0, after.stderr);
    assert.deepEqual(JSON.parse(after.stdout).completed.map(row => row.title), ['Recent completed task stays']);

    const checkedDb = taskStore.open(dbPath);
    assert.equal(taskStore.getTask(checkedDb, oldId).status, 'archived');
    assert.equal(taskStore.getTask(checkedDb, recentId).status, 'done');
    taskStore.close();
    const todo = fs.readFileSync(path.join(dir, 'atris', 'TODO.md'), 'utf8');
    assert.doesNotMatch(todo, /Old enough to clear/);
    assert.match(todo, /Recent completed task stays/);
  } finally {
    cleanupWorkspace(dir);
  }
});

function withBusinesses(check, extraEnv = {}) {
  const cwd = makeWorkspace();
  const env = { ATRIS_TASKS_DB: path.join(cwd, 'tasks.db'), ...extraEnv };
  try {
    fs.mkdirSync(path.join(cwd, '.atris', 'state'), { recursive: true });
    const select = business_id => fs.writeFileSync(path.join(cwd, '.atris', 'business.json'), JSON.stringify({ business_id }));
    select('cafe');
    check({ cwd, db: taskStore.open(env.ATRIS_TASKS_DB), select,
      run: (...args) => runCli(['task', ...args, '--json'], { cwd, env }) });
  } finally {
    cleanupWorkspace(cwd);
  }
}

for (const action of ['archive', 'reopen']) {
  test(action + ' checks the selected business even with an exact id', () => {
    withBusinesses(({ cwd, db, run, select }) => {
      const id = taskStore.addTask(db, { title: 'Bread menu', workspaceRoot: cwd, status: 'review',
        metadata: { business_id: 'bakery' } }).id;
      const args = [action, id, '--reason', 'menu changed'];
      assert.notEqual(run(...args).status, 0);
      assert.equal(taskStore.getTask(db, id).status, 'review');
      select('bakery');
      const result = run(...args);
      assert.equal(result.status, 0, result.stderr);
      assert.equal(taskStore.getTask(db, id).status, action === 'archive' ? 'archived' : 'open');
    });
  });
}

test('clear-done shows and archives only the selected business', () => {
  withBusinesses(({ cwd, db, run }) => {
    const [bakery, cafe] = ['bakery', 'cafe'].map(business_id => {
      const id = addDoneTask(db, cwd, business_id, Date.now());
      taskStore.updateTaskMetadata(db, id, meta => ({ ...meta, business_id }));
      return id;
    });
    for (const flags of [['--dry-run'], []]) {
      const result = run('clear-done', ...flags);
      assert.equal(result.status, 0, result.stderr);
      assert.deepEqual(JSON.parse(result.stdout).sample.map(row => row.task_id), [cafe]);
      assert.equal(taskStore.getTask(db, bakery).status, 'done');
      assert.equal(taskStore.getTask(db, cafe).status, flags.length ? 'done' : 'archived');
    }
  });
});

test('reaping a stopped mission preserves blockers in another business', () => {
  withBusinesses(({ cwd, db, run, select }) => {
    fs.writeFileSync(path.join(cwd, '.atris', 'state', 'missions.jsonl'), '{"id":"oven","objective":"repair oven","status":"stopped"}\n');
    const id = taskStore.addTask(db, { title: 'Repair oven', workspaceRoot: cwd, tag: 'mission-blocker',
      metadata: { business_id: 'bakery', mission_id: 'oven', mission_blocker_class: 'runner-failed' } }).id;
    assert.equal(JSON.parse(run('reap-mission-blockers').stdout).closed_count, 0);
    assert.equal(taskStore.getTask(db, id).status, 'open');
    select('bakery');
    assert.equal(JSON.parse(run('reap-mission-blockers').stdout).closed_count, 1);
    assert.equal(taskStore.getTask(db, id).status, 'archived');
  });
});

for (const action of ['done', 'finish']) {
  test(action + ' keeps completion and failure in the selected business', () => {
    withBusinesses(({ cwd, db, run, select }) => {
      const id = taskStore.addTask(db, { title: 'Check bread totals', workspaceRoot: cwd,
        metadata: { business_id: 'bakery' } }).id;
      const args = [action, id, '--proof', 'node --test test/menu.test.js passed all 4 checks'];
      for (const flags of [args, [action, id, '--failed']]) {
        const denied = run(...flags);
        assert.notEqual(denied.status, 0);
        assert.equal(JSON.parse(denied.stdout).reason, 'not_found');
        assert.equal(taskStore.getTask(db, id).status, 'open');
      }
      select('bakery');
      const result = run(...args);
      assert.equal(result.status, 0, result.stdout + result.stderr);
      assert.equal(taskStore.getTask(db, id).status, 'done');
    }, { ATRIS_AGENT_PROOF_ONLY: '0' });
  });
}
