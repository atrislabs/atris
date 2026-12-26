'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { missionHeartbeatLines } = require('../commands/mission');

const repoRoot = path.resolve(__dirname, '..');
const cliPath = path.join(repoRoot, 'bin', 'atris.js');
const { withMissionFullJson, jsonErrorDetail } = require('./helpers/mission-json');

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'atris-mission-run-reliability-'));
}

function runCli(args, cwd, env = {}) {
  return spawnSync(process.execPath, [cliPath, ...withMissionFullJson(args)], {
    cwd,
    encoding: 'utf8',
    timeout: 20000,
    env: {
      ...process.env,
      ATRIS_SKIP_UPDATE_CHECK: '1',
      ...env,
    },
  });
}

function runCliAsync(args, cwd, env = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cliPath, ...withMissionFullJson(args)], {
      cwd,
      env: {
        ...process.env,
        ATRIS_SKIP_UPDATE_CHECK: '1',
        ...env,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', (status) => resolve({ status, stdout, stderr, pid: child.pid }));
  });
}

function prepareWorkspace(dir) {
  fs.mkdirSync(path.join(dir, 'atris'), { recursive: true });
}

function startMission(dir, title, extraArgs = []) {
  const hasRunner = extraArgs.some((arg) => arg === '--runner' || String(arg).startsWith('--runner='));
  const result = runCli([
    'mission', 'start', '--no-verify', title,
    '--owner', 'mission-lead',
    ...(hasRunner ? [] : ['--runner', 'manual']),
    ...extraArgs,
    '--json',
  ], dir);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  return JSON.parse(result.stdout).mission;
}

function appendMissionState(dir, mission) {
  const stateDir = path.join(dir, '.atris', 'state');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.appendFileSync(path.join(stateDir, 'missions.jsonl'), `${JSON.stringify({
    schema: 'atris.mission.v1',
    owner: 'mission-lead',
    lane: 'workspace',
    task_ids: [],
    human_asks: [],
    next_action: 'continue mission',
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
    ...mission,
  })}\n`, 'utf8');
}

function processIsAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

test('duration display carries rounded 60 minutes into the next hour', () => {
  const lines = missionHeartbeatLines({
    status: 'paused',
    cadence: 'manual',
    last_tick_at: '2026-07-18T09:00:29.000Z',
    last_tick_status: 'ran',
  }, new Date('2026-07-18T12:00:00.000Z'));
  assert.equal(lines[0], '  last tick: 3h ago (ran, no verifier)');
});

test('status and doctor identify a stale working mission with a dead detached driver', () => {
  const dir = makeTempDir();
  try {
    prepareWorkspace(dir);
    const mission = {
      id: 'mission-stalled-driver-deadbeef',
      slug: 'stalled-driver',
      objective: 'keep the long mission moving',
      status: 'running',
      cadence: '13m',
      always_on: true,
      verifier: 'node -e "process.exit(0)"',
      last_tick_at: new Date(Date.now() - 50 * 60 * 1000).toISOString(),
      last_tick_status: 'ran',
    };
    appendMissionState(dir, mission);
    const driverState = path.join(dir, '.atris', 'state', 'mission-driver-deadbeef.json');
    fs.writeFileSync(driverState, `${JSON.stringify({
      mission_id: mission.id,
      pid: 2147483647,
      started_at: new Date(Date.now() - 60 * 60 * 1000).toISOString(),
      log_path: 'atris/logs/mission-deadbeef-driver.log',
    })}\n`, 'utf8');

    const status = runCli(['mission', 'status', mission.id], dir);
    assert.equal(status.status, 0, status.stderr || status.stdout);
    assert.match(status.stdout, /stalled: last receipt 50m ago, cadence 13m - driver pid 2147483647 is not alive/);
    assert.match(status.stdout, new RegExp(`restart: atris mission run ${mission.id}`));

    const statusJson = runCli(['mission', 'status', mission.id, '--json'], dir);
    assert.equal(statusJson.status, 0, statusJson.stderr || statusJson.stdout);
    const statusPayload = JSON.parse(statusJson.stdout);
    assert.equal(statusPayload.missions[0].stall.stalled, true);
    assert.equal(statusPayload.missions[0].stall.driver.alive, false);

    const doctor = runCli(['mission', 'doctor', '--local', '--json'], dir);
    assert.equal(doctor.status, 1, doctor.stderr || doctor.stdout);
    const doctorPayload = JSON.parse(doctor.stdout);
    const finding = doctorPayload.findings.find((row) => row.code === 'stalled_driver');
    assert.equal(finding.mission_id, mission.id);
    assert.match(finding.message, /last receipt 50m ago/);

    const doctorText = runCli(['mission', 'doctor', '--local'], dir);
    assert.equal(doctorText.status, 1);
    assert.match(doctorText.stdout, /stalled_driver: keep the long mission moving - stalled:/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('mission run --detach writes driver state and appends to the mission log', () => {
  const dir = makeTempDir();
  let driverPid = null;
  try {
    prepareWorkspace(dir);
    const mission = startMission(dir, 'detach mission driver');
    const detached = runCli([
      'mission', 'run', mission.id,
      '--detach', '--max-ticks', '1', '--no-claude', '--no-verify', '--json',
    ], dir);
    assert.equal(detached.status, 0, detached.stderr || detached.stdout);
    const payload = JSON.parse(detached.stdout);
    driverPid = payload.pid;
    assert.equal(payload.action, 'mission_run_detached');
    assert.equal(payload.mission_id, mission.id);
    assert.equal(Number.isInteger(payload.pid), true);
    assert.equal(payload.log_path, `atris/logs/mission-${mission.id.slice(-8)}-driver.log`);

    const state = JSON.parse(fs.readFileSync(path.join(dir, payload.state_path), 'utf8'));
    assert.equal(state.pid, payload.pid);
    assert.equal(state.mission_id, mission.id);
    assert.equal(fs.existsSync(path.join(dir, payload.log_path)), true);
  } finally {
    if (driverPid) {
      const deadline = Date.now() + 15000;
      while (processIsAlive(driverPid) && Date.now() < deadline) {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
      }
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a second mission driver exits before spawning a colliding tick', () => {
  const dir = makeTempDir();
  try {
    prepareWorkspace(dir);
    const mission = startMission(dir, 'single mission driver');
    const lockPath = path.join(dir, '.atris', 'state', `mission-${mission.id}.lock`);
    fs.writeFileSync(lockPath, JSON.stringify({
      pid: process.pid,
      started_at: new Date().toISOString(),
      mission_id: mission.id,
    }), 'utf8');

    const result = runCli(['mission', 'run', mission.id, '--no-claude', '--json'], dir);
    assert.equal(result.status, 3);
    assert.equal(
      jsonErrorDetail(JSON.parse(result.stdout)),
      `another driver is already running mission ${mission.id} (pid ${process.pid})`,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the mission lock names the live tick subprocess until it exits', async () => {
  const dir = makeTempDir();
  const releasePath = path.join(dir, 'release-tick');
  let firstRun;
  try {
    prepareWorkspace(dir);
    const runner = path.join(dir, 'slow-claude.js');
    fs.writeFileSync(runner, `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args.includes('--help')) {
  console.log('--output-format --permission-mode --resume --session-id --include-partial-messages');
  process.exit(0);
}
const index = args.includes('--session-id') ? args.indexOf('--session-id') : args.indexOf('--resume');
const sessionId = args[index + 1];
// Stay alive until the competing driver has checked the held lock.
const timer = setInterval(() => {
  if (!fs.existsSync(${JSON.stringify(releasePath)})) return;
  clearInterval(timer);
  console.log(JSON.stringify({ type: 'result', session_id: sessionId, result: 'slow tick finished\\nlayer: capabilities', is_error: false, num_turns: 1 }));
}, 20);
`, 'utf8');
    fs.chmodSync(runner, 0o755);
    const mission = startMission(dir, 'hold the tick subprocess lock', ['--runner', 'claude']);
    const env = { ATRIS_RUNNER_BIN: runner };
    firstRun = runCliAsync([
      'mission', 'run', mission.id, '--max-ticks', '1', '--no-verify', '--json',
    ], dir, env);
    const lockPath = path.join(dir, '.atris', 'state', `mission-${mission.id}.lock`);
    let lock = null;
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline) {
      try {
        const candidate = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
        if (candidate.phase === 'tick') {
          lock = candidate;
          break;
        }
      } catch {}
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.ok(lock, 'tick subprocess never became the mission lock owner');
    assert.equal(Number.isInteger(lock.pid), true);
    assert.equal(Number.isInteger(lock.driver_pid), true);
    assert.notEqual(lock.pid, lock.driver_pid);

    const secondRun = runCli(['mission', 'run', mission.id, '--no-claude', '--json'], dir, env);
    assert.equal(secondRun.status, 3);
    assert.equal(
      jsonErrorDetail(JSON.parse(secondRun.stdout)),
      `another driver is already running mission ${mission.id} (pid ${lock.pid})`,
    );

    fs.writeFileSync(releasePath, 'release');
    const firstResult = await firstRun;
    assert.equal(firstResult.status, 0, firstResult.stderr || firstResult.stdout);
    assert.equal(fs.existsSync(lockPath), false);
  } finally {
    fs.writeFileSync(releasePath, 'release');
    if (firstRun) await firstRun;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a busy Claude session retries once with a fresh session without recording an error tick', () => {
  const dir = makeTempDir();
  try {
    prepareWorkspace(dir);
    const runner = path.join(dir, 'fake-claude.js');
    const countFile = path.join(dir, 'runner-count.txt');
    fs.writeFileSync(runner, `#!/usr/bin/env node
const fs = require('fs');
const args = process.argv.slice(2);
if (args.includes('--help')) {
  console.log('--output-format --permission-mode --resume --session-id --include-partial-messages');
  process.exit(0);
}
const file = process.env.ATRIS_TEST_RUNNER_COUNT;
const count = fs.existsSync(file) ? Number(fs.readFileSync(file, 'utf8')) + 1 : 1;
fs.writeFileSync(file, String(count));
const sessionIndex = args.includes('--session-id') ? args.indexOf('--session-id') : args.indexOf('--resume');
const sessionId = args[sessionIndex + 1];
if (count === 1) {
  console.error('Session ID ' + sessionId + ' is already in use');
  process.exit(1);
}
console.log(JSON.stringify({ type: 'result', session_id: sessionId, result: 'fresh session completed the tick\\nlayer: capabilities', is_error: false, num_turns: 1 }));
`, 'utf8');
    fs.chmodSync(runner, 0o755);
    const mission = startMission(dir, 'retry a busy claude session', ['--runner', 'claude']);

    const result = runCli([
      'mission', 'run', mission.id,
      '--max-ticks', '1', '--no-verify', '--json',
    ], dir, {
      ATRIS_RUNNER_BIN: runner,
      ATRIS_TEST_RUNNER_COUNT: countFile,
    });
    assert.equal(result.status, 0, result.stderr || result.stdout);
    const payload = JSON.parse(result.stdout);
    assert.equal(payload.tick_count, 1);
    assert.equal(payload.ticks[0].status, 'ran');
    assert.equal(payload.ticks[0].reason, 'tick-ok');
    assert.equal(payload.ticks[0].claude.session_busy_retry, true);
    assert.equal(fs.readFileSync(countFile, 'utf8'), '2');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a logged-out claude on stdout pauses the mission with auth-required on tick 1', () => {
  const dir = makeTempDir();
  try {
    prepareWorkspace(dir);
    const runner = path.join(dir, 'logged-out-claude.js');
    fs.writeFileSync(runner, `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args.includes('--help')) {
  console.log('--output-format --permission-mode --resume --session-id --include-partial-messages');
  process.exit(0);
}
const index = args.includes('--session-id') ? args.indexOf('--session-id') : args.indexOf('--resume');
const sessionId = args[index + 1];
console.log(JSON.stringify({ type: 'result', session_id: sessionId, result: 'Invalid API key · Please run /login', is_error: true, num_turns: 0 }));
process.exit(1);
`, 'utf8');
    fs.chmodSync(runner, 0o755);
    const mission = startMission(dir, 'stop on a logged out claude', ['--runner', 'claude']);

    const result = runCli([
      'mission', 'run', mission.id,
      '--max-ticks', '1', '--no-verify', '--json',
    ], dir, { ATRIS_RUNNER_BIN: runner });
    assert.equal(result.status, 0, result.stderr || result.stdout);
    const payload = JSON.parse(result.stdout);
    assert.equal(payload.pause_reason, 'auth-required');
    assert.equal(payload.mission.status, 'paused');
    assert.equal(payload.mission.stop_reason, 'auth-required');
    assert.equal(payload.tick_count, 0);
    assert.match(payload.mission.human_blocking_pause_escalation.warning, /paused for auth-required/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('successful login troubleshooting text does not pause a healthy mission', () => {
  const dir = makeTempDir();
  try {
    prepareWorkspace(dir);
    const runner = path.join(dir, 'logged-out-claude.js');
    fs.writeFileSync(runner, `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args.includes('--help')) {
  console.log('--output-format --permission-mode --resume --session-id --include-partial-messages');
  process.exit(0);
}
const index = args.includes('--session-id') ? args.indexOf('--session-id') : args.indexOf('--resume');
const sessionId = args[index + 1];
console.log(JSON.stringify({ type: 'result', session_id: sessionId, result: 'Fixed the Invalid API key message and documented Please run /login.', is_error: false, num_turns: 0 }));
process.exit(0);
`, 'utf8');
    fs.chmodSync(runner, 0o755);
    const mission = startMission(dir, 'stop on a logged out claude', ['--runner', 'claude']);

    const result = runCli([
      'mission', 'run', mission.id,
      '--max-ticks', '1', '--no-verify', '--json',
    ], dir, { ATRIS_RUNNER_BIN: runner });
    assert.equal(result.status, 0, result.stderr || result.stdout);
    const payload = JSON.parse(result.stdout);
    assert.notEqual(payload.pause_reason, 'auth-required');
    assert.equal(payload.mission.status, 'running');
    assert.notEqual(payload.mission.stop_reason, 'auth-required');
    assert.equal(payload.tick_count, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('explicit max-wall wins over a deep tier in mission state and runtime receipts', () => {
  const dir = makeTempDir();
  try {
    prepareWorkspace(dir);
    const startedFromRun = runCli([
      'mission', 'run', 'keep a six hour reliability commitment',
      '--owner', 'mission-lead', '--runner', 'manual',
      '--budget', 'deep', '--max-wall', '21600', '--no-preflight', '--json',
    ], dir);
    assert.equal(startedFromRun.status, 0, startedFromRun.stderr || startedFromRun.stdout);
    const startedPayload = JSON.parse(startedFromRun.stdout);
    assert.equal(startedPayload.mission.max_wall_seconds, 21600);
    assert.equal(startedPayload.budget_contract.requested_seconds, 21600);
    assert.equal(startedPayload.budget_contract.budget_label, '6 hours');
    assert.equal(startedPayload.budget_contract.budget_tier, 'deep');

    const mission = startMission(dir, 'runtime wall override');
    const runtime = runCli([
      'mission', 'run', mission.id,
      '--budget', 'deep', '--max-wall', '21600', '--max-ticks', '1',
      '--no-claude', '--no-verify', '--json',
    ], dir);
    assert.equal(runtime.status, 0, runtime.stderr || runtime.stdout);
    const runtimePayload = JSON.parse(runtime.stdout);
    assert.equal(runtimePayload.budget_contract.requested_seconds, 21600);
    assert.equal(runtimePayload.budget_contract.budget_label, '6 hours');
    assert.equal(runtimePayload.mission.max_wall_seconds, 21600);
    assert.equal(runtimePayload.mission.budget_contract.requested_seconds, 21600);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('detached missions sharing the last eight characters keep separate state and exit logs', async t => {
  const root = makeTempDir();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  prepareWorkspace(root);
  const ids = ['sales-deadbeef', 'stock-deadbeef'];
  for (const id of ids) appendMissionState(root, { id, objective: id, status: 'ready', runner: 'manual' });
  const args = id => ['mission', 'run', id, '--detach', '--max-ticks', '1', '--no-claude', '--no-verify', '--json'];
  const runs = await Promise.all(ids.map(id => runCliAsync(args(id), root)));
  const payloads = runs.map(run => {
    assert.equal(run.status, 0, run.stderr || run.stdout);
    return JSON.parse(run.stdout);
  });
  const until = Date.now() + 15000;
  const read = run => JSON.parse(fs.readFileSync(path.join(root, run.state_path), 'utf8'));
  while (Date.now() < until && !payloads.every(run => read(run).exited_at)) {
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.notEqual(payloads[0].state_path, payloads[1].state_path);
  assert.notEqual(payloads[0].log_path, payloads[1].log_path);
  for (const [i, run] of payloads.entries()) {
    const state = read(run);
    assert.equal(state.mission_id, ids[i]);
    assert.equal(state.pid, run.pid);
    assert.ok(state.exited_at);
    const health = require('../commands/mission').missionDriverHealth({ id: ids[i] }, root);
    assert.equal(health.state_path, run.state_path);
    assert.equal(health.log_path, run.log_path);
    const exits = fs.readFileSync(path.join(root, run.log_path), 'utf8').split('\n')
      .filter(line => line.startsWith('{"event":"mission_driver_exit"')).map(line => JSON.parse(line));
    assert.deepEqual(exits.map(e => e.mission_id), [ids[i]]);
  }
});

test('another mission preserves an existing driver and its log even across retries', t => {
  const root = makeTempDir();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  prepareWorkspace(root);
  const id = 'sales-deadbeef';
  appendMissionState(root, { id, objective: 'Count orders', status: 'ready', runner: 'manual' });
  const state = path.join(root, '.atris/state/mission-driver-deadbeef.json');
  const log = path.join(root, 'atris/logs/mission-deadbeef-driver.log');
  fs.mkdirSync(path.dirname(log), { recursive: true });
  const original = JSON.stringify({ mission_id: 'stock-deadbeef', pid: process.pid });
  fs.writeFileSync(state, original);
  fs.writeFileSync(log, 'Stock history\n');
  const run = () => runCli(['mission', 'run', id, '--max-ticks', '1', '--no-claude', '--no-verify', '--json'],
    root, { ATRIS_MISSION_DRIVER_DETACHED: '1', ATRIS_MISSION_DRIVER_PARENT_PID: '' });
  const first = run();
  assert.equal(first.status, 0, first.stderr || first.stdout);
  assert.equal(fs.readFileSync(state, 'utf8'), original);
  assert.equal(fs.readFileSync(log, 'utf8'), 'Stock history\n');
  const { missionDriverHealth } = require('../commands/mission');
  const health = missionDriverHealth({ id }, root);
  assert.ok(health.state_path);
  assert.notEqual(path.join(root, health.state_path), state);
  fs.unlinkSync(state);
  fs.unlinkSync(log);
  const retry = run();
  assert.equal(retry.status, 0, retry.stderr || retry.stdout);
  const again = missionDriverHealth({ id }, root);
  assert.equal(again.state_path, health.state_path);
  assert.equal(again.log_path, health.log_path);
  assert.equal(again.pid, retry.pid);
});

test('a detached driver exit does not mark a replacement worker as finished', t => {
  const root = makeTempDir();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  prepareWorkspace(root);
  const mission = startMission(root, 'Preserve the replacement worker', ['--runner', 'claude']);
  const file = path.join(root, '.atris/state', 'mission-driver-' + mission.id.slice(-8) + '.json');
  const replacement = JSON.stringify({ mission_id: mission.id, pid: process.pid, started_at: new Date().toISOString() });
  const runner = path.join(root, 'fake-claude.js');
  fs.writeFileSync(runner, `#!/usr/bin/env node
if (process.argv.includes('--help')) {
  console.log('--output-format --permission-mode --resume --session-id --include-partial-messages');
  process.exit(0);
}
require('node:fs').writeFileSync(${JSON.stringify(file)}, ${JSON.stringify(replacement)});
console.log(JSON.stringify({type:'result', result:'Finished', is_error:false, num_turns:1}));
`, { mode: 0o755 });
  const result = runCli(['mission', 'run', mission.id, '--max-ticks', '1', '--no-verify', '--json'], root, {
    ATRIS_RUNNER_BIN: runner, ATRIS_MISSION_DRIVER_DETACHED: '1', ATRIS_MISSION_DRIVER_PARENT_PID: '',
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.equal(fs.readFileSync(file, 'utf8'), replacement);
});
