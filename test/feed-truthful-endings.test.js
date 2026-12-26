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
    root, db, deps, card, env,
    approve: () => feed.decide(root, card.id, 'approve', { env, deps }),
    read: () => feed.readCard(root, card.id, { env }),
    linked: () => work.viewOf(root, [link])[0],
    working: () => feed.listCards(root, { filter: 'working', env }).cards.find((c) => c.id === card.id),
    update: (fn) => tasks.updateTaskMetadata(db, card.source.id, fn),
  };
}

for (const mode of ['change', 'failed check', 'timeout', 'reverted', 'empty', 'no step', 'unchanged', 'quoted', 'missing base', 'merge', 'new branch', 'new edit', 'rebase', 'amend', 'resumed']) {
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
    const retry = mode === 'new branch' || mode === 'new edit';
    if (retry || ['no step', 'unchanged', 'merge', 'rebase', 'amend', 'resumed'].includes(mode)) commit('old');
    if (retry || mode === 'merge' || mode === 'rebase') {
      git('checkout', '-q', 'main');
      fs.writeFileSync(path.join(p.root, 'other.txt'), 'base changed');
      git('add', 'other.txt');
      git('commit', '-q', '-m', 'Another project change');
      git('checkout', '-q', 'scout/tabs');
    }
    p.approve();
    const entry = feed.readRuns(p.root).find((e) => e.card_id === p.card.id);
    const spawnSync = () => {
      const worktree = { branch: 'scout/tabs', base: mode === 'missing base' ? 'missing' : 'main' };
      const work_step = { ran: mode !== 'no step', summary: 'I saved the change.' };
      if (retry) {
        worktree.branch = 'scout/tabs-again';
        git('checkout', '-q', '-b', worktree.branch);
      }
      if (mode === 'empty') git('commit', '-q', '--allow-empty', '-m', 'Nothing changed');
      else if (retry || mode === 'merge') {
        git('merge', '-q', '--no-edit', 'main');
        if (mode === 'new edit') commit('a change after the merge');
      }
      else if (mode === 'rebase') git('rebase', '-q', 'main');
      else if (mode === 'amend') git('commit', '-q', '--amend', '-m', 'Rename earlier change');
      else if (mode === 'resumed') commit(require('node:crypto').randomBytes(2 ** 20 + 1));
      else if (mode !== 'unchanged') commit('new');
      if (mode === 'reverted') git('revert', '--no-edit', 'HEAD');
      const result = mode === 'quoted' ? { work_step, text: JSON.stringify({ worktree }) } : { mission: { worktree }, work_step };
      if (mode === 'failed check') {
        result.work_step.reason = 'tick-ok';
        result.check_failed = true;
      }
      if (mode === 'no step') {
        result.mission.verifier_result = { passed: false };
        result.work_step.reason = 'rate-limited';
      }
      fs.mkdirSync(path.dirname(path.join(p.root, entry.log)), { recursive: true });
      fs.writeFileSync(path.join(p.root, entry.log), mode === 'timeout' ? '' : JSON.stringify(result));
      return mode === 'timeout' ? { status: null, error: { code: 'ETIMEDOUT' } } : { status: 0 };
    };
    await feed.runEntry(p.root, entry.id, { ...p.deps, memberStillWorking: () => false, spawnSync });
    const back = p.read();
    const saved = ['change', 'failed check', 'resumed', 'new edit'].includes(mode);
    if (mode === 'timeout') assert.match(back.last_failure.reason, /stopped after/);
    if (mode === 'no step') assert.match(back.last_failure.reason, /model was busy/);
    if (['missing base', 'timeout', 'no step', 'quoted'].includes(mode)) assert.match(back.last_failure.reason, /could not verify/);
    else if (!saved) assert.match(back.last_failure.reason, /found no new change/);
    assert.ok(back.needs_decision);
    assert.equal(back.last_failure.saved, saved);
    assert.equal(back.trail.some((s) => /saved a change in its own copy/.test(s.text)), saved);
    if (saved) {
      assert.match(back.last_failure.reason, /Let people choose/);
      assert.match(back.last_failure.reason, mode === 'failed check' ? /check did not pass/ : /stopped before finishing/);
      assert.equal(p.linked().status, 'needs_you');
      assert.equal(p.linked().message, back.last_failure.reason);
      if (mode === 'failed check') {
        const { walk } = require('../lib/element-walk');
        const first = await walk(p.root, 'start', [], { 'no-bg': true }, p);
        assert.match(first.card.spoken, /check did not pass.*try again/);
        assert.ok(require('../commands/decision-feed').textCard(back).includes(back.last_failure.reason));
      }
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
  assert.equal(feed.decisionNote(missing), missing.cannot_decide_reason);
  assert.doesNotMatch(require('../lib/element-walk').formatSpokenCard(missing), /a decision is needed|try again/);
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

test('a new assignee invalidates the decision still open in the inspector', async (t) => {
  const p = proposal(t);
  const inspector = await require('../lib/element-inspect').startInspector(p.root, { port: 0, env: p.env, deps: p.deps });
  t.after(inspector.close);
  const { cards, room_key } = await (await fetch(inspector.url + '/api/state')).json();
  const card = cards.find(c => c.id === p.card.id);
  fs.renameSync(path.join(p.root, 'atris/team/scout'), path.join(p.root, 'away'));
  p.update(m => ({ ...m, assigned_to: 'writer' }));
  assert.equal(p.read().author.name, 'writer');
  const result = await fetch(inspector.url + '/api/decide', {
    method: 'POST', headers: { Origin: inspector.url, 'Content-Type': 'application/json' },
    body: JSON.stringify({ room_key, card_id: p.card.id, kind: 'yes', review_key: card.review_key }),
  });
  assert.equal(result.status, 409);
  assert.match((await result.json()).error.message, /card changed/);
  assert.ok(p.read().needs_decision);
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
