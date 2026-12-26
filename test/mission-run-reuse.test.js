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

test('starting a mission only finishes an active follow-up for the same business, workspace and owner', t => {
  const cli = fixture(t);
  const state = path.join(cli.cwd, '.atris', 'state');
  fs.mkdirSync(state, { recursive: true });
  const binding = { business_id: 'bakery', workspace_id: 'market' };
  fs.writeFileSync(path.join(cli.cwd, '.atris', 'business.json'), JSON.stringify({ ...binding, slug: 'bakery' }));
  const records = [{}, { status: 'paused' }, { status: 'blocked' }, { owner: 'validator' },
    { workspace_id: 'counter' }, { business_id: 'cafe' }, { campaign_id: 'other' }];
  const file = path.join(state, 'missions.jsonl');
  fs.writeFileSync(file, records.map((patch, i) => JSON.stringify({
    id: 'follow-' + i, objective: 'Choose next order ' + i, owner: 'mission-lead', status: 'planning',
    started_from: 'mission_run_continuation', continuation_policy: 'choose_next_mission',
    created_at: new Date(Date.UTC(2026, 0, i + 1)).toISOString(), ...binding, ...patch,
  })).join('\n') + '\n');
  const run = title => cli('mission', 'run', title, '--owner', 'mission-lead', '--no-preflight', '--json');
  const next = run(intent);
  assert.equal(next.completed_continuation_goal?.mission.id, 'follow-0');
  assert.equal(next.completed_continuation_goal.mission.continued_by_mission_id, next.mission.id);
  assert.ok(!run('Check invoices').completed_continuation_goal);
  const rows = fs.readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse);
  for (let i = 1; i < records.length; i++) {
    assert.equal(rows.filter(row => row.id === 'follow-' + i).length, 1);
  }
});

test('a follow-up keeps its parent business when project settings change during work', t => {
  const cli = fixture(t);
  fs.mkdirSync(path.join(cli.cwd, '.atris'), { recursive: true });
  const bind = slug => fs.writeFileSync(path.join(cli.cwd, '.atris', 'business.json'),
    JSON.stringify({ slug, business_id: slug, workspace_id: slug + '-shop' }));
  bind('bakery');
  const parent = cli('mission', 'run', intent, '--no-preflight', '--runner', 'manual', '--verify', 'node -e "process.exit(0)"', '--json').mission;
  bind('cafe');
  const tick = cli('mission', 'tick', parent.id, '--verify', '--complete-on-pass', '--json');
  const follow = tick.continuation_goal.mission;
  assert.equal(follow.business_id, 'bakery');
  assert.equal(follow.workspace_id, 'bakery-shop');
  assert.match(follow.next_action, /original business/);
  const card = cli('element', 'loops', '--json').missions.find(row => row.id === follow.id);
  assert.match(card.blocker, /original business/);
  assert.ok(!cli('mission', 'run', 'Count cafe orders', '--no-preflight', '--json').completed_continuation_goal);
});

test('a suggested follow-up command stays in its campaign', t => {
  const cli = fixture(t);
  const state = path.join(cli.cwd, '.atris', 'state');
  const reports = path.join(cli.cwd, 'atris', 'reports');
  fs.mkdirSync(state, { recursive: true });
  fs.mkdirSync(reports);
  fs.writeFileSync(path.join(reports, '2099-01-01-proof.md'), '# Proof\n\nSuggested target: count unfilled bakery orders.\n');
  fs.writeFileSync(path.join(state, 'missions.jsonl'), JSON.stringify({
    id: 'mission-order-follow-up', objective: 'Choose the next order', owner: 'mission-lead',
    status: 'planning', runner: 'codex_goal', started_from: 'mission_run_continuation',
    continuation_policy: 'choose_next_mission', campaign_id: 'cmp-bakery',
  }) + '\n');
  const attached = cli('mission', 'attach-task', 'mission-order-follow-up', '--json');
  assert.match(attached.mission.next_action, /--campaign '?cmp-bakery'?/);
});

for (const reason of ['pending task', 'failed check', 'pass without a receipt', 'placeholder', 'repeat of parent']) {
  test('starting work keeps the handoff open for a ' + reason, t => {
    const { root, db } = require('./helpers/feed-project').project(t);
    const handoff = {
      id: 'follow-orders', objective: 'Choose the next order check', owner: 'mission-lead', status: 'planning',
      started_from: 'mission_run_continuation', continuation_policy: 'choose_next_mission',
      parent_objective: 'Count orders', created_at: new Date().toISOString(),
    };
    if (reason === 'pending task') {
      const task = require('../lib/task-db').addTask(db, {
        workspaceRoot: root, title: 'Review next order check', status: 'claimed', claimedBy: handoff.owner,
      });
      handoff.task_ids = [task.id];
    }
    if (reason === 'pass without a receipt') {
      handoff.verifier = 'test -s orders.csv';
      handoff.verifier_result = { command: handoff.verifier, passed: true, status: 0 };
    }
    if (reason === 'failed check') {
      handoff.verifier = 'test -s orders.csv';
      handoff.verifier_result = { command: handoff.verifier, passed: false, status: 1 };
    }
    const file = path.join(root, '.atris/state/missions.jsonl');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(handoff) + '\n');
    const title = reason === 'placeholder' ? '<next useful mission>'
      : reason === 'repeat of parent' ? handoff.parent_objective : intent;
    const start = runMissionCli(['mission', 'run', title, '--owner', handoff.owner, '--no-preflight', '--json'], { cwd: root });
    assert.equal(start.status, 0, start.stderr || start.stdout);
    const result = JSON.parse(start.stdout);
    assert.ok(result.mission.id);
    assert.ok(!result.completed_continuation_goal);
    const saved = fs.readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse).filter(m => m.id === handoff.id).at(-1);
    assert.equal(saved.status, 'planning');
    assert.equal(saved.continued_by_mission_id, undefined);
  });
}

test('a concrete next mission closes a checked handoff with its receipt', t => {
  const cli = fixture(t);
  const dir = path.join(cli.cwd, '.atris/state');
  fs.mkdirSync(dir, { recursive: true });
  const choice = {
    id: 'follow-orders', objective: 'Choose the next order check', owner: 'mission-lead',
    status: 'planning', runner: 'manual', started_from: 'mission_run_continuation',
    continuation_policy: 'choose_next_mission', parent_objective: 'Count orders',
    verifier: 'test -d atris', created_at: new Date().toISOString(),
  };
  fs.writeFileSync(path.join(dir, 'missions.jsonl'), JSON.stringify(choice) + '\n');
  const tick = cli('mission', 'tick', choice.id, '--verify', '--json');
  const next = cli('mission', 'run', intent, '--owner', choice.owner, '--no-preflight', '--json');
  const completed = next.completed_continuation_goal?.mission;
  assert.equal(completed?.id, choice.id);
  assert.equal(completed.status, 'complete');
  assert.equal(completed.completion_gate.receipt_path, tick.receipt_path);
  assert.equal(completed.continued_by_mission_id, next.mission.id);
});

test('starting the suggestion closes only the choice and leaves its generated credit unapproved', t => {
  const { root, db } = require('./helpers/feed-project').project(t);
  const store = require('../lib/task-db');
  const choice = {
    id: 'follow-credit', objective: 'Decide and start the next useful mission after: Count orders',
    owner: 'mission-lead', status: 'planning', runner: 'codex_goal', started_from: 'mission_run_continuation',
    continuation_policy: 'choose_next_mission', parent_objective: 'Count orders', created_at: new Date().toISOString(),
  };
  const file = path.join(root, '.atris/state/missions.jsonl');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(choice) + '\n');
  fs.mkdirSync(path.join(root, 'atris/reports'), { recursive: true });
  fs.writeFileSync(path.join(root, 'atris/reports/next.md'), 'Suggested target: Review weekly pickup orders.\n');
  const cli = (...args) => {
    const r = runMissionCli(['mission', ...args, '--json'], { cwd: root });
    assert.equal(r.status, 0, r.stderr || r.stdout);
    return JSON.parse(r.stdout);
  };
  const attached = cli('attach-task', choice.id).mission;
  const id = attached.xp_task.task_id;
  const title = attached.next_action_preview.candidate.title;
  assert.ok(title);
  const start = next => cli('run', next, '--owner', choice.owner, '--no-preflight').completed_continuation_goal;
  assert.ok(!start('Check invoices'));
  assert.equal(start(title)?.mission.completion_gate.pending_credit_task_id, id);
  const credit = store.getTask(db, id);
  assert.equal(credit.status, 'claimed');
  assert.notEqual(credit.metadata.approval_status, 'accepted');
});
