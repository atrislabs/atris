const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { autolandMemberRun, requeueDroppedAutolands } = require('../lib/member-autoland');
const taskDb = require('../lib/task-db');

// A member's job closes itself once its own pull request merges. These run
// the real sweep against a real git origin and a real job database; only gh
// is faked.

function git(args, cwd) {
  const res = spawnSync('git', args, { cwd, encoding: 'utf8' });
  assert.equal(res.status, 0, `git ${args.join(' ')}: ${res.stderr}`);
  return res.stdout.trim();
}

function writeFakeGh(bin, log, config) {
  fs.writeFileSync(path.join(bin, 'gh'), [
    '#!/usr/bin/env node',
    "const fs = require('fs');",
    `fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(process.argv.slice(2)) + '\\n');`,
    `const cfg = JSON.parse(fs.readFileSync(${JSON.stringify(config)}, 'utf8'));`,
    "const [a, b] = process.argv.slice(2);",
    "const n = process.argv[4];",
    `if (a === 'pr' && b === 'view' && process.argv.at(-1).includes('reviewDecision') && !process.argv.at(-1).includes('statusCheckRollup')) { console.log(JSON.stringify(require(${JSON.stringify(require.resolve('./helpers/landing-pr'))})())); process.exit(0); }`,
    "if (a === 'pr' && b === 'view') { const v = (cfg.views && cfg.views[n]) || cfg.view; if (!v) process.exit(1); console.log(JSON.stringify(v)); }",
    "if (a === 'api' && b === 'graphql') console.log(JSON.stringify({ data: { repository: { pullRequest: { ...cfg.view, isInMergeQueue: false, timelineItems: { nodes: [] } } } } }));",
    "if (a === 'pr' && b === 'list') console.log(JSON.stringify(cfg.list || []));",
    "if (a === 'pr' && b === 'create') console.log(cfg.createUrl || 'https://github.com/acme/repo/pull/7');",
  ].join('\n'), { mode: 0o755 });
}

const BRANCH = 'codex/member-work';

function fixture() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-close-on-merge-'));
  const origin = path.join(base, 'origin.git');
  const main = path.join(base, 'main');
  git(['init', '--bare', '-b', 'master', origin], base);
  git(['init', '-b', 'master', main], base);
  git(['config', 'user.email', 'test@example.com'], main);
  git(['config', 'user.name', 'Test'], main);
  fs.writeFileSync(path.join(main, 'README.md'), '# fixture\n');
  fs.writeFileSync(path.join(main, '.gitignore'), '.atris/\natris/runs/\natris/logs/\n');
  git(['add', '.'], main);
  git(['commit', '-qm', 'init'], main);
  git(['remote', 'add', 'origin', origin], main);
  git(['push', '-q', 'origin', 'master'], main);
  fs.mkdirSync(path.join(main, '.atris', 'policy'), { recursive: true });
  fs.writeFileSync(path.join(main, '.atris', 'policy', 'autoland.json'), '{"enabled":true}');
  const worktree = path.join(base, 'wt');
  git(['worktree', 'add', '-q', '-b', BRANCH, worktree, 'master'], main);
  fs.writeFileSync(path.join(worktree, 'work.txt'), 'done\n');
  git(['add', '.'], worktree);
  git(['commit', '-qm', 'member work'], worktree);
  const pushed = git(['rev-parse', 'HEAD'], worktree);

  const bin = path.join(base, 'bin');
  fs.mkdirSync(bin);
  const log = path.join(base, 'gh-calls.jsonl');
  const config = path.join(base, 'gh-config.json');
  writeFakeGh(bin, log, config);
  const db = taskDb.open(path.join(base, 'tasks.db'));
  const fx = { base, main, worktree, bin, log, config, pushed, db };
  setView(fx, {});
  return fx;
}

const queuePath = (fx) => path.join(fx.main, '.atris', 'state', 'autoland-queue.json');
const readQueue = (fx) => JSON.parse(fs.readFileSync(queuePath(fx), 'utf8')).entries;

function queue(fx, taskIds) {
  git(['push', '-q', 'origin', BRANCH], fx.worktree);
  fs.mkdirSync(path.dirname(queuePath(fx)), { recursive: true });
  fs.writeFileSync(queuePath(fx), JSON.stringify({
    schema: 'atris.autoland_queue.v1',
    entries: { [BRANCH]: { branch: BRANCH, base: 'master', number: 7, pushed: fx.pushed, requeues: 0, task_ids: taskIds } },
  }));
}

function setView(fx, overrides) {
  fs.writeFileSync(fx.config, JSON.stringify({
    view: {
      number: 7, state: 'OPEN', headRefName: BRANCH, baseRefName: 'master',
      headRefOid: fx.pushed, isCrossRepository: false, isDraft: false, labels: [], reviewDecision: '', autoMergeRequest: null, ...overrides,
    },
  }));
}

function job(fx, status = 'review', title = 'Tidy the member board') {
  return taskDb.addTask(fx.db, {
    title, workspaceRoot: fx.main, status, claimedBy: 'generalist',
  }).id;
}

const statusOf = (fx, id) => taskDb.getTask(fx.db, id).status;

// gh on PATH and the job database pointed at the fixture for the whole test.
function withFixture(fn) {
  const fx = fixture();
  const saved = { PATH: process.env.PATH, ATRIS_TASKS_DB: process.env.ATRIS_TASKS_DB };
  process.env.PATH = `${fx.bin}${path.delimiter}${saved.PATH}`;
  process.env.ATRIS_TASKS_DB = path.join(fx.base, 'tasks.db');
  try {
    return fn(fx);
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(fx.base, { recursive: true, force: true });
  }
}

test('queueing a member run remembers which jobs it finishes', () => {
  withFixture((fx) => {
    const dir = path.join(fx.worktree, 'atris', 'runs');
    fs.mkdirSync(dir, { recursive: true });
    const tree = git(['rev-parse', 'HEAD^{tree}'], fx.worktree);
    const at = new Date().toISOString();
    fs.writeFileSync(path.join(dir, `mission-m-1-${at.replace(/[:.]/g, '-')}.json`), JSON.stringify({
      schema: 'atris.mission_receipt.v1', tree_hash: 'x', clean: true, git_tree: tree, mission_id: 'm-1', at,
      result: { kind: 'mission_run_summary', tick_count: 1, ticks: [{
        status: 'ran', tick_index: 1, engine_id: 'claude', verifier_passed: true, reviewed_git_tree: tree,
        referee_result: { passed: true, mode: 'engine', engine: 'codex', output: 'VERDICT: PASS' },
      }] },
    }));
    const first = job(fx);
    const fresh = job(fx);
    assert.ok(taskDb.reviseTask(fx.db, { id: fresh, actor: 'owner', note: 'Check totals' }).revised);
    taskDb.readyTask(fx.db, { id: fresh, actor: 'generalist', proof: 'Checked totals' });
    const reclaimed = job(fx, 'claimed');
    const submitted = job(fx, 'claimed');
    const out = autolandMemberRun({
      mission: {
        id: 'm-1', objective: 'Tidy the member board so finished work reads plainly',
        runner: 'claude', lane: 'workspace', metadata: {}, task_ids: [first],
        verifier_result: { passed: true }, worktree: { branch: BRANCH },
        last_tick_at: '2000-01-01T00:00:00.000Z', last_tick_status: 'ran', last_tick_index: 1,
      },
      cwd: fx.worktree,
      closeTaskIds: [fresh, reclaimed, submitted],
    });
    assert.equal(out.auto_merge, true, out.line);
    assert.deepEqual(readQueue(fx)[BRANCH].task_ids, [first, fresh, reclaimed, submitted]);
    assert.deepEqual(readQueue(fx)[BRANCH].close_only_ids, [fresh, reclaimed, submitted]);
    assert.ok(taskDb.reviseTask(fx.db, { id: first, actor: 'owner', note: 'Count returns' }).revised);
    taskDb.readyTask(fx.db, { id: first, actor: 'generalist', proof: 'Counted returns' });
    assert.equal(statusOf(fx, first), 'review');
    assert.ok(taskDb.releaseTask(fx.db, { id: reclaimed, actor: 'generalist', reason: 'next attempt' }).released);
    taskDb.claimTask(fx.db, { id: reclaimed, claimedBy: 'generalist' });
    assert.equal(statusOf(fx, reclaimed), 'claimed');
    taskDb.readyTask(fx.db, { id: submitted, actor: 'generalist', proof: 'Ready for merge' });
    assert.equal(statusOf(fx, submitted), 'review');
    setView(fx, { state: 'MERGED', mergedAt: new Date().toISOString() });
    for (const dryRun of [true, false]) {
      const result = requeueDroppedAutolands({ cwd: fx.main, dryRun }).results[0];
      assert.deepEqual(result.closed, [fresh, submitted]);
      assert.deepEqual(result.held, [first, reclaimed]);
      assert.equal(statusOf(fx, first), 'review');
      assert.equal(statusOf(fx, reclaimed), 'claimed');
    }
    assert.equal(statusOf(fx, submitted), 'done');
  });
});

test('a job taken off the list rides to the merge line without gating it', () => {
  withFixture((fx) => {
    const dir = path.join(fx.worktree, 'atris', 'runs');
    fs.mkdirSync(dir, { recursive: true });
    const tree = git(['rev-parse', 'HEAD^{tree}'], fx.worktree);
    const at = new Date().toISOString();
    fs.writeFileSync(path.join(dir, `mission-m-2-${at.replace(/[:.]/g, '-')}.json`), JSON.stringify({
      schema: 'atris.mission_receipt.v1', tree_hash: 'x', clean: true, git_tree: tree, mission_id: 'm-2', at,
      result: { kind: 'mission_run_summary', tick_count: 1, ticks: [{
        status: 'ran', tick_index: 1, engine_id: 'claude', verifier_passed: true, reviewed_git_tree: tree,
        referee_result: { passed: true, mode: 'engine', engine: 'codex', output: 'VERDICT: PASS' },
      }] },
    }));
    // The mission was started from the job's text, so it links no tasks.
    // The job was sent back once; the rework must still land.
    const out = autolandMemberRun({
      mission: {
        id: 'm-2', objective: 'Tidy the member board so finished work reads plainly',
        runner: 'claude', lane: 'workspace', metadata: {},
        verifier_result: { passed: true }, worktree: { branch: BRANCH },
        last_tick_at: '2000-01-01T00:00:00.000Z', last_tick_status: 'ran', last_tick_index: 1,
      },
      cwd: fx.worktree,
      closeTaskIds: ['pulled-job', ' ', 7],
      loadTask: (id) => ({ id, title: 'Tidy the member board', status: 'claimed', metadata: { approval_status: 'revise' } }),
    });
    assert.equal(out.auto_merge, true, out.line);
    assert.deepEqual(readQueue(fx)[BRANCH].task_ids, ['pulled-job']);
  });
});

test('its own change merged: the job closes with no approval and leaves the merge line', () => {
  withFixture((fx) => {
    const a = job(fx, 'review');
    const b = job(fx, 'claimed');
    queue(fx, [a, b]);
    setView(fx, { state: 'MERGED', mergedAt: new Date().toISOString() });
    const out = requeueDroppedAutolands({ cwd: fx.main });
    assert.equal(out.closed, 2, out.line);
    assert.equal(statusOf(fx, a), 'done');
    assert.equal(statusOf(fx, b), 'done');
    assert.match(out.results[0].line, /merged; closed its 2 jobs/);
    assert.match(out.line, /2 finished jobs closed after merging/);
    assert.deepEqual(readQueue(fx), {});
    const event = fx.db.prepare("SELECT actor, payload FROM task_events WHERE task_id = ? AND event_type = 'completed'").get(a);
    assert.equal(event.actor, 'autoland');
    assert.equal(JSON.parse(event.payload).auto_accepted, true);
  });
});

test('merged with someone else\'s push on top: the job stays open for a person', () => {
  withFixture((fx) => {
    const a = job(fx);
    queue(fx, [a]);
    setView(fx, { state: 'MERGED', headRefOid: 'f'.repeat(40) });
    const out = requeueDroppedAutolands({ cwd: fx.main });
    assert.equal(out.closed, 0);
    assert.equal(statusOf(fx, a), 'review');
    assert.match(out.results[0].line, /its job is left for you/);
  });
});

test('still waiting to merge, or closed without merging: the job is not touched', () => {
  for (const view of [{ autoMergeRequest: { enabledAt: 'now' } }, { state: 'CLOSED' }]) {
    withFixture((fx) => {
      const a = job(fx);
      queue(fx, [a]);
      setView(fx, view);
      const out = requeueDroppedAutolands({ cwd: fx.main });
      assert.equal(out.closed, 0);
      assert.equal(statusOf(fx, a), 'review');
    });
  }
});

test('a job a person held while the change waited is not closed by the merge', () => {
  withFixture((fx) => {
    const held = job(fx, 'review');
    const free = job(fx, 'review');
    taskDb.tagTask(fx.db, { id: held, actor: 'keshav', add: ['needs-human'] });
    // Proof prose that names a protected word is not a hold.
    fx.db.prepare('UPDATE tasks SET metadata = ? WHERE id = ?')
      .run(JSON.stringify({ latest_agent_proof: 'confirmed no invoice text changed' }), free);
    queue(fx, [held, free]);
    setView(fx, { state: 'MERGED', mergedAt: new Date().toISOString() });
    const out = requeueDroppedAutolands({ cwd: fx.main });
    assert.equal(out.closed, 1, out.line);
    assert.equal(statusOf(fx, held), 'review');
    assert.equal(statusOf(fx, free), 'done');
  });
});

test('a hold the job picker honors also keeps the job open at merge', () => {
  withFixture((fx) => {
    const held = job(fx, 'review');
    const hashed = job(fx, 'review');
    const lane = job(fx, 'review');
    fx.db.prepare('UPDATE tasks SET metadata = ? WHERE id = ?').run(JSON.stringify({ tag: 'needs-human' }), held);
    fx.db.prepare('UPDATE tasks SET metadata = ? WHERE id = ?').run(JSON.stringify({ tag: '#needs-human' }), hashed);
    fx.db.prepare('UPDATE tasks SET metadata = ? WHERE id = ?').run(JSON.stringify({ body: 'Rotate the stripe refund webhook secret' }), lane);
    queue(fx, [held, hashed, lane]);
    setView(fx, { state: 'MERGED', mergedAt: new Date().toISOString() });
    const out = requeueDroppedAutolands({ cwd: fx.main });
    assert.equal(out.closed, 0, out.line);
    for (const id of [held, hashed, lane]) assert.equal(statusOf(fx, id), 'review');
  });
});

test('member wrap-up reports a job the merge already closed as done', () => {
  withFixture((fx) => {
    const { memberGoFinishTask } = require('../commands/member');
    const id = job(fx, 'claimed');
    taskDb.doneTask(fx.db, { id, actor: 'autoland', allowReview: true, autoAccepted: true, action: 'merged', proof: 'merged' });
    const result = { started: true, mission_id: 'm-3', mission: { status: 'complete', verifier_result: { passed: true } } };
    const out = memberGoFinishTask('generalist', taskDb.getTask(fx.db, id), result);
    assert.equal(out.outcome, 'done');
    assert.equal(statusOf(fx, id), 'done');
  });
});

test('a job already closed, or one that is missing, is not counted twice', () => {
  withFixture((fx) => {
    const done = job(fx, 'done');
    queue(fx, [done, 'no-such-job']);
    setView(fx, { state: 'MERGED', mergedAt: new Date().toISOString() });
    const out = requeueDroppedAutolands({ cwd: fx.main });
    assert.equal(out.closed, 0);
    assert.equal(out.results[0].line, 'pull request #7 (codex/member-work): merged');
    assert.deepEqual(readQueue(fx), {});
  });
});

// The main branch takes a different work.txt, so the member's change clashes.
function clashOnMaster(fx) {
  fs.writeFileSync(path.join(fx.main, 'work.txt'), 'someone else\n');
  git(['add', '.'], fx.main);
  git(['commit', '-qm', 'other work'], fx.main);
  git(['push', '-q', 'origin', 'master'], fx.main);
}

test('a change that clashes with the main branch sends its job back on the list', () => {
  withFixture((fx) => {
    const a = job(fx, 'review');
    queue(fx, [a]);
    clashOnMaster(fx);
    const out = requeueDroppedAutolands({ cwd: fx.main });
    assert.equal(out.results[0].state, 'clash', out.line);
    assert.match(out.results[0].line, /clashes with the main branch in work\.txt; its job went back on the list$/);
    const row = taskDb.getTask(fx.db, a);
    assert.equal(row.status, 'open');
    assert.equal(row.claimed_by, null);
    assert.equal(row.metadata.clash_restarts, 1);
    assert.match(row.metadata.reopen_reason, /pull request #7 could not merge: .*work\.txt; start again/);
    assert.deepEqual(readQueue(fx), {});
  });
});

test('a clash leaves held jobs, jobs not in review, and twice-restarted jobs for a person', () => {
  withFixture((fx) => {
    const held = job(fx, 'review');
    taskDb.tagTask(fx.db, { id: held, actor: 'keshav', add: ['needs-human'] });
    const claimed = job(fx, 'claimed');
    const tired = job(fx, 'review');
    fx.db.prepare('UPDATE tasks SET metadata = ? WHERE id = ?').run(JSON.stringify({ clash_restarts: 2 }), tired);
    queue(fx, [held, claimed, tired, 'no-such-job']);
    clashOnMaster(fx);
    const out = requeueDroppedAutolands({ cwd: fx.main });
    assert.equal(out.results[0].state, 'clash', out.line);
    assert.match(out.results[0].line, /; left for you$/);
    assert.equal(statusOf(fx, held), 'review');
    assert.equal(statusOf(fx, claimed), 'claimed');
    assert.equal(statusOf(fx, tired), 'review');
  });
});

const ghCalls = (fx) => fs.readFileSync(fx.log, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));

// The job's redo merges as pull request #8 while the clashing #7 still sits open.
function redoMerges(fx, id, oldView) {
  // The replacement run claims the reopened job before queuing its change.
  taskDb.claimTask(fx.db, { id, claimedBy: 'generalist' });
  const task_attempts = { [id]: taskDb.latestClaim(fx.db, id).event_id };
  fs.writeFileSync(queuePath(fx), JSON.stringify({
    schema: 'atris.autoland_queue.v1',
    entries: { [BRANCH]: { branch: BRANCH, base: 'master', number: 8, pushed: fx.pushed, requeues: 0, task_ids: [id], task_attempts } },
  }));
  const merged = { number: 8, state: 'MERGED', mergedAt: new Date().toISOString(), headRefName: BRANCH, baseRefName: 'master', headRefOid: fx.pushed, isCrossRepository: false };
  fs.writeFileSync(fx.config, JSON.stringify({ views: { 8: merged, 7: oldView } }));
  return requeueDroppedAutolands({ cwd: fx.main });
}

test('the clashing change closes itself once its job\'s redo merges', () => {
  withFixture((fx) => {
    const a = job(fx, 'review');
    queue(fx, [a]);
    clashOnMaster(fx);
    requeueDroppedAutolands({ cwd: fx.main });
    assert.deepEqual(taskDb.getTask(fx.db, a).metadata.replaced_pull_requests, [{ number: 7, pushed: fx.pushed }]);
    const out = redoMerges(fx, a, { state: 'OPEN', headRefOid: fx.pushed });
    assert.equal(statusOf(fx, a), 'done', out.line);
    assert.deepEqual(out.results[0].replaced, [7]);
    assert.match(out.results[0].line, /merged; closed its job; closed the clashing change it replaced \(#7\)$/);
    const close = ghCalls(fx).find((args) => args[0] === 'pr' && args[1] === 'close');
    assert.deepEqual(close.slice(0, 3), ['pr', 'close', '7']);
    assert.match(close[4], /Replaced by #8, which merged/);
  });
});

test('a clashing change someone else pushed to, or already closed, stays as it is', () => {
  for (const oldView of [{ state: 'OPEN', headRefOid: 'f'.repeat(40) }, { state: 'CLOSED', headRefOid: null }]) {
    withFixture((fx) => {
      const a = job(fx, 'review');
      queue(fx, [a]);
      clashOnMaster(fx);
      requeueDroppedAutolands({ cwd: fx.main });
      const out = redoMerges(fx, a, oldView);
      assert.equal(statusOf(fx, a), 'done', out.line);
      assert.deepEqual(out.results[0].replaced, []);
      assert.equal(ghCalls(fx).some((args) => args[1] === 'close'), false);
    });
  }
});

// 2026-10-15: the team loop swept for the last time at 07:03 UTC. The
// builder's change #1319 merged at its own commit at 07:05, and its job
// (01M4Z4YVHB) sat in review for a week while 46 mission runs came and went.
// A finished mission run now looks at the merge line too.
const MERGED_1319 = '2026-10-15T07:05:48Z';
const AFTER_1319 = Date.parse('2026-10-15T07:20:00Z');

function builderJob(fx) {
  return taskDb.addTask(fx.db, {
    title: 'next step toward: Members work for hours without a person stepping in.',
    workspaceRoot: fx.main, status: 'review', claimedBy: 'builder',
  }).id;
}

test('a mission run closes a member job whose own change merged while the team loop was down', () => {
  withFixture((fx) => {
    const { sweepAfterMissionRun } = require('../lib/member-autoland');
    const id = builderJob(fx);
    queue(fx, [id]);
    setView(fx, { state: 'MERGED', mergedAt: MERGED_1319 });
    const out = sweepAfterMissionRun({ cwd: fx.worktree, now: AFTER_1319 });
    assert.equal(out.closed, 1, out && out.line);
    assert.equal(statusOf(fx, id), 'done');
    assert.deepEqual(readQueue(fx), {});
  });
});

test('back-to-back mission runs read GitHub once per five minutes', () => {
  withFixture((fx) => {
    const { sweepAfterMissionRun } = require('../lib/member-autoland');
    queue(fx, [builderJob(fx)]);
    sweepAfterMissionRun({ cwd: fx.main, now: AFTER_1319 });
    const reads = () => fs.readFileSync(fx.log, 'utf8').trim().split('\n').length;
    const first = reads();
    assert.equal(sweepAfterMissionRun({ cwd: fx.main, now: AFTER_1319 + 60 * 1000 }).results.length, 0);
    assert.equal(reads(), first);
  });
});

test('a mission run with nothing in the merge line, or self-landing off, never calls GitHub', () => {
  withFixture((fx) => {
    const { sweepAfterMissionRun } = require('../lib/member-autoland');
    assert.equal(sweepAfterMissionRun({ cwd: fx.main, now: AFTER_1319 }), null);
    queue(fx, [builderJob(fx)]);
    fs.writeFileSync(path.join(fx.main, '.atris', 'policy', 'autoland.json'), '{"enabled":false}');
    assert.equal(sweepAfterMissionRun({ cwd: fx.main, now: AFTER_1319 }), null);
    assert.equal(fs.existsSync(fx.log), false);
  });
});

// The owner's rule (2026-10-22): merged work closes, whatever its age. A
// merge more than a day old closes as "merged earlier", which the weekly
// board does not count, so last week's work is never this week's landing.
test('a merge more than a day old closes its job without counting it as this week\'s landing', () => {
  withFixture((fx) => {
    const id = builderJob(fx);
    queue(fx, [id]);
    setView(fx, { state: 'MERGED', mergedAt: MERGED_1319 });
    const out = requeueDroppedAutolands({ cwd: fx.main, now: Date.parse('2026-10-22T09:00:00Z') });
    assert.equal(out.closed, 1, out.line);
    assert.equal(statusOf(fx, id), 'done');
    const completed = taskDb.listTaskEvents(fx.db, { taskId: id }).filter((e) => e.event_type === 'completed');
    assert.equal(completed[completed.length - 1].payload.action, 'merged_earlier');
    assert.match(out.results[0].line, /merged over a day ago/);
    assert.deepEqual(readQueue(fx), {});
  });
});

test('the dry run reads the merge line and changes nothing', () => {
  withFixture((fx) => {
    const id = builderJob(fx);
    queue(fx, [id]);
    setView(fx, { state: 'MERGED', mergedAt: MERGED_1319 });
    const before = fs.readFileSync(queuePath(fx), 'utf8');
    const out = requeueDroppedAutolands({ cwd: fx.main, now: Date.parse('2026-10-22T09:00:00Z'), dryRun: true });
    assert.deepEqual(out.results[0].closed, [id]);
    assert.equal(statusOf(fx, id), 'review');
    assert.equal(fs.readFileSync(queuePath(fx), 'utf8'), before);
  });
});

// Codex review, 2026-10-22: a mission that queues its change while the sweep
// is reading GitHub must not be dropped when the sweep saves the list.
test('a change queued while the sweep runs stays on the list', () => {
  withFixture((fx) => {
    const id = builderJob(fx);
    queue(fx, [id]);
    setView(fx, { state: 'MERGED', mergedAt: MERGED_1319 });
    const late = { branch: 'codex/late', base: 'master', number: 8, pushed: 'b'.repeat(40), requeues: 0, task_ids: ['late-job'] };
    const out = requeueDroppedAutolands({
      cwd: fx.main,
      now: AFTER_1319,
      closeTask: () => {
        const file = JSON.parse(fs.readFileSync(queuePath(fx), 'utf8'));
        file.entries[late.branch] = late;
        fs.writeFileSync(queuePath(fx), JSON.stringify(file));
        return { updated: true };
      },
    });
    assert.equal(out.closed, 1, out.line);
    assert.deepEqual(readQueue(fx), { [late.branch]: late });
  });
});

test('a mission run keeps its own timer, so the team loop still gets its turn right after', () => {
  withFixture((fx) => {
    const { sweepAfterMissionRun } = require('../lib/member-autoland');
    const { memberMaintenance } = require('../lib/member-up');
    queue(fx, [builderJob(fx)]);
    sweepAfterMissionRun({ cwd: fx.main, now: AFTER_1319 });
    const state = path.join(fx.main, '.atris', 'state');
    assert.equal(fs.existsSync(path.join(state, 'member-up-maintenance.json')), false);
    let loopRan = false;
    memberMaintenance({ cwd: fx.main, now: AFTER_1319 + 1000, requeueDropped: () => { loopRan = true; return { results: [] }; } });
    assert.equal(loopRan, true);
    assert.equal(fs.existsSync(path.join(state, 'member-up-maintenance.lock')), false);
  });
});

// While the team loop is up it closes merged jobs itself, along with its code
// refresh and two-hour warning; a mission run stays out of its way. A loop
// that died leaves its file behind (2026-10-15), which must not count.
test('a live team loop does the closing itself; a dead one left behind does not stop the mission run', () => {
  withFixture((fx) => {
    const { sweepAfterMissionRun } = require('../lib/member-autoland');
    const id = builderJob(fx);
    queue(fx, [id]);
    setView(fx, { state: 'MERGED', mergedAt: MERGED_1319 });
    const upFile = path.join(fx.main, '.atris', 'state', 'member-up.json');
    fs.writeFileSync(upFile, JSON.stringify({ pid: process.pid, started_at: '2026-10-15T06:41:53.787Z' }));
    assert.equal(sweepAfterMissionRun({ cwd: fx.main, now: AFTER_1319 }), null);
    assert.equal(statusOf(fx, id), 'review');
    assert.equal(fs.existsSync(fx.log), false);
    const dead = spawnSync(process.execPath, ['-e', ''], { encoding: 'utf8' });
    fs.writeFileSync(upFile, JSON.stringify({ pid: dead.pid, started_at: '2026-10-15T06:41:53.787Z' }));
    assert.equal(sweepAfterMissionRun({ cwd: fx.main, now: AFTER_1319 }).closed, 1);
    assert.equal(statusOf(fx, id), 'done');
  });
});

test('a merged commit only closes its job on the queued pull request and target', () => {
  withFixture(fx => {
    const id = job(fx);
    const now = Date.now();
    for (const patch of [
      { baseRefName: 'preview' }, { headRefName: 'unrelated' }, { isCrossRepository: true },
      { number: 8 }, { state: null }, { isCrossRepository: null }, { headRefOid: null }, { mergedAt: null }, { mergedAt: 'invalid' }, { mergedAt: '0' }, { mergedAt: '2026-02-30T00:00:00Z' },
      { mergedAt: new Date(now + 86400000).toISOString() }, { baseRefName: null },
    ]) {
      queue(fx, [id]);
      setView(fx, { state: 'MERGED', mergedAt: new Date(now).toISOString(), ...patch });
      const out = requeueDroppedAutolands({ cwd: fx.main, now });
      assert.equal(out.closed, 0, JSON.stringify(patch));
      assert.equal(statusOf(fx, id), 'review');
      assert.ok(!out.results[0].own);
      const moved = patch.baseRefName === 'preview' || patch.headRefName === 'unrelated' || patch.isCrossRepository === true;
      assert.equal(out.results[0].state, moved ? 'moved' : 'unreadable');
      assert.equal(Boolean(readQueue(fx)[BRANCH]), !moved);
    }
  });
});

test('an older merge cannot override changes requested while the pull request waited', () => {
  withFixture(fx => {
    const id = job(fx);
    queue(fx, [id]);
    assert.ok(taskDb.reviseTask(fx.db, { id, actor: 'owner', note: 'Count returns' }).revised);
    setView(fx, { state: 'MERGED', mergedAt: new Date().toISOString() });
    for (const dryRun of [true, false]) {
      const out = requeueDroppedAutolands({ cwd: fx.main, dryRun });
      assert.equal(out.closed, 0);
      assert.match(out.results[0].line, /left open/);
      assert.equal(statusOf(fx, id), 'claimed');
      assert.equal(taskDb.getTask(fx.db, id).metadata.approval_status, 'revise');
    }
  });
});

test('a previous attempt cannot reopen a later submission on a clash or close it with an unstamped merge', () => {
  for (const clash of [true, false]) withFixture(fx => {
    const id = job(fx);
    queue(fx, [id]);
    assert.ok(taskDb.reviseTask(fx.db, { id, actor: 'owner', note: 'Count returns' }).revised);
    taskDb.readyTask(fx.db, { id, actor: 'generalist', proof: 'New count' });
    if (clash) clashOnMaster(fx);
    else setView(fx, { state: 'MERGED', mergedAt: new Date().toISOString() });
    for (const dryRun of clash ? [false] : [true, false]) {
      const result = requeueDroppedAutolands({ cwd: fx.main, dryRun }).results[0];
      assert.deepEqual(clash ? result.sent_back : result.closed, []);
      assert.equal(statusOf(fx, id), 'review');
    }
  });
});

test('a queued merge waits until its business is selected again', () => {
  withFixture((fx) => {
    const id = job(fx);
    const file = path.join(fx.main, '.atris', 'business.json');
    taskDb.updateTaskMetadata(fx.db, id, meta => ({ ...meta, business_id: 'bakery' }));
    queue(fx, [id]);
    setView(fx, { state: 'MERGED', mergedAt: new Date().toISOString() });
    fs.writeFileSync(file, '{"business_id":"cafe"}');
    requeueDroppedAutolands({ cwd: fx.main });
    assert.equal(statusOf(fx, id), 'review');
    assert.ok(readQueue(fx)[BRANCH]);
    assert.ok(!fs.existsSync(fx.log));
    fs.writeFileSync(file, '{"business_id":"bakery"}');
    requeueDroppedAutolands({ cwd: fx.main });
    assert.equal(statusOf(fx, id), 'done');
  });
});

test('switching workspace while reading a queued PR preserves the job and the queue', () => {
  withFixture((fx) => {
    const id = job(fx);
    queue(fx, [id]);
    setView(fx, { state: 'MERGED', mergedAt: new Date().toISOString() });
    const file = path.join(fx.main, '.atris', 'business.json');
    fs.writeFileSync(file, '{"business_id":"bakery","workspace_id":"shop"}');
    fs.appendFileSync(path.join(fx.bin, 'gh'),
      `\nfs.writeFileSync(${JSON.stringify(file)}, '{"business_id":"bakery","workspace_id":"office"}');\n`);
    for (const dryRun of [true, false]) {
      fs.writeFileSync(file, '{"business_id":"bakery","workspace_id":"shop"}');
      const out = requeueDroppedAutolands({ cwd: fx.main, dryRun });
      assert.equal(fs.readFileSync(file, 'utf8').includes('office'), true);
      assert.deepEqual(out.results, []);
      assert.equal(statusOf(fx, id), 'review');
      assert.ok(readQueue(fx)[BRANCH]);
    }
  });
});

for (const change of ['revision', 'new submission', 'hold', 'missing job']) {
  test('a dropped PR waits after a linked task changes: ' + change, () => {
    withFixture(fx => {
      const id = job(fx);
      queue(fx, [job(fx), id]);
      git(['commit', '--allow-empty', '-qm', 'main moved'], fx.main);
      git(['push', '-q', 'origin', 'master'], fx.main);
      if (change === 'missing job') {
        queue(fx, ['unavailable']);
      } else if (change === 'hold') {
        taskDb.tagTask(fx.db, { id, actor: 'owner', add: ['needs-human'] });
      } else {
        assert.ok(taskDb.reviseTask(fx.db, { id, actor: 'owner', note: 'Count returns' }).revised);
        if (change === 'new submission') taskDb.readyTask(fx.db, { id, actor: 'generalist', proof: 'New count' });
      }
      for (const dryRun of [false, true]) {
        const out = requeueDroppedAutolands({ cwd: fx.main, dryRun });
        assert.equal(out.results[0].state, 'waiting', out.results[0].line);
        assert.match(out.results[0].line, /linked task/);
        assert.equal(git(['ls-remote', 'origin', 'refs/heads/' + BRANCH], fx.main).split('\t')[0], fx.pushed);
        assert.equal(readQueue(fx)[BRANCH].requeues, 0);
        assert.doesNotMatch(fs.readFileSync(fx.log, 'utf8'), /"merge"|"rerun"/);
      }
    });
  });
}

const { collectShippedBrief, renderShippedBrief } = require('../lib/shipped-brief');

function completion(fx, id) {
  const event = fx.db.prepare("SELECT payload FROM task_events WHERE task_id = ? AND event_type = 'completed' ORDER BY version DESC LIMIT 1").get(id);
  return event && JSON.parse(event.payload);
}

test('the exact reviewed merge survives queue cleanup, with no review credit for extra jobs', () => {
  withFixture(fx => {
    const dir = path.join(fx.worktree, 'atris', 'runs');
    fs.mkdirSync(dir, { recursive: true });
    const tree = git(['rev-parse', 'HEAD^{tree}'], fx.worktree);
    const at = new Date().toISOString();
    const receipt = JSON.stringify({
      clean: true, git_tree: tree, mission_id: 'm-7', at,
      result: { kind: 'mission_run_summary', tick_count: 1, ticks: [{
        status: 'ran', tick_index: 1, engine_id: 'claude', verifier_passed: true, reviewed_git_tree: tree,
        referee_result: { passed: true, mode: 'engine', engine: 'codex', output: 'VERDICT: PASS\nPrivate notes' },
      }] },
    });
    fs.writeFileSync(path.join(dir, 'mission-m-7-' + at.replace(/[:.]/g, '-') + '.json'), receipt);
    const id = job(fx);
    const extra = job(fx, 'review', 'Reconcile returns');
    const out = autolandMemberRun({
      mission: {
        id: 'm-7', objective: 'Tidy the member board so finished work reads plainly',
        runner: 'claude', lane: 'workspace', metadata: {}, task_ids: [id],
        verifier_result: { passed: true }, worktree: { branch: BRANCH },
        last_tick_at: at, last_tick_status: 'ran', last_tick_index: 1,
      }, cwd: fx.worktree, closeTaskIds: [extra],
    });
    assert.equal(out.auto_merge, true, out.line);
    assert.doesNotMatch(JSON.stringify(readQueue(fx)), /Private notes/);
    const mergedAt = new Date().toISOString();
    setView(fx, { state: 'MERGED', mergedAt });
    requeueDroppedAutolands({ cwd: fx.main, dryRun: true });
    assert.equal(completion(fx, id), undefined);
    assert.equal(requeueDroppedAutolands({ cwd: fx.main }).closed, 2);
    assert.deepEqual(readQueue(fx), {});
    const event = completion(fx, id);
    assert.equal(event.landed_at, mergedAt);
    assert.equal(event.autoland.head, fx.pushed);
    assert.equal(event.autoland.review.receipt_sha256, require('node:crypto').createHash('sha256').update(receipt).digest('hex'));
    assert.equal(event.autoland.review.tree, tree);
    assert.equal(completion(fx, extra).autoland.review, undefined);
    assert.doesNotMatch(JSON.stringify(event), /Private notes/);
    const local = () => collectShippedBrief(fx.main, { gitLog: [], distinctRefs: true });
    const item = local().landed.find(row => row.undo_ref === id);
    assert.equal(item.when, mergedAt);
    assert.match(item.merge_note, /#7.*Anthropic.*OpenAI/);
    assert.match(renderShippedBrief(local()), /#7.*Anthropic.*OpenAI/);
    assert.doesNotMatch(JSON.stringify(local()), /receipt_sha256|Private notes/);
    const check = () => collectShippedBrief(fx.main, { gitLog: [], checkReceipts: true });
    fs.mkdirSync(path.join(fx.main, 'atris'), { recursive: true });
    const runCheck = () => require('node:child_process').spawnSync(process.execPath, [
      path.resolve(__dirname, '../bin/atris.js'), 'element', 'shipped', '--check-receipts', '--json',
    ], { cwd: fx.main, encoding: 'utf8', env: { ...process.env, ATRIS_SKIP_UPDATE_CHECK: '1' } });
    const matching = runCheck();
    assert.equal(matching.status, 0, matching.stderr);
    assert.deepEqual(JSON.parse(matching.stdout).receipt_check, check().receipt_check);
    assert.equal(check().ok, true);
    assert.deepEqual(check().receipt_check.items, [{ number: 7, head: fx.pushed, status: 'matched' }]);
    assert.match(renderShippedBrief(check()), /1 of 1.*receipt/i);
    assert.doesNotMatch(JSON.stringify(check()), /Private notes|receipt_sha256|mission-m-7|worktree_hash/);
    assert.equal(local().receipt_check, undefined);
    assert.equal(collectShippedBrief(fx.main, { checkReceipts: true, forPublication: true }).receipt_check, undefined);
    const file = path.join(dir, fs.readdirSync(dir).find(name => name.startsWith('mission-m-7-')));
    fs.writeFileSync(file, receipt + '\n');
    assert.equal(check().ok, false);
    assert.equal(check().receipt_check.items[0].status, 'changed');
    const changed = runCheck();
    assert.equal(changed.status, 1);
    assert.deepEqual(JSON.parse(changed.stdout).receipt_check, check().receipt_check);
    fs.unlinkSync(file);
    assert.equal(check().receipt_check.items[0].status, 'unavailable');
    const other = path.join(fx.base, 'other.json');
    fs.writeFileSync(other, receipt);
    fs.symlinkSync(other, file);
    assert.equal(check().receipt_check.items[0].status, 'unavailable');
    fs.unlinkSync(file);
    fs.linkSync(other, file);
    assert.equal(check().receipt_check.items[0].status, 'unavailable');
    fs.unlinkSync(file);
    fs.writeFileSync(file, receipt);
    assert.equal(check().ok, true);
    const { checkMergeReceipts } = require('../lib/merge-receipts');
    const original = event.autoland;
    const wrong = { ...original, review: { ...original.review, tree: 'c'.repeat(40) } };
    assert.deepEqual(checkMergeReceipts(fx.main, [original, wrong]).items.map(i => i.status), ['changed']);
    assert.equal(checkMergeReceipts(fx.main, [original, original]).matched, 1);
    const later = Date.parse(mergedAt) + 25 * 3600000;
    assert.deepEqual(collectShippedBrief(fx.main, { now: later, checkReceipts: true }).receipt_check.items, []);
    assert.doesNotMatch(JSON.stringify(collectShippedBrief(fx.main, { forPublication: true })), /merge_note/);
    taskDb.reopenTask(fx.db, { id, actor: 'owner', reason: 'New details' });
    taskDb.doneTask(fx.db, { id, actor: 'owner' });
    assert.equal(local().landed.find(row => row.undo_ref === id).merge_note, undefined);
  });
});

test('a late sweep does not show an old automatic merge as new local activity', () => {
  withFixture(fx => {
    const id = job(fx);
    const newer = job(fx, 'claimed', 'Latest invoice');
    taskDb.doneTask(fx.db, { id: newer, actor: 'generalist' });
    queue(fx, [id]);
    const mergedAt = new Date(Date.now() - 48 * 3600000).toISOString();
    setView(fx, { state: 'MERGED', mergedAt });
    assert.equal(requeueDroppedAutolands({ cwd: fx.main }).closed, 1);
    assert.deepEqual(collectShippedBrief(fx.main, { gitLog: [] }).landed.map(row => row.undo_ref), [newer]);
    const tasks = [id, newer].map(key => taskDb.getTask(fx.db, key));
    const last = require('../lib/task-landing').lastChanges(tasks, fx.db, () => null);
    assert.deepEqual([...last.values()].map(row => row.id), [newer]);
    const item = collectShippedBrief(fx.main, { hours: 72, gitLog: [] }).landed[1];
    assert.equal(item.when, mergedAt);
    assert.match(item.merge_note, /#7.*review unavailable/);
  });
});

test('review details never transfer to a catch-up, another PR, or an invalid review', () => {
  const { mergeEvidence } = require('../lib/task-landing');
  const head = 'b'.repeat(40);
  const review = {
    workers: ['anthropic'], reviewers: ['openai'], number: 7, head,
    receipt_sha256: 'c'.repeat(64), tree: 'd'.repeat(40), reviewed_at: '2026-11-09T10:03:00Z',
  };
  const record = { number: 7, head, merged_at: '2026-11-09T10:10:00Z' };
  assert.deepEqual(mergeEvidence({ ...record, review: { ...review, private: 'note' } }), { ...record, review });
  for (const patch of [
    { head: 'f'.repeat(40) }, { number: 8 }, { workers: ['openai'] }, { reviewers: ['unrecognized'] },
    { workers: [] }, { reviewers: null }, { reviewed_at: '2026-11-09T10:11:00Z' }, { receipt_sha256: 'bad' },
  ]) {
    assert.deepEqual(mergeEvidence({ ...record, review: { ...review, ...patch } }), record);
  }
});
