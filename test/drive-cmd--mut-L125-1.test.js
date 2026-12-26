'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cp = require('node:child_process');

const origSpawnSync = cp.spawnSync;
let spawnSyncHandler = null;

cp.spawnSync = function (file, args, ...rest) {
  if (spawnSyncHandler) {
    return spawnSyncHandler(file, args, ...rest);
  }
  return origSpawnSync.call(cp, file, args, ...rest);
};

const { driveCommand } = require('../commands/drive');

test('stale ready receipt with successful tick is marked as fixed', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-drive-mut-'));
  const prevCwd = process.cwd();
  const prevHome = process.env.HOME;
  const origLog = console.log;
  const origExit = process.exit;
  const lines = [];

  try {
    process.env.HOME = dir;
    process.chdir(dir);
    console.log = (...args) => lines.push(args.join(' '));
    process.exit = (code) => {
      throw new Error(`process.exit: ${code}`);
    };

    const receipt_path = 'atris/runs/mission-step.json';
    const tick = { verifier_passed: true, tick_index: 1 };
    const verifier_result = { passed: true, status: 0, command: 'check' };
    const mission = { id: 'm-1', status: 'complete', verifier: 'check', verifier_result, last_tick_index: 1, receipt_path };
    const result = { ok: true, action: 'mission_tick', mission, tick, verifier_result, receipt_path };
    const proof = { schema: 'atris.mission_receipt.v1', mission_id: mission.id, result: { passed: true, tick, verifier_result } };
    fs.mkdirSync(path.dirname(receipt_path), { recursive: true });
    const save = value => fs.writeFileSync(receipt_path, JSON.stringify(value));
    save(proof);
    let response = result;
    spawnSyncHandler = (_file, args) => {
      const argv = Array.isArray(args) ? args : [];
      if (argv.includes('doctor')) {
        return {
          status: 0,
          stdout: JSON.stringify({
            checked_count: 1,
            findings: [{ code: 'stale_ready_receipt', mission_id: 'm-1' }],
          }),
          stderr: '',
        };
      }
      if (argv.includes('tick')) {
        return {
          status: 0,
          stdout: JSON.stringify(response),
          stderr: '',
        };
      }
      return { status: 0, stdout: '{}', stderr: '' };
    };

    const code = await driveCommand(['--json']);
    assert.equal(code, 0);

    const payload = JSON.parse(lines.join('\n'));
    assert.equal(payload.fixed, 1);
    assert.equal(payload.disengagements, 0);

    async function expectUnresolved() {
      lines.length = 0;
      await driveCommand(['--json']);
      const report = JSON.parse(lines.join('\n'));
      assert.equal(report.fixed, 0);
      assert.equal(report.disengagement_detail[0].reason, 'verify_tick_failed');
    }
    for (const patch of [
      { mission: { ...mission, id: 'other' } },
      { mission: { ...mission, status: 'paused' } },
      { tick: { ...tick, verifier_passed: false } },
      { verifier_result: { passed: true, status: 1 } },
      { verifier_result: { passed: true, referee: { passed: false } } },
      { tick: { ...tick, tick_index: 2 } },
    ]) {
      response = { ...result, ...patch };
      await expectUnresolved();
    }
    response = { ok: true };
    await expectUnresolved();
    response = result;
    for (const changed of [
      { ...proof, mission_id: 'other' },
      { ...proof, result: { ...proof.result, passed: false } },
      { ...proof, result: { ...proof.result, tick: { ...tick, tick_index: 0 } } },
    ]) {
      save(changed);
      await expectUnresolved();
    }
    fs.unlinkSync(receipt_path);
    await expectUnresolved();
  } finally {
    spawnSyncHandler = null;
    console.log = origLog;
    process.exit = origExit;
    process.chdir(prevCwd);
    if (prevHome !== undefined) {
      process.env.HOME = prevHome;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
