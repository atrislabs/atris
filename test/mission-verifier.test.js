const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const repoRoot = path.resolve(__dirname, '..');
const cliPath = path.join(repoRoot, 'bin', 'atris.js');
const { withMissionFullJson, jsonErrorDetail } = require('./helpers/mission-json');
const {
  buildEngineVerifyPrompt,
  engineVerifierResultFromRun,
  missionVerifierCheckedText,
  missionVerifierHighLevelTestText,
  runVerifier,
} = require('../commands/mission');
const {
  missionVerifierTimeoutMs,
  verifierBudgetWarning,
} = require('../lib/default-verifier');

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'atris-mission-verifier-test-'));
}

function cleanupTempDir(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
}

function runCli(args, { cwd, env = {}, timeout = 15000 } = {}) {
  const result = spawnSync(process.execPath, [cliPath, ...withMissionFullJson(args)], {
    cwd,
    encoding: 'utf8',
    timeout,
    env: {
      ...process.env,
      ATRIS_SKIP_UPDATE_CHECK: '1',
      ...env,
    },
  });
  if (result.error) throw result.error;
  return result;
}

test('engine verify contract requires real execution and parses only the final verdict line', () => {
  const prompt = buildEngineVerifyPrompt({ objective: 'prove the changed surface' }, 3);
  assert.match(prompt, /ACTUALLY RUN the changed surface on this computer/);
  assert.match(prompt, /real commands and real exit codes/);
  assert.match(prompt, /Do not edit files/);
  assert.equal(engineVerifierResultFromRun({ ok: true, result: 'npm test\nexit 0\nVERDICT: PASS' }).passed, true);
  assert.equal(engineVerifierResultFromRun({ ok: true, result: 'VERDICT: PASS\nextra text' }).passed, false);
  assert.deepEqual(
    engineVerifierResultFromRun({ ok: false, timedOut: true, stderr: 'timed out' }),
    { passed: false, mode: 'engine-unavailable', engine: 'codex', timed_out: true, output: 'timed out' },
  );
});

test('the reviewer knows its time limit, skips the check that already passed, and proves with a narrow run', () => {
  // 11 of 57 reviewed ticks (10/11 to 10/14) were turned down only because the
  // reviewer ran out of its five minutes, often rerunning the passed check and
  // then a whole test file that takes 12+ minutes on a busy machine.
  const prompt = buildEngineVerifyPrompt({ objective: 'prove the changed surface' }, 1, '', {
    timeoutMs: 5 * 60 * 1000,
    checkPassed: 'npm run test:fast',
  });
  assert.match(prompt, /You have 5 minutes/);
  assert.match(prompt, /running out of time counts as a fail/);
  assert.match(prompt, /`npm run test:fast` already passed on this exact code\. Do not run it again\./);
  assert.match(prompt, /one test file or one named test/);
  assert.match(prompt, /Do not run whole test suites or large test files/);
  assert.match(prompt, /ACTUALLY RUN the changed surface/);

  const noCheck = buildEngineVerifyPrompt({ objective: 'prove the changed surface' }, 1);
  assert.doesNotMatch(noCheck, /already passed/);
  assert.match(noCheck, /You have 5 minutes/);
});

test('a verifier that outruns its window reports timed_out, elapsed, and window, separate from a failing check', () => {
  const prev = process.env.ATRIS_MISSION_VERIFIER_TIMEOUT_MS;
  process.env.ATRIS_MISSION_VERIFIER_TIMEOUT_MS = '1000';
  try {
    // A slow-but-clean suite: it never fails, it just outlives the window
    // (the atrisos-web mission-5 case: 81s work killed at a 120s window by a
    // concurrent flight). This must NOT be reported the same as `false`.
    const timedOut = runVerifier('sleep 2');
    assert.equal(timedOut.timed_out, true);
    assert.equal(timedOut.passed, false);
    assert.equal(timedOut.status, null);
    assert.equal(timedOut.timeout_ms, 1000);
    assert.ok(timedOut.elapsed_ms >= 1000, `elapsed ${timedOut.elapsed_ms}ms should be >= the window`);

    // A genuinely failing check inside the window stays a plain failure.
    const failed = runVerifier('node -e "process.exit(1)"');
    assert.equal(failed.passed, false);
    assert.equal(failed.timed_out, false);
    assert.equal(failed.status, 1);

    // The recap text an operator reads distinguishes the two states.
    assert.match(missionVerifierCheckedText(timedOut, {}), /^VERIFY TIMED OUT:/);
    assert.match(missionVerifierCheckedText(failed, {}), /^VERIFY FAILED:/);
    assert.match(missionVerifierHighLevelTestText(timedOut, {}), /timed out/i);
  } finally {
    if (prev === undefined) delete process.env.ATRIS_MISSION_VERIFIER_TIMEOUT_MS;
    else process.env.ATRIS_MISSION_VERIFIER_TIMEOUT_MS = prev;
  }
});

test('unverified and failed tick recap text carries a visible warning marker', () => {
  assert.match(missionVerifierCheckedText(null, {}), /^UNVERIFIED:/);
  assert.match(missionVerifierCheckedText({ passed: false, command: 'false' }, {}), /^VERIFY FAILED:/);
  assert.match(missionVerifierCheckedText({ passed: false, mode: 'engine-unavailable' }, {}), /^VERIFY FAILED:/);
});

test('verifier budget warnings share the mission timeout and ignore scoped checks', () => {
  const env = { ATRIS_MISSION_VERIFIER_TIMEOUT_MS: '90000' };
  assert.equal(missionVerifierTimeoutMs(env), 90000);
  const warning = verifierBudgetWarning('node --test', env);
  assert.equal(warning.code, 'verifier_may_outlive_window');
  assert.equal(warning.verifier_timeout_ms, 90000);
  assert.match(warning.message, /90 seconds/);
  assert.equal(verifierBudgetWarning('node --test test/wish.test.js', env), null);
});

test('mission run uses the repo default verifier and explicit no-verify stays unverified', () => {
  const dir = makeTempDir();
  const runnerEnv = {
    ATRIS_RUNNER_BIN: process.execPath,
    ATRIS_RUNNER_COMMAND_TEMPLATE: `${process.execPath} -e "process.stdout.write('tick receipt\\nlayer: capabilities\\nVERDICT: PASS\\n')"`,
  };
  try {
    spawnSync('git', ['init', '-q', '-b', 'master'], { cwd: dir });
    fs.mkdirSync(path.join(dir, 'atris', 'team', 'mission-lead'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'atris', 'team', 'mission-lead', 'MEMBER.md'), '# Mission Lead\n', 'utf8');
    // A repo test script is present, but the mission lane must NOT silently
    // freeze a broad suite (`npm test`) as a default — it killed missions here
    // 2026-07-16. The safe baseline `git diff --check` is frozen instead.
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ scripts: { test: 'node -e "process.exit(0)"' } }));
    const started = runCli([
      'mission', 'start', 'engine verify fallback', '--owner', 'mission-lead',
      '--runner', 'codex', '--no-verify', '--json',
    ], { cwd: dir });
    assert.equal(started.status, 0, started.stderr || started.stdout);
    const mission = JSON.parse(started.stdout).mission;

    const verified = runCli([
      'mission', 'run', mission.id, '--max-ticks', '1', '--max-wall', '60', '--json',
    ], { cwd: dir, env: runnerEnv, timeout: 90000 });
    assert.equal(verified.status, 0, verified.stderr || verified.stdout);
    const verifiedPayload = JSON.parse(verified.stdout);
    assert.equal(verifiedPayload.ticks[0].verifier_passed, true);
    assert.equal(verifiedPayload.mission.verifier_result.command, 'git diff --check');
    assert.equal(verifiedPayload.mission.verifier_result.status, 0);

    const skippedStarted = runCli([
      'mission', 'start', 'explicit verify skip', '--owner', 'mission-lead',
      '--runner', 'codex', '--no-verify', '--json',
    ], { cwd: dir });
    assert.equal(skippedStarted.status, 0, skippedStarted.stderr || skippedStarted.stdout);
    const skippedMission = JSON.parse(skippedStarted.stdout).mission;
    const skipped = runCli([
      'mission', 'run', skippedMission.id, '--max-ticks', '1', '--max-wall', '60', '--no-verify', '--json',
    ], { cwd: dir, env: runnerEnv });
    assert.equal(skipped.status, 0, skipped.stderr || skipped.stdout);
    const skippedPayload = JSON.parse(skipped.stdout);
    assert.equal(skippedPayload.ticks[0].verifier_passed, undefined);
    const tickReceipt = JSON.parse(fs.readFileSync(path.join(dir, skippedPayload.mission.receipt_path), 'utf8'));
    assert.match(tickReceipt.result.landing.checked, /^UNVERIFIED:/);
  } finally {
    cleanupTempDir(dir);
  }
});

test('mission start rejects static numeric verifier from expanded shell substitution', () => {
  const dir = makeTempDir();
  try {
    fs.mkdirSync(path.join(dir, 'atris'), { recursive: true });
    const res = runCli([
      'mission',
      'start',
      'bad expanded verifier',
      '--owner',
      'mission-lead',
      '--verify',
      'test      476 -ge 478',
      '--json',
    ], { cwd: dir });

    assert.equal(res.status, 2);
    assert.equal(res.stderr, '');
    const payload = JSON.parse(res.stdout);
    assert.equal(payload.ok, false);
    assert.match(jsonErrorDetail(payload), /Invalid --verify/);
    assert.match(jsonErrorDetail(payload), /shell substitution expanded/);
    assert.equal(fs.existsSync(path.join(dir, '.atris', 'state', 'missions.jsonl')), false);

    const human = runCli([
      'mission',
      'start',
      'bad expanded verifier',
      '--owner',
      'mission-lead',
      '--verify',
      'test 476 -ge 478',
    ], { cwd: dir });
    assert.equal(human.status, 2);
    assert.equal(human.stdout, '');
    assert.match(human.stderr, /Invalid --verify/);
  } finally {
    cleanupTempDir(dir);
  }
});

test('mission start preserves dynamic verifier when quoted by caller', () => {
  const dir = makeTempDir();
  try {
    fs.mkdirSync(path.join(dir, 'atris'), { recursive: true });
    const verifier = 'test $(wc -l < atris/learnings.jsonl) -ge 478';
    const res = runCli([
      'mission',
      'start',
      'dynamic verifier',
      '--owner',
      'mission-lead',
      '--verify',
      verifier,
      '--json',
    ], { cwd: dir });

    assert.equal(res.status, 0, res.stderr || res.stdout);
    const payload = JSON.parse(res.stdout);
    assert.equal(payload.mission.verifier, verifier);
  } finally {
    cleanupTempDir(dir);
  }
});

test('mission start refuses when no verifier is attached', () => {
  const dir = makeTempDir();
  try {
    fs.mkdirSync(path.join(dir, 'atris'), { recursive: true });
    const res = runCli([
      'mission',
      'start',
      'unverified mission',
      '--owner',
      'mission-lead',
      '--json',
    ], { cwd: dir });

    assert.equal(res.status, 2);
    const payload = JSON.parse(res.stdout);
    assert.equal(payload.ok, false);
    assert.match(jsonErrorDetail(payload), /no verifier/);
    assert.match(jsonErrorDetail(payload), /--no-verify/);
    assert.equal(fs.existsSync(path.join(dir, '.atris', 'state', 'missions.jsonl')), false);
  } finally {
    cleanupTempDir(dir);
  }
});

test('mission start with --no-verify creates the mission but still warns', () => {
  const dir = makeTempDir();
  try {
    fs.mkdirSync(path.join(dir, 'atris'), { recursive: true });
    // Create the owner member so the unrelated missing_owner_member warning
    // does not fire; this test is about the missing_verifier warning only.
    fs.mkdirSync(path.join(dir, 'atris', 'team', 'mission-lead'), { recursive: true });
    const res = runCli([
      'mission',
      'start',
      'unverified mission',
      '--owner',
      'mission-lead',
      '--no-verify',
      '--json',
    ], { cwd: dir });

    assert.equal(res.status, 0, res.stderr || res.stdout);
    const payload = JSON.parse(res.stdout);
    assert.equal(payload.mission.verifier, '');
    assert.equal(payload.warnings.length, 1);
    assert.equal(payload.warnings[0].code, 'missing_verifier');
    assert.match(payload.warnings[0].message, /cannot complete automatically/);
  } finally {
    cleanupTempDir(dir);
  }
});

test('mission doctor stops flagging a drive-parked no-verifier mission (parking sticks)', () => {
  const dir = makeTempDir();
  try {
    fs.mkdirSync(path.join(dir, 'atris'), { recursive: true });

    const started = runCli([
      'mission', 'start', 'parked zombie', '--owner', 'mission-lead', '--no-verify', '--json',
    ], { cwd: dir });
    assert.equal(started.status, 0, started.stderr || started.stdout);
    const missionId = JSON.parse(started.stdout).mission.id;

    const flaggedBefore = JSON.parse(
      runCli(['mission', 'doctor', '--local', '--json'], { cwd: dir }).stdout,
    ).findings.filter((f) => f.code === 'missing_verifier').map((f) => f.mission_id);
    assert.ok(flaggedBefore.includes(missionId), 'active no-verifier mission should be flagged');

    const paused = runCli([
      'mission', 'stop', missionId, '--pause', '--reason', 'drive: no verifier + stale, auto-parked (restart with a --verify to resume)',
    ], { cwd: dir });
    assert.equal(paused.status, 0, paused.stderr || paused.stdout);

    const flaggedAfter = JSON.parse(
      runCli(['mission', 'doctor', '--local', '--json'], { cwd: dir }).stdout,
    ).findings.filter((f) => f.code === 'missing_verifier').map((f) => f.mission_id);
    assert.ok(
      !flaggedAfter.includes(missionId),
      'drive-parked mission is settled and must not be re-flagged as missing_verifier',
    );
  } finally {
    cleanupTempDir(dir);
  }
});

test('with no other AI to review it, a build that passed its own check runs one round, not two', () => {
  const dir = makeTempDir();
  try {
    const bin = path.join(dir, 'bin');
    const work = path.join(dir, 'work');
    const calls = path.join(dir, 'calls');
    fs.mkdirSync(bin);
    fs.mkdirSync(work);
    fs.symlinkSync(process.execPath, path.join(bin, 'node'));
    fs.writeFileSync(path.join(bin, 'claude'), `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args.includes('--version')) { console.log('2.1.300 (Claude Code)'); process.exit(0); }
if (args.includes('--help')) { console.log('--output-format --permission-mode --resume --session-id --include-partial-messages'); process.exit(0); }
require('fs').appendFileSync(${JSON.stringify(calls)}, 'x');
require('fs').appendFileSync('page.txt', 'more\\n');
const id = args[args.findIndex((a) => a === '--session-id' || a === '--resume') + 1];
console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'wrote page.txt', session_id: id }));
`, { mode: 0o755 });
    spawnSync('git', ['init', '-q'], { cwd: work });
    const env = { PATH: `${bin}:/usr/bin:/bin`, HOME: dir, NODE_TEST_CONTEXT: undefined, ANTHROPIC_BASE_URL: undefined };
    const cli = (args) => runCli(args, { cwd: work, env, timeout: 60000 });
    const started = cli(['mission', 'start', 'write the page', '--mission-id', 'm-one', '--owner', 'builder', '--runner', 'claude', '--no-verify', '--json']);
    assert.equal(started.status, 0, started.stderr);
    const run = JSON.parse(cli(['mission', 'run', 'm-one', '--max-ticks', '4', '--complete-on-pass', '--json']).stdout);
    assert.equal(fs.readFileSync(calls, 'utf8'), 'x');
    assert.equal(run.ticks[0].referee_result.reason, 'no reviewer');
    assert.notEqual(run.mission.status, 'complete');
  } finally {
    cleanupTempDir(dir);
  }
});
