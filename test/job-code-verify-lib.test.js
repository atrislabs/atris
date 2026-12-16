'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { checkedCodeSha, runVerifyAtJobCode } = require('../lib/job-code-verify');

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'job-code-verify-test-'));
  const previousHome = process.env.HOME;
  process.env.HOME = dir;
  t.after(() => {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const repo = path.join(dir, 'repo');
  fs.mkdirSync(repo);
  function git(...args) {
    const result = spawnSync('git', ['-c', 'core.hooksPath=/dev/null',
      '-c', 'commit.gpgsign=false', '-c', 'user.name=Test',
      '-c', 'user.email=test@example.invalid', ...args], {
      cwd: repo, encoding: 'utf8', timeout: 5000,
      env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' },
    });
    assert.strictEqual(result.status, 0, result.stderr);
    return result.stdout.trim();
  }
  git('init', '--quiet');
  git('commit', '--quiet', '--allow-empty', '-m', 'fixture');
  return { repo: fs.realpathSync(repo), sha: git('rev-parse', 'HEAD'), git };
}

function workCommit(fx) {
  fx.git('checkout', '--quiet', '-b', 'job-work');
  fs.writeFileSync(path.join(fx.repo, 'branch-only.py'), '# present only on the job commit\n');
  fx.git('add', 'branch-only.py');
  fx.git('commit', '--quiet', '-m', 'job work');
  const work = fx.git('rev-parse', 'HEAD');
  fx.git('checkout', '--quiet', 'master');
  return work;
}

function executable(file, body) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `#!/bin/sh\n${body}\n`);
  fs.chmodSync(file, 0o755);
}

function restrictedScratch(t) {
  const scratchRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'job-code-scratch-root-'));
  const previousTmp = process.env.TMPDIR;
  const previousPath = process.env.PATH;
  process.env.TMPDIR = scratchRoot;
  process.env.PATH = '/usr/bin:/bin:/usr/sbin:/sbin';
  t.after(() => {
    if (previousTmp === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previousTmp;
    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
    fs.rmSync(scratchRoot, { recursive: true, force: true });
  });
}

test('checkedCodeSha falls back to checkout when no distinct work commit exists', (t) => {
  const { repo, sha, git } = fixture(t);
  assert.strictEqual(checkedCodeSha(null, repo), sha);
  assert.strictEqual(checkedCodeSha({ workspace_root: repo }, repo), sha);
  const legacy = { workspace_root: repo, metadata: { start_commit: sha, work_commit: sha } };
  assert.strictEqual(checkedCodeSha(legacy, repo), sha);
  assert.strictEqual(checkedCodeSha({ workspace_root: repo,
    metadata: { work_commit: 'invalid' } }, repo), sha);
  // Old reviews recorded only the starting SHA. Their next check still follows the checkout.
  git('commit', '--allow-empty', '-qm', 'advance');
  assert.strictEqual(checkedCodeSha(legacy, repo), git('rev-parse', 'HEAD'));
});

test('a checked submission at its starting commit cannot borrow a later file', (t) => {
  const { repo, sha } = fixture(t);
  const task = { workspace_root: repo, metadata: { start_commit: sha, work_commit: sha, work_dirty: false } };
  fs.writeFileSync(path.join(repo, 'later.js'), 'module.exports = true;\n');
  const run = runVerifyAtJobCode('node --check later.js', task, { root: repo });
  assert.strictEqual(run.reason, 'verify_failed');
  assert.strictEqual(run.code_source, 'work_commit');
});

test('missing work commit is reported without executing the verification command', (t) => {
  const { repo } = fixture(t);
  const missing = 'a'.repeat(40);
  const task = { id: 'missing-job', workspace_root: repo,
    metadata: { work_commit: ` ${missing} ` } };
  assert.strictEqual(checkedCodeSha(task, repo), missing);
  assert.deepStrictEqual(runVerifyAtJobCode('this-command-must-never-run', task, { root: repo }), {
    ok: false,
    reason: 'verify_unrunnable',
    unrunnable_cause: 'job_code_missing',
    alarm: true,
    detail: `the job's commit ${missing.slice(0, 10)} is not in this repo; fetch it or record the job's commit again`,
    code_sha: missing,
    code_source: 'work_commit',
  });
});

test('queued commit takes precedence over a missing recorded work commit', (t) => {
  const { repo, sha } = fixture(t);
  const state = path.join(repo, '.atris', 'state');
  fs.mkdirSync(state, { recursive: true });
  fs.writeFileSync(path.join(state, 'autoland-queue.json'), JSON.stringify({ entries: {
    unrelated: { task_ids: ['another-job'], pushed: 'b'.repeat(40) },
    matching: { task_ids: ['queued-job'], pushed: sha },
  } }));
  assert.strictEqual(checkedCodeSha({ id: 'queued-job', workspace_root: repo,
    metadata: { work_commit: 'a'.repeat(40) } }, repo), sha);
});

test('an exact-commit check uses the repository installed venv under a restricted scheduler PATH', (t) => {
  const fx = fixture(t);
  const work = workCommit(fx);
  const python = path.join(fx.repo, 'venv', 'bin', 'python');
  executable(python, [
    '[ "$1" = "-m" ] && [ "$2" = "pytest" ] || exit 71',
    '[ -f branch-only.py ] || exit 72',
    '[ ! -f venv/bin/python ] || exit 73',
    'exit 0',
  ].join('\n'));
  restrictedScratch(t);

  const task = { id: 'python-job', workspace_root: fx.repo,
    metadata: { start_commit: fx.sha, work_commit: work } };
  const result = runVerifyAtJobCode(`${python} -m pytest -q branch-only.py`, task, { root: fx.repo });

  assert.strictEqual(result.ok, true, JSON.stringify(result));
  assert.strictEqual(result.status, 0);
  assert.strictEqual(result.reason, 'verify_passed');
  assert.strictEqual(result.code_sha, work);
  assert.strictEqual(result.code_source, 'work_commit');
});

test('an exact-commit check refuses an arbitrary external venv interpreter', (t) => {
  const fx = fixture(t);
  const work = workCommit(fx);
  const installed = path.join(fx.repo, 'venv', 'bin', 'python');
  executable(installed, 'exit 0');
  const externalRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'job-code-external-python-'));
  const external = path.join(externalRoot, 'venv', 'bin', 'python');
  const marker = path.join(externalRoot, 'executed');
  executable(external, `touch "${marker}"`);
  t.after(() => fs.rmSync(externalRoot, { recursive: true, force: true }));
  restrictedScratch(t);

  const task = { id: 'external-python-job', workspace_root: fx.repo,
    metadata: { start_commit: fx.sha, work_commit: work } };
  const result = runVerifyAtJobCode(`${external} -m pytest -q branch-only.py`, task, { root: fx.repo });

  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.reason, 'verify_command_not_allowed');
  assert.strictEqual(fs.existsSync(marker), false);
});

test('an exact-commit check refuses a project venv path when no dependency environment is installed', (t) => {
  const fx = fixture(t);
  const work = workCommit(fx);
  const missing = path.join(fx.repo, 'venv', 'bin', 'python');
  restrictedScratch(t);

  const task = { id: 'missing-python-job', workspace_root: fx.repo,
    metadata: { start_commit: fx.sha, work_commit: work } };
  const result = runVerifyAtJobCode(`${missing} -m pytest -q branch-only.py`, task, { root: fx.repo });

  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.reason, 'verify_command_not_allowed');
});
