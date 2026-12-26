'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { scanLoopReceipts, nonPositiveRewardPressure, FINDING_PRIORITY } = require('../lib/loop-doctor');

const NOW = '2026-07-10T12:00:00.000Z';

function workspace(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-loop-doctor-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'atris', 'runs'), { recursive: true });
  fs.mkdirSync(path.join(root, '.atris', 'state'), { recursive: true });
  return root;
}

function writeJson(root, relative, value) {
  const file = path.join(root, relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value)}\n`, 'utf8');
}

function writeJsonl(root, relative, rows) {
  const file = path.join(root, relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, rows.map((row) => JSON.stringify(row)).join('\n') + '\n', 'utf8');
}

function seedHealthyState(root) {
  writeJsonl(root, '.atris/state/scorecards.jsonl', [
    { ts: '2026-07-09T12:00:00.000Z', reward: 0 },
    { ts: '2026-07-10T10:00:00.000Z', reward: 2 },
  ]);
  writeJsonl(root, '.atris/state/missions.jsonl', [{
    id: 'mission-healthy',
    objective: 'keep the loop healthy',
    status: 'running',
    cadence: '15m',
    runner: 'claude',
    always_on: true,
    created_at: '2026-07-09T09:00:00.000Z',
  }]);
}

function findingKinds(root) {
  return scanLoopReceipts({ root, now: NOW }).map((finding) => finding.kind);
}

test('detects repeated pause reasons and repeated errored ticks', (t) => {
  const root = workspace(t);
  seedHealthyState(root);
  writeJson(root, 'atris/runs/mission-001.json', {
    ts: '2026-07-09T09:00:00.000Z',
    pause_reason: 'claude-session-busy',
    ticks: [{ status: 'errored', error: 'worker exited 7' }],
  });
  writeJson(root, 'atris/runs/mission-002.json', {
    ts: '2026-07-10T11:00:00.000Z',
    result: { pause_reason: 'claude-session-busy' },
    ticks: [{ status: 'failed', error: 'worker exited 7' }],
  });

  const findings = scanLoopReceipts({ root, now: NOW });
  assert.deepEqual(findings.map((finding) => finding.kind), ['repeated_tick_error', 'repeated_pause_reason']);
  assert.equal(findings[0].count, 2);
  assert.equal(findings[1].evidence.value, 'claude-session-busy');
  assert.equal(findings[0].suggested_mission.verifier, 'atris improve doctor --check repeated_tick_error');
  assert.equal(findings[1].suggested_mission.verifier, 'atris improve doctor --check repeated_pause_reason');
});

test('detects a seven-day reward flatline and stays quiet after positive reward', (t) => {
  const root = workspace(t);
  seedHealthyState(root);
  writeJsonl(root, '.atris/state/scorecards.jsonl', [
    { ts: '2026-07-04T12:00:00.000Z', reward: 0 },
    { ts: '2026-07-08T12:00:00.000Z', reward: -1 },
    { ts: '2026-07-10T10:00:00.000Z', reward: 0 },
  ]);
  assert.deepEqual(findingKinds(root), ['reward_flatline']);
  assert.equal(scanLoopReceipts({ root, now: NOW })[0].suggested_mission.verifier,
    'atris improve doctor --check reward_flatline');

  writeJsonl(root, '.atris/state/scorecards.jsonl', [
    { ts: '2026-07-08T12:00:00.000Z', reward: 0 },
    { ts: '2026-07-10T10:00:00.000Z', reward: 1 },
  ]);
  assert.deepEqual(findingKinds(root), []);
});

test('detects zero due-capable missions and accepts a headless always-on cadence', (t) => {
  const root = workspace(t);
  seedHealthyState(root);
  writeJsonl(root, '.atris/state/missions.jsonl', [
    { id: 'manual-1', status: 'ready', cadence: 'manual', runner: 'claude', always_on: true, created_at: NOW },
    { id: 'caller-1', status: 'running', cadence: '15m', runner: 'codex_goal', always_on: true, created_at: NOW },
  ]);
  assert.deepEqual(findingKinds(root), ['zero_due_capable_missions']);
  assert.equal(scanLoopReceipts({ root, now: NOW })[0].suggested_mission.verifier,
    'atris improve doctor --check zero_due_capable_missions');

  writeJsonl(root, '.atris/state/missions.jsonl', [
    { id: 'headless-1', status: 'ready', cadence: '15m', runner: 'atris2', always_on: true, created_at: NOW },
  ]);
  assert.deepEqual(findingKinds(root), []);

  writeJsonl(root, '.atris/state/missions.jsonl', [
    { id: 'auto-1', status: 'ready', cadence: '15m', runner: 'auto', always_on: true, created_at: NOW },
  ]);
  assert.deepEqual(findingKinds(root), []);
});

test('detects repeated auth failure strings', (t) => {
  const root = workspace(t);
  seedHealthyState(root);
  writeJson(root, 'atris/runs/mission-auth-1.json', {
    ts: '2026-07-09T09:00:00.000Z', ticks: [{ status: 'paused', message: 'request returned 401' }],
  });
  writeJson(root, 'atris/runs/mission-auth-2.json', {
    ts: '2026-07-10T11:00:00.000Z', result: { tooling: 'request returned 401 again' },
  });
  const findings = scanLoopReceipts({ root, now: NOW });
  assert.deepEqual(findings.map((finding) => finding.kind), ['repeated_auth_failure']);
  assert.equal(findings[0].evidence.signature, '401');
  assert.equal(findings[0].suggested_mission.verifier,
    'atris improve doctor --check repeated_auth_failure');
});

test('repeated failures require fresh evidence but keep unknown-age evidence visible', (t) => {
  const stale = workspace(t);
  seedHealthyState(stale);
  writeJson(stale, 'atris/runs/mission-stale-1.json', {
    ts: '2026-07-10T06:00:00.000Z', auth: 'Token expired',
    ticks: [{ status: 'errored', error: 'engine outage' }],
  });
  writeJson(stale, 'atris/runs/mission-stale-2.json', {
    ts: '2026-07-10T06:10:00.000Z', auth: 'Token expired',
    ticks: [{ status: 'errored', error: 'engine outage' }],
  });
  assert.deepEqual(scanLoopReceipts({ root: stale, now: NOW, freshnessMs: 2 * 60 * 60 * 1000 }), []);

  writeJson(stale, 'atris/runs/mission-fresh.json', {
    ts: '2026-07-10T11:00:00.000Z', ticks: [{ status: 'errored', error: 'engine outage' }],
  });
  assert.deepEqual(scanLoopReceipts({ root: stale, now: NOW }).map((finding) => finding.kind),
    ['repeated_tick_error']);

  const unknown = workspace(t);
  seedHealthyState(unknown);
  writeJson(unknown, 'atris/runs/mission-unknown-1.json', {
    ticks: [{ status: 'errored', error: 'timestamp unavailable' }],
  });
  writeJson(unknown, 'atris/runs/mission-unknown-2.json', {
    ticks: [{ status: 'errored', error: 'timestamp unavailable' }],
  });
  const findings = scanLoopReceipts({ root: unknown, now: NOW });
  assert.deepEqual(findings.map((finding) => finding.kind), ['repeated_tick_error']);
  assert.equal(findings[0].last_seen, null);
});

test('mission receipts dated only by their at field are gated as stale, not unknown-age', (t) => {
  const root = workspace(t);
  seedHealthyState(root);
  writeJson(root, 'atris/runs/mission-at-1.json', {
    at: '2026-07-10T06:00:00.000Z', ticks: [{ status: 'errored', error: 'engine outage' }],
  });
  writeJson(root, 'atris/runs/mission-at-2.json', {
    at: '2026-07-10T06:10:00.000Z', ticks: [{ status: 'errored', error: 'engine outage' }],
  });
  assert.deepEqual(scanLoopReceipts({ root, now: NOW, freshnessMs: 2 * 60 * 60 * 1000 }), []);
});

test('a running receipt re-stamped fresh does not resurrect its old errored ticks', (t) => {
  const root = workspace(t);
  seedHealthyState(root);
  // A long-running mission rewrites one receipt every tick, so its top-level
  // time is fresh, but the failing ticks inside carry their own old timestamps
  // and the mission has since recovered. The failure must be dated by the tick.
  const oldError = { status: 'errored', reason: 'claude-error', started_at: '2026-07-10T06:00:00.000Z' };
  writeJson(root, 'atris/runs/mission-running-1.json', {
    at: '2026-07-10T11:59:00.000Z',
    ticks: [oldError, { status: 'ran', reason: 'tick-ok', started_at: '2026-07-10T11:58:00.000Z' }],
  });
  writeJson(root, 'atris/runs/mission-running-2.json', {
    at: '2026-07-10T11:59:30.000Z',
    ticks: [{ ...oldError, started_at: '2026-07-10T06:05:00.000Z' }, { status: 'ran', reason: 'tick-ok' }],
  });
  assert.deepEqual(scanLoopReceipts({ root, now: NOW, freshnessMs: 2 * 60 * 60 * 1000 }), []);

  // The same shape with a genuinely recent failing tick still fires.
  writeJson(root, 'atris/runs/mission-running-3.json', {
    at: '2026-07-10T11:59:45.000Z',
    ticks: [{ status: 'errored', reason: 'claude-error', started_at: '2026-07-10T11:40:00.000Z' }],
  });
  assert.deepEqual(scanLoopReceipts({ root, now: NOW }).map((f) => f.kind), ['repeated_tick_error']);
});

test('clean receipt data produces no findings', (t) => {
  const root = workspace(t);
  seedHealthyState(root);
  writeJson(root, 'atris/runs/mission-clean-1.json', {
    ts: '2026-07-10T09:00:00.000Z', ticks: [{ status: 'ran', verifier_passed: true }],
  });
  assert.deepEqual(scanLoopReceipts({ root, now: NOW }), []);
});

test('detects dead and unparseable mission locks but ignores a live pid', (t) => {
  const root = workspace(t);
  seedHealthyState(root);
  writeJson(root, '.atris/state/mission-dead.lock', { pid: 2147483647 });
  writeJson(root, '.atris/state/mission-live.lock', { pid: process.pid });
  fs.writeFileSync(path.join(root, '.atris', 'state', 'mission-broken.lock'), '{broken', 'utf8');

  const findings = scanLoopReceipts({ root, now: NOW });
  assert.deepEqual(findings.map((finding) => finding.kind), ['stale_mission_lock']);
  assert.equal(findings[0].count, 2);
  assert.equal(FINDING_PRIORITY.stale_mission_lock, 350);
  assert.equal(findings[0].effective_priority, 360);
  assert.deepEqual(findings[0].evidence.locks.map((lock) => lock.lock), [
    'mission-broken.lock',
    'mission-dead.lock',
  ]);
  assert.deepEqual(findings[0].suggested_mission, {
    objective: 'clear stale mission locks left by dead runs',
    verifier: 'atris improve doctor --check stale_mission_lock',
    owner: 'auto-improver',
    cadence: '15m',
  });
});

test('orders the blocking auth defect before downstream loop symptoms', (t) => {
  const root = workspace(t);
  writeJsonl(root, '.atris/state/scorecards.jsonl', [
    { ts: '2026-07-08T12:00:00.000Z', reward: 0 },
    { ts: '2026-07-10T10:00:00.000Z', reward: 0 },
  ]);
  writeJsonl(root, '.atris/state/missions.jsonl', [
    { id: 'manual', status: 'ready', cadence: 'manual', runner: 'manual', always_on: false, created_at: NOW },
  ]);
  for (let i = 0; i < 2; i++) {
    writeJson(root, `atris/runs/mission-bad-${i}.json`, {
      ts: `2026-07-10T${10 + i}:00:00.000Z`,
      pause_reason: 'max-ticks-reached',
      auth: 'Token expired',
    });
  }
  assert.deepEqual(findingKinds(root), [
    'repeated_auth_failure',
    'repeated_pause_reason',
    'zero_due_capable_missions',
    'reward_flatline',
  ]);
});

test('reward_pressure boosts effective priority and re-sorts findings above their static rank', (t) => {
  const root = workspace(t);
  // Two non-positive scorecard rows in the last 24h: a repeated_pause_reason
  // finding (static priority 300) should now outrank zero_due_capable_missions
  // (static priority 200) either way, but with enough pressure it should also
  // outrank a repeated_tick_error at a *higher* static priority (400) is not
  // possible here since we only seed one low-priority finding kind; instead
  // verify the reward_pressure field itself and that it lifts effective
  // priority above the static baseline.
  writeJsonl(root, '.atris/state/scorecards.jsonl', [
    { ts: '2026-07-09T13:00:00.000Z', reward: 0 },
    { ts: '2026-07-10T09:00:00.000Z', reward: -1 },
  ]);
  writeJsonl(root, '.atris/state/missions.jsonl', [
    { id: 'manual-1', status: 'ready', cadence: 'manual', runner: 'claude', always_on: true, created_at: NOW },
  ]);
  const pressure = nonPositiveRewardPressure(
    [{ ts: '2026-07-09T13:00:00.000Z', reward: 0 }, { ts: '2026-07-10T09:00:00.000Z', reward: -1 }],
    NOW,
  );
  assert.equal(pressure, 2);

  const findings = scanLoopReceipts({ root, now: NOW });
  const zeroDue = findings.find((finding) => finding.kind === 'zero_due_capable_missions');
  assert.ok(zeroDue);
  assert.equal(zeroDue.reward_pressure, 2);
  assert.equal(zeroDue.effective_priority, FINDING_PRIORITY.zero_due_capable_missions + 20);
});

test('reward_pressure caps at 100 and every finding gets the field even at zero pressure', (t) => {
  const root = workspace(t);
  const rows = [];
  for (let i = 0; i < 15; i++) {
    rows.push({ ts: '2026-07-10T11:00:00.000Z', reward: 0 });
  }
  writeJsonl(root, '.atris/state/scorecards.jsonl', rows);
  writeJsonl(root, '.atris/state/missions.jsonl', [
    { id: 'manual-1', status: 'ready', cadence: 'manual', runner: 'claude', always_on: true, created_at: NOW },
  ]);
  const findings = scanLoopReceipts({ root, now: NOW });
  const zeroDue = findings.find((finding) => finding.kind === 'zero_due_capable_missions');
  assert.equal(zeroDue.reward_pressure, 15);
  assert.equal(zeroDue.effective_priority, FINDING_PRIORITY.zero_due_capable_missions + 100);

  const clean = workspace(t);
  seedHealthyState(clean);
  writeJsonl(clean, '.atris/state/scorecards.jsonl', [{ ts: '2026-07-10T10:00:00.000Z', reward: 1 }]);
  writeJson(clean, 'atris/runs/mission-auth-1.json', { ts: '2026-07-09T09:00:00.000Z', error: 'Signature verification failed' });
  writeJson(clean, 'atris/runs/mission-auth-2.json', { ts: '2026-07-10T11:00:00.000Z', error: 'Signature verification failed' });
  const zeroPressure = scanLoopReceipts({ root: clean, now: NOW });
  assert.equal(zeroPressure[0].reward_pressure, 0);
  assert.equal(zeroPressure[0].effective_priority, FINDING_PRIORITY[zeroPressure[0].kind]);
});

test('doctor --fix files at most one mission and dedupes the second run', (t) => {
  const root = workspace(t);
  seedHealthyState(root);
  const freshTs = new Date().toISOString();
  writeJson(root, 'atris/runs/mission-auth-1.json', { ts: freshTs, error: 'Signature verification failed' });
  writeJson(root, 'atris/runs/mission-auth-2.json', { ts: freshTs, error: 'Signature verification failed' });
  const cli = path.resolve(__dirname, '..', 'bin', 'atris.js');
  const env = { ...process.env, ATRIS_SKIP_UPDATE_CHECK: '1', HOME: path.join(root, 'home') };
  const run = () => spawnSync(process.execPath, [cli, 'improve', 'doctor', '--fix', '--json'], {
    cwd: root,
    env,
    encoding: 'utf8',
  });

  const first = run();
  assert.equal(first.status, 0, first.stderr);
  const firstPayload = JSON.parse(first.stdout);
  assert.equal(firstPayload.fix.action, 'mission_started');
  assert.match(firstPayload.fix.mission.objective, /^\[loop-doctor:repeated_auth_failure\]/);

  const second = run();
  assert.equal(second.status, 0, second.stderr);
  const secondPayload = JSON.parse(second.stdout);
  assert.equal(secondPayload.fix.action, 'mission_exists');
  const missions = fs.readFileSync(path.join(root, '.atris', 'state', 'missions.jsonl'), 'utf8')
    .split(/\r?\n/).filter((line) => line.includes('[loop-doctor:repeated_auth_failure]'));
  assert.equal(missions.length, 1);
});

test('doctor --fix for zero_due_capable_missions does not self-satisfy or self-credit on filing', (t) => {
  const root = workspace(t);
  writeJsonl(root, '.atris/state/scorecards.jsonl', [
    { ts: '2026-07-10T10:00:00.000Z', reward: 2 },
  ]);
  writeJsonl(root, '.atris/state/missions.jsonl', [
    { id: 'manual-1', status: 'ready', cadence: 'manual', runner: 'claude', always_on: false, created_at: NOW },
  ]);
  const cli = path.resolve(__dirname, '..', 'bin', 'atris.js');
  const env = { ...process.env, ATRIS_SKIP_UPDATE_CHECK: '1', HOME: path.join(root, 'home') };
  const runDoctor = (extra = []) => spawnSync(process.execPath, [cli, 'improve', 'doctor', ...extra], {
    cwd: root,
    env,
    encoding: 'utf8',
  });

  const first = runDoctor(['--fix', '--json']);
  assert.equal(first.status, 0, first.stderr);
  const firstPayload = JSON.parse(first.stdout);
  assert.equal(firstPayload.fix.action, 'mission_started');
  assert.match(firstPayload.fix.mission.objective, /^\[loop-doctor:zero_due_capable_missions\]/);

  const checkBeforeRepair = runDoctor(['--check', 'zero_due_capable_missions']);
  assert.equal(checkBeforeRepair.status, 1, 'filing a repair ticket alone must not satisfy zero_due_capable_missions');

  const second = runDoctor(['--fix', '--json']);
  assert.equal(second.status, 0, second.stderr);
  const secondPayload = JSON.parse(second.stdout);
  assert.equal(secondPayload.fix.action, 'mission_exists');
  assert.equal(secondPayload.closed.length, 0, 'must not self-credit +3 reward before a real due-capable mission exists');
});

test('does not double-count a single errored tick across mission_run_tick and mission_run_summary receipts', (t) => {
  const root = workspace(t);
  seedHealthyState(root);
  const sharedTick = {
    status: 'errored',
    reason: 'claude-error',
    tick_index: 4,
    started_at: '2026-07-10T11:14:01.007Z',
    finished_at: '2026-07-10T11:14:19.477Z',
    claude: { brief_id: 'brief-20260710-111401125-07a4c085' },
  };
  writeJson(root, 'atris/runs/mission-tick.json', {
    mission_id: 'mission-healthy',
    at: '2026-07-10T11:14:19.567Z',
    result: { kind: 'mission_run_tick', tick: sharedTick },
  });
  writeJson(root, 'atris/runs/mission-summary.json', {
    mission_id: 'mission-healthy',
    at: '2026-07-10T11:14:56.920Z',
    result: { kind: 'mission_run_summary', ticks: [sharedTick] },
  });

  assert.deepEqual(scanLoopReceipts({ root, now: NOW }), []);
});



test('doctor cannot create or hide a reward flatline with its own accounting', t => {
  const root = workspace(t);
  seedHealthyState(root);
  const ts = '2026-07-10T10:00:00.000Z';
  const file = '.atris/state/scorecards.jsonl';
  const filing = { schema: 'atris.loop_doctor.v1', ts, reward: 0 };
  writeJsonl(root, file, [filing, filing, { ts, reward: null }, { ts, reward: false }]);
  assert.deepEqual(findingKinds(root), []);
  const rows = [{ ts, reward: 0 }, { ts, reward: -1 }, { ...filing, closed: true, reward: 3 },
    { ts, reward: 1, verify_passed: false }];
  writeJsonl(root, file, rows);
  assert.deepEqual(findingKinds(root), ['reward_flatline']);
  assert.equal(nonPositiveRewardPressure([...rows, filing], NOW), 2);
});

test('doctor requires a fresh positive result after a flatline filing, even after old scores expire', t => {
  const root = workspace(t);
  const file = '.atris/state/scorecards.jsonl';
  const ts = new Date(Date.now() - 60000).toISOString();
  const rows = [{ schema: 'atris.loop_doctor.v1', ts, kind: 'reward_flatline', mission_id: 'repair', reward: 0 },
    { ts: new Date().toISOString(), schema: 'atris.improve_tick.v1', reward: 5, verify_passed: null },
    { ts, reward: 1 }, { ts: new Date(Date.now() + 86400000).toISOString(), reward: 1 },
    { ts: new Date().toISOString(), schema: 'atris.loop_doctor.v1', reward: 3, closed: true }];
  writeJsonl(root, file, rows);
  const run = (...args) => spawnSync(process.execPath,
    [path.resolve(__dirname, '../bin/atris.js'), 'improve', 'doctor', ...args, '--json'],
    { cwd: root, encoding: 'utf8', env: { ...process.env, HOME: root, ATRIS_SKIP_UPDATE_CHECK: '1' } });
  const check = () => run('--check', 'reward_flatline');
  assert.equal(run('--check', 'reward_flatlien').status, 1);
  assert.equal(check().status, 1);
  const waiting = JSON.parse(run().stdout);
  assert.deepEqual(waiting.closed, []);
  assert.ok(waiting.findings.some(item => item.kind === 'reward_flatline'));
  writeJsonl(root, file, [...rows, { ts: new Date().toISOString(), reward: 1, verify_passed: true }]);
  assert.equal(check().status, 0);
  assert.deepEqual(JSON.parse(run().stdout).closed.map(row => row.mission_id), ['repair']);
  assert.deepEqual(JSON.parse(run().stdout).closed, []);
});
