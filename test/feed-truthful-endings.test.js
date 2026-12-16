'use strict';

// Approved work comes back saying what really happened. Replays of two cases seen on Dec 14:
// a teammate saved finished work in its own copy but wrote no result, and the card said it did not finish;
// an approved question with no teammate named stayed on Working while nothing ever started.
// Every engine and run here is a stand-in; the git check runs on a throwaway repository.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const tasks = require('../lib/task-db');
const feed = require('../lib/feed-core');
const { project } = require('./helpers/feed-project');

function propose(ctx, fields = {}) {
  return feed.proposeCard(ctx.root, { as: 'scout', title: 'Let people choose whether tabs reopen', why: 'Tabs come back after a restart', env: ctx.env, ...fields }).card;
}

function cardOf(ctx, id) {
  return feed.listCards(ctx.root, { filter: 'all', limit: 100, env: ctx.env }).cards.find((c) => c.id === id);
}

function writeLog(ctx, entry, lines) {
  const file = path.join(ctx.root, entry.log);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, lines.join('\n'));
}

// The tail `member go --json` wrote for run 70b1771289f6: a step ran and summed up, the task was released.
const SAVED_TAIL = [
  '{"worktree":{"path":"/tmp/wt","branch":"codex/scout-tabs-20261214","base":"origin/main"},"work_step":{"ran":true,"status":"ran","reason":"tick-ok",'
    + '"summary":"Tabs already came back after a restart. I added a checkbox to turn that off."},"task":{"outcome":"released","reason":"the check did not pass"}}',
];

test('truthful: work saved in the teammate\'s own copy is said as saved and not checked, never as not finished', async (t) => {
  const ctx = project(t);
  const card = propose(ctx);
  feed.decide(ctx.root, card.id, 'approve', { env: ctx.env, deps: ctx.deps });
  const entry = feed.readRuns(ctx.root).find((e) => e.card_id === card.id);
  await feed.runEntry(ctx.root, entry.id, {
    ...ctx.deps,
    memberStillWorking: () => false,
    savedWork: () => ({ branch: 'codex/scout-tabs-20261214', commits: 1, subject: 'Let people choose whether browser tabs reopen' }),
    spawnSync: () => { writeLog(ctx, entry, SAVED_TAIL); return { status: 0 }; },
  });
  const back = cardOf(ctx, card.id);
  assert.equal(back.needs_decision, true, 'unchecked work still waits for the person');
  assert.match(back.last_failure.reason, /^scout saved its work in its own copy, but it is not checked yet: Tabs already came back/);
  assert.doesNotMatch(back.last_failure.reason, /without a result|did not finish|took a step/);
  assert.equal(back.trail.some((step) => /Stopped without finishing/.test(step.text)), false, 'the step list does not say it stopped either');
  assert.equal(back.trail.some((step) => /^Saved, not checked\./.test(step.text)), true);
  const memberLog = fs.readFileSync(path.join(ctx.root, 'atris', 'team', 'scout', 'logs', fs.readdirSync(path.join(ctx.root, 'atris', 'team', 'scout', 'logs'))[0]), 'utf8');
  assert.match(memberLog, /saved but not checked/);
});

test('truthful: a run that saved nothing keeps the plain without-a-result reason', async (t) => {
  const ctx = project(t);
  const card = propose(ctx);
  feed.decide(ctx.root, card.id, 'approve', { env: ctx.env, deps: ctx.deps });
  const entry = feed.readRuns(ctx.root).find((e) => e.card_id === card.id);
  await feed.runEntry(ctx.root, entry.id, {
    ...ctx.deps,
    memberStillWorking: () => false,
    savedWork: () => null,
    spawnSync: () => { writeLog(ctx, entry, ['tick-ok']); return { status: 0 }; },
  });
  assert.equal(cardOf(ctx, card.id).last_failure.reason, 'The work ended without a result: the teammate took a step but wrote no result.');
});

test('truthful: saved work is only claimed when the copy really holds commits past its base', (t) => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'feed-saved-'));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } });
  git('init', '-q', '-b', 'main');
  git('commit', '-q', '--allow-empty', '-m', 'base');
  git('branch', 'codex/empty-copy');
  git('checkout', '-q', '-b', 'codex/scout-tabs');
  git('commit', '-q', '--allow-empty', '-m', 'Let people choose whether browser tabs reopen');
  const log = path.join(repo, 'run.log');
  fs.writeFileSync(log, SAVED_TAIL[0].replace('origin/main', 'main').replace('codex/scout-tabs-20261214', 'codex/scout-tabs'));
  const saved = feed._internal.savedWork(repo, log);
  assert.deepEqual(saved, { branch: 'codex/scout-tabs', commits: 1, subject: 'Let people choose whether browser tabs reopen' });
  fs.writeFileSync(log, SAVED_TAIL[0].replace('origin/main', 'main').replace('codex/scout-tabs-20261214', 'codex/empty-copy'));
  assert.equal(feed._internal.savedWork(repo, log), null, 'a copy with nothing new is not saved work');
  fs.writeFileSync(log, SAVED_TAIL[0].replace('origin/main', 'main').replace('codex/scout-tabs-20261214', 'codex/gone'));
  assert.equal(feed._internal.savedWork(repo, log), null, 'a copy git cannot find is not saved work');
  fs.writeFileSync(log, 'tick-ok');
  assert.equal(feed._internal.savedWork(repo, log), null, 'a log naming no copy is not saved work');
});

test('truthful: approving work no teammate can take is refused, so it never sits on Working', (t) => {
  const ctx = project(t);
  const card = propose(ctx);
  tasks.updateTaskMetadata(ctx.db, card.source.id, (m) => { m.feed = { ...m.feed, author: 'nobody-here' }; return m; });
  assert.throws(
    () => feed.decide(ctx.root, card.id, 'approve', { env: ctx.env, deps: ctx.deps }),
    (error) => error.status === 409 && /No teammate is named to do this/.test(error.message),
  );
  const back = cardOf(ctx, card.id);
  assert.equal(back.decision, null);
  assert.equal(back.needs_decision, true);
  assert.match(back.last_failure.reason, /No teammate is named/);
  assert.equal(feed.readRuns(ctx.root).some((e) => e.card_id === card.id), false, 'nothing was queued');
});

test('truthful: an approve saved earlier with no teammate comes back off Working and says why', (t) => {
  const ctx = project(t);
  const card = propose(ctx);
  // The camera and microphone card's state: approved, no teammate named, nothing queued or claimed.
  tasks.updateTaskMetadata(ctx.db, card.source.id, (m) => {
    m.feed = { ...m.feed, author: '', decisions: { [card.id]: { choice: 'approve', by: 'user:owner', at: '2026-12-14T23:42:56.914Z', subject: 'idea' } } };
    m.assigned_to = '';
    return m;
  });
  const back = cardOf(ctx, card.id);
  assert.equal(back.state, 'pending');
  assert.equal(back.needs_decision, true);
  assert.equal(back.decision, null);
  assert.match(back.last_failure.reason, /No teammate is named to do this, so nothing started/);
  const working = feed.listCards(ctx.root, { filter: 'working', limit: 100, env: ctx.env }).cards.map((c) => c.id);
  assert.equal(working.includes(card.id), false, 'Working holds only work that is moving');
  assert.throws(() => feed.decide(ctx.root, card.id, 'approve', { env: ctx.env, deps: ctx.deps }), /No teammate is named/);
  const after = cardOf(ctx, card.id);
  assert.equal(after.needs_decision, true, 'a refused approve leaves it waiting');
  assert.match(after.last_failure.reason, /No teammate is named/, 'and it still says why');
});

test('truthful: approved work that is queued or claimed stays on Working', (t) => {
  const ctx = project(t);
  const card = propose(ctx);
  const done = feed.decide(ctx.root, card.id, 'approve', { env: ctx.env, deps: ctx.deps });
  assert.equal(done.outcome.started, true);
  const working = feed.listCards(ctx.root, { filter: 'working', limit: 100, env: ctx.env }).cards.map((c) => c.id);
  assert.equal(working.includes(card.id), true);
});
