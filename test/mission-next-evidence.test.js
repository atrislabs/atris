'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { project } = require('./helpers/feed-project');
const { runMissionCli } = require('./helpers/mission-json');
const moves = require('../lib/next-moves');
const store = require('../lib/task-db');

function fixture(t) {
  const { root, db } = project(t);
  const write = (file, text) => {
    const target = path.join(root, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, text);
  };
  const objective = 'Decide and start the next useful mission after: check the storefront';
  const mission = {
    schema: 'atris.mission.v1', id: 'mission-choice-store', owner: 'mission-lead', objective,
    status: 'planning', runner: 'codex_goal', started_from: 'mission_run_continuation',
    continuation_policy: 'choose_next_mission', parent_mission_id: 'mission-store',
    native_goal_ack: { runtime: 'codex', status: 'active', objective },
    created_at: new Date().toISOString(), updated_at: new Date().toISOString(),
  };
  function plan({ refresh = false } = {}) {
    if (!refresh) write('.atris/state/missions.jsonl', JSON.stringify(mission) + '\n');
    const result = runMissionCli(['mission', 'attach-task', mission.id, '--json'], { cwd: root });
    assert.equal(result.status, 0, result.stderr || result.stdout);
    return JSON.parse(result.stdout).mission;
  }
  return { root, db, write, plan };
}

test('a sent-back task cannot seed its old certified suggestion from a saved list', t => {
  const { root, db, write, plan } = fixture(t);
  const title = 'Ship customer onboarding preview';
  const task = store.addTask(db, { workspaceRoot: root, title: 'Prepare the release', status: 'review',
    claimedBy: 'scout', metadata: { agent_certified: true, latest_agent_next_task: title } });
  const stale = JSON.stringify(store.taskProjection(db, { workspaceRoot: root }));
  write('.atris/state/tasks.projection.json', stale);
  assert.equal(plan().next_action_preview.candidate.title, title);
  assert.ok(store.reviseTask(db, { id: task.id, actor: 'owner', note: 'Correct the counts first' }).revised);
  write('.atris/state/tasks.projection.json', stale);
  assert.doesNotMatch(plan().next_action, /Ship customer onboarding preview/);
});

test('a killed suggestion stays out of automatic continuations including wiki recommendations', t => {
  const { root, write, plan } = fixture(t);
  const title = 'Ingest the customer onboarding guide';
  write('atris/wiki/STATUS.md', '## Next ingest\n- ' + title + '\n');
  assert.equal(plan().next_action_preview.candidate.title, title);
  moves.recordDecision(root, { id: 'guide', source: 'wiki', title }, 'kill');
  assert.doesNotMatch(plan().next_action, /customer onboarding guide/);
});

test('a closed scorecard retires the matching compiled horizon without hiding explicit work', t => {
  const { root, write, plan } = fixture(t);
  const horizon = 'Improve onboarding speed for customers';
  write('atris/brain/state.json', JSON.stringify({ endgame: { slug: 'onboarding', horizon } }));
  assert.equal(plan().next_action_preview.candidate.title, horizon);
  const score = slug => require('../lib/scorecard').writeScorecard(path.join(root, 'atris'), {
    slug, endDate: '2026-10-01', tasksShipped: 0, tasksAttempted: 3, wallClockHours: 1,
    haltRatio: 1, totalReward: -3, lessonsGenerated: 0,
  });
  score('different');
  assert.equal(plan().next_action_preview.candidate.title, horizon);
  score('onboarding');
  assert.doesNotMatch(plan().next_action, /Improve onboarding speed/);
  write('ROADMAP.md', '## Open loop items\n- [ ] ' + horizon + '\n');
  assert.equal(plan().next_action_preview.candidate.source, 'roadmap');
});

test('the mission-only fallback respects a killed report suggestion', t => {
  const { root, write } = fixture(t);
  const title = 'Test customer pickup instructions';
  write('.atris/state/missions.jsonl', JSON.stringify({ id: 'shop', status: 'active', objective: 'Improve the shop' }));
  write('atris/reports/outcome.md', 'Suggested target: ' + title);
  const pick = () => moves.nextMoves(root, 3).find(m => m.title === title);
  const before = pick();
  assert.ok(before);
  moves.recordDecision(root, before, 'kill');
  assert.equal(pick(), undefined);
});

test('an automatic cleanup suggestion cannot overrule a real task', t => {
  const { root, write, plan } = fixture(t);
  write('atris/reports/outcome.md', 'Suggested target: Reformat README headings');
  write('atris/wiki/STATUS.md', '## Next ingest\n- archived notes\n');
  assert.match(plan().next_action, /mission stop/);
  write('ROADMAP.md', '## Open loop items\n- [ ] Fix customer pickup instructions\n');
  assert.equal(plan().next_action_preview.candidate.title, 'Fix customer pickup instructions');
  assert.equal(moves.pickRoadmapSeed(root).title, 'Fix customer pickup instructions');
});

test('an explicit roadmap goal beats automatic suggestions even without scoring keywords', t => {
  const { write, plan } = fixture(t);
  write('atris/reports/outcome.md', 'Suggested target: Reformat README headings');
  write('atris/wiki/STATUS.md', '## Next ingest\n- the onboarding guide for customers\n');
  for (const title of ['Count unfilled bakery orders', 'Reformat README headings']) {
    write('ROADMAP.md', '## Open loop items\n- [ ] ' + title + '\n');
    const planned = plan().next_action_preview.candidate;
    assert.equal(planned.source, 'roadmap');
    assert.equal(planned.title, title);
  }
});

test('completed, claimed and example wiki entries are never proposed as new work', t => {
  const { write, plan } = fixture(t);
  write('atris/wiki/STATUS.md', [
    '## Next ingest', '- [x] Ingest the customer onboarding guide',
    '- [~] Ingest the customer onboarding plan', '~~~md',
    '- Ingest the customer onboarding handbook', '~~~',
    'Next source: [X] Ingest the customer onboarding report',
  ].join('\n'));
  assert.match(plan().next_action, /mission stop/);
  write('atris/wiki/STATUS.md', '## Next ingest\n- [ ] Ingest the customer onboarding guide\n');
  assert.equal(plan().next_action_preview.candidate.title, 'Ingest the customer onboarding guide');
});

test('a fenced report example cannot replace the real follow-up', t => {
  const { root, write, plan } = fixture(t);
  const title = 'Test customer pickup instructions';
  write('atris/reports/outcome.md', [
    'Suggested target: ' + title, '````md', '```', 'Suggested target: Ship onboarding preview', '````',
  ].join('\n'));
  assert.equal(moves.latestSuggestedTarget(root), title);
  assert.equal(plan().next_action_preview.candidate.title, title);
  write('atris/reports/earlier.md', 'Suggested target: Ship outdated onboarding');
  write('atris/reports/outcome.md', 'Suggested target: old work\nSuggested target: [x] ' + title);
  assert.equal(moves.latestSuggestedTarget(root), '');
});

test('old reports and wiki suggestions cannot reassign a claimed or finished roadmap item', t => {
  const { root, write, plan } = fixture(t);
  const title = 'Ingest the customer onboarding guide';
  const roadmap = mark => write('ROADMAP.md', '## Open loop items\n- [' + mark + '] **' + title + '**.\n');
  for (const mark of ['~', 'x']) {
    roadmap(mark);
    write('atris/reports/outcome.md', 'Suggested target: ' + title);
    write('.atris/state/missions.jsonl', JSON.stringify({ id: 'shop', status: 'active', objective: 'Improve the shop' }));
    assert.ok(!moves.nextMoves(root, 3).some(move => move.title === title));
    assert.doesNotMatch(plan().next_action, /customer onboarding guide/);
    write('atris/reports/outcome.md', '');
    write('atris/wiki/STATUS.md', '## Next ingest\n- the customer onboarding guide\n');
    assert.doesNotMatch(plan().next_action, /customer onboarding guide/);
    write('atris/wiki/STATUS.md', '');
  }
  roadmap(' ');
  assert.equal(plan().next_action_preview.candidate.source, 'roadmap');
});

test('a commented suggestion cannot start a mission from a report or wiki', t => {
  const { root, write, plan } = fixture(t);
  write('atris/reports/outcome.md', '<!--\nSuggested target: Test the old customer checkout\n-->');
  write('atris/wiki/STATUS.md', '## Next ingest\n<!--\n- the old customer onboarding guide\n-->');
  assert.equal(moves.latestSuggestedTarget(root), '');
  assert.match(plan().next_action, /mission stop/);
});

test('a closed goal cannot come back through old reports, wiki entries or loop task creation', t => {
  const { root, write, plan } = fixture(t);
  const title = 'Ingest the customer onboarding guide';
  write('atris/brain/state.json', JSON.stringify({ endgame: { slug: 'guide', horizon: '**' + title + '**.' } }));
  write('atris/reports/outcome.md', 'Suggested target: ' + title);
  const card = () => {
    write('.atris/state/missions.jsonl', JSON.stringify({ id: 'shop', status: 'active', objective: 'Improve the shop' }));
    return moves.nextMoves(root, 5).find(m => m.title === title);
  };
  assert.equal(plan().next_action_preview.candidate.title, '**' + title + '**.');
  require('../lib/scorecard').writeScorecard(path.join(root, 'atris'), {
    slug: 'guide', tasksAttempted: 3, tasksShipped: 0, totalReward: -3,
  });
  assert.equal(card(), undefined);
  const result = require('../commands/loop-front').createNextLoopTask([], root, { print: false });
  assert.equal(result.reason, 'no_seed');
  assert.match(plan().next_action, /mission stop/);
  write('atris/reports/outcome.md', '');
  write('atris/wiki/STATUS.md', '## Next ingest\n- the customer onboarding guide\n');
  assert.match(plan().next_action, /mission stop/);
  write('atris/reports/outcome.md', 'Suggested target: Check the customer onboarding form');
  assert.equal(plan().next_action_preview.candidate.title, 'Check the customer onboarding form');
  write('ROADMAP.md', '## Open loop items\n- [ ] ' + title);
  assert.equal(plan().next_action_preview.candidate.source, 'roadmap');
});

test('rejecting a stale report cannot hide an explicit matching task', t => {
  const { root, db, write, plan } = fixture(t);
  const title = 'Improve onboarding speed for customers';
  write('atris/brain/state.json', JSON.stringify({ endgame: { slug: 'guide', horizon: title } }));
  require('../lib/scorecard').writeScorecard(path.join(root, 'atris'), { slug: 'guide' });
  store.addTask(db, { workspaceRoot: root, title, status: 'open' });
  assert.equal(plan().next_action_preview.candidate.source, 'task');
  write('atris/reports/outcome.md', 'Suggested target: ' + title);
  assert.equal(plan().next_action_preview.candidate.source, 'task');
});

test('an unreadable scorecard pauses just the automatic copy of its goal', t => {
  const { root, write, plan } = fixture(t);
  const title = 'Improve onboarding speed for customers';
  write('atris/brain/state.json', JSON.stringify({ endgame: { slug: 'onboarding', horizon: title } }));
  fs.mkdirSync(path.join(root, '.atris', 'presidio', 'scorecards.md'), { recursive: true });
  write('atris/reports/outcome.md', 'Suggested target: ' + title);
  assert.match(plan().next_action, /mission stop/);
  write('atris/reports/outcome.md', 'Suggested target: Test the customer checkout');
  assert.equal(plan().next_action_preview.candidate.title, 'Test the customer checkout');
});

test('mission selection pauses on an unreadable inbox and resumes after repair', t => {
  const { root, write, plan } = fixture(t);
  const { file } = moves.todayLogFile(root);
  const title = 'Count unfilled bakery orders';
  write('ROADMAP.md', '## Open loop items\n- [ ] ' + title + '\n');
  write('atris/reports/outcome.md', 'Suggested target: Check supplier contracts');
  fs.mkdirSync(file, { recursive: true });
  const paused = plan();
  assert.doesNotMatch(paused.next_action, /mission (run|stop|resume)/);
  assert.match(paused.next_action, /inbox/);
  assert.equal(paused.next_action_preview.reason, 'inbox_unavailable');
  assert.equal(paused.next_action_preview.candidate, undefined);
  fs.rmdirSync(file);
  assert.equal(plan({ refresh: true }).next_action_preview.candidate.title, title);
});

test('mission selection clears a stale suggestion while the roadmap is ambiguous', t => {
  const { write, plan } = fixture(t);
  const title = 'Review the customer onboarding checklist';
  const text = '## Open loop items\n- [ ] ' + title + '\n';
  write('ROADMAP.md', text);
  write('atris/reports/outcome.md', 'Suggested target: Check supplier contracts');
  assert.equal(plan().next_action_preview.candidate.title, title);
  for (const tail of ['## Open loop items\n- [ ] Other item', '- [?] Check status']) {
    write('ROADMAP.md', text + tail);
    const paused = plan({ refresh: true });
    assert.doesNotMatch(paused.next_action, /mission (stop|run|resume)/);
    assert.equal(paused.next_action_preview.reason, 'roadmap_unavailable');
    assert.equal(paused.next_action_preview.candidate, undefined);
  }
  write('ROADMAP.md', text);
  assert.equal(plan({ refresh: true }).next_action_preview.candidate.title, title);
});

test('an ambiguous roadmap cannot be bypassed with a suggested target in create-next', t => {
  const { root, write } = fixture(t);
  write('.atris/state/missions.jsonl', JSON.stringify({ id: 'shop', status: 'active', objective: 'Improve the shop' }));
  write('atris/reports/outcome.md', 'Suggested target: Review customer onboarding instructions');
  const original = '## Open loop items\n- [ ] Count unfilled orders\n## Open loop items\n';
  write('ROADMAP.md', original);
  const result = require('../commands/loop-front').createNextLoopTask([], root, { print: false });
  assert.equal(result.reason, 'roadmap_unavailable');
  assert.equal(require('../commands/run').seedIdleRoadmap(path.join(root, 'atris')).reason, 'roadmap_unavailable');
  assert.equal(fs.readFileSync(path.join(root, 'ROADMAP.md'), 'utf8'), original);
});

test('Element and mission status hide a stale next action during an inbox outage', t => {
  const { root, write, plan } = fixture(t);
  const { file } = moves.todayLogFile(root);
  const title = 'Review the storefront pickup instructions';
  write('ROADMAP.md', '## Open loop items\n- [ ] ' + title + '\n');
  const before = plan();
  const status = () => {
    const res = runMissionCli(['mission', 'status', before.id, '--local', '--json'], { cwd: root });
    assert.equal(res.status, 0, res.stderr);
    const payload = JSON.parse(res.stdout);
    const mission = payload.missions[0];
    const goal = runMissionCli(['mission', 'goal', '--runtime', 'codex', '--json'], { cwd: root });
    assert.equal(goal.status, 0, goal.stderr);
    const result = JSON.parse(goal.stdout);
    assert.equal(result.mission.next_action, mission.next_action);
    assert.deepEqual(result.goal.next_action_preview, mission.next_action_preview);
    if (mission.next_action_preview.reason === 'inbox_unavailable') {
      assert.equal(result.goal.next_command, 'atris element loops --json');
      assert.match(fs.readFileSync(payload.status_path, 'utf8'), /inbox/);
    }
    return mission;
  };
  const blocker = () => require('../lib/element-loops').loopSnapshot(root).missions.find(m => m.id === before.id).blocker;
  fs.mkdirSync(file, { recursive: true });
  assert.match(status().next_action, /inbox/);
  assert.match(blocker(), /inbox/);
  fs.rmdirSync(file);
  assert.equal(status().next_action_preview.candidate.title, title);
  assert.equal(blocker(), null);
});

test('a scorecard edited on Windows still stops automatic work on a closed goal', t => {
  const { root, write, plan } = fixture(t);
  const title = 'Check the customer onboarding form';
  const slug = 'onboarding';
  const dir = path.join(root, 'atris');
  const cards = require('../lib/scorecard');
  write('atris/brain/state.json', JSON.stringify({ endgame: { slug, horizon: title } }));
  write('atris/reports/outcome.md', 'Suggested target: ' + title);
  assert.equal(plan().next_action_preview.candidate.title, title);
  cards.writeScorecard(dir, { slug });
  const file = cards.getScorecardsPath(dir);
  const edited = fs.readFileSync(file, 'utf8').replace(/\r?\n/g, '\r\n');
  fs.writeFileSync(file, edited);
  assert.match(plan().next_action, /mission stop/);
  cards.writeScorecard(dir, { slug });
  assert.equal(fs.readFileSync(file, 'utf8'), edited);
  write('ROADMAP.md', '## Open loop items\n- [ ] ' + title);
  assert.equal(plan().next_action_preview.candidate.source, 'roadmap');
});

test('an incomplete move decision pauses automatic follow-ups and Element explains recovery', t => {
  const { root, write, plan } = fixture(t);
  const title = 'Count bakery orders';
  write('ROADMAP.md', '## Open loop items\n- [ ] ' + title + '\n');
  write('atris/reports/outcome.md', 'Suggested target: Check supplier contracts');
  const file = '.atris/state/moves.decisions.jsonl';
  const row = JSON.stringify({ title, decision: 'kill' });
  for (const broken of ['{"decision":', 'null', '{"title":"private details"}', '{"decision":"kill","title":42}']) {
    write(file, row + '\n' + broken);
    const paused = plan();
    assert.equal(paused.next_action_preview.reason, 'decisions_unavailable');
    assert.match(paused.next_action, /moves.decisions.jsonl/);
    assert.deepEqual(moves.nextMoves(root), []);
    assert.deepEqual(moves.nextCards(root), []);
    assert.equal(moves.pickRoadmapSeed(root), null);
    const snapshot = require('../lib/element-loops').loopSnapshot(root);
    assert.match(JSON.stringify(snapshot), /Automatic selection paused.*moves.decisions.jsonl/);
    assert.doesNotMatch(JSON.stringify(snapshot), /private details/);
  }
  write(file, row);
  assert.equal(plan().next_action_preview.candidate.title, 'Check supplier contracts');
  moves.recordDecision(root, { title: 'Check supplier contracts', source: 'wiki', id: 'other' }, 'kill');
  assert.deepEqual(moves.readDecisions(root).killedTitles, [title.toLowerCase(), 'check supplier contracts']);
});
