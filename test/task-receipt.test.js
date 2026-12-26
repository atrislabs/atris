const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { spawnSync } = require('node:child_process');
const { writeTaskReceipt } = require('../lib/task-receipt');
const { buildVerifiedProof } = require('../lib/task-proof');
const { extractReceiptEvidence } = require('../lib/receipt-evidence');
const { scrubAgentEnv } = require('./helpers/agent-env');
const { withTaskReadyResult } = require('./helpers/task-result');

const CLI = path.join(__dirname, '..', 'bin', 'atris.js');

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'atris-task-receipt-'));
}

function cleanupTempDir(dir) {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

function runCli(args, { cwd, env = {} } = {}) {
  return spawnSync(process.execPath, [CLI, ...withTaskReadyResult(args)], {
    cwd,
    env: {
      ...scrubAgentEnv(),
      ATRIS_SKIP_UPDATE_CHECK: '1',
      NODE_NO_WARNINGS: '1',
      ...env,
    },
    encoding: 'utf8',
  });
}

function withVerifyBudget(value, run) {
  const saved = process.env.ATRIS_VERIFY_TIMEOUT_MS;
  try {
    if (value === undefined) delete process.env.ATRIS_VERIFY_TIMEOUT_MS;
    else process.env.ATRIS_VERIFY_TIMEOUT_MS = value;
    return run();
  } finally {
    if (saved === undefined) delete process.env.ATRIS_VERIFY_TIMEOUT_MS;
    else process.env.ATRIS_VERIFY_TIMEOUT_MS = saved;
  }
}

test('task receipts use the bounded verification budget already used by landing checks', () => {
  const dir = makeTempDir();
  try {
    for (const [configured, expected] of [[undefined, 600000], ['350', 350], ['9000000', 3600000],
      ['0', 600000], ['-1', 600000], ['invalid', 600000], ['Infinity', 600000], ['0.2', 1]]) {
      withVerifyBudget(configured, () => {
        const receipt = writeTaskReceipt({ taskId: 'budget-check', command: 'true', root: dir,
          runner: (_file, _args, options) => {
            assert.equal(options.timeout, expected);
            return { status: 0, stdout: '', stderr: '' };
          } });
        assert.equal(receipt.passed, true);
      });
    }
  } finally {
    cleanupTempDir(dir);
  }
});

test('a short task report keeps the failed test and its error among hundreds of passes', () => {
  const dir = makeTempDir();
  try {
    const passes = '✔ ordinary check (1ms)\n'.repeat(480);
    for (const failure of [
      '✖ worker exits (2ms)\n✖ failing tests:\n\ntest at worker.js:1:1\n' +
        '\x1b[31m✖ worker exits (2ms)\x1b[0m\n  AssertionError [ERR_ASSERTION]: still running',
      'not ok 481 - worker exits\n  ---\n  error: |-\n    still running\n  ...',
    ]) {
      const stdout = 'suite starts\n' + passes + failure + '\n' + passes + 'suite ends';
      const runner = () => ({ status: 1, stdout });
      const proof = buildVerifiedProof('false', '', runner);
      const receipt = writeTaskReceipt({ taskId: 'check', command: 'false', root: dir, runner });
      const saved = JSON.parse(fs.readFileSync(path.join(dir, receipt.receiptPath), 'utf8'));
      assert.equal(saved.result.passed, false);
      assert.equal(saved.result.output, receipt.output);
      assert.equal(proof.output, receipt.output);
      assert.match(receipt.output, /^suite starts[^]*worker exits[^]*still running[^]*suite ends$/);
      assert.ok(receipt.output.length <= 405 && !receipt.output.includes('\x1b'));
      assert.doesNotMatch(buildVerifiedProof('true', '', () => ({ status: 0, stdout })).output, /worker exits/);
    }
  } finally {
    cleanupTempDir(dir);
  }
});

test('a real configured timeout writes nonpassing evidence with its reason', () => {
  const dir = makeTempDir();
  try {
    fs.writeFileSync(path.join(dir, 'slow.js'), 'setTimeout(() => process.stdout.write("finished"), 2000);\n');
    const receipt = withVerifyBudget('100', () => writeTaskReceipt({
      taskId: 'slow-check', command: 'node slow.js', root: dir,
    }));
    assert.equal(receipt.passed, false);
    assert.notEqual(receipt.exit, 0);
    assert.equal(receipt.reason, 'verifier_timed_out');
    assert.ok(receipt.receiptPath);
    const saved = JSON.parse(fs.readFileSync(path.join(dir, receipt.receiptPath), 'utf8'));
    assert.equal(saved.result.passed, false);
    assert.equal(saved.result.error_code, 'ETIMEDOUT');
    assert.equal(saved.result.timeout_ms, 100);
    assert.match(saved.result.error, /ETIMEDOUT/);
    assert.match(saved.result.output, /verification timed out/);
    const evidence = extractReceiptEvidence(`Receipt: ${receipt.receiptPath}`, dir);
    assert.equal(evidence.all_passing, false);
  } finally {
    cleanupTempDir(dir);
  }
});

test('a real launch error also leaves a nonpassing receipt', () => {
  const dir = makeTempDir();
  try {
    const absentRoot = path.join(dir, 'not-created');
    const receipt = writeTaskReceipt({ taskId: 'missing-workspace', command: 'true', root: absentRoot });
    assert.equal(receipt.passed, false);
    assert.equal(receipt.reason, 'verifier_spawn_failed');
    assert.ok(receipt.receiptPath);
    const saved = JSON.parse(fs.readFileSync(path.join(absentRoot, receipt.receiptPath), 'utf8'));
    assert.equal(saved.result.passed, false);
    assert.equal(saved.result.error_code, 'ENOENT');
  } finally {
    cleanupTempDir(dir);
  }
});

test('real task readiness keeps a timed-out check out of review and names its failure receipt', () => {
  const dir = makeTempDir();
  const env = { ATRIS_TASKS_DB: path.join(dir, 'tasks.db'), ATRIS_AGENT_ID: 'codex',
    ATRIS_VERIFY_TIMEOUT_MS: '100', NODE_TEST_CONTEXT: undefined,
    ATRIS_TEST_STATE_DIR: path.join(dir, 'state-home') };
  try {
    fs.mkdirSync(path.join(dir, 'atris'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'slow.test.js'), 'const test = require("node:test"); test("slow", () => new Promise(resolve => setTimeout(resolve, 2000)));\n');
    const added = runCli(['task', 'add', 'Timed check preserves its evidence', '--json'], { cwd: dir, env });
    assert.equal(added.status, 0, added.stderr);
    const ref = JSON.parse(added.stdout).task.display_id;
    const ready = runCli(['task', 'ready', ref, '--verify', 'node --test slow.test.js'], { cwd: dir, env });
    assert.equal(ready.status, 1, ready.stdout || ready.stderr);
    const match = ready.stderr.match(/receipt: (atris\/runs\/\S+\.json)/);
    assert.ok(match, ready.stderr);
    const saved = JSON.parse(fs.readFileSync(path.join(dir, match[1]), 'utf8'));
    assert.equal(saved.result.passed, false);
    assert.equal(saved.result.error_code, 'ETIMEDOUT');
    const retry = runCli(['task', 'ready', ref, '--verify', 'node --test slow.test.js', '--json'], { cwd: dir, env });
    assert.equal(retry.status, 1);
    const result = JSON.parse(retry.stdout);
    assert.deepEqual([result.ok, result.error_code, result.timeout_ms], [false, 'ETIMEDOUT', 100]);
    assert.equal(result.reason, 'verifier_timed_out');
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, result.receipt_path), 'utf8')).result.passed, false);
    const shown = runCli(['task', 'show', ref, '--json'], { cwd: dir, env });
    assert.equal(shown.status, 0, shown.stderr);
    const value = JSON.parse(shown.stdout);
    assert.notEqual((value.task || value).status, 'review');
  } finally {
    cleanupTempDir(dir);
  }
});

test('writeTaskReceipt writes a passing receipt with task id, command, exit, commit, timestamp', () => {
  const dir = makeTempDir();
  try {
    const receipt = writeTaskReceipt({ taskId: 'CLI-900', command: 'echo hi', root: dir });
    assert.equal(receipt.passed, true);
    assert.equal(receipt.exit, 0);
    assert.ok(receipt.receiptPath.startsWith('atris/runs/'));
    const full = path.join(dir, receipt.receiptPath);
    assert.ok(fs.existsSync(full));
    const parsed = JSON.parse(fs.readFileSync(full, 'utf8'));
    assert.equal(parsed.schema, 'atris.task_receipt.v1');
    assert.equal(parsed.task_id, 'CLI-900');
    assert.equal(parsed.command, 'echo hi');
    assert.equal(parsed.result.passed, true);
    assert.equal(parsed.result.exit, 0);
    assert.match(parsed.result.output, /hi/);
    assert.ok(parsed.at);
    // commit is nullable outside a git repo, but the field must exist
    assert.ok('commit' in parsed);
  } finally {
    cleanupTempDir(dir);
  }
});

test('writeTaskReceipt still writes a receipt when the verifier fails', () => {
  const dir = makeTempDir();
  try {
    const receipt = writeTaskReceipt({ taskId: 'CLI-901', command: 'exit 7', root: dir });
    assert.equal(receipt.passed, false);
    assert.equal(receipt.exit, 7);
    const full = path.join(dir, receipt.receiptPath);
    assert.ok(fs.existsSync(full));
    const parsed = JSON.parse(fs.readFileSync(full, 'utf8'));
    assert.equal(parsed.result.passed, false);
    assert.equal(parsed.result.exit, 7);
  } finally {
    cleanupTempDir(dir);
  }
});

test('checks use the running Node and preserve mission guards without loading a new profile', () => {
  const dir = makeTempDir();
  const fakeBin = path.join(dir, 'fake-bin');
  fs.mkdirSync(fakeBin);
  fs.writeFileSync(path.join(fakeBin, 'node'), '#!/bin/sh\necho old-node\n', { mode: 0o755 });
  const saved = { PATH: process.env.PATH, HOME: process.env.HOME };
  try {
    process.env.PATH = `${fakeBin}:${saved.PATH}`;
    process.env.HOME = dir;
    const receipt = writeTaskReceipt({ taskId: 'CLI-902', command: 'node -p process.execPath', root: dir });
    assert.equal(receipt.passed, true);
    assert.equal(receipt.output, process.execPath);
    const guard = path.join(dir, 'atris-mission-git-test');
    fs.mkdirSync(guard);
    fs.writeFileSync(path.join(guard, 'git'), '#!/bin/sh\nexit 42\n', { mode: 0o755 });
    fs.writeFileSync(path.join(dir, '.bash_profile'), 'git() { return 71; }\n');
    process.env.PATH += path.delimiter + guard;
    assert.equal(writeTaskReceipt({ taskId: 'CLI-902', command: 'git --version', root: dir }).exit, 42);
    assert.equal(buildVerifiedProof('git --version', '', null, { cwd: dir }).exit, 42);
  } finally {
    process.env.PATH = saved.PATH;
    process.env.HOME = saved.HOME;
    cleanupTempDir(dir);
  }
});

test('atris task receipt writes evidence without moving the task to ready', () => {
  const dir = makeTempDir();
  const dbPath = path.join(dir, 'tasks.db');
  const env = { ATRIS_TASKS_DB: dbPath, ATRIS_AGENT_ID: 'codex' };
  try {
    fs.mkdirSync(path.join(dir, 'atris'), { recursive: true });
    const add = runCli(['task', 'add', 'Receipt-only task', '--json'], { cwd: dir, env });
    assert.equal(add.status, 0, add.stderr);
    const ref = JSON.parse(add.stdout).task.display_id;

    const receiptRun = runCli(['task', 'receipt', ref, '--verify', 'true', '--no-falsify-check', '--json'], { cwd: dir, env });
    assert.equal(receiptRun.status, 0, receiptRun.stderr);
    const parsed = JSON.parse(receiptRun.stdout);
    assert.equal(parsed.ok, true);
    assert.ok(parsed.receipt_path.startsWith('atris/runs/'));
    assert.ok(fs.existsSync(path.join(dir, parsed.receipt_path)));

    // Task is still open — receipt did not move it to review.
    const show = runCli(['task', 'show', ref, '--json'], { cwd: dir, env });
    assert.equal(show.status, 0, show.stderr);
    const task = JSON.parse(show.stdout).task || JSON.parse(show.stdout);
    assert.notEqual(task.status, 'review');
  } finally {
    cleanupTempDir(dir);
  }
});

test('atris task receipt exits non-zero and still records a failing verifier run', () => {
  const dir = makeTempDir();
  const dbPath = path.join(dir, 'tasks.db');
  const env = { ATRIS_TASKS_DB: dbPath, ATRIS_AGENT_ID: 'codex' };
  try {
    fs.mkdirSync(path.join(dir, 'atris'), { recursive: true });
    const add = runCli(['task', 'add', 'Receipt-only failing task', '--json'], { cwd: dir, env });
    assert.equal(add.status, 0, add.stderr);
    const ref = JSON.parse(add.stdout).task.display_id;

    const receiptRun = runCli(['task', 'receipt', ref, '--verify', 'exit 5', '--json'], { cwd: dir, env });
    assert.equal(receiptRun.status, 1);
    const parsed = JSON.parse(receiptRun.stdout);
    assert.equal(parsed.ok, false);
    assert.equal(parsed.exit, 5);
    assert.ok(fs.existsSync(path.join(dir, parsed.receipt_path)));
  } finally {
    cleanupTempDir(dir);
  }
});

test('task ready --verify writes a receipt and the proof cites the receipt path', () => {
  const dir = makeTempDir();
  const dbPath = path.join(dir, 'tasks.db');
  const env = { ATRIS_TASKS_DB: dbPath, ATRIS_AGENT_ID: 'codex' };
  try {
    fs.mkdirSync(path.join(dir, 'atris'), { recursive: true });
    const add = runCli(['task', 'add', 'Receipt-backed ready task', '--json'], { cwd: dir, env });
    assert.equal(add.status, 0, add.stderr);
    const ref = JSON.parse(add.stdout).task.display_id;

    fs.writeFileSync(path.join(dir, 'stock.js'), "module.exports = (stock, sold) => stock - sold;");
    const ready = runCli(['task', 'ready', ref, '--verify', 'node --check stock.js', '--json'], { cwd: dir, env });
    assert.equal(ready.status, 0, ready.stderr);
    const task = JSON.parse(ready.stdout).task;
    assert.match(task.review.proof, /\[verified\] `node --check stock\.js` passed \(exit 0\)/);
    const receiptMatch = task.review.proof.match(/Receipt: (atris\/runs\/\S+\.json)/);
    assert.ok(receiptMatch, `proof should cite a receipt path: ${task.review.proof}`);
    const receiptRel = receiptMatch[1];
    assert.ok(fs.existsSync(path.join(dir, receiptRel)));

    // The review-gate evidence extractor should validate the cited receipt.
    const evidence = extractReceiptEvidence(task.review.proof, dir);
    assert.ok(evidence, 'evidence should be extracted from the proof');
    assert.equal(evidence.all_passing, true);
    assert.equal(evidence.receipts[0].path, receiptRel);
  } finally {
    cleanupTempDir(dir);
  }
});

test('a manual override records the command result without authorizing automatic approval', t => {
  const dir = makeTempDir();
  t.after(() => cleanupTempDir(dir));
  const env = { ATRIS_TASKS_DB: path.join(dir, 'tasks.db'), ATRIS_AGENT_ID: 'codex' };
  fs.mkdirSync(path.join(dir, 'atris'), { recursive: true });
  const add = runCli(['task', 'add', 'Review the stock check', '--json'], { cwd: dir, env });
  assert.equal(add.status, 0, add.stderr);
  const ref = JSON.parse(add.stdout).task.display_id;
  const ready = runCli(['task', 'ready', ref, '--verify', 'true', '--no-falsify-check', '--json'], { cwd: dir, env });
  assert.equal(ready.status, 0, ready.stderr);
  const task = JSON.parse(ready.stdout).task;
  assert.match(task.review.proof, /\[verified\] `true` passed \(exit 0\)/);
  const evidence = extractReceiptEvidence(task.review.proof, dir, { task });
  assert.equal(evidence.all_passing, false);
  const recorded = JSON.parse(fs.readFileSync(path.join(dir, evidence.receipts[0].path), 'utf8'));
  assert.equal(recorded.result.passed, true);
  assert.equal(recorded.result.exit, 0);
});

test('task ready --verify failure blocks ready but still writes a failing receipt', () => {
  const dir = makeTempDir();
  const dbPath = path.join(dir, 'tasks.db');
  const env = { ATRIS_TASKS_DB: dbPath, ATRIS_AGENT_ID: 'codex' };
  try {
    fs.mkdirSync(path.join(dir, 'atris'), { recursive: true });
    const add = runCli(['task', 'add', 'Receipt-backed failing ready task', '--json'], { cwd: dir, env });
    assert.equal(add.status, 0, add.stderr);
    const ref = JSON.parse(add.stdout).task.display_id;

    const ready = runCli(['task', 'ready', ref, '--verify', 'exit 2'], { cwd: dir, env });
    assert.equal(ready.status, 1);
    assert.match(ready.stderr, /verifier failed/);
    const receiptMatch = ready.stderr.match(/receipt: (atris\/runs\/\S+\.json)/);
    assert.ok(receiptMatch, `stderr should name the receipt path: ${ready.stderr}`);
    assert.ok(fs.existsSync(path.join(dir, receiptMatch[1])));

    // Task must still be open — no receipt path can force a ready over a failed verifier.
    const show = runCli(['task', 'show', ref, '--json'], { cwd: dir, env });
    assert.equal(show.status, 0, show.stderr);
    const task = JSON.parse(show.stdout).task || JSON.parse(show.stdout);
    assert.notEqual(task.status, 'review');
  } finally {
    cleanupTempDir(dir);
  }
});

test('ready JSON exposes the saved receipt path even when test output fills the preview', t => {
  const dir = makeTempDir();
  t.after(() => cleanupTempDir(dir));
  const env = { ATRIS_TASKS_DB: path.join(dir, 'tasks.db'), ATRIS_AGENT_ID: 'codex' };
  fs.mkdirSync(path.join(dir, 'atris'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'stock.test.js'), "require('node:test')('stock', () => { console.log('count '.repeat(80)); require('node:assert/strict').equal(12 - 5, 7); });");
  for (const flags of [[], ['--full']]) {
    const add = runCli(['task', 'add', 'Review stock count ' + flags.length, '--json'], { cwd: dir, env });
    assert.equal(add.status, 0, add.stderr);
    const ref = JSON.parse(add.stdout).task.display_id;
    // The usual CLI helper always adds --full.
    const ready = spawnSync(process.execPath, [CLI, 'task', 'ready', ref, '--verify', 'node --test stock.test.js',
      '--result', 'The bakery can count the stock left after sales.', '--json', ...flags], {
      cwd: dir, env: { ...scrubAgentEnv(), ...env, ATRIS_SKIP_UPDATE_CHECK: '1', NODE_NO_WARNINGS: '1' }, encoding: 'utf8',
    });
    assert.equal(ready.status, 0, ready.stderr);
    const out = JSON.parse(ready.stdout);
    assert.match(out.receipt_path, /^atris\/runs\/[^/]+\.json$/);
    const saved = JSON.parse(fs.readFileSync(path.join(dir, out.receipt_path), 'utf8'));
    assert.equal(saved.task_id, out.task_id);
    assert.ok(saved.result.output.length > 180);
    assert.equal(extractReceiptEvidence(out.receipt_path, dir).all_passing, true);
  }
});
