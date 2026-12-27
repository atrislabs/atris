'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { project } = require('./helpers/feed-project');
const tasks = require('../lib/task-db');
const { loopSnapshot, loopLines } = require('../lib/element-loops');
const { stateSnapshot } = require('../lib/element-inspect');

function fixture(t) {
  const ctx = project(t);
  const state = path.join(ctx.root, '.atris', 'state');
  fs.mkdirSync(path.join(state, 'feed'), { recursive: true });
  function write(name, value) {
    fs.writeFileSync(path.join(state, name), typeof value === 'string' ? value : JSON.stringify(value));
  }
  function add(title, owner, metadata = {}, status = 'claimed', root = ctx.root) {
    return tasks.addTask(ctx.db, { workspaceRoot: root, title, claimedBy: owner, status, metadata }).id;
  }
  function cli(...args) {
    const result = spawnSync(process.execPath, [path.resolve(__dirname, '../bin/atris.js'), 'element', 'loops', ...args],
      { cwd: ctx.root, env: ctx.env, encoding: 'utf8', timeout: 15000 });
    assert.equal(result.status, 0, result.stderr + result.stdout);
    return result.stdout;
  }
  return { ...ctx, write, add, cli, state };
}

test('live task list takes precedence over a stale projection, including release and review', t => {
  const ctx = fixture(t);
  const { root, env, db, write, add, cli } = ctx;
  const id = add('Review stock', 'scout');
  const review = add('Update prices', 'writer', { pull_request: { number: 27, state: 'open' } }, 'review');
  add('Other project', 'scout', {}, 'claimed', ctx.dir);
  write('tasks.projection.json', { tasks: [{ id, title: 'Old stock', claimed_by: 'closer', status: 'claimed' }] });
  const files = () => fs.readdirSync(ctx.state, { recursive: true }).sort();
  const before = files();
  const snapshot = JSON.parse(cli('--json'));
  assert.equal(snapshot.task_source, 'live');
  assert.deepEqual(snapshot.members.map(m => m.id), [id, review]);
  assert.equal(snapshot.members[1].blocker, 'Waiting for merge');
  assert.deepEqual(snapshot, JSON.parse(JSON.stringify(stateSnapshot(root, { env }).loops)));
  assert.match(cli(), /scout · claimed · Review stock/);
  assert.deepEqual(files(), before);
  tasks.releaseTask(db, { id, actor: 'scout', reason: 'changed priority' });
  assert.deepEqual(loopSnapshot(root, env).members.map(m => m.id), [review]);
});

test('show concurrent helpers, preserve the owner and keep pending merges out of last changes', t => {
  const { root, env, write, add, db } = fixture(t);
  const done = (title, metadata) => {
    const id = add(title, 'agent:scout', metadata);
    tasks.doneTask(db, { id, status: 'done', actor: 'scout' });
    return id;
  };
  const earlier = done('Earlier job', { result: 'Checked five receipts' });
  done('Pending', { result: 'Queued, not landed', pull_request: { number: 8, state: 'open' } });
  const task = add('Check today', 'agent:scout', { blocked_reason: 'Need invoices' });
  const helper = add('Prepare summary', 'writer', {}, 'review');
  write('feed/runs.json', { entries: [
    { id: 'a', task_id: task, member: 'scout', status: 'running', pid: process.pid },
    { id: 'b', task_id: task, member: 'closer', status: 'queued' },
    { id: 'c', task_id: helper, member: 'scout', status: 'running', pid: process.pid },
    { id: 'd', member: 'writer', kind: 'ping', status: 'queued' },
    { id: 'dead', member: 'writer', kind: 'ping', status: 'running', pid: -1 },
  ] });
  const { members, notices } = loopSnapshot(root, env);
  assert.deepEqual(notices, ['One recorded worker is no longer running.']);
  assert.deepEqual(members.map(m => [m.owner, m.status, m.run_id]), [
    ['scout','running','a'], ['closer','queued','b'], ['writer','review',undefined],
    ['scout','running','c'], ['writer','queued','d'],
  ]);
  assert.equal(members[0].landed, 'Checked five receipts');
  assert.equal(members[0].landed_task_id, earlier);
  assert.equal(members[1].landed, null);
  assert.equal(members[0].blocker, 'Need invoices');
  assert.equal(members[3].task_status, 'review');
});

test('offline and incomplete sources are visible without leaking damaged rows', t => {
  const { root, env, write, cli } = fixture(t);
  write('tasks.projection.json', { tasks: [{ id: 'p', title: 'Check offline', status: 'claimed', workspace_root: '/previous/machine' }] });
  assert.equal(loopSnapshot(root, env).task_source, 'saved');
  assert.match(cli(), /saved task list/);
  assert.doesNotMatch(cli(), /other checkout/);
  write('tasks.projection.json', '{private');
  write('feed/runs.json', '{private');
  write('missions.jsonl', '{"id":"m","status":"active","objective":"Count orders"}\n{private');
  const view = JSON.parse(cli('--json'));
  assert.equal(view.notices.length, 3);
  assert.equal(view.missions[0].title, 'Count orders');
  assert.doesNotMatch(cli(), /No active loops|private/);
});

test('the terminal and inspector share the latest check, including an unavailable source', async t => {
  const { root, cli, env } = fixture(t);
  const { check } = require('../lib/element-check');
  const repo = 'demo/shop';
  const run = status => check(['ci', repo], { root, deps: { log() {}, runCheck() {
    const row = { id: 1, run_attempt: 1, repository: { full_name: repo }, status: 'completed', conclusion: 'success' };
    return { status, stdout: JSON.stringify({ workflow_runs: [row], total_count: 1 }) };
  } } });
  assert.equal(await run(0), 1);
  const ui = stateSnapshot(root, { env });
  assert.deepEqual(JSON.parse(cli('--json')).checks, ui.checks);
  assert.match(cli(), /demo\/shop · target not met · 1 of 20/);
  assert.equal(await run(1), 2);
  assert.match(cli(), /demo\/shop · unknown · Source unavailable/);
  assert.equal(JSON.parse(cli('--json')).checks[0].value, null);
});

test('mission history keeps prior successes only under the active verifier', t => {
  const { root, env, write, cli } = fixture(t);
  const first = { id: 'm', status: 'running', objective: 'Check orders', verifier: 'old',
    receipt_path: '.atris/state/pass.json', last_tick_index: 1 };
  const changed = { ...first, verifier: 'new', verifier_changed_at: '2026-01-02T00:00:00Z' };
  const receipt = { mission_id: 'm', at: '2026-01-01T00:00:00Z', verifier: 'old',
    result: { passed: true, tick: { tick_index: 1 }, landing: { changed: 'Counted orders' } } };
  const log = (...rows) => write('missions.jsonl', rows.map(row => JSON.stringify(row)).join('\n'));
  const last = () => loopSnapshot(root, env).missions[0].landed;
  write('pass.json', receipt);
  log(first);
  assert.equal(last(), 'Counted orders');
  log(first, changed);
  assert.equal(JSON.parse(cli('--json')).missions[0].landed, null);
  log(first, changed, { ...changed, verifier: 'old' });
  assert.equal(last(), null, 'switching back cannot revive the retired pass');
  const fresh = { ...changed, receipt_path: '.atris/state/new.json', last_tick_index: 2 };
  log(first, changed, fresh);
  const result = { passed: true, tick: { tick_index: 2 }, landing: { changed: 'Checked totals' } };
  const next = { ...receipt, at: '2026-01-03T00:00:00Z', verifier: 'new', result };
  for (const patch of [
    { verifier_result: { passed: false } }, { verifier_result: { passed: true, status: 2 } },
    { verifier_result: { passed: true, referee: { passed: false } } },
    { tick: { referee_result: { passed: false } } },
    { verifier_result: { passed: true, timed_out: true } },
    { tick: { tick_index: 2, started_at: '2026-01-01T23:59:59Z' } },
    { tick: { verifier_passed: false } }, { tick: { tick_index: 1 } }, { frozen: { verifier: 'old' } },
  ]) {
    write('new.json', { ...next, result: { ...result, ...patch } });
    assert.equal(last(), null, JSON.stringify(patch));
  }
  write('new.json', next);
  assert.match(cli(), /Checked totals/);
  log(first, changed, fresh, { ...fresh, status: 'failed', receipt_path: '.atris/state/retry.json',
    verifier_result: { passed: false, status: 1 } });
  assert.equal(last(), 'Checked totals');
});

test('approved work keeps its title before a runner claims the task and after a handoff', t => {
  const { root, env, db, add, cli, write } = fixture(t);
  const id = add('Check the pickup times', null, { blocked_reason: 'Need opening hours' }, 'open');
  add('Waiting for a decision', null, {}, 'open');
  const { entry } = require('../lib/feed-core')._internal.enqueue(root, {
    kind: 'task', key: 'pickup', card_id: 'pickup', member: 'scout', task_id: id,
  });
  write('missions.jsonl', JSON.stringify({ id: 'm', status: 'active', objective: 'Prepare pickup', current_task_id: id }));
  const before = JSON.parse(cli('--json'));
  assert.equal(before.members.length, 1);
  assert.equal(before.members[0].title, 'Check the pickup times');
  assert.equal(before.members[0].run_id, entry.id);
  assert.equal(before.members[0].task_status, 'open');
  assert.equal(before.members[0].blocker, 'Need opening hours');
  assert.equal(before.missions[0].blocker, 'Need opening hours');
  assert.equal(before.missions[0].task_status, 'open');
  assert.equal(tasks.getTask(db, id).status, 'open');
  assert.equal(tasks.claimTask(db, { id, claimedBy: 'scout' }).claimed, true);
  const after = loopSnapshot(root, env);
  assert.equal(after.members.length, 1);
  assert.equal(after.members[0].run_id, entry.id);
  assert.equal(after.missions[0].task_status, 'claimed');
});

test('mission blockers use the exact task ID and preserve the mission’s own reason', t => {
  const { root, env, add, write } = fixture(t);
  const id = add('Check the pickup times', 'scout', { pull_request: { number: 5, state: 'open' } }, 'review');
  add('Check the pickup times', 'scout', { blocked_reason: 'Unrelated' });
  const row = { status: 'active', objective: 'Check the pickup times', current_task_id: id };
  write('missions.jsonl', [ { ...row, id: 'one' }, { ...row, id: 'two', status: 'blocked', stop_reason: 'Ask the owner' },
    { ...row, id: 'three', current_task_id: 'missing' } ].map(r => JSON.stringify(r)).join('\n'));
  const view = stateSnapshot(root, { env }).loops;
  assert.deepEqual(view.missions.map(m => m.blocker), ['Waiting for merge','Ask the owner',null]);
  assert.equal(view.missions[0].task_status, 'review');
  assert.ok(loopLines(view).includes('    Blocked · Ask the owner'));
  assert.ok(loopLines(view).includes('    Waiting for merge'));
  assert.equal(view.missions[2].task_status, undefined);
});

test('older mission records recover a single linked task without guessing between candidates', t => {
  const { root, env, write, add } = fixture(t);
  const id = add('Review pickup times', 'scout', { blocked_reason:'Need hours' }, 'review');
  const other = add('Review pickup times', 'writer');
  const records = [
    { xp_task:{ task_id:id }, task_ids:[id] },
    { task_id:id },
    { task_ids:[id] },
    { task_ids:[id,other] },
    { xp_task:{ task_id:id }, task_id:other },
    { current_task_id:other, xp_task:{ task_id:id } },
    { current_task_id:'missing', task_ids:[id] },
    { task_ids:['not-in-this-project'] },
  ];
  write('missions.jsonl', records.map((item,i) => JSON.stringify({ id:'m'+i, status:'running', objective:'Review pickup times', ...item })).join('\n'));
  const { missions } = loopSnapshot(root,env);
  assert.deepEqual(missions.map(m => m.current_task_id), [id,id,id,undefined,undefined,other,'missing',undefined]);
  assert.deepEqual(missions.map(m => m.task_status), ['review','review','review',undefined,undefined,'claimed',undefined,undefined]);
  assert.deepEqual(missions.map(m => m.blocker), ['Need hours','Need hours','Need hours',null,null,null,null,null]);
});

test('a requested change follows the linked task until the next hand-in', t => {
  const { db, add, write, cli } = fixture(t);
  const id = add('Check orders', 'scout', {}, 'review');
  const note = 'Exclude cancelled orders';
  write('missions.jsonl', JSON.stringify({ id: 'm', status: 'blocked', stop_reason: 'Waiting for stock',
    objective: 'Count pickups', current_task_id: id }));
  assert.ok(tasks.reviseTask(db, { id, actor: 'owner', note }).revised);
  const before = JSON.parse(cli('--json'));
  assert.equal(before.members[0].revision_request, note);
  assert.equal(before.missions[0].revision_request, note);
  assert.equal(before.missions[0].blocker, 'Waiting for stock');
  assert.match(cli(), /Changes requested · Exclude cancelled orders/);
  tasks.readyTask(db, { id, actor: 'scout', proof: 'Compared the pickup list to the order ledger' });
  assert.equal(tasks.getTask(db, id).status, 'review');
  const after = JSON.parse(cli('--json'));
  assert.equal(after.members[0].revision_request, undefined);
  assert.equal(after.missions[0].revision_request, undefined);
  assert.doesNotMatch(cli(), /Exclude cancelled orders/);
});

test('returned work without a claimant remains visible once and screens sensitive notes', t => {
  const { db, add, write, cli } = fixture(t);
  const id = add('Check login', null, {}, 'review');
  add('Unrelated backlog', null, {}, 'open');
  assert.ok(tasks.reviseTask(db, { id, actor: 'owner', note: 'password=example_secret_123456789' }).revised);
  const before = JSON.parse(cli('--json'));
  assert.deepEqual(before.members.map(row => [row.id, row.status]), [[id, 'open']]);
  assert.ok(before.members[0].revision_request);
  assert.doesNotMatch(JSON.stringify(before), /example_secret/);
  write('feed/runs.json', { entries: [{ id: 'r', task_id: id, member: 'scout', status: 'queued' }] });
  const after = JSON.parse(cli('--json'));
  assert.equal(after.members.length, 1);
  assert.equal(after.members[0].run_id, 'r');
  assert.equal(after.members[0].revision_request, before.members[0].revision_request);
});

test('workers wrapping up keep the exact finished task until their queue entries end', t => {
  const { root, env, write, add, cli, db } = fixture(t);
  const done = add('Count orders', 'scout', {
    blocked_reason: 'Obsolete', pull_request: { number: 4, state: 'open' },
  });
  tasks.doneTask(db, { id: done, status: 'done', actor: 'scout' });
  const archived = add('Check pickup list', 'writer', { blocked_reason: 'Old blocker' });
  tasks.archiveTask(db, { id: archived, actor: 'writer', reason: 'cancelled' });
  const entries = [
    { id: 'finishing', task_id: done, member: 'scout', kind: 'task', status: 'running', pid: process.pid },
    { id: 'waiting', task_id: archived, member: 'writer', kind: 'task', status: 'queued' },
  ];
  write('feed/runs.json', { entries });
  const rows = JSON.parse(cli('--json')).members;
  assert.deepEqual(rows, JSON.parse(JSON.stringify(stateSnapshot(root, { env }).loops.members)));
  assert.deepEqual(rows.map(r => [r.run_id, r.status, r.title, r.task_status, r.blocker, r.landed]), [
    ['finishing', 'running', 'Count orders', 'done', 'Waiting for merge', null],
    ['waiting', 'queued', 'Check pickup list', 'archived', null, null],
  ]);
  assert.match(cli(), /writer · queued · task archived · Check pickup list/);
  tasks.updateTaskMetadata(db, done, meta => {
    meta.pull_request.state = 'closed';
    return meta;
  });
  const closed = JSON.parse(cli('--json')).members[0];
  assert.equal(closed.blocker, 'a pull request closed without merging');
  assert.equal(closed.landed, null);
  write('feed/runs.json', { entries: entries.map(r => ({ ...r, status: 'ended' })) });
  assert.deepEqual(JSON.parse(cli('--json')).members, []);
});

test('Element explains why a mission with only abandoned tasks cannot land', t => {
  const { db, add, write, cli } = fixture(t);
  const old = add('Monday count', 'scout');
  const today = add('Tuesday count', 'scout');
  const swept = add('Accepted before cleanup', 'scout');
  assert.ok(tasks.acceptTask(db, { id: swept, actor: 'owner', reward: 3, proof: 'Checked orders' }).updated);
  tasks.archiveTask(db, { id: old, actor: 'owner', reason: 'replaced' });
  tasks.archiveTask(db, { id: swept, actor: 'owner', reason: 'cleanup', fromDone: true });
  const unreviewed = add('Marked done only', 'scout', {}, 'done');
  tasks.archiveTask(db, { id: unreviewed, actor: 'owner', reason: 'cleanup', fromDone: true });
  const refs = [[old], [old, today], [swept], [old, 'unknown'], [unreviewed]];
  write('missions.jsonl', refs.map((task_ids, i) => JSON.stringify({
    id: 'day' + i, status: 'ready', objective: 'Count orders', task_ids, current_task_id: task_ids[0],
  })).join('\n'));
  const rows = JSON.parse(cli('--json')).missions;
  assert.match(rows[0].blocker, /archived.*accepted/);
  assert.deepEqual(rows.slice(1, 4).map(row => row.blocker), [null, null, null]);
  assert.match(rows[4].blocker, /archived.*accepted/);
});

test('a repeated review title is flagged without merging work, counting runs or reviving old tasks', t => {
  const { add, cli, db } = fixture(t);
  const first = add('Check the register', 'cashier', {}, 'review');
  const second = add('CHECK  the register', 'bookkeeper', {}, 'review');
  const third = add('Check the register', 'owner', {}, 'open');
  add('Check the register', 'former', {}, 'done');
  const old = add('Check the register', 'former');
  tasks.archiveTask(db, { id: old, actor: 'former', reason: 'superseded' });
  add('Check the registers', 'cook', {}, 'review');
  add('Open shop', 'cashier');
  add('OPEN SHOP', 'owner');
  const read = () => JSON.parse(cli('--json'));
  const snapshot = read();
  assert.equal(snapshot.reviews.count, 3);
  assert.equal(snapshot.reviews.repeated_titles.length, 1);
  const group = snapshot.reviews.repeated_titles[0];
  assert.deepEqual(group.task_ids.sort(), [first,second,third].sort());
  assert.match(cli(), /3 active tasks share a title in review/i);
  assert.deepEqual(read().members, snapshot.members);
});

test('saved review matches retain their warning and a missing task list gives no review count', t => {
  const { write, cli } = fixture(t);
  const read = () => JSON.parse(cli('--json'));
  assert.equal(read().reviews, null);
  write('tasks.projection.json', { tasks: [
    { id: '1', title: 'Order milk', status: 'review' },
    { id: '2', title: 'Order milk', status: 'claimed' },
    { id: '3', title: 'Order milk', status: 'failed' }
  ] });
  assert.equal(read().reviews.count, 1);
  assert.equal(read().task_source, 'saved');
  assert.match(cli(), /Using a saved task list/);
  assert.match(cli(), /2 active tasks share a title in review/);
});

test('loop cards keep task links without exposing keys in repeated titles, results or blockers', t => {
  const { root, env, add, cli, write } = fixture(t);
  const sensitive = 'password=example_secret_123456789';
  add('Old work', 'scout', { result: sensitive }, 'done');
  const id = add('Review ' + sensitive, 'scout', { blocked_reason: sensitive }, 'review');
  add('Review ' + sensitive, 'writer', {}, 'claimed');
  write('feed/runs.json', { entries: [
    { id: 'waiting', member: 'closer', title: sensitive, status: 'queued', reason: sensitive },
  ] });
  write('missions.jsonl', [
    { id: 'm', status: 'active', objective: 'Restock', current_task_id: id },
    { id: 'n', status: 'blocked', objective: sensitive, verifier_result: { passed: false, reason: sensitive } },
  ].map(row => JSON.stringify(row)).join('\n'));
  const view = JSON.parse(cli('--json'));
  for (const text of [JSON.stringify(view), cli(), JSON.stringify(stateSnapshot(root, { env }))]) {
    assert.doesNotMatch(text, /example_secret/);
  }
  assert.equal(view.missions[0].current_task_id, id);
  assert.ok(view.reviews.repeated_titles[0].task_ids.includes(id));
  assert.equal(view.missions[0].title, 'Restock');
  assert.ok(view.members.every(member => member.title));
  assert.ok(view.missions.every(mission => mission.blocker));
});

test('a cleanup preserves accepted work and exposes reopened tasks missing fresh proof', t => {
  const { db, add, write, cli } = fixture(t);
  const first = add('Monday orders', 'scout');
  const next = add('Tuesday orders', 'scout');
  add('Wednesday orders', 'scout');
  const accept = (id, proof) => assert.ok(tasks.acceptTask(db, { id, actor: 'owner', reward: 3, proof }).updated);
  const sweep = id => assert.ok(tasks.archiveTask(db, { id, actor: 'owner', fromDone: true, reason: 'cleanup' }).archived);
  accept(first, 'Saw Monday receipts');
  sweep(first);
  accept(next, 'Early count');
  assert.ok(tasks.reopenTask(db, { id: next, actor: 'owner', reason: 'more orders' }).reopened);
  assert.ok(tasks.claimTask(db, { id: next, claimedBy: 'scout' }).claimed);
  accept(next);
  write('missions.jsonl', [first, next].map(id => JSON.stringify({
    id, status: 'ready', objective: 'Count orders', current_task_id: id,
  })).join('\n'));
  for (const archived of [false, true]) {
    if (archived) sweep(next);
    const snapshot = JSON.parse(cli('--json'));
    assert.equal(snapshot.missions[0].blocker, null);
    assert.match(snapshot.missions[1].blocker, /receipt/);
    assert.equal(snapshot.members[0].landed_task_id, first);
    assert.equal(snapshot.members[0].landed, 'Monday orders');
    assert.match(cli(), /Last change · Monday orders/);
  }
});

test('loop cards screen roadmap entries and owner names without changing task counts or source text', t => {
  const { root, env, cli, write } = fixture(t);
  const secret = 'password=example_secret_123456789';
  const source = ['## Open loop items', '- [ ] Review ' + secret, '- [ ] Check receipts',
    '- [~] Rotate ' + secret, '- [x] Remove ' + secret].join('\n');
  const file = path.join(root, 'ROADMAP.md');
  fs.writeFileSync(file, source);
  write('missions.jsonl', JSON.stringify({ id: 'm', status: 'active', objective: 'Check orders', owner: secret }));
  write('feed/runs.json', { entries: [
    { id: 'q', member: secret, title: 'Check totals', status: 'queued' },
  ] });
  const snapshot = JSON.parse(cli('--json'));
  assert.equal(snapshot.remaining, 3);
  for (const text of [JSON.stringify(snapshot), cli(), JSON.stringify(stateSnapshot(root, { env }))]) {
    assert.doesNotMatch(text, /example_secret/);
  }
  assert.deepEqual(snapshot.roadmap, {
    open: ['Private roadmap item', 'Check receipts'], claimed: ['Private roadmap item'], done: ['Private roadmap item'],
  });
  assert.equal(snapshot.members[0].run_id, 'q');
  assert.equal(snapshot.members[0].owner, 'Private member');
  assert.equal(snapshot.missions[0].owner, 'Private member');
  assert.equal(fs.readFileSync(file, 'utf8'), source);
});

test('an unmerged task stays visible after its worker stops without becoming active or landed', t => {
  const { db, env, root, add, write, cli } = fixture(t);
  const pr = (number, state) => ({ pull_request: { number, state } });
  const held = add('Count orders', 'scout', pr(28, 'open'));
  const closed = add('password=example_secret_123456789', 'writer', pr(29, 'closed'));
  const abandoned = add('Old idea', 'scout', pr(30, 'open'));
  tasks.archiveTask(db, { id: abandoned, actor: 'owner', reason: 'cancelled' });
  tasks.doneTask(db, { id: held, status: 'done', actor: 'scout' });
  assert.ok(tasks.acceptTask(db, { id: closed, actor: 'owner', reward: 1, proof: 'Checked result' }).updated);
  tasks.archiveTask(db, { id: closed, actor: 'owner', reason: 'cleanup', fromDone: true });
  write('feed/runs.json', { entries: [{ id: 'work', task_id: held, member: 'scout', status: 'queued' }] });
  const waiting = loopSnapshot(root, env);
  assert.deepEqual(waiting.pending_merges.map(m => m.id), [closed]);
  write('tasks.projection.json', tasks.taskProjection(db, { workspaceRoot: root }));
  const offline = loopSnapshot(root, { ...env, ATRIS_TASKS_DB: path.join(root, 'offline.db') });
  assert.equal(offline.task_source, 'saved');
  assert.deepEqual(offline.pending_merges, waiting.pending_merges);
  assert.equal(waiting.members[0].blocker, 'Waiting for merge');
  write('feed/runs.json', { entries: [] });
  const after = JSON.parse(cli('--json'));
  assert.deepEqual(after.members, []);
  assert.deepEqual(after.pending_merges.map(m => m.id).sort(), [held, closed].sort());
  assert.deepEqual(after.pending_merges, stateSnapshot(root, { env }).loops.pending_merges);
  const lines = cli();
  assert.match(lines, /Unmerged changes/);
  assert.match(lines, /scout · PR #28 · Count orders/);
  assert.match(lines, /closed without merging/);
  assert.doesNotMatch(lines, /example_secret|No active loops|Old idea|Blocked by Waiting/);
  tasks.updateTaskMetadata(db, held, meta => ({ ...meta, pull_request: {
    number: 28, state: 'open', merged_at: '0', merge_commit: 'unknown',
  } }));
  assert.ok(loopSnapshot(root, env).pending_merges.some(m => m.id === held));
  tasks.updateTaskMetadata(db, held, meta => ({ ...meta, pull_request: { number: 28, state: 'merged' } }));
  assert.deepEqual(loopSnapshot(root, env).pending_merges.map(m => m.id), [closed]);
});

test('different review titles can point to the same pull request without exposing its link', t => {
  const { add, cli, root, env } = fixture(t);
  const pr = url => ({ pull_request: { url, state: 'open' } });
  const one = add('Fix order totals', 'scout', pr('https://github.com/example/shop/pull/42'), 'review');
  const two = add('Verify checkout', 'writer', pr('https://GITHUB.com/Example/Shop/pull/0042/files?token=example_secret_123456789'));
  add('Different repository', 'owner', pr('https://github.com/example/books/pull/42'), 'review');
  add('Different host', 'owner', pr('https://git.example.org/example/shop/pull/42'), 'review');
  add('Missing repository', 'owner', { pull_request: { number: 42 } }, 'review');
  add('Old work', 'owner', pr('https://github.com/example/shop/pull/42'), 'done');
  add('Damaged link', 'owner', pr('https://[/example/shop/pull/42'), 'review');
  const snapshot = JSON.parse(cli('--json'));
  assert.deepEqual(snapshot.reviews.repeated_titles, []);
  const matches = snapshot.reviews.shared_pull_requests;
  assert.equal(matches.length, 1);
  assert.equal(matches[0].number, 42);
  assert.deepEqual(matches[0].task_ids.slice().sort(), [one, two].sort());
  assert.deepEqual(stateSnapshot(root, { env }).loops.reviews, snapshot.reviews);
  assert.match(cli(), /2 active tasks point to PR #42/);
  assert.doesNotMatch(JSON.stringify(snapshot), /example_secret|github\.com/i);
});

test('cloud observations are read-only, viewer-bound and separate from local proof', async t => {
  const { root, write, state, env, cli } = fixture(t);
  const cloud = require('../lib/element-cloud-loops');
  let token = 'viewer-secret';
  t.mock.method(require('../utils/auth'), 'readActiveCredentials', () => ({ token }));
  const job = { cloud: true, task_id: 'abc', text: 'Price check' };
  const rows = [job, job, { ...job, task_id: 'xyz', text: 'Review prices' }];
  const save = () => write('missions.jsonl', rows.map(row => JSON.stringify(row)).join('\n'));
  save();
  assert.match(cli(), /Cloud status unavailable for 2 missions/);
  assert.doesNotMatch(cli(), /No active loops|Price check/);
  const get = () => stateSnapshot(root, { env }).loops;
  const calls = [];
  await cloud.refresh(root, { apiRequestJson: async (url, options) => {
    calls.push([url, options.method, options.token]);
    return { ok: true, data: { task_id: url.split('/').pop(), result: 'hidden result',
      ...(url.endsWith('abc') ? { status: 'completed', state: 'done' } : { status: 'pending', state: 'your_turn' }) } };
  } });
  assert.deepEqual(calls, ['abc', 'xyz'].map(id => ['/atris2/missions/' + id, 'GET', token]));
  const view = get();
  assert.equal(view.cloud_unchecked, 0);
  assert.deepEqual(view.missions, []);
  assert.deepEqual(view.cloud_missions.map(row => row.status), ['reported complete · proof unchecked', 'needs your input']);
  const lines = require('../lib/element-loops').loopLines(view).join('\n');
  assert.match(lines, /Price check/);
  assert.doesNotMatch(lines, /No active loops|Last change|hidden result/);
  const cache = fs.readFileSync(path.join(state, 'element-cloud-loops.json'), 'utf8');
  assert.doesNotMatch(cache, /viewer-secret|Price check|hidden result/);
  token = 'different';
  assert.equal(get().cloud_unchecked, 2);
  token = 'viewer-secret';
  rows[1] = { ...job, text: 'Changed' };
  save();
  assert.equal(get().cloud_unchecked, 2);
  rows[1] = job;
  save();
  const time = t.mock.method(Date, 'now', () => Date.parse(view.cloud_checked_at) + 900000);
  assert.equal(get().cloud_unchecked, 2);
  time.mock.restore();
  write('element-cloud-loops.json', cache.replace('needs your input', 'completed'));
  assert.equal(get().cloud_unchecked, 2);
  write('element-cloud-loops.json', cache);
  await cloud.refresh(root, { apiRequestJson: async url => {
    if (url.endsWith('abc')) throw Error('hidden error');
    return { ok: true, data: { task_id: 'different', status: 'completed' } };
  } });
  assert.equal(get().cloud_unchecked, 2);
  assert.deepEqual(get().cloud_missions, []);
});

test('cloud refresh rejects route fragments and aborts on viewer change', async t => {
  const { root, write, state } = fixture(t);
  const cloud = require('../lib/element-cloud-loops');
  let token = 'test-user';
  t.mock.method(require('../utils/auth'), 'readActiveCredentials', () => ({ token }));
  write('missions.jsonl', ['../other', 'current', 'by-key', 'one', 'two'].map(task_id =>
    JSON.stringify({ cloud: true, task_id })).join('\n'));
  const calls = [];
  await assert.rejects(cloud.refresh(root, { apiRequestJson: async url => {
    calls.push(url);
    token = 'other';
    return { ok: true, data: { task_id: 'one', status: 'pending' } };
  } }), /Session changed/);
  assert.deepEqual(calls, ['/atris2/missions/one']);
  assert.equal(fs.existsSync(path.join(state, 'element-cloud-loops.json')), false);
  assert.equal(fs.existsSync(path.join(state, 'element-cloud-loops.json.refresh')), false);
});

test('cloud wishes keep each remote task once across grants, retries and local closure', async t => {
  const { root, write, env, cli } = fixture(t);
  t.mock.method(require('../utils/auth'), 'readActiveCredentials', () => ({ token: 'test' }));
  const job = { text: 'Check prices', task_id: 'job1', cloud: true };
  const grant = { ...job, id: 'wish-one', status: 'delegated', answers: ['private answer'] };
  write('missions.jsonl', job);
  write('wishes.jsonl', [grant, { ...grant, task_id: 'job2' }, { id: grant.id, status: 'closed' },
    { id: 'wish-local', task_id: 'local', status: 'delegated' }].map(x => JSON.stringify(x)).join('\n'));
  assert.equal(JSON.parse(cli('--json')).cloud_unchecked, 2);
  const calls = [];
  await require('../lib/element-cloud-loops').refresh(root, { apiRequestJson: async url => {
    const task_id = url.split('/').pop();
    calls.push(task_id);
    return { ok: true, data: { task_id, status: 'running' } };
  } });
  assert.deepEqual(calls, ['job1', 'job2']);
  const view = stateSnapshot(root, { env }).loops;
  assert.deepEqual(view.cloud_missions.map(r => r.task_sha256), calls.map(id =>
    require('node:crypto').createHash('sha256').update(id).digest('hex')));
  assert.doesNotMatch(JSON.stringify(view), /private answer|wish-one|job1|job2/);
  assert.deepEqual(view.missions, []);
  write('wishes.jsonl', '{');
  assert.equal(loopSnapshot(root, env).cloud_journal_incomplete, true);
  assert.match(cli(), /Some wish records could not be read/);
  write('missions.jsonl', '');
  const res = spawnSync(process.execPath, [path.resolve(__dirname, '../bin/atris.js'), 'element', 'loops', '--cloud', '--json'],
    { cwd: root, env: { ...env, HOME: root, ATRIS_TOKEN: '' }, encoding: 'utf8', timeout: 15000 });
  assert.equal(res.status, 1);
  assert.equal(JSON.parse(res.stdout).cloud_journal_incomplete, true);
});

test('a completed cloud job with nonpassing proof needs review and cannot show a landing', async t => {
  const { root, write, state, env } = fixture(t);
  t.mock.method(require('../utils/auth'), 'readActiveCredentials', () => ({ token: 'tester' }));
  const checks = [{ passed: false }, { passed: true, status: 'failed' }, 'unknown', { passed: true }];
  const cards = checks.map((check, i) => ({ task_id: 'job' + i, status: 'completed', state: 'done',
    proof: { status: 'done', checks: [{ passed: true }] },
    result: { proof: { checks: [check], summary: 'private details' } } }));
  const clean = cards[3];
  for (const fields of [
    { passed: false }, { check_results: [{ passed: false }] },
    { result: { passed: false } }, { result: { checks: [{ passed: true, timed_out: true }] } },
    { proof: { checks: [{ passed: true, referee: { passed: false } }] } },
    { proof: { checks: [{ passed: true, exit: 1 }] } },
  ]) cards.splice(-1, 0, { ...clean, ...fields, task_id: 'extra' + cards.length });
  cards.push({ task_id: 'stale', status: 'completed', card: { state: 'working' } });
  write('missions.jsonl', cards.map(({ task_id }) => JSON.stringify({ cloud: true, task_id, text: 'Check inventory' })).join('\n'));
  await require('../lib/element-cloud-loops').refresh(root, { apiRequestJson: async url =>
    ({ ok: true, data: cards.find(card => url.endsWith('/' + card.task_id)) }) });
  const view = stateSnapshot(root, { env }).loops;
  assert.equal(view.cloud_unchecked, 1);
  assert.deepEqual(view.cloud_missions.map(row => row.status), [
    ...Array(cards.length - 2).fill('needs review · not all checks passed'), 'reported complete · proof unchecked',
  ]);
  assert.ok(view.cloud_missions.every(row => !row.landed));
  assert.doesNotMatch(fs.readFileSync(path.join(state, 'element-cloud-loops.json'), 'utf8'), /private details/);
});

test('a failed independent review is visible even when the command passed', t => {
  const { root, env, write, cli } = fixture(t);
  const review = { mode: 'engine', passed: false, output: 'private output',
    reason: 'independent model family could not be confirmed' };
  const checks = [
    { passed: true, status: 0, referee: review },
    review,
    { ...review, reason: 'private reason' },
    { ...review, mode: 'engine-unavailable', reason: 'no reviewer' },
    { ...review, timed_out: true, reason: 'private timeout' },
    { ...review, reason: 'code changed during review' },
  ];
  write('missions.jsonl', checks.map((verifier_result, id) => JSON.stringify({
    id: 'review-' + id, status: id ? 'blocked' : 'active', objective: 'Verify inventory', verifier_result,
  })).join('\n'));
  const rows = stateSnapshot(root, { env }).loops.missions;
  assert.deepEqual(rows.map(m => m.blocker), [
    'unconfirmed reviewer independence. Choose a different model family.',
    'unconfirmed reviewer independence. Choose a different model family.',
    'a failed review', 'an unavailable reviewer', 'a review timeout',
    'changes made during review. Review the updated code.',
  ]);
  const text = cli();
  assert.match(text, /Choose a different model family/);
  assert.doesNotMatch(text, /private|exit 0/);
});

test('last changes follow the recorded builder across handoff, archive and merge', t => {
  const { db, root, env, add, cli } = fixture(t);
  const id = add('Count Saturday orders', 'planner');
  tasks.readyTask(db, { id, actor: 'scout', proof: 'Checked the order book', submittedFrom: root });
  assert.equal(tasks.getTask(db, id).metadata.built_by, 'scout');
  assert.ok(tasks.acceptTask(db, { id, actor: 'owner', reward: 3, proof: 'Checked six orders' }).updated);
  const planner = add('Choose a supplier', 'planner');
  const scout = add('Check stock', 'agent:scout');
  const check = () => {
    const rows = loopSnapshot(root, env).members;
    assert.equal(rows.find(row => row.id === planner).landed, null);
    assert.equal(rows.find(row => row.id === scout).landed_task_id, id);
  };
  check();
  assert.ok(tasks.archiveTask(db, { id, actor: 'owner', fromDone: true, reason: 'cleanup' }).archived);
  check();
  const merge = state => tasks.updateTaskMetadata(db, id, meta => ({ ...meta, pull_request: { number: 51, state } }));
  merge('open');
  const pending = JSON.parse(cli('--json'));
  assert.equal(pending.pending_merges[0].owner, 'scout');
  assert.ok(pending.members.every(row => !row.landed));
  merge('merged');
  check();
});

test('unclaimed hand-ins distinguish an agent prefix from a literal agent- name after review', t => {
  const { db, root, env, add } = fixture(t);
  const names = ['agent:scout', 'agent-scout'];
  const ids = names.map(actor => {
    const id = add('Count orders for ' + actor, null, {}, 'open');
    tasks.readyTask(db, { id, actor, proof: 'Checked orders', submittedFrom: root });
    tasks.readyTask(db, { id, actor: 'reviewer', proof: 'Verified the totals', submittedFrom: root });
    assert.ok(tasks.acceptTask(db, { id, actor: 'owner', reward: 3, proof: 'Count confirmed' }).updated);
    return id;
  });
  add('Plan pickup', 'scout');
  add('Plan delivery', 'agent-scout');
  const rows = loopSnapshot(root, env).members;
  assert.equal(rows.find(row => row.owner === 'scout').landed_task_id, ids[0]);
  assert.equal(rows.find(row => row.owner === 'agent-scout').landed_task_id, ids[1]);
});

test('pending handoffs screen the original builder name before normalization can hide a key', t => {
  const { db, root, env, add } = fixture(t);
  const id = add('Check the inventory', 'planner');
  tasks.readyTask(db, { id, actor: 'password=example_secret_123456789', proof: 'Checked orders', submittedFrom: root });
  assert.ok(tasks.acceptTask(db, { id, actor: 'owner', reward: 3, proof: 'Confirmed' }).updated);
  tasks.updateTaskMetadata(db, id, meta => ({ ...meta, pull_request: { number: 51, state: 'open' } }));
  const view = loopSnapshot(root, env);
  assert.equal(view.pending_merges[0].owner, 'Private member');
  assert.doesNotMatch(JSON.stringify(view), /123456789/);
});

test('unmatched task links stay visible beside a mission blocker and clear on an exact match', t => {
  const { root, env, add, write, cli } = fixture(t);
  const id = add('Check orders', 'scout');
  const rows = [
    { current_task_id: 'missing', task_ids: [id], status: 'blocked', stop_reason: 'Ask the owner' },
    { current_task_id: id, task_ids: ['unknown'] },
    { xp_task: { task_id: 'unknown' } },
    { current_task_id: id },
    {},
    { current_task_id: 'missing', task_link_issue: 'missing', verifier_result: { passed: false, status: 7 } },
    { current_task_id: 'missing', task_link_issue: 'missing' },
  ];
  const save = () => write('missions.jsonl', rows.map((r,i) => JSON.stringify({
    id: 'order-' + i, objective: 'Check orders', status: 'active', ...r,
  })).join('\n'));
  save();
  const missions = stateSnapshot(root, { env }).loops.missions;
  assert.equal(missions[0].blocker, 'Ask the owner');
  assert.equal(missions[0].task_status, undefined);
  assert.equal(missions[1].task_status, 'claimed');
  assert.equal(missions[1].blocker, null);
  assert.deepEqual(missions.map(m => Boolean(m.task_link_notice)), [true,true,true,false,false,true,false]);
  assert.match(missions[5].blocker, /exit 7/);
  assert.match(missions[6].blocker, /missing task link/);
  assert.match(cli(), /Ask the owner\s+could not match a task link/);
  rows[0].current_task_id = id;
  save();
  assert.equal(JSON.parse(cli('--json')).missions[0].task_link_notice, undefined);
});

test('a saved or absent task list cannot confirm a missing mission link', t => {
  const { root, env, write } = fixture(t);
  write('missions.jsonl', JSON.stringify({ id: 'm', status: 'active', objective: 'Count orders', current_task_id: 'unknown' }));
  for (const saved of [null, { tasks: [{ id: 'other', title: 'Count orders', status: 'claimed' }] }, '{bad']) {
    if (saved) write('tasks.projection.json', saved);
    const row = loopSnapshot(root, env).missions[0];
    assert.equal(row.blocker, null);
    assert.match(row.task_link_notice, /could not verify a task link/);
  }
});

test('a delayed merge report cannot replace a newer landing on the member card', t => {
  const { db, root, env, add, cli } = fixture(t);
  const first = add('Monday delivery', 'planner');
  const second = add('Tuesday delivery', 'planner');
  const current = add('Wednesday delivery', 'scout');
  let clock = Math.max(Date.now(), Date.parse('2026-01-07T12:00:00Z'));
  t.mock.method(Date, 'now', () => ++clock);
  function report(id, number, merged_at) {
    tasks.readyTask(db, { id, actor: 'agent:scout', proof: 'Delivery checked', submittedFrom: root });
    const out = tasks.doneTask(db, { id, actor: 'sweep', allowReview: true,
      reviewMerge: { number, merged_at, merge_commit: 'abc1234', url: 'https://github.com/demo/shop/pull/' + number } });
    assert.equal(out.updated, true);
  }
  report(second, 22, '2026-01-06T12:00:00Z');
  report(first, 21, '2026-01-05T12:00:00Z');
  assert.ok(tasks.getTask(db, first).done_at > tasks.getTask(db, second).done_at);
  const row = () => loopSnapshot(root, env).members.find(m => m.id === current);
  assert.equal(row().landed, null);
  for (const id of [second, first]) {
    assert.ok(tasks.reviewTask(db, { id, actor: 'owner', reward: 3, proof: 'Verified delivery' }).reviewed);
    assert.equal(row().landed_task_id, second);
  }
  assert.match(cli(), /Last change · Tuesday delivery/);
  assert.equal(stateSnapshot(root, { env }).loops.members[0].landed_task_id, second);

  const newer = add('Checked invoices', 'scout');
  tasks.doneTask(db, { id: newer, actor: 'scout' });
  assert.equal(row().landed_task_id, newer);
});

test('overlapping cloud refreshes cannot restore a status after a newer check lost access', async t => {
  const { root, write, env } = fixture(t);
  const cloud = require('../lib/element-cloud-loops');
  t.mock.method(require('../utils/auth'), 'readActiveCredentials', () => ({ token: 'fixture' }));
  const now = Date.now();
  t.mock.method(Date, 'now', () => now);
  write('missions.jsonl', JSON.stringify({ cloud: true, task_id: 'abc', text: 'Price check' }));
  let finish;
  const earlier = cloud.refresh(root, { apiRequestJson: () => new Promise(resolve => { finish = resolve; }) });
  await cloud.refresh(root, { apiRequestJson: async () => ({ ok: false, status: 403 }) });
  finish({ ok: true, data: { task_id: 'abc', status: 'pending', state: 'your_turn' } });
  await earlier;
  const view = loopSnapshot(root, env);
  assert.equal(view.cloud_unchecked, 1);
  assert.deepEqual(view.cloud_missions, []);
});

test('an earlier cloud response leaves a newer refresh in progress alone', async t => {
  const { root, write, env } = fixture(t);
  const cloud = require('../lib/element-cloud-loops');
  t.mock.method(require('../utils/auth'), 'readActiveCredentials', () => ({ token: 'fixture' }));
  write('missions.jsonl', JSON.stringify({ cloud: true, task_id: 'abc' }));
  const responses = [];
  const deps = { apiRequestJson: () => new Promise(resolve => responses.push(resolve)) };
  const first = cloud.refresh(root, deps);
  const second = cloud.refresh(root, deps);
  responses[0]({ ok: true, data: { task_id: 'abc', status: 'pending' } });
  await first;
  assert.equal(loopSnapshot(root, env).cloud_unchecked, 1);
  responses[1]({ ok: true, data: { task_id: 'abc', status: 'running' } });
  await second;
  assert.deepEqual(loopSnapshot(root, env).cloud_missions.map(m => m.status), ['running']);
});

test('Element explains why selection paused without showing private read errors', t => {
  const { root, env } = fixture(t);
  const { file } = require('../lib/next-moves').todayLogFile(root);
  fs.mkdirSync(file, { recursive: true });
  const lines = () => loopLines(loopSnapshot(root, env)).join('\n');
  assert.match(lines(), /Automatic selection paused.*inbox/);
  fs.rmdirSync(file);
  assert.doesNotMatch(lines(), /selection paused/);
  t.mock.method(require('../lib/feed-core')._internal, 'openReadOnly', () => { throw Error('private database path'); });
  assert.match(lines(), /Automatic selection paused.*task list/);
  assert.doesNotMatch(lines(), /private database path|No active loops/);
  assert.equal(loopSnapshot(root, env).task_source, 'unreadable');
});

test('a damaged record cannot make Element declare the project idle or expose its contents', t => {
  const { root, env, write, cli } = fixture(t);
  for (const file of ['missions.jsonl', 'wishes.jsonl']) {
    for (const row of [null, [], false, 1, 'private', {}, { id: '  ' }, { id: {}, status: 'active', objective: 'private' }]) {
      write(file, JSON.stringify(row));
      const snapshot = loopSnapshot(root, env);
      assert.equal(snapshot.cloud_journal_incomplete, true, file + ' ' + JSON.stringify(row));
      assert.deepEqual(snapshot.missions, []);
      assert.doesNotMatch(JSON.stringify(snapshot), /private/);
    }
    assert.doesNotMatch(cli(), /No active loops|private/);
    write(file, '');
  }
  assert.match(cli(), /No active loops/);
});

test('keep legacy mission IDs and cloud jobs alongside broken journal rows', t => {
  const { root, env, write } = fixture(t);
  write('missions.jsonl', [
    { mission_id: 'old', status: 'active', objective: 'Count orders' },
    { cloud: true, task_id: 'remote' },
    { id: ['old'], status: 'done' },
  ].map(row => JSON.stringify(row)).join('\n'));
  const view = stateSnapshot(root, { env }).loops;
  assert.deepEqual(view.missions.map(m => m.id), ['old']);
  assert.equal(view.cloud_unchecked, 1);
  assert.equal(view.cloud_journal_incomplete, true);
  assert.match(view.notices.join(' '), /mission records/);
});

test('a mission with several linked results shows the next review without guessing the current task', t => {
  const { root, env, db, add, write, cli } = fixture(t);
  const review = () => add('Count open orders', 'scout', {}, 'review');
  const a = review(), b = review(), unrelated = review();
  const current = add('Count open orders', 'writer');
  const save = fields => write('missions.jsonl', { id: 'shop', status: 'active', objective: 'Prepare weekly figures',
    task_ids: [a, b, a, current], ...fields });
  save({});
  const mission = () => stateSnapshot(root, { env }).loops.missions[0];
  assert.deepEqual(mission().review_task_ids, [a, b]);
  assert.equal(mission().current_task_id, undefined);
  assert.match(cli(), /Next · Review 2 linked results/);
  save({ current_task_id: current });
  assert.deepEqual(mission().review_task_ids, [a, b]);
  assert.equal(mission().task_status, 'claimed');
  assert.equal(mission().review_task_ids.includes(unrelated), false);
  tasks.reviseTask(db, { id: a, actor: 'owner', note: 'Recount returns' });
  assert.deepEqual(mission().review_task_ids, [b]);
  assert.match(cli(), /Next · Review 1 linked result\b/);
  tasks.reviseTask(db, { id: b, actor: 'owner', note: 'Recount orders' });
  assert.equal(mission().review_task_ids, undefined);
  assert.doesNotMatch(cli(), /Next · Review/);
  save({ task_link_issue: 'ambiguous' });
  assert.equal(mission().review_task_ids, undefined);
  assert.match(mission().blocker, /full task ID/);
  for (const fields of [{ current_task_id: 'missing' }, { task_link_issue: 'outside_workspace' },
    { task_ids: [[unrelated], current] }, { task_ids: [current], task_id: [unrelated] }]) {
    save({ task_ids: [unrelated, current], ...fields });
    assert.equal(mission().review_task_ids, undefined);
  }
});

test('a passing mission receipt waits for all linked approvals and keeps the earlier landing visible', t => {
  const { root, env, write, add, db } = fixture(t);
  const first = add('Monday orders', 'scout');
  const second = add('Tuesday orders', 'scout');
  const accept = id => assert.ok(tasks.acceptTask(db, { id, actor: 'owner', reward: 3, proof: 'Checked order receipts' }).updated);
  accept(first);
  const entry = (index, changed, task_ids) => {
    write(index + '.json', { mission_id: 'orders', at: '2026-01-0' + index + 'T00:00:00Z', verifier: 'count',
      result: { passed: true, tick: { tick_index: index }, landing: { changed } } });
    return JSON.stringify({ id: 'orders', objective: 'Count orders', status: 'ready', task_ids,
      verifier: 'count', last_tick_index: index, receipt_path: '.atris/state/' + index + '.json' });
  };
  write('missions.jsonl', [entry(1, 'Monday counted', [first]), entry(2, 'Tuesday counted', [first, second])].join('\n'));
  const card = () => loopSnapshot(root, env).missions[0];
  assert.equal(card().landed, 'Monday counted');
  assert.match(card().blocker, /acceptance/);
  assert.ok(loopLines(loopSnapshot(root, env)).includes('    Waiting for task acceptance'));
  accept(second);
  assert.equal(card().landed, 'Tuesday counted');
  assert.equal(card().blocker, null);
  assert.ok(tasks.reopenTask(db, { id: second, actor: 'owner', reason: 'more orders' }).reopened);
  assert.equal(card().landed, 'Monday counted');
});

test('one worker keeps separate last changes for each business and workspace', t => {
  const { root, env, add, db, write } = fixture(t);
  const bread = { business_id: 'bread', workspace_id: 'west' };
  const cafe = { business_id: 'cafe', workspace_id: 'west' };
  const east = { business_id: 'bread', workspace_id: 'east' };
  for (const [title, scope] of [['Loaves', bread], ['Cups', cafe], ['Bagels', east], ['Local', {}]]) {
    const id = add(title, 'agent:scout', scope);
    tasks.doneTask(db, { id, status: 'done', actor: 'scout' });
  }
  const order = add('Bread order', 'scout', bread);
  add('Coffee order', 'scout', cafe);
  add('East order', 'scout', east);
  add('Local order', 'scout');
  write('feed/runs.json', { entries: [
    { id: 'linked', member: 'scout', status: 'queued', task_id: order },
    { id: 'solo', member: 'scout', status: 'queued', ...cafe },
    { id: 'conflict', member: 'scout', status: 'queued', task_id: order, ...east },
  ] });
  const rows = loopSnapshot(root, env).members;
  assert.deepEqual(rows.map(r => [r.run_id || r.title, r.landed]).sort(), [
    ['linked', 'Loaves'], ['conflict', null], ['Coffee order', 'Cups'],
    ['East order', 'Bagels'], ['Local order', 'Local'], ['solo', 'Cups'],
  ].sort());
});

test('saved history compares ISO and millisecond dates and skips ambiguous scope', t => {
  const { root, env, write } = fixture(t);
  const done = { status: 'done', claimed_by: 'scout', business_id: 'bread' };
  write('tasks.projection.json', { tasks: [
    { ...done, id: 'a', title: 'Earlier', done_at: 1700000000000 },
    { ...done, id: 'b', title: 'Latest', done_at: '2025-01-02T00:00:00Z' },
    { ...done, id: 'c', title: 'Conflict', metadata: { business_id: 'cafe' }, done_at: 1800000000000 },
    { id: 'd', title: 'Next', status: 'claimed', claimed_by: 'scout', metadata: { business_id: 'bread' } },
  ] });
  assert.equal(loopSnapshot(root, env).members[0].landed_task_id, 'b');
});

test('a linked task for another business cannot approve a mission or supply its review', t => {
  const { root, env, write, add, db } = fixture(t);
  const { missionLinkedTaskGate } = require('../lib/mission-task-gate');
  const id = add('Count cups', 'scout', { business_id: 'cafe', workspace_id: 'west' }, 'review');
  const mission = { id: 'orders', status: 'running', objective: 'Count orders', verifier: 'count',
    last_tick_index: 1, current_task_id: id, receipt_path: '.atris/state/pass.json',
    business_id: 'bread', workspace_id: 'west' };
  write('pass.json', { mission_id: 'orders', at: '2026-01-01T00:00:00Z', verifier: 'count',
    result: { passed: true, tick: { tick_index: 1 }, landing: { changed: 'Counted cups' } } });
  write('missions.jsonl', JSON.stringify(mission));
  const card = () => loopSnapshot(root, env).missions[0];
  assert.equal(card().review_task_ids, undefined);
  assert.equal(card().task_status, undefined);
  assert.match(card().blocker, /business or workspace/);
  assert.ok(tasks.acceptTask(db, { id, actor: 'owner', reward: 3, proof: 'Checked counts' }).updated);
  assert.equal(card().landed, null);
  const matched = { ...mission, business_id: 'cafe' };
  for (const row of [mission, { ...matched, workspace_id: 'east' }, { ...matched, metadata: { business_id: 'bread' } }]) {
    const gate = missionLinkedTaskGate(row, root);
    assert.equal(gate.ok, false);
    assert.equal(gate.accept_command, null);
    assert.equal(gate.task_link_issue, 'scope_conflict');
  }
  assert.equal(missionLinkedTaskGate(matched, root).ok, true);
  write('missions.jsonl', JSON.stringify(matched));
  assert.equal(card().landed, 'Counted cups');
});

test('a legacy mission checks every linked business before suggesting the first approval', t => {
  const { root, env, write, add } = fixture(t);
  const { missionLinkedTaskGate } = require('../lib/mission-task-gate');
  const first = add('Review bread', 'scout', { business_id: 'bread' }, 'review');
  const other = add('Review cups', 'scout', { business_id: 'cafe' }, 'review');
  const mission = { id: 'orders', status: 'running', objective: 'Count orders', task_ids: [first, other] };
  write('missions.jsonl', JSON.stringify(mission));
  const gate = missionLinkedTaskGate(mission, root);
  assert.equal(gate.task_link_issue, 'scope_conflict');
  assert.equal(gate.accept_command, null);
  const snapshot = loopSnapshot(root, env);
  assert.equal(snapshot.missions[0].review_task_ids, undefined);
  assert.equal(snapshot.members.length, 2);
  assert.match(missionLinkedTaskGate({ ...mission, task_ids: [first] }, root).accept_command, /task accept/);
});

function siblingFixture(t) {
  const ctx = fixture(t);
  const { root, dir } = ctx;
  const git = (...args) => require('node:child_process').execFileSync('git', args, { cwd: root });
  git('init', '-q');
  git('-c', 'user.name=Fixture', '-c', 'user.email=test@example.org', 'commit', '-qm', 'start', '--allow-empty');
  const other = path.join(dir, 'order desk');
  git('worktree', 'add', '-q', '--detach', other);
  const state = path.join(other, '.atris/state');
  fs.mkdirSync(state, { recursive: true });
  const scope = { business_id: 'bakery', workspace_id: 'retail' };
  const bind = (base, value) => fs.writeFileSync(path.join(base, '.atris/business.json'), JSON.stringify(value));
  bind(root, scope);
  bind(other, scope);
  return { ...ctx, state, other, scope, bind };
}

test('Element shows sibling missions with their own proof only inside the same workspace', t => {
  const { root, cli, env, write, state, other, scope, bind } = siblingFixture(t);
  write('missions.jsonl', { id: 'done', status: 'complete' });
  const mission = { ...scope, id: 'm', owner: 'scout', status: 'running', objective: 'Check orders', verifier: 'count',
    receipt_path: '.atris/state/pass.json', last_tick_index: 1 };
  const receipt = changed => ({ mission_id: 'm', verifier: 'count', at: '2026-01-01T00:00:00Z',
    result: { passed: true, tick: { tick_index: 1 }, landing: { changed } } });
  write('pass.json', receipt('Unrelated proof'));
  fs.writeFileSync(path.join(state, 'pass.json'), JSON.stringify(receipt('Counted orders')));
  fs.writeFileSync(path.join(state, 'missions.jsonl'), [
    { ...mission, id: 'done' }, { ...mission, id: 'private', workspace_id: 'wholesale' },
    { ...mission, id: 'cloud', cloud: true }, mission,
  ].map(row => JSON.stringify(row)).join('\n'));
  const rows = JSON.parse(cli('--json')).missions;
  assert.deepEqual(rows.map(m => m.id), ['m']);
  assert.equal(rows[0].landed, 'Counted orders');
  assert.equal(rows[0].sibling_worktree, true);
  assert.match(cli(), /other checkout.*Check orders/);
  assert.deepEqual(stateSnapshot(root, { env }).loops.missions, rows);
  fs.unlinkSync(path.join(state, 'pass.json'));
  assert.equal(loopSnapshot(root, env).missions[0].landed, null);
  for (const binding of [{ ...scope, business_id: 'another' }, { ...scope, workspace_id: 'wholesale' }]) {
    bind(other, binding);
    assert.deepEqual(loopSnapshot(root, env).missions, []);
  }
});

test('Element sees queued and running sibling workers without a journal and keeps decisions local', t => {
  const { root, cli, env, other, state, bind, scope, add } = siblingFixture(t);
  const feed = require('../lib/feed-core');
  const id = add('Count orders', 'scout', scope);
  const queue = entry => feed._internal.enqueue(other, entry).entry;
  const run = queue({ member: 'scout', task_id: id });
  const helper = queue({ member: 'writer', title: 'Update menu', status: 'running', pid: process.pid });
  queue({ member: 'closer', status: 'running', pid: -1 });
  queue({ member: 'private', title: 'Hidden draft', metadata: { workspace_id: 'wholesale' } });
  const file = path.join(state, 'feed/runs.json');
  const before = fs.readFileSync(file, 'utf8');
  const snapshot = JSON.parse(cli('--json'));
  assert.deepEqual(snapshot.members.map(m => [m.run_id, m.status, m.sibling_worktree]), [
    [run.id, 'queued', true], [helper.id, 'running', true],
  ]);
  assert.match(snapshot.notices.join(' '), /no longer running/);
  assert.match(cli(), /other checkout.*Update menu/);
  assert.deepEqual(stateSnapshot(root, { env }).loops.members.map(m => m.run_id), [run.id, helper.id]);
  assert.equal(fs.readFileSync(file, 'utf8'), before);
  assert.deepEqual(feed.readRuns(root), []);
  bind(other, { ...scope, business_id: 'cafe' });
  assert.equal(loopSnapshot(root, env).members.some(m => m.run_id), false);
  bind(root, { ...scope, business_id: 'cafe' });
  assert.equal(loopSnapshot(root, env).members.some(m => m.run_id), false);
  bind(root, scope);
  bind(other, scope);
  fs.writeFileSync(file, JSON.stringify({ entries: [{ id: 'old', status: 'queued', member: 'writer' }] }));
  assert.match(loopSnapshot(root, env).notices.join(' '), /original checkout/);
  fs.writeFileSync(file, '{broken');
  assert.match(loopSnapshot(root, env).notices.join(' '), /run queue/);
  fs.renameSync(file, file + '.outside');
  fs.symlinkSync(file + '.outside', file);
  assert.match(loopSnapshot(root, env).notices.join(' '), /run queue/);
});

test('a linked checkout sees task context from the main queue without taking over its decisions', t => {
  const { root, other, scope, env, db, add, write, bind } = siblingFixture(t);
  const id = add('Count orders', 'scout', { ...scope, blocked_reason: 'Waiting on pickup' });
  const foreign = add('Private wholesale work', 'scout', { ...scope, workspace_id: 'wholesale' });
  const { entry } = require('../lib/feed-core')._internal.enqueue(root, { kind: 'task', member: 'scout', task_id: id });
  write('missions.jsonl', { ...scope, id: 'm', objective: 'Check orders', current_task_id: id, status: 'running' });
  const view = () => loopSnapshot(other, env);
  const before = view();
  assert.equal(before.task_source, 'live');
  assert.deepEqual(before.members.map(m => [m.id, m.run_id, m.title, m.blocker]), [
    [id, entry.id, 'Count orders', 'Waiting on pickup'],
  ]);
  assert.equal(before.missions[0].task_status, 'claimed');
  assert.equal(before.missions[0].blocker, 'Waiting on pickup');
  assert.equal(before.members.some(m => m.id === foreign), false);
  assert.deepEqual(tasks.listTasks(db, { workspaceRoot: other }), []);
  assert.deepEqual(require('../lib/next-moves').workspaceTaskList(other, env).tasks, []);
  assert.deepEqual(stateSnapshot(other, { env }).cards, []);
  assert.deepEqual(tasks.listCheckoutTasks(db, []), []);
  const local = add('Prepare labels', 'writer', scope, 'claimed', other);
  assert.deepEqual(new Set(view().members.map(m => m.id)), new Set([local, id]));
  const remote = loopSnapshot(root, env).members.find(m => m.id === local);
  assert.equal(remote.sibling_worktree, true);
  bind(root, { ...scope, business_id: 'cafe' });
  assert.deepEqual(view().members.map(m => m.id), [local]);
  assert.deepEqual(loopSnapshot(root, env).members.filter(m => m.id === local), []);
});

test('a business switch closes sibling proposals to reads and decisions, including saved card ids', t => {
  const { root, other, env, deps, scope, bind, db } = siblingFixture(t);
  fs.cpSync(path.join(root, 'atris'), path.join(other, 'atris'), { recursive: true });
  const feed = require('../lib/feed-core');
  const { card } = feed.proposeCard(other, { as: 'scout', title: 'Count the pastries', why: 'Set the price', env });
  const listed = () => stateSnapshot(root, { env }).cards.some(c => c.id === card.id);
  assert.ok(listed());
  const source = () => tasks.getTask(db, card.source.id);
  const before = source();
  assert.ok(before);
  for (const binding of [{ ...scope, workspace_id: 'wholesale' }, { ...scope, business_id: 'coffee' }, null]) {
    bind(root, binding);
    assert.equal(listed(), false);
    for (const action of [
      () => feed.readCard(root, card.id, { env }),
      () => feed.listMessages(root, card.id, { env }),
      () => feed.decide(root, card.id, 'dismiss', { env, deps }),
      () => feed.decide(root, card.id, 'approve', { env, deps }),
    ]) assert.throws(action, /Card not found/);
    assert.deepEqual(source(), before);
  }
  const switched = { ...scope, business_id: 'coffee' };
  bind(root, switched);
  bind(other, switched);
  assert.equal(listed(), false);
  assert.throws(() => feed.readCard(root, card.id, { env }), /Card not found/);
  assert.throws(() => feed.decide(root, card.id, 'approve', { env, deps }), /Card not found/);
  assert.deepEqual(source(), before);
  bind(root, scope);
  bind(other, scope);
  assert.ok(listed());
  assert.equal(feed.readCard(root, card.id, { env }).id, card.id);
});

test('a review outside the current feed points to the original checkout', t => {
  const { root, other, scope, add, write, env } = siblingFixture(t);
  const id = add('Check orders', 'scout', scope, 'review');
  write('missions.jsonl', { ...scope, id: 'm', objective: 'Market day', status: 'running', current_task_id: id });
  const local = loopSnapshot(root, env).missions[0];
  assert.equal(local.review_next, 'Review 1 linked result');
  const remote = stateSnapshot(other, { env });
  assert.equal(remote.loops.missions[0].review_next, 'Review 1 linked result in the original checkout');
  assert.equal(remote.loops.members[0].review_next, 'Review in the original checkout');
  assert.deepEqual(remote.cards, []);
});

test('the cached feed brief forgets sibling proposals after both checkouts switch business', t => {
  const { root, other, env, bind, scope } = siblingFixture(t);
  fs.cpSync(path.join(root, 'atris'), path.join(other, 'atris'), { recursive: true });
  require('../lib/feed-core').proposeCard(other, { as: 'scout', title: 'Count the pastries', why: 'Set the price', env });
  const brief = () => require('../lib/feed-digest').projectDigest(root);
  assert.match(brief().text, /Count the pastries/);
  assert.equal(brief().cached, true);
  for (const base of [root, other]) bind(base, { ...scope, business_id: 'coffee' });
  assert.doesNotMatch(brief().text, /Count the pastries/);
});

test('a pending owner message stays in matching member briefs only', t => {
  const { root, other, env, db, scope, bind } = siblingFixture(t);
  fs.cpSync(path.join(root, 'atris'), path.join(other, 'atris'), { recursive: true });
  const feed = require('../lib/feed-core');
  const { card } = feed.proposeCard(root, { as: 'scout', title: 'Count the pastries', why: 'Set the price', env });
  const row = tasks.getTask(db, card.source.id);
  row.metadata.feed.thread = { reply_pending: true, message_count: 1 };
  db.prepare('UPDATE tasks SET metadata = ? WHERE id = ?').run(JSON.stringify(row.metadata), row.id);
  tasks.appendTaskEvent(db, { taskId: row.id, workspaceRoot: root, actor: 'person:owner',
    eventType: 'message', payload: { content: 'How many rolls?', feed: { card_id: card.id, from: 'person' } } });
  const brief = () => feed.talkBriefLines(other, 'scout', { env }).join(' ');
  assert.match(brief(), /How many rolls/);
  bind(other, { ...scope, business_id: 'coffee' });
  assert.equal(brief(), '');
});

test('cached decisions from a linked checkout disappear when both businesses change', t => {
  const { root, other, env, deps, bind, scope } = siblingFixture(t);
  fs.cpSync(path.join(root, 'atris'), path.join(other, 'atris'), { recursive: true });
  const feed = require('../lib/feed-core');
  const { card } = feed.proposeCard(other, { as: 'scout', title: 'Count the pastries', why: 'Set the price', env });
  feed.decide(other, card.id, 'dismiss', { env, deps });
  const brief = () => require('../lib/feed-digest').projectDigest(root).text;
  assert.match(brief(), /Count the pastries/);
  for (const base of [root, other]) bind(base, { ...scope, business_id: 'coffee' });
  assert.doesNotMatch(brief(), /Count the pastries/);
});

test('an untagged legacy proposal stays in its own checkout when a business is linked', t => {
  const { root, other, env, deps, db, bind, scope } = siblingFixture(t);
  fs.cpSync(path.join(root, 'atris'), path.join(other, 'atris'), { recursive: true });
  const feed = require('../lib/feed-core');
  const { card } = feed.proposeCard(other, { as: 'scout', title: 'Review early orders', why: 'Prepare the shop', env });
  tasks.updateTaskMetadata(db, card.source.id, metadata => {
    delete metadata.business_id;
    delete metadata.workspace_id;
    return metadata;
  });
  const before = tasks.getTask(db, card.source.id);
  for (const business_id of ['bakery', 'coffee']) {
    for (const base of [root, other]) bind(base, { ...scope, business_id });
    assert.equal(feed.listCards(root, { env }).cards.some(c => c.id === card.id), false);
    assert.throws(() => feed.decide(root, card.id, 'approve', { env, deps }), /Card not found/);
    assert.deepEqual(tasks.getTask(db, card.source.id), before);
    assert.equal(feed.readCard(other, card.id, { env }).needs_decision, true);
  }
});

test('a saved worker keeps the same last verified change after cleanup and a proofless retry', t => {
  const { db, root, env, add, write, state } = fixture(t);
  const accepted = add('Monday orders', 'scout');
  const retried = add('Tuesday orders', 'scout');
  const active = add('Wednesday orders', 'scout');
  const approve = (id, proof) => assert.ok(tasks.acceptTask(db, { id, actor: 'owner', reward: 3, proof }).updated);
  approve(accepted, 'Monday receipts checked');
  assert.ok(tasks.archiveTask(db, { id: accepted, actor: 'owner', fromDone: true, reason: 'cleanup' }).archived);
  approve(retried, 'Tuesday first count');
  assert.ok(tasks.reopenTask(db, { id: retried, actor: 'owner', reason: 'new orders' }).reopened);
  assert.ok(tasks.claimTask(db, { id: retried, claimedBy: 'scout' }).claimed);
  approve(retried);
  const project = tasks.taskProjection(db, { workspaceRoot: root });
  write('tasks.projection.json', project);
  const offline = { ...env, ATRIS_TASKS_DB: path.join(state, 'offline.db') };
  const view = loopSnapshot(root, offline);
  assert.equal(view.task_source, 'saved');
  assert.equal(view.members[0].id, active);
  assert.equal(loopSnapshot(root, env).members[0].landed_task_id, accepted);
  assert.equal(view.members[0].landed_task_id, accepted);
  assert.equal(stateSnapshot(root, { env: offline }).loops.members[0].landed, 'Monday orders');
  // An incomplete copy cannot borrow a receipt from the other task.
  const monday = project.tasks.find(row => row.id === accepted);
  const tuesday = project.tasks.find(row => row.id === retried);
  tuesday.events = monday.events;
  monday.events = [];
  write('tasks.projection.json', project);
  assert.equal(loopSnapshot(root, offline).members[0].landed, null);
});

test('saved handoffs credit the submitting worker only with a matching, continuous event history', t => {
  const { root, env, db, add, write, state } = fixture(t);
  const id = add('Count deliveries', 'planner');
  tasks.readyTask(db, { id, actor: 'scout', proof: 'Compared the delivery list', submittedFrom: root });
  assert.ok(tasks.acceptTask(db, { id, actor: 'owner', reward: 3, proof: 'Saw seven deliveries' }).updated);
  const planner = add('Plan tomorrow', 'planner');
  const scout = add('Check receipts', 'agent:scout');
  const project = tasks.taskProjection(db, { workspaceRoot: root });
  const done = project.tasks.find(row => row.id === id);
  const offline = { ...env, ATRIS_TASKS_DB: path.join(state, 'offline.db') };
  const check = expected => {
    write('tasks.projection.json', project);
    const view = loopSnapshot(root, offline);
    assert.equal(view.members.find(row => row.id === planner).landed, null);
    assert.equal(view.members.find(row => row.id === scout).landed, expected);
  };
  check('Count deliveries');
  const saved = done.events;
  done.events = saved.filter(event => event.event_type !== 'proof_ready');
  check(null);
  done.events = saved.slice(0, -1);
  check(null);
  done.events = saved.map(e => ({ ...e, task_id: planner }));
  check(null);
  done.events = saved.map(e => ({ ...e, workspace_root: '/other' }));
  check(null);
  done.events = saved;
  check('Count deliveries');
});

test('busy saved boards retain active workers’ last changes and outstanding merges beyond the history window', t => {
  const { root, env, db, add, write, state } = fixture(t);
  const scope = { business_id: 'bread', workspace_id: 'west' };
  const first = add('Checked the flour delivery', 'planner', scope);
  tasks.readyTask(db, { id: first, actor: 'scout', proof: 'Compared delivery notes', submittedFrom: root });
  const accept = id => assert.ok(tasks.acceptTask(db, { id, actor: 'owner', reward: 3, proof: 'Checked the receipt' }).updated);
  const sweep = id => assert.ok(tasks.archiveTask(db, { id, actor: 'owner', fromDone: true, reason: 'cleanup' }).archived);
  accept(first);
  sweep(first);
  const waiting = add('Confirm prices', 'buyer', { ...scope, pull_request: { number: 21, state: 'open' } });
  accept(waiting);
  const closed = add('Review samples', 'buyer', { ...scope, pull_request: { number: 22, state: 'closed' } });
  accept(closed);
  sweep(closed);
  const ordinary = add('Counted orders', 'writer', scope);
  tasks.doneTask(db, { id: ordinary, status: 'done', actor: 'writer' });
  for (let i = 0; i < 12; i++) {
    const other = { business_id: 'cafe', workspace_id: 'west' };
    const id = add('Other delivery ' + i, 'scout', other);
    accept(id);
    sweep(id);
    add('Other order ' + i, 'writer', other, 'done');
  }
  add('Check tomorrow’s stock', 'agent:scout', scope);
  add('Write the plan', 'writer', scope);
  const live = loopSnapshot(root, env);
  const projection = tasks.taskProjection(db, { workspaceRoot: root, limit: null });
  write('tasks.projection.json', projection);
  const saved = loopSnapshot(root, { ...env, ATRIS_TASKS_DB: path.join(state, 'offline.db') });
  assert.equal(saved.task_source, 'saved');
  assert.deepEqual(live.members.map(m => m.landed_task_id).sort(), [first, ordinary].sort());
  assert.deepEqual(saved.members, live.members);
  assert.deepEqual(saved.pending_merges, live.pending_merges);
  assert.deepEqual(saved.pending_merges.map(m => m.id).sort(), [waiting, closed].sort());
  assert.equal(projection.surface.hidden_done_count, 4);
  assert.equal(projection.surface.hidden_archived_count, 4);
  assert.equal(projection.tasks.length, 22);
  const tiny = tasks.taskProjection(db, { workspaceRoot: root, doneLimit: 0 });
  assert.equal(tiny.tasks.length, 2);
});

test('long saved handoffs retain the archived review without copying old discussions', t => {
  const { root, env, db, add, write, state } = fixture(t);
  const id = add('Count deliveries', 'planner');
  tasks.readyTask(db, { id, actor: 'scout', proof: 'Compared the delivery list', submittedFrom: root });
  assert.ok(tasks.acceptTask(db, { id, actor: 'owner', reward: 3, proof: 'Saw seven deliveries' }).updated);
  for (let i = 0; i < 70; i++) {
    tasks.appendTaskEvent(db, { taskId: id, workspaceRoot: root, actor: 'owner',
      eventType: 'message', payload: { content: i ? 'later' : 'private old discussion' } });
  }
  assert.ok(tasks.archiveTask(db, { id, actor: 'owner', fromDone: true, reason: 'cleanup' }).archived);
  const scout = add('Check receipts', 'agent:scout');
  const project = tasks.taskProjection(db, { workspaceRoot: root });
  const done = project.tasks.find(row => row.id === id);
  const offline = { ...env, ATRIS_TASKS_DB: path.join(state, 'offline.db') };
  const landed = () => {
    write('tasks.projection.json', project);
    return loopSnapshot(root, offline).members.find(row => row.id === scout).landed_task_id ?? null;
  };
  assert.equal(loopSnapshot(root, env).members.find(row => row.id === scout).landed_task_id, id);
  assert.equal(done.events.length, 8);
  assert.doesNotMatch(JSON.stringify(done), /private old discussion/);
  assert.equal(landed(), id);
  const prefix = done.history.receipt_events;
  done.history.receipt_events = prefix.slice(0, -1);
  assert.equal(landed(), null);
  done.history.receipt_events = prefix.map(e => ({ ...e, task_id: scout }));
  assert.equal(landed(), null);
  done.history.receipt_events = prefix;
  done.events[0].event_type = 'reopened';
  assert.equal(landed(), null);
  assert.equal(tasks.taskProjection(db, { workspaceRoot: root, eventLimit: 3 })
    .tasks.find(row => row.id === id).history.receipt_events, undefined);
});

test('compact boards retain last results for queued workers without a claim', t => {
  const { db, root, env, add, write, state } = fixture(t);
  const id = add('Count orders', 'scout');
  assert.ok(tasks.acceptTask(db, { id, actor: 'owner', reward: 3, proof: 'Saw six' }).updated);
  for (let i = 0; i < 12; i++) add('Other job ' + i, 'planner', {}, 'done');
  write('feed/runs.json', { entries: [{ id: 'check', member: 'scout', kind: 'ping', status: 'queued' }] });
  const live = loopSnapshot(root, env);
  assert.equal(live.members[0].landed_task_id, id);
  write('tasks.projection.json', tasks.taskProjection(db, { workspaceRoot: root }));
  const saved = loopSnapshot(root, { ...env, ATRIS_TASKS_DB: path.join(state, 'offline.db') });
  assert.deepEqual(saved.members, live.members);
});

test('compact boards keep the linked task and scoped result for a running helper only', t => {
  const { db, root, env, add, write, state } = fixture(t);
  const scope = { business_id: 'bakery', workspace_id: 'west' };
  const finish = (title, owner, metadata) => {
    const id = add(title, owner, metadata);
    assert.ok(tasks.acceptTask(db, { id, actor: 'owner', reward: 3, proof: 'Checked receipts' }).updated);
    return id;
  };
  const previous = finish('Counted six', 'scout', scope);
  const linked = finish('Prepare orders', 'planner', scope);
  const other = finish('Other orders', 'scout', { ...scope, business_id: 'coffee' });
  const stopped = finish('Old job', 'writer', scope);
  for (let i = 0; i < 12; i++) add('Other job ' + i, 'planner', {}, 'done');
  const entries = [
    { id: 'helper', member: 'agent:scout', task_id: linked, status: 'running', pid: process.pid },
    { id: 'stopped', member: 'writer', ...scope, status: 'running', pid: -1 },
    { id: 'completed', member: 'writer', ...scope, status: 'done' },
    { id: 'conflict', member: 'scout', task_id: linked, status: 'queued', business_id: 'coffee' },
  ];
  write('feed/runs.json', { entries });
  const live = loopSnapshot(root, env);
  assert.equal(live.members[0].landed_task_id, previous);
  assert.equal(live.members[1].landed, null);
  const project = () => tasks.taskProjection(db, { workspaceRoot: root });
  const saved = project();
  assert.equal(saved.tasks.length, 10);
  assert.ok(!saved.tasks.some(row => row.id === other || row.id === stopped));
  write('tasks.projection.json', saved);
  assert.deepEqual(loopSnapshot(root, { ...env, ATRIS_TASKS_DB: path.join(state, 'offline.db') }).members, live.members);
  assert.equal(tasks.taskProjection(db, { workspaceRoot: root, doneLimit: 1 }).tasks.length, 1);
  write('feed/runs.json', '{bad');
  assert.equal(project().tasks.length, 8);
  const file = path.join(state, 'feed/runs.json');
  fs.unlinkSync(file);
  write('foreign.json', { entries });
  fs.symlinkSync(path.join(state, 'foreign.json'), file);
  assert.equal(project().tasks.length, 8);
  assert.equal(loopSnapshot(root, env).members.length, 0);
});

test('conflicting worker links cannot hide claims or pending merges on live and saved boards', t => {
  const { root, db, env, add, write, state } = fixture(t);
  const scope = { business_id: 'bread', workspace_id: 'west' };
  const stock = add('Count rolls', 'scout', { ...scope, blocked_reason: 'Need bakery count' });
  const menu = add('Edit menu', 'writer', { ...scope, pull_request: { number: 19, state: 'open' } }, 'done');
  const valid = add('Restock bags', 'scout', scope);
  write('feed/runs.json', { entries: [
    { id: 'coffee', task_id: stock, member: 'scout', status: 'running', pid: process.pid, business_id: 'coffee' },
    { id: 'east', task_id: menu, member: 'helper', status: 'queued', metadata: { workspace_id: 'east' } },
    { id: 'west', task_id: valid, member: 'scout', status: 'queued', ...scope },
  ] });
  write('tasks.projection.json', tasks.taskProjection(db, { workspaceRoot: root }));
  for (const config of [env, { ...env, ATRIS_TASKS_DB: path.join(state, 'offline.db') }]) {
    const snapshot = loopSnapshot(root, config);
    const { members, pending_merges } = snapshot;
    assert.equal(members.length, 4);
    assert.equal(members.find(row => row.id === stock && !row.run_id)?.blocker, 'Need bakery count');
    assert.equal(members.find(row => row.run_id === 'west').id, valid);
    assert.deepEqual(pending_merges.map(row => row.id), [menu]);
    for (const id of ['coffee', 'east']) {
      const row = members.find(entry => entry.run_id === id);
      assert.equal(row.id, id);
      assert.equal(row.landed, null);
      assert.equal(row.task_status, undefined);
      assert.doesNotMatch(JSON.stringify(row), /Count rolls|Edit menu|Need bakery count/);
      assert.match(row.blocker, /business or workspace/);
    }
    assert.match(loopLines(snapshot).join('\n'), /business or workspace/);
  }
});

test('mission worker status follows the matching local process without rewriting the journal', t => {
  const { root, write, cli, state } = fixture(t);
  const id = 'mission-bakery-a1b2c3d4';
  const main = { id, status: 'running', objective: 'Count rolls', owner: 'scout' };
  const journal = [main, { ...main, id: 'other-a1b2c3d4' }, { ...main, id: 'session' }]
    .map(row => JSON.stringify(row)).join('\n') + '\n';
  write('missions.jsonl', journal);
  const file = 'mission-driver-a1b2c3d4.json';
  write(file, { mission_id: id, pid: process.pid, exited_at: new Date().toISOString(), log_path: 'private.log' });
  const read = () => JSON.parse(cli('--json')).missions.find(m => m.id === id);
  const rows = JSON.parse(cli('--json')).missions;
  assert.equal(rows.find(m => m.id === id).worker_status, 'stopped');
  assert.equal(rows.find(m => m.id === id).status, 'running');
  assert.ok(rows.filter(m => m.id !== id).every(row => !row.worker_status));
  assert.match(cli(), /mission open · worker stopped/);
  assert.match(read().review_next, /mission history/);
  assert.doesNotMatch(JSON.stringify(rows), /private\.log/);
  write('mission-' + id + '.lock', { mission_id: id, pid: 2147483647, driver_pid: process.pid, phase: 'tick' });
  assert.equal(read().worker_status, 'finishing');
  assert.equal(read().review_next, undefined);
  write('mission-' + id + '.lock', { mission_id: id, pid: process.pid, phase: 'tick' });
  assert.equal(read().worker_status, 'active');
  fs.unlinkSync(path.join(state, 'mission-' + id + '.lock'));
  fs.renameSync(path.join(state, file), path.join(root, 'outside.json'));
  fs.symlinkSync(path.join(root, 'outside.json'), path.join(state, file));
  assert.equal(read().worker_status, undefined);
  assert.equal(fs.readFileSync(path.join(state, 'missions.jsonl'), 'utf8'), journal);
});

test('older driver files match only one possible mission and never override a full ID', t => {
  const { write, cli } = fixture(t);
  const row = { id: 'mission-deadbeef', status: 'running', objective: 'Check requests' };
  const other = { ...row, id: 'other-deadbeef' };
  const file = 'mission-driver-deadbeef.json';
  const statuses = () => JSON.parse(cli('--json')).missions.map(m => m.worker_status);
  write('missions.jsonl', JSON.stringify(row));
  write(file, { pid: 2147483647 });
  assert.deepEqual(statuses(), ['stopped']);
  write(file, { pid: process.pid });
  assert.deepEqual(statuses(), ['active']);
  write('missions.jsonl', [row, other].map(m => JSON.stringify(m)).join('\n'));
  assert.deepEqual(statuses(), [undefined, undefined]);
  write(file, { pid: process.pid, mission_id: 'different-deadbeef' });
  assert.deepEqual(statuses(), [undefined, undefined]);
});

test('Element flags matching queued work before review, keeping each owner and task separate', t => {
  const { add, cli, root, env, db } = fixture(t);
  const pr = suffix => ({ pull_request: { url: 'https://github.com/example/shop/pull/' + suffix } });
  const first = add('Count orders', 'scout', pr('42'), 'open');
  const second = add('COUNT   orders', 'writer');
  const third = add('Compare the totals', 'closer', pr('0042/files?token=example_secret_123456789'));
  for (const status of ['done', 'failed']) add('Count orders', 'former', pr('42'), status);
  const old = add('Count orders', 'former', pr('42'));
  tasks.archiveTask(db, { id: old, actor: 'former', reason: 'superseded' });
  const before = tasks.listTasks(db, { workspaceRoot: root });
  const read = () => JSON.parse(cli('--json'));
  const view = read();
  assert.equal(view.reviews.count, 0);
  assert.deepEqual(view.reviews.repeated_titles, []);
  assert.deepEqual(view.reviews.shared_pull_requests, []);
  const matches = view.queue_matches;
  assert.equal(matches.repeated_titles.length, 1);
  assert.deepEqual(matches.repeated_titles[0].task_ids.slice().sort(), [first, second].sort());
  assert.equal(matches.shared_pull_requests.length, 1);
  assert.deepEqual(matches.shared_pull_requests[0].task_ids.slice().sort(), [first, third].sort());
  assert.equal(matches.shared_pull_requests[0].number, 42);
  assert.deepEqual(view.queue_tasks.map(task => task.id).sort(), [first, second, third].sort());
  assert.equal(view.queue_tasks.find(task => task.id === first).pull_request, 42);
  assert.equal(view.queue_tasks.find(task => task.id === second).owner, 'writer');
  assert.deepEqual(stateSnapshot(root, { env }).loops.queue_matches, matches);
  assert.match(cli(), /2 tasks share a title before review/i);
  assert.match(cli(), /2 tasks point to PR #42 before review/i);
  assert.doesNotMatch(JSON.stringify(view), /example_secret|github\.com/);
  assert.deepEqual(tasks.listTasks(db, { workspaceRoot: root }), before);
  db.prepare("UPDATE tasks SET status = 'review' WHERE id = ?").run(first);
  const moved = read();
  assert.equal(moved.reviews.count, 1);
  assert.equal(moved.reviews.repeated_titles.length, 1);
  assert.equal(moved.reviews.shared_pull_requests.length, 1);
  assert.deepEqual(moved.queue_tasks, []);
  assert.deepEqual(moved.queue_matches, { repeated_titles: [], shared_pull_requests: [] });
});

test('matching titles and PR links stay within one business and workspace even after review', t => {
  const { add, root, env } = fixture(t);
  const link = { url: 'https://github.com/example/shop/pull/42' };
  for (const [business_id, workspace_id, status] of [
    ['a','one','open'], ['b','one','review'], ['a','two','claimed'], ['a',null,'open'], [null,null,'review'],
  ]) add('Count orders', 'scout', { business_id, workspace_id, pull_request: link }, status);
  const view = loopSnapshot(root, env);
  assert.equal(view.reviews.count, 2);
  for (const group of [view.reviews, view.queue_matches]) {
    assert.deepEqual(group.repeated_titles, []);
    assert.deepEqual(group.shared_pull_requests, []);
  }
});

test('saved matches use original titles, screen secrets and keep the stale list warning', t => {
  const { write, cli } = fixture(t);
  assert.equal(JSON.parse(cli('--json')).queue_matches, null);
  const title = 'password=example_secret_123456789';
  write('tasks.projection.json', { tasks: [
    { id: 'a', title, status: 'open' }, { id: 'b', title, status: 'open' },
    { id: 'c', title: title + '0', status: 'open' },
  ] });
  const view = JSON.parse(cli('--json'));
  assert.deepEqual(view.queue_matches.repeated_titles, [{ title: 'Private task', task_ids: ['a','b'] }]);
  assert.match(cli(), /Using a saved task list/);
  assert.doesNotMatch(JSON.stringify(view) + cli(), /example_secret/);
});

test('a linked business sees its own local workers, decisions and missions on live and saved boards', t => {
  const { root, env, add, write, db, state, cli } = fixture(t);
  const scope = { business_id: 'bakery', workspace_id: 'shop' };
  const link = path.join(root, '.atris/business.json');
  fs.writeFileSync(link, JSON.stringify(scope));
  const own = add('Count cups', 'scout', scope, 'review');
  const foreign = add('Private orders', 'private-buyer', { business_id: 'cafe' }, 'review');
  add('Private prices', 'private-team', { ...scope, workspace_id: 'office', pull_request: { number: 47, state: 'open' } }, 'done');
  const damaged = add('Private draft', 'private-drafter');
  db.prepare("UPDATE tasks SET metadata = '[' WHERE id = ?").run(damaged);
  write('feed/runs.json', { entries: [
    { id: 'private-run', member: 'private-helper', status: 'queued', task_id: foreign },
    { id: 'private-unlinked', member: 'private-member', status: 'queued', business_id: 'cafe' },
  ] });
  const rows = [
    { id: 'local', objective: 'Prepare stock', current_task_id: own, ...scope },
    { id: 'private-mission', objective: 'Private billing', current_task_id: foreign },
    { id: 'reused', objective: 'Earlier goal', ...scope },
    { id: 'reused', objective: 'Private invoices', business_id: 'cafe' },
  ];
  write('missions.jsonl', rows.map(row => JSON.stringify({ status: 'running', ...row })).join('\n'));
  write('tasks.projection.json', tasks.taskProjection(db, { workspaceRoot: root, limit: null }));
  for (const view of [JSON.parse(cli('--json')), stateSnapshot(root, { env }).loops,
    loopSnapshot(root, { ...env, ATRIS_TASKS_DB: path.join(state, 'offline.db') })]) {
    assert.deepEqual(view.members.map(row => row.id), [own]);
    assert.equal(view.reviews.count, 1);
    assert.deepEqual(view.pending_merges, []);
    assert.deepEqual(view.missions.map(row => row.title), ['Prepare stock']);
    assert.doesNotMatch(JSON.stringify(view), /private|Earlier goal/i);
    assert.ok(view.notices.some(note => /ownership/i.test(note)));
  }
  fs.writeFileSync(link, JSON.stringify({ business_id: 'cafe' }));
  assert.match(cli(), /Private orders/);
  assert.doesNotMatch(cli(), /Count cups|Prepare stock|Private draft/);
});

test('cloud refresh checks only the linked business and never reuses the previous workspace result', async t => {
  const { root, env, write } = fixture(t);
  const cloud = require('../lib/element-cloud-loops');
  t.mock.method(require('../utils/auth'), 'readActiveCredentials', () => ({ token: 'test-viewer' }));
  const bind = workspace_id => fs.writeFileSync(path.join(root, '.atris/business.json'),
    JSON.stringify({ business_id: 'bakery', workspace_id }));
  bind('shop');
  write('missions.jsonl', [
    { task_id: 'bread', text: 'Count bread', business_id: 'bakery', workspace_id: 'shop' },
    { task_id: 'coffee', text: 'Private beans', business_id: 'cafe' },
    { task_id: 'invoice', text: 'Private invoices', metadata: { workspace_id: 'office' } },
  ].map(row => JSON.stringify({ cloud: true, ...row })).join('\n'));
  const requests = [];
  await cloud.refresh(root, { apiRequestJson: async url => {
    const task_id = url.split('/').pop();
    requests.push(task_id);
    return { ok: true, data: { task_id, status: 'running' } };
  } });
  assert.deepEqual(requests, ['bread']);
  assert.deepEqual(loopSnapshot(root, env).cloud_missions.map(row => row.title), ['Count bread']);
  bind('office');
  assert.deepEqual(loopSnapshot(root, env).cloud_missions, []);
  assert.equal(loopSnapshot(root, env).cloud_unchecked, 1);
});

test('a legacy cloud ID cannot carry cached or in-flight results between workspaces', async t => {
  const { root, env, write } = fixture(t);
  const cloud = require('../lib/element-cloud-loops');
  t.mock.method(require('../utils/auth'), 'readActiveCredentials', () => ({ token: 'test-viewer' }));
  const file = path.join(root, '.atris/business.json');
  const bind = workspace_id => fs.writeFileSync(file, JSON.stringify({ business_id: 'bakery', workspace_id }));
  bind('shop');
  write('missions.jsonl', JSON.stringify({ cloud: true, task_id: 'shared', text: 'Check stock' }));
  const reply = { ok: true, data: { task_id: 'shared', status: 'running' } };
  await cloud.refresh(root, { apiRequestJson: async () => reply });
  assert.equal(loopSnapshot(root, env).cloud_missions.length, 1);
  bind('office');
  assert.equal(loopSnapshot(root, env).cloud_unchecked, 1);
  await assert.rejects(cloud.refresh(root, { apiRequestJson: async () => {
    bind('warehouse');
    return reply;
  } }), /Workspace changed/);
  bind('office');
  assert.deepEqual(loopSnapshot(root, env).cloud_missions, []);
  fs.writeFileSync(file, '[');
  assert.equal(loopSnapshot(root, env).cloud_unchecked, 0);
  assert.match(JSON.stringify(loopSnapshot(root, env).notices), /ownership/);
});

test('the inspector feed, decisions and finished cards agree with the linked loop card after a switch', t => {
  const { root, env, add, db } = fixture(t);
  const feed = require('../lib/feed-core');
  const bind = business_id => fs.writeFileSync(path.join(root, '.atris/business.json'),
    JSON.stringify({ business_id, workspace_id: 'shop' }));
  bind('cafe');
  add('Count cups', 'scout', { business_id: 'bakery' }, 'review');
  add('Private orders', 'buyer', { business_id: 'cafe' }, 'review');
  add('Private prices', 'buyer', { business_id: 'bakery', workspace_id: 'office' }, 'done');
  const bad = add('Private draft', 'buyer', {}, 'review');
  db.prepare("UPDATE tasks SET metadata = '[' WHERE id = ?").run(bad);
  const order = stateSnapshot(root, { env }).cards.find(card => card.title === 'Private orders');
  assert.ok(order);
  bind('bakery');
  const snapshot = stateSnapshot(root, { env });
  assert.deepEqual(snapshot.cards.map(c => c.title), ['Count cups']);
  assert.equal(snapshot.counts.needs_decision, snapshot.loops.reviews.count);
  assert.equal(snapshot.counts.done_today, 0);
  assert.deepEqual(stateSnapshot(root, { env, filter: 'done' }).cards, []);
  assert.throws(() => feed.readCard(root, order.id, { env }), /Card not found/);
  bind('cafe');
  assert.equal(feed.readCard(root, order.id, { env }).title, 'Private orders');
});

test('another workspace cannot push local results out of the 300 most recent finished cards', t => {
  const { root, env, add, db } = fixture(t);
  const feed = require('../lib/feed-core');
  const scope = { business_id: 'bakery', workspace_id: 'shop' };
  fs.writeFileSync(path.join(root, '.atris/business.json'), JSON.stringify(scope));
  const local = add('Count cups', 'scout', scope, 'done');
  const active = add('Check receipts', 'buyer', scope, 'review');
  const insert = db.prepare(`INSERT INTO tasks (id, title, status, workspace_root, claimed_by,
    created_at, updated_at, done_at, metadata) VALUES (?, ?, 'done', ?, 'scout', ?, ?, ?, ?)`);
  const now = Date.now();
  db.prepare('UPDATE tasks SET updated_at = ? WHERE id = ?').run(now - 500, local);
  for (let i = 0; i < 300; i++) {
    insert.run('other-' + i, 'Private ' + i, root, now, now, now, i % 2 ? '[' :
      JSON.stringify({ ...scope, workspace_id: 'office' }));
  }
  const state = stateSnapshot(root, { env, filter: 'done' });
  assert.deepEqual(state.cards.map(c => c.title), ['Count cups']);
  assert.equal(state.counts.done_today, 1);
  for (let i = 0; i < 300; i++) {
    insert.run('local-' + i, 'Stock ' + i, root, now, now, now, JSON.stringify(scope));
  }
  const rows = feed._internal.readFeedRows(db, [root]);
  assert.equal(rows.length, 301);
  assert.ok(rows.some(row => row.id === active));
  assert.equal(rows.filter(row => row.id.startsWith('local-')).length, 300);
});

test('cloud approvals on the loop card progress from a question to a single receipt without phantom missions', async t => {
  const { root, write, env, cli } = fixture(t);
  const cloud = require('../lib/element-cloud-loops');
  t.mock.method(require('../utils/auth'), 'readActiveCredentials', () => ({ token: 'test-viewer' }));
  const question = require('../lib/wish-confirm').confirmQuestion('refund the last three orders');
  const id = 'wish-private';
  const start = { id, n: 7, text: 'private refund', cloud: true, status: 'needs_input', questions: [question] };
  const accepted = { id, answer: 'private answer', status: 'needs_input', confirmed: true };
  const receipt = { id, n: 7, cloud: true, task_id: 'cloud-7', status: 'delegated', text: 'Check orders' };
  const rows = (...items) => write('wishes.jsonl', items.map(row => JSON.stringify(row)).join('\n'));
  rows(start);
  const view = loopSnapshot(root, env);
  assert.equal(view.cloud_unchecked, 0);
  assert.deepEqual(view.cloud_wishes.map(w => w.status), ['awaiting approval']);
  assert.doesNotMatch(JSON.stringify(view), /private refund|wish-private/);
  assert.match(cli(), /Wish #7 · awaiting approval/);
  assert.doesNotMatch(cli(), /No active loops|Cloud status unavailable/);
  const calls = [];
  const apiRequestJson = async url => {
    calls.push(url);
    return { ok: true, data: { task_id: 'cloud-7', status: 'running' } };
  };
  await cloud.refresh(root, { apiRequestJson });
  assert.deepEqual(calls, []);
  rows(start, accepted);
  assert.match(cli(), /cloud receipt pending/);
  assert.doesNotMatch(cli(), /private answer|awaiting approval/);
  rows(start, accepted, receipt);
  assert.equal(loopSnapshot(root, env).cloud_unchecked, 1);
  await cloud.refresh(root, { apiRequestJson });
  assert.equal(calls.length, 1);
  const synced = loopSnapshot(root, env);
  assert.equal(synced.cloud_unchecked, 0);
  assert.deepEqual(synced.cloud_wishes, []);
  assert.deepEqual(synced.cloud_missions.map(w => w.status), ['running']);
  rows(start, { id, status: 'closed' });
  assert.match(cli(), /No active loops/);
});

test('pending cloud wishes respect workspace scope and never mask invalid task IDs', t => {
  const { root, write, env } = fixture(t);
  fs.writeFileSync(path.join(root, '.atris/business.json'), JSON.stringify({ business_id: 'bakery', workspace_id: 'shop' }));
  const start = { id: 'wish-local', n: 3, cloud: true, status: 'needs_input', questions: ['private'] };
  write('wishes.jsonl', [
    { ...start, id: 'wish-other', business_id: 'cafe' },
    { ...start, id: 'wish-bad', task_id: 'by-key' },
    { ...start, id: 'wish-missing', status: 'delegated' },
    { ...start, id: 'wish-moved', workspace_id: 'office' },
    { id: 'wish-moved', confirmed: true, status: 'needs_input' },
    { ...start, id: 'wish-local', cloud: false, confirmed: true },
    { id: 'wish-local', status: 'needs_input', cloud: true },
  ].map(row => JSON.stringify(row)).join('\n'));
  const view = loopSnapshot(root, env);
  assert.equal(view.cloud_unchecked, 2);
  assert.deepEqual(view.cloud_wishes.map(w => w.status), ['cloud receipt pending']);
  assert.doesNotMatch(JSON.stringify(view.cloud_wishes), /private|office|cafe/);
});

test('a receipt without a business cannot revive a wish from a different business', async t => {
  const { root, write, env } = fixture(t);
  fs.writeFileSync(path.join(root, '.atris/business.json'), JSON.stringify({ business_id: 'bakery' }));
  t.mock.method(require('../utils/auth'), 'readActiveCredentials', () => ({ token: 'test-viewer' }));
  write('wishes.jsonl', [
    { id: 'wish-shop', cloud: true, status: 'needs_input', business_id: 'shop', n: 2 },
    { id: 'wish-shop', cloud: true, status: 'delegated', task_id: 'private', text: 'private' },
  ].map(row => JSON.stringify(row)).join('\n'));
  const calls = [];
  await require('../lib/element-cloud-loops').refresh(root, { apiRequestJson: async url => calls.push(url) });
  assert.deepEqual(calls, []);
  const view = loopSnapshot(root, env);
  assert.equal(view.cloud_unchecked, 0);
  assert.deepEqual(view.cloud_wishes, []);
});

test('completed missions surface reopened tasks separately until accepted again', t => {
  const { root, env, db, write, add, cli } = fixture(t);
  const id = add('Count orders', 'builder');
  const mission = { id: 'count', objective: 'Count orders', status: 'complete', task_ids: [id] };
  const journal = [mission, ...['cancelled', 'stopped'].map(status => ({ ...mission, id: status, status })),
    { ...mission, id: 'foreign', business_id: 'other', objective: 'Private inventory' },
    { ...mission, id: 'gone', task_ids: ['unknown'] }];
  write('missions.jsonl', journal.map(row => JSON.stringify(row)).join('\n') + '\n');
  const accept = () => assert.ok(tasks.acceptTask(db, { id, actor: 'reviewer', reward: 1, proof: 'Compared counts' }).updated);
  const reviews = () => stateSnapshot(root, { env }).loops.completion_reviews.map(r => r.id);
  assert.deepEqual(reviews(), ['count']);
  accept();
  assert.deepEqual(reviews(), []);
  assert.ok(tasks.reopenTask(db, { id, actor: 'reviewer', reason: 'recount' }).reopened);
  assert.deepEqual(reviews(), ['count']);
  assert.deepEqual(loopSnapshot(root, env).missions, []);
  const text = cli();
  assert.match(text, /Check completed missions[\s\S]*Count orders[\s\S]*Waiting for task acceptance/);
  assert.doesNotMatch(text, /Private inventory|No active loops/);
  accept();
  assert.deepEqual(reviews(), []);
});

test('a reopened result in another checkout stays visible only in the same workspace', t => {
  const { root, other, scope, db, add, write, env, bind } = siblingFixture(t);
  const id = add('Recount receipts', 'scout', scope);
  const accept = () => assert.ok(tasks.acceptTask(db, { id, actor: 'reviewer', reward: 1, proof: 'Compared receipts' }).updated);
  accept();
  write('missions.jsonl', { ...scope, id: 'm', objective: 'Receipt count', status: 'completed', current_task_id: id });
  const snapshot = () => loopSnapshot(other, env);
  assert.deepEqual(snapshot().completion_reviews, []);
  assert.ok(tasks.reopenTask(db, { id, actor: 'reviewer', reason: 'check receipts' }).reopened);
  const pending = snapshot();
  assert.deepEqual(pending.missions, []);
  assert.deepEqual(pending.completion_reviews.map(r => [r.id, r.sibling_worktree]), [['m', true]]);
  assert.match(loopLines(pending).join('\n'), /other checkout · Receipt count/);
  bind(root, { ...scope, workspace_id: 'wholesale' });
  assert.deepEqual(snapshot().completion_reviews, []);
  bind(root, { ...scope, business_id: 'cafe' });
  assert.deepEqual(snapshot().completion_reviews, []);
  bind(root, scope);
  accept();
  assert.deepEqual(snapshot().completion_reviews, []);
});

test('a failed link takes priority over acceptance on active and completed missions', t => {
  const { root, env, db, write, add, cli } = fixture(t);
  const first = add('Count orders', 'builder');
  const second = add('Check invoices', 'helper', { pull_request: { state: 'open', number: 93 } });
  const row = { task_ids: [first, second], current_task_id: first, objective: 'Close the books' };
  write('missions.jsonl', ['active', 'complete'].map(status => JSON.stringify({ ...row, status, id: status })).join('\n'));
  assert.ok(tasks.doneTask(db, { id: second, status: 'failed', actor: 'helper' }).updated);
  const view = stateSnapshot(root, { env }).loops;
  assert.equal(view.missions.length, 1);
  assert.equal(view.missions[0].task_status, 'claimed');
  for (const item of [view.missions[0], view.completion_reviews[0]]) {
    assert.match(item.blocker, /linked task failed/i);
    assert.match(item.blocker, /Check invoices/);
  }
  assert.match(view.members.find(m => m.id === second).blocker, /reopen/i);
  assert.doesNotMatch(cli(), /Waiting for (task acceptance|merge)/);
  assert.ok(tasks.reopenTask(db, { id: second, actor: 'helper', reason: 'retry' }).reopened);
  assert.equal(loopSnapshot(root, env).completion_reviews[0].blocker, 'Waiting for task acceptance');
  for (const id of [first, second]) {
    assert.ok(tasks.acceptTask(db, { id, actor: 'reviewer', reward: 1, proof: 'Matched invoice totals' }).updated);
  }
  assert.deepEqual(loopSnapshot(root, env).completion_reviews, []);
});

test('failed task notices screen private titles and reasons and preserve the mission blocker', t => {
  const { root, env, write, add, cli } = fixture(t);
  const secret = 'password=example_secret_123456789';
  const id = add('Fix ' + secret, 'builder', { blocked_reason: secret }, 'failed');
  write('missions.jsonl', [
    { id: 'm', objective: 'Check orders', status: 'complete', task_ids: [id] },
    { id: 'n', objective: 'Fix costs', status: 'blocked', stop_reason: 'Ask the owner', task_ids: [id] },
  ].map(row => JSON.stringify(row)).join('\n'));
  const snapshot = loopSnapshot(root, env);
  assert.match(snapshot.completion_reviews[0].blocker, /linked task failed/i);
  assert.equal(snapshot.missions[0].blocker, 'Ask the owner');
  assert.doesNotMatch(JSON.stringify(snapshot) + cli(), /example_secret/);
});

test('closing a task without approval does not offer acceptance on a terminal row', t => {
  const { db, add, write, root, env, cli } = fixture(t);
  const id = add('Check invoices', 'scout', {}, 'done');
  write('missions.jsonl', { id: 'orders', objective: 'Balance orders', status: 'complete', task_ids: [id] });
  const reviews = () => stateSnapshot(root, { env }).loops.completion_reviews;
  assert.match(reviews()[0].blocker, /done without approval.*Reopen.*Check invoices/);
  assert.doesNotMatch(cli(), /Waiting for task acceptance/);
  assert.ok(tasks.reopenTask(db, { id, actor: 'reviewer', reason: 'retry' }).reopened);
  assert.equal(reviews()[0].blocker, 'Waiting for task acceptance');
  assert.ok(tasks.acceptTask(db, { id, actor: 'reviewer', proof: 'Compared invoice totals', reward: 1 }).updated);
  assert.deepEqual(reviews(), []);
});

test('a stopped claimant is visible on the task until a replacement takes over', t => {
  const { root, env, cli, state, write, add, db } = fixture(t);
  const id = add('Check deliveries', 'agent:scout', { blocked_reason: 'Missing order numbers' });
  const worker = spawnSync(process.execPath, ['-e', 'process.exit(0)']);
  assert.equal(worker.status, 0);
  const entry = { id: 'old', task_id: id, member: 'scout', status: 'running',
    started_at: new Date().toISOString(), pid: worker.pid, log: 'private.log' };
  write('feed/runs.json', { entries: [entry] });
  const queue = () => fs.readFileSync(path.join(state, 'feed/runs.json'), 'utf8');
  const before = queue();
  const row = JSON.parse(cli('--json')).members[0];
  assert.equal(row.worker_status, 'stopped');
  assert.equal(row.status, 'claimed');
  assert.equal(row.blocker, 'Missing order numbers');
  assert.match(row.review_next, /check the task history/i);
  assert.deepEqual(stateSnapshot(root, { env }).loops.members, [row]);
  assert.match(cli(), /claimed · worker stopped · Check deliveries/);
  assert.doesNotMatch(JSON.stringify(row), /private.log/);
  assert.equal(queue(), before);
  assert.equal(tasks.getTask(db, id).status, 'claimed');
  write('feed/runs.json', { entries: [entry, { ...entry, id: 'helper', member: 'writer', pid: process.pid }] });
  const [owner, helper] = loopSnapshot(root, env).members;
  assert.equal(owner.worker_status, 'stopped');
  assert.equal(helper.owner, 'writer');
  assert.equal(helper.status, 'running');
  assert.equal(helper.worker_status, undefined);
  for (const next of [{ status: 'running', pid: process.pid }, { status: 'queued' }]) {
    write('feed/runs.json', { entries: [entry, { ...entry, id: 'new', ...next }] });
    const [replacement] = loopSnapshot(root, env).members;
    assert.equal(replacement.run_id, 'new');
    assert.equal(replacement.worker_status, undefined);
    assert.equal(replacement.review_next, undefined);
  }
});

test('worker exits do not transfer across claims, approvals, people or workspaces', t => {
  const { root, env, write, add } = fixture(t);
  const id = add('Check stock', 'writer', { workspace_id: 'shop' });
  const entry = { id: 'old', task_id: id, member: 'writer', workspace_id: 'shop',
    status: 'running', started_at: new Date().toISOString(), pid: 2147483647 };
  for (const patch of [{ started_at: '2000-01-01T00:00:00Z' }, { started_at: 'unknown' },
    { member: 'closer' }, { workspace_id: 'elsewhere' }, { approval_id: 'expired' },
    { kind: 'ping' }, { pid: null }]) {
    write('feed/runs.json', { entries: [{ ...entry, ...patch }] });
    const [row] = loopSnapshot(root, env).members;
    assert.equal(row.status, 'claimed');
    assert.equal(row.worker_status, undefined);
    assert.equal(row.review_next, undefined);
  }
});

test('an unidentified worker cannot replace a stopped claimant or inherit their last change', t => {
  const { root, env, cli, write, add, db } = fixture(t);
  const prior = add('Yesterday', 'agent:scout', { result: 'Checked deliveries' });
  tasks.doneTask(db, { id: prior, status: 'done', actor: 'scout' });
  const id = add('Check stock', 'agent:scout');
  const worker = spawnSync(process.execPath, ['-e', 'process.exit(0)']);
  const stopped = { id: 'old', task_id: id, member: 'scout', status: 'running',
    started_at: new Date().toISOString(), pid: worker.pid };
  for (const member of [undefined, null, '', '   ', 'agent:', ['scout']]) {
    write('feed/runs.json', { entries: [stopped,
      { id: 'other', member, task_id: id, status: 'running', pid: process.pid }] });
    const { members } = loopSnapshot(root, env);
    assert.equal(members.length, 2);
    assert.equal(members[0].worker_status, 'stopped');
    assert.equal(members[0].landed_task_id, prior);
    assert.equal(members[1].run_id, 'other');
    assert.equal(members[1].owner, 'Unknown worker');
    assert.equal(members[1].landed, null);
    assert.equal(members[1].landed_task_id, undefined);
  }
  assert.match(cli(), /claimed · worker stopped · Check stock/);
  assert.match(cli(), /Unknown worker · running · Check stock/);
  assert.deepEqual(JSON.parse(cli('--json')).members, stateSnapshot(root, { env }).loops.members);
  write('feed/runs.json', { entries: [stopped,
    { id: 'foreign', task_id: id, approval_id: 'different', status: 'queued' }] });
  const [claim, conflict] = loopSnapshot(root, env).members;
  assert.equal(claim.worker_status, 'stopped');
  assert.equal(conflict.owner, 'Unknown worker');
  assert.equal(conflict.landed, null);
  assert.equal(conflict.title, 'Unlinked worker');
});

test('Element compares different filings for the same explicit outcome without printing it', t => {
  const { add, root, env, cli, db } = fixture(t);
  const outcome = 'Friday refunds appear once on the internal reconciliation sheet.';
  const first = add('Repair the weekly account export', 'scout', { done_looks_like: outcome }, 'open');
  const second = add('Remove duplicate refunds', 'writer', { explanation: {
    done_looks_like: outcome.toUpperCase().replace(' ', '  '), sources: { done_looks_like: 'explicit' },
  } }, 'review');
  add('Derived result', 'closer', { explanation: { done_looks_like: outcome, sources: { done_looks_like: 'derived' } } });
  add('Past result', 'former', { done_looks_like: outcome }, 'done');
  const before = tasks.listTasks(db, { workspaceRoot: root });
  const view = JSON.parse(cli('--json'));
  assert.equal(view.theme_matches.length, 1);
  const [group] = view.theme_matches;
  assert.equal(group.reason, 'same_outcome');
  assert.equal(group.in_review, true);
  assert.deepEqual(group.task_ids.slice().sort(), [first, second].sort());
  assert.deepEqual(view.queue_tasks.map(t => t.id).sort(), [first, second].sort());
  assert.equal(view.reviews.count, 1);
  assert.match(cli(), /same requested result.*before accepting/i);
  assert.match(cli(), /Group 1 · writer · review · Remove duplicate refunds/);
  assert.doesNotMatch(JSON.stringify(view) + cli(), /internal reconciliation/i);
  assert.deepEqual(stateSnapshot(root, { env }).loops.theme_matches, view.theme_matches);
  assert.deepEqual(tasks.listTasks(db, { workspaceRoot: root }), before);
});

test('similar wording keeps dates, directions, negatives and separate workspaces distinct', t => {
  const { add, cli, root, env, db } = fixture(t);
  const first = add('Fix the May 2026 invoice export', 'scout', {}, 'open');
  const second = add('Repair May 2026 invoice export.', 'writer');
  for (const title of ['Repair May 2025 invoice export', 'Do not fix May 2026 invoice export',
    'Fix June 2026 invoice export', 'Review May 2026 invoice export', 'Export invoices from shop to cafe',
    'Export invoices from cafe to shop', 'Fix count', 'Repair count']) add(title, 'closer');
  for (const [business_id, workspace_id] of [['a', 'one'], ['a', 'two'], ['b', 'one'], ['b', null]]) {
    add('Repair the May 2026 invoice export', 'scout', { business_id, workspace_id });
  }
  const view = loopSnapshot(root, env);
  assert.equal(view.theme_matches.length, 1);
  const [group] = view.theme_matches;
  assert.equal(group.reason, 'similar_title');
  assert.equal(group.in_review, false);
  assert.deepEqual(group.task_ids.slice().sort(), [first, second].sort());
  assert.match(cli(), /similar wording/i);
  db.prepare("UPDATE tasks SET status='done' WHERE id=?").run(first);
  assert.deepEqual(loopSnapshot(root, env).theme_matches, []);
});

test('saved queue comparisons skip private text, generic criteria and conflicting tags', t => {
  const { write, cli } = fixture(t);
  const outcome = 'The Friday refund report has one row per invoice';
  write('tasks.projection.json', { tasks: [
    { id: 'a', title: 'Verify the Friday refund report', status: 'open', metadata: { done_looks_like: outcome } },
    { id: 'b', title: 'Check Friday refund report', status: 'review', metadata: { done_looks_like: outcome } },
    { id: 'c', title: 'Check Friday refund report.', status: 'open', business_id: 'a', metadata: { business_id: 'b' } },
    ...['fix', 'repair'].flatMap(action => [
      { id: action, title: action + ' report password=example_secret_123456789', status: 'open' },
      { id: action + '1', title: action + ' invoices', status: 'claimed', metadata: { done_looks_like: 'Tests pass' } },
      { id: action + '2', title: action + ' orders', status: 'open', metadata: { done_looks_like: 'Check the password=example_secret_123456789 before delivery' } },
    ]),
  ] });
  const view = JSON.parse(cli('--json'));
  assert.deepEqual(view.theme_matches, [{ reason: 'same_outcome', in_review: true, task_ids: ['a','b'] }]);
  assert.deepEqual(view.queue_tasks.map(t => t.id), ['a','b']);
  assert.match(cli(), /Using a saved task list/);
  assert.doesNotMatch(JSON.stringify(view) + cli(), /example_secret/);
});

test('a previous run by the same member cannot cover a stopped replacement claim', t => {
  const { root, env, cli, state, write, add, db } = fixture(t);
  const id = add('Reconcile weekly orders', null, {}, 'open');
  const older = '111111111111', current = '222222222222';
  const claim = feedRunId => tasks.claimTask(db, { id, claimedBy: 'agent:scout', feedRunId });
  claim(older);
  assert.equal(tasks.latestClaimRun(db, id), older);
  tasks.releaseTask(db, { id, actor: 'agent:scout', reason: 'new assignment' });
  claim(current);
  assert.equal(tasks.latestClaimRun(db, id), current);
  const worker = spawnSync(process.execPath, ['-e', 'process.exit(0)']);
  assert.equal(worker.status, 0);
  const entry = { task_id: id, member: 'scout', status: 'running', started_at: new Date().toISOString() };
  const stopped = { ...entry, id: current, pid: worker.pid };
  const before = tasks.getTask(db, id);
  for (const status of ['queued', 'running']) {
    const old = { ...entry, id: older, status, pid: process.pid };
    write('feed/runs.json', { entries: [old, stopped] });
    const queue = () => fs.readFileSync(path.join(state, 'feed/runs.json'), 'utf8');
    const saved = queue();
    const members = JSON.parse(cli('--json')).members;
    assert.equal(members.length, 2);
    const [owner, stale] = members;
    assert.equal(owner.id, id);
    assert.equal(owner.worker_status, 'stopped');
    assert.equal(stale.status, status);
    assert.equal(stale.run_id, older);
    assert.equal(stale.title, 'Unlinked worker');
    assert.match(stale.blocker, /current claim/);
    assert.equal(stale.landed, null);
    assert.deepEqual(stateSnapshot(root, { env }).loops.members, members);
    assert.equal(queue(), saved);
  }
  assert.match(cli(), /claimed · worker stopped · Reconcile weekly orders/);
  write('feed/runs.json', { entries: [
    { ...stopped, pid: process.pid }, { ...entry, id: 'helper', member: 'writer', pid: process.pid },
  ] });
  assert.deepEqual(loopSnapshot(root, env).members.map(m => [m.id, m.run_id]), [[id, current], [id, 'helper']]);
  assert.deepEqual(tasks.getTask(db, id), before);
});
