'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { scrubAgentEnv } = require('./helpers/agent-env');

const repoRoot = path.resolve(__dirname, '..');
const cliPath = path.join(repoRoot, 'bin', 'atris.js');
const PASSING_VERIFIER = `${process.execPath} -e "process.exit(0)"`;

const { hasNodeSqlite } = require('./helpers/node-sqlite');

function makeWorkspace() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-mission-task-gate-'));
  fs.mkdirSync(path.join(dir, 'atris', 'team', 'game-manager'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'atris', 'team', 'game-manager', 'MEMBER.md'), '# Game Manager\n');
  return dir;
}

function cleanup(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
}

function runCli(dir, args, dbRoot = dir) {
  const result = spawnSync(process.execPath, [cliPath, ...args], {
    cwd: dir,
    encoding: 'utf8',
    timeout: 20000,
    env: {
      ...scrubAgentEnv(),
      ATRIS_TASKS_DB: path.join(dbRoot, 'tasks.db'),
      ATRIS_SKIP_UPDATE_CHECK: '1',
      NODE_NO_WARNINGS: '1',
    },
  });
  if (result.error) throw result.error;
  return result;
}

function startMission(dir, objective, extra = []) {
  const start = runCli(dir, ['mission', 'start', '--no-verify', objective, '--owner', 'game-manager', '--json', ...extra]);
  assert.equal(start.status, 0, start.stderr || start.stdout);
  return JSON.parse(start.stdout).mission;
}

// The short id `atris task` prints (T6V-2), found the way a user would.
function shortRefOf(dir, taskId) {
  const board = runCli(dir, ['task', 'list', '--json']);
  assert.equal(board.status, 0, board.stderr || board.stdout);
  const row = JSON.parse(board.stdout).tasks.find((task) => task.id === taskId);
  assert.ok(row && row.display_id, board.stdout);
  return row.display_id;
}

function errorText(result) {
  return `${result.stdout}\n${result.stderr}`;
}

function missionFromList(dir, id) {
  const list = runCli(dir, ['mission', 'list', '--json']);
  assert.equal(list.status, 0, list.stderr || list.stdout);
  return JSON.parse(list.stdout).missions.find((m) => m.id === id);
}

test('mission complete refuses while the linked task is not accepted, naming the task and the accept command', { skip: !hasNodeSqlite() }, () => {
  const dir = makeWorkspace();
  try {
    const mission = startMission(dir, 'Ship one linked thing', ['--xp-task']);
    const taskId = mission.xp_task.task_id;
    assert.ok(taskId);

    const refused = runCli(dir, ['mission', 'complete', mission.id, '--proof', 'free text proof', '--json']);
    assert.equal(refused.status, 2, errorText(refused));
    const text = errorText(refused);
    const short = shortRefOf(dir, taskId);
    assert.match(short, /^[A-Z0-9]{3}-\d+$/, `short id looks like what atris task prints: ${short}`);
    assert.ok(text.includes(short), `names the short task id: ${text}`);
    assert.ok(!text.includes(taskId), `does not show the long internal id: ${text}`);
    assert.match(text, new RegExp(`atris task accept ${short}`));
    assert.equal(missionFromList(dir, mission.id).status, 'planning', 'mission did not complete');
  } finally {
    cleanup(dir);
  }
});

test('mission complete lands after the linked task is accepted with a receipt', { skip: !hasNodeSqlite() }, () => {
  const dir = makeWorkspace();
  try {
    const mission = startMission(dir, 'Ship one accepted thing', ['--xp-task']);
    const taskId = mission.xp_task.task_id;

    fs.mkdirSync(path.join(dir, 'atris', 'runs'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'atris', 'runs', 'receipt.md'), 'verifier exit 0\n');
    const accept = runCli(dir, ['task', 'accept', taskId, '--proof', 'ran node --test, exit 0, receipt atris/runs/receipt.md', '--as', 'keshavrao', '--json']);
    assert.equal(accept.status, 0, errorText(accept));

    const done = runCli(dir, ['mission', 'complete', mission.id, '--proof', 'accepted task receipt', '--json']);
    assert.equal(done.status, 0, errorText(done));
    const finished = missionFromList(dir, mission.id);
    assert.equal(finished.status, 'complete');
    assert.equal(finished.completion_gate.forced, false);
    assert.equal(finished.completion_gate.linked_tasks[0].task_id, taskId);
    assert.equal(finished.completion_gate.linked_tasks[0].state, 'accepted');
  } finally {
    cleanup(dir);
  }
});

test('--force is the loud, recorded override for an unaccepted linked task', { skip: !hasNodeSqlite() }, () => {
  const dir = makeWorkspace();
  try {
    const mission = startMission(dir, 'Ship one forced thing', ['--xp-task']);
    const done = runCli(dir, ['mission', 'complete', mission.id, '--proof', 'operator override', '--force', '--json']);
    assert.equal(done.status, 0, errorText(done));
    assert.match(done.stderr, /WARNING --force overrides the accepted-task gate/);
    const finished = missionFromList(dir, mission.id);
    assert.equal(finished.status, 'complete');
    assert.equal(finished.completion_gate.forced, true);
    assert.match(finished.completion_gate.forced_reason, /not accepted/);
  } finally {
    cleanup(dir);
  }
});

test('a mission with no linked task completes exactly as before', { skip: !hasNodeSqlite() }, () => {
  const dir = makeWorkspace();
  try {
    const mission = startMission(dir, 'Ship one unlinked thing');
    assert.deepEqual(mission.task_ids, []);
    const done = runCli(dir, ['mission', 'complete', mission.id, '--proof', 'human says done', '--json']);
    assert.equal(done.status, 0, errorText(done));
    const finished = missionFromList(dir, mission.id);
    assert.equal(finished.status, 'complete');
    assert.equal(finished.completion_gate.source, 'no_verifier');
  } finally {
    cleanup(dir);
  }
});

test('a passing verifier with --complete-on-pass parks a --task-linked mission ready until the task is accepted', { skip: !hasNodeSqlite() }, () => {
  const dir = makeWorkspace();
  try {
    const add = runCli(dir, ['task', 'add', 'Ship one verified thing', '--to', 'game-manager', '--json']);
    assert.equal(add.status, 0, errorText(add));
    const taskId = JSON.parse(add.stdout).task_id || JSON.parse(add.stdout).id || JSON.parse(add.stdout).task?.id;
    assert.ok(taskId, add.stdout);
    const mission = startMission(dir, 'Ship one verified thing', ['--task', taskId, '--verify', PASSING_VERIFIER, '--runner', 'manual']);
    assert.ok(mission.task_ids.includes(taskId));
    assert.equal(mission.xp_task_enabled, false, 'not an xp mission: the old path completed on verifier pass');

    const tick = runCli(dir, ['mission', 'tick', mission.id, '--verify', '--complete-on-pass', '--json', '--full']);
    assert.equal(tick.status, 0, errorText(tick));
    const ticked = JSON.parse(tick.stdout).mission;
    assert.equal(ticked.status, 'ready');
    assert.ok(ticked.next_action.includes(shortRefOf(dir, taskId)), ticked.next_action);
    assert.ok(!ticked.next_action.includes(taskId), 'no long internal id in the next action');
    assert.match(ticked.next_action, /atris task accept/);

    fs.mkdirSync(path.join(dir, 'atris', 'runs'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'atris', 'runs', 'receipt.md'), 'verifier exit 0\n');
    const accept = runCli(dir, ['task', 'accept', taskId, '--proof', 'ran node --test, exit 0, receipt atris/runs/receipt.md', '--as', 'keshavrao', '--json']);
    assert.equal(accept.status, 0, errorText(accept));
    const done = runCli(dir, ['mission', 'complete', mission.id, '--proof', 'atris/runs/receipt.md', '--json']);
    assert.equal(done.status, 0, errorText(done));
    assert.equal(missionFromList(dir, mission.id).status, 'complete');
  } finally {
    cleanup(dir);
  }
});

test('a mission whose linked tasks are all archived does not complete, and says so', { skip: !hasNodeSqlite() }, () => {
  const dir = makeWorkspace();
  try {
    const mission = startMission(dir, 'Ship one archived thing', ['--xp-task']);
    const short = shortRefOf(dir, mission.xp_task.task_id);
    const archived = runCli(dir, ['task', 'archive', short, '--reason', 'swept by hand']);
    assert.equal(archived.status, 0, errorText(archived));

    const refused = runCli(dir, ['mission', 'complete', mission.id, '--proof', 'free text proof', '--json']);
    assert.equal(refused.status, 2, errorText(refused));
    assert.match(errorText(refused), /every linked task \(.*\) was archived and none was accepted/);
    assert.ok(errorText(refused).includes(short), errorText(refused));
    assert.equal(missionFromList(dir, mission.id).status, 'planning', 'mission did not complete');

    const forced = runCli(dir, ['mission', 'complete', mission.id, '--proof', 'operator override', '--force', '--json']);
    assert.equal(forced.status, 0, errorText(forced));
  } finally {
    cleanup(dir);
  }
});

test('the gate counts archived as not accepted, and skips an archived task only beside an accepted one', () => {
  const { missionLinkedTaskGate } = require('../lib/mission-task-gate');
  const rows = {
    A: { id: 'AAAAAAAAAAAA', workspace_root: '/w', status: 'archived', metadata: { approval_status: 'archived' } },
    B: { id: 'BBBBBBBBBBBB', workspace_root: '/w', status: 'done', metadata: { approval_status: 'accepted', latest_agent_proof: 'receipt' } },
  };
  const fakeDb = (ids) => ({
    open: () => ({}),
    getTask: (_db, ref) => rows[Object.keys(rows).find((key) => rows[key].id === ref)] || null,
    listTasks: () => ids.map((key) => rows[key]),
    withTaskDisplayRefs: (list) => list.map((row, index) => ({ ...row, display_id: `WRK-${index + 1}` })),
    workspaceRoot: () => '/w',
    listTaskEvents: () => [],
  });
  const onlyArchived = missionLinkedTaskGate({ task_ids: ['AAAAAAAAAAAA'] }, '/w', { taskDb: fakeDb(['A']) });
  assert.equal(onlyArchived.ok, false);
  assert.equal(onlyArchived.archived_only, true);
  assert.match(onlyArchived.reason, /WRK-1/);
  // a done task swept by clear-done keeps its accepting review in the events
  rows.C = { id: 'CCCCCCCCCCCC', workspace_root: '/w', status: 'archived', metadata: { approval_status: 'archived', archived_from: 'done', latest_agent_proof: 'receipt' } };
  rows.D = { id: 'DDDDDDDDDDDD', workspace_root: '/w', status: 'archived', metadata: { approval_status: 'archived', archived_from: 'done' } };
  const swept = (key, events) => missionLinkedTaskGate({ task_ids: [rows[key].id] }, '/w', { taskDb: { ...fakeDb([key]), listTaskEvents: () => events } });
  assert.equal(swept('C', [{ event_type: 'reviewed', payload: { reward: 3 } }]).ok, true, 'accepted then swept still counts');
  assert.equal(swept('D', [{ event_type: 'completed', payload: {} }]).ok, false, 'done but never accepted, then swept, does not');
  assert.equal(swept('C', [{ event_type: 'reviewed', payload: { reward: 0 } }]).ok, false, 'a review that rejected does not count');
  assert.equal(swept('C', [
    { event_type: 'completed' }, { event_type: 'reviewed', payload: { reward: 3 } },
  ]).ok, false, 'a positive review before completion cannot accept a later hand-in');
  const beside = missionLinkedTaskGate({ task_ids: ['AAAAAAAAAAAA', 'BBBBBBBBBBBB'] }, '/w', { taskDb: fakeDb(['A', 'B']) });
  assert.equal(beside.ok, true);
});

test('mission complete with an unpassed check still names the linked task that is not accepted', { skip: !hasNodeSqlite() }, () => {
  const dir = makeWorkspace();
  try {
    const failing = `${process.execPath} -e "process.exit(1)"`;
    const mission = startMission(dir, 'Ship one checked thing', ['--xp-task', '--verify', failing]);
    const short = shortRefOf(dir, mission.xp_task.task_id);
    const refused = runCli(dir, ['mission', 'complete', mission.id, '--proof', 'free text proof']);
    assert.equal(refused.status, 2, errorText(refused));
    const text = errorText(refused);
    assert.match(text, /verifier has not passed/);
    assert.ok(text.includes(`linked task ${short} is`), `mentions the linked task: ${text}`);
    assert.match(text, new RegExp(`atris task accept ${short}`));
    assert.ok(!text.includes(mission.xp_task.task_id), 'no long internal id');
  } finally {
    cleanup(dir);
  }
});

test('the short id in the refusal is one atris task accept takes', { skip: !hasNodeSqlite() }, () => {
  const dir = makeWorkspace();
  try {
    const mission = startMission(dir, 'Ship one typed-id thing', ['--xp-task']);
    const short = shortRefOf(dir, mission.xp_task.task_id);
    fs.mkdirSync(path.join(dir, 'atris', 'runs'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'atris', 'runs', 'receipt.md'), 'verifier exit 0\n');
    const accept = runCli(dir, ['task', 'accept', short, '--proof', 'ran node --test, exit 0, receipt atris/runs/receipt.md', '--as', 'keshavrao', '--json']);
    assert.equal(accept.status, 0, errorText(accept));
    const done = runCli(dir, ['mission', 'complete', mission.id, '--proof', 'accepted task receipt', '--json']);
    assert.equal(done.status, 0, errorText(done));
  } finally {
    cleanup(dir);
  }
});

test('a reopened task cannot reuse an older acceptance or receipt after cleanup', { skip: !hasNodeSqlite() }, t => {
  const { root, db } = require('./helpers/feed-project').project(t);
  const tasks = require('../lib/task-db');
  const { missionLinkedTaskGate } = require('../lib/mission-task-gate');
  const create = () => tasks.addTask(db, { workspaceRoot: root, title: 'Count orders', status: 'claimed', claimedBy: 'scout' }).id;
  const accept = (id, proof) => assert.ok(tasks.acceptTask(db, { id, actor: 'owner', reward: 3, proof }).updated);
  const reopen = id => assert.ok(tasks.reopenTask(db, { id, actor: 'owner', reason: 'new count' }).reopened);
  const sweep = id => assert.ok(tasks.archiveTask(db, { id, actor: 'owner', fromDone: true, reason: 'tidy' }).archived);
  const gate = id => missionLinkedTaskGate({ current_task_id: id }, root, { taskDb: { ...tasks, open: () => db } });
  const revised = create();
  accept(revised, 'Original receipt');
  assert.ok(tasks.reviseTask(db, { id: revised, actor: 'owner', note: 'Correct the count', allowDone: true }).revised);
  accept(revised);
  assert.equal(gate(revised).ok, false, 'the original receipt cannot cover a requested correction');
  const id = create();
  accept(id, 'Checked Monday');
  assert.equal(gate(id).ok, true);
  // A wall-clock correction must not reorder events across the reset.
  db.prepare('UPDATE task_events SET created_at = created_at + 60000 WHERE task_id = ?').run(id);
  reopen(id);
  accept(id);
  assert.equal(gate(id).ok, false, 'a new acceptance needs a new receipt');
  sweep(id);
  assert.equal(gate(id).ok, false, 'cleanup must not revive Monday’s receipt');
  reopen(id);
  assert.ok(tasks.doneTask(db, { id, actor: 'scout', proof: 'Checked Tuesday' }).updated);
  sweep(id);
  assert.equal(gate(id).ok, false, 'a fresh receipt does not restore the first approval');
  reopen(id);
  accept(id, 'Checked Wednesday');
  sweep(id);
  assert.equal(gate(id).ok, true);
});

test('later notes cannot hide current proof or archived acceptance, or revive a prior attempt', { skip: !hasNodeSqlite() }, t => {
  const { root, db } = require('./helpers/feed-project').project(t);
  const tasks = require('../lib/task-db');
  const { missionLinkedTaskGate } = require('../lib/mission-task-gate');
  const { id } = tasks.addTask(db, { workspaceRoot: root, title: 'Check totals', status: 'claimed', claimedBy: 'scout' });
  const gate = () => missionLinkedTaskGate({ current_task_id: id }, root, { taskDb: { ...tasks, open: () => db } });
  function notes() {
    for (let i = 0; i < 205; i++) tasks.appendTaskEvent(db, {
      taskId: id, workspaceRoot: root, eventType: 'note', actor: 'owner', payload: { content: 'Update ' + i },
    });
  }
  assert.ok(tasks.acceptTask(db, { id, actor: 'owner', reward: 1, proof: 'Compared the order totals' }).updated);
  notes();
  assert.ok(gate().ok, 'receipt survives later notes');
  assert.ok(tasks.archiveTask(db, { id, actor: 'owner', fromDone: true, reason: 'cleanup' }).archived);
  assert.ok(gate().ok, 'archived approval survives later notes');
  assert.ok(tasks.reopenTask(db, { id, actor: 'owner', reason: 'Check again' }).reopened);
  assert.ok(tasks.acceptTask(db, { id, actor: 'owner', reward: 1 }).updated);
  notes();
  assert.match(gate().reason, /no receipt/);
});

test('a receipt in another project sharing the database cannot finish a mission', { skip: !hasNodeSqlite() }, t => {
  const dir = makeWorkspace();
  const other = makeWorkspace();
  t.after(() => { cleanup(dir); cleanup(other); });
  const add = runCli(other, ['task', 'add', 'Private customer totals', '--to', 'game-manager', '--json'], dir);
  assert.equal(add.status, 0, errorText(add));
  const row = JSON.parse(add.stdout);
  const id = row.task_id || row.id || row.task?.id;
  assert.ok(id);
  const accept = runCli(other, ['task', 'accept', id, '--proof', 'Ran node --test, exit 0, receipt atris/runs/receipt.md', '--as', 'owner', '--json'], dir);
  assert.equal(accept.status, 0, errorText(accept));
  const mission = startMission(dir, 'Check inventory', ['--task', id, '--verify', PASSING_VERIFIER, '--runner', 'manual']);
  const tick = runCli(dir, ['mission', 'tick', mission.id, '--verify', '--complete-on-pass', '--json', '--full']);
  assert.equal(tick.status, 0, errorText(tick));
  const after = JSON.parse(tick.stdout).mission;
  assert.equal(after.status, 'ready');
  assert.match(after.next_action, /this project/);
  const loops = runCli(dir, ['element', 'loops', '--json']);
  assert.equal(loops.status, 0, errorText(loops));
  const card = JSON.parse(loops.stdout).missions.find(m => m.id === mission.id);
  assert.match(card.blocker, /this project/);
  assert.equal(card.landed, null);
  assert.doesNotMatch(loops.stdout, /Private customer totals/);
  assert.doesNotMatch(after.next_action, /task accept|Private customer totals/);
  const complete = runCli(dir, ['mission', 'complete', mission.id, '--proof', 'checked totals', '--json']);
  assert.equal(complete.status, 2, errorText(complete));
  assert.match(errorText(complete), /this project/);
  assert.doesNotMatch(errorText(complete), /task accept|Private customer totals/);
  assert.equal(missionFromList(dir, mission.id).status, 'ready');
});

function createLinkedCheckout(root, worker) {
  const git = (...args) => {
    const run = spawnSync('git', args, { cwd: root, encoding: 'utf8', env: scrubAgentEnv() });
    assert.equal(run.status, 0, run.stderr);
  };
  git('init', '-q');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.org', 'commit', '--allow-empty', '-qm', 'initial');
  git('worktree', 'add', '-q', '--detach', worker);
}

test('a main checkout can still use an accepted receipt from its linked worktree', { skip: !hasNodeSqlite() }, t => {
  const { root, db } = require('./helpers/feed-project').project(t);
  const tasks = require('../lib/task-db');
  const { missionLinkedTaskGate } = require('../lib/mission-task-gate');
  const worker = path.join(path.dirname(root), 'worker');
  createLinkedCheckout(root, worker);
  const { id } = tasks.addTask(db, { workspaceRoot: worker, title: 'Check inventory', status: 'claimed', claimedBy: 'scout' });
  assert.ok(tasks.acceptTask(db, { id, actor: 'owner', reward: 1, proof: 'Compared inventory with orders' }).updated);
  const gate = missionLinkedTaskGate({ current_task_id: id }, root, { taskDb: { ...tasks, open: () => db } });
  assert.equal(gate.ok, true);
  assert.equal(gate.tasks[0].state, 'accepted');
  assert.equal(gate.tasks[0].has_receipt, true);
});

test('missing links and unreadable task records cannot silently waive review', () => {
  const { missionLinkedTaskGate } = require('../lib/mission-task-gate');
  const mission = { task_ids: ['review-link'] };
  const unavailable = () => { throw new Error('private database path'); };
  const db = { open: () => ({}), workspaceRoot: () => '/project',
    getTask: () => null, listTasks: () => [], withTaskDisplayRefs: rows => rows };
  for (const [override, issue] of [[{}, 'missing'], [{ open: unavailable }, 'unavailable'],
    [{ getTask: unavailable }, 'unavailable'], [{ listTasks: unavailable }, 'unavailable']]) {
    const gate = missionLinkedTaskGate(mission, '/project', { taskDb: { ...db, ...override } });
    assert.equal(gate.ok, false);
    assert.equal(gate.task_link_issue, issue);
    assert.equal(gate.accept_command, null);
    assert.doesNotMatch(JSON.stringify(gate), /private database path/);
  }
  assert.equal(missionLinkedTaskGate({}, '/project', { taskDb: { open: unavailable } }).ok, true);
});

test('malformed task links cannot turn a linked mission into an unlinked one', t => {
  const { missionLinkedTaskGate } = require('../lib/mission-task-gate');
  const fake = { open() { throw Error('unexpected lookup'); } };
  for (const fields of [{ task_ids: 'private' }, { task_ids: [['private']] }, { current_task_id: ['private'] },
    { task_id: {} }, { task_ids: [false] }, { xp_task: { task_id: ['private'] } }]) {
    const result = missionLinkedTaskGate(fields, '/shop', { taskDb: fake });
    assert.equal(result.ok, false);
    assert.equal(result.task_link_issue, 'invalid');
    assert.equal(result.accept_command, null);
    assert.doesNotMatch(JSON.stringify(result), /private/);
  }
  assert.equal(missionLinkedTaskGate({ task_ids: [], current_task_id: null }, '/shop', { taskDb: fake }).ok, true);
});

test('a malformed task list holds both automatic and explicit completion until repaired', { skip: !hasNodeSqlite() }, t => {
  const dir = makeWorkspace();
  t.after(() => cleanup(dir));
  const mission = startMission(dir, 'Check weekly orders', ['--verify', PASSING_VERIFIER, '--runner', 'manual']);
  const file = path.join(dir, '.atris', 'state', 'missions.jsonl');
  const save = row => fs.appendFileSync(file, JSON.stringify(row) + '\n');
  save({ ...mission, task_ids: 'private-reference', current_task_id: null, task_id: null, xp_task: null });
  const tick = runCli(dir, ['mission', 'tick', mission.id, '--verify', '--complete-on-pass', '--json', '--full']);
  assert.equal(tick.status, 0, errorText(tick));
  const after = JSON.parse(tick.stdout).mission;
  assert.equal(after.status, 'ready');
  assert.equal(after.task_link_issue, 'invalid');
  assert.match(after.next_action, /repair/i);
  const complete = () => runCli(dir, ['mission', 'complete', mission.id, '--proof', 'checked totals', '--json']);
  const refused = complete();
  assert.equal(refused.status, 2, errorText(refused));
  assert.doesNotMatch(errorText(refused), /private-reference|task accept/);
  const card = JSON.parse(runCli(dir, ['element', 'loops', '--json']).stdout).missions.find(m => m.id === mission.id);
  assert.match(card.blocker, /repair/i);
  const add = runCli(dir, ['task', 'add', 'Check weekly totals', '--to', 'game-manager', '--json']);
  assert.equal(add.status, 0, errorText(add));
  const row = JSON.parse(add.stdout);
  const id = row.task_id || row.id || row.task?.id;
  assert.ok(id);
  save({ ...after, task_ids: [id], task_link_issue: null });
  const pending = complete();
  assert.equal(pending.status, 2, errorText(pending));
  assert.match(errorText(pending), /task accept/);
  const accepted = runCli(dir, ['task', 'accept', id, '--proof', 'Ran node --test, exit 0, receipt atris/runs/receipt.md', '--as', 'owner', '--json']);
  assert.equal(accepted.status, 0, errorText(accepted));
  const repaired = complete();
  assert.equal(repaired.status, 0, errorText(repaired));
});

for (const verb of ['tick', 'run']) {
  test(`mission ${verb} waits for a task linked during verification`, { skip: !hasNodeSqlite() }, () => {
    const dir = makeWorkspace();
    try {
      const add = runCli(dir, ['task', 'add', 'Count open orders', '--to', 'game-manager', '--json']);
      assert.equal(add.status, 0, errorText(add));
      const row = JSON.parse(add.stdout);
      const id = row.task_id || row.id || row.task?.id;
      assert.ok(id);
      const mission = startMission(dir, 'Compare inventory', ['--verify', 'node attach.cjs', '--runner', 'manual']);
      // Simulate another writer committing a snapshot before the verifier exits.
      const linked = { ...mission, task_ids: [id], current_task_id: id };
      fs.writeFileSync(path.join(dir, 'attach.cjs'),
        `require('node:fs').appendFileSync('.atris/state/missions.jsonl', ${JSON.stringify(JSON.stringify(linked) + '\n')});`);
      const flags = verb === 'run' ? ['--no-claude', '--no-drain', '--max-ticks', '1'] : ['--verify', '--full'];
      const result = runCli(dir, ['mission', verb, mission.id, ...flags, '--complete-on-pass', '--json']);
      assert.equal(result.status, 0, errorText(result));
      const after = missionFromList(dir, mission.id);
      assert.equal(after.status, 'ready');
      assert.deepEqual(after.task_ids, [id]);
      assert.match(after.next_action, /atris task accept/);
      const done = runCli(dir, ['mission', 'complete', mission.id, '--proof', 'Checked totals', '--json']);
      assert.equal(done.status, 2, errorText(done));
    } finally {
      cleanup(dir);
    }
  });
}

test('ambiguous short task links across worktrees cannot borrow approval', { skip: !hasNodeSqlite() }, t => {
  const { root, db } = require('./helpers/feed-project').project(t);
  const tasks = require('../lib/task-db');
  const { missionLinkedTaskGate, taskLinkAction } = require('../lib/mission-task-gate');
  const worker = path.join(path.dirname(root), 'proj2');
  createLinkedCheckout(root, worker);
  const add = workspaceRoot => tasks.addTask(db, { workspaceRoot, title: 'Private inventory', status: 'claimed', claimedBy: 'scout' }).id;
  const local = add(root);
  const remote = add(worker);
  const rows = tasks.withTaskDisplayRefs(tasks.listTasks(db, { workspaceRoot: root }));
  assert.equal(rows.length, 2);
  assert.equal(rows[0].display_id, rows[1].display_id);
  const gate = ref => missionLinkedTaskGate({ current_task_id: ref }, root, { taskDb: { ...tasks, open: () => db } });
  const suggested = gate(local).accept_command;
  for (const id of [local, remote]) {
    assert.ok(tasks.acceptTask(db, { id, actor: 'owner', reward: 1, proof: 'Compared inventory with orders' }).updated);
    assert.equal(gate(id).ok, true);
  }
  const result = gate(rows[0].display_id.toLowerCase().replace('-', ''));
  assert.equal(result.ok, false);
  assert.ok(suggested.includes(local));
  assert.equal(result.task_link_issue, 'ambiguous');
  assert.match(taskLinkAction(result.task_link_issue), /full task ID/);
  assert.doesNotMatch(JSON.stringify(result), /Private inventory/);
});

test('mission complete points to reopening a failed task before asking for approval', { skip: !hasNodeSqlite() }, () => {
  const dir = makeWorkspace();
  try {
    const mission = startMission(dir, 'Check invoice totals', ['--xp-task']);
    const id = mission.xp_task.task_id;
    const fail = runCli(dir, ['task', 'fail', id, '--json']);
    assert.equal(fail.status, 0, errorText(fail));
    const ref = shortRefOf(dir, id);
    const finish = () => runCli(dir, ['mission', 'complete', mission.id, '--proof', 'checked totals']);
    const blocked = finish();
    assert.equal(blocked.status, 2);
    assert.ok(errorText(blocked).includes('atris task reopen ' + ref), errorText(blocked));
    assert.doesNotMatch(errorText(blocked), /task accept|attach a receipt/i);
    assert.equal(missionFromList(dir, mission.id).status, 'planning');
    const retry = runCli(dir, ['task', 'reopen', ref, '--json']);
    assert.equal(retry.status, 0, errorText(retry));
    const pending = finish();
    assert.equal(pending.status, 2);
    assert.match(errorText(pending), /atris task accept/);
  } finally {
    cleanup(dir);
  }
});

test('done without approval needs reopening and must not run the verifier on a refused acceptance', { skip: !hasNodeSqlite() }, () => {
  const dir = makeWorkspace();
  try {
    const mission = startMission(dir, 'Check order totals', ['--xp-task']);
    const id = mission.xp_task.task_id;
    const ref = shortRefOf(dir, id);
    const proof = 'ran node --test verify.test.js, exit 0, receipt atris/runs/order.md';
    fs.writeFileSync(path.join(dir, 'verify.test.js'), "require('node:test')('check orders', () => require('node:fs').writeFileSync('checked', 'yes'))");
    const result = runCli(dir, ['task', 'done', id, '--reward', '0', '--proof', proof, '--json']);
    assert.equal(result.status, 0, errorText(result));
    const db = new (require('node:sqlite').DatabaseSync)(path.join(dir, 'tasks.db'));
    try {
      db.prepare("UPDATE tasks SET metadata=json_set(metadata, '$.verify', 'node --test verify.test.js') WHERE id=?").run(id);
    } finally {
      db.close();
    }
    const attempt = runCli(dir, ['task', 'accept', ref, '--proof', proof]);
    assert.equal(attempt.status, 1, errorText(attempt));
    assert.doesNotMatch(errorText(attempt), /already approved/);
    assert.ok(errorText(attempt).includes('atris task reopen ' + ref), errorText(attempt));
    assert.equal(fs.existsSync(path.join(dir, 'checked')), false);
    const complete = runCli(dir, ['mission', 'complete', mission.id, '--proof', proof]);
    assert.equal(complete.status, 2);
    assert.ok(errorText(complete).includes('atris task reopen ' + ref), errorText(complete));
    assert.doesNotMatch(errorText(complete), /atris task accept/);
    const retry = runCli(dir, ['task', 'reopen', ref, '--json']);
    assert.equal(retry.status, 0, errorText(retry));
    const approved = runCli(dir, ['task', 'accept', ref, '--proof', proof, '--as', 'keshavrao', '--json']);
    const marker = path.join(dir, 'checked');
    if (process.env.ATRIS_VERIFY_IN_PROGRESS) {
      // Element is already verifying the suite. The new attempt must reach
      // the nested verifier guard without starting another verifier.
      assert.notEqual(approved.status, 0);
      assert.match(errorText(approved), /verify_reentrant/);
      assert.equal(fs.existsSync(marker), false);
    } else {
      assert.equal(approved.status, 0, errorText(approved));
      assert.equal(fs.existsSync(marker), true);
    }
  } finally {
    cleanup(dir);
  }
});
