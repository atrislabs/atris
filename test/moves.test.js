'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const nextMoves = require('../lib/next-moves');
const { scrubAgentEnv } = require('./helpers/agent-env');

const repoRoot = path.resolve(__dirname, '..');
const cliPath = path.join(repoRoot, 'bin', 'atris.js');

function tmp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'atris-moves-'));
}
function runCli(args, cwd, env = {}) {
  return spawnSync(process.execPath, [cliPath, ...args], {
    cwd,
    encoding: 'utf8',
    timeout: 20000,
    env: {
      ...scrubAgentEnv(),
      ATRIS_SKIP_UPDATE_CHECK: '1',
      ATRIS_TASKS_DB: path.join(cwd, '.atris', 'state', 'tasks.db'),
      ...env,
    },
  });
}
function writeRoadmap(root, items) {
  const body = items.map((i) => `- [ ] ${i}`).join('\n');
  fs.writeFileSync(path.join(root, 'ROADMAP.md'), `# Roadmap\n\n## Open loop items\n\n${body}\n\n## Other\n\ntext\n`, 'utf8');
}
function writeTaskProjection(root, tasks) {
  const stateDir = path.join(root, '.atris', 'state');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(path.join(stateDir, 'tasks.projection.json'), JSON.stringify({ tasks }), 'utf8');
}
function writeMissions(root, missions) {
  const stateDir = path.join(root, '.atris', 'state');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(path.join(stateDir, 'missions.jsonl'), missions.map((m) => JSON.stringify(m)).join('\n'), 'utf8');
}
function writeLatestInbox(root, lines) {
  const logDir = path.join(root, 'atris', 'logs', '2099');
  fs.mkdirSync(logDir, { recursive: true });
  fs.writeFileSync(path.join(logDir, '2099-01-01.md'), `# Log 2099-01-01\n\n## Inbox\n\n${lines.join('\n')}\n`, 'utf8');
}
function writeReport(root, name, text) {
  const reportsDir = path.join(root, 'atris', 'reports');
  fs.mkdirSync(reportsDir, { recursive: true });
  fs.writeFileSync(path.join(reportsDir, name), text, 'utf8');
}

test('pickNextMoves ranks roadmap over task over inbox, and dedupes', () => {
  const cands = [
    { title: 'inbox idea', why: 'x', source: 'inbox', weight: 40 },
    { title: 'goal item', why: 'x', source: 'roadmap', weight: 100 },
    { title: 'task in flight', why: 'x', source: 'task', weight: 60 },
    { title: 'goal item', why: 'dup', source: 'roadmap', weight: 100 },
  ];
  const picks = nextMoves.pickNextMoves(cands, { limit: 3 });
  assert.deepEqual(picks.map((p) => p.source), ['roadmap', 'task', 'inbox']);
  assert.equal(picks.length, 3, 'dedup dropped the duplicate goal item');
});

test('pickNextMoves drops killed ids', () => {
  const cands = [{ title: 'a', why: 'x', source: 'roadmap', weight: 100 }];
  const id = nextMoves.moveId('roadmap', 'a');
  assert.equal(nextMoves.pickNextMoves(cands, { killedIds: [id] }).length, 0);
});

test('moveId is stable and case-insensitive on title', () => {
  assert.equal(nextMoves.moveId('roadmap', 'Do The Thing'), nextMoves.moveId('roadmap', 'do the thing'));
});

test('seedInboxFromMove writes an I# item under today\'s Inbox', () => {
  const root = tmp();
  try {
    const res = nextMoves.seedInboxFromMove(root, { title: 'ship the loop', source: 'roadmap' });
    const content = fs.readFileSync(res.file, 'utf8');
    assert.match(content, /## Inbox/);
    assert.match(content, /- \*\*I1:\*\* ship the loop/);
    // second seed increments the id
    const res2 = nextMoves.seedInboxFromMove(root, { title: 'second', source: 'roadmap' });
    assert.equal(res2.nextId, 2);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('readRoadmapOpenItems reads only the unchecked items in the section', () => {
  const root = tmp();
  try {
    fs.writeFileSync(path.join(root, 'ROADMAP.md'),
      '# R\n\n## Open loop items\n\n- [ ] alpha\n- [x] done already\n- [ ] beta\n\n## Next\n\n- [ ] not in scope\n', 'utf8');
    const items = nextMoves.readRoadmapOpenItems(root).map((i) => i.title);
    assert.deepEqual(items, ['alpha', 'beta']);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('readEndgameMove suppresses compiled endgame when TODO has no active endgame work', () => {
  const root = tmp();
  try {
    fs.mkdirSync(path.join(root, 'atris', 'brain'), { recursive: true });
    fs.writeFileSync(path.join(root, 'atris', 'brain', 'state.json'), JSON.stringify({
      endgame: { horizon: 'stale endgame', source: 'old compiled state' },
    }), 'utf8');
    fs.writeFileSync(path.join(root, 'atris', 'TODO.md'), [
      '# TODO.md',
      '',
      '## Endgame',
      '',
      '**Slug:** stale-endgame',
      '**Horizon:** stale endgame',
      '',
      '## Backlog',
      '',
      '- **T1:** real non-endgame task [execute]',
      '',
    ].join('\n'), 'utf8');

    assert.deepEqual(nextMoves.readEndgameMove(root), []);
    assert.ok(!nextMoves.nextMoves(root, 5).some((move) => move.title === 'stale endgame'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('readEndgameMove keeps compiled endgame when active endgame work remains', () => {
  const root = tmp();
  try {
    fs.mkdirSync(path.join(root, 'atris', 'brain'), { recursive: true });
    fs.writeFileSync(path.join(root, 'atris', 'brain', 'state.json'), JSON.stringify({
      endgame: { horizon: 'live endgame', source: 'active task' },
    }), 'utf8');
    fs.writeFileSync(path.join(root, 'atris', 'TODO.md'), [
      '# TODO.md',
      '',
      '## Endgame',
      '',
      '**Slug:** live-endgame',
      '**Horizon:** live endgame',
      '',
      '## Backlog',
      '',
      '- **T1:** live endgame step [endgame] [execute]',
      '',
    ].join('\n'), 'utf8');

    const moves = nextMoves.readEndgameMove(root);
    assert.equal(moves.length, 1);
    assert.equal(moves[0].title, 'live endgame');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('`atris moves --json` surfaces roadmap open items', () => {
  const root = tmp();
  try {
    writeRoadmap(root, ['first move', 'second move']);
    const res = runCli(['moves', '--json'], root);
    assert.equal(res.status, 0, res.stderr);
    const moves = JSON.parse(res.stdout).moves;
    assert.equal(moves[0].title, 'first move');
    assert.equal(moves[0].source, 'roadmap');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('`atris moves --approve` seeds the move into the inbox the loop reads', () => {
  const root = tmp();
  try {
    writeRoadmap(root, ['approved move']);
    const res = runCli(['moves', '--approve', '1'], root);
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /approved: approved move/);
    // the move now lives in today's inbox
    const logsDir = path.join(root, 'atris', 'logs');
    const year = fs.readdirSync(logsDir)[0];
    const file = fs.readdirSync(path.join(logsDir, year))[0];
    const journal = fs.readFileSync(path.join(logsDir, year, file), 'utf8');
    assert.match(journal, /## Inbox/);
    assert.match(journal, /approved move/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('`atris moves` works while another process is still creating the task store', () => {
  const root = tmp();
  try {
    writeRoadmap(root, ['approved move']);
    const store = path.join(root, 'tasks.db');
    fs.writeFileSync(store, '');
    const res = runCli(['moves', '--approve', '1'], root, { ATRIS_TASKS_DB: store });
    assert.equal(res.status, 0, res.stderr);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('`atris moves --kill` stops suggesting that move', () => {
  const root = tmp();
  try {
    writeRoadmap(root, ['keep me', 'kill me']);
    let res = runCli(['moves', '--kill', '2'], root);
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /killed: kill me/);
    res = runCli(['moves', '--json'], root);
    const titles = JSON.parse(res.stdout).moves.map((m) => m.title);
    assert.ok(titles.includes('keep me'));
    assert.ok(!titles.includes('kill me'), 'killed move should not reappear');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('pickNextMoves suppresses a killed title across sources', () => {
  const cands = [
    { title: 'ship it', source: 'roadmap', weight: 100 },
    { title: 'ship it', source: 'inbox', weight: 40 },
  ];
  const killedId = nextMoves.moveId('roadmap', 'ship it');
  const picks = nextMoves.pickNextMoves(cands, { killedIds: [killedId], killedTitles: ['ship it'] });
  assert.equal(picks.length, 0, 'same title from a different source stays suppressed');
});

test('pickNextMoves suppresses approved moves so they stop nagging', () => {
  const cands = [{ title: 'approved one', source: 'roadmap', weight: 100 }];
  assert.equal(nextMoves.pickNextMoves(cands, { approvedTitles: ['approved one'] }).length, 0);
});

test('killing or approving an idea never hides a real task with the same title', () => {
  const cands = [
    { title: 'fix login', source: 'roadmap', weight: 100 },
    { title: 'fix login', source: 'task', weight: 60, ref: 'CLI-42' },
  ];
  // kill the roadmap idea by its id + title
  const killed = nextMoves.pickNextMoves(cands, { killedIds: [nextMoves.moveId('roadmap', 'fix login')], killedTitles: ['fix login'] });
  assert.equal(killed.length, 1);
  assert.equal(killed[0].source, 'task', 'the genuine in-flight task survives');
  // same for approve
  const approved = nextMoves.pickNextMoves(cands, { approvedIds: [nextMoves.moveId('roadmap', 'fix login')], approvedTitles: ['fix login'] });
  assert.equal(approved.length, 1);
  assert.equal(approved[0].source, 'task');
});

test('nextMoves suppresses reviewed task receipt fragments from inbox', () => {
  const root = tmp();
  try {
    writeTaskProjection(root, [
      { display_id: 'CLI-1', title: 'Make task accept landing concise', status: 'review' },
      { display_id: 'CLI-2', title: 'Active same title', status: 'claimed', claimed_by: 'auto-improver' },
    ]);
    writeLatestInbox(root, [
      '- **I1:** live idea',
      '- task: CLI-1',
      '- title: Make task accept landing concise',
      '- status: done',
      '- proof: already shipped',
      '- title: Active same title',
    ]);

    const moves = nextMoves.nextMoves(root, 10);
    const titles = moves.map((m) => m.title);

    assert.ok(titles.includes('live idea'), 'real inbox ideas still show');
    assert.ok(!titles.includes('Make task accept landing concise'), 'reviewed task title is not suggested again');
    assert.ok(!titles.some((title) => /^(task|status|proof):/i.test(title)), 'task receipt metadata is not suggested');
    const active = moves.find((m) => m.title === 'Active same title');
    assert.equal(active?.source, 'task', 'real active task survives even when inbox has the same title');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('nextMoves drops generic tick placeholders but keeps concrete inbox ideas', () => {
  const root = tmp();
  try {
    writeLatestInbox(root, [
      '- **I1:** dogfood tick',
      '- **I2:** ship receipt timeline',
      '- **I3:** run one tick',
      '- **I4:** test idea',
    ]);

    const titles = nextMoves.nextMoves(root, 10).map((m) => m.title);
    assert.ok(!titles.includes('dogfood tick'), 'vague dogfood placeholder is not a next move');
    assert.ok(!titles.includes('run one tick'), 'generic tick command is not a next move');
    assert.ok(!titles.includes('test idea'), 'test placeholder is not a next mission');
    assert.ok(titles.includes('ship receipt timeline'), 'concrete inbox ideas still show');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('nextMoves hides Mission XP bookkeeping but keeps real active tasks', () => {
  const root = tmp();
  try {
    writeTaskProjection(root, [
      { display_id: 'CLI-1', title: 'Mission XP: overnight self improvement', status: 'claimed', tag: 'agent-xp', claimed_by: 'auto-improver' },
      { display_id: 'CLI-2', title: 'Fix the real loop card', status: 'claimed', tag: 'loop', claimed_by: 'auto-improver' },
    ]);

    const moves = nextMoves.nextMoves(root, 10);
    const titles = moves.map((m) => m.title);
    assert.ok(!titles.includes('Mission XP: overnight self improvement'), 'internal AgentXP task is not a next move');
    assert.equal(moves.find((m) => m.title === 'Fix the real loop card')?.source, 'task');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('nextMoves adds a seed when only an active mission remains', () => {
  const root = tmp();
  try {
    writeMissions(root, [
      { id: 'mission-1', objective: 'overnight mission', status: 'ready', owner: 'auto-improver' },
    ]);

    let moves = nextMoves.nextMoves(root, 3);
    assert.equal(moves[0].title, 'overnight mission');
    assert.equal(moves[1].title, nextMoves.SELF_IMPROVEMENT_SEED_TITLE);
    assert.equal(moves[1].why, 'active mission has no concrete task queued');

    writeTaskProjection(root, [
      { display_id: 'CLI-2', title: 'Fix the real loop card', status: 'claimed', tag: 'loop', claimed_by: 'auto-improver' },
    ]);
    moves = nextMoves.nextMoves(root, 3);
    assert.ok(moves.some((m) => m.title === 'Fix the real loop card'));
    assert.ok(!moves.some((m) => m.title === nextMoves.SELF_IMPROVEMENT_SEED_TITLE), 'real work suppresses the fallback seed');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('nextMoves uses the latest report suggested target for mission-only seed', () => {
  const root = tmp();
  try {
    writeMissions(root, [
      { id: 'mission-1', objective: 'overnight mission', status: 'ready', owner: 'auto-improver' },
    ]);
    writeReport(root, '2099-01-01-old.md', 'Suggested target: old target.\n');
    writeReport(root, '2099-01-02-new.md', [
      '# Proof',
      '',
      'Suggested target: teach the loop to create the next task from evidence.',
      '',
    ].join('\n'));

    const moves = nextMoves.nextMoves(root, 3);
    assert.equal(moves[1].title, 'Teach the loop to create the next task from evidence');
    assert.equal(moves[1].why, 'latest proof timeline suggested this self-improvement target');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('nextMoves rejects placeholder report targets for mission-only seed', () => {
  const root = tmp();
  try {
    writeMissions(root, [
      { id: 'mission-1', objective: 'overnight mission', status: 'ready', owner: 'auto-improver' },
    ]);
    writeReport(root, '2099-01-02-new.md', [
      '# Proof',
      '',
      'Suggested target: test idea.',
      '',
    ].join('\n'));

    const moves = nextMoves.nextMoves(root, 3);
    assert.equal(moves[1].title, nextMoves.SELF_IMPROVEMENT_SEED_TITLE);
    assert.doesNotMatch(moves.map((move) => move.title).join('\n'), /test idea/i);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('pickNextMoves keeps the highest-weight copy of a duplicated title', () => {
  const cands = [
    { title: 'dup', source: 'inbox', weight: 40 },
    { title: 'dup', source: 'roadmap', weight: 100 },
  ];
  const picks = nextMoves.pickNextMoves(cands, {});
  assert.equal(picks.length, 1);
  assert.equal(picks[0].source, 'roadmap', 'sort-before-dedup keeps the roadmap copy');
});

test('`atris moves --approve` then --json no longer shows the approved move', () => {
  const root = tmp();
  try {
    writeRoadmap(root, ['keep me too', 'approve me']);
    runCli(['moves', '--approve', '2'], root);
    const res = runCli(['moves', '--json'], root);
    const titles = JSON.parse(res.stdout).moves.map((m) => m.title);
    assert.ok(!titles.includes('approve me'), 'approved move should be suppressed, not nag');
    assert.ok(titles.includes('keep me too'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('`atris moves --approve` claims the roadmap item ([~]) so the loop agrees it is handled', () => {
  const root = tmp();
  try {
    writeRoadmap(root, ['approve me', 'keep me']);
    const res = runCli(['moves', '--approve', '1'], root);
    assert.equal(res.status, 0, res.stderr);
    const roadmap = fs.readFileSync(path.join(root, 'ROADMAP.md'), 'utf8');
    assert.match(roadmap, /- \[~\] approve me/, 'approved roadmap move is claimed in ROADMAP');
    assert.match(roadmap, /- \[ \] keep me/, 'the other item stays open');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('resolveSelection prefers a stable id, falls back to position, ignores garbage', () => {
  const { resolveSelection } = require('../commands/moves');
  const moves = nextMoves.pickNextMoves([
    { title: 'a', source: 'roadmap', weight: 100 },
    { title: 'b', source: 'roadmap', weight: 90 },
  ], {});
  assert.deepEqual(resolveSelection(moves, moves[1].id).map((m) => m.title), ['b'], 'resolves by stable id');
  assert.deepEqual(resolveSelection(moves, '1').map((m) => m.title), ['a'], 'positional fallback');
  assert.deepEqual(resolveSelection(moves, '99'), [], 'out of range');
  assert.deepEqual(resolveSelection(moves, 'nope'), [], 'garbage');
});

test('`atris moves --kill <id>` kills exactly that move regardless of position', () => {
  const root = tmp();
  try {
    writeRoadmap(root, ['first', 'second']);
    const secondId = JSON.parse(runCli(['moves', '--json'], root).stdout).moves.find((m) => m.title === 'second').id;
    const res = runCli(['moves', '--kill', secondId], root);
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /killed: second/);
    const after = JSON.parse(runCli(['moves', '--json'], root).stdout).moves.map((m) => m.title);
    assert.ok(!after.includes('second'), 'the id-targeted move is gone');
    assert.ok(after.includes('first'), 'the other move stays');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('`atris moves --approve 99` (out of range) seeds nothing and says so', () => {
  const root = tmp();
  try {
    writeRoadmap(root, ['only one']);
    const res = runCli(['moves', '--approve', '99'], root);
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /no matching move/);
    assert.equal(fs.existsSync(path.join(root, 'atris', 'logs')), false, 'nothing should be seeded');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('recommendations respect business and workspace before ranking or suppressing a title', t => {
  const root = tmp();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const local = { business_id: 'bakery', workspace_id: 'mall' };
  const other = { business_id: 'cafe', workspace_id: 'mall' };
  writeTaskProjection(root, [
    { id: 'order', title: 'Count flour orders', status: 'open', metadata: local },
    { id: 'coffee', title: 'Order coffee', status: 'open', metadata: other },
    { id: 'beans', title: 'Order beans', status: 'open', ...other },
    { id: 'flour', title: 'Order flour', status: 'done', metadata: other },
    { id: 'milk', title: 'Order milk', status: 'claimed', metadata: { ...local, workspace_id: 'station' } },
    { id: 'legacy', title: 'Check door', status: 'open' },
  ]);
  writeMissions(root, [
    { id: 'm', objective: 'Review cafe orders', status: 'ready', ...other },
    { id: 'o', objective: 'Review pastry orders', status: 'running', ...local },
  ]);
  writeRoadmap(root, ['Order flour']);
  const bind = value => fs.writeFileSync(path.join(root, '.atris', 'business.json'), JSON.stringify(value));
  bind(local);
  for (const read of [nextMoves.nextMoves, nextMoves.nextCards]) {
    const titles = read(root, 10).map(row => row.title).sort();
    assert.deepEqual(titles, ['Check door', 'Count flour orders', 'Order flour', 'Review pastry orders']);
  }
  const moves = runCli(['moves', '--json'], root);
  assert.equal(moves.status, 0, moves.stderr);
  assert.doesNotMatch(moves.stdout, /coffee|cafe orders|beans|milk/i);
  bind(other);
  assert.deepEqual(nextMoves.nextMoves(root, 10).map(m => m.title).sort(),
    ['Check door', 'Order beans', 'Order coffee', 'Review cafe orders']);
  assert.equal(nextMoves.workspaceTaskList(root).tasks.length, 6);
  assert.equal(nextMoves.latestMissionRecords(root).size, 2);
});

test('switching businesses also scopes wishes, linked reviews and dream cards', t => {
  const root = tmp();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const state = path.join(root, '.atris', 'state');
  const ts = new Date().toISOString();
  writeMissions(root, [{ id: 'roast', business_id: 'cafe', status: 'complete', objective: 'Roast beans' }]);
  fs.writeFileSync(path.join(state, 'wishes.jsonl'), [
    { id: 'w1', business_id: 'cafe', ts, text: 'Pick beans', status: 'needs_input', questions: ['Which beans?'] },
    { id: 'w2', mission_id: 'roast', ts, text: 'Rate coffee', status: 'shipped' },
  ].map(row => JSON.stringify(row)).join('\n'));
  fs.writeFileSync(path.join(state, 'dreams.jsonl'), JSON.stringify({
    source: 'dream', ts, business_id: 'cafe', title: 'Compare roasts', why: 'Choose a supplier', move: 'Make a chart',
  }));
  for (const business_id of ['bakery', 'cafe']) {
    fs.writeFileSync(path.join(root, '.atris', 'business.json'), JSON.stringify({ business_id }));
    const titles = nextMoves.nextCards(root, 10).map(m => m.title).sort();
    assert.deepEqual(titles, business_id === 'cafe' ? ['Compare roasts', 'Pick beans', 'Rate coffee'] : []);
  }
});

test('a saved move ID and a decision cannot follow a title into another business or workspace', t => {
  const root = tmp();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  writeRoadmap(root, ['Check tomorrow’s bookings']);
  fs.mkdirSync(path.join(root, '.atris'));
  const bind = (business_id, workspace_id) => fs.writeFileSync(path.join(root, '.atris', 'business.json'),
    JSON.stringify({ business_id, workspace_id }));
  const current = () => nextMoves.nextMoves(root)[0];
  bind('bakery', 'mall');
  const original = current();
  bind('cafe', 'mall');
  const other = current();
  assert.notEqual(original.id, other.id);
  assert.match(runCli(['moves', '--approve', original.id], root).stdout, /no matching move/);
  assert.equal(fs.existsSync(nextMoves.todayLogFile(root).file), false);
  nextMoves.recordDecision(root, other, 'kill');
  assert.equal(current(), undefined);
  bind('cafe', 'station');
  assert.notEqual(current().id, other.id);
  bind('bakery', 'mall');
  assert.equal(current().id, original.id);
  assert.equal(nextMoves.nextCards(root)[0].id, original.id);
});

test('a held decision cannot become an ordinary move through a duplicate roadmap title', t => {
  const root = tmp();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const rows = [
    { title: 'Pick a venue', metadata: { tags: ['needs-human'] } },
    { title: 'Confirm a deposit', tag: 'decision' },
    { title: 'Select a logo', metadata: { stage: 'plan' } },
    { title: 'Review a supplier', metadata: { feed: { gate: 'before_start' } } },
  ].map((row, i) => ({ id: 'task-' + i, status: 'open', ...row }));
  writeTaskProjection(root, rows);
  writeRoadmap(root, [...rows.map(row => row.title), 'Compare event dates']);
  assert.deepEqual(nextMoves.nextMoves(root, 10).map(row => row.title), ['Compare event dates']);
  assert.deepEqual(nextMoves.nextCards(root, 10).map(row => row.title), ['Compare event dates']);
  assert.equal(nextMoves.pickRoadmapSeed(root).title, 'Compare event dates');
  assert.equal(nextMoves.readActiveTasks(root, rows).length, rows.length);
});

test('a saved move cannot target a replacement task with the same title and display number', t => {
  const root = tmp();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const save = (id, claimed_by, display_id = 'BKR-1', claimed_at = 1) => writeTaskProjection(root, [
    { id, display_id, title: 'Count daily orders', status: 'claimed', claimed_by, claimed_at },
  ]);
  const current = () => JSON.parse(runCli(['moves', '--json'], root).stdout).moves[0];
  save('first', 'scout');
  const original = current();
  save('first', 'scout', 'BKR-2');
  assert.equal(current().id, original.id);
  save('second', 'scout');
  const stale = runCli(['moves', '--approve', original.id], root);
  assert.match(stale.stdout, /no matching move/);
  assert.equal(fs.existsSync(nextMoves.todayLogFile(root).file), false);
  const second = current();
  assert.notEqual(second.id, original.id);
  save('second', 'writer');
  const reassigned = current();
  assert.notEqual(reassigned.id, second.id);
  nextMoves.recordDecision(root, reassigned, 'kill');
  assert.equal(current(), undefined);
  save('second', 'writer', 'BKR-1', 2);
  assert.notEqual(current().id, reassigned.id);
  save('third', 'writer');
  assert.equal(current().task_id, 'third');
});

test('parking one review leaves a different receipt or wish with the same title available', t => {
  const root = tmp();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const mission = { id: 'one', objective: 'Review bookings', status: 'ready' };
  const cards = () => nextMoves.nextCards(root, 10);
  writeMissions(root, [{ ...mission, receipt_path: 'first.json' }]);
  nextMoves.parkNextCard(root, cards()[0]);
  assert.deepEqual(cards(), []);
  writeMissions(root, [{ ...mission, receipt_path: 'second.json' }]);
  assert.equal(cards()[0]?.next_action.proof_path, 'second.json');
  writeMissions(root, []);
  const wishes = path.join(root, '.atris', 'state', 'wishes.jsonl');
  const write = id => fs.writeFileSync(wishes, JSON.stringify({
    id, text: 'Review bookings', status: 'needs_input', questions: ['Which date?'],
  }));
  write('wish-a');
  nextMoves.parkNextCard(root, cards()[0]);
  assert.deepEqual(cards(), []);
  write('wish-b');
  assert.equal(cards()[0]?.wish_id, 'wish-b');
});

test('moves and next yes refuse a damaged decision file without seeding or claiming anything', t => {
  const root = tmp();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'atris'));
  writeRoadmap(root, ['Count orders']);
  const file = path.join(root, '.atris/state/moves.decisions.jsonl');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '{"decision":"kill"');
  for (const args of [['moves'], ['moves', '--approve', '1'], ['next', 'yes']]) {
    const result = runCli([...args, '--json'], root, { HOME: root });
    assert.equal(result.status, 1);
    assert.equal(JSON.parse(result.stdout).reason, 'decisions_unavailable');
  }
  assert.equal(fs.readFileSync(file, 'utf8'), '{"decision":"kill"');
  assert.deepEqual(nextMoves.todayInboxItems(root), []);
  assert.match(fs.readFileSync(path.join(root, 'ROADMAP.md'), 'utf8'), /\[ \] Count orders/);
});

test('unreadable task state cannot turn a hidden decision into a roadmap approval', t => {
  for (const failure of ['projection', 'database', 'journal']) {
    const root = tmp();
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    fs.mkdirSync(path.join(root, 'atris'));
    writeRoadmap(root, ['Choose a price']);
    const env = { HOME: root, ATRIS_TASKS_DB: path.join(root, 'private.db') };
    writeTaskProjection(root, []);
    const file = failure === 'projection' ? path.join(root, '.atris/state/tasks.projection.json')
      : env.ATRIS_TASKS_DB + (failure === 'journal' ? '-wal' : '');
    fs.writeFileSync(file, 'broken task records');
    for (const args of [['moves'], ['moves', '--approve', '1'], ['moves', '--kill', '1'],
      ['next', 'yes'], ['next', 'skip'], ['next', 'no']]) {
      const result = runCli([...args, '--json'], root, env);
      assert.equal(result.status, 1, failure + ' ' + args + ' ' + result.stdout);
      assert.equal(JSON.parse(result.stdout).reason, 'tasks_unavailable');
      assert.doesNotMatch(result.stdout + result.stderr, /Choose a price|private\.db|broken task records/);
    }
    assert.equal(fs.existsSync(path.join(root, '.atris/state/moves.decisions.jsonl')), false);
    assert.deepEqual(nextMoves.todayInboxItems(root), []);
    assert.match(fs.readFileSync(path.join(root, 'ROADMAP.md'), 'utf8'), /\[ \] Choose a price/);
    assert.equal(fs.readFileSync(file, 'utf8'), 'broken task records');
    fs.unlinkSync(file);
    const restored = runCli(['moves', '--json'], root, env);
    assert.equal(JSON.parse(restored.stdout).moves[0].title, 'Choose a price');
  }
});

test('the shared ranking helpers return no cards until a damaged task list is restored', t => {
  const root = tmp();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  writeRoadmap(root, ['Choose a price']);
  writeTaskProjection(root, null);
  const file = path.join(root, '.atris/state/tasks.projection.json');
  assert.deepEqual(nextMoves.nextMoves(root), []);
  assert.deepEqual(nextMoves.nextCards(root), []);
  fs.unlinkSync(file);
  fs.symlinkSync('unavailable-snapshot', file);
  assert.deepEqual(nextMoves.nextMoves(root), []);
  assert.deepEqual(nextMoves.nextCards(root), []);
  fs.unlinkSync(file);
  writeTaskProjection(root, [{ id: 'held', title: 'Choose a price', status: 'open', tag: 'decision' }]);
  assert.deepEqual(nextMoves.nextMoves(root), []);
  assert.deepEqual(nextMoves.nextCards(root), []);
});

test('an empty database during setup does not claim work before the task tables exist', t => {
  const root = tmp();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  writeRoadmap(root, ['Choose a price']);
  const env = { HOME: root, ATRIS_TASKS_DB: path.join(root, 'tasks.db') };
  fs.writeFileSync(env.ATRIS_TASKS_DB, '');
  const result = runCli(['moves', '--approve', '1'], root, env);
  assert.equal(result.status, 0);
  assert.match(result.stdout, /not ready.*nothing changed/);
  assert.equal(fs.existsSync(path.join(root, '.atris/state/moves.decisions.jsonl')), false);
  assert.deepEqual(nextMoves.todayInboxItems(root), []);
  assert.match(fs.readFileSync(path.join(root, 'ROADMAP.md'), 'utf8'), /\[ \] Choose a price/);
  const json = runCli(['moves', '--approve', '1', '--json'], root, env);
  assert.equal(json.status, 1);
  assert.equal(JSON.parse(json.stdout).reason, 'tasks_unavailable');
});

test('move flags never apply just the recognizable part of a batch', t => {
  const root = tmp();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  writeRoadmap(root, ['Count orders', 'Compare prices', 'Inspect returns']);
  const original = fs.readFileSync(path.join(root, 'ROADMAP.md'), 'utf8');
  const env = { HOME: root };
  const { moves } = JSON.parse(runCli(['moves', '--json'], root, env).stdout);
  for (const args of [
    ['--approve', 'do not approve 1'],
    ['--approve', '1,99'],
    ['--kill', '2,m_missing'],
    ['--approve', moves[0].id, '--kill', 'm_missing'],
    ['--approve', 'm_missing', '--kill', '2'],
    ['--approve', '1', '--kill'],
    ['--approve', '1', '--approve', '2'],
    ['--approve', '1', 'unless', '2'],
  ]) {
    const result = runCli(['moves', ...args], root, env);
    assert.equal(result.status, 1, args.join(' '));
    assert.match(result.stdout, /nothing changed/);
    assert.equal(fs.readFileSync(path.join(root, 'ROADMAP.md'), 'utf8'), original);
    assert.equal(fs.existsSync(path.join(root, '.atris/state/moves.decisions.jsonl')), false);
    assert.deepEqual(nextMoves.todayInboxItems(root), []);
  }
  const valid = runCli(['moves', '--approve', '1,' + moves[0].id, '--kill', '2,3'], root, env);
  assert.equal(valid.status, 0, valid.stdout);
  assert.deepEqual(nextMoves.readDecisions(root).approvedIds, [moves[0].id]);
  assert.deepEqual(nextMoves.readDecisions(root).killedIds, [moves[1].id, moves[2].id]);
  assert.equal(nextMoves.todayInboxItems(root).length, 1);
});

test('an ordinary copy cannot bypass a held decision in the same business', t => {
  const root = tmp();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const hold = { id: 'draft', title: 'Choose a price', status: 'open', tag: 'decision' };
  const copy = { id: 'copy', title: 'CHOOSE  a price', status: 'claimed' };
  const other = { id: 'other', title: 'Count cups', status: 'open' };
  writeTaskProjection(root, [hold, copy, other]);
  for (const read of [nextMoves.nextCards, nextMoves.nextMoves]) {
    assert.deepEqual(read(root, 10).map(item => item.task_id), ['other']);
  }
  writeTaskProjection(root, [{ ...hold, metadata: { business_id: 'different' } }, copy, other]);
  assert.deepEqual(nextMoves.nextMoves(root, 10).map(item => item.task_id), ['copy', 'other']);
});
