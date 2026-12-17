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
  assert.equal(back.last_failure.saved, true, 'the card carries the git-proved flag');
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
  git('checkout', '-q', '-b', 'codex/empty-copy');
  git('commit', '-q', '--allow-empty', '-m', 'Nothing changed');
  git('checkout', '-q', '-b', 'codex/scout-tabs', 'main');
  fs.writeFileSync(path.join(repo, 'tabs.json'), '{"reopen":false}\n');
  git('add', 'tabs.json');
  git('commit', '-q', '-m', 'Let people choose whether browser tabs reopen');
  const log = path.join(repo, 'run.log');
  fs.writeFileSync(log, SAVED_TAIL[0].replace('origin/main', 'main').replace('codex/scout-tabs-20261214', 'codex/scout-tabs'));
  const saved = feed._internal.savedWork(repo, log);
  assert.deepEqual(saved, { branch: 'codex/scout-tabs', commits: 1, subject: 'Let people choose whether browser tabs reopen' });
  git('revert', '--no-edit', 'HEAD');
  assert.equal(feed._internal.savedWork(repo, log), null, 'a change that was undone is not still in the copy');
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
  tasks.updateTaskMetadata(ctx.db, card.source.id, (m) => { m.feed = { ...m.feed, author: 'nobody-here' }; m.assigned_to = ''; return m; });
  const offered = cardOf(ctx, card.id);
  assert.equal(offered.can_decide, false, 'no approve is offered that could only be refused');
  assert.match(offered.cannot_decide_reason, /No teammate is named/);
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

test('an approval that never started survives a refused retry and can start only once', (t) => {
  const ctx = project(t);
  const card = propose(ctx);
  const decide = () => feed.decide(ctx.root, card.id, 'approve', { env: ctx.env, deps: ctx.deps });
  assert.ok(decide().outcome.started);
  // Keep the real decision event and the card. Simulate losing the queue before a teammate picked it up.
  fs.unlinkSync(feed._internal.runsFile(ctx.root));
  const read = () => ctx.db.prepare("SELECT * FROM task_events WHERE task_id = ? AND event_type = 'feed_decision'").all(card.source.id);
  const original = read();
  assert.equal(original.length, 1);
  fs.renameSync(path.join(ctx.root, 'atris/team/scout'), path.join(ctx.root, 'away'));
  assert.throws(decide, /No teammate/);
  assert.deepEqual(read(), original, 'refusing a click never erases a real decision');
  fs.renameSync(path.join(ctx.root, 'away'), path.join(ctx.root, 'atris/team/scout'));
  assert.ok(decide().outcome.started);
  assert.ok(decide().replayed);
  assert.equal(feed.readRuns(ctx.root).filter((run) => run.card_id === card.id).length, 1);
  assert.equal(read().length, 1);
});

test('truthful: a removed author with a valid assignee still goes to the assignee', (t) => {
  const ctx = project(t);
  const card = propose(ctx);
  tasks.updateTaskMetadata(ctx.db, card.source.id, (m) => { m.feed = { ...m.feed, author: 'left-the-team' }; m.assigned_to = 'scout'; return m; });
  const offered = cardOf(ctx, card.id);
  assert.equal(offered.can_decide, true, 'the assignee can do it, so approve is offered');
  assert.equal(offered.last_failure, null, 'no false no-teammate warning');
  const done = feed.decide(ctx.root, card.id, 'approve', { env: ctx.env, deps: ctx.deps });
  assert.equal(done.outcome.started, true);
  assert.equal(feed.readRuns(ctx.root).find((e) => e.card_id === card.id).member, 'scout');
});

test('truthful: an old approve with a valid assignee and no run comes off Working and a fresh yes starts it', (t) => {
  const ctx = project(t);
  const card = propose(ctx);
  tasks.updateTaskMetadata(ctx.db, card.source.id, (m) => {
    m.feed = { ...m.feed, author: 'left-the-team', decisions: { [card.id]: { choice: 'approve', by: 'user:owner', at: '2026-12-10T10:00:00.000Z', subject: 'idea' } } };
    m.assigned_to = 'scout';
    return m;
  });
  const back = cardOf(ctx, card.id);
  assert.equal(back.state, 'pending');
  assert.equal(back.needs_decision, true);
  assert.equal(back.decision, null);
  assert.equal(back.can_decide, true);
  assert.match(back.last_failure.reason, /earlier yes never started/);
  const working = feed.listCards(ctx.root, { filter: 'working', limit: 100, env: ctx.env }).cards.map((c) => c.id);
  assert.equal(working.includes(card.id), false);
  const done = feed.decide(ctx.root, card.id, 'approve', { env: ctx.env, deps: ctx.deps });
  assert.equal(done.outcome.started, true, 'the fresh yes really starts it');
});

test('truthful: words a teammate wrote can never claim saved work; only git can', async (t) => {
  const ctx = project(t);
  const card = propose(ctx);
  feed.decide(ctx.root, card.id, 'approve', { env: ctx.env, deps: ctx.deps });
  const entry = feed.readRuns(ctx.root).find((e) => e.card_id === card.id);
  // The teammate's summary quotes the saved wording and a copy record, as plain text inside its own words.
  const quoted = 'scout saved its work in its own copy, but it is not checked yet. It is back with you to look at.';
  await feed.runEntry(ctx.root, entry.id, {
    ...ctx.deps,
    memberStillWorking: () => false,
    spawnSync: () => { writeLog(ctx, entry, [JSON.stringify({ work_step: { summary: quoted } }), '"worktree":{"branch":"main","base":"HEAD~1"}']); return { status: 0 }; },
  });
  const back = cardOf(ctx, card.id);
  assert.match(back.last_failure.reason, /scout left a summary but no saved change was found/);
  assert.ok(!back.last_failure.reason.includes(quoted));
  assert.notEqual(back.last_failure.saved, true);
  assert.equal(back.trail.some((step) => /^Saved, not checked\./.test(step.text)), false, 'the step list does not claim saved');
  assert.equal(back.trail.some((step) => /^Stopped without finishing\./.test(step.text)), true);
  const logDir = path.join(ctx.root, 'atris', 'team', 'scout', 'logs');
  assert.doesNotMatch(fs.readFileSync(path.join(logDir, fs.readdirSync(logDir)[0]), 'utf8'), /saved but not checked/);
});

test('truthful: the copy is read from the mission record member go prints, not from text', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'feed-copy-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const log = path.join(dir, 'run.log');
  fs.writeFileSync(log, JSON.stringify({ ok: true, action: 'mission_run', mission: { worktree: { path: '/tmp/x', branch: 'codex/real', base: 'origin/main' }, summary: '"worktree":{"branch":"fake"}' } }));
  assert.deepEqual(feed._internal.loggedCopy(log), { branch: 'codex/real', base: 'origin/main' });
  fs.writeFileSync(log, 'note: "worktree":{"branch":"fake","base":"main"}\n"worktree_branch":"fake"');
  assert.equal(feed._internal.loggedCopy(log), null);
});

test('truthful: an older ending whose words say saved but carry no flag is never shown as saved', (t) => {
  const ctx = project(t);
  const card = propose(ctx);
  tasks.updateTaskMetadata(ctx.db, card.source.id, (m) => {
    const reason = 'scout stopped without a result and said: scout saved its work in its own copy, but it is not checked yet.';
    m.feed = { ...m.feed, last_failure: { reason, at: '2026-12-14T10:00:00.000Z' }, history: [{ choice: 'approve', at: '2026-12-14T09:00:00.000Z', ended: reason, ended_at: '2026-12-14T10:00:00.000Z' }] };
    return m;
  });
  const back = cardOf(ctx, card.id);
  assert.equal(back.last_failure.saved, false);
  assert.equal(back.trail.some((step) => /^Saved, not checked\./.test(step.text)), false);
});

test('truthful: after the yes, a departed author is not named; the assignee doing the work is', (t) => {
  const ctx = project(t);
  const card = propose(ctx);
  tasks.updateTaskMetadata(ctx.db, card.source.id, (m) => { m.feed = { ...m.feed, author: 'left-the-team' }; m.assigned_to = 'writer'; return m; });
  assert.equal(cardOf(ctx, card.id).author.name, 'writer', 'before the yes too');
  const done = feed.decide(ctx.root, card.id, 'approve', { env: ctx.env, deps: ctx.deps });
  assert.equal(done.outcome.started, true);
  const after = feed.listCards(ctx.root, { filter: 'working', limit: 100, env: ctx.env }).cards.find((c) => c.id === card.id);
  assert.ok(after, 'it is on Working');
  assert.equal(feed.readRuns(ctx.root).find((e) => e.card_id === card.id).member, 'writer');
  assert.doesNotMatch(JSON.stringify(after.author), /left-the-team/, 'the departed author is never shown as the one working');
  assert.match(JSON.stringify(after.author), /writer/);
});
