'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  listMissions,
  markMissionReviewReady,
  startMission,
} = require('../commands/mission');

function withTempRoot(run) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-one-lap-mission-ready-'));
  const previous = process.cwd();
  fs.mkdirSync(path.join(root, 'atris', 'runs'), { recursive: true });
  process.chdir(root);
  try { return run(root); } finally {
    process.chdir(previous);
    fs.rmSync(root, { recursive: true, force: true });
  }
}

function validReceipt(missionId, taskId = 'CLI-TEST') {
  const verifier = { command: 'node --test', passed: true, status: 0, output: 'pass 1' };
  return {
    schema: 'atris.dispatch_receipt.v1',
    review_only: true,
    tasks: [taskId],
    ready: [{
      task: taskId,
      engine: 'codex',
      review_recorded: true,
      verifier_result: verifier,
    }],
    context: { source: 'one_lap', mission_id: missionId },
    result: {
      kind: 'dispatch_review_ready',
      passed: true,
      verifier_result: verifier,
      master_boundary_enforced: true,
      master_unchanged: true,
      validator_result: {
        engine: 'claude',
        executor_engine: 'codex',
        independent: true,
        passed: true,
        worktree_unchanged: true,
      },
    },
  };
}

test('mission Review gate rejects arbitrary receipts and frozen-verifier replacement', () => withTempRoot((root) => {
  const started = startMission([
    'test one-lap mission',
    '--owner', 'mission-lead',
    '--runner', 'codex',
    '--verify', 'node --test',
    '--json',
  ], { silent: true });
  const mission = started.mission;
  const receiptPath = path.join(root, 'atris', 'runs', 'dispatch-test.json');
  fs.writeFileSync(receiptPath, JSON.stringify({
    schema: 'anything.at.all',
    result: { passed: true, verifier_result: { command: 'node --test', passed: true } },
  }));
  assert.throws(() => markMissionReviewReady(mission.id, {
    verifier: 'node --test',
    receiptPath,
    taskId: 'CLI-TEST',
  }, root), /does not belong to this one-lap mission and task/);

  const receipt = validReceipt(mission.id);
  receipt.result.verifier_result.command = 'git diff --check';
  receipt.ready[0].verifier_result.command = 'git diff --check';
  fs.writeFileSync(receiptPath, JSON.stringify(receipt));
  assert.throws(() => markMissionReviewReady(mission.id, {
    verifier: 'git diff --check',
    receiptPath,
    taskId: 'CLI-TEST',
  }, root), /frozen mission verifier/);
  assert.equal(listMissions(root).find((row) => row.id === mission.id).status, 'planning');
}));

test('mission Review gate accepts only the matching fully proven one-lap receipt', () => withTempRoot((root) => {
  const started = startMission([
    'valid one-lap mission',
    '--owner', 'mission-lead',
    '--runner', 'codex',
    '--verify', 'node --test',
    '--json',
  ], { silent: true });
  const receiptPath = path.join(root, 'atris', 'runs', 'dispatch-valid.json');
  fs.writeFileSync(receiptPath, JSON.stringify(validReceipt(started.mission.id)));
  const ready = markMissionReviewReady(started.mission.id, {
    verifier: 'node --test',
    receiptPath,
    taskId: 'CLI-TEST',
    worktree: '/tmp/isolated',
  }, root);
  assert.equal(ready.status, 'ready');
  assert.equal(ready.verifier, 'node --test');
  assert.equal(ready.receipt_path, 'atris/runs/dispatch-valid.json');
}));

test('drive cannot replace missing isolated review with a passing local check', () => withTempRoot(root => {
  const verifier = 'node check.cjs';
  fs.writeFileSync('check.cjs', "require('fs').writeFileSync('local-check-ran', 'yes')");
  const { mission } = startMission(['Isolated inventory change', '--owner', 'mission-lead', '--runner', 'manual',
    '--verify', verifier, '--json'], { silent: true });
  const receiptPath = path.join(root, 'atris', 'runs', 'dispatch-count.json');
  const receipt = validReceipt(mission.id);
  receipt.result.verifier_result.command = verifier;
  const save = value => fs.writeFileSync(receiptPath, JSON.stringify(value));
  save(receipt);
  markMissionReviewReady(mission.id, { verifier, receiptPath, taskId: 'CLI-TEST' }, root);
  const run = (...args) => require('node:child_process').spawnSync(process.execPath,
    [path.resolve(__dirname, '../bin/atris.js'), ...args, '--json'], {
      cwd: root, encoding: 'utf8', timeout: 15000, env: {
        HOME: root, USER: 'owner', PATH: process.env.PATH, ATRIS_TASKS_DB: path.join(root, 'tasks.db'), ATRIS_SKIP_UPDATE_CHECK: '1',
      },
    });
  const card = () => JSON.parse(run('element', 'loops').stdout).missions.find(row => row.id === mission.id);
  const findings = () => JSON.parse(run('mission', 'doctor', '--local').stdout).findings;
  assert.deepEqual(findings(), []);
  fs.unlinkSync(receiptPath);
  assert.match(card().blocker, /independent review/);
  const drive = JSON.parse(run('drive').stdout);
  assert.equal(drive.fixed, 0);
  assert.equal(drive.disengagement_detail[0].reason, 'isolated_review_required');
  assert.equal(fs.existsSync('local-check-ran'), false);
  const complete = () => run('mission', 'complete', mission.id, '--proof', 'checked inventory');
  assert.equal(complete().status, 2);
  for (const invalid of [
    { ...receipt, note: 'replacement with otherwise valid checks' },
    { ...receipt, context: { ...receipt.context, mission_id: 'other' } },
    validReceipt(mission.id, 'OTHER'),
    { ...receipt, result: { ...receipt.result, master_unchanged: false } },
    { ...receipt, result: { ...receipt.result, validator_result: { ...receipt.result.validator_result, independent: false } } },
  ]) {
    invalid.result.verifier_result.command = verifier;
    save(invalid);
    assert.equal(findings()[0].code, 'isolated_review_required');
    assert.equal(complete().status, 2);
  }
  save(receipt);
  assert.deepEqual(findings(), []);
  assert.equal(card().blocker, null);
  assert.equal(complete().status, 0);
}));

test('isolated review checks the actual builder and rejects conflicting validator evidence', () => withTempRoot(root => {
  const { checkIsolatedReview, receiptVerifierPassed } = require('../lib/receipt-evidence');
  const file = path.join(root, 'atris/runs/dispatch-check.json');
  const check = receipt => {
    fs.writeFileSync(file, JSON.stringify(receipt));
    return checkIsolatedReview({ id: 'inventory' }, root, file, 'CLI-TEST', 'node --test');
  };
  const valid = validReceipt('inventory');
  valid.result.validator_result.verdict = 'signoff';
  valid.result.validator_result.exit_code = 0;
  assert.ok(check(valid));
  assert.equal(receiptVerifierPassed(valid), true);
  assert.equal(receiptVerifierPassed({ ...valid, review_only: false }), false);
  for (const edit of [
    (v, row) => { delete v.executor_engine; delete row.engine; },
    v => { v.engine = ' CODEX '; },
    v => { v.engine = {}; },
    (v, row, receipt) => { receipt.validator_result = { ...v, verdict: 'reject' }; },
    (v, row, receipt) => { receipt.ready.push({ ...row, engine: 'claude' }); },
    v => { v.verdict = 'reject'; },
    v => { v.exit_code = 1; },
    (v, row) => { row.engine = 'claude'; },
    (v, row) => { row.validator_result = { ...v, passed: false }; },
    (v, row) => { row.validator_result = { ...v, engine: 'cursor' }; },
  ]) {
    const receipt = structuredClone(valid);
    edit(receipt.result.validator_result, receipt.ready[0], receipt);
    assert.throws(() => check(receipt), /independent validator/, String(edit));
    assert.equal(receiptVerifierPassed(receipt), false, String(edit));
  }
}));

test('resuming a reviewed lap needs its original receipt and cannot skip a later failure', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-review-resume-'));
  const previous = process.cwd();
  t.after(() => { process.chdir(previous); fs.rmSync(root, { recursive: true, force: true }); });
  process.chdir(root);
  fs.mkdirSync('atris/runs', { recursive: true });
  const task = { display_id: 'CLI-TEST', title: 'Count loaves', status: 'review' };
  const { mission } = startMission([task.title, '--owner', 'mission-lead', '--runner', 'manual',
    '--verify', 'node --test', '--json'], { silent: true });
  const wish = { id: 'wish-count', text: task.title, status: 'delegated', task_id: task.display_id, mission_id: mission.id };
  fs.writeFileSync('.atris/state/wishes.jsonl', JSON.stringify(wish) + '\n');
  const receipt = validReceipt(mission.id);
  receipt.context.wish_id = wish.id;
  receipt.ready[0].change = { proof_ref: 'refs/atris/one-lap/test', proof_tree: 'tree', source_commit: 'commit' };
  const file = 'atris/runs/dispatch-2026-12-24.json';
  const later = 'atris/runs/dispatch-2026-12-25.json';
  const save = (name, value) => fs.writeFileSync(name, JSON.stringify(value));
  const resume = async expected => {
    let result;
    const code = await require('../commands/one-lap').runOneLap(task.title, {
      root, quiet: true, onResult: value => { result = value; },
      ownCli(args) {
        assert.deepEqual(args, ['task', 'show', task.display_id, '--json']);
        return { status: 0, stdout: JSON.stringify(task), stderr: '' };
      },
      progress() { assert.fail('resume must not start a new build'); },
    });
    assert.equal(result.resumed, true);
    assert.equal(result.status, expected);
    assert.equal(code, expected === 'done' ? 0 : 1);
    if (expected === 'done') assert.equal(result.receipt, file);
    if (expected === 'done') assert.deepEqual(result.reviewed_change, receipt.ready[0].change);
  };
  save(file, receipt);
  await resume('stuck');
  const saved = markMissionReviewReady(mission.id, { verifier: 'node --test', receiptPath: file, taskId: task.display_id }, root);
  const gate = () => require('../lib/receipt-evidence').isolatedReviewGate(saved, root);
  await resume('done');
  save(file, { ...receipt, note: 'replacement' });
  await resume('stuck');
  fs.unlinkSync(file);
  save(later, receipt);
  await resume('stuck');
  fs.renameSync(later, file);
  await resume('done');
  save(later, { ...receipt, result: { ...receipt.result, passed: false } });
  await resume('stuck');
  assert.equal(gate().ok, false);
  save(later, { ...receipt, tasks: ['OTHER'] });
  assert.equal(gate().ok, true);
  assert.equal('receipt' in gate(), false);
  await resume('done');
});

test('review cards, task evidence and missions agree on incomplete one-lap work', () => withTempRoot(root => {
  const { checkIsolatedReview, extractReceiptEvidence } = require('../lib/receipt-evidence');
  const { receiptProblem } = require('../lib/receipt-block');
  const file = 'atris/runs/dispatch-2026-12-25.json';
  function inspect(edit) {
    const receipt = JSON.parse(JSON.stringify(validReceipt('count')));
    edit(receipt, receipt.ready[0]);
    fs.writeFileSync(file, JSON.stringify(receipt));
    let accepted = true;
    try { checkIsolatedReview({ id: 'count' }, root, file, 'CLI-TEST', 'node --test'); }
    catch { accepted = false; }
    const evidence = extractReceiptEvidence(file, root).receipts[0];
    return [accepted, evidence.verifier_passed, receiptProblem(receipt)];
  }
  assert.deepEqual(inspect(() => {}), [true, true, null]);
  for (const edit of [
    (r, row) => { row.verifier_result.status = 1; },
    (r, row) => { row.verifier_result.referee = { passed: false }; },
    (r, row) => { row.review_recorded = false; },
    (r, row) => { row.verifier_result.command = 'other'; },
    (r, row) => { delete row.verifier_result.status; },
    r => { r.tasks = ['OTHER']; },
    r => { r.tasks.push('OTHER'); },
    r => { r.tasks.push('CLI-TEST'); },
    r => { r.paused = [{ task: 'CLI-TEST', stage: 'validation_rejected' }]; },
    r => { delete r.ready; },
    r => { delete r.ready; delete r.tasks; },
    r => { r.result.kind = 'dispatch_landed'; },
  ]) assert.deepEqual(inspect(edit), [false, false, 'failed'], String(edit));
}));
