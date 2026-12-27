'use strict';
// Working holds only work that is moving. Finished work waiting for the person's ok leaves it (the ok card asks), and
// a claim nothing has moved for a day says so on the card instead of looking under way.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const tasks = require('../lib/task-db');
const feed = require('../lib/feed-core');
const { project } = require('./helpers/feed-project');

const cards = (ctx, filter = 'all') => feed.listCards(ctx.root, { filter, limit: 100, env: ctx.env }).cards;
const endRuns = (ctx) => {
  const file = path.join(ctx.root, '.atris', 'state', 'feed', 'runs.json');
  if (!fs.existsSync(file)) return;
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  const list = Array.isArray(raw) ? raw : raw.runs || raw.entries || [];
  for (const run of list) { run.status = 'ended'; run.ended_at = new Date().toISOString(); }
  fs.writeFileSync(file, JSON.stringify(raw));
};

test('finished work waiting for an ok is asked for once, in Needs you, and is not shown as Working', (t) => {
  const ctx = project(t);
  const { card } = feed.proposeCard(ctx.root, { as: 'scout', title: 'Call the ten oldest leads', why: 'Old leads answer more often', env: ctx.env });
  feed.decide(ctx.root, card.id, 'approve', { env: ctx.env, deps: ctx.deps });
  endRuns(ctx);
  ctx.db.prepare("UPDATE tasks SET status = 'review' WHERE id = ?").run(card.source.id);
  const working = cards(ctx, 'working').filter((c) => c.source.id === card.source.id);
  assert.deepEqual(working.map((c) => c.id), [], 'nothing of it is in Working');
  const asks = cards(ctx, 'needs_decision').filter((c) => c.source.id === card.source.id);
  assert.equal(asks.length, 1);
  assert.match(asks[0].id, /:accept$/);
});

test('a claim nothing has moved for a day says so under its title; a fresh one does not', (t) => {
  const ctx = project(t);
  const stale = tasks.addTask(ctx.db, { workspaceRoot: ctx.root, title: 'Sort the inbox', status: 'claimed', claimedBy: 'scout' }).id;
  const fresh = tasks.addTask(ctx.db, { workspaceRoot: ctx.root, title: 'Clean the old notes', status: 'claimed', claimedBy: 'scout' }).id;
  const at = Date.parse('2026-09-23T10:00:00Z');
  ctx.db.prepare('UPDATE tasks SET created_at = ?, updated_at = ? WHERE id = ?').run(at, at, stale);
  const all = cards(ctx, 'working');
  const old = all.find((c) => c.source.id === stale);
  const now = all.find((c) => c.source.id === fresh);
  assert.ok(old, 'the stale claim keeps its place');
  assert.equal(old.progress && old.progress.text, 'Nothing has moved on this since Sep 23.');
  assert.equal(old.still_since, new Date(at).toISOString());
  assert.ok(now, 'the fresh claim is there');
  assert.ok(!now.still_since, 'a fresh claim is not called still');
  assert.ok(!(now.progress && /Nothing has moved/.test(now.progress.text)));
});

test('the working card follows the current claim even if a previous worker is still running', t => {
  const ctx = project(t);
  const { root, env, db } = ctx;
  const id = tasks.addTask(db, { workspaceRoot: root, title: 'Count Friday orders' }).id;
  const first = '111111111111', next = '222222222222';
  const claim = feedRunId => tasks.claimTask(db, { id, claimedBy: 'agent:scout', feedRunId });
  assert.ok(claim(first).claimed);
  tasks.releaseTask(db, { id, actor: 'agent:scout', reason: 'new assignment' });
  assert.ok(claim(next).claimed);
  const file = path.join(root, '.atris', 'state', 'feed', 'runs.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const old = { id: first, task_id: id, member: 'scout', status: 'running', pid: process.pid,
    started_at: new Date().toISOString(), log: 'private-worker.log' };
  const stopped = { ...old, id: next, pid: 2147483647 };
  const show = entries => {
    const raw = JSON.stringify({ entries });
    fs.writeFileSync(file, raw);
    const card = cards(ctx, 'working').find(c => c.source.id === id);
    assert.equal(feed.readCard(root, card.id, { env }).run_issue, card.run_issue);
    assert.equal(fs.readFileSync(file, 'utf8'), raw);
    assert.equal(tasks.latestClaimRun(db, id), next);
    assert.doesNotMatch(JSON.stringify(card), /private-worker|111111111111|222222222222/);
    return card;
  };
  for (const entries of [[old, stopped], [stopped, old]]) {
    const card = show(entries);
    assert.match(feed.decisionNote(card), /worker stopped/i);
    assert.equal(card.needs_decision, false);
    assert.match(require('../commands/decision-feed').textCard(card), /worker stopped/i);
    const snapshot = require('../lib/element-inspect').stateSnapshot(root, { env, filter: 'working' });
    assert.equal(snapshot.loops.members[0].worker_status, 'stopped');
    assert.equal(snapshot.cards.find(c => c.id === card.id).decision_note, card.run_issue);
  }
  assert.match(show([old]).run_issue, /current claim/i);
  assert.equal(show([{ ...stopped, pid: process.pid }, old]).run_issue, undefined);
  assert.equal(show([{ ...stopped, status: 'queued' }, old]).run_issue, undefined);
  assert.equal(show([{ ...stopped, status: 'ended' }]).run_issue, undefined);
  assert.match(show([{ ...stopped, member: 'writer' }]).run_issue, /current claim/i);
});
