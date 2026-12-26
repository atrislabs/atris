'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { withTaskReadyResult } = require('./helpers/task-result');
const { hasNodeSqlite: probeNodeSqlite } = require('./helpers/node-sqlite');

const repoRoot = path.resolve(__dirname, '..');
const cliPath = path.join(repoRoot, 'bin', 'atris.js');

const hasNodeSqlite = () => probeNodeSqlite({ NODE_NO_WARNINGS: '1' });

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'atris-task-sweep-auto-accept-test-'));
}

function cleanupTempDir(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
}

function runCli(args, { cwd, env } = {}) {
  const result = spawnSync(process.execPath, [cliPath, ...withTaskReadyResult(args)], {
    cwd,
    encoding: 'utf8',
    timeout: 30000,
    env: {
      ...process.env,
      ATRIS_SKIP_UPDATE_CHECK: '1',
      ...(env || {}),
    },
  });
  if (result.error) throw result.error;
  return result;
}

function writeReceipt(dir, name, result) {
  const rel = path.join('atris', 'runs', name);
  fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  fs.writeFileSync(path.join(dir, rel), JSON.stringify({
    schema: 'atris.mission_receipt.v1',
    mission_id: `mission-${name.replace(/\.json$/, '')}`,
    result,
  }, null, 2) + '\n', 'utf8');
  return rel;
}

function verifiedProof(receiptRel) {
  return `${'context '.repeat(35)}Verifier receipt ${receiptRel} shows the verify passed. Checks: receipt ${receiptRel}; node --check test/task-sweep-auto-accept.test.js passed.`;
}

function setupReadyTask(dir, env, { title, tag = 'test', proof }) {
  const created = runCli(['task', 'new', title, '--tag', tag, '--json'], { cwd: dir, env });
  assert.equal(created.status, 0, created.stderr);
  const task = JSON.parse(created.stdout).task;
  assert.equal(runCli(['task', 'claim', task.display_id, '--as', 'codex'], { cwd: dir, env }).status, 0);
  const ready = runCli([
    'task', 'ready', task.display_id,
    '--proof', proof,
    '--happened', `Anyone reviewing ${title} can see the rendered result at a glance, so checks finish faster.`,
    '--checked', 'I checked the receipt verifier state before Review.',
    '--tested', 'I inspected the receipt JSON and the named verifier.',
    '--result', 'Operators can read the rendered result on one page, so reviews go faster than scrolling raw output.',
    '--as', 'codex',
    '--json',
  ], { cwd: dir, env });
  assert.equal(ready.status, 0, ready.stderr);
  return task;
}

function setupLegacyNamedProofTask(dir, env, { title, tag = 'test', proof }) {
  const created = runCli(['task', 'new', title, '--tag', tag, '--json'], { cwd: dir, env });
  assert.equal(created.status, 0, created.stderr);
  const task = JSON.parse(created.stdout).task;
  assert.equal(runCli(['task', 'claim', task.display_id, '--as', 'codex'], { cwd: dir, env }).status, 0);
  const taskDb = require('../lib/task-db');
  const db = taskDb.open(env.ATRIS_TASKS_DB);
  const ready = taskDb.readyTask(db, { id: task.id, actor: 'codex', proof });
  assert.equal(ready.ready, true, ready.reason);
  assert.equal(runCli(['task', 'show', task.display_id, '--json'], { cwd: dir, env }).status, 0);
  return task;
}

test('task sweep --auto-accept accepts verified non-protected review tasks with event flags', () => {
  if (!hasNodeSqlite()) return;
  const dir = makeTempDir();
  const env = {
    ATRIS_TASKS_DB: path.join(dir, 'tasks.db'),
    NODE_NO_WARNINGS: '1',
    ATRIS_AGENT_PROOF_ONLY: '0',
  };
  try {
    fs.mkdirSync(path.join(dir, 'atris'), { recursive: true });
    const receiptRel = writeReceipt(dir, 'sweep-pass-receipt.json', {
      verifier_result: { passed: true },
    });
    const task = setupReadyTask(dir, env, {
      title: 'Ship production approval flow',
      tag: 'agent',
      proof: verifiedProof(receiptRel),
    });

    const sweep = runCli(['task', 'sweep', '--auto-accept'], { cwd: dir, env });
    assert.equal(sweep.status, 0, sweep.stderr);
    assert.match(sweep.stdout, /TASK SWEEP AUTO-ACCEPT: 1 accepted \/ 1 scanned \/ 0 skipped/);
    assert.match(sweep.stdout, new RegExp(`ACCEPTED ${task.display_id}: Anyone reviewing Ship production approval flow`));
    assert.match(sweep.stdout, /proved by atris\/runs\/sweep-pass-receipt\.json verifier_passed=true/);

    const accepted = JSON.parse(runCli(['task', 'show', task.display_id, '--json'], { cwd: dir, env }).stdout);
    assert.equal(accepted.status, 'done');
    assert.equal(accepted.review.approval_status, 'accepted');
    assert.equal(accepted.metadata.auto_accept_policy, 'sweep_auto_accept_verified');

    const events = JSON.parse(runCli(['task', 'events', task.display_id, '--json'], { cwd: dir, env }).stdout).events;
    const completed = events.find((event) => event.event_type === 'completed');
    const reviewed = events.find((event) => event.event_type === 'reviewed');
    assert.equal(completed.payload.auto_accepted, true);
    assert.equal(reviewed.payload.auto_accepted, true);
  } finally {
    cleanupTempDir(dir);
  }
});

test('task sweep --auto-accept skips protected-lane review tasks', () => {
  if (!hasNodeSqlite()) return;
  const dir = makeTempDir();
  const env = {
    ATRIS_TASKS_DB: path.join(dir, 'tasks.db'),
    NODE_NO_WARNINGS: '1',
    ATRIS_AGENT_PROOF_ONLY: '0',
  };
  try {
    fs.mkdirSync(path.join(dir, 'atris'), { recursive: true });
    const receiptRel = writeReceipt(dir, 'sweep-deploy-receipt.json', {
      tick: { verifier_passed: true },
    });
    const task = setupReadyTask(dir, env, {
      title: 'deploy backend release gate',
      tag: 'deploy',
      proof: verifiedProof(receiptRel),
    });

    const sweep = runCli(['task', 'sweep', '--auto-accept', '--json'], { cwd: dir, env });
    assert.equal(sweep.status, 0, sweep.stderr);
    const payload = JSON.parse(sweep.stdout);
    assert.equal(payload.summary.accepted, 0);
    assert.equal(payload.summary.skipped, 1);
    assert.equal(payload.results[0].ref, task.display_id);
    assert.equal(payload.results[0].reason, 'protected_lane');
    assert.equal(JSON.parse(runCli(['task', 'show', task.display_id, '--json'], { cwd: dir, env }).stdout).status, 'review');
  } finally {
    cleanupTempDir(dir);
  }
});

test('task sweep --auto-accept skips needs-human review tasks', () => {
  if (!hasNodeSqlite()) return;
  const dir = makeTempDir();
  const env = {
    ATRIS_TASKS_DB: path.join(dir, 'tasks.db'),
    NODE_NO_WARNINGS: '1',
    ATRIS_AGENT_PROOF_ONLY: '0',
  };
  try {
    fs.mkdirSync(path.join(dir, 'atris'), { recursive: true });
    const receiptRel = writeReceipt(dir, 'sweep-needs-human-receipt.json', {
      tick: { verifier_passed: true },
    });
    const task = setupReadyTask(dir, env, {
      title: 'refresh onboarding copy',
      tag: 'needs-human',
      proof: verifiedProof(receiptRel),
    });

    const sweep = runCli(['task', 'sweep', '--auto-accept', '--json'], { cwd: dir, env });
    assert.equal(sweep.status, 0, sweep.stderr);
    const payload = JSON.parse(sweep.stdout);
    assert.equal(payload.summary.accepted, 0);
    assert.equal(payload.summary.skipped, 1);
    assert.equal(payload.results[0].ref, task.display_id);
    assert.equal(payload.results[0].reason, 'needs_human');
    assert.equal(JSON.parse(runCli(['task', 'show', task.display_id, '--json'], { cwd: dir, env }).stdout).status, 'review');
  } finally {
    cleanupTempDir(dir);
  }
});

test('task sweep --auto-accept re-derives a node --test command from proof text, but a re-run failure (file does not exist here) still blocks', () => {
  if (!hasNodeSqlite()) return;
  const dir = makeTempDir();
  const env = {
    ATRIS_TASKS_DB: path.join(dir, 'tasks.db'),
    NODE_NO_WARNINGS: '1',
    ATRIS_AGENT_PROOF_ONLY: '0',
  };
  try {
    fs.mkdirSync(path.join(dir, 'atris'), { recursive: true });
    const task = setupLegacyNamedProofTask(dir, env, {
      title: 'test/refresh proof display',
      tag: 'test',
      proof: `${'context '.repeat(35)}Checks: node --test test/task-sweep-auto-accept.test.js passed and git diff --check passed, but no receipt verifier JSON was attached.`,
    });

    const sweep = runCli(['task', 'sweep', '--auto-accept', '--json'], { cwd: dir, env });
    assert.equal(sweep.status, 0, sweep.stderr);
    const payload = JSON.parse(sweep.stdout);
    assert.equal(payload.summary.accepted, 0);
    assert.equal(payload.results[0].ref, task.display_id);
    // The cited path does not exist under this temp fixture's cwd, so the
    // derived command is attempted and genuinely fails (not "nothing to
    // check"): a derivable-but-failing verifier still blocks outright.
    assert.equal(payload.results[0].reason, 'verify_failed');
    assert.equal(JSON.parse(runCli(['task', 'show', task.display_id, '--json'], { cwd: dir, env }).stdout).status, 'review');
  } finally {
    cleanupTempDir(dir);
  }
});

test('task sweep --auto-accept skips review tasks with no verifier, no receipt, and no derivable command', () => {
  if (!hasNodeSqlite()) return;
  const dir = makeTempDir();
  const env = {
    ATRIS_TASKS_DB: path.join(dir, 'tasks.db'),
    NODE_NO_WARNINGS: '1',
    ATRIS_AGENT_PROOF_ONLY: '0',
  };
  try {
    fs.mkdirSync(path.join(dir, 'atris'), { recursive: true });
    const task = setupReadyTask(dir, env, {
      title: 'test/refresh proof display',
      tag: 'test',
      // Passes taskProofState's meaningful-proof gate (human approval is one
      // of its accepted evidence shapes) but names no command and no
      // receipt path, so there is nothing for sweep to run or find.
      proof: `${'context '.repeat(35)}Human approved this change after reviewing the diff by hand.`,
    });

    const sweep = runCli(['task', 'sweep', '--auto-accept', '--json'], { cwd: dir, env });
    assert.equal(sweep.status, 0, sweep.stderr);
    const payload = JSON.parse(sweep.stdout);
    assert.equal(payload.summary.accepted, 0);
    assert.equal(payload.results[0].reason, 'no_passing_verifier');
    assert.equal(JSON.parse(runCli(['task', 'show', task.display_id, '--json'], { cwd: dir, env }).stdout).status, 'review');
  } finally {
    cleanupTempDir(dir);
  }
});

// CLI-862: `atris task ready --verify` stores the exact command on
// metadata.verify (lib/task-db readyTask + stampReadyVerifyMetadata in
// commands/task.js). Sweep must prefer re-running that stored command live
// over hunting for a receipt file, so a task readied with --verify
// auto-accepts on the very next sweep with no receipt involved at all.
test('a task readied with --verify auto-accepts on the next sweep via the stored metadata.verify command', () => {
  if (!hasNodeSqlite()) return;
  const dir = makeTempDir();
  const env = {
    ATRIS_TASKS_DB: path.join(dir, 'tasks.db'),
    NODE_NO_WARNINGS: '1',
    ATRIS_AGENT_PROOF_ONLY: '0',
  };
  try {
    fs.mkdirSync(path.join(dir, 'atris'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'test'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'test', 'always-pass.test.js'), `
      const test = require('node:test');
      test('always passes', () => {});
    `, 'utf8');

    const created = runCli(['task', 'new', 'Ship the always-pass regression', '--tag', 'test', '--json'], { cwd: dir, env });
    assert.equal(created.status, 0, created.stderr);
    const task = JSON.parse(created.stdout).task;
    assert.equal(runCli(['task', 'claim', task.display_id, '--as', 'codex'], { cwd: dir, env }).status, 0);

    const ready = runCli([
      'task', 'ready', task.display_id,
      '--verify', 'node --test test/always-pass.test.js',
      '--as', 'codex',
      '--json',
    ], { cwd: dir, env });
    assert.equal(ready.status, 0, ready.stderr);

    const shown = JSON.parse(runCli(['task', 'show', task.display_id, '--json'], { cwd: dir, env }).stdout);
    assert.equal(shown.metadata.verify, 'node --test test/always-pass.test.js');

    const sweep = runCli(['task', 'sweep', '--auto-accept', '--json'], { cwd: dir, env });
    assert.equal(sweep.status, 0, sweep.stderr);
    const payload = JSON.parse(sweep.stdout);
    assert.equal(payload.summary.accepted, 1, JSON.stringify(payload.results));
    assert.equal(payload.results[0].reason, 'verified_command');
    assert.equal(payload.results[0].verify, 'node --test test/always-pass.test.js');

    const accepted = JSON.parse(runCli(['task', 'show', task.display_id, '--json'], { cwd: dir, env }).stdout);
    assert.equal(accepted.status, 'done');
    assert.equal(accepted.metadata.auto_accept_policy, 'sweep_auto_accept_verified_command');
  } finally {
    cleanupTempDir(dir);
  }
});

// CLI-862: when no verifier is stored and the proof cites no receipt at all,
// sweep derives a safe runnable command from the proof text itself (the
// same extractor certify-verified already uses) and re-runs it live.
test('a proof citing a real, passing node --test path with no receipt at all auto-accepts by deriving the command', () => {
  if (!hasNodeSqlite()) return;
  const dir = makeTempDir();
  const env = {
    ATRIS_TASKS_DB: path.join(dir, 'tasks.db'),
    NODE_NO_WARNINGS: '1',
    ATRIS_AGENT_PROOF_ONLY: '0',
  };
  try {
    fs.mkdirSync(path.join(dir, 'atris'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'test'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'test', 'always-pass.test.js'), `
      const test = require('node:test');
      test('always passes', () => {});
    `, 'utf8');

    const task = setupLegacyNamedProofTask(dir, env, {
      title: 'Ship the always-pass regression, take two',
      tag: 'test',
      proof: `${'context '.repeat(35)}Checks: node --test test/always-pass.test.js passed. No receipt file was attached.`,
    });

    const sweep = runCli(['task', 'sweep', '--auto-accept', '--json'], { cwd: dir, env });
    assert.equal(sweep.status, 0, sweep.stderr);
    const payload = JSON.parse(sweep.stdout);
    assert.equal(payload.summary.accepted, 1, JSON.stringify(payload.results));
    assert.equal(payload.results[0].reason, 'verified_derived_command');
    assert.equal(payload.results[0].verify, 'node --test test/always-pass.test.js');

    const accepted = JSON.parse(runCli(['task', 'show', task.display_id, '--json'], { cwd: dir, env }).stdout);
    assert.equal(accepted.status, 'done');
    assert.equal(accepted.metadata.auto_accept_policy, 'sweep_auto_accept_verified_derived');
  } finally {
    cleanupTempDir(dir);
  }
});

test('sweep refuses stored and derived solo whitespace checks but accepts real test chains', () => {
  if (!hasNodeSqlite()) return;
  const dir = makeTempDir();
  const env = { ATRIS_TASKS_DB: path.join(dir, 'tasks.db'), NODE_NO_WARNINGS: '1', ATRIS_AGENT_PROOF_ONLY: '0' };
  const taskDb = require('../lib/task-db');
  try {
    fs.mkdirSync(path.join(dir, 'atris'), { recursive: true });
    assert.equal(spawnSync('git', ['init', '-q'], { cwd: dir }).status, 0);
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ scripts: { test: 'node --test check.test.js' } }));
    fs.writeFileSync(path.join(dir, 'check.test.js'), "require('node:test')('passes', () => {});\n");
    const cases = [];
    for (const stored of [false, true]) {
      for (const real of [false, true]) {
        const verify = real ? 'npm test && git diff --check' : 'git diff --check';
        const task = setupLegacyNamedProofTask(dir, env, {
          title: `Check parser change ${stored} ${real}`,
          proof: `Checks: \`${verify}\` passed.`,
        });
        if (stored) {
          const db = taskDb.open(env.ATRIS_TASKS_DB);
          const row = taskDb.getTask(db, task.id);
          db.prepare('UPDATE tasks SET metadata = ? WHERE id = ?')
            .run(JSON.stringify({ ...row.metadata, verify }), task.id);
        }
        cases.push({ task, stored, real });
      }
    }
    taskDb.close();
    const sweep = runCli(['task', 'sweep', '--auto-accept', '--json'], { cwd: dir, env });
    assert.equal(sweep.status, 0, sweep.stderr);
    const payload = JSON.parse(sweep.stdout);
    assert.equal(payload.summary.accepted, 2, JSON.stringify(payload.results));
    for (const { task, stored, real } of cases) {
      const row = payload.results.find(row => row.ref === task.display_id);
      assert.equal(row.action, real ? 'accepted' : 'skipped', JSON.stringify(row));
      assert.equal(row.reason, real ? (stored ? 'verified_command' : 'verified_derived_command') : 'non_falsifying_verify');
      const shown = runCli(['task', 'show', task.display_id, '--json'], { cwd: dir, env });
      assert.equal(shown.status, 0, shown.stderr);
      assert.equal(JSON.parse(shown.stdout).status, real ? 'done' : 'review');
    }
  } finally {
    taskDb.close();
    cleanupTempDir(dir);
  }
});

test('a passing stored check cannot override a foreign or unfinished one-lap review', t => {
  if (!hasNodeSqlite()) return;
  const dir = makeTempDir();
  t.after(() => cleanupTempDir(dir));
  const env = { ATRIS_TASKS_DB: path.join(dir, 'tasks.db'), NODE_NO_WARNINGS: '1', ATRIS_AGENT_PROOF_ONLY: '0' };
  const file = writeReceipt(dir, 'dispatch-stock.json', { passed: true });
  const task = setupReadyTask(dir, env, { title: 'Count loaves for the baker', proof: verifiedProof(file) });
  const command = 'node --test count.test.js';
  fs.writeFileSync(path.join(dir, 'count.test.js'), "require('node:test')('stock', () => require('node:assert/strict').equal(30-12, 18));");
  const db = require('../lib/task-db').open(env.ATRIS_TASKS_DB);
  require('../lib/task-db').updateTaskMetadata(db, task.id, m => ({ ...m, verify: command }));
  db.close();
  const verifier = { passed: true, command, status: 0 };
  const sweep = (ref, recorded) => {
    fs.writeFileSync(path.join(dir, file), JSON.stringify({
      schema: 'atris.dispatch_receipt.v1', context: { source: 'one_lap' }, review_only: true,
      tasks: [ref], ready: [{ task: ref, engine: 'codex', review_recorded: recorded, verifier_result: verifier }],
      result: { kind: 'dispatch_review_ready', passed: true, verifier_result: verifier,
        master_boundary_enforced: true, master_unchanged: true,
        validator_result: { passed: true, engine: 'claude', executor_engine: 'codex', independent: true, worktree_unchanged: true } },
    }));
    const result = runCli(['task', 'sweep', '--auto-accept', '--json'], { cwd: dir, env });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout).results[0].reason;
  };
  assert.equal(sweep('OTHER-1', true), 'receipt_task_mismatch');
  assert.equal(sweep(task.display_id, false), 'receipt_verifier_not_passed');
  assert.equal(sweep(task.display_id, true), 'verified_command');
});

test('sweep holds every incomplete set of cited checks even with a passing stored command', t => {
  if (!hasNodeSqlite()) return;
  const dir = makeTempDir();
  t.after(() => cleanupTempDir(dir));
  const env = { ATRIS_TASKS_DB: path.join(dir, 'tasks.db'), NODE_NO_WARNINGS: '1', ATRIS_AGENT_PROOF_ONLY: '0' };
  const file = writeReceipt(dir, 'count.json', { passed: true });
  const task = setupReadyTask(dir, env, { title: 'Check bread stock', proof: verifiedProof(file) });
  const command = 'node --test count.test.js';
  fs.writeFileSync(path.join(dir, 'count.test.js'), "require('node:test')('stock', () => require('node:assert/strict').equal(12-5, 7));");
  const db = require('../lib/task-db').open(env.ATRIS_TASKS_DB);
  require('../lib/task-db').updateTaskMetadata(db, task.id, m => ({ ...m, verify: command }));
  const sweep = value => {
    if (value === null) fs.unlinkSync(path.join(dir, file));
    else fs.writeFileSync(path.join(dir, file), JSON.stringify(value));
    const run = runCli(['task', 'sweep', '--auto-accept', '--json'], { cwd: dir, env });
    assert.equal(run.status, 0, run.stderr);
    return JSON.parse(run.stdout).results[0].reason;
  };
  const pass = { result: { passed: true } };
  assert.equal(sweep({ ...pass, completion_gate: { forced: true } }), 'forced_completion_needs_human');
  assert.equal(sweep(null), 'receipt_missing');
  assert.equal(sweep({ result: {} }), 'receipt_verifier_not_passed');
  assert.equal(sweep({ result: { passed: false } }), 'receipt_verifier_not_passed');
  const receipt = { schema: 'atris.task_receipt.v1', command, result: { passed: true, exit: 0 } };
  assert.equal(sweep({ ...receipt, task_id: 'another-task' }), 'receipt_task_mismatch');
  require('../lib/task-db').updateTaskMetadata(db, task.id, m => ({
    ...m, human_revision_at: '2026-01-01T00:00:00Z', reopened_at: '2026-01-03T00:00:00Z',
  }));
  db.close();
  for (const at of [undefined, 'invalid', '2026-01-02T00:00:00Z', '2026-01-03T00:00:00Z']) {
    assert.equal(sweep({ ...receipt, task_id: task.id, at }), 'receipt_stale');
  }
  assert.equal(sweep({ ...receipt, task_id: task.id, at: '2026-01-03T00:00:00.001Z' }), 'verified_command');
});

test('approval scope keeps another business out of a verified sweep', () => {
  if (!hasNodeSqlite()) return;
  const dir = makeTempDir();
  const env = { ATRIS_TASKS_DB: path.join(dir, 'tasks.db'), NODE_NO_WARNINGS: '1', ATRIS_AGENT_PROOF_ONLY: '0' };
  try {
    fs.mkdirSync(path.join(dir, 'atris'), { recursive: true });
    const receipt = writeReceipt(dir, 'sweep-pass-receipt.json', { verifier_result: { passed: true } });
    const task = setupReadyTask(dir, env, { title: 'Check delivery totals', tag: 'agent', proof: verifiedProof(receipt) });
    const db = new (require('node:sqlite').DatabaseSync)(env.ATRIS_TASKS_DB);
    try {
      db.prepare("UPDATE tasks SET metadata=json_set(metadata, '$.business_id', 'bakery') WHERE id=?").run(task.id);
      const sweep = business => {
        fs.writeFileSync(path.join(dir, '.atris', 'business.json'), JSON.stringify({ business_id: business }));
        const result = runCli(['task', 'sweep', '--auto-accept', '--json'], { cwd: dir, env });
        assert.equal(result.status, 0, result.stderr);
        return JSON.parse(result.stdout);
      };
      const status = () => db.prepare('SELECT status FROM tasks WHERE id=?').get(task.id).status;
      assert.equal(sweep('cafe').summary.accepted, 0);
      assert.equal(status(), 'review');
      assert.equal(sweep('bakery').summary.accepted, 1);
      assert.equal(status(), 'done');
    } finally { db.close(); }
  } finally { cleanupTempDir(dir); }
});
