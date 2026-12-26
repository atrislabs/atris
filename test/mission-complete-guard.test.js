const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { runMissionCli: runCli, runMissionGit: runGit, jsonErrorDetail } = require('./helpers/mission-json');

const PASSING_VERIFIER = `${process.execPath} -e "process.exit(0)"`;
const FAILING_VERIFIER = `${process.execPath} -e "process.exit(1)"`;

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'atris-mission-complete-guard-test-'));
}

function cleanupTempDir(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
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

function startMission(dir, title, extraArgs = []) {
  const res = runCli(['mission', 'start', '--no-verify', title, '--owner', 'mission-lead', '--json', ...extraArgs], { cwd: dir });
  assert.equal(res.status, 0, res.stderr || res.stdout);
  return JSON.parse(res.stdout).mission;
}

function tickMission(dir, missionId, extraArgs = []) {
  const res = runCli(['mission', 'tick', missionId, '--json', ...extraArgs], { cwd: dir });
  assert.equal(res.status, 0, res.stderr || res.stdout);
  return JSON.parse(res.stdout);
}

function completeMission(dir, missionId, proof, extraArgs = []) {
  return runCli(['mission', 'complete', missionId, '--proof', proof, '--json', ...extraArgs], { cwd: dir });
}

function missionById(dir, missionId) {
  const res = runCli(['mission', 'list', '--json'], { cwd: dir });
  assert.equal(res.status, 0, res.stderr || res.stdout);
  const payload = JSON.parse(res.stdout);
  return (payload.missions || []).find((mission) => mission.id === missionId) || null;
}

test('free-text proof on a verifier mission is rejected until the verifier passes', () => {
  const dir = makeTempDir();
  try {
    initWorkspace(dir);
    const mission = startMission(dir, 'guarded mission', ['--verify', PASSING_VERIFIER]);

    const res = completeMission(dir, mission.id, 'trust me, it works');
    assert.notEqual(res.status, 0, 'completion must fail without verifier evidence');
    const payload = JSON.parse(res.stdout);
    assert.equal(payload.ok, false);
    assert.match(jsonErrorDetail(payload), /verifier/i);

    const saved = missionById(dir, mission.id);
    assert.notEqual(saved.status, 'complete', 'mission must stay open after rejected completion');
  } finally {
    cleanupTempDir(dir);
  }
});

test('a passing tick receipt is accepted as completion proof', () => {
  const dir = makeTempDir();
  try {
    initWorkspace(dir);
    const mission = startMission(dir, 'provable mission', ['--verify', PASSING_VERIFIER]);
    const tick = tickMission(dir, mission.id, ['--verify']);
    assert.equal(tick.verifier_result.passed, true);
    assert.ok(tick.receipt_path, 'verified tick must produce a receipt');

    const res = completeMission(dir, mission.id, tick.receipt_path);
    assert.equal(res.status, 0, res.stderr || res.stdout);
    const payload = JSON.parse(res.stdout);
    assert.equal(payload.ok, true);
    assert.equal(payload.mission.status, 'complete');
    assert.equal(payload.mission.completion_gate.ok, true);
    assert.equal(payload.mission.completion_gate.source, 'receipt');
  } finally {
    cleanupTempDir(dir);
  }
});

test('a receipt belonging to another mission is rejected', () => {
  const dir = makeTempDir();
  try {
    initWorkspace(dir);
    const missionA = startMission(dir, 'mission with real proof', ['--verify', PASSING_VERIFIER]);
    const tickA = tickMission(dir, missionA.id, ['--verify']);
    assert.equal(tickA.verifier_result.passed, true);

    const missionB = startMission(dir, 'mission borrowing proof', ['--verify', PASSING_VERIFIER]);
    const res = completeMission(dir, missionB.id, tickA.receipt_path);
    assert.notEqual(res.status, 0, 'cross-mission receipt must be rejected');
    const payload = JSON.parse(res.stdout);
    assert.equal(payload.ok, false);
    assert.match(jsonErrorDetail(payload), /mission/i);

    const saved = missionById(dir, missionB.id);
    assert.notEqual(saved.status, 'complete');
  } finally {
    cleanupTempDir(dir);
  }
});

test('a failing tick receipt is rejected as completion proof', () => {
  const dir = makeTempDir();
  try {
    initWorkspace(dir);
    const mission = startMission(dir, 'blocked mission', ['--verify', FAILING_VERIFIER]);
    const tick = tickMission(dir, mission.id, ['--verify']);
    assert.equal(tick.verifier_result.passed, false);
    assert.ok(tick.receipt_path, 'failed tick still writes a receipt');

    const res = completeMission(dir, mission.id, tick.receipt_path);
    assert.notEqual(res.status, 0, 'failing receipt must be rejected');
    const payload = JSON.parse(res.stdout);
    assert.equal(payload.ok, false);

    const saved = missionById(dir, mission.id);
    assert.notEqual(saved.status, 'complete');
  } finally {
    cleanupTempDir(dir);
  }
});

test('--force overrides the gate and records the forced completion', () => {
  const dir = makeTempDir();
  try {
    initWorkspace(dir);
    const mission = startMission(dir, 'operator override mission', ['--verify', FAILING_VERIFIER]);

    const res = completeMission(dir, mission.id, 'operator decision: shipping anyway', ['--force']);
    assert.equal(res.status, 0, res.stderr || res.stdout);
    const payload = JSON.parse(res.stdout);
    assert.equal(payload.ok, true);
    assert.equal(payload.mission.status, 'complete');
    assert.equal(payload.mission.completion_gate.forced, true);
    assert.match(payload.landing.happened, /operator override/);
    assert.doesNotMatch(JSON.stringify(payload.landing), /verifier passed|passing verifier receipt|completion proof is attached/i);
  } finally {
    cleanupTempDir(dir);
  }
});

test('missions without a verifier complete with free-text proof as before', () => {
  const dir = makeTempDir();
  try {
    initWorkspace(dir);
    const mission = startMission(dir, 'legacy honor-system mission');

    const res = completeMission(dir, mission.id, 'shipped the doc update');
    assert.equal(res.status, 0, res.stderr || res.stdout);
    const payload = JSON.parse(res.stdout);
    assert.equal(payload.ok, true);
    assert.equal(payload.mission.status, 'complete');
    assert.equal(payload.mission.completion_gate.source, 'no_verifier');
  } finally {
    cleanupTempDir(dir);
  }
});

test('a nested pass cannot rescue a failed or forced mission receipt', t => {
  const dir = makeTempDir();
  t.after(() => cleanupTempDir(dir));
  initWorkspace(dir);
  const mission = startMission(dir, 'check both decisions', ['--verify', PASSING_VERIFIER]);
  const tick = tickMission(dir, mission.id, ['--verify']);
  const file = path.resolve(dir, tick.receipt_path);
  const receipt = JSON.parse(fs.readFileSync(file, 'utf8'));
  for (const change of [
    { result: { passed: false, verifier_result: { passed: true } } },
    { result: { verifier_result: { passed: false }, tick: { verifier_passed: true } } },
    { completion_gate: { forced: true } },
    { verifier: FAILING_VERIFIER },
    { verifier: null, result: { passed: true } },
    { result: { passed: true, tick: { tick_index: 0, verifier_passed: true } } },
    { result: { passed: true, verifier_result: { status: 1, passed: true } } },
    { result: { passed: true, verifier_result: { status: 0, passed: true, referee: { passed: false } } } },
    { result: { passed: true, tick: { verifier_passed: true, referee_result: { passed: false } } } },
  ]) {
    fs.writeFileSync(file, JSON.stringify({ ...receipt, ...change }));
    const res = completeMission(dir, mission.id, tick.receipt_path);
    assert.notEqual(res.status, 0, JSON.stringify(change));
    assert.equal(JSON.parse(res.stdout).ok, false);
    assert.notEqual(missionById(dir, mission.id).status, 'complete');
  }
});

test('a previous pass cannot complete the mission after a more recent check failed', t => {
  const dir = makeTempDir();
  t.after(() => cleanupTempDir(dir));
  initWorkspace(dir);
  const verifier = `${process.execPath} -e "process.exit(require('fs').existsSync('blocked') ? 1 : 0)"`;
  const mission = startMission(dir, 'verify order readiness', ['--verify', verifier]);
  const first = tickMission(dir, mission.id, ['--verify']);
  assert.equal(first.verifier_result.passed, true);
  fs.writeFileSync(path.join(dir, 'blocked'), 'orders on hold');
  const second = tickMission(dir, mission.id, ['--verify']);
  assert.equal(second.verifier_result.passed, false);
  const res = completeMission(dir, mission.id, first.receipt_path);
  assert.notEqual(res.status, 0, 'previous receipt must not override a failing check');
  assert.notEqual(missionById(dir, mission.id).status, 'complete');
});

test('changing the verifier retires both the previous receipt and the stored pass', t => {
  const dir = makeTempDir();
  t.after(() => cleanupTempDir(dir));
  initWorkspace(dir);
  const mission = startMission(dir, 'check replacement verifier', ['--verify', PASSING_VERIFIER]);
  const pass = tickMission(dir, mission.id, ['--verify']);
  assert.equal(pass.verifier_result.passed, true);
  const next = `${process.execPath} -e "require('node:fs').accessSync('base.txt')"`;
  const changed = runCli(['mission', 'set-verifier', mission.id, next, '--json'], { cwd: dir });
  assert.equal(changed.status, 0, changed.stderr || changed.stdout);
  assert.notEqual(completeMission(dir, mission.id, 'the old check passed').status, 0);
  assert.notEqual(completeMission(dir, mission.id, pass.receipt_path).status, 0);
  const fresh = tickMission(dir, mission.id, ['--verify']);
  assert.equal(fresh.verifier_result.command, next);
  assert.equal(fresh.verifier_result.passed, true);
  assert.equal(completeMission(dir, mission.id, fresh.receipt_path).status, 0);
});

test('a missing or unreadable receipt cannot borrow a previous pass from state', t => {
  const dir = makeTempDir();
  t.after(() => cleanupTempDir(dir));
  initWorkspace(dir);
  const mission = startMission(dir, 'check saved proof', ['--verify', PASSING_VERIFIER]);
  const tick = tickMission(dir, mission.id, ['--verify']);
  const file = path.resolve(dir, tick.receipt_path);
  const saved = fs.readFileSync(file);
  assert.notEqual(completeMission(dir, mission.id, 'missing.json').status, 0);
  fs.writeFileSync(file, '{');
  assert.notEqual(completeMission(dir, mission.id, tick.receipt_path).status, 0);
  assert.notEqual(completeMission(dir, mission.id, 'it passed earlier').status, 0);
  fs.writeFileSync(file, saved);
  const done = completeMission(dir, mission.id, 'review the check');
  assert.equal(done.status, 0, done.stderr || done.stdout);
  assert.equal(JSON.parse(done.stdout).mission.completion_gate.receipt_path, tick.receipt_path);
});

test('the checked tree must still match at completion, including uncommitted changes', t => {
  const dir = makeTempDir();
  t.after(() => cleanupTempDir(dir));
  initWorkspace(dir);
  const mission = startMission(dir, 'verify the current checkout', ['--verify', PASSING_VERIFIER]);
  const checked = tickMission(dir, mission.id, ['--verify']);
  const receipt = JSON.parse(fs.readFileSync(path.resolve(dir, checked.receipt_path)));
  assert.equal(receipt.clean, true);
  assert.ok(receipt.git_tree);
  fs.writeFileSync(path.join(dir, 'base.txt'), 'changed after the check\n');
  assert.notEqual(completeMission(dir, mission.id, checked.receipt_path).status, 0);
  runGit(['commit', '-am', 'new version'], dir);
  assert.notEqual(completeMission(dir, mission.id, 'old state').status, 0);
  const fresh = tickMission(dir, mission.id, ['--verify']);
  const done = completeMission(dir, mission.id, fresh.receipt_path);
  assert.equal(done.status, 0, done.stderr || done.stdout);
});

for (const verb of ['tick', 'run']) {
  for (const restored of [false, true]) {
    test('mission ' + verb + ' rejects a check changed while running (restored=' + restored + ')', t => {
      const dir = makeTempDir();
      t.after(() => cleanupTempDir(dir));
      initWorkspace(dir);
      const mission = startMission(dir, 'Count loaves', ['--verify', 'node check.cjs', '--runner', 'manual']);
      // Simulate the owner changing the check before its old process exits.
      const changed = { ...mission, verifier: 'node next.cjs', verifier_result: null };
      fs.writeFileSync(path.join(dir, 'check.cjs'), `
        const fs = require('node:fs');
        const row = ${JSON.stringify(changed)};
        const save = () => fs.appendFileSync('.atris/state/missions.jsonl',
          JSON.stringify({ ...row, verifier_changed_at: new Date().toISOString() }) + '\\n');
        save();
        if (${restored}) { row.verifier = 'node check.cjs'; save(); }
      `);
      const flags = verb === 'run' ? ['--no-claude', '--no-drain', '--max-ticks', '2'] : ['--verify'];
      const res = runCli(['mission', verb, mission.id, ...flags, '--complete-on-pass', '--json'], { cwd: dir });
      assert.equal(res.status, 0, res.stderr || res.stdout);
      const saved = missionById(dir, mission.id);
      assert.equal(saved.status, 'blocked');
      assert.equal(saved.verifier, restored ? 'node check.cjs' : 'node next.cjs');
      assert.equal(saved.last_tick_index, 1);
      assert.equal(saved.verifier_result.passed, false);
      assert.match(saved.next_action, /check changed/);
      const proof = JSON.parse(fs.readFileSync(path.join(dir, saved.receipt_path), 'utf8'));
      assert.equal(proof.result.passed, false);
      assert.equal(proof.result.tick.verifier_passed, false);
      assert.match(proof.result.landing.checked, /check changed/);
      assert.match(proof.result.landing.tested, /check changed/);
      assert.equal(completeMission(dir, mission.id, saved.receipt_path).status, 2);
      fs.writeFileSync(path.join(dir, restored ? 'check.cjs' : 'next.cjs'), 'process.exit(0)');
      tickMission(dir, mission.id, ['--verify', '--complete-on-pass']);
      assert.equal(missionById(dir, mission.id).status, 'complete');
    });
  }
}

test('completion and review require the same project receipt as Element', { skip: process.platform === 'win32' }, t => {
  const dir = makeTempDir();
  const archive = makeTempDir();
  t.after(() => { cleanupTempDir(dir); cleanupTempDir(archive); });
  initWorkspace(dir);
  const mission = startMission(dir, 'Check local inventory', ['--verify', PASSING_VERIFIER]);
  const tick = tickMission(dir, mission.id, ['--verify']);
  const rel = tick.receipt_path;
  const file = path.resolve(dir, rel);
  const moved = path.join(archive, 'saved.json');
  fs.renameSync(file, moved);
  fs.symlinkSync(moved, file);
  const { extractReceiptEvidence, findCachedMissionStepReceipt } = require('../lib/receipt-evidence');
  const review = () => extractReceiptEvidence(rel, dir);
  const resume = () => findCachedMissionStepReceipt(dir, { missionId: mission.id, tickIndex: 1 });
  assert.equal(completeMission(dir, mission.id, rel).status, 2);
  assert.equal(completeMission(dir, mission.id, 'Checked inventory').status, 2);
  assert.equal(review().all_passing, false);
  assert.deepEqual(review().missing, [rel]);
  assert.equal(resume(), null);
  fs.unlinkSync(file);
  fs.renameSync(moved, file);
  assert.equal(review().all_passing, true);
  assert.equal(resume().receipt_path, rel);
  assert.equal(completeMission(dir, mission.id, file).status, 0);
});

test('doctor and Element withhold a ready pass that disagrees with its receipt', t => {
  const dir = makeTempDir();
  t.after(() => cleanupTempDir(dir));
  initWorkspace(dir);
  const mission = startMission(dir, 'Count deliveries', ['--verify', PASSING_VERIFIER]);
  const first = tickMission(dir, mission.id, ['--verify']);
  const file = path.resolve(dir, first.receipt_path);
  const receipt = JSON.parse(fs.readFileSync(file, 'utf8'));
  const doctor = () => JSON.parse(runCli(['mission', 'doctor', '--local', '--json'], { cwd: dir }).stdout).findings;
  const panel = () => JSON.parse(runCli(['element', 'loops', '--json'], { cwd: dir }).stdout).missions.find(r => r.id === mission.id);
  assert.deepEqual(doctor(), []);
  for (const patch of [
    { mission_id: 'other' },
    { schema: 'atris.task_receipt.v1' },
    { result: { ...receipt.result, tick: {} } },
    { verifier: FAILING_VERIFIER },
    { completion_gate: { forced: true } },
    { result: { ...receipt.result, passed: false } },
    { result: { ...receipt.result, tick: { ...receipt.result.tick, tick_index: 9 } } },
    { result: { ...receipt.result, verifier_result: { ...receipt.result.verifier_result, referee: { passed: false } } } },
  ]) {
    fs.writeFileSync(file, JSON.stringify({ ...receipt, ...patch }));
    assert.equal(doctor()[0]?.code, 'stale_ready_receipt', JSON.stringify(Object.keys(patch)));
    const row = panel();
    assert.equal(row.landed, null);
    assert.match(row.blocker, /check again/);
    assert.equal(completeMission(dir, mission.id, first.receipt_path).status, 2);
  }
  fs.writeFileSync(file, JSON.stringify(receipt));
  assert.deepEqual(doctor(), []);
  assert.equal(panel().blocker, null);
});

test('a plain folder must still contain the result checked by the mission', t => {
  const dir = makeTempDir();
  t.after(() => cleanupTempDir(dir));
  fs.mkdirSync(path.join(dir, 'atris'));
  const output = path.join(dir, 'orders.txt');
  fs.writeFileSync(output, 'two');
  const check = `${process.execPath} -e "process.exit(require('fs').readFileSync('orders.txt','utf8')==='two'?0:1)"`;
  const args = ['mission', 'run', 'Count orders', '--native-goal-status', 'active',
    '--native-goal-objective', 'Count orders', '--verify', check];
  const mission = JSON.parse(runCli([...args, '--json'], { cwd: dir }).stdout).mission;
  const first = tickMission(dir, mission.id, ['--verify']);
  const panel = () => JSON.parse(runCli(['element', 'loops', '--json'], { cwd: dir }).stdout).missions[0];
  assert.equal(panel().blocker, null);
  const file = path.join(dir, first.receipt_path);
  const original = fs.readFileSync(file, 'utf8');
  const old = JSON.parse(original);
  assert.match(old.folder_stamp, /^[a-f0-9]{64}$/);
  delete old.folder_stamp;
  fs.writeFileSync(file, JSON.stringify(old));
  assert.equal(completeMission(dir, mission.id, first.receipt_path).status, 2);
  fs.writeFileSync(file, original);
  fs.writeFileSync(output, 'six');
  assert.equal(completeMission(dir, mission.id, first.receipt_path).status, 2);
  assert.match(panel().blocker, /check again/);
  const resumed = runCli(args, { cwd: dir });
  assert.match(resumed.stdout, /Continuing mission[\s\S]*Check again before finishing/);
  assert.doesNotMatch(resumed.stdout, /last check passed/);
  fs.unlinkSync(output);
  assert.equal(completeMission(dir, mission.id, 'use the last pass').status, 2);
  fs.writeFileSync(output, 'two');
  const fresh = tickMission(dir, mission.id, ['--verify']);
  assert.equal(panel().blocker, null);
  assert.equal(completeMission(dir, mission.id, fresh.receipt_path).status, 0);
});

test('a dirty Git checkout cannot reuse a pass after another edit, staging or deleting a result', t => {
  const dir = makeTempDir();
  t.after(() => cleanupTempDir(dir));
  initWorkspace(dir);
  const file = path.join(dir, 'base.txt');
  fs.writeFileSync(file, 'two');
  const mission = startMission(dir, 'Review local edits', ['--verify', PASSING_VERIFIER]);
  const panel = () => JSON.parse(runCli(['element', 'loops', '--json'], { cwd: dir }).stdout).missions[0];
  const check = () => tickMission(dir, mission.id, ['--verify']).receipt_path;
  const first = check();
  assert.equal(panel().blocker, null);
  const saved = path.join(dir, first);
  const text = fs.readFileSync(saved, 'utf8');
  const old = JSON.parse(text);
  assert.equal(old.git_tree, null);
  assert.equal(old.clean, false);
  assert.match(old.dirty_stamp, /^[a-f0-9]{64}$/);
  delete old.dirty_stamp;
  fs.writeFileSync(saved, JSON.stringify(old));
  assert.equal(completeMission(dir, mission.id, first).status, 2);
  fs.writeFileSync(saved, text);
  fs.writeFileSync(file, 'six');
  assert.equal(completeMission(dir, mission.id, first).status, 2);
  assert.match(panel().blocker, /check again/);
  const second = check();
  runGit(['add', 'base.txt'], dir);
  assert.equal(completeMission(dir, mission.id, second).status, 2);
  const output = path.join(dir, 'new orders.txt');
  fs.writeFileSync(output, 'today');
  const third = check();
  fs.unlinkSync(output);
  assert.equal(completeMission(dir, mission.id, 'previous pass').status, 2);
  const fresh = check();
  assert.notEqual(third, fresh);
  assert.equal(completeMission(dir, mission.id, fresh).status, 0);
});

for (const verb of ['tick', 'run']) {
  test('automatic ' + verb + ' holds an unverifiable checkout until a new check passes', t => {
    const dir = makeTempDir();
    t.after(() => cleanupTempDir(dir));
    initWorkspace(dir);
    const mission = startMission(dir, 'Check the local order count', ['--verify', PASSING_VERIFIER]);
    const flags = verb === 'run' ? ['--no-claude', '--no-drain', '--max-ticks', '1'] : ['--verify'];
    const auto = () => {
      const result = runCli(['mission', verb, mission.id, ...flags, '--complete-on-pass', '--json'], { cwd: dir });
      assert.equal(result.status, 0, result.stderr || result.stdout);
      return missionById(dir, mission.id);
    };
    runGit(['update-index', '--assume-unchanged', 'base.txt'], dir);
    const held = auto();
    assert.equal(held.verifier_result.passed, true);
    assert.equal(held.status, 'ready');
    assert.match(held.next_action, /check again/i);
    assert.equal(completeMission(dir, mission.id, held.receipt_path).status, 2);
    const panel = JSON.parse(runCli(['element', 'loops', '--json'], { cwd: dir }).stdout).missions[0];
    assert.match(panel.blocker, /check again/);
    runGit(['update-index', '--no-assume-unchanged', 'base.txt'], dir);
    assert.equal(auto().status, 'complete');
  });
}
