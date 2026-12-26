'use strict';

process.env.ATRIS_WISH_NO_DRIVER = process.env.ATRIS_WISH_NO_DRIVER || '1';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const taskDb = require('../lib/task-db');
const { sweepWishes } = require('../lib/wish-delegate');

function workspace() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-wish-autoclose-'));
  fs.mkdirSync(path.join(root, 'atris'), { recursive: true });
  return root;
}

function appendWish(root, record) {
  const file = path.join(root, '.atris', 'state', 'wishes.jsonl');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, `${JSON.stringify(record)}\n`, 'utf8');
}

function readWishes(root) {
  return fs.readFileSync(path.join(root, '.atris', 'state', 'wishes.jsonl'), 'utf8')
    .trim().split(/\r?\n/).filter(Boolean).map(JSON.parse);
}

function addTask(db, root, status) {
  return taskDb.addTask(db, {
    title: `${status} wish task`,
    workspaceRoot: root,
    status,
    claimedBy: status === 'claimed' ? 'builder' : undefined,
  }).id;
}

test('wish sweep fulfills landed delegated work once and leaves other wishes untouched', () => {
  const root = workspace();
  const dbPath = path.join(root, '.atris', 'tasks.db');
  try {
    const db = taskDb.open(dbPath);
    const doneTaskId = addTask(db, root, 'claimed');
    assert.equal(taskDb.doneTask(db, { id: doneTaskId, actor: 'builder' }).updated, true);
    taskDb.reviewTask(db, { id: doneTaskId, actor: 'reviewer', reward: 1, proof: 'Order count verified' });
    fs.mkdirSync(path.join(root, '.atris/state'), { recursive: true });
    fs.writeFileSync(path.join(root, '.atris/state/missions.jsonl'), JSON.stringify({
      id: 'mission-landed', status: 'complete', task_ids: [doneTaskId],
    }) + '\n');
    const claimedTaskId = addTask(db, root, 'claimed');
    const closedTaskId = addTask(db, root, 'done');
    appendWish(root, {
      id: 'wish-landed', status: 'delegated', task_id: doneTaskId,
      mission_id: 'mission-landed', ts: new Date().toISOString(),
    });
    appendWish(root, {
      id: 'wish-active', status: 'delegated', task_id: claimedTaskId,
      mission_id: 'mission-active', ts: new Date().toISOString(),
    });
    appendWish(root, {
      id: 'wish-closed', status: 'delegated', task_id: closedTaskId,
      mission_id: 'mission-closed', ts: new Date().toISOString(),
    });
    appendWish(root, {
      id: 'wish-closed', kind: 'closed', status: 'closed',
      task_id: closedTaskId, mission_id: 'mission-closed', ts: new Date().toISOString(),
    });

    const first = sweepWishes(root, { dbPath });
    assert.equal(first.fulfilled, 1);
    assert.equal(first.fulfilled_results.length, 1);
    assert.equal(first.fulfilled_results[0].wish_id, 'wish-landed');
    assert.equal(first.fulfilled_results[0].task_status, 'done');
    assert.equal(
      first.fulfilled_results[0].review_ask,
      'atris wish review wish-landed "<your line>" [--score]',
    );

    const afterFirst = readWishes(root);
    assert.equal(afterFirst.filter((record) => record.status === 'fulfilled').length, 1);
    assert.equal(afterFirst.at(-1).kind, 'fulfilled');

    const second = sweepWishes(root, { dbPath });
    assert.equal(second.fulfilled, 0);
    assert.deepEqual(second.fulfilled_results, []);
    const afterSecond = readWishes(root);
    assert.equal(afterSecond.filter((record) => record.status === 'fulfilled').length, 1);
    assert.equal(afterSecond.some((record) => record.id === 'wish-active' && record.status === 'fulfilled'), false);
    assert.equal(afterSecond.some((record) => record.id === 'wish-closed' && record.status === 'fulfilled'), false);
  } finally {
    taskDb.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

function sweepBoard(t) {
  const root = workspace();
  const other = workspace();
  t.after(() => {
    taskDb.close();
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(other, { recursive: true, force: true });
  });
  const dbPath = path.join(root, '.atris', 'tasks.db');
  const db = taskDb.open(dbPath);
  const accepted = (workspaceRoot = root, metadata) => {
    const { id } = taskDb.addTask(db, { title: 'Count orders', workspaceRoot, metadata,
      status: 'claimed', claimedBy: 'builder' });
    assert.equal(taskDb.acceptTask(db, { id, actor: 'reviewer', reward: 1, proof: 'Order count check passed' }).updated, true);
    return id;
  };
  const delegate = (id, task_id, extra) => appendWish(root, { id, task_id, status: 'delegated', ...extra });
  const sweep = () => sweepWishes(root, { dbPath }).fulfilled_results.map(row => row.id);
  return { root, other, db, accepted, delegate, sweep };
}

test('a matching local task cannot fulfill a cloud wish, even after a partial update', t => {
  const { root, accepted, delegate, sweep } = sweepBoard(t);
  const task = accepted();
  delegate('wish-cloud', task, { cloud: true, cloud_scope: {} });
  delegate('wish-partial', task, { cloud: true });
  delegate('wish-partial', task);
  delegate('wish-local', task);
  assert.deepEqual(sweep(), ['wish-local']);
  assert.deepEqual(sweep(), []);
  assert.deepEqual(readWishes(root).filter(w => w.kind === 'fulfilled').map(w => w.id), ['wish-local']);
});

test('a wish needs acceptance and a receipt in its own project and business', t => {
  const { root, other, db, accepted, delegate, sweep } = sweepBoard(t);
  fs.writeFileSync(path.join(root, '.atris', 'business.json'), JSON.stringify({ business_id: 'bakery', workspace_id: 'shop' }));
  const unreviewed = addTask(db, root, 'claimed');
  assert.equal(taskDb.doneTask(db, { id: unreviewed, actor: 'builder' }).updated, true);
  delegate('wish-unreviewed', unreviewed);
  const empty = addTask(db, root, 'claimed');
  assert.equal(taskDb.acceptTask(db, { id: empty, actor: 'reviewer', reward: 1 }).updated, true);
  delegate('wish-no-proof', empty);
  delegate('wish-other', accepted(other));
  delegate('wish-wrong-team', accepted(root, { business_id: 'cafe' }));
  delegate('wish-wrong-office', accepted(root, { workspace_id: 'office' }));
  delegate('wish-ok', accepted(root, { business_id: 'bakery', workspace_id: 'shop' }));
  assert.deepEqual(sweep(), ['wish-ok']);
});

test('a wish cannot finish from just the first task of a linked mission', t => {
  const { root, db, accepted, delegate, sweep } = sweepBoard(t);
  const first = accepted();
  const next = addTask(db, root, 'claimed');
  delegate('wish-both', first, { mission_id: 'mission-both' });
  fs.writeFileSync(path.join(root, '.atris/state/missions.jsonl'), JSON.stringify({
    id: 'mission-both', status: 'active', task_ids: [first, next],
  }) + '\n');
  assert.deepEqual(sweep(), []);
  assert.equal(taskDb.acceptTask(db, { id: next, actor: 'reviewer', reward: 1, proof: 'Second count passed' }).updated, true);
  assert.deepEqual(sweep(), ['wish-both']);
});

test('an omitted, missing or replaced mission link cannot release the old task', t => {
  const { root, accepted, delegate, sweep } = sweepBoard(t);
  const first = accepted(), replacement = accepted();
  delegate('wish-change', first, { mission_id: 'mission-change' });
  delegate('wish-change', first);
  const file = path.join(root, '.atris/state/missions.jsonl');
  const save = ids => fs.writeFileSync(file, JSON.stringify({ id: 'mission-change', task_ids: ids }) + '\n');
  assert.deepEqual(sweep(), []);
  save([replacement]);
  assert.deepEqual(sweep(), []);
  save([first]);
  fs.appendFileSync(file, '{"id":');
  assert.deepEqual(sweep(), []);
  save([first]);
  assert.deepEqual(sweep(), ['wish-change']);
});

test('a damaged wish journal pauses fulfillment until the missing history is restored', t => {
  const { root, accepted, delegate, sweep } = sweepBoard(t);
  delegate('wish-cut', accepted());
  const file = path.join(root, '.atris/state/wishes.jsonl');
  const intact = fs.readFileSync(file);
  fs.appendFileSync(file, '{"id":"wish-cut"');
  assert.deepEqual(sweep(), []);
  fs.writeFileSync(file, intact);
  assert.deepEqual(sweep(), ['wish-cut']);
});
