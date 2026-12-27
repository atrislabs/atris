'use strict';

// `atris task ready --work-root <copy>` lets a builder name the copy it built in,
// so the job records that copy's commit instead of the main folder's commit.

const test = require('./helpers/test-part').splitTests('1/8');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { scrubAgentEnv } = require('./helpers/agent-env');

const cliPath = path.resolve(__dirname, '../bin/atris.js');
const ESC = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const RESULT = 'Anyone can now see the saved result is correct because the file was fixed.';
const PROOF = 'Verifier passed: the saved file was read back after the change and matches the expected text.';

function makeProject(t, { claim = true, oldCopy } = {}) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'atris-ready-work-root-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const root = path.join(dir, 'repo');
  const copy = path.join(dir, 'copy');
  fs.mkdirSync(path.join(root, 'atris'), { recursive: true });
  const env = {
    ...scrubAgentEnv(),
    ATRIS_TASKS_DB: path.join(dir, 'tasks.db'),
    ATRIS_SKIP_UPDATE_CHECK: '1',
    ATRIS_NO_INTERACTIVE: '1',
    ATRIS_NONINTERACTIVE: '1',
  };
  delete env.ATRIS_WORK_ROOT;
  function git(args, cwd = root) {
    const result = spawnSync('git', args, { cwd, env, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  }
  function atris(args, extraEnv = {}, cwd = root) {
    const childEnv = { ...env, ...extraEnv };
    // A check run under this test would join the outer test runner and exit 0 without running.
    if (args.includes('--verify')) delete childEnv.NODE_TEST_CONTEXT;
    const result = spawnSync(process.execPath, [cliPath, ...args], { cwd, env: childEnv, encoding: 'utf8', timeout: 20000 });
    assert.ifError(result.error);
    return result;
  }
  git(['init', '-q', '-b', 'main']);
  git(['config', 'user.name', 'work root test']);
  git(['config', 'user.email', 'workroot@example.test']);
  git(['config', 'commit.gpgsign', 'false']);
  git(['config', 'core.hooksPath', '/dev/null']);
  fs.writeFileSync(path.join(root, '.gitignore'), 'atris/\n.atris/\n');
  fs.writeFileSync(path.join(root, 'result.txt'), 'before');
  if (oldCopy) fs.writeFileSync(path.join(root, 'note.md'), oldCopy);
  // Two checks that read result.txt: the main folder says "before" and the copy says "after".
  const checkFor = (word) => `require('node:test')('result says ${word}', () => require('node:assert/strict').equal(require('node:fs').readFileSync('result.txt', 'utf8'), '${word}'));\n`;
  fs.writeFileSync(path.join(root, 'before.test.cjs'), checkFor('before'));
  fs.writeFileSync(path.join(root, 'after.test.cjs'), checkFor('after'));
  git(['add', '.']);
  git(['commit', '-q', '-m', 'base']);
  git(['worktree', 'add', '-q', '-b', 'worker', copy]);
  fs.writeFileSync(path.join(copy, 'result.txt'), 'after');
  git(['add', '.'], copy);
  git(['commit', '-q', '-m', 'built in the copy'], copy);
  const added = atris(['task', 'add', 'Fix result.txt. Done: the saved result is correct. Check: read result.txt back.', '--tag', 'cli']);
  assert.equal(added.status, 0, added.stderr);
  const listed = atris(['task', 'list', '--json']);
  assert.equal(listed.status, 0, listed.stderr);
  const id = JSON.parse(listed.stdout).tasks[0].id;
  if (claim) {
    const claimed = atris(['task', 'claim', id, '--as', 'builder']);
    assert.equal(claimed.status, 0, claimed.stderr);
  }
  const show = () => {
    const shown = atris(['task', 'show', id, '--json']);
    assert.equal(shown.status, 0, shown.stderr);
    return JSON.parse(shown.stdout);
  };
  const ready = (extra = [], extraEnv = {}) => atris(['task', 'ready', id, '--as', 'builder', '--result', RESULT, '--proof', PROOF, ...extra], extraEnv);
  // Another copy of the project with a commit of its own.
  const addCopy = (name) => {
    const other = path.join(dir, name);
    git(['worktree', 'add', '-q', '-b', name, other]);
    fs.writeFileSync(path.join(other, 'result.txt'), `after ${name}`);
    git(['add', '.'], other);
    git(['commit', '-q', '-m', `built in ${name}`], other);
    return other;
  };
  const receipt = (verify, extra = [], extraEnv = {}) => atris(['task', 'receipt', id, '--verify', verify, '--json', ...extra], extraEnv);
  return { dir, root, copy, git, show, ready, receipt, addCopy, atris };
}

function mergedNote(t, added, { changedMain = false } = {}) {
  const p = makeProject(t, { oldCopy: 'old\u2014copy\n' });
  fs.appendFileSync(path.join(p.copy, 'note.md'), added);
  p.git(['commit', '-qam', 'change one line'], p.copy);
  if (changedMain) {
    fs.appendFileSync(path.join(p.root, '.gitignore'), 'local/\n');
    p.git(['commit', '-qam', 'another project update']);
  }
  p.git(['merge', '--no-ff', '-qm', 'reviewed', 'worker']);
  const merge = p.git(['rev-parse', 'HEAD']);
  p.git(['commit', '-qm', 'next task', '--allow-empty']);
  const submit = (commit = merge, files = 'note.md,result.txt') =>
    p.ready(['--work-root', p.copy, '--merge-commit', commit, '--files', files, '--json']);
  return { ...p, submit };
}

test('a verified merge lets the worker hand in clean changes beside inherited findings', (t) => {
  const p = mergedNote(t, 'clear update\n');
  const unrelated = p.submit(p.git(['rev-parse', 'HEAD']));
  assert.equal(JSON.parse(unrelated.stdout).reason, 'slop_gate');
  const incomplete = p.submit(undefined, 'note.md,before.test.cjs');
  assert.equal(JSON.parse(incomplete.stdout).reason, 'slop_gate');
  const full = 'result.txt,'.repeat(48) + 'note.md';
  const ready = p.submit(undefined, full);
  assert.equal(ready.status, 0, ready.stdout + ready.stderr);
  const task = p.show();
  const trace = task.events.find(e => e.payload?.result_trace).payload;
  assert.equal(trace.submitted_files, full);
  assert.match(trace.result_trace.files, /\.\.\.$/);
  delete trace.submitted_files; // Before the complete list was saved.
  const gate = require('../lib/auto-accept-certified').candidatePolicyGate;
  const check = files => gate({ ...task, workspace_root: p.copy, submitted_files: files });
  assert.equal(check('note.md').reason, 'slop_gate');
  assert.equal(check(full).ok, true);
  assert.equal(p.submit().status, 0);
});

test('a merged tree different from the worker copy keeps the full review', (t) => {
  const p = mergedNote(t, 'clear update\n', { changedMain: true });
  assert.equal(JSON.parse(p.submit().stdout).reason, 'slop_gate');
});

test('a merged change still blocks new findings and falls back to the whole file for a dirty copy', (t) => {
  const p = mergedNote(t, 'new\u2014copy\n');
  assert.deepEqual(JSON.parse(p.submit().stdout).findings.map(f => f.line), [2]);
  fs.appendFileSync(path.join(p.copy, 'result.txt'), 'extra');
  assert.deepEqual(JSON.parse(p.submit().stdout).findings.map(f => f.line), [1, 2]);
});

test('--work-root records the commit of the copy the builder built in', (t) => {
  const p = makeProject(t);
  const mainHead = p.git(['rev-parse', 'HEAD']);
  const copyHead = p.git(['rev-parse', 'HEAD'], p.copy);
  assert.notEqual(copyHead, mainHead);
  const ready = p.ready(['--work-root', p.copy]);
  assert.equal(ready.status, 0, ready.stderr + ready.stdout);
  const task = p.show();
  assert.equal(task.status, 'review');
  assert.equal(task.metadata.work_commit, copyHead);
  assert.notEqual(task.metadata.work_commit, mainHead);
});

test('ATRIS_WORK_ROOT names the copy when the flag is absent', (t) => {
  const p = makeProject(t);
  const copyHead = p.git(['rev-parse', 'HEAD'], p.copy);
  const ready = p.ready([], { ATRIS_WORK_ROOT: p.copy });
  assert.equal(ready.status, 0, ready.stderr + ready.stdout);
  assert.equal(p.show().metadata.work_commit, copyHead);
});

test('without --work-root the job records the main folder commit, as before', (t) => {
  const p = makeProject(t);
  const mainHead = p.git(['rev-parse', 'HEAD']);
  const copyHead = p.git(['rev-parse', 'HEAD'], p.copy);
  assert.notEqual(copyHead, mainHead);
  const ready = p.ready();
  assert.equal(ready.status, 0, ready.stderr + ready.stdout);
  const task = p.show();
  assert.equal(task.status, 'review');
  assert.equal(task.metadata.work_commit, mainHead);
});

const submissions = [[true, 'builder'], [false, 'builder'], [true, 'teammate']];
for (const [claim, actor] of submissions) test(`a teammate branch stays in review when submitted by ${actor}, claimed = ${claim}`, t => {
  const p = makeProject(t, { claim });
  const task = p.show();
  const branch = 'codex/member-operate/builder/' + task.display_id.toLowerCase();
  p.git(['branch', '-m', branch], p.copy);
  const ready = p.atris(['task', 'ready', task.id, '--as', actor, '--result', RESULT, '--proof', PROOF], {}, p.copy);
  assert.equal(ready.status, 0, ready.stderr || ready.stdout);
  const submitted = p.show();
  assert.equal(submitted.metadata.work_commit, p.git(['rev-parse', 'HEAD'], p.copy));
  assert.equal(submitted.metadata.work_branch, branch);
  const { openPullRequestRefusal } = require('../lib/auto-accept-certified');
  assert.equal(openPullRequestRefusal(submitted, task.display_id).reason, 'member_landing_unverified');
  assert.equal(p.ready().status, 0);
  assert.equal(p.show().metadata.work_commit, submitted.metadata.work_commit, 'a second pass from main cannot relocate the submission');
});

test('--work-root pointing at a missing folder stops with a plain line and leaves the job alone', (t) => {
  const p = makeProject(t);
  const missing = path.join(p.dir, 'no-such-copy');
  const before = p.show();
  const ready = p.ready(['--work-root', missing]);
  assert.equal(ready.status, 1, ready.stderr + ready.stdout);
  assert.match(ready.stderr, new RegExp(`^work root not found: ${ESC(missing)}$`, 'm'));
  const after = p.show();
  assert.equal(after.status, 'claimed');
  assert.equal(after.claimed_by, 'builder');
  assert.equal(after.updated_at, before.updated_at);
  assert.equal(after.metadata.work_commit, undefined);
});

test('a merge hold beyond the visible review rows stays separate from second checks', t => {
  const p = makeProject(t);
  p.git(['branch', '-m', 'codex/member-operate/builder/' + p.show().display_id.toLowerCase()], p.copy);
  const held = p.ready(['--work-root', p.copy, '--verify', 'node --test after.test.cjs']);
  assert.equal(held.status, 0, held.stderr);
  const added = p.atris(['task', 'add', 'Check the saved title in the project summary', '--tag', 'cli', '--json']);
  assert.equal(added.status, 0, added.stderr);
  const { task } = JSON.parse(added.stdout);
  const ready = p.atris(['task', 'ready', task.id, '--as', 'builder', '--proof', PROOF, '--result', RESULT]);
  assert.equal(ready.status, 0, ready.stderr);
  const args = ['task', 'reviews', '--limit', '1'];
  const { queue } = JSON.parse(p.atris([...args, '--json']).stdout);
  assert.deepEqual(queue.items.map(row => row.id), [task.id]);
  assert.equal(queue.counts.landing_holds, 1);
  assert.equal(queue.counts.merge_checks, 1);
  assert.equal(queue.counts.needs_agent, 1);
  const out = p.atris(args).stdout;
  assert.match(out, /one task needs another review/);
  assert.match(out, /one task is waiting for a merge check/);
  assert.match(out, /--all/);
  assert.doesNotMatch(out, /still running|almost ready/);
});

test('a teammate branch needs a verified landing even when the worker omitted the pull request', (t) => {
  const p = makeProject(t);
  const id = p.show().display_id;
  const branch = 'codex/member-operate/builder/' + id.toLowerCase();
  p.git(['branch', '-m', branch], p.copy);
  const submit = ['--work-root', p.copy, '--verify', 'node --test after.test.cjs'];
  const ready = p.ready([...submit, '--json']);
  assert.equal(ready.status, 0, ready.stderr);
  const card = JSON.parse(ready.stdout);
  assert.equal(card.handoff.reason, 'member_landing_unverified');
  assert.match(card.handoff.next_action_detail, /--pr-url.*--pr-number/);
  assert.match(card.next_command, /^atris task show /);
  const task = p.show();
  assert.equal(task.metadata.work_branch, branch);
  assert.equal(task.review.handoff.reason, card.handoff.reason);
  const snapshot = JSON.parse(fs.readFileSync(path.join(p.root, '.atris/state/tasks.projection.json')));
  assert.equal(snapshot.tasks[0].review.handoff.reason, card.handoff.reason);
  const { queue } = JSON.parse(p.atris(['task', 'reviews', '--json']).stdout);
  assert.equal(queue.counts.certified, 0);
  assert.equal(queue.items[0].blocked_accept_reason, card.handoff.reason);
  assert.equal(queue.items[0].accept_command, null);
  assert.match(p.atris(['task', 'reviews']).stdout, /still needs a merge check/);
  const { status } = JSON.parse(p.atris(['task', 'status', '--json']).stdout);
  assert.equal(status.counts.review_certified, 0);
  assert.equal(status.review_actions.proof_boundary_blocked.first.reason, card.handoff.reason);
  const { current, page } = JSON.parse(p.atris(['task', 'current', '--review-state', 'proof-boundary-blocked', '--json']).stdout);
  assert.equal(current.review_state_counts.certified, 0);
  assert.equal(page.review.handoff.reason, card.handoff.reason);
  assert.equal(page.review.human_accept.enabled, false);
  for (const step of [['step', id], ['current-step', '--review-state', 'proof-boundary-blocked']]) {
    const stopped = p.atris(['task', ...step, '--as', 'builder', '--json']);
    assert.notEqual(stopped.status, 0);
    assert.equal(JSON.parse(stopped.stdout).reason, card.handoff.reason);
    assert.doesNotMatch(stopped.stdout, /revise the row|open\/draft\/unmerged/);
  }
  const { drain } = JSON.parse(p.atris(['task', 'review-lane-drain', '--json']).stdout);
  assert.equal(drain.reason, card.handoff.reason);
  assert.equal(drain.safe_for_agent, false);
  assert.equal(drain.proof_boundary_blocked.reason, card.handoff.reason);
  const { evaluateAutoAccept, openPullRequestRefusal } = require('../lib/auto-accept-certified');
  for (const merge_commit of ['7'.repeat(40), p.git(['rev-parse', 'HEAD']), task.metadata.work_commit]) {
    const metadata = { ...task.metadata, merge_commit, pull_request: { state: 'merged', merge_commit } };
    assert.equal(openPullRequestRefusal({ ...task, metadata }, id)?.reason, 'member_landing_unverified');
  }
  for (const state of ['closed', 'unknown']) {
    const metadata = { ...task.metadata, pull_request: { state, number: 107 } };
    assert.equal(openPullRequestRefusal({ ...task, metadata }, id).reason, 'member_landing_unverified');
  }
  for (const acceptAll of [true, false]) {
    const held = evaluateAutoAccept(task, { acceptAll });
    assert.equal(held.eligible, false);
    assert.equal(held.reason, 'member_landing_unverified');
    assert.equal(held.commit, task.metadata.work_commit);
    assert.match(held.next_action, /--pr-url.*--pr-number/);
  }
  for (const args of [['auto-accept-certified', '--all', '--dry-run'], ['sweep', '--auto-accept']]) {
    const result = p.atris(['task', ...args, '--json']);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).results[0].reason, 'member_landing_unverified', result.stdout);
  }
  assert.equal(p.show().status, 'review');
  assert.equal(p.show().metadata.pull_request, undefined);

  // Older workers recorded the original project commit. An unowned branch
  // with a similar name must never decide a task.
  const source = p.git(['rev-parse', 'HEAD']);
  const legacy = { ...task, metadata: { built_by: 'builder', start_commit: source, work_commit: source } };
  assert.equal(openPullRequestRefusal(legacy, id), null);
  p.git(['config', 'branch.' + branch + '.atris-member-operate', 'builder']);
  assert.equal(openPullRequestRefusal(legacy, id).commit, task.metadata.work_commit);
  const fromMain = { ...legacy, metadata: { ...legacy.metadata, work_branch: 'main' } };
  assert.equal(openPullRequestRefusal(fromMain, id).commit, task.metadata.work_commit);
  const override = process.env.GIT_DIR;
  try {
    process.env.GIT_DIR = path.join(p.root, 'not-this-repository');
    assert.equal(openPullRequestRefusal(fromMain, id)?.commit, task.metadata.work_commit);
  } finally {
    if (override === undefined) delete process.env.GIT_DIR;
    else process.env.GIT_DIR = override;
  }
  const moved = { ...fromMain, metadata: { ...fromMain.metadata, start_commit: '0'.repeat(40) } };
  assert.equal(openPullRequestRefusal(moved, id).commit, task.metadata.work_commit);
  const fromCopy = { ...task, workspace_root: p.copy };
  assert.equal(openPullRequestRefusal(fromCopy, id).reason, 'member_landing_unverified');
  p.git(['branch', '-m', 'local-feature']);
  assert.equal(openPullRequestRefusal(fromCopy, id).reason, 'member_mainline_unknown');
  p.git(['branch', '-m', 'main']);
  p.git(['merge', '--ff-only', branch]);
  assert.notEqual(p.show().review.handoff?.reason, 'member_landing_unverified', 'the merge lifts the hold on a fresh read');
  assert.equal(openPullRequestRefusal(legacy, id), null);
  assert.equal(openPullRequestRefusal(fromMain, id), null);
  assert.equal(openPullRequestRefusal(task, id), null);
  const url = 'https://github.com/example/project/pull/107';
  const linked = p.ready([...submit, '--pr-url', url, '--pr-number', '107']);
  assert.equal(linked.status, 0, linked.stderr);
  const waiting = p.show();
  assert.equal(openPullRequestRefusal(waiting, id).reason, 'pull_request_open');
  assert.equal(waiting.review.agent_certified, false);
  assert.equal(waiting.review.handoff.reason, 'pull_request_open');
});

test('a teammate branch still needs proof when a merge is reported, including a squash', t => {
  const p = makeProject(t);
  const { display_id } = p.show();
  const branch = 'codex/member-operate/builder/' + display_id.toLowerCase();
  p.git(['branch', '-m', branch], p.copy);
  const ready = p.ready(['--work-root', p.copy, '--merge-commit', 'd'.repeat(40)]);
  assert.equal(ready.status, 0, ready.stderr);
  assert.equal(p.show().review.handoff?.reason, 'member_landing_unverified');
  p.git(['merge', '--squash', branch]);
  p.git(['commit', '-qm', 'squashed change']);
  const task = p.show();
  task.metadata.merge_commit = p.git(['rev-parse', 'HEAD']);
  if (task.metadata.pull_request) task.metadata.pull_request.merge_commit = task.metadata.merge_commit;
  assert.equal(require('../lib/auto-accept-certified').openPullRequestRefusal(task, display_id), null);
});

test('a missing default branch blocks review until the local copy knows the actual origin branch', t => {
  const p = makeProject(t);
  const id = p.show().display_id;
  p.git(['branch', '-m', 'codex/member-operate/builder/' + id.toLowerCase()], p.copy);
  const ready = p.ready(['--work-root', p.copy, '--verify', 'node --test after.test.cjs']);
  assert.equal(ready.status, 0, ready.stderr);
  p.git(['merge', '--ff-only', p.git(['rev-parse', 'HEAD'], p.copy)]);
  const remote = path.join(p.dir, 'upstream.git');
  p.git(['clone', '--bare', '--quiet', p.root, remote]);
  p.git(['remote', 'add', 'origin', remote]);
  const review = () => p.atris(['task', 'reviews']);
  assert.match(review().stdout, /git remote set-head origin --auto/);
  assert.doesNotMatch(review().stdout, /--pr-url|waiting for a merge check|almost ready/);
  const { queue } = JSON.parse(p.atris(['task', 'reviews', '--json']).stdout);
  assert.equal(queue.counts.landing_holds, 1);
  assert.equal(queue.counts.merge_checks, 0);
  assert.equal(queue.items[0].blocked_accept_reason, 'member_origin_unknown');
  p.git(['fetch', '-q', 'origin']);
  p.git(['remote', 'set-head', 'origin', '--auto']);
  assert.equal(require('../lib/auto-accept-certified').openPullRequestRefusal(p.show(), id), null);
  const missing = p.show();
  missing.metadata.work_commit = 'b'.repeat(40);
  assert.equal(require('../lib/auto-accept-certified').openPullRequestRefusal(missing, id).reason,
    'member_commit_unavailable');
});

test('a later teammate branch needs its own merge when a finished change is sent back', t => {
  const p = makeProject(t);
  const { id, display_id } = p.show();
  p.git(['branch', '-m', 'codex/member-operate/builder/' + display_id.toLowerCase()], p.copy);
  const tasks = require('../lib/task-db');
  const db = tasks.open(path.join(p.dir, 'tasks.db'));
  t.after(() => tasks.close());
  const handIn = merge => tasks.readyTask(db, { id, actor: 'builder', proof: PROOF, workRoot: p.copy, merge });
  const merge = { number: 88, merge_commit: p.git(['rev-parse', 'HEAD'], p.copy) };
  p.git(['merge', '--ff-only', merge.merge_commit]);
  assert.ok(handIn(merge).ready);
  assert.ok(tasks.reviseTask(db, { id, actor: 'reviewer', note: 'cover one more case' }).revised);
  p.git(['commit', '--allow-empty', '-m', 'cover the extra case'], p.copy);
  assert.ok(handIn().ready);
  const changed = p.show();
  assert.ok(!changed.metadata.merge_commit && !changed.metadata.pull_request);
  assert.equal(require('../lib/auto-accept-certified').openPullRequestRefusal(changed, id)?.reason, 'member_landing_unverified');
});

test('a teammate branch needs a confirmed checkout even if git cannot list worktrees', t => {
  const p = makeProject(t);
  const task = p.show();
  const tools = path.join(p.dir, 'tools');
  fs.mkdirSync(tools);
  const env = { PATH: tools + path.delimiter + process.env.PATH };
  const ready = () => p.atris(['task', 'ready', task.id, '--as', 'builder', '--result', RESULT, '--proof', PROOF], env, p.copy);
  const git = path.join(tools, 'git');
  const refuse = pattern => fs.writeFileSync(git, '#!/bin/sh\ncase "$*" in *' + pattern + '*) exit 1;; esac\nPATH="${PATH#*:}" exec git "$@"\n', { mode: 0o755 });
  refuse('rev-parse');
  assert.notEqual(ready().status, 0);
  assert.notEqual(p.ready([], env).status, 0, 'never submit from a git checkout without its revision');
  assert.equal(p.show().status, 'claimed');
  fs.writeFileSync(git, '#!/bin/sh\ncase "$*" in *--git-common-dir*) exec sleep 2;; esac\nPATH="${PATH#*:}" exec git "$@"\n');
  assert.match(p.ready([], { ...env, ATRIS_VERIFY_TIMEOUT_MS: '75' }).stderr, /git timed out/i);
  refuse('worktree');
  assert.equal(ready().status, 0);
  assert.equal(p.show().metadata.work_commit, p.git(['rev-parse', 'HEAD'], p.copy));
});

test('a teammate branch needs a clean hand-in even when its previous commit landed', t => {
  const p = makeProject(t);
  const { id, display_id } = p.show();
  p.git(['branch', '-m', 'codex/member-operate/builder/' + display_id.toLowerCase()], p.copy);
  fs.mkdirSync(path.join(p.copy, 'sub'));
  fs.writeFileSync(path.join(p.copy, 'sub', 'check.test.cjs'), "require('node:test')('checks the sibling', () => require('node:assert/strict').equal(require('node:fs').readFileSync('../result.txt','utf8'), 'after'));\n");
  p.git(['add', 'sub/check.test.cjs'], p.copy);
  p.git(['commit', '-qm', 'test from subfolder'], p.copy);
  p.git(['merge', '--ff-only', p.git(['rev-parse', 'HEAD'], p.copy)]);
  fs.writeFileSync(path.join(p.copy, 'unsaved.js'), 'module.exports = true;');
  const submitted = p.ready(['--work-root', path.join(p.copy, 'sub'), '--verify', 'node --test check.test.cjs', '--json', '--full']);
  assert.equal(submitted.status, 0, submitted.stderr);
  const saved = JSON.parse(submitted.stdout);
  assert.equal(saved.handoff.reason, 'uncommitted_handoff');
  assert.doesNotMatch(p.atris(['task','reviews']).stdout, /waiting for a merge check|still running/);
  assert.equal(saved.agent_certified, false);
  assert.equal(saved.task.review.handoff.native_goal_status, 'needs_landing_review');
  const task = p.show();
  assert.equal(task.metadata.work_dirty, true);
  const check = require('../lib/auto-accept-certified').openPullRequestRefusal;
  assert.equal(check(task, id)?.reason, 'uncommitted_handoff');
  task.metadata.pull_request = { state: 'merged', merge_commit: task.metadata.work_commit };
  assert.equal(check(task, id)?.reason, 'uncommitted_handoff');
});

test('a check that restores local edits or moves HEAD cannot certify the final commit', t => {
  const { openPullRequestRefusal } = require('../lib/auto-accept-certified');
  for (const dirty of [true, false]) {
    const p = makeProject(t);
    if (dirty) fs.writeFileSync(path.join(p.copy, 'result.txt'), 'temporary');
    const command = dirty ? 'grep -qx temporary result.txt && git restore -- result.txt'
      : 'git commit --allow-empty -qm changed-during-check';
    const ready = p.ready(['--work-root', p.copy, '--verify', command]);
    assert.equal(ready.status, 0, ready.stderr);
    const task = p.show();
    assert.equal(p.git(['status','--porcelain'],p.copy), '');
    assert.equal(openPullRequestRefusal(task, task.display_id)?.reason, 'verification_checkout_changed');
    const pathInProof = /atris\/runs\/[^\s]+?\.json/.exec(ready.stdout)?.[0];
    const record = JSON.parse(fs.readFileSync(path.join(p.root,pathInProof)));
    assert.equal(record.result.passed,true);
    assert.equal(record.commit,null);
    assert.equal(record.checkout.before.dirty,dirty);
  }
});

test('changing into main or naming a test there cannot certify the worker checkout', t => {
  const p = makeProject(t);
  const receipt = command => {
    const result = p.receipt(command, ['--work-root', p.copy]);
    assert.equal(result.status, 0, result.stderr + result.stdout);
    return JSON.parse(fs.readFileSync(path.join(p.root, JSON.parse(result.stdout).receipt_path)));
  };
  const cross = 'cd ../repo && node --test before.test.cjs';
  assert.equal(receipt(cross).commit, null);
  assert.equal(receipt('cd ../repo && grep -qx before result.txt').commit, null);
  assert.equal(receipt('git -C ../repo diff --check').commit, null);
  assert.equal(receipt('GIT_DIR=../repo/.git GIT_WORK_TREE=../repo git diff --check').commit, null);
  assert.equal(receipt('git diff --check').commit, p.git(['rev-parse','HEAD'],p.copy));
  assert.equal(receipt(Array(9).fill('git diff --check').join(' && ')).commit, p.git(['rev-parse','HEAD'],p.copy));
  assert.equal(receipt('node --test ../repo/after.test.cjs').commit, null);
  const failed = p.receipt('node --test ../repo/before.test.cjs',['--work-root',p.copy]);
  assert.equal(failed.status,1);
  const external = JSON.parse(fs.readFileSync(path.join(p.root,JSON.parse(failed.stdout).receipt_path)));
  assert.equal(external.commit,null);
  assert.equal(external.checkout.scope,'outside');
  assert.equal(receipt('node --test after.test.cjs').commit, p.git(['rev-parse','HEAD'],p.copy));
  fs.symlinkSync('../repo/before.test.cjs',path.join(p.copy,'linked.cjs'));
  fs.symlinkSync('after.test.cjs',path.join(p.copy,'local.cjs'));
  p.git(['add','linked.cjs','local.cjs'],p.copy);
  p.git(['commit','-qm','link the two checks'],p.copy);
  assert.equal(receipt('node --check linked.cjs').commit,null);
  assert.equal(receipt('test -s linked.cjs').commit,null);
  assert.equal(receipt('node --check local.cjs').commit,p.git(['rev-parse','HEAD'],p.copy));
  const scripts = { test:'test -s result.txt', cross:'cd ../repo && test -s result.txt',
    sibling:'test -f linked.cjs', nested:'npm run cross', unsupported:'grep -q before ../repo/result.txt',
    pattern:'node --test a*.test.cjs', away:'node --test ../repo/a*.test.cjs' };
  fs.writeFileSync(path.join(p.copy,'package.json'), JSON.stringify({scripts}));
  p.git(['add','package.json'],p.copy);
  p.git(['commit','-qm','check the exact package script'],p.copy);
  assert.equal(receipt('npm test').commit,p.git(['rev-parse','HEAD'],p.copy));
  assert.equal(receipt('npm run pattern').commit,p.git(['rev-parse','HEAD'],p.copy), 'the runner saw only files saved here');
  assert.equal(receipt('npm run unsupported').checkout.scope,'unsupported');
  for (const name of ['cross','sibling','nested','unsupported','away']) assert.equal(receipt('npm run ' + name).commit,null,name);
  const ignored = 'atris/ignored.test.cjs';
  fs.mkdirSync(path.join(p.copy,'atris'),{recursive:true});
  fs.copyFileSync(path.join(p.copy,'after.test.cjs'),path.join(p.copy,ignored));
  assert.equal(receipt('node --test ' + ignored).commit,null);
  assert.equal(receipt('node --check ' + ignored).commit,null);
  assert.equal(receipt('test -s atris').commit,null, 'ignored directories cannot prove a commit');
  fs.symlinkSync('../after.test.cjs',path.join(p.copy,'atris','link'));
  assert.equal(receipt('test -s atris/link').commit,null, 'the symlink must be in the commit too');
  const ready = p.ready(['--work-root',p.copy,'--verify',cross]);
  assert.equal(ready.status, 0, ready.stderr);
  assert.equal(p.show().metadata.work_check_unbound, true);
});

test('a shell pipeline has local evidence and explains how to get an independent check', t => {
  const p = makeProject(t);
  require('../lib/autoland').writePolicy(p.root, { enabled: true, enabled_by: 'test' });
  const ready = p.ready(['--work-root',p.copy,'--verify','git show HEAD:result.txt | grep -qx after']);
  assert.equal(ready.status,0,ready.stderr);
  assert.match(ready.stdout, /look at the result yourself/);
  assert.doesNotMatch(ready.stdout, /will accept|and accepts|ready for approval/);
  const task = p.show();
  const held = require('../lib/auto-accept-certified').openPullRequestRefusal(task, task.display_id);
  assert.equal(held.reason, 'verification_command_unsupported');
  assert.match(held.next_action, /node --test/);
  assert.notEqual(p.ready(['--verify', 'node --test before.test.cjs']).status, 0);
  assert.equal(p.show().metadata.work_check_unbound, 'unsupported');
  const retry = p.ready(['--work-root', p.copy, '--verify', 'node --test after.test.cjs']);
  assert.equal(retry.status, 0, retry.stderr);
  const fresh = p.show();
  assert.equal(fresh.metadata.work_check_unbound, undefined);
  assert.equal(fresh.metadata.verify, 'node --test after.test.cjs');
  assert.equal(fresh.metadata.agent_certified, undefined);
});

test('a named test added in a worker copy cannot earn a pass from the old file in the main folder', (t) => {
  const p = makeProject(t);
  fs.appendFileSync(path.join(p.copy, 'after.test.cjs'),
    "require('node:test')('worker proof', () => require('node:assert/strict').equal(require('node:fs').readFileSync('result.txt', 'utf8'), 'after'));\n");
  p.git(['commit', '-qam', 'add the named test'], p.copy);
  const verify = "node --test --test-name-pattern='worker proof' after.test.cjs";
  const isolated = p.receipt('git show HEAD:result.txt | grep -qx after', ['--work-root', p.copy],
    { GIT_DIR:path.join(p.root,'.git'), GIT_WORK_TREE:p.root });
  assert.equal(isolated.status, 0, isolated.stderr + isolated.stdout);
  const scope = JSON.parse(fs.readFileSync(path.join(p.root, JSON.parse(isolated.stdout).receipt_path)));
  assert.equal(scope.checkout.before.head, p.git(['rev-parse','HEAD'], p.copy));
  assert.equal(scope.commit, null, 'an arbitrary pipeline cannot certify a commit');
  const hidden = JSON.parse(p.receipt(verify + ' > /dev/null', ['--work-root', p.copy]).stdout);
  assert.equal(hidden.passed, true);
  const hiddenResult = JSON.parse(fs.readFileSync(path.join(p.root, hidden.receipt_path), 'utf8')).result;
  assert.equal(hiddenResult.passed, true);
  const missedReceipt = p.receipt(verify);
  assert.equal(missedReceipt.status, 1, missedReceipt.stdout);
  const failure = JSON.parse(missedReceipt.stdout);
  assert.equal(failure.passed, false);
  assert.equal(failure.reason, 'verifier_no_tests');
  assert.match(failure.error, /no matching test/i);
  const verified = p.receipt(verify, ['--work-root', p.copy], { ATRIS_WORK_ROOT: p.root });
  assert.equal(verified.status, 0, verified.stderr);
  const artifact = JSON.parse(fs.readFileSync(path.join(p.root, JSON.parse(verified.stdout).receipt_path), 'utf8'));
  assert.equal(artifact.result.passed, true);
  assert.equal(artifact.commit, p.git(['rev-parse', 'HEAD'], p.copy));
  assert.equal(artifact.work_root, p.copy);
  assert.equal(artifact.receipt_root, p.root);
  assert.equal(p.show().status, 'claimed');
  const miss = p.ready(['--verify', verify]);
  assert.notEqual(miss.status, 0, miss.stdout);
  assert.match(miss.stderr, /no matching test/i);
  assert.equal(p.show().status, 'claimed');
  const file = /receipt: (atris\/runs\/\S+\.json)/.exec(miss.stderr);
  assert.ok(file, miss.stderr);
  const receipt = JSON.parse(fs.readFileSync(path.join(p.root, file[1]), 'utf8'));
  assert.equal(receipt.result.passed, false);
  assert.equal(receipt.result.exit, 0);
  assert.equal(receipt.result.error_code, 'NO_MATCHING_TESTS');
  const pass = p.ready(['--verify', verify], { ATRIS_WORK_ROOT: p.copy });
  assert.equal(pass.status, 0, pass.stderr + pass.stdout);
  assert.equal(p.show().metadata.work_commit, p.git(['rev-parse', 'HEAD'], p.copy));
});

test('--verify runs in the work root and a check that fails in the copy stops ready', (t) => {
  const p = makeProject(t);
  const before = p.show();
  // "result says before" holds in the main folder only. The copy says "after".
  const stopped = p.ready(['--work-root', p.copy, '--verify', 'node --test before.test.cjs']);
  assert.equal(stopped.status, 1, stopped.stderr + stopped.stdout);
  assert.match(stopped.stderr, /verifier failed/);
  const after = p.show();
  assert.equal(after.status, 'claimed');
  assert.equal(after.updated_at, before.updated_at);
  assert.equal(after.metadata.work_commit, undefined);
});

test('--verify that passes in the work root readies the job and records its commit with the receipt where a reviewer looks', (t) => {
  const p = makeProject(t);
  const copyHead = p.git(['rev-parse', 'HEAD'], p.copy);
  // "result says after" holds in the copy only. Passing proves the check ran there.
  const ready = p.ready(['--work-root', p.copy, '--verify', 'node --test after.test.cjs']);
  assert.equal(ready.status, 0, ready.stderr + ready.stdout);
  const task = p.show();
  assert.equal(task.status, 'review');
  assert.equal(task.metadata.work_commit, copyHead);
  const named = /Receipt: (atris\/runs\/\S+\.json)/.exec(ready.stdout) || /receipt (atris\/runs\/\S+\.json)/.exec(ready.stdout);
  assert.ok(named, ready.stdout);
  const receipt = JSON.parse(fs.readFileSync(path.join(p.root, named[1]), 'utf8'));
  assert.equal(receipt.result.passed, true);
  assert.equal(receipt.commit, copyHead);
  assert.equal(receipt.work_root, p.copy);
  assert.equal(receipt.receipt_root, p.root);
  assert.equal(fs.existsSync(path.join(p.copy, 'atris', 'runs')), false);
  const review = (...extra) => p.atris(['task','ready',task.id,'--as','reviewer','--result',RESULT,'--proof',PROOF,...extra]);
  const other = review('--verify','node --test before.test.cjs');
  assert.equal(other.status,1,other.stderr + other.stdout);
  assert.match(other.stderr,/submitted commit/);
  const untouched = p.show();
  assert.equal(untouched.metadata.latest_agent_proof,task.metadata.latest_agent_proof);
  assert.equal(untouched.metadata.agent_review_pass_count,task.metadata.agent_review_pass_count);
  assert.equal(untouched.metadata.verify,task.metadata.verify);
  const same = review('--work-root',p.copy,'--verify','node --test after.test.cjs');
  assert.equal(same.status,0,same.stderr);
  assert.equal(p.show().metadata.agent_review_pass_count,task.metadata.agent_review_pass_count+1);
});

test('the same check passes without --work-root, which is why the copy has to be named', (t) => {
  const p = makeProject(t);
  const mainHead = p.git(['rev-parse', 'HEAD']);
  const ready = p.ready(['--verify', 'node --test before.test.cjs']);
  assert.equal(ready.status, 0, ready.stderr + ready.stdout);
  assert.equal(p.show().metadata.work_commit, mainHead);
});

test('--work-root pointing at a folder with no git commit stops with a plain line and leaves the job alone', (t) => {
  const p = makeProject(t);
  const empty = path.join(p.dir, 'empty-folder');
  fs.mkdirSync(empty);
  const freshRepo = path.join(p.dir, 'fresh-repo');
  fs.mkdirSync(freshRepo);
  p.git(['init', '-q', '-b', 'main'], freshRepo);
  const before = p.show();
  for (const folder of [empty, freshRepo]) {
    const ready = p.ready(['--work-root', folder]);
    assert.equal(ready.status, 1, ready.stderr + ready.stdout);
    assert.match(ready.stderr, new RegExp(`^work root has no git commit: ${ESC(folder)}$`, 'm'));
  }
  const after = p.show();
  assert.equal(after.status, 'claimed');
  assert.equal(after.updated_at, before.updated_at);
  assert.equal(after.metadata.work_commit, undefined);
});

test('an empty --work-root is an error and never falls back to ATRIS_WORK_ROOT', (t) => {
  const p = makeProject(t);
  const before = p.show();
  for (const value of ['', '   ']) {
    const ready = p.ready(['--work-root', value], { ATRIS_WORK_ROOT: p.copy });
    assert.equal(ready.status, 1, ready.stderr + ready.stdout);
    assert.match(ready.stderr, /^work root is empty$/m);
  }
  // The flag with nothing after it at all is the same mistake.
  const bare = spawnSync(process.execPath, [cliPath, 'task', 'ready', before.id, '--as', 'builder', '--result', RESULT, '--proof', PROOF, '--work-root'], {
    cwd: p.root,
    env: { ...scrubAgentEnv(), ATRIS_TASKS_DB: path.join(p.dir, 'tasks.db'), ATRIS_WORK_ROOT: p.copy },
    encoding: 'utf8',
    timeout: 20000,
  });
  assert.equal(bare.status, 1, bare.stderr + bare.stdout);
  assert.match(bare.stderr, /^work root is empty$/m);
  const after = p.show();
  assert.equal(after.status, 'claimed');
  assert.equal(after.updated_at, before.updated_at);
  assert.equal(after.metadata.work_commit, undefined);
});

test('the flag wins over ATRIS_WORK_ROOT', (t) => {
  const p = makeProject(t);
  const other = p.addCopy('other-copy');
  const otherHead = p.git(['rev-parse', 'HEAD'], other);
  const copyHead = p.git(['rev-parse', 'HEAD'], p.copy);
  assert.notEqual(otherHead, copyHead);
  const ready = p.ready(['--work-root', other], { ATRIS_WORK_ROOT: p.copy });
  assert.equal(ready.status, 0, ready.stderr + ready.stdout);
  assert.equal(p.show().metadata.work_commit, otherHead);
});

test('a linked teammate checkout cannot submit to a differently linked business', t => {
  const p = makeProject(t);
  const id = p.show().id;
  for (const [root, business_id] of [[p.root, 'bakery'], [p.copy, 'cafe']]) {
    fs.mkdirSync(path.join(root, '.atris'), { recursive: true });
    fs.writeFileSync(path.join(root, '.atris/business.json'), JSON.stringify({ business_id }));
  }
  const submit = () => p.atris(['task', 'ready', id, '--as', 'builder', '--result', RESULT, '--proof', PROOF], {}, p.copy);
  assert.notEqual(submit().status, 0);
  assert.equal(p.show().status, 'claimed');
  fs.writeFileSync(path.join(p.copy, '.atris/business.json'), '{"business_id":"bakery"}');
  assert.equal(submit().status, 0);
  assert.equal(p.show().status, 'review');
});

function bindCopy(root, business_id, workspace_id = 'shop') {
  fs.mkdirSync(path.join(root, '.atris'), { recursive: true });
  fs.writeFileSync(path.join(root, '.atris/business.json'), JSON.stringify({ business_id, workspace_id }));
}

test('explicit and inherited work roots check the copy before running any command', t => {
  const p = makeProject(t);
  const marker = path.join(p.copy, 'ran');
  const cmd = 'node --test mark.test.cjs';
  fs.writeFileSync(path.join(p.copy, 'mark.test.cjs'), "require('node:test')('runs',()=>require('fs').writeFileSync('ran','yes'));");
  bindCopy(p.root, 'bakery');
  bindCopy(p.copy, 'cafe');
  const submit = () => p.ready(['--work-root', p.copy, '--verify', cmd, '--json']);
  assert.notEqual(submit().status, 0);
  assert.equal(fs.existsSync(marker), false);
  assert.equal(p.show().status, 'claimed');
  bindCopy(p.copy, 'bakery', 'office');
  assert.notEqual(p.receipt(cmd, [], { ATRIS_WORK_ROOT: p.copy }).status, 0);
  assert.equal(fs.existsSync(marker), false);
  bindCopy(p.copy, 'bakery');
  assert.equal(submit().status, 0);
  assert.equal(fs.existsSync(marker), true);
});

test('a changed work root invalidates its receipt even when the main project stays selected', t => {
  const p = makeProject(t);
  bindCopy(p.root, 'bakery');
  bindCopy(p.copy, 'bakery');
  fs.writeFileSync(path.join(p.copy, 'switch.test.cjs'), `
    require('node:test')('switch', () => {
      require('fs').writeFileSync('.atris/business.json', JSON.stringify({business_id:'cafe'}));
    });
  `);
  const r = p.receipt('node --test switch.test.cjs', ['--work-root', p.copy]);
  assert.notEqual(r.status, 0);
  const out = JSON.parse(r.stdout);
  assert.equal(out.reason, 'workspace_changed');
  assert.equal(JSON.parse(fs.readFileSync(path.join(p.root, out.receipt_path))).result.passed, false);
  assert.equal(p.show().status, 'claimed');
});

test('a standalone receipt refuses an unrelated git project before starting its tests', t => {
  const p = makeProject(t);
  const other = path.join(p.dir, 'other');
  fs.mkdirSync(other);
  p.git(['init','-q'], other);
  p.git(['-c','user.name=Test','-c','user.email=test@example.com','commit','-qm','initial','--allow-empty'], other);
  fs.writeFileSync(path.join(other, 'mark.test.cjs'), "require('node:test')('runs',()=>require('fs').writeFileSync('ran','yes'));");
  const r = p.receipt('node --test mark.test.cjs', ['--work-root', other]);
  assert.notEqual(r.status, 0);
  assert.equal(fs.existsSync(path.join(other, 'ran')), false);
});
