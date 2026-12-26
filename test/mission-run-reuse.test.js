'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { runMissionCli } = require('./helpers/mission-json');

const intent = 'Count unfilled bakery orders in orders.csv';
function fixture(t) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'mission-repeat-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  fs.mkdirSync(path.join(cwd, 'atris'));
  function cli(...args) {
    const result = runMissionCli(args, { cwd });
    assert.equal(result.status, 0, result.stderr || result.stdout);
    return args.includes('--json') ? JSON.parse(result.stdout) : result.stdout;
  }
  return Object.assign(cli, { cwd });
}

test('repeating an intent returns the existing local mission and visible goal', t => {
  const cli = fixture(t);
  const run = () => cli('mission', 'run', intent, '--json');
  const first = run();
  const again = run();
  assert.equal(again.mission.id, first.mission.id);
  assert.equal(again.action, 'mission_reused');
  assert.equal(again.codex_goal_state.goal.mission_id, first.mission.id);
  assert.equal(again.mission.created_at, first.mission.created_at);
  assert.match(cli('mission', 'run', intent), /Continuing mission/);
  assert.deepEqual(cli('element', 'loops', '--json').missions.map(m => m.id), [first.mission.id]);
  const other = cli('mission', 'run', intent.replace('orders.csv', 'Orders.csv'), '--json');
  assert.notEqual(other.mission.id, first.mission.id);
});

test('reuse keeps the checked step and does not silently change the check or restart paused work', t => {
  const cli = fixture(t);
  const run = (...flags) => cli('mission', 'run', intent, '--native-goal-status', 'active', '--native-goal-objective', intent, '--verify', 'test -d atris', '--json', ...flags);
  const { mission } = run();
  const tick = cli('mission', 'tick', mission.id, '--verify', '--json');
  const again = run();
  assert.equal(again.mission.id, mission.id);
  assert.equal(again.mission.receipt_path, tick.receipt_path);
  assert.ok(again.mission.receipt_path);
  const text = cli('mission', 'run', intent, '--verify', 'test -d atris');
  assert.match(text, /Continuing mission[\s\S]*Landing:[\s\S]*Changed:[\s\S]*Proof:[\s\S]*Next:/);
  assert.doesNotMatch(text, /test -d atris|atris\/runs|mission tick|mission complete/);
  assert.notEqual(cli('mission', 'run', intent, '--verify', 'test -s orders.csv', '--json').mission.id, mission.id);
  cli('mission', 'pause', mission.id, '--reason', 'waiting for review', '--json');
  const replacement = run();
  assert.notEqual(replacement.mission.id, mission.id);
  const duplicate = run('--duplicate');
  assert.notEqual(duplicate.mission.id, replacement.mission.id);
  assert.equal(duplicate.mission.objective, replacement.mission.objective);
});

test('the same request stays separate across businesses, workspaces and owners', t => {
  const cli = fixture(t);
  fs.mkdirSync(path.join(cli.cwd, '.atris'), { recursive: true });
  function run(business_id, workspace_id, owner = 'mission-lead') {
    fs.writeFileSync(path.join(cli.cwd, '.atris', 'business.json'),
      JSON.stringify({ business_id, workspace_id, slug: business_id }));
    return cli('mission', 'run', intent, '--owner', owner, '--json').mission;
  }
  const first = run('bakery', 'market');
  const second = run('bakery', 'counter');
  const third = run('cafe', 'counter');
  const fourth = run('cafe', 'counter', 'validator');
  assert.equal(new Set([first.id, second.id, third.id, fourth.id]).size, 4);
  assert.equal(run('bakery', 'market').id, first.id);
});

test('a plain mission run keeps one matching live claim without creating another task', t => {
  const { root, db } = require('./helpers/feed-project').project(t);
  const store = require('../lib/task-db');
  const add = (title, owner) => store.addTask(db, { workspaceRoot: root, title, status: 'claimed', claimedBy: owner });
  const claimed = add(intent, 'mission-lead');
  const other = 'Check pickup instructions';
  add(other, 'scout');
  add('Read ORDERS.csv', 'mission-lead');
  fs.mkdirSync(path.join(root, '.atris/state'), { recursive: true });
  fs.writeFileSync(path.join(root, '.atris/state/tasks.projection.json'), '{"tasks":[]}');
  const run = title => {
    const result = runMissionCli(['mission', 'run', title, '--owner', 'mission-lead', '--json'], { cwd: root });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout).mission;
  };
  const first = run(intent);
  assert.deepEqual(first.task_ids, [claimed.id]);
  assert.equal(first.current_task_id, claimed.id);
  assert.equal(first.xp_task_enabled, false);
  assert.equal(run(intent).id, first.id);
  for (const title of [other, 'Read orders.csv', 'Count unfilled bakery orders']) {
    assert.deepEqual(run(title).task_ids, []);
  }
  assert.equal(store.listTasks(db, { workspaceRoot: root }).length, 3);
  for (const sourceKey of ['first', 'second']) {
    store.addTask(db, { workspaceRoot: root, title: 'Review pickup times', status: 'claimed',
      claimedBy: 'mission-lead', sourceKey });
  }
  assert.equal(store.listTasks(db, { workspaceRoot: root }).length, 5);
  assert.deepEqual(run('Review pickup times').task_ids, []);
  fs.writeFileSync(path.join(root, '.atris/business.json'), JSON.stringify({ business_id: 'other' }));
  assert.deepEqual(run(intent).task_ids, []);
});

test('a replacement claim with the same title never inherits the archived task’s passing receipt', t => {
  const { root, db } = require('./helpers/feed-project').project(t);
  const store = require('../lib/task-db');
  const claim = sourceKey => store.addTask(db, {
    workspaceRoot: root, title: intent, sourceKey, status: 'claimed', claimedBy: 'mission-lead',
  });
  const cli = (...args) => {
    const result = runMissionCli(['mission', ...args, '--json'], { cwd: root });
    assert.equal(result.status, 0, result.stderr || result.stdout);
    return JSON.parse(result.stdout);
  };
  const run = () => cli('run', intent, '--owner', 'mission-lead', '--verify', 'test -d atris',
    '--native-goal-status', 'active', '--native-goal-objective', intent).mission;
  const old = claim('monday');
  const first = run();
  assert.equal(first.current_task_id, old.id);
  const step = cli('tick', first.id, '--verify');
  assert.ok(step.receipt_path);
  assert.equal(run().receipt_path, step.receipt_path);
  assert.ok(store.archiveTask(db, { id: old.id, actor: 'owner', reason: 'New day' }).archived);
  const fresh = claim('tuesday');
  const next = run();
  assert.equal(next.current_task_id, fresh.id);
  assert.notEqual(next.id, first.id);
  assert.ok(!next.receipt_path);
  assert.equal(run().id, next.id);
  assert.equal(store.getTask(db, old.id).status, 'archived');
});
