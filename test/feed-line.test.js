'use strict';
// The person can take approved work off the waiting line, and move it within the line.
const test = require('node:test');
const assert = require('node:assert/strict');
const feed = require('../lib/feed-core');
const { project } = require('./helpers/feed-project');

function lineUp(t, titles) {
  const ctx = project(t);
  ctx.deps.maxRunning = 0;
  const ids = titles.map((title, i) => {
    const { card } = feed.proposeCard(ctx.root, { as: ['scout', 'writer', 'scout'][i] || 'scout', title, why: 'It moves the goal', env: ctx.env });
    feed.decide(ctx.root, card.id, 'approve', { env: ctx.env, deps: ctx.deps });
    return card.id;
  });
  return { ctx, ids };
}
const place = (ctx, id) => feed.readCard(ctx.root, id, { env: ctx.env }).run?.position ?? null;

test('unqueue: the work leaves the line and the card comes back to the person saying so', (t) => {
  const { ctx, ids } = lineUp(t, ['Call the ten oldest leads', 'Write the welcome note', 'Sort the inbox']);
  assert.deepEqual(ids.map((id) => place(ctx, id)), [1, 2, 3]);
  const out = feed.unqueueCard(ctx.root, ids[1], { env: ctx.env });
  assert.equal(out.card.needs_decision, true, 'it asks the person again');
  assert.equal(out.card.state, 'pending');
  assert.equal(out.card.last_failure && out.card.last_failure.reason, 'You took it off the line.');
  assert.deepEqual([place(ctx, ids[0]), place(ctx, ids[2])], [1, 2], 'the rest close up');
  assert.throws(() => feed.unqueueCard(ctx.root, ids[1], { env: ctx.env }), /not waiting in line/);
  feed.decide(ctx.root, ids[1], 'approve', { env: ctx.env, deps: ctx.deps });
  assert.equal(place(ctx, ids[1]), 3, 'approved again, it goes to the end');
});

test('move: first, last and a place, the others keep their order', (t) => {
  const { ctx, ids } = lineUp(t, ['Call the ten oldest leads', 'Write the welcome note', 'Sort the inbox']);
  assert.equal(feed.moveCard(ctx.root, ids[2], { to: 'first', env: ctx.env }).position, 1);
  assert.deepEqual(ids.map((id) => place(ctx, id)), [2, 3, 1]);
  feed.moveCard(ctx.root, ids[2], { to: 'last', env: ctx.env });
  assert.deepEqual(ids.map((id) => place(ctx, id)), [1, 2, 3]);
  feed.moveCard(ctx.root, ids[0], { to: '2', env: ctx.env });
  assert.deepEqual(ids.map((id) => place(ctx, id)), [2, 1, 3]);
  assert.throws(() => feed.moveCard(ctx.root, ids[0], { to: '0', env: ctx.env }), /usage/);
});

test('only a person changes the line', (t) => {
  const { ctx, ids } = lineUp(t, ['Call the ten oldest leads']);
  const agent = ctx.agentEnv;
  assert.throws(() => feed.unqueueCard(ctx.root, ids[0], { env: agent }), /Only a person/);
  assert.throws(() => feed.moveCard(ctx.root, ids[0], { to: 'first', env: agent }), /Only a person/);
});

test('queue controls refuse stale business links and conflicting task identities without writing', t => {
  const fs = require('node:fs');
  const path = require('node:path');
  const { ctx, ids } = lineUp(t, ['Count loaves', 'Order flour']);
  const file = feed._internal.runsFile(ctx.root);
  const binding = path.join(ctx.root, '.atris', 'business.json');
  const original = fs.readFileSync(file, 'utf8');
  const check = (change, label) => {
    const queue = JSON.parse(original);
    change(queue.entries[1], queue.entries);
    const before = JSON.stringify(queue);
    fs.writeFileSync(file, before);
    for (const action of [feed.moveCard, feed.unqueueCard]) {
      assert.throws(() => action(ctx.root, ids[1], { to: 'first', env: ctx.env }), /changed|match|waiting in line/i, label);
      assert.equal(fs.readFileSync(file, 'utf8'), before, label);
    }
  };
  fs.writeFileSync(binding, JSON.stringify({ business_id: 'coffee' }));
  check(() => {}, 'the project was relinked');
  fs.unlinkSync(binding);
  check(run => { run.business_id = 'coffee'; }, 'different business');
  check(run => { run.workspace_id = 'east'; }, 'different workspace');
  check(run => { run.member = 'scout'; }, 'different assignee');
  check(run => { run.business_day = 'bread/2026-12-01'; }, 'different day');
  check((run, entries) => { run.task_id = entries[0].task_id; }, 'different task');
  check(run => { run.card_id = ids[0]; }, 'different card');
  check(run => { run.kind = 'ping'; }, 'not an approved task');
  check((run, entries) => { entries.push({ ...run, id: 'duplicate' }); }, 'two waiting runs');
  fs.writeFileSync(file, original);
  assert.equal(feed.moveCard(ctx.root, ids[1], { to: 'first', env: ctx.env }).position, 1);
  assert.equal(feed.unqueueCard(ctx.root, ids[1], { env: ctx.env }).card.state, 'pending');
});

test('a stale queue button cannot release someone who already started the work', t => {
  const { ctx, ids } = lineUp(t, ['Count loaves', 'Order flour']);
  const tasks = require('../lib/task-db');
  const id = feed.readCard(ctx.root, ids[1], { env: ctx.env }).source.id;
  tasks.claimTask(ctx.db, { id, claimedBy: 'writer' });
  const before = tasks.getTask(ctx.db, id);
  assert.equal(before.status, 'claimed');
  const fs = require('node:fs');
  const file = feed._internal.runsFile(ctx.root);
  const queue = fs.readFileSync(file, 'utf8');
  assert.throws(() => feed.unqueueCard(ctx.root, ids[1], { env: ctx.env }), /changed/);
  assert.throws(() => feed.moveCard(ctx.root, ids[1], { to: 'first', env: ctx.env }), /changed/);
  assert.deepEqual(tasks.getTask(ctx.db, id), before);
  assert.equal(fs.readFileSync(file, 'utf8'), queue);
});

test('a reused task ID cannot replace a local queue position with another workspace’s live worker', t => {
  const fs = require('node:fs');
  const path = require('node:path');
  const ctx = project(t);
  const scope = { business_id: 'bakery', workspace_id: 'shop' };
  fs.mkdirSync(path.join(ctx.root, '.atris'), { recursive: true });
  fs.writeFileSync(path.join(ctx.root, '.atris/business.json'), JSON.stringify(scope));
  ctx.deps.maxRunning = 0;
  const { card } = feed.proposeCard(ctx.root, { as: 'scout', title: 'Count loaves', why: 'Order flour', env: ctx.env });
  feed.decide(ctx.root, card.id, 'approve', { env: ctx.env, deps: ctx.deps });
  const file = feed._internal.runsFile(ctx.root);
  const [local] = JSON.parse(fs.readFileSync(file)).entries;
  const foreign = { ...local, id: 'other', workspace_id: 'office', status: 'running', pid: process.pid,
    started_at: '2026-01-01T12:34:56Z' };
  const read = () => feed.readCard(ctx.root, card.id, { env: ctx.env });
  fs.writeFileSync(file, JSON.stringify({ entries: [local, foreign] }));
  const current = read();
  assert.equal(current.run?.status, 'queued');
  assert.equal(current.run.position, 1);
  assert.doesNotMatch(JSON.stringify(current), /12:34:56Z/);
  const listed = feed.listCards(ctx.root, { env: ctx.env, filter: 'working' }).cards.find(c => c.id === card.id);
  assert.deepEqual(listed.run, current.run);

  const later = Date.now() + 120_000;
  t.mock.method(Date, 'now', () => later);
  const saved = JSON.stringify({ entries: [foreign] });
  fs.writeFileSync(file, saved);
  const held = read();
  assert.equal(held.run, null);
  assert.equal(held.needs_decision, false);
  assert.equal(held.can_decide, false);
  assert.match(feed.decisionNote(held), /workspace/i);
  assert.doesNotMatch(JSON.stringify(held), /12:34:56Z/);
  const retry = feed.decide(ctx.root, card.id, 'approve', { env: ctx.env, deps: ctx.deps });
  assert.equal(retry.replayed, true);
  assert.equal(retry.card.run, null);
  assert.equal(fs.readFileSync(file, 'utf8'), saved);
});
