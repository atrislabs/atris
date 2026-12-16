'use strict';

// Receipt writer for task proofs. Mirrors the mission receipt shape
// (commands/mission.js writeReceipt) so lib/receipt-evidence.js can validate
// paths named in a proof at the review gate: schema tag, `at` timestamp,
// result.passed. Every call writes a receipt file, pass or fail, a failing
// verifier still leaves a record, it just can't be cited to move a task to
// ready.

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

function tailText(text, max = 400) {
  const trimmed = String(text || '').trim();
  if (trimmed.length <= max) return trimmed;
  // Keep the head as well as the tail: failures name their cause in the first
  // lines (missing dependency, bad import), which a tail-only cut always loses.
  const head = Math.floor(max / 2);
  const tail = max - head;
  return `${trimmed.slice(0, head)}\n...\n${trimmed.slice(-tail)}`;
}

function gitCommitHash(root) {
  try {
    const result = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8', env: require('./git-spawn').checkoutEnvironment() });
    if (result.status === 0) return String(result.stdout || '').trim() || null;
  } catch {
    // ignore, not every workspace is a git repo
  }
  return null;
}

function runsDir(root) {
  return path.join(root, 'atris', 'runs');
}

function slugifyTaskId(taskId) {
  return String(taskId || 'task')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40) || 'task';
}

function verifyTimeoutMs() {
  // Match the audit and certification budget, including its one-hour ceiling.
  const raw = Number(process.env.ATRIS_VERIFY_TIMEOUT_MS);
  return Number.isFinite(raw) && raw > 0
    ? Math.min(Math.ceil(raw), 60 * 60 * 1000)
    : 10 * 60 * 1000;
}

// Runs `command` for `taskId`, writes atris/runs/<date>-task-<id>-<time>.json,
// and returns { ok, passed, receiptPath, exit, signal, output }. `ok` mirrors
// `passed`, kept as a separate field so callers reading either name work.
// The command runs in `root`. The receipt file goes under `receiptRoot`, which
// is `root` unless the caller built in another copy and wants the receipt left
// where a reviewer looks for it.
function writeTaskReceipt({ taskId, command, root = process.cwd(), receiptRoot = root, runner } = {}) {
  const cmd = String(command || '').trim();
  if (!taskId) return { ok: false, passed: false, reason: 'task_id_required' };
  if (!cmd) return { ok: false, passed: false, reason: 'verify_command_required' };
  const run = runner || spawnSync;
  // A login shell can put an older node first on PATH (macOS path_helper puts
  // /usr/local/bin ahead), so the check would run on a node atris does not
  // support. Put the node running atris first, after the profile has loaded,
  // and a mission guard's wrapper folder ahead of it (lib/spawn-env.js).
  const nodeDir = path.dirname(process.execPath).replace(/'/g, `'\\''`);
  const script = `export PATH='${nodeDir}':"$PATH"\n${require('./spawn-env').shellGuardLine()}${cmd}`;
  const timeoutMs = verifyTimeoutMs();
  const { runWithTestSelection } = require('./task-proof');
  const result = runWithTestSelection(cmd, env => run('bash', ['-lc', script], {
    env, cwd: root,
    encoding: 'utf8',
    timeout: timeoutMs,
  }));
  const issue = result.status === 0 && result.selectionIssue;
  const failure = result.error ? {
    error: result.error.message,
    error_code: result.error.code || null,
    timeout_ms: timeoutMs,
  } : issue ? { error: issue.message, error_code: issue.code } : {};
  const diagnostic = result.error
    ? (result.error.code === 'ETIMEDOUT'
      ? `\nverification timed out after ${timeoutMs / 1000} seconds.`
      : '\nverification did not complete.')
    : '';
  const output = tailText(`${result.stdout || ''}${result.stderr || ''}${diagnostic}`);
  const passed = !result.error && !issue && result.status === 0;
  const dir = runsDir(receiptRoot);
  fs.mkdirSync(dir, { recursive: true });
  const now = new Date();
  // Local calendar day for the file name; toISOString() is the UTC day,
  // already tomorrow in the evening west of Greenwich.
  const date = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
  const safeTime = now.toISOString().replace(/[:.]/g, '-');
  const receiptFile = path.join(dir, `${date}-task-${slugifyTaskId(taskId)}-${safeTime}.json`);
  const receiptPath = path.relative(receiptRoot, receiptFile);
  const receipt = {
    schema: 'atris.task_receipt.v1',
    task_id: String(taskId),
    command: cmd,
    at: now.toISOString(),
    commit: gitCommitHash(root),
    work_root: path.resolve(root),
    receipt_root: path.resolve(receiptRoot),
    result: {
      passed,
      exit: result.status,
      signal: result.signal || null,
      output,
      ...failure,
    },
  };
  fs.writeFileSync(receiptFile, JSON.stringify(receipt, null, 2) + '\n', 'utf8');
  return {
    ok: passed,
    passed,
    receiptPath,
    receiptFile,
    exit: result.status,
    signal: result.signal || null,
    output,
    cmd,
    ...(result.error ? { reason: 'verifier_spawn_failed', ...failure } : {}),
    ...(issue ? { reason: issue.reason, ...failure } : {}),
  };
}

module.exports = { writeTaskReceipt };
