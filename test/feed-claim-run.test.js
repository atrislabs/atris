'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const tasks = require('../lib/task-db');
const feed = require('../lib/feed-core');
const { project } = require('./helpers/feed-project');

const cards = (ctx, filter = 'all') => feed.listCards(ctx.root, { filter, limit: 100, env: ctx.env }).cards;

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

test('a post reports a stopped worker without offering to rerun an outstanding claim', t => {
  const ctx = project(t, ['writer']);
  const { root, db, env, deps } = ctx;
  const room = require('../lib/feed-room');
  const work = require('../lib/feed-work');
  const post = room.say(root, { text: 'How many customers came back?', env, deps }).card;
  const reply = room.reply(root, post.id, 'Count repeat customers this week.', {
    as: 'writer', fromAsk: true, env, deps,
  }).reply;
  const opts = { replyId: reply.id, env, deps };
  assert.equal(work.startWork(root, post.id, opts).started, true);
  const file = path.join(root, '.atris', 'state', 'feed', 'runs.json');
  const [run] = feed.readRuns(root);
  assert.ok(tasks.claimTask(db, { id: run.task_id, claimedBy: 'agent:writer', feedRunId: run.id }).claimed);
  const stopped = { ...run, status: 'running', pid: 2147483647 };
  const stale = { ...run, id: '123456789abc', status: 'running', pid: process.pid };
  const show = entries => {
    fs.writeFileSync(file, JSON.stringify({ entries }));
    return cards(ctx).find(c => c.id === post.id).work[0];
  };
  assert.equal(show([{ ...stopped, pid: process.pid }, stale]).status, 'working');
  const link = show([stopped, stale]);
  const idea = cards(ctx, 'working').find(c => c.source.id === run.task_id);
  assert.match(idea.run_issue, /worker stopped/i);
  assert.equal(link.message, idea.run_issue);
  const source = feed.readCard(root, post.id, { env });
  assert.match(require('../commands/decision-feed').textCard(source), /@writer · The worker stopped/);
  const snapshot = require('../lib/element-inspect').stateSnapshot(root, { env });
  assert.equal(snapshot.cards.find(c => c.id === post.id).decision_note, '@writer · ' + idea.run_issue);
  assert.equal(feed.decisionNote({ work: [{ message: 'private draft', next_action: 'inspect_work' }] }), '');
  assert.equal(link.receipt_state, 'blocked');
  assert.equal(link.next_action, 'inspect_work');
  assert.ok(!link.can_retry);
  assert.equal(work.startWork(root, post.id, { ...opts, retry: true }).replayed, true);
  assert.equal(ctx.spawned.length, 1);
  assert.equal(tasks.latestClaimRun(db, run.task_id), run.id);
});

test('linked work notices keep approval blockers, omit private messages and group repeated warnings', () => {
  const warning = { member: 'writer', run_issue: 'Check the claim.', next_action: 'inspect_work' };
  const card = {
    needs_decision: true, can_decide: false, cannot_decide_reason: 'Check the budget.',
    work: [warning, warning, { ...warning, member: 'scout' },
      { ...warning, member: 'other', next_action: 'review_result' },
      { member: 'private', message: 'draft', next_action: 'inspect_work' }],
  };
  assert.equal(feed.decisionNote(card), 'Check the budget. @writer · Check the claim. @scout · Check the claim.');
});

test('a stopped or mismatched worker stays on the working shelf without inflating active totals', t => {
  const { root, env, db } = project(t);
  const id = tasks.addTask(db, { workspaceRoot: root, title: 'Count orders' }).id;
  const run = { id: '333333333333', task_id: id, member: 'scout', status: 'running',
    pid: 2147483647, started_at: new Date().toISOString() };
  assert.ok(tasks.claimTask(db, { id, claimedBy: 'agent:scout', feedRunId: run.id }).claimed);
  const file = path.join(root, '.atris', 'state', 'feed', 'runs.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const show = (patch, active, check) => {
    fs.writeFileSync(file, JSON.stringify({ entries: [{ ...run, ...patch }] }));
    const { cards, counts } = feed.listCards(root, { env, filter: 'working' });
    assert.equal(counts.working, active);
    assert.equal(counts.needs_check, check || undefined);
    assert.equal(cards.length, active + check);
    const card = cards.find(c => c.source.id === id);
    assert.equal(card.state, 'working');
    assert.equal(card.can_decide, false);
    const snapshot = require('../lib/element-inspect').stateSnapshot(root, { env });
    assert.equal(snapshot.counts.working, active);
    assert.equal(snapshot.counts.needs_check, check || undefined);
    const text = require('../commands/decision-feed').textCard(card);
    assert.match(text, check ? /^check / : /^working /);
  };
  show({}, 0, 1);
  tasks.addTask(db, { workspaceRoot: root, title: 'Count returns', status: 'claimed', claimedBy: 'writer' });
  show({}, 1, 1);
  show({ member: 'other', pid: process.pid }, 1, 1);
  show({ pid: process.pid }, 2, 0);
  assert.equal(tasks.latestClaimRun(db, id), run.id);
});
