'use strict';

// These are real local approvals, task records, logs and commits. Only the member process is a stand-in.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const tasks = require('../lib/task-db');
const feed = require('../lib/feed-core');
const work = require('../lib/feed-work');
const { project } = require('./helpers/feed-project');

function proposal(t) {
  const { root, db, env, deps } = project(t);
  const { card } = feed.proposeCard(root, { as: 'scout', title: 'Choose whether tabs reopen', why: 'Tabs come back on restart', env });
  const link = { member: 'scout', task_id: card.source.id, card_id: card.id, state: 'started' };
  return {
    root, db, deps, card,
    approve: () => feed.decide(root, card.id, 'approve', { env, deps }),
    read: () => feed.readCard(root, card.id, { env }),
    linked: () => work.viewOf(root, [link])[0],
    working: () => feed.listCards(root, { filter: 'working', env }).cards.find((c) => c.id === card.id),
    update: (fn) => tasks.updateTaskMetadata(db, card.source.id, fn),
  };
}

for (const mode of ['change', 'failed check', 'timeout', 'reverted', 'empty', 'no step', 'unchanged', 'quoted', 'missing base']) {
  test('work returned for a decision reflects this run and its actual files: ' + mode, async (t) => {
    const p = proposal(t);
    const git = (...args) => execFileSync('git', ['-c', 'user.name=Scout', '-c', 'user.email=test@example.invalid', ...args], { cwd: p.root });
    const commit = (text) => {
      fs.writeFileSync(path.join(p.root, 'tabs.txt'), text);
      git('add', 'tabs.txt');
      git('commit', '-q', '-m', 'Let people choose whether tabs reopen');
    };
    git('init', '-q', '-b', 'main');
    git('commit', '-q', '--allow-empty', '-m', 'Start');
    git('checkout', '-q', '-b', 'scout/tabs');
    if (mode === 'no step' || mode === 'unchanged') commit('old');
    p.approve();
    const entry = feed.readRuns(p.root).find((e) => e.card_id === p.card.id);
    const spawnSync = () => {
      const worktree = { branch: 'scout/tabs', base: mode === 'missing base' ? 'missing' : 'main' };
      const work_step = { ran: mode !== 'no step', summary: 'I saved the change.' };
      if (mode === 'empty') git('commit', '-q', '--allow-empty', '-m', 'Nothing changed');
      else if (mode !== 'unchanged') commit('new');
      if (mode === 'reverted') git('revert', '--no-edit', 'HEAD');
      const result = mode === 'quoted' ? { work_step, text: JSON.stringify({ worktree }) } : { mission: { worktree }, work_step };
      if (mode === 'failed check') {
        result.work_step.reason = 'tick-ok';
        result.task = { outcome: 'released', reason: 'the check did not pass' };
      }
      fs.mkdirSync(path.dirname(path.join(p.root, entry.log)), { recursive: true });
      fs.writeFileSync(path.join(p.root, entry.log), mode === 'timeout' ? '' : JSON.stringify(result));
      return mode === 'timeout' ? { status: null, error: { code: 'ETIMEDOUT' } } : { status: 0 };
    };
    await feed.runEntry(p.root, entry.id, { ...p.deps, memberStillWorking: () => false, spawnSync });
    const back = p.read();
    const saved = mode === 'change' || mode === 'failed check';
    if (mode === 'timeout') assert.match(back.last_failure.reason, /stopped after/);
    if (['missing base', 'timeout', 'no step', 'quoted'].includes(mode)) assert.match(back.last_failure.reason, /could not verify/);
    assert.ok(back.needs_decision);
    assert.equal(back.last_failure.saved, saved);
    assert.equal(back.trail.some((s) => /saved a change in its own copy/.test(s.text)), saved);
    if (saved) {
      assert.match(back.last_failure.reason, /Let people choose/);
      assert.match(back.last_failure.reason, mode === 'change' ? /needs review/ : /the check did not pass/);
      assert.equal(p.linked().status, 'needs_you');
      assert.equal(p.linked().message, back.last_failure.reason);
    } else assert.doesNotMatch(back.last_failure.reason, /I saved/);
  });
}

test('missing teammate, declined retry, new assignee and repeated clicks preserve one real decision', (t) => {
  const p = proposal(t);
  p.approve();
  assert.ok(p.working());
  fs.unlinkSync(feed._internal.runsFile(p.root));
  assert.ok(!p.read().needs_decision, 'a click cannot repeat while its launch is in progress');
  const earlier = { task_id: p.card.source.id, status: 'failed', queued_at: new Date(Date.now() - 600_000).toISOString() };
  fs.writeFileSync(feed._internal.runsFile(p.root), JSON.stringify({ entries: [earlier] }));
  p.update((m) => {
    m.feed.decisions[p.card.id].at = new Date(Date.now() - 120_000).toISOString();
    return m;
  });
  const events = () => p.db.prepare("SELECT * FROM task_events WHERE task_id = ? AND event_type = 'feed_decision'").all(p.card.source.id);
  const original = events();
  assert.equal(original.length, 1);
  fs.renameSync(path.join(p.root, 'atris/team/scout'), path.join(p.root, 'away'));
  const missing = p.read();
  assert.ok(missing.needs_decision && !missing.can_decide);
  assert.match(missing.cannot_decide_reason, /No teammate/);
  assert.equal(p.working(), undefined);
  assert.equal(p.linked().status, 'needs_you');
  assert.throws(p.approve, /No teammate/);
  assert.deepEqual(events(), original, 'refusing a retry must not erase the original decision');
  p.update((m) => ({ ...m, assigned_to: 'writer' }));
  assert.match(p.read().last_failure.reason, /earlier yes never started/);
  assert.equal(p.read().author.name, 'writer');
  assert.ok(p.approve().outcome.started);
  assert.ok(p.approve().replayed);
  assert.equal(p.working().author.name, 'writer');
  assert.deepEqual(feed.readRuns(p.root).filter((r) => r.card_id === p.card.id).map((r) => r.member), ['writer']);
  assert.equal(events().length, 1);
});

test('legacy records with no proof flag never mark the card or any step as saved', (t) => {
  const p = proposal(t);
  const reason = 'scout saved its work in its own copy, but it is not checked yet.';
  const at = new Date().toISOString();
  p.update((m) => {
    m.feed.last_failure = { reason, at };
    m.feed.history = [{ choice: 'approve', at, ended: reason, ended_at: at }];
    return m;
  });
  assert.equal(p.read().last_failure.saved, false);
  assert.match(p.read().trail.at(-1).text, /^Stopped without finishing/);
});
