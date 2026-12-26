'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
  hasNodeSqlite,
  makeTempDir: makeFixtureDir,
  cleanupTempDir,
  runCli,
  writeProjection,
  taskEnv: nextEnv,
  nextLine,
} = require('./helpers/task-next-fixture');

const makeTempDir = () => makeFixtureDir('atris-task-next-truth-');

function assertSameNext(dir, env, expected) {
  const desk = runCli(['task'], { cwd: dir, env });
  assert.equal(desk.status, 0, desk.stderr || desk.stdout);
  const next = runCli(['task', 'next'], { cwd: dir, env });
  assert.equal(next.status, 0, next.stderr || next.stdout);
  assert.equal(nextLine(next.stdout), expected);
  assert.doesNotMatch(next.stdout, /atris task step |<cmd>|<plain sentence>|Start with: atris task new "\.\.\."/);
  assert.doesNotMatch(next.stdout, /Describe the desired outcome|say yes:/i);
  return { desk, next };
}

test('task next names ready for a claimed task even when the unix user differs', () => {
  if (!hasNodeSqlite()) return;
  const dir = makeTempDir();
  try {
    fs.mkdirSync(path.join(dir, 'atris'), { recursive: true });
    const env = { ...nextEnv(dir), USER: 'ubuntu' };
    const created = runCli(['task', 'new', 'Ship the landing page', '--json'], { cwd: dir, env });
    assert.equal(created.status, 0, created.stderr || created.stdout);
    const ref = JSON.parse(created.stdout).task.display_id;
    const claimed = runCli(['task', 'claim', ref, '--as', 'keshav'], { cwd: dir, env });
    assert.equal(claimed.status, 0, claimed.stderr || claimed.stdout);
    const expected = `atris "add a test for the claimed task"`;
    const { desk, next } = assertSameNext(dir, env, expected);
    assert.equal(nextLine(desk.stdout), expected);
    const json = runCli(['task', 'next', '--json'], { cwd: dir, env });
    assert.equal(json.status, 0, json.stderr || json.stdout);
    const payload = JSON.parse(json.stdout);
    assert.equal(payload.action, 'none');
    assert.equal(payload.command, expected);
    assert.equal(payload.task.display_id, ref);
    assert.equal(payload.task.status, 'claimed');
    assert.doesNotMatch(next.stdout, /No open tasks/);
    assert.doesNotMatch(desk.stdout, /No open tasks/);
    const pasted = runCli(['do'], { cwd: dir, env });
    assert.equal(pasted.status, 0, pasted.stderr || pasted.stdout);
    assert.equal(nextLine(pasted.stdout), expected);
    assert.doesNotMatch(pasted.stdout + pasted.stderr, /No open tasks|id required|unknown/i);
    assert.doesNotMatch(pasted.stdout, /PROMPT ONLY|You are the Executor|executor\.md/);
  } finally {
    cleanupTempDir(dir);
  }
});

test('task next names accept for a certified review and does not invent a seed', () => {
  if (!hasNodeSqlite()) return;
  const dir = makeTempDir();
  try {
    writeProjection(dir, [
      {
        id: 'task-1',
        display_id: 'UNW-1',
        title: 'Older open follow-up',
        status: 'open',
        updated_at: 40,
      },
      {
        id: 'task-2',
        display_id: 'UNW-2',
        title: 'Print a human line like 4 words so the count is easy to read.',
        status: 'review',
        claimed_by: 'keshav',
        updated_at: 20,
        review: { agent_certified: true, agent_review_pass_count: 2 },
      },
    ]);
    const env = nextEnv(dir, 'certified.db');
    const expected = 'atris task accept UNW-2';
    const { next } = assertSameNext(dir, env, expected);
    assert.doesNotMatch(next.stdout, /Create: atris task new|Claim: atris task claim/);
    const json = runCli(['task', 'next', '--json'], { cwd: dir, env });
    assert.equal(json.status, 0, json.stderr || json.stdout);
    const payload = JSON.parse(json.stdout);
    assert.equal(payload.action, 'accept');
    assert.equal(payload.command, expected);
    assert.equal(payload.task.display_id, 'UNW-2');
    assert.equal(payload.task_id, 'task-2');
  } finally {
    cleanupTempDir(dir);
  }
});

test('task next names claim for an open task and does not claim it', () => {
  if (!hasNodeSqlite()) return;
  const dir = makeTempDir();
  try {
    fs.mkdirSync(path.join(dir, 'atris'), { recursive: true });
    const env = nextEnv(dir);
    const older = runCli(['task', 'new', 'Older leftover', '--json'], { cwd: dir, env });
    assert.equal(older.status, 0, older.stderr || older.stdout);
    const newer = runCli(['task', 'new', 'Make next tell the truth', '--json'], { cwd: dir, env });
    assert.equal(newer.status, 0, newer.stderr || newer.stdout);
    const olderRef = JSON.parse(older.stdout).task.display_id;
    const newerRef = JSON.parse(newer.stdout).task.display_id;
    const expected = `atris task claim ${newerRef} --as keshav`;
    assertSameNext(dir, env, expected);
    const json = runCli(['task', 'next', '--json'], { cwd: dir, env });
    assert.equal(json.status, 0, json.stderr || json.stdout);
    const payload = JSON.parse(json.stdout);
    assert.equal(payload.action, 'claim');
    assert.equal(payload.command, expected);
    assert.equal(payload.task.display_id, newerRef);
    const olderShow = JSON.parse(runCli(['task', 'show', olderRef, '--json'], { cwd: dir, env }).stdout);
    const newerShow = JSON.parse(runCli(['task', 'show', newerRef, '--json'], { cwd: dir, env }).stdout);
    assert.equal(olderShow.status, 'open');
    assert.equal(newerShow.status, 'open');
  } finally {
    cleanupTempDir(dir);
  }
});

test('empty task next names task new and does not prompt', () => {
  if (!hasNodeSqlite()) return;
  const dir = makeTempDir();
  try {
    fs.mkdirSync(path.join(dir, 'atris'), { recursive: true });
    const env = nextEnv(dir, 'empty.db');
    const next = runCli(['task', 'next'], { cwd: dir, env });
    assert.equal(next.status, 0, next.stderr || next.stdout);
    assert.match(next.stdout, /No open tasks/);
    assert.equal(nextLine(next.stdout), 'atris task new');
    assert.doesNotMatch(next.stdout, /atris task step |Start with: atris task new "\.\.\."/);
    assert.doesNotMatch(next.stdout, /Describe the desired outcome|say yes:/i);
    const json = runCli(['task', 'next', '--json'], { cwd: dir, env });
    assert.equal(json.status, 0, json.stderr || json.stdout);
    const payload = JSON.parse(json.stdout);
    assert.equal(payload.action, 'none');
    assert.equal(payload.command, 'atris task new');
    assert.equal(payload.task_id, null);
  } finally {
    cleanupTempDir(dir);
  }
});

test('task next in an uninitialized folder talks like first-minute', () => {
  if (!hasNodeSqlite()) return;
  const dir = makeTempDir();
  try {
    const env = nextEnv(dir, 'fresh.db');
    const minute = runCli([], { cwd: dir, env });
    const task = runCli(['task'], { cwd: dir, env });
    const next = runCli(['task', 'next'], { cwd: dir, env });
    assert.equal(minute.status, 0, minute.stderr || minute.stdout);
    assert.equal(task.status, 0, task.stderr || task.stdout);
    assert.equal(next.status, 0, next.stderr || next.stdout);
    assert.equal(task.stdout.trim(), minute.stdout.trim());
    assert.equal(next.stdout.trim(), minute.stdout.trim());
    assert.match(next.stdout, /this folder is empty/);
    assert.equal(nextLine(next.stdout), 'atris "what do you want here?"');
    assert.doesNotMatch(next.stdout, /No open tasks|atris task new/);
    assert.doesNotMatch(next.stdout, /atris task step |Describe the desired outcome|say yes:/i);
    assert.equal(fs.existsSync(path.join(dir, 'atris')), false);
    assert.equal(fs.existsSync(path.join(dir, '.atris')), false);
    assert.equal(fs.existsSync(path.join(dir, 'fresh.db')), false);

    const json = runCli(['task', 'next', '--json'], { cwd: dir, env });
    assert.equal(json.status, 0, json.stderr || json.stdout);
    const payload = JSON.parse(json.stdout);
    assert.equal(payload.action, 'none');
    assert.equal(payload.command, 'atris "what do you want here?"');
    assert.equal(payload.task_id, null);
    assert.doesNotMatch(json.stdout, /atris task new/);
    assert.equal(fs.existsSync(path.join(dir, '.atris')), false);
  } finally {
    cleanupTempDir(dir);
  }
});

test('task next names skipped decision refs, titles, choice, and show command in text and JSON', () => {
  const dir = makeTempDir();
  const env = nextEnv(dir, 'alex');
  try {
    writeProjection(dir, [
      {
        id: 'task-1',
        display_id: 'UNW-1',
        title: 'Choose Stripe or Paddle for checkout',
        status: 'open',
        tag: 'billing',
        tags: ['needs-human'],
        metadata: {
          tags: ['needs-human'],
          what_changes: 'Pick the billing provider before wiring webhooks.',
        },
        updated_at: 20,
      },
      {
        id: 'task-2',
        display_id: 'UNW-2',
        title: 'Keep the notification bell or remove it',
        status: 'open',
        tag: 'decision',
        updated_at: 10,
      },
    ]);

    const text = runCli(['task', 'next'], { cwd: dir, env });
    assert.notEqual(text.status, 0);
    assert.match(text.stdout, /decision row: human judgment required/);
    assert.match(text.stdout, /UNW-1: Choose Stripe or Paddle for checkout/);
    assert.match(text.stdout, /UNW-2: Keep the notification bell or remove it/);
    assert.match(text.stdout, /choice: Pick the billing provider before wiring webhooks\./);
    assert.equal(nextLine(text.stdout), 'atris task show UNW-1');

    const json = runCli(['task', 'next', '--json'], { cwd: dir, env });
    assert.notEqual(json.status, 0);
    const payload = JSON.parse(json.stdout);
    assert.equal(payload.ok, false);
    assert.equal(payload.action, 'refused');
    assert.equal(payload.command, 'atris task show UNW-1');
    assert.deepEqual(payload.skipped_decision_refs, ['UNW-1', 'UNW-2']);
    assert.equal(payload.skipped_decisions.length, 2);
    assert.equal(payload.skipped_decisions[0].ref, 'UNW-1');
    assert.equal(payload.skipped_decisions[0].title, 'Choose Stripe or Paddle for checkout');
    assert.equal(payload.skipped_decisions[0].choice, 'Pick the billing provider before wiring webhooks.');
    assert.equal(payload.skipped_decisions[0].command, 'atris task show UNW-1');
  } finally {
    cleanupTempDir(dir);
  }
});

test('task next --tag needs-human surfaces decision rows instead of create-task', () => {
  const dir = makeTempDir();
  const env = nextEnv(dir, 'alex');
  try {
    writeProjection(dir, [
      {
        id: 'task-build',
        display_id: 'UNW-1',
        title: 'Wire checkout tests',
        status: 'open',
        tag: 'billing',
        updated_at: 30,
      },
      {
        id: 'task-hold',
        display_id: 'UNW-2',
        title: 'Approve annual discount tier',
        status: 'open',
        tag: 'billing',
        tags: ['needs-human'],
        metadata: {
          tags: ['needs-human'],
          choice: 'Pick 15% or 20% for annual plans.',
        },
        updated_at: 20,
      },
    ]);

    const text = runCli(['task', 'next', '--tag', 'needs-human'], { cwd: dir, env });
    assert.notEqual(text.status, 0);
    assert.match(text.stdout, /UNW-2: Approve annual discount tier/);
    assert.match(text.stdout, /choice: Pick 15% or 20% for annual plans\./);
    assert.equal(nextLine(text.stdout), 'atris task show UNW-2');
    assert.doesNotMatch(text.stdout, /atris task new/);

    const json = runCli(['task', 'next', '--tag', 'needs-human', '--json'], { cwd: dir, env });
    assert.notEqual(json.status, 0);
    const payload = JSON.parse(json.stdout);
    assert.notEqual(payload.action, 'create');
    assert.deepEqual(payload.skipped_decision_refs, ['UNW-2']);
    assert.equal(payload.command, 'atris task show UNW-2');
  } finally {
    cleanupTempDir(dir);
  }
});


function businessRoom(t) {
  const taskDb = require('../lib/task-db');
  const dir = makeTempDir();
  const root = path.join(dir, 'shop');
  fs.mkdirSync(path.join(root, 'atris'), { recursive: true });
  fs.writeFileSync(path.join(root, 'atris', 'atris.md'), '# protocol\n');
  fs.mkdirSync(path.join(root, '.atris'));
  const env = nextEnv(dir);
  const db = taskDb.open(env.ATRIS_TASKS_DB);
  t.after(() => { taskDb.close(); cleanupTempDir(dir); });
  const bind = (business_id, workspace_id) => fs.writeFileSync(path.join(root, '.atris', 'business.json'), JSON.stringify({ business_id, workspace_id }));
  bind('bakery', 'shop');
  const add = (title, status, business_id, workspace_id) => taskDb.getTask(db, taskDb.addTask(db, {
    title, status, workspaceRoot: taskDb.workspaceRoot(root), metadata: { business_id, workspace_id },
  }).id);
  const cli = (...args) => {
    const result = runCli([...args, '--human', '--json'], { cwd: root, env });
    assert.equal(result.status, 0, result.stderr || result.stdout);
    return JSON.parse(result.stdout);
  };
  return { add, bind, cli, root, get: id => taskDb.getTask(db, id) };
}

test('human next steps follow the current business across switches and hide unrelated outcomes', { skip: !hasNodeSqlite() }, t => {
  const c = businessRoom(t);
  const local = c.add('Bake bread', 'open', 'bakery', 'shop');
  const other = c.add('Roast coffee', 'review', 'cafe', 'shop');
  c.add('Fix oven', 'review', 'bakery', 'remote');
  c.add('Private receipt', 'done', 'cafe', 'remote');
  fs.writeFileSync(path.join(c.root, 'atris', 'TODO.md'), '## Backlog\n- Roast coffee\n');
  for (const [business, expected, hidden] of [['bakery', local, other], ['cafe', other, local], ['empty', null, other]]) {
    c.bind(business, 'shop');
    for (const args of [['now'], ['next'], ['task', 'next']]) {
      const data = c.cli(...args);
      const output = JSON.stringify(data).toLowerCase();
      assert.doesNotMatch(output, /fix oven|private receipt/);
      assert.ok(!output.includes(hidden.title.toLowerCase()), output);
      if (expected) assert.ok(output.includes(expected.title.toLowerCase()), output);
      if (args[0] === 'task') assert.equal(data.task_id, expected?.id || null);
    }
  }
});

test('explicit next claims skip work in other businesses before applying the queue limit', { skip: !hasNodeSqlite() }, t => {
  const c = businessRoom(t);
  const local = c.add('Count bread', 'open', 'bakery', 'shop');
  const foreign = Array.from({ length: 51 }, (_, i) => c.add('Foreign job ' + i, 'open', 'cafe', 'shop'));
  const take = () => c.cli('task', 'next', '--create-next', '--as', 'baker');
  assert.equal(take().task_id, local.id);
  assert.equal(c.get(local.id).claimed_by, 'baker');
  assert.ok(foreign.every(row => c.get(row.id).status === 'open'));
  c.bind('bakery', 'remote');
  assert.equal(take().task_id, null);
  assert.ok(foreign.every(row => c.get(row.id).status === 'open'));
});
