'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createSqliteStore } = require('../lib/campaign-store');
const { runCli } = require('./helpers/cli-command');

function fixture(t) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-manual-campaign-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const member = path.join(cwd, 'atris', 'team', 'builder');
  fs.mkdirSync(member, { recursive: true });
  fs.writeFileSync(path.join(member, 'MEMBER.md'), '# Builder\n');
  const env = {
    HOME: cwd, ATRIS_AGENT_ID: 'builder', GIT_CEILING_DIRECTORIES: cwd,
    ATRIS_CAMPAIGN_DB: path.join(cwd, 'campaign.db'), ATRIS_TASKS_DB: path.join(cwd, 'tasks.db'),
  };
  function cli(args, status = 0) {
    const result = runCli([...args, '--json'], { cwd, env });
    assert.equal(result.status, status, result.stderr || result.stdout.slice(0, 500));
    return JSON.parse(result.stdout);
  }
  const campaign = (verb, id, status) => cli(['campaign', verb, id, '--as', 'builder'], status);
  const create = id => cli(['campaign', 'start', 'Check the finished work', '--id', id, '--judge', 'test -f final.ok', '--as', 'builder']);
  const start = (id, extra = [], status, objective = 'Verify the local change') => cli([
    'mission', 'start', objective, '--owner', 'builder', '--runner', 'manual', '--reserve', '0',
    '--verify', 'touch verifier.ran && test -f partial.ok', ...(id ? ['--campaign', id] : []), ...extra,
  ], status);
  const tick = (id, status) => cli(['mission', 'tick', id, '--verify', '--complete-on-pass', '--full'], status);
  create('cmp-one');
  return { cwd, env, create, campaign, start, tick };
}

test('the same owner and objective reuse a mission only in the requested campaign', t => {
  const { create, campaign, start } = fixture(t);
  create('cmp-two');
  const first = start('cmp-one').mission;
  const second = start('cmp-two').mission;
  assert.equal(second.campaign_id, 'cmp-two');
  assert.notEqual(first.id, second.id);
  const plain = start().mission;
  assert.equal(plain.campaign_id, undefined);
  assert.equal(start('cmp-one').mission.id, first.id);
  assert.equal(start('cmp-two').mission.id, second.id);
  assert.equal(start().mission.id, plain.id);
  assert.deepEqual(campaign('show', 'cmp-two').campaign.missions.map(m => m.id), [second.id]);
  assert.match(start('cmp-missing', [], 2).detail, /no campaign cmp-missing/);
  assert.match(start('cmp-two', [], 2, first.id).detail, /campaign/);
});

test('a named campaign proposal cannot be replaced by another active proposal', t => {
  const { start } = fixture(t);
  for (const id of ['m-one', 'm-two', 'm-one']) {
    assert.equal(start('cmp-one', ['--mission-id', id]).mission.id, id);
  }
});

for (const [verb, reason] of [['pause', 'campaign-paused'], ['stop', 'campaign-done']]) {
  test('manual tick respects campaign ' + verb + ' before running the verifier or writing proof', t => {
    const { cwd, start, campaign, tick } = fixture(t);
    const { id } = start('cmp-one').mission;
    fs.writeFileSync(path.join(cwd, 'partial.ok'), 'ready');
    campaign(verb, 'cmp-one');
    const before = campaign('show', 'cmp-one');
    const skipped = tick(id, 2);
    assert.equal(skipped.ok, false);
    assert.equal(skipped.reason, reason);
    assert.equal(skipped.receipt_path, undefined);
    assert.equal(fs.existsSync(path.join(cwd, 'verifier.ran')), false);
    assert.deepEqual(campaign('show', 'cmp-one'), before);
    if (verb === 'pause') {
      campaign('resume', 'cmp-one');
      const resumed = tick(id);
      assert.equal(fs.existsSync(path.join(cwd, 'verifier.ran')), true);
      assert.equal(resumed.tick.tick_index, 1);
      assert.equal(resumed.mission.status, 'complete');
    }
  });
}

test('manual proof belongs to one mission and only the campaign judge can finish the campaign', t => {
  const { cwd, env, start, campaign, tick } = fixture(t);
  const { id } = start('cmp-one').mission;
  const failed = tick(id);
  assert.equal(failed.mission.status, 'blocked');
  assert.equal(failed.verifier_result.passed, false);
  fs.writeFileSync(path.join(cwd, 'partial.ok'), 'ready');
  const passed = tick(id);
  assert.equal(passed.mission.status, 'complete');
  assert.equal(passed.verifier_result.passed, true);
  assert.notEqual(failed.receipt_path, passed.receipt_path);
  for (const result of [failed, passed]) {
    const receipt = JSON.parse(fs.readFileSync(path.join(cwd, result.receipt_path), 'utf8'));
    assert.equal(receipt.result.verifier_result.passed, result.verifier_result.passed);
  }
  assert.equal(tick(id).action, 'tick_skipped');
  assert.equal(campaign('show', 'cmp-one').next.action, 'run_judge');
  campaign('judge', 'cmp-one', 1);
  assert.notEqual(campaign('show', 'cmp-one').campaign.state, 'done');
  fs.writeFileSync(path.join(cwd, 'final.ok'), 'ready');
  campaign('judge', 'cmp-one');
  assert.equal(campaign('show', 'cmp-one').campaign.state, 'done');
  const store = createSqliteStore(env.ATRIS_CAMPAIGN_DB);
  try {
    const ended = store.read('cmp-one').filter(e => e.type === 'mission_ended');
    assert.equal(ended.length, 1);
    assert.equal(ended[0].data.mission_id, id);
    assert.equal(ended[0].data.receipt_path, passed.receipt_path);
  } finally {
    store.close();
  }
});
