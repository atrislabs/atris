'use strict';

// Command-level tests for commands/drive.js — the argument/help handling and
// the `status` subcommand, which reads .atris/state/drive.jsonl under cwd.
// The integration case uses a disposable project and real local checks.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { driveCommand } = require('../commands/drive');

function makeWorkspace(prefix = 'atris-drive-cmd-') {
  return fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), prefix));
}

function seedHistory(dir, records) {
  const file = path.join(dir, '.atris', 'state', 'drive.jsonl');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, records.map((r) => JSON.stringify(r)).join('\n') + '\n');
}

async function inWorkspace(dir, fn) {
  const prev = process.cwd();
  process.chdir(dir);
  try {
    return await fn();
  } finally {
    process.chdir(prev);
  }
}

async function captureLogs(fn) {
  const lines = [];
  const originalLog = console.log;
  console.log = (...args) => lines.push(args.join(' '));
  try {
    return { result: await fn(), lines };
  } finally {
    console.log = originalLog;
  }
}

function cleanup(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
}

test('drive --help prints usage and returns 0', async () => {
  const { result, lines } = await captureLogs(() => driveCommand(['--help']));
  assert.equal(result, 0);
  const out = lines.join('\n');
  assert.match(out, /atris drive/);
  assert.match(out, /--dry-run/);
  assert.match(out, /--json/);
  assert.match(out, /atris drive status/);
});

test('drive status --help takes the help branch before the status branch', async () => {
  const { result, lines } = await captureLogs(() => driveCommand(['status', '--help']));
  assert.equal(result, 0);
  const out = lines.join('\n');
  assert.match(out, /atris drive - one self-driving tick/);
  assert.doesNotMatch(out, /disengagements per tick/);
});

test('drive status with no history reports zero ticks and returns 0', async () => {
  const dir = makeWorkspace();
  try {
    const { result, lines } = await inWorkspace(dir, () =>
      captureLogs(() => driveCommand(['status'])));
    assert.equal(result, 0);
    assert.deepEqual(lines, ['No drive ticks yet. Run: atris drive']);
  } finally {
    cleanup(dir);
  }
});

test('drive status --json returns seeded history', async () => {
  const dir = makeWorkspace();
  try {
    const records = [
      { at: '2026-10-20T10:00:00.000Z', findings: 3, checked: 5, fixed: 2, disengagements: 1 },
      { at: '2026-10-21T10:00:00.000Z', findings: 1, checked: 6, fixed: 1, disengagements: 0 },
    ];
    seedHistory(dir, records);
    const { result, lines } = await inWorkspace(dir, () =>
      captureLogs(() => driveCommand(['status', '--json'])));
    assert.equal(result, 0);
    const payload = JSON.parse(lines.join('\n'));
    assert.equal(payload.ok, true);
    assert.deepEqual(payload.ticks, records);
  } finally {
    cleanup(dir);
  }
});

test('drive status prints each tick with fixed and disengagement counts', async () => {
  const dir = makeWorkspace();
  try {
    seedHistory(dir, [
      { at: '2026-10-20T10:00:00.000Z', findings: 3, checked: 5, fixed: 2, disengagements: 1 },
      { at: '2026-10-21T10:00:00.000Z', findings: 1, checked: 6, fixed: 1, disengagements: 0 },
    ]);
    const { result, lines } = await inWorkspace(dir, () =>
      captureLogs(() => driveCommand(['status'])));
    assert.equal(result, 0);
    assert.match(lines[0], /disengagements per tick/);
    assert.ok(lines.some((l) => l.includes('2026-10-20T10:00:00.000Z') && l.includes('fixed 2/3') && l.includes('disengagements 1')));
    assert.ok(lines.some((l) => l.includes('2026-10-21T10:00:00.000Z') && l.includes('fixed 1/1') && l.includes('disengagements 0')));
  } finally {
    cleanup(dir);
  }
});

test('drive records the actual check verdict for each stale mission', t => {
  const dir = makeWorkspace();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const state = path.join(dir, '.atris', 'state');
  fs.mkdirSync(state, { recursive: true });
  fs.mkdirSync(path.join(dir, 'atris'));
  const rows = ['missing', 'passing', 'failing'].map((id, index) => ({
    id: 'mission-' + id, status: 'ready', objective: 'Count loaves ' + id, owner: 'builder',
    verifier: index ? 'node -e "process.exit(' + (index - 1) + ')"' : '',
  }));
  fs.writeFileSync(path.join(state, 'missions.jsonl'), rows.map(row => JSON.stringify(row)).join('\n') + '\n');
  const cli = require('node:child_process').spawnSync(process.execPath,
    [path.resolve(__dirname, '../bin/atris.js'), 'drive', '--json'], {
      cwd: dir, encoding: 'utf8', timeout: 20000,
      env: { HOME: dir, PATH: process.env.PATH, USER: 'owner', ATRIS_TASKS_DB: path.join(dir, 'tasks.db'), ATRIS_SKIP_UPDATE_CHECK: '1' },
    });
  assert.equal(cli.status, 0, cli.stderr || cli.stdout);
  const output = JSON.parse(cli.stdout);
  assert.deepEqual(output.fixed_detail.map(row => row.mission_id), ['mission-passing']);
  assert.equal(output.disengagements, 2);
  assert.ok(output.disengagement_detail.some(row => row.mission_id === 'mission-failing' && row.reason === 'verify_tick_failed'));
  const history = JSON.parse(fs.readFileSync(path.join(state, 'drive.jsonl'), 'utf8'));
  assert.equal(history.fixed, 1);
  assert.deepEqual(history.disengagement_detail, output.disengagement_detail);
});

test('drive leaves stale missions in another checkout for that checkout to verify', t => {
  const parent = makeWorkspace();
  t.after(() => fs.rmSync(parent, { recursive: true, force: true }));
  const root = path.join(parent, 'primary');
  const sibling = path.join(parent, 'sibling');
  fs.mkdirSync(root);
  const { runMissionGit, runMissionCli } = require('./helpers/mission-json');
  const git = (...args) => runMissionGit(args, root);
  git('init');
  git('-c', 'user.name=test', '-c', 'user.email=test@example.org', 'commit', '--allow-empty', '-m', 'initial');
  git('worktree', 'add', '--detach', sibling);
  const row = { id: 'mission-sibling-only', status: 'ready', objective: 'Count apples', owner: 'builder', verifier: 'node count.cjs' };
  for (const cwd of [root, sibling]) {
    fs.mkdirSync(path.join(cwd, 'atris'));
    fs.mkdirSync(path.join(cwd, '.atris', 'state'), { recursive: true });
    fs.writeFileSync(path.join(cwd, 'count.cjs'), "require('fs').writeFileSync('checked', 'yes')");
  }
  const journal = path.join('.atris', 'state', 'missions.jsonl');
  fs.writeFileSync(path.join(sibling, journal), JSON.stringify(row) + '\n');
  const drive = cwd => JSON.parse(runMissionCli(['drive', '--json'], { cwd }).stdout);
  const report = drive(root);
  assert.equal(report.fixed, 0);
  assert.equal(report.disengagement_detail[0].worktree_root, fs.realpathSync(sibling));
  assert.equal(report.disengagement_detail[0].reason, 'worktree_check_required');
  assert.equal(fs.existsSync(path.join(root, 'checked')), false);
  assert.equal(fs.existsSync(path.join(root, journal)), false);
  assert.equal(fs.existsSync(path.join(sibling, 'checked')), false);
  assert.equal(drive(sibling).fixed, 1);
  assert.equal(fs.existsSync(path.join(sibling, 'checked')), true);
});
