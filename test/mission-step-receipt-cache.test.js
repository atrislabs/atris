const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { findCachedMissionStepReceipt } = require('../lib/receipt-evidence');

// Resume after interrupt: a completed tick receipt already on disk for the next
// tick_index must be reused. Without the cache, mission tick re-derives that
// step and writes a second receipt.

const { runMissionCli, runMissionGit: runGit } = require('./helpers/mission-json');

function runCli(args, cwd) {
  return runMissionCli(args, { cwd });
}

function initWorkspace(dir) {
  runGit(['init'], dir);
  runGit(['config', 'user.email', 'test@example.com'], dir);
  runGit(['config', 'user.name', 'Test User'], dir);
  fs.mkdirSync(path.join(dir, 'atris'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'base.txt'), 'committed\n');
  runGit(['add', '.'], dir);
  runGit(['commit', '-m', 'clean baseline'], dir);
}

function writeCompletedTickReceipt(dir, missionId, tickIndex, { verifierPassed = true } = {}) {
  const runsDir = path.join(dir, 'atris', 'runs');
  fs.mkdirSync(runsDir, { recursive: true });
  const name = `mission-${missionId}-cached-tick-${tickIndex}.json`;
  const rel = path.join('atris', 'runs', name);
  const receipt = {
    schema: 'atris.mission_receipt.v1',
    mission_id: missionId,
    at: '2026-08-10T12:00:00.000Z',
    result: {
      kind: 'mission_tick',
      passed: verifierPassed,
      tick: {
        status: 'ran',
        reason: 'tick-recorded',
        tick_index: tickIndex,
        ran: true,
        started_at: '2026-08-10T12:00:00.000Z',
        finished_at: '2026-08-10T12:00:01.000Z',
        summary: 'already finished before interrupt',
        verifier_passed: verifierPassed,
        layer: 'code',
        layer_source: 'receipt',
      },
      verifier_result: {
        command: `${process.execPath} -e "process.exit(0)"`,
        passed: verifierPassed,
        status: 0,
      },
    },
  };
  fs.writeFileSync(path.join(dir, rel), `${JSON.stringify(receipt, null, 2)}\n`, 'utf8');
  return rel;
}

test('findCachedMissionStepReceipt returns the completed receipt for a tick', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-step-cache-helper-'));
  try {
    const missionId = 'mission-2026-08-10-cache-demo';
    const rel = writeCompletedTickReceipt(dir, missionId, 1);
    const hit = findCachedMissionStepReceipt(dir, { missionId, tickIndex: 1 });
    assert.ok(hit, 'cache finds the completed tick receipt');
    assert.equal(hit.receipt_path, rel);
    assert.equal(hit.tick.tick_index, 1);
    assert.equal(hit.tick.status, 'ran');
    assert.equal(hit.verifier_result.passed, true);
    assert.equal(
      findCachedMissionStepReceipt(dir, { missionId, tickIndex: 2 }),
      null,
      'missing tick index is a miss',
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

for (const rejected of [false, true]) test(`mission tick reuses a completed step after review (rejected=${rejected})`, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-step-cache-tick-'));
  try {
    initWorkspace(dir);

    const startRes = runCli(
      ['mission', 'start', '--no-verify', 'receipt cached resume step', '--owner', 'builder', '--json'],
      dir,
    );
    assert.equal(startRes.status, 0, startRes.stderr || startRes.stdout);
    const mission = JSON.parse(startRes.stdout).mission;
    assert.equal(Number(mission.last_tick_index || 0), 0);

    // Simulate interrupt: receipt for tick 1 exists, mission index never advanced.
    const existingReceipt = writeCompletedTickReceipt(dir, mission.id, 1);
    const file = path.join(dir, existingReceipt);
    const receipt = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (rejected) {
      receipt.result.tick.referee_result = { passed: false };
      fs.writeFileSync(file, JSON.stringify(receipt));
    }
    const before = fs.readdirSync(path.join(dir, 'atris', 'runs'))
      .filter((name) => name.startsWith('mission-') && name.endsWith('.json'));

    const tickRes = runCli(
      ['mission', 'tick', mission.id, '--summary', 'should not re-run', '--json'],
      dir,
    );
    assert.equal(tickRes.status, 0, tickRes.stderr || tickRes.stdout);
    const payload = JSON.parse(tickRes.stdout);

    assert.equal(payload.cached, true, 'resume reports a cache hit');
    assert.equal(payload.tick.reason, 'receipt-cache-hit');
    assert.equal(payload.tick.cached, true);
    assert.equal(payload.tick.verifier_passed, !rejected);
    if (rejected) assert.equal(payload.mission.verifier_result.referee.passed, false);
    assert.equal(payload.mission.status, rejected ? 'blocked' : 'ready');
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), receipt);
    assert.equal(payload.receipt_path, existingReceipt);
    assert.equal(payload.mission.last_tick_index, 1, 'mission advances from the cached receipt');
    assert.match(String(payload.tick.summary || ''), /already finished before interrupt/);

    const after = fs.readdirSync(path.join(dir, 'atris', 'runs'))
      .filter((name) => name.startsWith('mission-') && name.endsWith('.json'));
    assert.equal(after.length, before.length, 'resume does not write a second receipt for the same step');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

for (const action of ['tick', 'run']) test('mission ' + action + ' resumes work without accepting a cached pass from a different verifier', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-stale-step-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  initWorkspace(dir);
  const current = process.execPath + ' -e "process.exit(1)"';
  const start = runCli(['mission', 'start', 'Count loaves', '--verify', current, '--owner', 'builder', '--json'], dir);
  assert.equal(start.status, 0, start.stderr || start.stdout);
  const { mission } = JSON.parse(start.stdout);
  const file = path.join(dir, writeCompletedTickReceipt(dir, mission.id, 1));
  const original = fs.readFileSync(file, 'utf8');
  const flags = action === 'run' ? ['--max-ticks', '1', '--no-claude'] : ['--verify'];
  const result = runCli(['mission', action, mission.id, ...flags, '--complete-on-pass', '--json'], dir);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const saved = JSON.parse(result.stdout).mission;
  assert.equal(saved.last_tick_index, 1);
  assert.notEqual(saved.status, 'complete');
  assert.equal(saved.verifier_result.passed, false);
  assert.equal(fs.readFileSync(file, 'utf8'), original);
});

test('resuming after switching back to a verifier still requires a fresh receipt', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-changed-step-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const missionId = 'mission-bread';
  const file = path.join(root, writeCompletedTickReceipt(root, missionId, 1));
  const receipt = JSON.parse(fs.readFileSync(file, 'utf8'));
  const verifier = receipt.result.verifier_result.command;
  const resume = verifierChangedAt => findCachedMissionStepReceipt(root, {
    missionId, tickIndex: 1, verifier, verifierChangedAt,
  });
  assert.equal(resume(receipt.at).verifier_result.passed, true);
  const old = resume('2026-08-11T00:00:00Z');
  assert.equal(old.verifier_result.passed, false);
  assert.match(old.verifier_result.error, /predates/);
  assert.equal(old.tick.verifier_passed, false);
  receipt.result.tick.verifier_result = { passed: true, command: 'other' };
  fs.writeFileSync(file, JSON.stringify(receipt));
  assert.equal(resume(receipt.at).verifier_result.passed, false);
});
