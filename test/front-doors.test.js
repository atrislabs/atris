const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const {
  pickRunnableMission,
  isHoursMission,
  runObjective,
  runBudgetSeconds,
  runTickBudget,
} = require('../commands/run-front');
const { planLines, spokenHours } = require('../commands/spaceship');
const { inviteLines } = require('../commands/autopilot-front');
const { spokenLineCount } = require('../lib/first-minute');
const {
  requestStop,
  clearStop,
  stopRequested,
  writeState,
  readState,
} = require('../commands/autopilot-front');

const cliPath = path.join(__dirname, '..', 'bin', 'atris.js');

// Default the CLI cwd to a temp dir, never process.cwd(): the suite runs from
// the repo root, so an inherited cwd makes the CLI mutate the checkout's own
// .atris/state (CLI-1241).
const scratchCwd = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-front-doors-test-'));
test.after(() => fs.rmSync(scratchCwd, { recursive: true, force: true }));

function runCli(args, options = {}) {
  return spawnSync(process.execPath, [cliPath, ...args], {
    cwd: options.cwd || scratchCwd,
    encoding: 'utf8',
    timeout: 30000,
    env: { ...process.env, ATRIS_SKIP_UPDATE_CHECK: '1', ...(options.env || {}) },
  });
}

test('runObjective keeps words, drops flags and their values', () => {
  assert.equal(runObjective(['Fix', 'the', 'login', 'bug', '--minutes', '30', '--json']), 'Fix the login bug');
  assert.equal(runObjective(['--runner', 'codex_goal', '--minutes', '30']), '');
  assert.equal(runObjective(['Fix it', '--engine', 'claude']), 'Fix it');
  assert.equal(runObjective(['--owner', 'growth', '--max-ticks', '4']), '');
});

test('runBudgetSeconds reads minutes and hours', () => {
  assert.equal(runBudgetSeconds(['--minutes', '30']), 1800);
  assert.equal(runBudgetSeconds(['--hours', '2']), 7200);
  assert.equal(runBudgetSeconds([]), null);
});

test('runTickBudget: timed runs are loop contracts, untimed default small', () => {
  assert.equal(runTickBudget([], null), 4);
  assert.equal(runTickBudget([], 3600), 60, 'the time is the limit; the cap only stops a runaway');
  assert.equal(runTickBudget([], 10800), 180, 'seen 2026-11-17: 36 rounds ended a 3-hour run at 1.5 hours');
  assert.equal(runTickBudget(['--max-ticks', '2'], 3600), 2);
});

test('pickRunnableMission prefers running over planning, then ready', () => {
  const map = new Map([
    ['m1', { id: 'm1', status: 'planning', runner: 'atris2', objective: 'older plan', updated_at: '2026-07-01T01:00:00Z' }],
    ['m2', { id: 'm2', status: 'running', runner: 'atris2', objective: 'old run', updated_at: '2026-07-01T02:00:00Z' }],
    ['m3', { id: 'm3', status: 'running', runner: 'claude', objective: 'new run', updated_at: '2026-07-01T03:00:00Z' }],
    ['m4', { id: 'm4', status: 'ready', runner: 'atris2', objective: 'waiting on review', updated_at: '2026-07-01T04:00:00Z' }],
  ]);
  assert.equal(pickRunnableMission(process.cwd(), map).id, 'm3');
  map.delete('m2');
  map.delete('m3');
  assert.equal(pickRunnableMission(process.cwd(), map).id, 'm1');
  map.delete('m1');
  assert.equal(pickRunnableMission(process.cwd(), map).id, 'm4');
});

test('pickRunnableMission skips session-bound runners a headless loop cannot drive', () => {
  const map = new Map([
    ['m1', { id: 'm1', status: 'running', runner: 'codex_goal', objective: 'waits for a live codex session', updated_at: '2026-07-01T06:00:00Z' }],
    ['m2', { id: 'm2', status: 'running', runner: 'manual', objective: 'waits for a human', updated_at: '2026-07-01T07:00:00Z' }],
    ['m3', { id: 'm3', status: 'running', runner: 'atris2', objective: 'headless drivable', updated_at: '2026-07-01T01:00:00Z' }],
  ]);
  assert.equal(pickRunnableMission(process.cwd(), map).id, 'm3');
  map.delete('m3');
  assert.equal(pickRunnableMission(process.cwd(), map), null);
});

test('pickRunnableMission can select caller-session runners when live Codex opts in', () => {
  const map = new Map([
    ['m1', { id: 'm1', status: 'running', runner: 'atris2', objective: 'headless drivable', updated_at: '2026-07-01T01:00:00Z' }],
    ['m2', { id: 'm2', status: 'running', runner: 'codex_goal', objective: 'live codex drivable', updated_at: '2026-07-01T07:00:00Z' }],
  ]);
  assert.equal(pickRunnableMission(process.cwd(), map).id, 'm1');
  assert.equal(pickRunnableMission(process.cwd(), map, { allowCallerSessionRunners: true }).id, 'm2');
});

test('pickRunnableMission skips continuation placeholders and empty maps', () => {
  const map = new Map([
    ['m1', { id: 'm1', status: 'running', runner: 'atris2', objective: 'decide and start the next useful mission after: x', updated_at: '2026-07-01T05:00:00Z' }],
  ]);
  assert.equal(pickRunnableMission(process.cwd(), map), null);
  assert.equal(pickRunnableMission(process.cwd(), new Map()), null);
});

test('autopilot stop/state files round-trip', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-front-doors-'));
  try {
    assert.equal(stopRequested(root), false);
    requestStop(root);
    assert.equal(stopRequested(root), true);
    clearStop(root);
    assert.equal(stopRequested(root), false);

    writeState(root, { pid: 12345, legs: 2, started_at: '2026-07-01T00:00:00Z' });
    const state = readState(root);
    assert.equal(state.pid, 12345);
    assert.equal(state.legs, 2);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('atris autopilot stop works with no live process', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-front-stop-'));
  try {
    const res = runCli(['autopilot', 'stop'], { cwd: root });
    assert.equal(res.status, 0, res.stderr || res.stdout);
    assert.match(res.stdout, /stop marker written|Stopping autopilot/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('atris autopilot status reports not running when idle', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-front-status-'));
  try {
    const res = runCli(['autopilot', 'status'], { cwd: root });
    assert.equal(res.status, 0, res.stderr || res.stdout);
    assert.match(res.stdout, /not running/i);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('isHoursMission names keep-working work', () => {
  assert.equal(isHoursMission({ objective: 'Explore the world for hours' }), true);
  assert.equal(isHoursMission({ objective: 'ship the login fix' }), false);
  assert.equal(isHoursMission({ overnight_loop: { requested_hours: 4 } }), true);
});

test('spaceship planLines talks keep-working English', () => {
  const prev = process.env.ATRIS_OPERATOR;
  process.env.ATRIS_OPERATOR = 'keshav';
  try {
    // No way to send mail here, so no promise to write.
    process.env.ATRIS_BACKEND_ROOT = '/dev/null';
    assert.doesNotMatch(planLines([]).join('\n'), /I'll write you/);
    process.env.SPACESHIP_EMAIL_CMD = 'true';
    const text = planLines([]).join('\n');
    assert.match(text, /hey keshav, I can keep working here for 4 hours\./);
    assert.match(text, /I'll write you if something changes\. next: atris spaceship --yes/);
    assert.equal(spokenLineCount(text), 2);
    assert.doesNotMatch(text, /budget:|tick:|interval|spaceship plan/i);
    assert.equal(spokenHours('1'), '1 hour');
    const quiet = planLines(['--no-email', '--hours', '8']).join('\n');
    assert.match(quiet, /keep working here for 8 hours/);
    assert.doesNotMatch(quiet, /I'll write you/);
    assert.match(quiet, /^next: atris spaceship --no-email --hours 8 --yes$/m);
    assert.ok(require('../package.json').files.includes('scripts/spaceship.sh'));
  } finally {
    delete process.env.SPACESHIP_EMAIL_CMD;
    delete process.env.ATRIS_BACKEND_ROOT;
    if (prev === undefined) delete process.env.ATRIS_OPERATOR;
    else process.env.ATRIS_OPERATOR = prev;
  }
});

test('autopilot inviteLines talks keep-working English', () => {
  const prev = process.env.ATRIS_OPERATOR;
  process.env.ATRIS_OPERATOR = 'keshav';
  try {
    const text = inviteLines().join('\n');
    assert.match(text, /hey keshav, I can keep working until you stop\./);
    assert.match(text, /^next: atris autopilot --yes$/m);
    assert.match(inviteLines(['--hours', '2']).join('\n'), /keep working for 120 minutes\.\n\nnext: atris autopilot --hours 2 --yes$/);
    assert.equal(spokenLineCount(text), 2);
    assert.doesNotMatch(text, /Usage: atris autopilot|always-on|runtime|tick/i);
  } finally {
    if (prev === undefined) delete process.env.ATRIS_OPERATOR;
    else process.env.ATRIS_OPERATOR = prev;
  }
});

test('atris run with no objective talks like bare atris', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-front-run-'));
  try {
    const env = { USER: 'keshav', ATRIS_OPERATOR: 'keshav', ATRIS_RUNNER_PROFILE: '' };
    const desk = runCli([], { cwd: root, env });
    const res = runCli(['run'], { cwd: root, env });
    assert.equal(res.status, desk.status);
    assert.equal(res.stdout.trim(), desk.stdout.trim());
    assert.doesNotMatch(res.stdout, /Resuming mission|no runnable mission/i);
    assert.equal(fs.existsSync(path.join(root, '.atris')), false);
    assert.equal(fs.existsSync(path.join(root, 'atris')), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('atris run --help describes the mission front door and legacy escape hatch', () => {
  const res = runCli(['run', '--help']);
  assert.equal(res.status, 0, res.stderr || res.stdout);
  assert.match(res.stdout, /mission/i);
  assert.match(res.stdout, /--legacy/);
  assert.match(res.stdout, /run logs/);
});

test('atris autopilot --help describes the loop and stop control', () => {
  const res = runCli(['autopilot', '--help']);
  assert.equal(res.status, 0, res.stderr || res.stdout);
  assert.match(res.stdout, /Usage: atris autopilot/);
  assert.match(res.stdout, /Keep working until you stop/);
  assert.match(res.stdout, /autopilot stop/);
  assert.match(res.stdout, /--legacy/);
});

test('signed out of atris, work runs on the coding tool here or names what is missing', (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-front-worker-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const [root, bin, empty] = ['calc', 'bin', 'empty'].map((name) => path.join(base, name));
  for (const dir of [root, bin, empty]) fs.mkdirSync(dir);
  spawnSync('git', ['init', '-q'], { cwd: root });
  const tool = (reply) => fs.writeFileSync(path.join(bin, 'claude'), `#!${process.execPath}
const at = process.argv.indexOf('--session-id');
console.log(process.argv.includes('--help') ? '--output-format --permission-mode --resume --session-id --include-partial-messages'
  : JSON.stringify({ type: 'result', session_id: process.argv[at + 1], ...${JSON.stringify(reply)} }));
process.exit(process.argv.includes('--help') ? 0 : ${reply.is_error ? 1 : 0});
`, { mode: 0o755 });
  const run = (args, dir = bin) => runCli(args, { cwd: root, env: {
    HOME: base, PATH: `${dir}:/usr/bin:/bin`, ATRIS_TOKEN: '', ATRIS_RUNNER_PROFILE: '', ATRIS_CALLER_RUNTIME: 'terminal',
  } });
  assert.equal(run(['init', '--yes'], empty).status, 0);

  for (const args of [['run', 'add subtract'], ['member', 'run', 'executor', 'add subtract'], ['autopilot', '--yes']]) {
    const none = run(args, empty);
    assert.notEqual(none.status, 0);
    assert.match(none.stderr, /no coding tool is installed here[\s\S]*next: npm install -g @anthropic-ai\/claude-code/);
  }
  assert.equal(fs.existsSync(path.join(root, '.atris', 'state', 'missions.jsonl')), false, 'nothing is started');

  // Installed a moment later: found at once, though it was just seen missing.
  tool({ result: 'Not logged in · Please run /login', is_error: true });
  assert.match(run(['add subtract']).stdout, /next: atris run "add subtract"/);
  const out = run(['run', 'add subtract']);
  assert.equal(out.status, 1);
  assert.match(out.stdout, /Blocked: Claude Code is signed out\n[\s\S]*Next: claude auth login/);
  assert.match(run(['autopilot', '--yes']).stdout, /needs you\)\. Legs run: 1\./);
  assert.equal(run(['run', '--legacy', '--once']).status, 1, 'a signed-out tool is not a passed review');

  fs.writeFileSync(path.join(bin, 'claude'), '#!/bin/sh\necho "Invalid API key · Please run /login"; exit 1\n', { mode: 0o755 });
  assert.match(run(['run', 'add subtract']).stdout, /Next: claude auth login/, 'a plain line counts, not only an event');

  tool({ result: 'Added subtract.', is_error: false });
  const ok = run(['run', 'add subtract']);
  assert.equal(ok.status, 0, ok.stdout + ok.stderr);
  assert.match(ok.stdout, /Work: Added subtract\.\nAchieved: yes\nChecked with: git diff --check/);
  assert.doesNotMatch(ok.stdout, /create_goal|auth-required/);
});
