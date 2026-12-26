const test = require('./helpers/test-part').splitTests('1/8');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const taskStore = require('../lib/task-db');
const {
  cappedClaudeReceiptText,
  selectDueMission,
  selectAtrisGoalMission,
  selectCodexGoalMission,
  usefulClaudeReceiptSummary,
  missionVerifierTimeoutMs,
  missionLandingStepSummary,
  missionLandingLines,
  missionVerifierCheckedText,
  missionVerifierHighLevelTestText,
} = require('../commands/mission');
const { withMissionFullJson, jsonErrorDetail } = require('./helpers/mission-json');
const { scrubAgentEnv } = require('./helpers/agent-env');

const repoRoot = path.resolve(__dirname, '..');
const cliPath = path.join(repoRoot, 'bin', 'atris.js');

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'atris-mission-status-test-'));
}

function cleanupTempDir(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
}

test('mission landing summary strips broken markdown before status renders it', () => {
  assert.equal(
    missionLandingStepSummary('Cut the waiting queue into one honest decision; confirmed with `atris close.'),
    'Cut the waiting queue into one honest decision; confirmed with atris close.',
  );
  assert.equal(
    missionLandingStepSummary('**Killed** an __unverified__ number before it reached the ~~pitch~~.'),
    'Killed an unverified number before it reached the pitch.',
  );
  assert.equal(
    missionLandingLines({ changed: 'Cut the waiting queue into one honest decision; confirmed with `atris close.' })[1],
    '  Changed: Cut the waiting queue into one honest decision; confirmed with atris close.',
  );
  assert.equal(
    missionLandingLines({ changed: 'Done. One brief written, verifier still.' })[1],
    '  Changed: One brief written.',
  );
  assert.equal(
    missionLandingLines({ changed: 'Killed a trap number before it reached the pitch — verified by `test -s` (163 lines, passes). I closed tick 1\'s open item: swept the entire /arena workspace for the store the objective.' })[1],
    '  Changed: Killed a trap number before it reached the pitch.',
  );
  assert.equal(
    missionLandingLines({ changed: 'Verifier passes (45 tests). Now I need to read yesterday\'s operator surfaces. Let me look at the latest receipt.' })[1],
    '  Changed: This proof step recorded no operator-facing result.',
  );
  const fileVerifier = { passed: true, command: 'test -s /Users/private/workspace/EVIDENCE.md' };
  assert.equal(
    missionVerifierCheckedText(fileVerifier, {}),
    'I checked that the saved artifact exists and is not empty.',
  );
  assert.equal(
    missionVerifierHighLevelTestText(fileVerifier, {}),
    'Saved artifact check passed: the file exists and is not empty.',
  );
  const storedFileProof = missionLandingLines({
    changed: 'Killed a trap number before it reached the pitch.',
    checked: 'Verifier passed: test -s /Users/private/workspace/EVIDENCE.md.',
    tested: 'Verifier command passed: test -s /Users/private/workspace/EVIDENCE.md.',
  });
  assert.equal(storedFileProof[2], '  How I checked: I checked that the saved artifact exists and is not empty.');
  assert.equal(storedFileProof[3], '  What I tested: Saved artifact check passed: the file exists and is not empty.');
  assert.doesNotMatch(storedFileProof.join('\n'), /\/Users\/private|test -s/);
  const landVerifier = { passed: true, command: 'node /Users/private/bin/atris.js land status' };
  assert.equal(missionVerifierCheckedText(landVerifier, {}), 'I checked the live landing queue.');
  assert.equal(
    missionVerifierHighLevelTestText(landVerifier, {}),
    'Landing status check passed: the queue and worktree state were readable.',
  );
  const storedLandProof = missionLandingLines({
    changed: 'Cleared duplicate waiting rows.',
    checked: 'Verifier passed: node /Users/private/bin/atris.js land status.',
    tested: 'Verifier command passed: node /Users/private/bin/atris.js land status.',
  });
  assert.equal(storedLandProof[2], '  How I checked: I checked the live landing queue.');
  assert.equal(storedLandProof[3], '  What I tested: Landing status check passed: the queue and worktree state were readable.');
  assert.doesNotMatch(storedLandProof.join('\n'), /\/Users\/private|atris\.js|node /);
  const drillVerifier = { passed: true, command: 'node /Users/private/bin/atris.js drill' };
  assert.equal(missionVerifierCheckedText(drillVerifier, {}), 'I ran the no-model end-to-end workflow drill.');
  assert.equal(
    missionVerifierHighLevelTestText(drillVerifier, {}),
    'End-to-end workflow drill passed in a throwaway workspace.',
  );
  const storedDrillProof = missionLandingLines({
    changed: 'One brief written.',
    checked: 'Verifier passed: node /Users/private/bin/atris.js drill.',
    tested: 'Verifier command passed: node /Users/private/bin/atris.js drill.',
  });
  assert.equal(storedDrillProof[2], '  How I checked: I ran the no-model end-to-end workflow drill.');
  assert.equal(storedDrillProof[3], '  What I tested: End-to-end workflow drill passed in a throwaway workspace.');
  assert.doesNotMatch(storedDrillProof.join('\n'), /\/Users\/private|atris\.js|node /);
});

function isolatedCliEnv(overrides = {}) {
  return {
    ...scrubAgentEnv(),
    ATRIS_SKIP_UPDATE_CHECK: '1',
    ...overrides,
  };
}

function runCli(args, { cwd, env = {} } = {}) {
  const result = spawnSync(process.execPath, [cliPath, ...withMissionFullJson(args)], {
    cwd,
    encoding: 'utf8',
    timeout: 15000,
    env: isolatedCliEnv(env),
  });
  if (result.error) throw result.error;
  return result;
}

function runCliAsync(args, { cwd, env = {} } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cliPath, ...withMissionFullJson(args)], {
      cwd,
      env: isolatedCliEnv(env),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', status => resolve({ status, stdout, stderr }));
  });
}

function latestMissionState(dir, missionId) {
  const stateFile = path.join(dir, '.atris', 'state', 'missions.jsonl');
  if (!fs.existsSync(stateFile)) return null;
  const lines = fs.readFileSync(stateFile, 'utf8').trim().split('\n');
  for (let index = lines.length - 1; index >= 0; index--) {
    try {
      const mission = JSON.parse(lines[index]);
      if (mission.id === missionId) return mission;
    } catch {}
  }
  return null;
}

async function waitForMissionTicks(dir, missionId, minimumTicks, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  let mission = null;
  while (Date.now() < deadline) {
    mission = latestMissionState(dir, missionId);
    if (Number(mission?.last_tick_index || 0) >= minimumTicks) return mission;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`mission did not persist ${minimumTicks} ticks within ${timeoutMs}ms; last tick was ${mission?.last_tick_index || 0}`);
}

function readSummaryReceipt(dir, stdout) {
  const match = stdout.match(/Proof: Summary receipt saved at (.+?\.json)\./);
  assert.ok(match, stdout);
  return JSON.parse(fs.readFileSync(path.join(dir, match[1]), 'utf8'));
}

function hasNodeSqlite() {
  const result = spawnSync(process.execPath, ['-e', 'require("node:sqlite")'], {
    encoding: 'utf8',
    env: { ...process.env, NODE_NO_WARNINGS: '1' },
  });
  return result.status === 0;
}

test('mission verifier timeout can be extended for long suites', () => {
  assert.equal(missionVerifierTimeoutMs({}), 120000);
  assert.equal(missionVerifierTimeoutMs({ ATRIS_MISSION_VERIFIER_TIMEOUT_MS: '300000' }), 300000);
  assert.equal(missionVerifierTimeoutMs({ ATRIS_MISSION_VERIFIER_TIMEOUT_MS: 'bad' }), 120000);
});

test('mission start prints a verifier-preserving tick command when verifier exists', () => {
  const dir = makeTempDir();
  try {
    fs.mkdirSync(path.join(dir, 'atris'), { recursive: true });
    const start = runCli([
      'mission',
      'start',
      '--no-verify',
      'create first proof note',
      '--owner',
      'mission-lead',
      '--runner',
      'manual',
      '--verify',
      'test -f FIRST_PROOF.md',
    ], { cwd: dir });
    assert.equal(start.status, 0, start.stderr || start.stdout);
    assert.match(start.stdout, /Next: atris mission tick mission-\S+ --verify/);
    assert.doesNotMatch(start.stdout, /has no atris\/team\/mission-lead\/ member/);
  } finally {
    cleanupTempDir(dir);
  }
});

function startMission(dir, title) {
  const res = runCli(['mission', 'start', '--no-verify', title, '--owner', 'mission-lead', '--json'], { cwd: dir });
  assert.equal(res.status, 0, res.stderr || res.stdout);
  return JSON.parse(res.stdout).mission;
}

function appendMissionState(dir, mission) {
  const stateDir = path.join(dir, '.atris', 'state');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.appendFileSync(path.join(stateDir, 'missions.jsonl'), JSON.stringify({
    schema: 'atris.mission.v1',
    owner: 'mission-lead',
    cadence: 'manual',
    lane: 'workspace',
    task_ids: [],
    human_asks: [],
    next_action: 'next move',
    ...mission,
  }) + '\n', 'utf8');
}

test('mission status JSON preserves the complete drive schema', () => {
  const dir = makeTempDir();
  try {
    fs.mkdirSync(path.join(dir, 'atris'), { recursive: true });
    const drive = {
      schema: 'atris.mission.drive.v1',
      destination: 'Reach a verified arrival',
      destination_hash: 'destination-hash',
      autonomy_level: 'L1',
      route_version: 1,
      position: 1,
      legs: [{
        objective: 'Persist the trip contract',
        dependencies: [],
        files_or_surface: ['commands/mission.js'],
        verifier: 'node --test test/mission-status.test.js',
        engine_requirements: ['node'],
        risk_lane: 'code',
        fallback: 'return to planning',
        terminal_state: 'verified',
      }],
      hard_gates: ['destination_change'],
      budget: { max_ticks: 4 },
      stop_reason: null,
    };
    appendMissionState(dir, {
      id: 'mission-drive-schema',
      slug: 'drive-schema',
      objective: 'Preserve the drive schema',
      status: 'planning',
      drive,
    });

    const status = runCli(['mission', 'status', 'mission-drive-schema', '--json'], { cwd: dir });
    assert.equal(status.status, 0, status.stderr || status.stdout);
    const payload = JSON.parse(status.stdout);
    assert.deepEqual(payload.missions[0].drive, drive);
  } finally {
    cleanupTempDir(dir);
  }
});

test('mission status requires end-to-end proof placeholder for golden-path AgentXP receipts', () => {
  const dir = makeTempDir();
  try {
    fs.mkdirSync(path.join(dir, 'atris'), { recursive: true });
    appendMissionState(dir, {
      id: 'mission-golden-path',
      slug: 'golden-path',
      objective: 'Golden path zero-knowledge fresh-laptop pass',
      owner: 'onboarding',
      status: 'ready',
      xp_task_enabled: true,
      xp_task: {
        task_id: 'task-golden-path',
        ref: 'CLI-801',
        title: 'Mission XP: Golden path zero-knowledge fresh-laptop pass',
      },
      task_ids: ['task-golden-path'],
      stop_condition: 'a full fresh-environment pass completes with zero new papercuts',
      receipt_path: 'atris/runs/bookkeeping.json',
      next_action: 'queue AgentXP review: atris task current-step --goal-id mission-golden-path --as onboarding --proof "atris/runs/bookkeeping.json" --json',
      updated_at: '2026-07-02T00:00:00.000Z',
    });

    const status = runCli(['mission', 'status', 'mission-golden-path'], { cwd: dir });
    assert.equal(status.status, 0, status.stderr);
    assert.match(status.stdout, /proof needed: zero-papercut end-to-end fresh-laptop receipt/);
    assert.match(status.stdout, /--proof "<zero-papercut end-to-end receipt>"/);
    assert.doesNotMatch(status.stdout, /--proof "atris\/runs\/bookkeeping\.json"/);

    const jsonStatus = runCli(['mission', 'status', 'mission-golden-path', '--json'], { cwd: dir });
    assert.equal(jsonStatus.status, 0, jsonStatus.stderr);
    const payload = JSON.parse(jsonStatus.stdout);
    const mission = payload.missions[0];
    assert.equal(mission.proof_needed, 'zero-papercut end-to-end fresh-laptop receipt; latest mission/tick receipt alone is not enough');
    assert.equal(mission.task_spine.current_step_command, 'atris task current-step --goal-id mission-golden-path --as onboarding --proof "<zero-papercut end-to-end receipt>" --json');
    assert.doesNotMatch(mission.next_action, /atris\/runs\/bookkeeping\.json/);
  } finally {
    cleanupTempDir(dir);
  }
});

test('mission status keeps full-budget work moving until promised time ends', () => {
  const dir = makeTempDir();
  try {
    fs.mkdirSync(path.join(dir, 'atris'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'atris', 'team', 'linguist'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'atris', 'team', 'linguist', 'MEMBER.md'), '# Linguist\n', 'utf8');
    fs.mkdirSync(path.join(dir, 'atris', 'runs'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'atris', 'runs', 'mission-full-budget.json'), JSON.stringify({
      mission_id: 'mission-full-budget',
      at: new Date().toISOString(),
      result: {
        kind: 'tick',
        landing: {
          changed: 'The latest bounded improvement passed its check.',
          next: 'Review proof, then run: atris mission complete mission-full-budget.',
        },
      },
    }), 'utf8');
    fs.writeFileSync(path.join(dir, 'atris', 'runs', 'mission-full-budget-older.json'), JSON.stringify({
      mission_id: 'mission-full-budget',
      at: new Date(Date.now() - 1000).toISOString(),
      result: {
        kind: 'tick',
        landing: {
          changed: 'An earlier bounded improvement passed its check.',
          next: 'Review proof, then run: atris mission complete mission-full-budget --proof "atris/runs/mission-full-budget-older.json".',
        },
      },
    }), 'utf8');
    appendMissionState(dir, {
      id: 'mission-full-budget',
      slug: 'full-budget',
      objective: 'Keep improving operator reports with bounded verified fixes',
      owner: 'linguist',
      status: 'ready',
      xp_task_enabled: true,
      xp_task: { task_id: 'task-full-budget', ref: 'CLI-900', title: 'Mission XP: full budget' },
      task_ids: ['task-full-budget'],
      receipt_path: 'atris/runs/mission-full-budget.json',
      next_action: 'queue AgentXP review: atris task current-step --goal-id mission-full-budget --as linguist --proof "atris/runs/mission-full-budget.json" --json',
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      budget_contract: {
        policy: 'spend_full_budget',
        requested_seconds: 21600,
        budget_label: '6 hours',
      },
    });

    const status = runCli(['mission', 'status', 'mission-full-budget'], { cwd: dir });
    assert.equal(status.status, 0, status.stderr);
    assert.match(status.stdout, /state: working for the full 6 hours/);
    assert.match(status.stdout, /next: keep shipping bounded improvements for the remaining 6h(?: 0m)? of the 6-hour commitment/);
    assert.match(status.stdout, /proof: saved; inspect: atris mission timeline mission-full-budget --limit 5/);
    assert.match(status.stdout, /Proof: Receipt saved in mission history\./);
    assert.doesNotMatch(status.stdout, /atris\/runs\/full-budget\.json/);
    assert.doesNotMatch(status.stdout, /task next:|current-step|Review proof|mission complete/);

    const jsonStatus = runCli(['mission', 'status', 'mission-full-budget', '--json'], { cwd: dir });
    assert.equal(jsonStatus.status, 0, jsonStatus.stderr);
    const mission = JSON.parse(jsonStatus.stdout).missions[0];
    assert.equal(mission.status, 'ready');
    assert.match(mission.next_action, /^keep shipping bounded improvements for the remaining 6h(?: 0m)? of the 6-hour commitment$/);
    assert.equal(mission.task_spine.current_step_command, null);
    assert.match(mission.last_landing.next, /^keep shipping bounded improvements for the remaining 6h(?: 0m)? of the 6-hour commitment$/);

    const statusNow = fs.readFileSync(path.join(dir, 'atris', 'status', 'now.md'), 'utf8');
    assert.match(statusNow, /state: working for the full 6 hours/);
    assert.match(statusNow, /next: keep shipping bounded improvements for the remaining 6h(?: 0m)? of the 6-hour commitment/);
    assert.match(statusNow, /proof: saved; inspect: atris mission timeline mission-full-budget --limit 5/);
    assert.doesNotMatch(statusNow, /atris\/runs\/full-budget\.json/);
    assert.doesNotMatch(statusNow, /task next:|current-step/);
    const memberNow = fs.readFileSync(path.join(dir, 'atris', 'team', 'linguist', 'now.md'), 'utf8');
    assert.match(memberNow, /status: working for the full 6 hours/);
    assert.match(memberNow, /next: keep shipping bounded improvements for the remaining 6h(?: 0m)? of the 6-hour commitment/);
    assert.match(memberNow, /proof: saved; inspect: atris mission timeline mission-full-budget --limit 5/);
    assert.doesNotMatch(memberNow, /atris\/runs\/full-budget\.json/);
    assert.doesNotMatch(memberNow, /task next:|current-step/);

    const timeline = runCli(['mission', 'timeline', 'mission-full-budget'], { cwd: dir });
    assert.equal(timeline.status, 0, timeline.stderr || timeline.stdout);
    assert.match(timeline.stdout, /Next: keep shipping bounded improvements for the remaining 6h(?: 0m)? of the 6-hour commitment/);
    assert.match(timeline.stdout, /Proof: saved in mission history\./);
    assert.match(timeline.stdout, /History:\n  1\. An earlier bounded improvement passed its check\./);
    assert.equal((timeline.stdout.match(/Proof: saved in mission history\./g) || []).length, 1);
    assert.doesNotMatch(timeline.stdout, /Next at the time|Review proof|mission complete|atris\/runs\/mission-full-budget/);
  } finally {
    cleanupTempDir(dir);
  }
});

test('mission status shows paused reason instead of remaining budget time', () => {
  const dir = makeTempDir();
  try {
    fs.mkdirSync(path.join(dir, 'atris'), { recursive: true });
    appendMissionState(dir, {
      id: 'mission-paused-budget',
      slug: 'paused-budget',
      objective: 'Overnight loop that self-paused after repeating ticks',
      owner: 'mission-lead',
      status: 'paused',
      stop_reason: 'stuck-repeating',
      cadence: '15m',
      started_at: new Date(Date.now() - 60_000).toISOString(),
      created_at: new Date(Date.now() - 60_000).toISOString(),
      updated_at: new Date().toISOString(),
      next_action: 'resume with: atris mission tick mission-paused-budget',
      budget_contract: {
        policy: 'spend_full_budget',
        requested_seconds: 8400,
        budget_label: '140 minutes',
      },
    });

    const status = runCli(['mission', 'status', 'mission-paused-budget'], { cwd: dir });
    assert.equal(status.status, 0, status.stderr || status.stdout);
    assert.match(status.stdout, /state: paused: stuck-repeating/);
    assert.doesNotMatch(status.stdout, /working for the full/);
    assert.doesNotMatch(status.stdout, /remaining/);

    const inspect = runCli(['mission', 'inspect', 'mission-paused-budget', '--fields', 'status,runner'], { cwd: dir });
    assert.equal(inspect.status, 0, inspect.stderr || inspect.stdout);
    assert.match(inspect.stdout, /^status: paused: stuck-repeating$/m);
    assert.doesNotMatch(inspect.stdout, /working for the full|remaining/);

    const json = runCli(['mission', 'inspect', 'mission-paused-budget', '--fields', 'status', '--json'], { cwd: dir });
    assert.equal(json.status, 0, json.stderr || json.stdout);
    assert.equal(JSON.parse(json.stdout).fields.status, 'paused');
  } finally {
    cleanupTempDir(dir);
  }
});

function writeMemberProfile(dir, slug, role) {
  fs.mkdirSync(path.join(dir, 'atris', 'team', slug), { recursive: true });
  fs.writeFileSync(path.join(dir, 'atris', 'team', slug, 'MEMBER.md'), [
    '---',
    `name: ${slug}`,
    `role: ${role}`,
    'description: Test member profile.',
    '---',
    '',
    `# ${slug}`,
    '',
  ].join('\n'), 'utf8');
}

function ackNativeCodexGoal(dir, mission, env = {}) {
  const ack = runCli([
    'mission',
    'goal',
    'ack',
    mission.id,
    '--runtime',
    'codex',
    '--status',
    'active',
    '--objective',
    mission.objective,
    '--json',
  ], { cwd: dir, env });
  assert.equal(ack.status, 0, ack.stderr || ack.stdout);
  return JSON.parse(ack.stdout);
}

test('Claude mission receipt summaries skip generic markdown headings', () => {
  const text = [
    '## Receipt',
    '',
    '- Edited atris/runs/bounty-lane/targets-2026-05-10.md with a fresh scoped sweep.',
    '- Next tick: monitor payout surfaces only.',
  ].join('\n');

  assert.equal(
    usefulClaudeReceiptSummary(text),
    'Edited atris/runs/bounty-lane/targets-2026-05-10.md with a fresh scoped sweep.',
  );
  assert.match(cappedClaudeReceiptText(text), /Next tick: monitor payout surfaces only/);
});

test('mission run JSON preserves useful Claude receipt text', () => {
  const dir = makeTempDir();
  try {
    fs.mkdirSync(path.join(dir, 'atris'), { recursive: true });
    const binDir = path.join(dir, 'bin');
    fs.mkdirSync(binDir, { recursive: true });
    const fakeClaude = path.join(binDir, 'claude');
    fs.writeFileSync(fakeClaude, `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args.includes('--help')) {
  console.log('--output-format --permission-mode --resume --session-id --include-partial-messages');
  process.exit(0);
}
const sessionFlag = args.includes('--session-id') ? '--session-id' : '--resume';
const sessionId = args[args.indexOf(sessionFlag) + 1] || 'fake-session';
console.log(JSON.stringify({ type: 'system', session_id: sessionId }));
console.log(JSON.stringify({
  type: 'result',
  session_id: sessionId,
  result: '## Receipt\\n- Edited atris/runs/bounty-lane/targets-2026-05-10.md with a fresh scoped sweep.\\n- Next tick: monitor payout surfaces only.',
  total_cost_usd: 0.01,
  duration_api_ms: 2,
  num_turns: 1
}));
`, 'utf8');
    fs.chmodSync(fakeClaude, 0o755);

    const started = runCli([
      'mission',
      'start',
      '--no-verify',
      'fake claude receipt mission',
      '--owner',
      'mission-lead',
      '--verify',
      'node -e "process.exit(0)"',
      '--json',
    ], { cwd: dir });
    assert.equal(started.status, 0, started.stderr || started.stdout);
    const mission = JSON.parse(started.stdout).mission;
    const run = runCli(['mission', 'run', mission.id, '--max-ticks', '1', '--json'], {
      cwd: dir,
      env: { PATH: `${binDir}:${process.env.PATH}` },
    });
    assert.equal(run.status, 0, run.stderr || run.stdout);
    assert.equal(run.stderr, '');
    assert.equal(run.stdout.trimStart().startsWith('{'), true);
    const payload = JSON.parse(run.stdout);
    assert.equal(payload.ticks[0].claude.summary, 'Edited atris/runs/bounty-lane/targets-2026-05-10.md with a fresh scoped sweep.');
    assert.match(payload.ticks[0].claude.receipt_text, /## Receipt/);
    assert.match(payload.ticks[0].claude.receipt_text, /Next tick: monitor payout surfaces only/);
  } finally {
    cleanupTempDir(dir);
  }
});

test('mission run keeps sleeping Atris2 backend missions running for retry', async () => {
  const dir = makeTempDir();
  let server = null;
  try {
    fs.mkdirSync(path.join(dir, 'atris'), { recursive: true });
    server = http.createServer((req, res) => {
      if (req.url === '/api/atris2/turn') {
        res.writeHead(503, { 'Content-Type': 'text/plain' });
        res.end('backend warming');
        return;
      }
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('not found');
    });
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const { port } = server.address();

    appendMissionState(dir, {
      id: 'sleeping-atris2-backend',
      slug: 'sleeping-atris2-backend',
      objective: 'sleeping atris2 backend mission',
      status: 'running',
      runner: 'atris2',
      last_tick_status: 'errored',
      last_tick_reason: 'claude-error',
      error_streak_count: 5,
      verifier: 'true',
      created_at: '2026-05-02T00:00:00.000Z',
      updated_at: '2026-05-02T00:00:00.000Z',
    });

    for (let attempt = 1; attempt <= 3; attempt++) {
      const run = await runCliAsync(['mission', 'run', 'sleeping-atris2-backend', '--max-ticks', '1', '--json'], {
        cwd: dir,
        env: {
          ATRIS_TOKEN: 'fake-token',
          ATRIS_API_URL: `http://127.0.0.1:${port}/api`,
        },
      });
      assert.equal(run.status, 0, run.stderr || run.stdout);
      const payload = JSON.parse(run.stdout);
      assert.equal(payload.pause_reason, null);
      assert.equal(payload.mission.status, 'running');
      assert.equal(payload.ticks.length, 1);
      assert.equal(payload.ticks[0].status, 'errored');
      assert.equal(payload.ticks[0].reason, 'atris2-backend-unavailable');
      assert.equal(payload.ticks[0].atris2.backend_unavailable, true);
      assert.equal(payload.mission.error_streak_count, attempt, 'changed reason resets prior streak; sleeping backend remains retryable across runs');
    }

    const status = runCli(['mission', 'status', '--status', 'running', '--json'], { cwd: dir });
    assert.equal(status.status, 0, status.stderr || status.stdout);
    const stored = JSON.parse(status.stdout).missions.find((mission) => mission.id === 'sleeping-atris2-backend');
    assert.equal(stored.status, 'running');
    assert.equal(stored.stop_reason, null);
  } finally {
    if (server?.listening) await new Promise((resolve) => server.close(resolve));
    cleanupTempDir(dir);
  }
});

test('mission run treats a stopped AtrisOS computer (409) as a sleeping backend', async () => {
  const dir = makeTempDir();
  let server = null;
  try {
    fs.mkdirSync(path.join(dir, 'atris'), { recursive: true });
    server = http.createServer((req, res) => {
      if (req.url === '/api/atris2/turn') {
        res.writeHead(409, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ detail: 'Computer must be running' }));
        return;
      }
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('not found');
    });
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const { port } = server.address();

    appendMissionState(dir, {
      id: 'stopped-computer-atris2',
      slug: 'stopped-computer-atris2',
      objective: 'stopped computer atris2 mission',
      status: 'running',
      runner: 'atris2',
      verifier: 'true',
      created_at: '2026-05-02T00:00:00.000Z',
      updated_at: '2026-05-02T00:00:00.000Z',
    });

    const run = await runCliAsync(['mission', 'run', 'stopped-computer-atris2', '--max-ticks', '1', '--json'], {
      cwd: dir,
      env: {
        ATRIS_TOKEN: 'fake-token',
        ATRIS_API_URL: `http://127.0.0.1:${port}/api`,
      },
    });
    assert.equal(run.status, 0, run.stderr || run.stdout);
    const payload = JSON.parse(run.stdout);
    assert.equal(payload.pause_reason, null);
    assert.equal(payload.mission.status, 'running');
    assert.equal(payload.ticks[0].reason, 'atris2-backend-unavailable');
    assert.equal(payload.ticks[0].atris2.backend_unavailable, true);
  } finally {
    if (server?.listening) await new Promise((resolve) => server.close(resolve));
    cleanupTempDir(dir);
  }
});

test('mission status filters by status and limits list output', () => {
  const dir = makeTempDir();
  try {
    fs.mkdirSync(path.join(dir, 'atris'), { recursive: true });
    startMission(dir, 'old planning mission');
    const stopped = startMission(dir, 'stopped mission');
    startMission(dir, 'new planning mission');
    assert.equal(runCli(['mission', 'stop', stopped.id, '--reason', 'done'], { cwd: dir }).status, 0);

    const planning = runCli(['mission', 'status', '--status', 'planning', '--limit', '1', '--json'], { cwd: dir });
    assert.equal(planning.status, 0, planning.stderr || planning.stdout);
    const payload = JSON.parse(planning.stdout);
    assert.equal(payload.missions.length, 1);
    assert.equal(payload.missions[0].objective, 'new planning mission');
    assert.equal(payload.missions[0].status, 'planning');

    const active = runCli(['mission', 'status', '--status', 'active', '--json'], { cwd: dir });
    assert.equal(active.status, 0, active.stderr || active.stdout);
    const activePayload = JSON.parse(active.stdout);
    assert.equal(activePayload.missions.length, 2);
    assert.deepEqual(new Set(activePayload.missions.map((mission) => mission.status)), new Set(['planning']));
    assert(!activePayload.missions.some((mission) => ['complete', 'stopped'].includes(mission.status)));
  } finally {
    cleanupTempDir(dir);
  }
});

test('mission status rejects invalid filters before listing history', () => {
  const dir = makeTempDir();
  try {
    fs.mkdirSync(path.join(dir, 'atris'), { recursive: true });
    startMission(dir, 'one mission');

    const badStatus = runCli(['mission', 'status', '--status', 'finished', '--json'], { cwd: dir });
    assert.equal(badStatus.status, 2);
    assert.equal(badStatus.stderr, '');
    const badStatusPayload = JSON.parse(badStatus.stdout);
    assert.equal(badStatusPayload.ok, false);
    assert.equal(jsonErrorDetail(badStatusPayload), 'Invalid --status: finished');

    const badLimit = runCli(['mission', 'status', '--limit', '0', '--json'], { cwd: dir });
    assert.equal(badLimit.status, 2);
    assert.equal(badLimit.stderr, '');
    const badLimitPayload = JSON.parse(badLimit.stdout);
    assert.equal(badLimitPayload.ok, false);
    assert.equal(jsonErrorDetail(badLimitPayload), '--limit must be a positive integer');

    const missing = runCli(['mission', 'status', 'missing-mission', '--json'], { cwd: dir });
    assert.equal(missing.status, 1);
    assert.equal(missing.stderr, '');
    const missingPayload = JSON.parse(missing.stdout);
    assert.equal(missingPayload.ok, false);
    assert.equal(jsonErrorDetail(missingPayload), 'Mission "missing-mission" not found.');

    const humanBadStatus = runCli(['mission', 'status', '--status', 'finished'], { cwd: dir });
    assert.equal(humanBadStatus.status, 2);
    assert.equal(humanBadStatus.stdout, '');
    assert.match(humanBadStatus.stderr, /Invalid --status: finished/);

    const humanMissing = runCli(['mission', 'status', 'missing-mission'], { cwd: dir });
    assert.equal(humanMissing.status, 1);
    assert.equal(humanMissing.stdout, '');
    assert.match(humanMissing.stderr, /Mission "missing-mission" not found\./);
  } finally {
    cleanupTempDir(dir);
  }
});

test('mission status and tick hint when mission id lives in a sibling workspace', () => {
  const parent = makeTempDir();
  const wrongWorkspace = path.join(parent, 'atrisos-backend');
  const missionWorkspace = path.join(parent, 'atris-cli');
  try {
    fs.mkdirSync(wrongWorkspace, { recursive: true });
    fs.mkdirSync(missionWorkspace, { recursive: true });
    appendMissionState(missionWorkspace, {
      id: 'mission-golden-path',
      slug: 'golden-path',
      objective: 'Golden path test mission',
      status: 'running',
      updated_at: '2026-07-02T00:00:00.000Z',
    });
    const canonicalMissionWorkspace = fs.realpathSync(missionWorkspace);

    const status = runCli(['mission', 'status', 'mission-golden-path', '--json', '--full'], { cwd: wrongWorkspace });
    assert.equal(status.status, 1);
    assert.equal(status.stderr, '');
    const payload = JSON.parse(status.stdout);
    assert.equal(jsonErrorDetail(payload), 'Mission "mission-golden-path" not found.');
    assert.equal(payload.workspace_hint.workspace_root, canonicalMissionWorkspace);
    assert.equal(payload.workspace_hint.command, `cd '${canonicalMissionWorkspace}' && atris mission status mission-golden-path`);

    const tick = runCli(['mission', 'tick', 'mission-golden-path', '--summary', 'wrong workspace'], { cwd: wrongWorkspace });
    assert.equal(tick.status, 1);
    assert.equal(tick.stdout, '');
    assert.match(tick.stderr, /Workspace hint: mission mission-golden-path exists in /);
    assert.match(tick.stderr, new RegExp(`cd '${canonicalMissionWorkspace.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}' && atris mission status mission-golden-path`));
  } finally {
    cleanupTempDir(parent);
  }
});

test('mission doctor flags no-verifier, help, stale ready receipts, and blocked always-on loops', () => {
  const dir = makeTempDir();
  try {
    fs.mkdirSync(path.join(dir, 'atris'), { recursive: true });
    appendMissionState(dir, {
      id: 'mission-no-verifier',
      slug: 'mission-no-verifier',
      objective: 'ship without proof',
      status: 'planning',
      verifier: '',
      created_at: '2026-06-30T00:00:00.000Z',
      updated_at: '2026-06-30T00:00:00.000Z',
    });
    appendMissionState(dir, {
      id: 'mission-help',
      slug: 'mission-help',
      objective: '--help',
      status: 'planning',
      verifier: '',
      created_at: '2026-06-30T00:01:00.000Z',
      updated_at: '2026-06-30T00:01:00.000Z',
    });
    appendMissionState(dir, {
      id: 'mission-stale-ready',
      slug: 'mission-stale-ready',
      objective: 'ready with stale receipt',
      status: 'ready',
      verifier: 'node -e "process.exit(0)"',
      verifier_result: { passed: true, command: 'node -e "process.exit(0)"' },
      receipt_path: 'atris/runs/missing-ready-receipt.json',
      created_at: '2026-06-30T00:02:00.000Z',
      updated_at: '2026-06-30T00:02:00.000Z',
    });
    appendMissionState(dir, {
      id: 'mission-blocked-always-on',
      slug: 'mission-blocked-always-on',
      objective: 'blocked overnight loop',
      status: 'blocked',
      always_on: true,
      verifier: 'node -e "process.exit(1)"',
      verifier_result: { passed: false, command: 'node -e "process.exit(1)"' },
      created_at: '2026-06-30T00:03:00.000Z',
      updated_at: '2026-06-30T00:03:00.000Z',
    });

    const doctor = runCli(['mission', 'doctor', '--local', '--json'], { cwd: dir });
    assert.equal(doctor.status, 1);
    assert.equal(doctor.stderr, '');
    const payload = JSON.parse(doctor.stdout);
    assert.equal(payload.ok, false);
    assert.equal(payload.action, 'mission_doctor');
    assert.equal(payload.checked_count, 4);
    assert.equal(payload.finding_count, 5);
    const codes = payload.findings.map((finding) => finding.code);
    assert(codes.includes('missing_verifier'));
    assert(codes.includes('accidental_help_mission'));
    assert(codes.includes('stale_ready_receipt'));
    assert(codes.includes('blocked_always_on_loop'));

    const human = runCli(['mission', 'doctor', '--local'], { cwd: dir });
    assert.equal(human.status, 1);
    assert.match(human.stdout, /Mission doctor: 5 problem\(s\) across 4 mission\(s\)/);
    assert.match(human.stdout, /missing_verifier/);
    assert.match(human.stdout, /accidental_help_mission/);
    assert.match(human.stdout, /stale_ready_receipt/);
    assert.match(human.stdout, /blocked_always_on_loop/);
  } finally {
    cleanupTempDir(dir);
  }
});

test('mission doctor skips drive-parked no-verifier missions but flags stale paused ones', () => {
  const dir = makeTempDir();
  try {
    fs.mkdirSync(path.join(dir, 'atris'), { recursive: true });
    appendMissionState(dir, {
      id: 'mission-drive-parked',
      slug: 'mission-drive-parked',
      objective: 'drive parked no verifier mission',
      status: 'paused',
      verifier: '',
      paused_at: '2026-06-30T00:00:00.000Z',
      stop_reason: 'drive: no verifier + stale, auto-parked (restart with a --verify to resume)',
      created_at: '2026-06-30T00:00:00.000Z',
      updated_at: '2026-06-30T00:00:00.000Z',
    });
    appendMissionState(dir, {
      id: 'mission-stale-paused',
      slug: 'mission-stale-paused',
      objective: 'stale paused mission still needs a verifier',
      status: 'paused',
      verifier: '',
      paused_at: '2026-06-30T00:01:00.000Z',
      stop_reason: 'paused without verifier for later',
      created_at: '2026-06-30T00:01:00.000Z',
      updated_at: '2026-06-30T00:01:00.000Z',
    });

    const doctor = runCli(['mission', 'doctor', '--local', '--json'], { cwd: dir });
    assert.equal(doctor.status, 1);
    assert.equal(doctor.stderr, '');
    const payload = JSON.parse(doctor.stdout);
    assert.equal(payload.checked_count, 2);
    assert.equal(payload.finding_count, 1);
    const missingVerifierIds = payload.findings
      .filter((finding) => finding.code === 'missing_verifier')
      .map((finding) => finding.mission_id);
    assert.deepEqual(missingVerifierIds, ['mission-stale-paused']);
  } finally {
    cleanupTempDir(dir);
  }
});

test('mission doctor passes clean terminal and fresh ready missions', () => {
  const dir = makeTempDir();
  try {
    fs.mkdirSync(path.join(dir, 'atris', 'runs'), { recursive: true });
    const receiptPath = path.join('atris', 'runs', 'passed-ready-receipt.json');
    fs.writeFileSync(path.join(dir, receiptPath), JSON.stringify({
      schema: 'atris.mission_receipt.v1',
      mission_id: 'mission-fresh-ready',
      result: {
        passed: true,
        verifier_result: { passed: true, command: 'node -e "process.exit(0)"' },
      },
    }, null, 2), 'utf8');
    appendMissionState(dir, {
      id: 'mission-fresh-ready',
      slug: 'mission-fresh-ready',
      objective: 'fresh ready mission',
      status: 'ready',
      verifier: 'node -e "process.exit(0)"',
      verifier_result: { passed: true, command: 'node -e "process.exit(0)"' },
      receipt_path: receiptPath,
      created_at: '2026-06-30T00:00:00.000Z',
      updated_at: '2026-06-30T00:00:00.000Z',
    });
    appendMissionState(dir, {
      id: 'mission-complete-no-verifier',
      slug: 'mission-complete-no-verifier',
      objective: 'old manual mission',
      status: 'complete',
      verifier: '',
      created_at: '2026-06-30T00:01:00.000Z',
      updated_at: '2026-06-30T00:01:00.000Z',
    });

    const doctor = runCli(['mission', 'doctor', '--local', '--json'], { cwd: dir });
    assert.equal(doctor.status, 0, doctor.stderr || doctor.stdout);
    const payload = JSON.parse(doctor.stdout);
    assert.equal(payload.ok, true);
    assert.equal(payload.checked_count, 2);
    assert.equal(payload.finding_count, 0);
  } finally {
    cleanupTempDir(dir);
  }
});

test('mission doctor accepts legacy overnight self-improve missions with default verifier', () => {
  const dir = makeTempDir();
  try {
    fs.mkdirSync(path.join(dir, 'atris'), { recursive: true });
    appendMissionState(dir, {
      id: 'mission-legacy-overnight',
      slug: 'mission-legacy-overnight',
      objective: 'work overnight and see where we can self improve. goal after goal nonstop 6 hours',
      owner: 'auto-improver',
      status: 'running',
      runner: 'codex_goal',
      always_on: true,
      cadence: '13m',
      verifier: '',
      overnight_loop: { requested_hours: 6, cadence: '13m' },
      native_goal_ack: {
        runtime: 'codex',
        status: 'active',
        objective: 'work overnight and see where we can self improve. goal after goal nonstop 6 hours',
      },
      created_at: '2026-06-30T12:00:00.000Z',
      updated_at: '2026-06-30T12:00:00.000Z',
    });

    const doctor = runCli(['mission', 'doctor', '--local', '--json'], { cwd: dir });
    assert.equal(doctor.status, 0, doctor.stderr || doctor.stdout);
    const payload = JSON.parse(doctor.stdout);
    assert.equal(payload.ok, true);
    assert.equal(payload.finding_count, 0);

    const status = runCli(['mission', 'status', 'mission-legacy-overnight', '--json'], { cwd: dir });
    assert.equal(status.status, 0, status.stderr || status.stdout);
    const statusPayload = JSON.parse(status.stdout);
    assert.equal(statusPayload.missions[0].verifier, '');
    assert.equal(statusPayload.missions[0].effective_verifier, 'git diff --check');
  } finally {
    cleanupTempDir(dir);
  }
});

test('always-on mission next action does not suggest completion flag', () => {
  const dir = makeTempDir();
  try {
    fs.mkdirSync(path.join(dir, 'atris'), { recursive: true });
    const started = runCli([
      'mission',
      'start',
      '--no-verify',
      'watchdog mission',
      '--owner',
      'mission-lead',
      '--runner',
      'codex_goal',
      '--verify',
      'node -e "process.exit(0)"',
      '--always-on',
      '--json',
    ], { cwd: dir });
    assert.equal(started.status, 0, started.stderr || started.stdout);
    const mission = JSON.parse(started.stdout).mission;
    assert.match(mission.next_action, new RegExp(`atris mission run ${mission.id}`));
    assert.doesNotMatch(mission.next_action, /--complete-on-pass/);

    const initialGoal = runCli(['mission', 'goal', '--json'], { cwd: dir });
    assert.equal(initialGoal.status, 0, initialGoal.stderr || initialGoal.stdout);
    const initialGoalPayload = JSON.parse(initialGoal.stdout);
    assert.equal(initialGoalPayload.goal.mission_id, mission.id);
    assert.match(initialGoalPayload.goal.next_command, /create_goal/);
    assert.match(initialGoalPayload.goal.next_command, new RegExp(`mission goal ack ${mission.id}`));
    assert.doesNotMatch(initialGoalPayload.goal.next_command, /--complete-on-pass/);

    ackNativeCodexGoal(dir, mission);

    const goal = runCli(['mission', 'goal', '--json'], { cwd: dir });
    assert.equal(goal.status, 0, goal.stderr || goal.stdout);
    const goalPayload = JSON.parse(goal.stdout);
    assert.equal(goalPayload.goal.mission_id, mission.id);
    assert.equal(goalPayload.goal.next_command, `atris mission attach-task ${mission.id} --json`);
    assert.doesNotMatch(goalPayload.goal.next_command, /--complete-on-pass/);

    const heartbeat = runCli(['mission', 'goal', '--heartbeat', '--json'], { cwd: dir });
    assert.equal(heartbeat.status, 0, heartbeat.stderr || heartbeat.stdout);
    const heartbeatPayload = JSON.parse(heartbeat.stdout);
    assert.equal(heartbeatPayload.goal.mission_id, mission.id);
    assert.equal(heartbeatPayload.heartbeat.next_heavy_command, `atris mission attach-task ${mission.id} --json`);
    assert.doesNotMatch(heartbeatPayload.heartbeat.next_heavy_command, /--complete-on-pass/);

    const tick = runCli(['mission', 'tick', mission.id, '--verify', '--complete-on-pass', '--json'], { cwd: dir });
    assert.equal(tick.status, 0, tick.stderr || tick.stdout);
    const tickPayload = JSON.parse(tick.stdout);
    assert.equal(tickPayload.mission.status, 'ready');
    assert.match(tickPayload.mission.next_action, new RegExp(`atris mission run ${mission.id}`));
    assert.doesNotMatch(tickPayload.mission.next_action, /--complete-on-pass/);

    const humanTick = runCli(['mission', 'tick', mission.id, '--verify', '--summary', 'Finished the next watchdog proof step'], { cwd: dir });
    assert.equal(humanTick.status, 0, humanTick.stderr || humanTick.stdout);
    assert.match(humanTick.stdout, /Changed: Finished the next watchdog proof step\./);
    assert.match(humanTick.stdout, /Next: Run the next proof step\./);
    assert.doesNotMatch(humanTick.stdout, /complete the mission/);
  } finally {
    cleanupTempDir(dir);
  }
});

test('mission goal keeps always-on ready missions running after xp proof', () => {
  const dir = makeTempDir();
  try {
    fs.mkdirSync(path.join(dir, 'atris'), { recursive: true });
    const now = new Date().toISOString();
    appendMissionState(dir, {
      id: 'always-on-ready-xp',
      slug: 'always-on-ready-xp',
      objective: 'always-on ready xp mission',
      status: 'ready',
      runner: 'codex_goal',
      verifier: 'true',
      always_on: true,
      cadence: '1h',
      receipt_path: 'atris/runs/always-on-ready-xp.json',
      next_action: 'next move: run atris mission run always-on-ready-xp',
      xp_task_enabled: true,
      xp_task: {
        task_id: 'task-always-on-ready-xp',
        ref: 'CLI-999',
        status: 'claimed',
        assigned_to: 'mission-lead',
      },
      task_ids: ['task-always-on-ready-xp'],
      native_goal_ack: {
        runtime: 'codex',
        status: 'active',
        objective: 'always-on ready xp mission',
        acknowledged_at: now,
      },
      last_tick_at: now,
      last_tick_status: 'ran',
      last_tick_reason: 'tick-recorded',
      last_tick_index: 7,
      verifier_result: {
        command: 'true',
        status: 0,
        passed: true,
        stdout: '',
        stderr: '',
      },
      created_at: now,
      updated_at: now,
    });

    const goal = runCli(['mission', 'goal', '--json'], { cwd: dir });
    assert.equal(goal.status, 0, goal.stderr || goal.stdout);
    const payload = JSON.parse(goal.stdout);
    assert.equal(payload.goal.mission_id, 'always-on-ready-xp');
    assert.equal(payload.goal.mission_status, 'ready');
    assert.equal(payload.goal.task_spine.has_task, true);
    assert.equal(payload.goal.next_command, 'atris mission run always-on-ready-xp');
    assert.doesNotMatch(payload.goal.next_command, /task current-step/);

    const heartbeat = runCli(['mission', 'goal', '--heartbeat', '--json'], { cwd: dir });
    assert.equal(heartbeat.status, 0, heartbeat.stderr || heartbeat.stdout);
    const heartbeatPayload = JSON.parse(heartbeat.stdout);
    assert.equal(heartbeatPayload.heartbeat.due, false);
    assert.equal(heartbeatPayload.heartbeat.next_heavy_command, 'atris mission run always-on-ready-xp');
  } finally {
    cleanupTempDir(dir);
  }
});

test('native goal bridge keeps full-budget mission working before task review', () => {
  const dir = makeTempDir();
  try {
    const now = new Date().toISOString();
    appendMissionState(dir, {
      id: 'full-budget-native-goal',
      slug: 'full-budget-native-goal',
      objective: 'keep the promised work window active',
      owner: 'linguist',
      status: 'ready',
      runner: 'codex_goal',
      verifier: 'git diff --check',
      receipt_path: 'atris/runs/full-budget-native-goal.json',
      next_action: 'queue AgentXP review now',
      xp_task_enabled: true,
      xp_task: {
        task_id: 'task-full-budget-native-goal',
        ref: 'CLI-1000',
        status: 'claimed',
        assigned_to: 'linguist',
      },
      task_ids: ['task-full-budget-native-goal'],
      native_goal_ack: {
        runtime: 'codex',
        status: 'active',
        objective: 'keep the promised work window active',
        acknowledged_at: now,
      },
      verifier_result: { command: 'git diff --check', status: 0, passed: true },
      created_at: new Date(Date.now() - 60_000).toISOString(),
      updated_at: now,
      budget_contract: {
        policy: 'spend_full_budget',
        requested_seconds: 21600,
        budget_label: '6 hours',
      },
    });

    const goal = runCli(['mission', 'goal', '--json'], { cwd: dir });
    assert.equal(goal.status, 0, goal.stderr || goal.stdout);
    const payload = JSON.parse(goal.stdout);
    assert.equal(
      payload.goal.next_command,
      'atris mission tick full-budget-native-goal --verify --summary "<what changed>"',
    );
    assert.doesNotMatch(payload.goal.next_command, /task current-step|AgentXP|review/);
  } finally {
    cleanupTempDir(dir);
  }
});

test('visible goal bridge holds completion for full budget while raw status stays ready', () => {
  const dir = makeTempDir();
  try {
    const now = new Date().toISOString();
    appendMissionState(dir, {
      id: 'full-budget-visible-goal',
      slug: 'full-budget-visible-goal',
      objective: 'keep visible completion honest',
      owner: 'linguist',
      status: 'ready',
      runner: 'codex_goal',
      verifier: 'git diff --check',
      native_goal_ack: {
        runtime: 'codex',
        status: 'active',
        objective: 'keep visible completion honest',
        acknowledged_at: now,
      },
      created_at: new Date(Date.now() - 60_000).toISOString(),
      updated_at: now,
      budget_contract: {
        policy: 'spend_full_budget',
        requested_seconds: 21600,
        budget_label: '6 hours',
      },
    });

    const goal = runCli(['mission', 'goal', '--json'], { cwd: dir });
    assert.equal(goal.status, 0, goal.stderr || goal.stdout);
    const payload = JSON.parse(goal.stdout);
    assert.equal(payload.goal.mission_status, 'ready');
    assert.match(payload.goal.visible_goal.operations.complete_after_proof, /do not call update_goal until the full budget is used/);
    assert.match(payload.goal.codex_tool_contract.complete_current_goal, /do not call update_goal until the full budget is used/);
    assert.ok(payload.goal.visible_goal.guardrails.some((line) => /Keep the matching native goal active until the full budget is used/.test(line)));

    const card = fs.readFileSync(path.join(dir, 'atris', 'status', 'codex-goal.md'), 'utf8');
    assert.match(card, /- status: working for the full 6 hours/);
    assert.doesNotMatch(card, /- status: ready/);
    assert.match(card, /visible goal hold: .*do not call update_goal until the full budget is used/);
    assert.doesNotMatch(card, /visible goal complete: .*do not call update_goal/);
  } finally {
    cleanupTempDir(dir);
  }
});

test('goal controller card distinguishes active goal from required write', () => {
  const dir = makeTempDir();
  try {
    const now = new Date().toISOString();
    appendMissionState(dir, {
      id: 'active-controller-goal',
      slug: 'active-controller-goal',
      objective: 'keep active controller state honest',
      owner: 'linguist',
      status: 'running',
      runner: 'codex_goal',
      verifier: 'git diff --check',
      native_goal_ack: {
        runtime: 'codex',
        status: 'active',
        objective: 'keep active controller state honest',
        acknowledged_at: now,
      },
      created_at: now,
      updated_at: now,
    });

    const goal = runCli(['mission', 'goal', '--json'], { cwd: dir });
    assert.equal(goal.status, 0, goal.stderr || goal.stdout);
    const payload = JSON.parse(goal.stdout);
    assert.equal(payload.goal.visible_goal.status, 'active');
    assert.equal(payload.goal.visible_goal.operations.create_when_no_goal, null);
    const card = fs.readFileSync(path.join(dir, 'atris', 'status', 'codex-goal.md'), 'utf8');
    assert.match(card, /- platform goal write required: false/);
    assert.doesNotMatch(card, /visible goal create:|platform write blocked:/);
  } finally {
    cleanupTempDir(dir);
  }
});

test('mission goal keeps a completed Codex task closed and routes the mission to a new task', () => {
  const dir = makeTempDir();
  try {
    fs.mkdirSync(path.join(dir, 'atris'), { recursive: true });
    appendMissionState(dir, {
      id: 'mission-after-completed-task',
      slug: 'mission-after-completed-task',
      objective: 'run the next bounded mission',
      owner: 'mission-lead',
      status: 'running',
      runner: 'codex_goal',
      verifier: 'node -e "process.exit(0)"',
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    });

    const goal = runCli([
      'mission',
      'goal',
      '--native-goal-status',
      'complete',
      '--native-goal-objective',
      'finished original task',
      '--json',
    ], { cwd: dir });
    assert.equal(goal.status, 2, goal.stderr || goal.stdout);
    const payload = JSON.parse(goal.stdout);
    assert.equal(payload.ok, true);
    assert.equal(payload.action, 'completed_task_closed');
    assert.equal(payload.requires_new_task, true);
    assert.equal(payload.requires_native_goal_start, false);
    assert.equal(payload.native_goal_action, null);
    assert.equal(payload.goal.visible_goal.status, 'completed_task_closed');
    assert.equal(payload.goal.visible_goal.operations.create_when_no_goal, null);
    assert.match(payload.goal.visible_goal.operations.completed_task_action, /new dedicated Codex task/);
    assert.match(payload.goal.next_command, /new Codex task/);

    const card = fs.readFileSync(path.join(dir, 'atris', 'status', 'codex-goal.md'), 'utf8');
    assert.match(card, /completed task: stop this task and create a new dedicated Codex task/);
    assert.doesNotMatch(card, /visible goal create:/);
  } finally {
    cleanupTempDir(dir);
  }
});

test('mission run and tick preserve a completed Codex task without doing work', () => {
  const dir = makeTempDir();
  try {
    fs.mkdirSync(path.join(dir, 'atris'), { recursive: true });
    appendMissionState(dir, {
      id: 'active-mission-closed-task',
      slug: 'active-mission-closed-task',
      objective: 'continue only in a fresh Codex task',
      owner: 'mission-lead',
      status: 'running',
      runner: 'codex_goal',
      verifier: 'node -e "process.exit(0)"',
      last_tick_index: 0,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    });

    for (const args of [
      ['mission', 'run', 'active-mission-closed-task', '--no-claude'],
      ['mission', 'tick', 'active-mission-closed-task'],
    ]) {
      const command = runCli([
        ...args,
        '--native-goal-status',
        'complete',
        '--native-goal-objective',
        'finished original task',
        '--json',
      ], { cwd: dir });
      assert.equal(command.status, 2, command.stderr || command.stdout);
      const payload = JSON.parse(command.stdout);
      assert.equal(payload.code, 'completed_task_closed');
      assert.equal(payload.requires_new_task, true);
      assert.equal(payload.requires_native_goal_start, false);
      assert.match(payload.next_action, /new Codex task/);
    }

    const stored = fs.readFileSync(path.join(dir, '.atris', 'state', 'missions.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map(line => JSON.parse(line))
      .filter(row => row.id === 'active-mission-closed-task');
    assert.equal(stored.length, 1);
    assert.equal(stored[0].last_tick_index, 0);
    assert.equal(fs.existsSync(path.join(dir, 'atris', 'runs')), false);
  } finally {
    cleanupTempDir(dir);
  }
});

test('goal handshake keeps matching native goal active for full budget', () => {
  const dir = makeTempDir();
  try {
    const now = new Date().toISOString();
    appendMissionState(dir, {
      id: 'full-budget-goal-handshake',
      slug: 'full-budget-goal-handshake',
      objective: 'keep the matching native goal active',
      owner: 'linguist',
      status: 'ready',
      runner: 'codex_goal',
      verifier: 'git diff --check',
      native_goal_ack: {
        runtime: 'codex',
        status: 'active',
        objective: 'keep the matching native goal active',
        acknowledged_at: now,
      },
      created_at: new Date(Date.now() - 60_000).toISOString(),
      updated_at: now,
      budget_contract: {
        policy: 'spend_full_budget',
        requested_seconds: 21600,
        budget_label: '6 hours',
      },
    });

    const json = runCli(['mission', 'goal', '--json'], { cwd: dir });
    assert.equal(json.status, 0, json.stderr || json.stdout);
    const payload = JSON.parse(json.stdout);
    assert.match(payload.goal.replace_after, /keep the matching Codex \/goal active until the full budget is used/);
    assert.doesNotMatch(payload.goal.replace_after, /replace the Codex \/goal/);

    const text = runCli(['mission', 'goal'], { cwd: dir });
    assert.equal(text.status, 0, text.stderr || text.stdout);
    assert.match(text.stdout, /After each proof.*keep the matching Codex \/goal active until the full budget is used\./);
    assert.doesNotMatch(text.stdout, /replace the Codex \/goal/);
  } finally {
    cleanupTempDir(dir);
  }
});

test('mission tick can write a passing ad hoc verifier receipt', () => {
  const dir = makeTempDir();
  try {
    fs.mkdirSync(path.join(dir, 'atris'), { recursive: true });
    const started = runCli([
      'mission',
      'start',
      '--no-verify',
      'ad hoc verifier receipt mission',
      '--owner',
      'mission-lead',
      '--json',
    ], { cwd: dir });
    assert.equal(started.status, 0, started.stderr || started.stdout);
    const mission = JSON.parse(started.stdout).mission;
    assert.equal(mission.verifier, '');

    const verifier = 'node -e "process.exit(0)"';
    const tick = runCli([
      'mission',
      'tick',
      mission.id,
      '--verify',
      verifier,
      '--summary',
      'proof command passed',
      '--json',
    ], { cwd: dir });
    assert.equal(tick.status, 0, tick.stderr || tick.stdout);
    const payload = JSON.parse(tick.stdout);
    assert.equal(payload.verifier_result.passed, true);
    assert.equal(payload.verifier_result.command, verifier);
    assert.equal(payload.mission.verifier, '');
    assert.equal(payload.mission.verifier_result.passed, true);
    assert.equal(payload.mission.verifier_result.command, verifier);

    const receipt = JSON.parse(fs.readFileSync(path.join(dir, payload.receipt_path), 'utf8'));
    assert.equal(receipt.verifier, null);
    assert.equal(receipt.result.frozen.verifier, verifier);
    assert.equal(receipt.result.verifier_result.passed, true);
    assert.equal(receipt.result.verifier_result.command, verifier);
    assert.equal(receipt.result.passed, true);
  } finally {
    cleanupTempDir(dir);
  }
});

test('mission status normalizes stale terminal next actions', () => {
  const dir = makeTempDir();
  try {
    fs.mkdirSync(path.join(dir, 'atris'), { recursive: true });
    fs.mkdirSync(path.join(dir, '.atris', 'state'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.atris', 'state', 'missions.jsonl'), JSON.stringify({
      schema: 'atris.mission.v1',
      id: 'legacy-complete',
      slug: 'legacy-complete',
      objective: 'legacy complete mission',
      owner: 'mission-lead',
      status: 'complete',
      verifier: 'npm test',
      next_action: 'run verifier with `atris mission tick <id> --verify`',
      created_at: '2026-05-09T00:00:00.000Z',
      updated_at: '2026-05-09T00:01:00.000Z',
    }) + '\n', 'utf8');

    const status = runCli(['mission', 'status', 'legacy-complete', '--json'], { cwd: dir });
    assert.equal(status.status, 0, status.stderr || status.stdout);
    const statusPayload = JSON.parse(status.stdout);
    assert.equal(statusPayload.missions[0].status, 'complete');
    assert.equal(statusPayload.missions[0].next_action, 'mission complete');

    const tick = runCli(['mission', 'tick', 'legacy-complete', '--json'], { cwd: dir });
    assert.equal(tick.status, 0, tick.stderr || tick.stdout);
    const tickPayload = JSON.parse(tick.stdout);
    assert.equal(tickPayload.mission.status, 'complete');
    assert.equal(tickPayload.mission.next_action, 'mission complete');
  } finally {
    cleanupTempDir(dir);
  }
});

test('mission complete emits a human-readable landing receipt', () => {
  const dir = makeTempDir();
  try {
    fs.mkdirSync(path.join(dir, 'atris'), { recursive: true });
    const started = runCli([
      'mission',
      'start',
      '--no-verify',
      'json complete receipt mission',
      '--owner',
      'mission-lead',
      '--verify',
      'node -e "process.exit(0)"',
      '--json',
    ], { cwd: dir });
    assert.equal(started.status, 0, started.stderr || started.stdout);
    const mission = JSON.parse(started.stdout).mission;
    const tick = runCli(['mission', 'tick', mission.id, '--verify', '--json'], { cwd: dir });
    assert.equal(tick.status, 0, tick.stderr || tick.stdout);
    const receiptPath = JSON.parse(tick.stdout).receipt_path;

    const completed = runCli(['mission', 'complete', mission.id, '--proof', receiptPath, '--json'], { cwd: dir });
    assert.equal(completed.status, 0, completed.stderr || completed.stdout);
    const payload = JSON.parse(completed.stdout);
    assert.equal(payload.action, 'mission_completed');
    assert.equal(payload.mission.status, 'complete');
    assert.equal(payload.landing.happened, 'json complete receipt mission is complete.');
    assert.equal(payload.landing.reason, '');
    assert.match(payload.landing.checked, /passing verifier receipt/);
    assert.match(payload.landing.tested, /Verifier command passed: node -e "process\.exit\(0\)"/);
    assert.match(payload.result.saved, /Proof saved at/);
    assert.match(payload.landing.artifact, /^Open timeline at atris\/runs\/mission-/);
    assert.match(payload.result.artifact, /^atris\/runs\/mission-/);
    assert.equal(fs.existsSync(path.join(dir, payload.artifact.index_html)), true);
    assert.equal(fs.existsSync(path.join(dir, payload.artifact.index_md)), true);
    assert.equal(fs.existsSync(path.join(dir, payload.artifact.blocks_json)), true);
    assert.equal(fs.existsSync(path.join(dir, payload.artifact.raw_json)), true);
    const blocks = JSON.parse(fs.readFileSync(path.join(dir, payload.artifact.blocks_json), 'utf8'));
    const timeline = blocks.blocks.find((block) => block.type === 'timeline');
    assert.equal(Boolean(timeline), true);
    assert(timeline.items.some((item) => item.title === 'Goal 1 done'));
    assert.equal(timeline.items.at(-1).title, 'Mission accomplished');
    assert.equal(payload.mission.landing.happened, payload.landing.happened);
    assert.equal(payload.mission.result.saved, payload.result.saved);

    const humanStarted = runCli([
      'mission',
      'start',
      '--no-verify',
      'human complete receipt mission',
      '--owner',
      'mission-lead',
      '--verify',
      'node -e "process.exit(0)"',
      '--json',
    ], { cwd: dir });
    assert.equal(humanStarted.status, 0, humanStarted.stderr || humanStarted.stdout);
    const humanMission = JSON.parse(humanStarted.stdout).mission;
    const humanTick = runCli(['mission', 'tick', humanMission.id, '--verify', '--json'], { cwd: dir });
    assert.equal(humanTick.status, 0, humanTick.stderr || humanTick.stdout);
    const humanReceiptPath = JSON.parse(humanTick.stdout).receipt_path;

    const humanCompleted = runCli(['mission', 'complete', humanMission.id, '--proof', humanReceiptPath], { cwd: dir });
    assert.equal(humanCompleted.status, 0, humanCompleted.stderr || humanCompleted.stdout);
    assert.match(humanCompleted.stdout, /Landing:/);
    assert.match(humanCompleted.stdout, /Changed: human complete receipt mission is complete\./);
    assert.doesNotMatch(humanCompleted.stdout, /Why it matters:/);
    assert.match(humanCompleted.stdout, /Artifact: Open timeline at atris\/runs\/mission-/);
    assert.match(humanCompleted.stdout, /How I checked: I checked the passing verifier receipt/);
    assert.match(humanCompleted.stdout, /What I tested: Verifier command passed: node -e "process\.exit\(0\)"/);
    assert.match(humanCompleted.stdout, /Proof: Proof saved at/);
    assert.match(humanCompleted.stdout, /Next: Pick the next customer-facing move\./);
    assert.doesNotMatch(humanCompleted.stdout, /AgentXP:/);
  } finally {
    cleanupTempDir(dir);
  }
});

test('mission complete credits ad hoc passing receipt before no-verifier fallback', () => {
  const dir = makeTempDir();
  try {
    fs.mkdirSync(path.join(dir, 'atris'), { recursive: true });
    const started = runCli([
      'mission',
      'start',
      '--no-verify',
      'ad hoc verifier completion receipt',
      '--owner',
      'mission-lead',
      '--json',
    ], { cwd: dir });
    assert.equal(started.status, 0, started.stderr || started.stdout);
    const mission = JSON.parse(started.stdout).mission;

    const tick = runCli([
      'mission',
      'tick',
      mission.id,
      '--verify',
      'node -e "process.exit(0)"',
      '--summary',
      'Proved with an ad hoc verifier.',
      '--json',
    ], { cwd: dir });
    assert.equal(tick.status, 0, tick.stderr || tick.stdout);
    const receiptPath = JSON.parse(tick.stdout).receipt_path;

    const completed = runCli(['mission', 'complete', mission.id, '--proof', receiptPath, '--json'], { cwd: dir });
    assert.equal(completed.status, 0, completed.stderr || completed.stdout);
    const payload = JSON.parse(completed.stdout);
    assert.equal(payload.mission.completion_gate.source, 'receipt');
    assert.match(payload.landing.checked, /passing verifier receipt/);
    assert.doesNotMatch(payload.landing.checked, /No verifier was configured/);
  } finally {
    cleanupTempDir(dir);
  }
});

test('mission run objective starts with a plain summary instead of runner plumbing', () => {
  const dir = makeTempDir();
  try {
    fs.mkdirSync(path.join(dir, 'atris'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'atris', 'team', 'mission-lead'), { recursive: true });
    const started = runCli([
      'mission',
      'run',
      'human started takeoff',
      '--no-preflight',
      '--owner',
      'mission-lead',
      '--runner',
      'codex_goal',
      '--verify',
      'node -e "process.exit(0)"',
    ], { cwd: dir });
    assert.equal(started.status, 0, started.stderr || started.stdout);
    assert.match(started.stdout, /^Mission started\.$/m);
    assert.match(started.stdout, /Goal: human started takeoff/);
    assert.match(started.stdout, /Done when: the first result is checked and ready to review\./);
    assert.match(started.stdout, /Saved: Atris will remember this mission and its progress\./);
    assert.match(started.stdout, /How it will be checked: A completion check is ready and will run before the result is ready\./);
    assert.match(started.stdout, /Next: Start the first piece of work in this chat\./);
    assert.doesNotMatch(started.stdout, /^(Started mission|Owner|Runner|Atris goal|Codex goal):/m);
    assert.doesNotMatch(started.stdout, /verifier|visible goal|task spine|receipt|\.atris|jsonl/i);
    assert.doesNotMatch(started.stdout, /^Landing:/m);
  } finally {
    cleanupTempDir(dir);
  }
});

test('full-budget mission keeps running after early passing proof', () => {
  const dir = makeTempDir();
  try {
    fs.mkdirSync(path.join(dir, 'atris'), { recursive: true });

    const run = runCli([
      'mission',
      'run',
      'work on useful things for 5 hours while I sleep',
      '--verify',
      'node -e "process.exit(0)"',
      '--json',
    ], { cwd: dir });
    assert.equal(run.status, 0, run.stderr || run.stdout);
    const started = JSON.parse(run.stdout);
    assert.equal(started.budget_contract.policy, 'spend_full_budget');
    assert.equal(started.budget_contract.requested_seconds, 18000);
    ackNativeCodexGoal(dir, started.mission);

    const tick = runCli(['mission', 'tick', started.mission.id, '--verify', '--complete-on-pass', '--json'], { cwd: dir });
    assert.equal(tick.status, 0, tick.stderr || tick.stdout);
    const tickPayload = JSON.parse(tick.stdout);
    assert.equal(tickPayload.mission.status, 'ready');
    assert.equal(tickPayload.continuation_goal, null);
    assert.doesNotMatch(tickPayload.mission.next_action, /^mission complete$/);

    const complete = runCli(['mission', 'complete', started.mission.id, '--proof', tickPayload.receipt_path, '--json'], { cwd: dir });
    assert.equal(complete.status, 2);
    assert.match(jsonErrorDetail(JSON.parse(complete.stdout)), /full-budget mission still has/);
    assert.match(jsonErrorDetail(JSON.parse(complete.stdout)), /keep picking the next useful move/);
  } finally {
    cleanupTempDir(dir);
  }
});

test('full-budget passing tick without xp or always-on stays running and names the remaining budget', () => {
  const dir = makeTempDir();
  try {
    fs.mkdirSync(path.join(dir, 'atris'), { recursive: true });

    const start = runCli([
      'mission', 'start', '--no-verify', 'spend the whole hour improving proofs',
      '--owner', 'tester',
      '--lane', 'code',
      '--minutes', '60',
      '--verify', 'node -e "process.exit(0)"',
      '--json',
    ], { cwd: dir });
    assert.equal(start.status, 0, start.stderr || start.stdout);
    const mission = JSON.parse(start.stdout).mission;
    assert.equal(mission.budget_contract.policy, 'spend_full_budget');
    assert.equal(mission.runner, 'manual');

    // --complete-on-pass would normally finish, but budget-left overrides it:
    // a passing tick with time on the clock is a loop, not a finish.
    const tick = runCli(['mission', 'tick', mission.id, '--verify', '--complete-on-pass', '--json'], { cwd: dir });
    assert.equal(tick.status, 0, tick.stderr || tick.stdout);
    const payload = JSON.parse(tick.stdout);
    assert.equal(payload.mission.status, 'running');
    assert.notEqual(payload.mission.status, 'complete');
    assert.match(payload.mission.next_action, /left on the budget/);
    assert.match(payload.mission.next_action, /pick the next useful move/);
    assert.match(payload.mission.next_action, new RegExp(`atris mission tick ${mission.id} --verify`));
  } finally {
    cleanupTempDir(dir);
  }
});

test('mission show/info/view alias to status and never create a mission', () => {
  const dir = makeTempDir();
  try {
    fs.mkdirSync(path.join(dir, 'atris'), { recursive: true });
    const mission = startMission(dir, 'aliased read-only view');

    const statePath = path.join(dir, '.atris', 'state', 'missions.jsonl');
    const before = fs.readFileSync(statePath, 'utf8');

    for (const alias of ['show', 'info', 'view']) {
      const res = runCli(['mission', alias, mission.id, '--json'], { cwd: dir });
      assert.equal(res.status, 0, `${alias}: ${res.stderr || res.stdout}`);
      const payload = JSON.parse(res.stdout);
      assert.equal(payload.action, 'mission_status', alias);
      assert.equal(payload.missions.length, 1, alias);
      assert.equal(payload.missions[0].id, mission.id, alias);
    }

    // Read-only aliases must not mutate or append to the mission store.
    assert.equal(fs.readFileSync(statePath, 'utf8'), before);
  } finally {
    cleanupTempDir(dir);
  }
});

test('mission show/info/view error on an unknown id with exit 1 and create nothing', () => {
  const dir = makeTempDir();
  try {
    fs.mkdirSync(path.join(dir, 'atris'), { recursive: true });
    const statePath = path.join(dir, '.atris', 'state', 'missions.jsonl');

    for (const alias of ['show', 'info', 'view']) {
      const res = runCli(['mission', alias, 'mission-does-not-exist', '--json'], { cwd: dir });
      assert.equal(res.status, 1, `${alias}: ${res.stdout}`);
      const payload = JSON.parse(res.stdout);
      assert.equal(payload.ok, false, alias);
      assert.match(jsonErrorDetail(payload), /not found/, alias);
    }

    // A read of an unknown id must never seed a mission store.
    assert.equal(fs.existsSync(statePath), false);
  } finally {
    cleanupTempDir(dir);
  }
});

test('mission run summary starts with product landing instead of run internals', () => {
  const dir = makeTempDir();
  try {
    fs.mkdirSync(path.join(dir, 'atris'), { recursive: true });
    const started = runCli([
      'mission',
      'start',
      '--no-verify',
      'human run summary landing',
      '--owner',
      'mission-lead',
      '--runner',
      'codex_goal',
      '--verify',
      'node -e "process.exit(0)"',
      '--json',
    ], { cwd: dir });
    assert.equal(started.status, 0, started.stderr || started.stdout);
    const mission = JSON.parse(started.stdout).mission;

    const ack = runCli([
      'mission',
      'goal',
      'ack',
      mission.id,
      '--runtime',
      'codex',
      '--status',
      'active',
      '--objective',
      mission.objective,
      '--json',
    ], { cwd: dir });
    assert.equal(ack.status, 0, ack.stderr || ack.stdout);

    const ran = runCli(['mission', 'run', mission.id, '--max-ticks', '1'], { cwd: dir });
    assert.equal(ran.status, 0, ran.stderr || ran.stdout);
    assert.match(ran.stdout, /^Landing:/m);
    assert.match(ran.stdout, /Changed: human run summary landing is ready for review\./);
    assert.doesNotMatch(ran.stdout, /Why it matters:/);
    assert.match(ran.stdout, /How I checked: Verifier passed: node -e "process\.exit\(0\)"/);
    assert.match(ran.stdout, /What I tested: Verifier command passed: node -e "process\.exit\(0\)"/);
    assert.match(ran.stdout, /Proof: Summary receipt saved at atris\/runs\/mission-/);
    assert.match(ran.stdout, new RegExp(`Timeline: atris mission timeline ${mission.id} --limit 5`));
    assert.match(ran.stdout, new RegExp(`Export: atris mission timeline ${mission.id} --all --write`));
    assert.match(ran.stdout, new RegExp(`Prune preview: atris mission timeline ${mission.id} --prune-preview`));
    assert.match(ran.stdout, /Next: Review the proof, then complete the mission\./);
    assert.doesNotMatch(ran.stdout, /^(Ran mission|  objective|  ran_ticks|  final state|  session|  summary receipt):/m);
  } finally {
    cleanupTempDir(dir);
  }
});

test('mission tick landing uses its stated consequence as the reason', () => {
  const dir = makeTempDir();
  try {
    fs.mkdirSync(path.join(dir, 'atris'), { recursive: true });
    const started = runCli([
      'mission',
      'start',
      '--no-verify',
      'overnight self improve loop',
      '--owner',
      'mission-lead',
      '--verify',
      'node -e "process.exit(0)"',
      '--json',
    ], { cwd: dir });
    assert.equal(started.status, 0, started.stderr || started.stdout);
    const mission = JSON.parse(started.stdout).mission;

    const ticked = runCli([
      'mission',
      'tick',
      mission.id,
      '--verify',
      '--summary',
      'Made review landing proof high-level, so operators can judge the result without opening logs.',
    ], { cwd: dir });
    assert.equal(ticked.status, 0, ticked.stderr || ticked.stdout);
    assert.match(ticked.stdout, /^Landing:/m);
    assert.match(ticked.stdout, /Changed: Made review landing proof high-level, so operators can judge the result without opening logs\./);
    assert.match(ticked.stdout, /Why it matters: operators can judge the result without opening logs\./);
    assert.doesNotMatch(ticked.stdout, /Changed: overnight self improve loop is ready for review\./);
    assert.match(ticked.stdout, /How I checked: Verifier passed: node -e "process\.exit\(0\)"/);
    assert.match(ticked.stdout, /What I tested: Verifier command passed: node -e "process\.exit\(0\)"/);
  } finally {
    cleanupTempDir(dir);
  }
});

test('mission tick warns when summary lacks operator-ready plain why', () => {
  const dir = makeTempDir();
  try {
    fs.mkdirSync(path.join(dir, 'atris'), { recursive: true });
    const mission = startMission(dir, 'operator summary warning mission');

    const ticked = runCli([
      'mission',
      'tick',
      mission.id,
      '--summary',
      'Refactor buildTickPrompt so --summary flags parse via mission_state',
      '--json',
    ], { cwd: dir });

    assert.equal(ticked.status, 0, ticked.stderr || ticked.stdout);
    assert.match(ticked.stderr, /Warning: this tick summary contains flags, ids, or code identifiers/);
    const payload = JSON.parse(ticked.stdout);
    assert.equal(payload.action, 'mission_tick');
    assert.equal(payload.tick.summary, 'Refactor buildTickPrompt so --summary flags parse via mission_state');
    assert.match(payload.operator_summary_warning, /identifiers belong in the receipt body/);
  } finally {
    cleanupTempDir(dir);
  }
});

test('mission tick accepts plain recovery summary without warning', () => {
  const dir = makeTempDir();
  try {
    fs.mkdirSync(path.join(dir, 'atris'), { recursive: true });
    const mission = startMission(dir, 'operator recovery summary mission');
    // Deliberately contains NO why-marker words and no jargon: a strict
    // word-list check would cry wolf on it; the jargon-only check must not.
    const summary = 'The run picked up where it left off and finished the remaining work.';

    const ticked = runCli([
      'mission',
      'tick',
      mission.id,
      '--summary',
      summary,
      '--json',
    ], { cwd: dir });

    assert.equal(ticked.status, 0, ticked.stderr || ticked.stdout);
    assert.doesNotMatch(ticked.stderr, /Warning: put the why in this tick summary in plain words/);
    const payload = JSON.parse(ticked.stdout);
    assert.equal(payload.action, 'mission_tick');
    assert.equal(payload.tick.summary, summary);
    assert.equal(payload.operator_summary_warning, null);
  } finally {
    cleanupTempDir(dir);
  }
});

test('mission attach-task warns when generated task title lacks operator-ready plain why', () => {
  if (!hasNodeSqlite()) return;
  const dir = makeTempDir();
  const env = { ATRIS_TASKS_DB: path.join(dir, 'tasks.db'), NODE_NO_WARNINGS: '1' };
  try {
    fs.mkdirSync(path.join(dir, 'atris'), { recursive: true });
    appendMissionState(dir, {
      id: 'mission-operator-title-warning',
      slug: 'operator-title-warning',
      objective: 'Refactor codex_goal task_spine handling for --json output',
      owner: 'validator',
      status: 'running',
      runner: 'codex_goal',
      lane: 'code',
      verifier: 'node --test test/autoland.test.js',
      always_on: false,
      xp_task_enabled: true,
      created_at: '2026-07-02T00:00:00.000Z',
      updated_at: '2026-07-02T00:00:00.000Z',
    });

    const attached = runCli(['mission', 'attach-task', 'mission-operator-title-warning', '--json'], { cwd: dir, env });
    assert.equal(attached.status, 0, attached.stderr || attached.stdout);
    assert.match(attached.stderr, /Warning: this task title contains flags, ids, or code identifiers/);
    const payload = JSON.parse(attached.stdout);
    assert.equal(payload.action, 'mission_task_spine_attached');
    assert.match(payload.mission.xp_task.operator_title_warning, /identifiers belong in the task body/);
  } finally {
    cleanupTempDir(dir);
  }
});

test('mission tick receipt stores result.landing with high-level verifier meaning', () => {
  const dir = makeTempDir();
  try {
    fs.mkdirSync(path.join(dir, 'atris'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'smoke.test.js'), [
      "const test = require('node:test');",
      "const assert = require('node:assert/strict');",
      "test('smoke behavior', () => assert.equal(1 + 1, 2));",
      '',
    ].join('\n'), 'utf8');
    const started = runCli([
      'mission',
      'start',
      '--no-verify',
      'standard landing receipt mission',
      '--owner',
      'mission-lead',
      '--verify',
      'node --test smoke.test.js',
      '--json',
    ], { cwd: dir });
    assert.equal(started.status, 0, started.stderr || started.stdout);
    const mission = JSON.parse(started.stdout).mission;

    const ticked = runCli([
      'mission',
      'tick',
      mission.id,
      '--verify',
      '--summary',
      'Standardized mission proof receipts.',
      '--json',
    ], { cwd: dir });
    assert.equal(ticked.status, 0, ticked.stderr || ticked.stdout);
    const payload = JSON.parse(ticked.stdout);
    const receipt = JSON.parse(fs.readFileSync(path.join(dir, payload.receipt_path), 'utf8'));

    assert.equal(receipt.result.landing.schema, 'atris.result_landing.v1');
    assert.equal(receipt.result.landing.changed, 'Standardized mission proof receipts.');
    assert.equal(receipt.result.landing.reason, '');
    assert.equal(receipt.result.landing.checked, 'I ran the behavior checks.');
    assert.match(receipt.result.landing.tested, /Automated behavior checks passed/);
    assert.match(receipt.result.landing.proof, /Receipt saved at atris\/runs\/mission-/);
    assert.match(receipt.result.landing.next, new RegExp(`Review proof, then run: atris mission complete ${mission.id} --proof "atris/runs/mission-`));
  } finally {
    cleanupTempDir(dir);
  }
});

test('mission tick result landing rewrites raw verified summaries into plain headlines', () => {
  const dir = makeTempDir();
  try {
    fs.mkdirSync(path.join(dir, 'atris'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'smoke.test.js'), [
      "const test = require('node:test');",
      "const assert = require('node:assert/strict');",
      "test('smoke behavior', () => assert.equal(1 + 1, 2));",
      '',
    ].join('\n'), 'utf8');

    const cases = [
      [
        'npm landing summary',
        'Verified npm auto-update behavior already shipped on master: packaged installs spawn detached npm latest, git checkouts skip by default, force/off env toggles work, help paths avoid update-check side effects, and npm pack includes utils/update-check.js.',
        'Verified npm auto-update works for installed npm packages on master.',
      ],
      [
        'runner landing summary',
        'Verified runner-agnostic heartbeat behavior already shipped on master: autopilot and run both call buildRunnerCommand, no raw claude -p spawn literals remain, runner flags are exposed through the bin router, mission tick uses the same helper.',
        'Verified autopilot and mission run use the same runner setup on master.',
      ],
    ];

    for (const [objective, summary, expected] of cases) {
      const started = runCli([
        'mission',
        'start',
        '--no-verify',
        objective,
        '--owner',
        'mission-lead',
        '--verify',
        'node --test smoke.test.js',
        '--json',
      ], { cwd: dir });
      assert.equal(started.status, 0, started.stderr || started.stdout);
      const mission = JSON.parse(started.stdout).mission;

      const ticked = runCli([
        'mission',
        'tick',
        mission.id,
        '--verify',
        '--summary',
        summary,
        '--json',
      ], { cwd: dir });
      assert.equal(ticked.status, 0, ticked.stderr || ticked.stdout);
      const payload = JSON.parse(ticked.stdout);
      const receipt = JSON.parse(fs.readFileSync(path.join(dir, payload.receipt_path), 'utf8'));

      assert.equal(receipt.result.landing.changed, expected);
      assert.doesNotMatch(receipt.result.landing.changed, /npm pac\.|mission tick|raw claude|bin router|spawn literals/i);
    }
  } finally {
    cleanupTempDir(dir);
  }
});

test('mission timeline reads standard result.landing from tick receipts', () => {
  const dir = makeTempDir();
  try {
    fs.mkdirSync(path.join(dir, 'atris'), { recursive: true });
    const started = runCli([
      'mission',
      'start',
      '--no-verify',
      'timeline standard landing receipt',
      '--owner',
      'mission-lead',
      '--json',
    ], { cwd: dir });
    assert.equal(started.status, 0, started.stderr || started.stdout);
    const mission = JSON.parse(started.stdout).mission;

    const ticked = runCli([
      'mission',
      'tick',
      mission.id,
      '--summary',
      'Saved a human-readable landing receipt.',
      '--json',
    ], { cwd: dir });
    assert.equal(ticked.status, 0, ticked.stderr || ticked.stdout);

    const timeline = runCli(['mission', 'timeline', mission.id, '--json'], { cwd: dir });
    assert.equal(timeline.status, 0, timeline.stderr || timeline.stdout);
    const payload = JSON.parse(timeline.stdout);
    assert.equal(payload.current_landing.changed, 'Saved a human-readable landing receipt.');
    assert.match(payload.current_landing.next, /Keep running the mission/);
    assert.equal(payload.current_landing.receipt_path, JSON.parse(ticked.stdout).receipt_path);

    const status = runCli(['mission', 'status', mission.id], { cwd: dir });
    assert.equal(status.status, 0, status.stderr || status.stdout);
    assert.match(status.stdout, /last landing:/);
    assert.match(status.stdout, /Changed: Saved a human-readable landing receipt\./);
    assert.match(status.stdout, /What I tested: No automated verifier ran for this receipt; judge it from the receipt, changed files, and next action\./);

    const statusJson = runCli(['mission', 'status', mission.id, '--json'], { cwd: dir });
    assert.equal(statusJson.status, 0, statusJson.stderr || statusJson.stdout);
    const statusPayload = JSON.parse(statusJson.stdout);
    assert.equal(statusPayload.missions[0].last_landing.changed, 'Saved a human-readable landing receipt.');
    assert.equal(statusPayload.missions[0].last_landing.receipt_path, JSON.parse(ticked.stdout).receipt_path);
  } finally {
    cleanupTempDir(dir);
  }
});

test('mission timeline --json reports and applies the filters that shaped the rows', () => {
  const dir = makeTempDir();
  try {
    fs.mkdirSync(path.join(dir, 'atris'), { recursive: true });
    const started = runCli([
      'mission', 'start', '--no-verify', 'timeline filter display',
      '--owner', 'auto-improver', '--json',
    ], { cwd: dir });
    assert.equal(started.status, 0, started.stderr || started.stdout);
    const mission = JSON.parse(started.stdout).mission;

    const firstTick = runCli(['mission', 'tick', mission.id, '--summary', 'First landing.', '--json'], { cwd: dir });
    assert.equal(firstTick.status, 0, firstTick.stderr || firstTick.stdout);
    const secondTick = runCli(['mission', 'tick', mission.id, '--summary', 'Second landing.', '--json'], { cwd: dir });
    assert.equal(secondTick.status, 0, secondTick.stderr || secondTick.stdout);

    // Unfiltered: filter_display advertises the recognized axes; kind/since are null.
    const base = runCli(['mission', 'timeline', mission.id, '--json'], { cwd: dir });
    assert.equal(base.status, 0, base.stderr || base.stdout);
    const basePayload = JSON.parse(base.stdout);
    assert.equal(basePayload.filter_display.mission, mission.id);
    assert.equal(basePayload.filter_display.kind, null);
    assert.equal(basePayload.filter_display.since, null);
    assert.equal(basePayload.filter_display.limit, basePayload.timeline_meta.limit);
    assert.equal(basePayload.timeline.length, 2);

    // --kind matching the tick receipts keeps both rows and echoes the filter.
    const byKind = runCli(['mission', 'timeline', mission.id, '--kind', 'mission_tick', '--json'], { cwd: dir });
    assert.equal(byKind.status, 0, byKind.stderr || byKind.stdout);
    const byKindPayload = JSON.parse(byKind.stdout);
    assert.equal(byKindPayload.filter_display.kind, 'mission_tick');
    assert.equal(byKindPayload.timeline.length, 2);

    // A kind with no receipts drops every row and the display reports it.
    const noKind = runCli(['mission', 'timeline', mission.id, '--kind', 'no_such_kind', '--json'], { cwd: dir });
    assert.equal(noKind.status, 0, noKind.stderr || noKind.stdout);
    const noKindPayload = JSON.parse(noKind.stdout);
    assert.equal(noKindPayload.filter_display.kind, 'no_such_kind');
    assert.equal(noKindPayload.timeline.length, 0);
    assert.equal(noKindPayload.timeline_meta.shown_count, 0);

    // --since in the future filters everything out; the past keeps all rows.
    const future = runCli(['mission', 'timeline', mission.id, '--since', '2999-01-01T00:00:00.000Z', '--json'], { cwd: dir });
    assert.equal(future.status, 0, future.stderr || future.stdout);
    const futurePayload = JSON.parse(future.stdout);
    assert.equal(futurePayload.filter_display.since, '2999-01-01T00:00:00.000Z');
    assert.equal(futurePayload.timeline.length, 0);

    const past = runCli(['mission', 'timeline', mission.id, '--since', '2000-01-01T00:00:00.000Z', '--json'], { cwd: dir });
    assert.equal(past.status, 0, past.stderr || past.stdout);
    const pastPayload = JSON.parse(past.stdout);
    assert.equal(pastPayload.filter_display.since, '2000-01-01T00:00:00.000Z');
    assert.equal(pastPayload.timeline.length, 2);
  } finally {
    cleanupTempDir(dir);
  }
});

test('mission tick landing describes common verifier checks plainly', () => {
  const dir = makeTempDir();
  try {
    fs.mkdirSync(path.join(dir, 'atris'), { recursive: true });
    const gitInit = spawnSync('git', ['init'], { cwd: dir, encoding: 'utf8' });
    if (gitInit.status !== 0) return;
    const started = runCli([
      'mission',
      'start',
      '--no-verify',
      'plain verifier wording',
      '--owner',
      'mission-lead',
      '--verify',
      'git diff --check',
      '--json',
    ], { cwd: dir });
    assert.equal(started.status, 0, started.stderr || started.stdout);
    const mission = JSON.parse(started.stdout).mission;

    const ticked = runCli([
      'mission',
      'tick',
      mission.id,
      '--verify',
      '--summary',
      'Recorded a clean proof step.',
    ], { cwd: dir });
    assert.equal(ticked.status, 0, ticked.stderr || ticked.stdout);
    assert.match(ticked.stdout, /Changed: Recorded a clean proof step\./);
    assert.match(ticked.stdout, /How I checked: I ran the diff cleanliness check\./);
    assert.match(ticked.stdout, /What I tested: Diff cleanliness check passed: no whitespace or patch-format issues in the changed files\./);
    assert.doesNotMatch(ticked.stdout, /How I checked: Verifier passed: git diff --check/);
  } finally {
    cleanupTempDir(dir);
  }
});

test('mission report keeps worker debrief separate from verifier proof', () => {
  const dir = makeTempDir();
  try {
    fs.mkdirSync(path.join(dir, 'atris'), { recursive: true });
    const receiptPath = path.join('atris', 'runs', 'mission-atris2-ready.json');
    fs.mkdirSync(path.join(dir, 'atris', 'runs'), { recursive: true });
    fs.writeFileSync(path.join(dir, receiptPath), JSON.stringify({
      schema: 'atris.mission_receipt.v1',
      mission_id: 'mission-atris2-ready',
      objective: 'remote worker proof',
      owner: 'mission-lead',
      at: '2026-06-26T12:00:00.000Z',
      verifier: 'true',
      result: {
        kind: 'mission_run_tick',
        tick: {
          status: 'ran',
          reason: 'tick-ok',
          atris2: {
            ok: true,
            engine: 'atris2',
            tools_run: ['local_file_op'],
            receipt_text: 'ATRIS2_MISSION_WORKER_READY\nRemote worker ran tools and returned a useful receipt.',
          },
        },
        verifier_result: { passed: true, command: 'true', status: 0 },
      },
    }, null, 2), 'utf8');
    appendMissionState(dir, {
      id: 'mission-atris2-ready',
      slug: 'mission-atris2-ready',
      objective: 'remote worker proof',
      runner: 'atris2',
      model: 'atris:fast',
      status: 'ready',
      verifier: 'true',
      verifier_result: { passed: true, command: 'true', status: 0 },
      receipt_path: receiptPath,
      next_action: 'review proof then complete mission',
      created_at: '2026-06-26T12:00:00.000Z',
      updated_at: '2026-06-26T12:01:00.000Z',
    });

    const report = runCli(['mission', 'report', '--limit', '1'], { cwd: dir });
    assert.equal(report.status, 0, report.stderr || report.stdout);
    assert.match(report.stdout, /What happened: Verifier passed\./);
    assert.match(report.stdout, /Worker: Remote Atris2 computer using atris:fast/);
    assert.match(report.stdout, /Worker summary: ATRIS2_MISSION_WORKER_READY/);
    assert.match(report.stdout, /Worker receipt: atris\/runs\/mission-atris2-ready\.json/);
    assert.match(report.stdout, /Verifier receipt: atris\/runs\/mission-atris2-ready\.json/);
    assert.doesNotMatch(report.stdout, /atris mission - durable goal/);

    const json = runCli(['mission', 'report', 'mission-atris2-ready', '--json'], { cwd: dir });
    assert.equal(json.status, 0, json.stderr || json.stdout);
    const payload = JSON.parse(json.stdout);
    assert.equal(payload.action, 'mission_report');
    assert.equal(payload.reports[0].worker, 'Remote Atris2 computer using atris:fast');
    assert.equal(payload.reports[0].operator_next, 'review proof then complete mission');
  } finally {
    cleanupTempDir(dir);
  }
});

test('mission report keeps full-budget work active until promised time is used', () => {
  const dir = makeTempDir();
  try {
    const missionId = 'mission-report-live-budget';
    const receiptPath = path.join('atris', 'runs', `${missionId}-tick.json`);
    fs.mkdirSync(path.join(dir, 'atris', 'runs'), { recursive: true });
    fs.writeFileSync(path.join(dir, receiptPath), JSON.stringify({
      schema: 'atris.mission_receipt.v1',
      mission_id: missionId,
      at: new Date().toISOString(),
      result: {
        kind: 'mission_tick',
        tick: {
          tick_index: 1,
          status: 'ran',
          summary: 'The first boundary is pinned with complete language, so the operator can keep following the live run without decoding a clipped sentence.',
        },
      },
    }), 'utf8');
    appendMissionState(dir, {
      id: missionId,
      slug: missionId,
      objective: 'keep report budget truth aligned',
      runner: 'codex_goal',
      owner: 'linguist',
      status: 'ready',
      receipt_path: receiptPath,
      verifier_result: { passed: true, command: 'git diff --check', status: 0 },
      next_action: 'queue AgentXP review now',
      created_at: new Date(Date.now() - 60_000).toISOString(),
      updated_at: new Date().toISOString(),
      budget_contract: {
        policy: 'spend_full_budget',
        requested_seconds: 21600,
        budget_label: '6 hours',
      },
    });

    const report = runCli(['mission', 'report', missionId], { cwd: dir });
    assert.equal(report.status, 0, report.stderr || report.stdout);
    assert.match(report.stdout, /state: working for the full 6 hours/);
    assert.match(report.stdout, /What happened: The last verifier passed; full-budget work is continuing\./);
    assert.match(report.stdout, /The first boundary is pinned.*without decoding a clipped sentence\./);
    assert.match(report.stdout, /Proof: saved; inspect: atris mission timeline/);
    assert.match(report.stdout, /Next: keep shipping bounded improvements for the remaining .* of the 6-hour commitment/);
    assert.doesNotMatch(report.stdout, /Worker receipt:|Verifier receipt:|atris\/runs\/|queue AgentXP review|\.\.\./);

    const json = runCli(['mission', 'report', missionId, '--json'], { cwd: dir });
    assert.equal(json.status, 0, json.stderr || json.stdout);
    const payload = JSON.parse(json.stdout);
    assert.equal(payload.reports[0].status, 'ready');
    assert.equal(payload.reports[0].verifier_receipt_path, receiptPath);
  } finally {
    cleanupTempDir(dir);
  }
});

test('mission report waits for a worker check-in before claiming full-budget work continues', () => {
  const dir = makeTempDir();
  try {
    const missionId = 'mission-report-awaiting-worker';
    appendMissionState(dir, {
      id: missionId,
      slug: missionId,
      objective: 'keep no-check-in report honest',
      runner: 'codex_goal',
      owner: 'mission-lead',
      status: 'planning',
      created_at: new Date(Date.now() - 60_000).toISOString(),
      updated_at: new Date().toISOString(),
      budget_contract: {
        policy: 'spend_full_budget',
        requested_seconds: 3600,
        budget_label: '1 hour',
      },
    });

    const report = runCli(['mission', 'report', missionId], { cwd: dir });
    assert.equal(report.status, 0, report.stderr || report.stdout);
    assert.match(report.stdout, /state: waiting for the first worker check-in/);
    assert.match(report.stdout, /What happened: No worker has checked in yet\./);
    assert.match(report.stdout, /Worker summary: Waiting for the first worker check-in; no receipt yet\./);
    assert.match(report.stdout, /Next: Wait for the first worker check-in\./);
    assert.doesNotMatch(report.stdout, /working for the full|work is continuing|keep shipping bounded improvements/);

    const json = runCli(['mission', 'report', missionId, '--json'], { cwd: dir });
    assert.equal(json.status, 0, json.stderr || json.stdout);
    const payload = JSON.parse(json.stdout);
    assert.equal(payload.reports[0].human_status, 'waiting for the first worker check-in');
    assert.equal(payload.reports[0].budget_continuation, null);
  } finally {
    cleanupTempDir(dir);
  }
});

test('mission report refuses to claim work when there is no receipt and no live driver', () => {
  const dir = makeTempDir();
  try {
    const missionId = 'mission-report-no-live-worker';
    // Active status with no receipt, no timeline, no budget contract, and no
    // driver state/lock: nothing is actually running.
    appendMissionState(dir, {
      id: missionId,
      slug: missionId,
      objective: 'make the boot screen friendlier',
      runner: 'codex_goal',
      owner: 'mission-lead',
      status: 'running',
      next_action: null,
      created_at: new Date(Date.now() - 60_000).toISOString(),
      updated_at: new Date().toISOString(),
    });

    const report = runCli(['mission', 'report', missionId], { cwd: dir });
    assert.equal(report.status, 0, report.stderr || report.stdout);
    assert.match(report.stdout, /state: no live worker \(nothing is running\)/);
    assert.match(report.stdout, /What happened: No worker is running; nothing has produced a receipt yet\./);
    assert.match(report.stdout, new RegExp(`Next: Start a worker: atris mission run ${missionId}`));
    assert.doesNotMatch(report.stdout, /Mission is still in progress|working for the full|work is continuing/);

    const json = runCli(['mission', 'report', missionId, '--json'], { cwd: dir });
    assert.equal(json.status, 0, json.stderr || json.stdout);
    const payload = JSON.parse(json.stdout);
    assert.equal(payload.reports[0].status, 'running');
    assert.equal(payload.reports[0].human_status, 'no live worker (nothing is running)');
    assert.equal(payload.reports[0].budget_continuation, null);

    // A live driver is a real worker: the same active status then reads as
    // running rather than the no-worker message.
    fs.writeFileSync(
      path.join(dir, '.atris', 'state', `mission-${missionId}.lock`),
      JSON.stringify({ pid: process.pid, mission_id: missionId, started_at: new Date().toISOString() }),
      'utf8',
    );
    const live = runCli(['mission', 'report', missionId], { cwd: dir });
    assert.equal(live.status, 0, live.stderr || live.stdout);
    assert.doesNotMatch(live.stdout, /no live worker/);
    assert.match(live.stdout, /state: running/);
  } finally {
    cleanupTempDir(dir);
  }
});

test('mission inspect shows live budget in text while JSON keeps lifecycle status', () => {
  const dir = makeTempDir();
  try {
    appendMissionState(dir, {
      id: 'mission-inspect-live-budget',
      slug: 'mission-inspect-live-budget',
      objective: 'keep compact status honest',
      runner: 'codex_goal',
      owner: 'linguist',
      status: 'ready',
      created_at: new Date(Date.now() - 60_000).toISOString(),
      updated_at: new Date().toISOString(),
      budget_contract: {
        policy: 'spend_full_budget',
        requested_seconds: 21600,
        budget_label: '6 hours',
      },
    });

    const text = runCli(['mission', 'inspect', 'mission-inspect-live-budget', '--fields', 'status,runner'], { cwd: dir });
    assert.equal(text.status, 0, text.stderr || text.stdout);
    assert.match(text.stdout, /^status: working for the full 6 hours$/m);
    assert.doesNotMatch(text.stdout, /^status: ready$/m);

    const json = runCli(['mission', 'inspect', 'mission-inspect-live-budget', '--fields', 'status,runner', '--json'], { cwd: dir });
    assert.equal(json.status, 0, json.stderr || json.stdout);
    assert.equal(JSON.parse(json.stdout).fields.status, 'ready');
  } finally {
    cleanupTempDir(dir);
  }
});

test('mission report shows compact chronological receipt timeline', () => {
  const dir = makeTempDir();
  try {
    fs.mkdirSync(path.join(dir, 'atris'), { recursive: true });
    const started = runCli([
      'mission',
      'start',
      '--no-verify',
      'timeline proof mission',
      '--owner',
      'mission-lead',
      '--json',
    ], { cwd: dir });
    assert.equal(started.status, 0, started.stderr || started.stdout);
    const mission = JSON.parse(started.stdout).mission;

    const firstTick = runCli([
      'mission',
      'tick',
      mission.id,
      '--summary',
      'First goal done - built the owner route',
      '--json',
    ], { cwd: dir });
    assert.equal(firstTick.status, 0, firstTick.stderr || firstTick.stdout);

    const secondTick = runCli([
      'mission',
      'tick',
      mission.id,
      '--summary',
      'Next goal done - made proof readable',
      '--json',
    ], { cwd: dir });
    assert.equal(secondTick.status, 0, secondTick.stderr || secondTick.stdout);

    const report = runCli(['mission', 'report', mission.id], { cwd: dir });
    assert.equal(report.status, 0, report.stderr || report.stdout);
    assert.match(report.stdout, /Timeline:/);
    assert.match(report.stdout, /Goal 1: First goal done - built the owner route/);
    assert.match(report.stdout, /Goal 2: Next goal done - made proof readable/);
    assert.ok(
      report.stdout.indexOf('Goal 1: First goal done - built the owner route')
        < report.stdout.indexOf('Goal 2: Next goal done - made proof readable'),
      report.stdout,
    );

    const json = runCli(['mission', 'report', mission.id, '--json'], { cwd: dir });
    assert.equal(json.status, 0, json.stderr || json.stdout);
    const payload = JSON.parse(json.stdout);
    const timeline = payload.reports[0].timeline;
    assert.equal(timeline.length, 2);
    assert.equal(timeline[0].tick_index, 1);
    assert.equal(timeline[1].tick_index, 2);
    assert.match(timeline[0].title, /First goal done - built the owner route/);
    assert.match(timeline[1].title, /Next goal done - made proof readable/);
    assert.match(timeline[0].receipt_path, /^atris\/runs\/mission-/);
  } finally {
    cleanupTempDir(dir);
  }
});

test('mission timeline lists saved landing changed and next lines', () => {
  const dir = makeTempDir();
  try {
    fs.mkdirSync(path.join(dir, 'atris', 'reports'), { recursive: true });
    const noMissionJson = runCli(['mission', 'timeline', '--json'], { cwd: dir });
    assert.equal(noMissionJson.status, 0, noMissionJson.stderr || noMissionJson.stdout);
    const noMissionPayload = JSON.parse(noMissionJson.stdout);
    assert.deepEqual(noMissionPayload.empty_state_display, {
      label: 'Empty state',
      is_empty: true,
      has_mission: false,
      title: 'No missions yet.',
      message: 'Start a mission to create the first timeline item.',
      action_label: 'Start mission',
      command: 'atris mission start "..." --owner <member>',
    });
    fs.writeFileSync(path.join(dir, 'atris', 'reports', '2099-01-01-proof.md'), [
      '# Proof',
      '',
      'Suggested target: add receipt timeline proof.',
      '',
    ].join('\n'), 'utf8');
    appendMissionState(dir, {
      id: 'landing-timeline-codex-loop',
      slug: 'landing-timeline-codex-loop',
      objective: 'landing timeline codex loop',
      status: 'ready',
      runner: 'codex_goal',
      verifier: 'node -e "process.exit(0)"',
      always_on: true,
      cadence: '13m',
      xp_task_enabled: false,
      native_goal_ack: {
        runtime: 'codex',
        status: 'active',
        objective: 'landing timeline codex loop',
        acknowledged_at: '2026-05-02T00:01:00.000Z',
      },
      created_at: '2026-05-02T00:00:00.000Z',
      updated_at: '2026-05-02T00:00:00.000Z',
    });

    const emptyMissionJson = runCli(['mission', 'timeline', 'landing-timeline-codex-loop', '--json'], { cwd: dir });
    assert.equal(emptyMissionJson.status, 0, emptyMissionJson.stderr || emptyMissionJson.stdout);
    const emptyMissionPayload = JSON.parse(emptyMissionJson.stdout);
    assert.equal(emptyMissionPayload.timeline.length, 0);
    assert.deepEqual(emptyMissionPayload.empty_state_display, {
      label: 'Empty state',
      is_empty: true,
      has_mission: true,
      title: 'No timeline items yet.',
      message: 'Run the mission once to create the first timeline item.',
      action_label: 'Run mission',
      command: 'atris mission run landing-timeline-codex-loop --create-next',
    });

    const run = runCli(['mission', 'run', 'landing-timeline-codex-loop', '--no-preflight', '--no-drain', '--create-next'], { cwd: dir });
    assert.equal(run.status, 0, run.stderr || run.stdout);
    assert.match(run.stdout, /Changed: Created and claimed next task:/);

    const timeline = runCli(['mission', 'timeline', 'landing-timeline-codex-loop'], { cwd: dir });
    assert.equal(timeline.status, 0, timeline.stderr || timeline.stdout);
    assert.match(timeline.stdout, /Mission timeline: landing timeline codex loop/);
    assert.match(timeline.stdout, /Generated at: \d{4}-\d{2}-\d{2}T/);
    assert.match(timeline.stdout, /Showing 1 item\./);
    assert.match(timeline.stdout, /Current landing:\n  Changed: Created and claimed next task: \S+ Add receipt timeline proof\./);
    assert.doesNotMatch(timeline.stdout, /History:/);
    assert.doesNotMatch(timeline.stdout, /landing timeline codex loop recorded tick 1\./);
    assert.doesNotMatch(timeline.stdout, /  1\. Created and claimed next task/);
    assert.match(timeline.stdout, /Created and claimed next task: \S+ Add receipt timeline proof\./);
    assert.match(timeline.stdout, /Next: Created next task: \S+ Add receipt timeline proof\./);
    assert.match(timeline.stdout, /Proof: saved in mission history\./);
    assert.doesNotMatch(timeline.stdout, /Proof: atris\/runs\/mission-/);
    assert.doesNotMatch(timeline.stdout, /Full history:/);

    const json = runCli(['mission', 'timeline', 'landing-timeline-codex-loop', '--json'], { cwd: dir });
    assert.equal(json.status, 0, json.stderr || json.stdout);
    const payload = JSON.parse(json.stdout);
    assert.equal(payload.action, 'mission_timeline');
    assert.match(payload.generated_at, /^\d{4}-\d{2}-\d{2}T/);
    assert.deepEqual(payload.generated, {
      label: 'Generated at',
      at: payload.generated_at,
    });
    assert.deepEqual(payload.schema_display, {
      label: 'Schema',
      name: 'atris.mission_timeline',
      version: 1,
      primary_objects: [
        'display',
        'summary_display',
        'navigation_display',
        'filter_display',
        'mission_display',
        'current_landing_display',
        'history_without_current_display',
        'timeline_display',
        'timeline_meta_display',
        'empty_state_display',
        'status_display',
        'actions_display',
        'proof_display',
        'receipt_display',
        'export_display',
        'prune_display',
        'artifact_display',
      ],
    });
    for (const objectName of payload.schema_display.primary_objects) {
      assert.ok(Object.hasOwn(payload, objectName), objectName);
    }
    assert.deepEqual(payload.summary_display, {
      label: 'Summary',
      title: 'Mission timeline: landing timeline codex loop',
      count: 'Showing 1 item.',
      latest_label: 'Latest',
      latest: payload.current_landing.changed,
      proof_label: 'Proof',
      proof: payload.current_landing.receipt_path,
      next_label: 'Next',
      next: payload.next_move,
    });
    assert.deepEqual(payload.display, {
      title: 'Mission timeline: landing timeline codex loop',
      generated: `Generated at: ${payload.generated_at}`,
      count: 'Showing 1 item.',
      current_landing_label: 'Current landing',
      history_label: 'History',
      next_label: 'Next',
    });
    assert.deepEqual(payload.status_display, {
      label: 'Status',
      mission_status_label: 'Mission status',
      mission_status: payload.mission.status,
      history_status_label: 'History status',
      history_status: 'Full history',
      count: 'Showing 1 item.',
      truncated: false,
      hidden_count: 0,
    });
    assert.equal(payload.mission.id, 'landing-timeline-codex-loop');
    assert.deepEqual(payload.mission_labels, {
      mission: 'Mission',
      objective: 'Objective',
      status: 'Status',
    });
    assert.deepEqual(payload.mission_display, {
      label: 'Mission',
      title: payload.mission.objective,
      id: payload.mission.id,
      status: payload.mission.status,
    });
    assert.deepEqual(payload.operator_commands, {
      timeline: 'atris mission timeline landing-timeline-codex-loop --limit 5',
      export: 'atris mission timeline landing-timeline-codex-loop --all --write',
      prune_preview: 'atris mission timeline landing-timeline-codex-loop --prune-preview',
    });
    assert.deepEqual(payload.commands, payload.operator_commands);
    assert.deepEqual(payload.actions_display, {
      label: 'Actions',
      items: [
        { label: 'Timeline', command: payload.commands.timeline },
        { label: 'Export', command: payload.commands.export },
        { label: 'Prune preview', command: payload.commands.prune_preview },
      ],
    });
    assert.deepEqual(payload.navigation_display, {
      label: 'Navigation',
      current_label: 'Current view',
      current: 'timeline',
      items: [
        { key: 'timeline', label: 'Timeline', command: payload.commands.timeline, active: true },
        { key: 'export', label: 'Full history', command: payload.commands.export, active: false },
        { key: 'prune_preview', label: 'Prune preview', command: payload.commands.prune_preview, active: false },
      ],
    });
    assert.deepEqual(payload.filter_display, {
      label: 'Filters',
      active_label: 'Active filter',
      active: 'latest',
      mission_label: 'Mission',
      mission: 'landing-timeline-codex-loop',
      limit_label: 'Limit',
      limit: payload.timeline_meta.limit,
      kind_label: 'Kind',
      kind: null,
      since_label: 'Since',
      since: null,
      shown_count: payload.timeline_meta.shown_count,
      total_count: payload.timeline_meta.total_count,
      hidden_count: payload.timeline_meta.hidden_count,
      truncated_label: 'Truncated',
      truncated: payload.timeline_meta.truncated,
      items: [
        { key: 'latest', label: 'Latest', command: payload.commands.timeline, active: true },
        { key: 'full_history', label: 'Full history', command: 'atris mission timeline landing-timeline-codex-loop --all', active: false },
      ],
    });
    assert.deepEqual(payload.receipt_display, {
      label: 'Receipts',
      latest_label: 'Latest receipt',
      latest_path: payload.current_landing.receipt_path,
      has_latest: true,
      count_label: 'Receipts',
      count: 1,
      items: [{
        index: 1,
        label: 'Receipt 1',
        path: payload.timeline[0].receipt_path,
        at: payload.timeline[0].at,
        current: true,
      }],
    });
    assert.equal(payload.timeline.length, 1);
    assert.deepEqual(payload.timeline_meta, {
      shown_count: 1,
      total_count: 1,
      hidden_count: 0,
      truncated: false,
      limit: 12,
    });
    assert.deepEqual(payload.empty_state_display, {
      label: 'Empty state',
      is_empty: false,
      has_mission: true,
      title: null,
      message: null,
      action_label: null,
      command: null,
    });
    assert.deepEqual(payload.timeline_meta_display, {
      label: 'Timeline metadata',
      shown_label: 'Shown',
      shown_count: 1,
      total_label: 'Total',
      total_count: 1,
      hidden_label: 'Hidden',
      hidden_count: 0,
      limit_label: 'Limit',
      limit: 12,
      truncated_label: 'Truncated',
      truncated: false,
    });
    assert.deepEqual(payload.timeline_display, [{
      index: 1,
      label: 'Timeline item 1',
      at_label: 'When',
      at: payload.timeline[0].at,
      changed_label: 'Changed',
      changed: payload.timeline[0].changed,
      next_label: 'Next',
      next: payload.timeline[0].next,
      proof_label: 'Proof',
      proof: payload.timeline[0].receipt_path,
    }]);
    assert.match(payload.next_move, /Created next task: \S+ Add receipt timeline proof\./);
    assert.deepEqual(payload.next, {
      label: 'Next',
      move: payload.next_move,
      has_move: true,
    });
    assert.deepEqual(payload.current_landing, {
      at: payload.timeline[0].at,
      changed: payload.timeline[0].changed,
      next: payload.timeline[0].next,
      receipt_path: payload.timeline[0].receipt_path,
    });
    assert.deepEqual(payload.current_landing_display, {
      label: 'Current landing',
      changed_label: 'Changed',
      changed: payload.current_landing.changed,
      next_label: 'Next',
      next: payload.current_landing.next,
      proof_label: 'Proof',
      proof: payload.current_landing.receipt_path,
    });
    assert.equal(payload.current_landing_label, 'Current landing');
    assert.deepEqual(payload.history_without_current, []);
    assert.deepEqual(payload.history_without_current_display, []);
    assert.equal(payload.history_without_current_count, 0);
    assert.equal(payload.has_history_without_current, false);
    assert.equal(payload.history_label, 'History');
    assert.deepEqual(payload.labels, {
      current_landing: 'Current landing',
      history: 'History',
    });
    assert.deepEqual(payload.counts, {
      timeline: 1,
      history_without_current: 0,
      total: 1,
      hidden: 0,
      shown: 1,
    });
    assert.deepEqual(payload.booleans, {
      has_current_landing: true,
      has_history_without_current: false,
      truncated: false,
      all: false,
    });
    assert.deepEqual(payload.artifact, {
      path: null,
      written: false,
      format: null,
    });
    assert.deepEqual(payload.artifact_display, {
      label: 'Artifact',
      path_label: 'Path',
      path: null,
      written_label: 'Written',
      written: false,
      format_label: 'Format',
      format: null,
    });
    assert.deepEqual(payload.export_display, {
      label: 'Export',
      command: payload.commands.export,
      report_label: 'Saved report',
      report_path: null,
      report_written: false,
      report_format: null,
    });
    assert.deepEqual(payload.prune_display, {
      label: 'Prune preview',
      command: payload.commands.prune_preview,
      available: false,
      ok: null,
      summary: null,
      would_prune_label: 'Would prune',
      prune_count: null,
      prune_bytes_text: null,
      deleted_label: 'Deleted',
      deleted_count: null,
    });
    assert.deepEqual(payload.proof_display, {
      label: 'Proof',
      latest_receipt_label: 'Latest receipt',
      latest_receipt_path: payload.current_landing.receipt_path,
      report_label: 'Saved report',
      report_path: null,
      report_written: false,
      report_format: null,
    });
    assert.match(payload.timeline[0].changed, /Created and claimed next task:/);
    assert.match(payload.timeline[0].next, /Created next task:/);
    assert.match(payload.timeline[0].receipt_path, /^atris\/runs\/mission-/);

    const secondRun = runCli(['mission', 'run', 'landing-timeline-codex-loop', '--no-preflight', '--no-drain', '--create-next'], { cwd: dir });
    assert.equal(secondRun.status, 0, secondRun.stderr || secondRun.stdout);
    assert.match(secondRun.stdout, /Changed: Kept active task:/);

    const historyText = runCli(['mission', 'timeline', 'landing-timeline-codex-loop'], { cwd: dir });
    assert.equal(historyText.status, 0, historyText.stderr || historyText.stdout);
    assert.match(historyText.stdout, /Next at the time: Created next task:/);
    assert.equal((historyText.stdout.match(/Proof: saved in mission history\./g) || []).length, 1);
    assert.doesNotMatch(historyText.stdout, /Proof: atris\/runs\/mission-/);

    const limitedText = runCli(['mission', 'timeline', 'landing-timeline-codex-loop', '--limit', '1'], { cwd: dir });
    assert.equal(limitedText.status, 0, limitedText.stderr || limitedText.stdout);
    assert.match(limitedText.stdout, /Showing latest 1 of 2 items\./);
    assert.doesNotMatch(limitedText.stdout, /History:/);
    assert.doesNotMatch(limitedText.stdout, /  1\. Kept active task/);
    assert.match(limitedText.stdout, /Full history: atris mission timeline landing-timeline-codex-loop --all --write/);

    const limited = runCli(['mission', 'timeline', 'landing-timeline-codex-loop', '--limit', '1', '--json'], { cwd: dir });
    assert.equal(limited.status, 0, limited.stderr || limited.stdout);
    const limitedPayload = JSON.parse(limited.stdout);
    assert.equal(limitedPayload.timeline.length, 1);
    assert.deepEqual(limitedPayload.history_without_current, []);
    assert.deepEqual(limitedPayload.history_without_current_display, []);
    assert.equal(limitedPayload.history_without_current_count, 0);
    assert.equal(limitedPayload.has_history_without_current, false);
    assert.equal(limitedPayload.history_label, 'History');
    assert.deepEqual(limitedPayload.labels, {
      current_landing: 'Current landing',
      history: 'History',
    });
    assert.deepEqual(limitedPayload.counts, {
      timeline: 1,
      history_without_current: 0,
      total: 2,
      hidden: 1,
      shown: 1,
    });
    assert.deepEqual(limitedPayload.booleans, {
      has_current_landing: true,
      has_history_without_current: false,
      truncated: true,
      all: false,
    });
    assert.deepEqual(limitedPayload.timeline_meta, {
      shown_count: 1,
      total_count: 2,
      hidden_count: 1,
      truncated: true,
      limit: 1,
    });
    assert.deepEqual(limitedPayload.timeline_meta_display, {
      label: 'Timeline metadata',
      shown_label: 'Shown',
      shown_count: 1,
      total_label: 'Total',
      total_count: 2,
      hidden_label: 'Hidden',
      hidden_count: 1,
      limit_label: 'Limit',
      limit: 1,
      truncated_label: 'Truncated',
      truncated: true,
    });
    assert.deepEqual(limitedPayload.status_display, {
      label: 'Status',
      mission_status_label: 'Mission status',
      mission_status: limitedPayload.mission.status,
      history_status_label: 'History status',
      history_status: 'Compact history',
      count: 'Showing latest 1 of 2 items.',
      truncated: true,
      hidden_count: 1,
    });

    const allJson = runCli(['mission', 'timeline', 'landing-timeline-codex-loop', '--limit', '1', '--all', '--json'], { cwd: dir });
    assert.equal(allJson.status, 0, allJson.stderr || allJson.stdout);
    const allPayload = JSON.parse(allJson.stdout);
    assert.equal(allPayload.all, true);
    assert.equal(allPayload.timeline.length, 2);
    assert.deepEqual(allPayload.timeline_display, allPayload.timeline.map((item, index) => ({
      index: index + 1,
      label: `Timeline item ${index + 1}`,
      at_label: 'When',
      at: item.at,
      changed_label: 'Changed',
      changed: item.changed,
      next_label: 'Next',
      next: item.next,
      proof_label: 'Proof',
      proof: item.receipt_path,
    })));
    assert.deepEqual(allPayload.history_without_current, [allPayload.timeline[0]]);
    assert.deepEqual(allPayload.history_without_current_display, [{
      index: 1,
      label: 'History item 1',
      changed_label: 'Changed',
      changed: allPayload.history_without_current[0].changed,
      next_label: 'Next',
      next: allPayload.history_without_current[0].next,
      proof_label: 'Proof',
      proof: allPayload.history_without_current[0].receipt_path,
    }]);
    assert.equal(allPayload.history_without_current_count, 1);
    assert.equal(allPayload.has_history_without_current, true);
    assert.equal(allPayload.history_label, 'History');
    assert.deepEqual(allPayload.labels, {
      current_landing: 'Current landing',
      history: 'History',
    });
    assert.deepEqual(allPayload.counts, {
      timeline: 2,
      history_without_current: 1,
      total: 2,
      hidden: 0,
      shown: 2,
    });
    assert.deepEqual(allPayload.booleans, {
      has_current_landing: true,
      has_history_without_current: true,
      truncated: false,
      all: true,
    });
    assert.deepEqual(allPayload.timeline_meta, {
      shown_count: 2,
      total_count: 2,
      hidden_count: 0,
      truncated: false,
      limit: null,
    });
    assert.deepEqual(allPayload.timeline_meta_display, {
      label: 'Timeline metadata',
      shown_label: 'Shown',
      shown_count: 2,
      total_label: 'Total',
      total_count: 2,
      hidden_label: 'Hidden',
      hidden_count: 0,
      limit_label: 'Limit',
      limit: null,
      truncated_label: 'Truncated',
      truncated: false,
    });
    assert.match(allPayload.next_move, /Continue active task: \S+ Add receipt timeline proof\./);
    assert.deepEqual(allPayload.current_landing, {
      at: allPayload.timeline[1].at,
      changed: allPayload.timeline[1].changed,
      next: allPayload.timeline[1].next,
      receipt_path: allPayload.timeline[1].receipt_path,
    });
    assert.deepEqual(allPayload.current_landing_display, {
      label: 'Current landing',
      changed_label: 'Changed',
      changed: allPayload.current_landing.changed,
      next_label: 'Next',
      next: allPayload.current_landing.next,
      proof_label: 'Proof',
      proof: allPayload.current_landing.receipt_path,
    });
    assert.equal(allPayload.current_landing_label, 'Current landing');

    const preview = runCli(['mission', 'timeline', 'landing-timeline-codex-loop', '--prune-preview'], { cwd: dir });
    assert.equal(preview.status, 0, preview.stderr || preview.stdout);
    assert.match(preview.stdout, /Prune dry-run: \d+ files \/ [^)]+ would prune; \d+ deleted\./);
    assert.doesNotMatch(preview.stdout, /Saved:/);

    const previewJson = runCli(['mission', 'timeline', 'landing-timeline-codex-loop', '--prune-preview', '--json'], { cwd: dir });
    assert.equal(previewJson.status, 0, previewJson.stderr || previewJson.stdout);
    const previewPayload = JSON.parse(previewJson.stdout);
    assert.equal(previewPayload.artifact_path, null);
    assert.deepEqual(previewPayload.artifact, {
      path: null,
      written: false,
      format: null,
    });
    assert.equal(previewPayload.prune_summary?.ok, true);
    assert.match(previewPayload.prune_summary?.text, /Prune dry-run: \d+ files \/ [^)]+ would prune; \d+ deleted\./);
    assert.deepEqual(previewPayload.prune_display, {
      label: 'Prune preview',
      command: previewPayload.commands.prune_preview,
      available: true,
      ok: true,
      summary: previewPayload.prune_summary.text,
      would_prune_label: 'Would prune',
      prune_count: previewPayload.prune_summary.prune_count,
      prune_bytes_text: previewPayload.prune_summary.prune_bytes_text,
      deleted_label: 'Deleted',
      deleted_count: previewPayload.prune_summary.deleted_count,
    });

    const written = runCli(['mission', 'timeline', 'landing-timeline-codex-loop', '--all', '--write'], { cwd: dir });
    assert.equal(written.status, 0, written.stderr || written.stdout);
    assert.match(written.stdout, /Generated at: \d{4}-\d{2}-\d{2}T/);
    assert.match(written.stdout, /Showing 2 items\./);
    assert.doesNotMatch(written.stdout, /Full history:/);
    assert.match(written.stdout, /Saved: atris\/reports\/landing-timeline-codex-loop-timeline\.md/);
    assert.match(written.stdout, /Prune dry-run: \d+ files \/ [^)]+ would prune; \d+ deleted\./);
    const markdown = fs.readFileSync(path.join(dir, 'atris', 'reports', 'landing-timeline-codex-loop-timeline.md'), 'utf8');
    assert.match(markdown, /# Mission timeline: landing timeline codex loop/);
    assert.match(markdown, /Generated at: \d{4}-\d{2}-\d{2}T/);
    assert.match(markdown, /Showing 2 items\./);
    assert.match(markdown, /1\. Created and claimed next task: \S+ Add receipt timeline proof\./);
    assert.match(markdown, /2\. Kept active task: \S+ Add receipt timeline proof\. No duplicate was created\./);
    assert.match(markdown, /- Next: Created next task: \S+ Add receipt timeline proof\./);
    assert.match(markdown, /- Proof: atris\/runs\/mission-/);
    assert.match(markdown, /## Operator commands/);
    assert.match(markdown, /- Timeline: `atris mission timeline landing-timeline-codex-loop --limit 5`/);
    assert.match(markdown, /- Export: `atris mission timeline landing-timeline-codex-loop --all --write`/);
    assert.match(markdown, /- Prune preview: `atris mission timeline landing-timeline-codex-loop --prune-preview`/);
    assert.ok(markdown.indexOf('## Operator commands') < markdown.indexOf('1. Created and claimed next task'), markdown);
    assert.match(markdown, /## Current landing/);
    assert.match(markdown, /Changed: Kept active task: \S+ Add receipt timeline proof\. No duplicate was created\./);
    assert.match(markdown, /Next: Continue active task: \S+ Add receipt timeline proof\./);
    assert.ok(markdown.indexOf('## Current landing') < markdown.indexOf('1. Created and claimed next task'), markdown);
    assert.match(markdown, /## Full history/);
    assert.ok(markdown.indexOf('## Current landing') < markdown.indexOf('## Full history'), markdown);
    assert.ok(markdown.indexOf('## Full history') < markdown.indexOf('1. Created and claimed next task'), markdown);
    assert.match(markdown, /## Next move\n\nContinue active task: \S+ Add receipt timeline proof\./);
    assert.match(markdown, /## Keep it concise/);
    assert.match(markdown, /Dry run: `atris mission prune-runs --days 14 --keep-newest 200`/);
    assert.match(markdown, /Apply only after review: add `--apply`\./);
    assert.match(markdown, /## Latest prune dry-run/);
    assert.match(markdown, /Policy: keep newest 200; keep 14 days/);
    assert.match(markdown, /Total run files: \d+/);
    assert.match(markdown, /Would prune: \d+ files \/ [\d,]+ bytes \([^)]+\)/);

    const writtenJson = runCli(['mission', 'timeline', 'landing-timeline-codex-loop', '--all', '--write', '--json'], { cwd: dir });
    assert.equal(writtenJson.status, 0, writtenJson.stderr || writtenJson.stdout);
    const writtenPayload = JSON.parse(writtenJson.stdout);
    assert.match(writtenPayload.generated_at, /^\d{4}-\d{2}-\d{2}T/);
    assert.deepEqual(writtenPayload.generated, {
      label: 'Generated at',
      at: writtenPayload.generated_at,
    });
    assert.deepEqual(writtenPayload.schema_display, payload.schema_display);
    assert.deepEqual(writtenPayload.summary_display, {
      label: 'Summary',
      title: 'Mission timeline: landing timeline codex loop',
      count: 'Showing 2 items.',
      latest_label: 'Latest',
      latest: writtenPayload.current_landing.changed,
      proof_label: 'Proof',
      proof: writtenPayload.current_landing.receipt_path,
      next_label: 'Next',
      next: writtenPayload.next_move,
    });
    assert.deepEqual(writtenPayload.display, {
      title: 'Mission timeline: landing timeline codex loop',
      generated: `Generated at: ${writtenPayload.generated_at}`,
      count: 'Showing 2 items.',
      current_landing_label: 'Current landing',
      history_label: 'History',
      next_label: 'Next',
    });
    assert.deepEqual(writtenPayload.mission_labels, {
      mission: 'Mission',
      objective: 'Objective',
      status: 'Status',
    });
    assert.deepEqual(writtenPayload.mission_display, {
      label: 'Mission',
      title: writtenPayload.mission.objective,
      id: writtenPayload.mission.id,
      status: writtenPayload.mission.status,
    });
    assert.match(writtenPayload.next_move, /Continue active task: \S+ Add receipt timeline proof\./);
    assert.deepEqual(writtenPayload.next, {
      label: 'Next',
      move: writtenPayload.next_move,
      has_move: true,
    });
    assert.equal(writtenPayload.operator_commands.export, 'atris mission timeline landing-timeline-codex-loop --all --write');
    assert.deepEqual(writtenPayload.actions_display, {
      label: 'Actions',
      items: [
        { label: 'Timeline', command: writtenPayload.commands.timeline },
        { label: 'Export', command: writtenPayload.commands.export },
        { label: 'Prune preview', command: writtenPayload.commands.prune_preview },
      ],
    });
    assert.deepEqual(writtenPayload.navigation_display, {
      label: 'Navigation',
      current_label: 'Current view',
      current: 'timeline',
      items: [
        { key: 'timeline', label: 'Timeline', command: writtenPayload.commands.timeline, active: true },
        { key: 'export', label: 'Full history', command: writtenPayload.commands.export, active: false },
        { key: 'prune_preview', label: 'Prune preview', command: writtenPayload.commands.prune_preview, active: false },
      ],
    });
    assert.deepEqual(writtenPayload.filter_display, {
      label: 'Filters',
      active_label: 'Active filter',
      active: 'full_history',
      mission_label: 'Mission',
      mission: 'landing-timeline-codex-loop',
      limit_label: 'Limit',
      limit: writtenPayload.timeline_meta.limit,
      kind_label: 'Kind',
      kind: null,
      since_label: 'Since',
      since: null,
      shown_count: writtenPayload.timeline_meta.shown_count,
      total_count: writtenPayload.timeline_meta.total_count,
      hidden_count: writtenPayload.timeline_meta.hidden_count,
      truncated_label: 'Truncated',
      truncated: writtenPayload.timeline_meta.truncated,
      items: [
        { key: 'latest', label: 'Latest', command: writtenPayload.commands.timeline, active: false },
        { key: 'full_history', label: 'Full history', command: 'atris mission timeline landing-timeline-codex-loop --all', active: true },
      ],
    });
    assert.equal(writtenPayload.artifact_path, 'atris/reports/landing-timeline-codex-loop-timeline.md');
    assert.deepEqual(writtenPayload.artifact, {
      path: 'atris/reports/landing-timeline-codex-loop-timeline.md',
      written: true,
      format: 'markdown',
    });
    assert.deepEqual(writtenPayload.artifact_display, {
      label: 'Artifact',
      path_label: 'Path',
      path: 'atris/reports/landing-timeline-codex-loop-timeline.md',
      written_label: 'Written',
      written: true,
      format_label: 'Format',
      format: 'markdown',
    });
    assert.deepEqual(writtenPayload.export_display, {
      label: 'Export',
      command: writtenPayload.commands.export,
      report_label: 'Saved report',
      report_path: 'atris/reports/landing-timeline-codex-loop-timeline.md',
      report_written: true,
      report_format: 'markdown',
    });
    assert.deepEqual(writtenPayload.receipt_display, {
      label: 'Receipts',
      latest_label: 'Latest receipt',
      latest_path: writtenPayload.current_landing.receipt_path,
      has_latest: true,
      count_label: 'Receipts',
      count: writtenPayload.timeline.filter((item) => item.receipt_path).length,
      items: writtenPayload.timeline.map((item, index) => ({
        index: index + 1,
        label: `Receipt ${index + 1}`,
        path: item.receipt_path,
        at: item.at,
        current: item.receipt_path === writtenPayload.current_landing.receipt_path,
      })),
    });
    assert.deepEqual(writtenPayload.proof_display, {
      label: 'Proof',
      latest_receipt_label: 'Latest receipt',
      latest_receipt_path: writtenPayload.current_landing.receipt_path,
      report_label: 'Saved report',
      report_path: 'atris/reports/landing-timeline-codex-loop-timeline.md',
      report_written: true,
      report_format: 'markdown',
    });
    const writtenMarkdown = fs.readFileSync(path.join(dir, 'atris', 'reports', 'landing-timeline-codex-loop-timeline.md'), 'utf8');
    assert.ok(writtenMarkdown.includes(`Generated at: ${writtenPayload.generated_at}`), writtenMarkdown);
    assert.equal(writtenPayload.prune_summary?.ok, true);
    assert.match(writtenPayload.prune_summary?.text, /Prune dry-run: \d+ files \/ [^)]+ would prune; \d+ deleted\./);
    assert.equal(typeof writtenPayload.prune_summary?.prune_count, 'number');
    assert.equal(typeof writtenPayload.prune_summary?.prune_bytes_text, 'string');
    assert.deepEqual(writtenPayload.prune_display, {
      label: 'Prune preview',
      command: writtenPayload.commands.prune_preview,
      available: true,
      ok: true,
      summary: writtenPayload.prune_summary.text,
      would_prune_label: 'Would prune',
      prune_count: writtenPayload.prune_summary.prune_count,
      prune_bytes_text: writtenPayload.prune_summary.prune_bytes_text,
      deleted_label: 'Deleted',
      deleted_count: writtenPayload.prune_summary.deleted_count,
    });
  } finally {
    cleanupTempDir(dir);
  }
});

test('mission timeline cleans internal ids and verifier tails from history', () => {
  const dir = makeTempDir();
  try {
    const missionId = 'mission-clean-history';
    fs.mkdirSync(path.join(dir, 'atris', 'runs'), { recursive: true });
    for (const [name, at, changed] of [
      ['first', '2026-07-11T01:00:00.000Z', 'CLI-901 Brief ledger runtime is present and the live review returns graded prompt, outcome, and signal records.'],
      ['second', '2026-07-11T02:00:00.000Z', 'Daily digest now renders one complete review action for the right owner; PR 378 merged at 9a127d6, node --test test/autoland.test.js passed 46/46.'],
    ]) {
      fs.writeFileSync(path.join(dir, 'atris', 'runs', `mission-${missionId}-${name}.json`), JSON.stringify({
        schema: 'atris.mission_receipt.v1',
        mission_id: missionId,
        at,
        result: { kind: 'mission_tick', landing: { changed, next: 'Keep going.' } },
      }), 'utf8');
    }
    appendMissionState(dir, {
      id: missionId,
      slug: missionId,
      objective: 'keep full history readable',
      owner: 'linguist',
      status: 'ready',
      runner: 'codex_goal',
      created_at: '2026-07-11T00:00:00.000Z',
      updated_at: '2026-07-11T02:00:00.000Z',
    });

    const text = runCli(['mission', 'timeline', missionId, '--all'], { cwd: dir });
    assert.equal(text.status, 0, text.stderr || text.stdout);
    assert.match(text.stdout, /Brief ledger runtime is present and the live review returns graded prompt, outcome, and signal records\./);
    assert.match(text.stdout, /Daily digest now renders one complete review action for the right owner\./);
    assert.doesNotMatch(text.stdout, /CLI-901|PR 378|node --test|46\/46/);

    const json = runCli(['mission', 'timeline', missionId, '--all', '--json'], { cwd: dir });
    assert.equal(json.status, 0, json.stderr || json.stdout);
    const changed = JSON.parse(json.stdout).timeline.map((item) => item.changed).join(' ');
    assert.doesNotMatch(changed, /CLI-901|PR 378|node --test|46\/46/);
  } finally {
    cleanupTempDir(dir);
  }
});

test('mission report does not double-prefix goal summaries', () => {
  const dir = makeTempDir();
  try {
    fs.mkdirSync(path.join(dir, 'atris'), { recursive: true });
    const started = runCli([
      'mission',
      'start',
      '--no-verify',
      'timeline duplicate proof mission',
      '--owner',
      'mission-lead',
      '--json',
    ], { cwd: dir });
    assert.equal(started.status, 0, started.stderr || started.stdout);
    const mission = JSON.parse(started.stdout).mission;

    const tick = runCli([
      'mission',
      'tick',
      mission.id,
      '--summary',
      'Goal 1: First goal done - built the owner route',
      '--json',
    ], { cwd: dir });
    assert.equal(tick.status, 0, tick.stderr || tick.stdout);

    const report = runCli(['mission', 'report', mission.id], { cwd: dir });
    assert.equal(report.status, 0, report.stderr || report.stdout);
    assert.match(report.stdout, /Goal 1: First goal done - built the owner route/);
    assert.doesNotMatch(report.stdout, /Goal 1: Goal 1:/);

    const json = runCli(['mission', 'report', mission.id, '--json'], { cwd: dir });
    assert.equal(json.status, 0, json.stderr || json.stdout);
    const payload = JSON.parse(json.stdout);
    assert.equal(payload.reports[0].timeline[0].title, 'Goal 1: First goal done - built the owner route');
  } finally {
    cleanupTempDir(dir);
  }
});

test('mission report preserves explicit goal labels when tick index differs', () => {
  const dir = makeTempDir();
  try {
    fs.mkdirSync(path.join(dir, 'atris'), { recursive: true });
    const started = runCli([
      'mission',
      'start',
      '--no-verify',
      'timeline mismatched goal label mission',
      '--owner',
      'mission-lead',
      '--json',
    ], { cwd: dir });
    assert.equal(started.status, 0, started.stderr || started.stdout);
    const mission = JSON.parse(started.stdout).mission;

    const tick = runCli([
      'mission',
      'tick',
      mission.id,
      '--summary',
      'Goal 42: made mission status JSON honest',
      '--json',
    ], { cwd: dir });
    assert.equal(tick.status, 0, tick.stderr || tick.stdout);

    const report = runCli(['mission', 'report', mission.id], { cwd: dir });
    assert.equal(report.status, 0, report.stderr || report.stdout);
    assert.match(report.stdout, /Goal 42: made mission status JSON honest/);
    assert.doesNotMatch(report.stdout, /Goal 1: Goal 42:/);

    const json = runCli(['mission', 'report', mission.id, '--json'], { cwd: dir });
    assert.equal(json.status, 0, json.stderr || json.stdout);
    const payload = JSON.parse(json.stdout);
    assert.equal(payload.reports[0].timeline[0].tick_index, 1);
    assert.equal(payload.reports[0].timeline[0].title, 'Goal 42: made mission status JSON honest');
  } finally {
    cleanupTempDir(dir);
  }
});

test('mission report keeps timeline titles short while preserving summaries', () => {
  const dir = makeTempDir();
  try {
    fs.mkdirSync(path.join(dir, 'atris'), { recursive: true });
    const started = runCli([
      'mission',
      'start',
      '--no-verify',
      'timeline title summary mission',
      '--owner',
      'mission-lead',
      '--json',
    ], { cwd: dir });
    assert.equal(started.status, 0, started.stderr || started.stdout);
    const mission = JSON.parse(started.stdout).mission;
    const summary = 'Goal 7: Built the owner proof card. Kept command output, receipts, and review detail in the full summary for agents.';

    const tick = runCli([
      'mission',
      'tick',
      mission.id,
      '--summary',
      summary,
      '--json',
    ], { cwd: dir });
    assert.equal(tick.status, 0, tick.stderr || tick.stdout);

    const report = runCli(['mission', 'report', mission.id], { cwd: dir });
    assert.equal(report.status, 0, report.stderr || report.stdout);
    const timelineLine = report.stdout.split(/\r?\n/).find((line) => line.includes('- Goal 7:'));
    assert.match(timelineLine, /Goal 7: Built the owner proof card\./);
    assert.doesNotMatch(timelineLine, /Kept command output, receipts, and review detail/);

    const json = runCli(['mission', 'report', mission.id, '--json'], { cwd: dir });
    assert.equal(json.status, 0, json.stderr || json.stdout);
    const payload = JSON.parse(json.stdout);
    assert.equal(payload.reports[0].timeline[0].title, 'Goal 7: Built the owner proof card.');
    assert.equal(payload.reports[0].timeline[0].summary, summary);
  } finally {
    cleanupTempDir(dir);
  }
});

test('mission report text prints next command without redundant next move prefix', () => {
  const dir = makeTempDir();
  try {
    fs.mkdirSync(path.join(dir, 'atris'), { recursive: true });
    appendMissionState(dir, {
      id: 'mission-next-text',
      slug: 'mission-next-text',
      objective: 'next text report mission',
      runner: 'codex_goal',
      status: 'ready',
      next_action: 'next move: run atris mission run mission-next-text',
      created_at: '2026-06-30T13:00:00.000Z',
      updated_at: '2026-06-30T13:00:00.000Z',
    });

    const report = runCli(['mission', 'report', 'mission-next-text'], { cwd: dir });
    assert.equal(report.status, 0, report.stderr || report.stdout);
    assert.match(report.stdout, /Next: atris mission run mission-next-text/);
    assert.doesNotMatch(report.stdout, /Next: next move:/);

    const json = runCli(['mission', 'report', 'mission-next-text', '--json'], { cwd: dir });
    assert.equal(json.status, 0, json.stderr || json.stdout);
    const payload = JSON.parse(json.stdout);
    assert.equal(payload.reports[0].operator_next, 'next move: run atris mission run mission-next-text');
  } finally {
    cleanupTempDir(dir);
  }
});

test('mission report hides empty caller-session handoff ticks from the timeline', () => {
  const dir = makeTempDir();
  try {
    fs.mkdirSync(path.join(dir, 'atris', 'runs'), { recursive: true });
    const missionId = 'mission-caller-session-report';
    const tick = {
      status: 'ran',
      reason: 'caller-session-runner',
      tick_index: 8,
      finished_at: '2026-06-30T12:02:28.274Z',
      claude: { skipped: true, reason: 'runner-uses-caller-session' },
    };
    for (const [name, result] of [
      ['a', { kind: 'mission_tick', tick }],
      ['b', { kind: 'mission_run_summary', ticks: [tick] }],
    ]) {
      fs.writeFileSync(path.join(dir, 'atris', 'runs', `mission-${missionId}-${name}.json`), JSON.stringify({
        schema: 'atris.mission_receipt.v1',
        mission_id: missionId,
        objective: 'caller session report',
        owner: 'mission-lead',
        at: '2026-06-30T12:02:28.274Z',
        result,
      }, null, 2), 'utf8');
    }
    appendMissionState(dir, {
      id: missionId,
      slug: missionId,
      objective: 'caller session report',
      runner: 'codex_goal',
      status: 'running',
      receipt_path: `atris/runs/mission-${missionId}-b.json`,
      created_at: '2026-06-30T12:00:00.000Z',
      updated_at: '2026-06-30T12:03:00.000Z',
    });

    const report = runCli(['mission', 'report', missionId], { cwd: dir });
    assert.equal(report.status, 0, report.stderr || report.stdout);
    assert.doesNotMatch(report.stdout, /Timeline:/);
    assert.doesNotMatch(report.stdout, /Goal 8:/);
    assert.doesNotMatch(report.stdout, /runner-uses-caller-session|caller-session-runner/);

    const json = runCli(['mission', 'report', missionId, '--json'], { cwd: dir });
    assert.equal(json.status, 0, json.stderr || json.stdout);
    const payload = JSON.parse(json.stdout);
    assert.equal(payload.reports[0].timeline.length, 0);
  } finally {
    cleanupTempDir(dir);
  }
});

test('mission action missing lookups are JSON-readable', () => {
  const dir = makeTempDir();
  try {
    fs.mkdirSync(path.join(dir, 'atris'), { recursive: true });
    const cases = [
      ['tick', ['mission', 'tick', 'mission-missing', '--json']],
      ['run', ['mission', 'run', 'mission-missing', '--json']],
      ['complete', ['mission', 'complete', 'mission-missing', '--proof', 'probe', '--json']],
      ['stop', ['mission', 'stop', 'mission-missing', '--json']],
    ];

    for (const [name, args] of cases) {
      const result = runCli(args, { cwd: dir });
      assert.equal(result.status, 1, name);
      assert.equal(result.stderr, '', name);
      const payload = JSON.parse(result.stdout);
      assert.equal(payload.ok, false, name);
      assert.equal(jsonErrorDetail(payload), 'Mission "mission-missing" not found.', name);
    }

    const humanTick = runCli(['mission', 'tick', 'mission-missing'], { cwd: dir });
    assert.equal(humanTick.status, 1);
    assert.equal(humanTick.stdout, '');
    assert.match(humanTick.stderr, /Mission "mission-missing" not found\./);
  } finally {
    cleanupTempDir(dir);
  }
});

test('mission required arguments are JSON-readable', () => {
  const dir = makeTempDir();
  try {
    fs.mkdirSync(path.join(dir, 'atris'), { recursive: true });
    const cases = [
      [
        'start',
        ['mission', 'start', '--no-verify', '--json'],
        'Usage: atris mission start "<objective>" --owner <member> [--verify "..."] [--cadence manual] [--worktree]',
      ],
      [
        'complete',
        ['mission', 'complete', 'missing-mission', '--json'],
        'Usage: atris mission complete <id> --proof "..."',
      ],
      [
        'stop',
        ['mission', 'stop', '--json'],
        'Usage: atris mission stop <id> [--pause] [--reason "..."]',
      ],
    ];

    for (const [name, args, error] of cases) {
      const result = runCli(args, { cwd: dir });
      assert.equal(result.status, 1, name);
      assert.equal(result.stderr, '', name);
      const payload = JSON.parse(result.stdout);
      assert.equal(payload.ok, false, name);
      assert.equal(jsonErrorDetail(payload), error, name);
    }

    const humanStart = runCli(['mission', 'start'], { cwd: dir });
    assert.equal(humanStart.status, 1);
    assert.equal(humanStart.stdout, '');
    assert.match(humanStart.stderr, /Usage: atris mission start/);
  } finally {
    cleanupTempDir(dir);
  }
});

test('mission run terminal skips are JSON-readable when mission is explicit', () => {
  const dir = makeTempDir();
  try {
    fs.mkdirSync(path.join(dir, 'atris'), { recursive: true });
    const stopped = startMission(dir, 'terminal run skip');
    const stop = runCli(['mission', 'stop', stopped.id, '--reason', 'done', '--json'], { cwd: dir });
    assert.equal(stop.status, 0, stop.stderr || stop.stdout);

    const run = runCli(['mission', 'run', stopped.id, '--json'], { cwd: dir });
    assert.equal(run.status, 0, run.stderr || run.stdout);
    assert.equal(run.stderr, '');
    const runPayload = JSON.parse(run.stdout);
    assert.equal(runPayload.ok, true);
    assert.equal(runPayload.action, 'run_skipped');
    assert.equal(runPayload.reason, 'stopped');
    assert.equal(runPayload.mission.id, stopped.id);

    const humanRun = runCli(['mission', 'run', stopped.id], { cwd: dir });
    assert.equal(humanRun.status, 0);
    assert.equal(humanRun.stdout, '');
    assert.match(humanRun.stderr, new RegExp(`Mission ${stopped.id} is stopped; nothing to run\\.`));
  } finally {
    cleanupTempDir(dir);
  }
});

test('mission run preflights a plain objective by default', () => {
  const dir = makeTempDir();
  try {
    fs.mkdirSync(path.join(dir, 'atris'), { recursive: true });

    const rawObjective = 'ship the ack fix';
    const run = runCli(['mission', 'run', rawObjective, '--json'], { cwd: dir });
    assert.equal(run.status, 0, run.stderr || run.stdout);
    const payload = JSON.parse(run.stdout);
    assert.equal(payload.ok, true);
    assert.equal(payload.action, 'mission_run_started');
    assert.equal(payload.mission.raw_objective, rawObjective);
    assert.equal(payload.mission.objective, rawObjective);
    assert.equal(payload.mission.objective, payload.mission.mission_run_preflight.shaped_objective);
    assert.equal(payload.mission.mission_run_preflight.raw_objective, rawObjective);
    assert.equal(payload.codex_goal_state.goal.objective, payload.mission.mission_run_preflight.visible_goal_objective);
  } finally {
    cleanupTempDir(dir);
  }
});

test('mission run with an objective starts a visible-goal mission when preflight is disabled', () => {
  const dir = makeTempDir();
  try {
    fs.mkdirSync(path.join(dir, 'atris'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'atris', 'team', 'mission-lead'), { recursive: true });

    const run = runCli(['mission', 'run', 'atris mission run', '--no-preflight', '--json'], { cwd: dir });
    assert.equal(run.status, 0, run.stderr || run.stdout);
    assert.equal(run.stderr, '');
    const payload = JSON.parse(run.stdout);
    assert.equal(payload.ok, true);
    assert.equal(payload.action, 'mission_run_started');
    assert.equal(payload.mission.objective, 'atris mission run');
    assert.equal(payload.mission.runner, 'codex_goal');
    assert.match(payload.mission.verifier, /atris-mission-run-verifier/);
    assert.match(payload.mission.verifier, /verifier smoke objective/);
    assert.equal(payload.mission.stop_condition, 'the first result is checked and ready to review');
    assert.equal(payload.warnings.length, 0);
    assert.equal(payload.codex_goal_state.action, 'codex_goal_candidate');
    assert.equal(payload.codex_goal_state.goal.objective, 'atris mission run');
    assert.equal(payload.codex_goal_state.goal.visible_goal.schema, 'atris.visible_chat_goal_bridge.v1');
    assert.equal(payload.requires_native_goal_start, true);
    assert.deepEqual(payload.native_goal_action, {
      runtime: 'codex',
      tool: 'create_goal',
      args: { objective: 'atris mission run' },
    });
    assert.match(payload.next_command, /create_goal/);
    assert.match(payload.next_command, /mission goal ack/);
    assert.equal(payload.codex_goal_state.goal.requires_native_goal_start, true);
    assert.equal(payload.codex_goal_state.goal.native_goal_action.tool, 'create_goal');
    assert.match(payload.codex_goal_state.goal.native_goal_ack_command, /mission goal ack/);
  } finally {
    cleanupTempDir(dir);
  }
});

test('mission run auto-acks when Codex runtime goal already matches objective', () => {
  const dir = makeTempDir();
  try {
    fs.mkdirSync(path.join(dir, 'atris'), { recursive: true });

    const run = runCli([
      'mission',
      'run',
      'auto ack visible goal',
      '--no-preflight',
      '--native-goal-status',
      'active',
      '--native-goal-objective',
      'auto ack visible goal',
      '--json',
    ], { cwd: dir });
    assert.equal(run.status, 0, run.stderr || run.stdout);
    const payload = JSON.parse(run.stdout);
    assert.equal(payload.action, 'mission_run_started');
    assert.equal(payload.mission.native_goal_ack.status, 'active');
    assert.equal(payload.mission.native_goal_ack.objective, 'auto ack visible goal');
    assert.equal(payload.requires_native_goal_start, false);
    assert.equal(payload.native_goal_action, null);
    assert.equal(payload.codex_goal_state.auto_native_goal_ack.native_goal_ack.objective, 'auto ack visible goal');
    assert.equal(payload.codex_goal_state.goal.requires_native_goal_start, false);
    assert.equal(payload.codex_goal_state.goal.visible_goal.status, 'active');
    assert.doesNotMatch(payload.next_command, /mission goal ack/);
  } finally {
    cleanupTempDir(dir);
  }
});

test('mission goal ack skips native ack for non-Codex runtime', () => {
  const dir = makeTempDir();
  try {
    fs.mkdirSync(path.join(dir, 'atris'), { recursive: true });

    const run = runCli(['mission', 'run', 'non codex ack skip', '--runner', 'atris2', '--no-preflight', '--json'], { cwd: dir });
    assert.equal(run.status, 0, run.stderr || run.stdout);
    const mission = JSON.parse(run.stdout).mission;

    const ack = runCli([
      'mission',
      'goal',
      'ack',
      mission.id,
      '--runtime',
      'atris',
      '--status',
      'active',
      '--objective',
      'non codex ack skip',
      '--json',
    ], { cwd: dir });
    assert.equal(ack.status, 0, ack.stderr || ack.stdout);
    const payload = JSON.parse(ack.stdout);
    assert.equal(payload.action, 'native_goal_ack_skipped');
    assert.equal(payload.reason, 'runtime_not_codex');
    assert.equal(payload.requires_native_goal_start, false);
    assert.equal(payload.mission.runner, 'atris2');
  } finally {
    cleanupTempDir(dir);
  }
});

test('mission run preflights messy shower input before writing the visible goal', () => {
  const dir = makeTempDir();
  try {
    fs.mkdirSync(path.join(dir, 'atris'), { recursive: true });

    const rawObjective = 'ok lets try atris mission run for 10 minutes while i shower: messy input should become the right mission input, visible goal, task spine, proof receipt, and next action; use the whole 10 minutes';
    const run = runCli(['mission', 'run', rawObjective, '--owner', 'mission-lead', '--json'], { cwd: dir });
    assert.equal(run.status, 0, run.stderr || run.stdout);
    // The shaped title carries no identifiers, so the jargon-only advisory
    // stays silent; strictness lives at the digest surface, not the pen.
    assert.doesNotMatch(run.stderr, /Warning: this task title contains flags/);
    const payload = JSON.parse(run.stdout);
    const preflight = payload.mission.mission_run_preflight;

    assert.equal(payload.action, 'mission_run_started');
    assert.equal(preflight.schema, 'atris.mission_run_preflight.v1');
    assert.equal(preflight.source, 'mission_room');
    assert.equal(preflight.raw_objective, rawObjective);
    assert.equal(payload.mission.raw_objective, rawObjective);
    assert.equal(payload.mission.objective, rawObjective);
    assert.equal(payload.mission.objective, preflight.shaped_objective);
    assert.equal(payload.codex_goal_state.goal.objective, preflight.visible_goal_objective);
    assert.equal(payload.codex_goal_state.goal.visible_goal.desired_objective, preflight.visible_goal_objective);
    assert.equal(payload.native_goal_action.args.objective, rawObjective);
    assert.equal(payload.native_goal_action.args.objective, preflight.visible_goal_objective);
    assert.equal(payload.direct_goal_request.objective, preflight.visible_goal_objective);
    assert.equal(payload.direct_goal_request.mission_run_preflight.raw_objective, rawObjective);
    assert.equal(payload.budget_contract.policy, 'spend_full_budget');
    assert.equal(payload.budget_contract.requested_seconds, 600);
    assert.equal(payload.mission.xp_task.ref, payload.codex_goal_state.goal.task_spine.task_ref);
    assert.equal(payload.mission.xp_task.operator_title_warning, null);
    assert.equal(payload.codex_goal_state.goal.task_spine.has_task, true);
    assert.equal(payload.codex_goal_state.goal.task_spine.current_step_command.includes('atris task current-step'), true);
    assert.equal(fs.existsSync(path.join(dir, preflight.room_receipt_path)), true);
    const receipt = JSON.parse(fs.readFileSync(path.join(dir, preflight.room_receipt_path), 'utf8'));
    assert.equal(receipt.schema, 'atris.mission_room_receipt.v1');
    assert.equal(receipt.room.name, 'Messy Input Goal Chain Mission Room');
  } finally {
    cleanupTempDir(dir);
  }
});

test('mission run reports replace action when a paused native-only goal blocks create', () => {
  const dir = makeTempDir();
  try {
    fs.mkdirSync(path.join(dir, 'atris'), { recursive: true });

    const run = runCli([
      'mission',
      'run',
      'edited paused goal test',
      '--no-preflight',
      '--native-goal-status',
      'paused',
      '--native-goal-objective',
      'heyyy',
      '--json',
    ], { cwd: dir });
    assert.equal(run.status, 0, run.stderr || run.stdout);
    assert.equal(run.stderr, '');
    const payload = JSON.parse(run.stdout);
    const mission = payload.mission;
    assert.equal(payload.ok, true);
    assert.equal(payload.action, 'mission_run_started');
    assert.equal(payload.codex_goal_state.action, 'codex_goal_candidate');
    assert.equal(payload.codex_goal_state.goal.objective, 'edited paused goal test');
    assert.equal(payload.codex_goal_state.goal.runtime_goal_state.status, 'paused');
    assert.equal(payload.codex_goal_state.goal.runtime_goal_state.objective, 'heyyy');
    assert.equal(payload.requires_native_goal_start, true);
    assert.equal(payload.requires_native_goal_replace, true);
    assert.equal(payload.native_goal_action.tool, 'replace_goal');
    assert.equal(payload.native_goal_action.available, false);
    assert.equal(payload.native_goal_action.blocked_by, 'codex_runtime_missing_replace_goal_tool');
    assert.equal(payload.native_goal_action.args.from_objective, 'heyyy');
    assert.equal(payload.native_goal_action.args.to_objective, 'edited paused goal test');
    assert.equal(payload.native_goal_action.args.from_mission_id, null);
    assert.equal(payload.native_goal_action.args.to_mission_id, mission.id);
    assert.equal(payload.native_goal_action.args.current_status, 'paused');
    assert.equal(
      payload.native_goal_action.after_success.ack_new_mission,
      `atris mission goal ack ${mission.id} --runtime codex --status active --objective 'edited paused goal test' --json`,
    );
    assert.equal(payload.native_goal_action.fallback.automatic, false);
    assert.equal(payload.native_goal_action.fallback.blocked_by, 'new_codex_task_required');
    assert.equal(payload.native_goal_action.fallback.sequence_name, 'new_codex_task_required');
    assert.deepEqual(payload.native_goal_action.fallback.sequence, []);
    assert.match(payload.native_goal_action.fallback.safe_when, /active objective still matches/);
    assert.match(payload.next_command, /new dedicated Codex task/);
    assert.doesNotMatch(payload.next_command, /update_goal|create_goal/);

    const goal = runCli([
      'mission',
      'goal',
      '--native-goal-status',
      'paused',
      '--native-goal-objective',
      'heyyy',
      '--json',
    ], { cwd: dir });
    assert.equal(goal.status, 0, goal.stderr || goal.stdout);
    const goalPayload = JSON.parse(goal.stdout);
    assert.equal(goalPayload.action, 'codex_goal_candidate');
    assert.equal(goalPayload.goal.mission_id, mission.id);
    assert.equal(goalPayload.native_goal_action.tool, 'replace_goal');
    assert.equal(goalPayload.native_goal_action.args.from_objective, 'heyyy');
    assert.match(goalPayload.native_goal_action.fallback.commands.create_new_task, /new Codex task/);
    assert.match(goalPayload.native_goal_action.fallback.commands.ack_new_mission_after_task_create, /mission goal ack/);
    assert.equal(goalPayload.requires_native_goal_replace, true);

    const approvedRun = runCli([
      'mission',
      'run',
      'approved paused goal test',
      '--no-preflight',
      '--native-goal-status',
      'paused',
      '--native-goal-objective',
      'heyyy',
      '--allow-native-goal-supersede',
      '--json',
    ], { cwd: dir });
    assert.equal(approvedRun.status, 0, approvedRun.stderr || approvedRun.stdout);
    const approvedPayload = JSON.parse(approvedRun.stdout);
    assert.equal(approvedPayload.codex_goal_state.goal.objective, 'approved paused goal test');
    assert.equal(approvedPayload.native_goal_action.tool, 'replace_goal');
    assert.equal(approvedPayload.native_goal_action.fallback.approved, false);
    assert.equal(approvedPayload.native_goal_action.fallback.automatic, false);
    assert.equal(approvedPayload.native_goal_action.fallback.executable_now, false);
    assert.equal(approvedPayload.native_goal_action.fallback.blocked_by, 'new_codex_task_required');
    assert.deepEqual(approvedPayload.native_goal_action.fallback.sequence, []);
    assert.match(approvedPayload.next_command, /Same-task supersede refused/);
    assert.match(approvedPayload.next_command, /new Codex task/);
  } finally {
    cleanupTempDir(dir);
  }
});

test('mission run objective reports active visible-goal conflict instead of hiding the new mission', () => {
  const dir = makeTempDir();
  try {
    fs.mkdirSync(path.join(dir, 'atris'), { recursive: true });

    const oldRun = runCli(['mission', 'run', 'old visible goal', '--no-preflight', '--json'], { cwd: dir });
    assert.equal(oldRun.status, 0, oldRun.stderr || oldRun.stdout);
    const oldMission = JSON.parse(oldRun.stdout).mission;
    ackNativeCodexGoal(dir, oldMission);

    const pausedRuntimeRun = runCli([
      'mission',
      'run',
      'runtime paused new goal',
      '--no-preflight',
      '--native-goal-status',
      'paused',
      '--native-goal-objective',
      oldMission.objective,
      '--json',
    ], { cwd: dir });
    assert.equal(pausedRuntimeRun.status, 0, pausedRuntimeRun.stderr || pausedRuntimeRun.stdout);
    const pausedRuntimePayload = JSON.parse(pausedRuntimeRun.stdout);
    assert.equal(pausedRuntimePayload.codex_goal_state.action, 'paused_goal_conflict');
    assert.equal(pausedRuntimePayload.codex_goal_state.active_goal_conflict.status, 'paused_goal_conflict');
    assert.equal(pausedRuntimePayload.codex_goal_state.active_goal_conflict.new_objective, 'runtime paused new goal');
    assert.equal(pausedRuntimePayload.codex_goal_state.active_goal_conflict.runtime_goal_state.status, 'paused');
    assert.equal(pausedRuntimePayload.native_goal_action.tool, 'replace_goal');
    assert.equal(pausedRuntimePayload.native_goal_action.available, false);
    assert.equal(pausedRuntimePayload.native_goal_action.blocked_by, 'codex_runtime_missing_replace_goal_tool');
    assert.equal(pausedRuntimePayload.native_goal_action.args.from_mission_id, oldMission.id);
    assert.equal(pausedRuntimePayload.native_goal_action.args.to_objective, 'runtime paused new goal');
    assert.equal(pausedRuntimePayload.codex_goal_state.active_goal_conflict.native_goal_resolution.action, 'replace_visible_goal');
    assert.match(pausedRuntimePayload.next_command, /Resume the paused Codex goal/);

    const newRun = runCli(['mission', 'run', 'new urgent goal', '--no-preflight', '--json'], { cwd: dir });
    assert.equal(newRun.status, 0, newRun.stderr || newRun.stdout);
    const runPayload = JSON.parse(newRun.stdout);
    const newMission = runPayload.mission;
    assert.equal(runPayload.action, 'mission_run_started');
    assert.equal(runPayload.codex_goal_state.action, 'active_goal_conflict');
    assert.equal(runPayload.codex_goal_state.active_goal_conflict.new_mission_id, newMission.id);
    assert.equal(runPayload.codex_goal_state.active_goal_conflict.active_mission_id, oldMission.id);
    assert.equal(runPayload.native_goal_action.tool, 'replace_goal');
    assert.equal(runPayload.native_goal_action.args.from_objective, oldMission.objective);
    assert.equal(runPayload.native_goal_action.args.to_objective, newMission.objective);
    assert.equal(runPayload.codex_goal_state.native_goal_resolution.required_tool, 'replace_goal');
    assert.equal(runPayload.codex_goal_state.native_goal_resolution.executable_now, false);
    assert.equal(
      runPayload.codex_goal_state.active_goal_conflict.message,
      `new mission created, but old mission ${oldMission.id} still owns the visible slot.`,
    );
    assert.equal(runPayload.next_command, runPayload.codex_goal_state.active_goal_conflict.next_command);
    assert.match(runPayload.next_command, new RegExp(`mission pause ${oldMission.id}`));
    assert.match(runPayload.next_command, new RegExp(`mission goal ack ${newMission.id}`));
    assert.equal(
      runPayload.native_goal_ack_command,
      `atris mission goal ack ${newMission.id} --runtime codex --status active --objective 'new urgent goal' --json`,
    );

    const goal = runCli(['mission', 'goal', '--json'], { cwd: dir });
    assert.equal(goal.status, 0, goal.stderr || goal.stdout);
    const goalPayload = JSON.parse(goal.stdout);
    assert.equal(goalPayload.action, 'active_goal_conflict');
    assert.equal(goalPayload.active_goal_conflict.new_mission_id, newMission.id);
    assert.equal(goalPayload.active_goal_conflict.active_mission_id, oldMission.id);
    assert.equal(goalPayload.native_goal_action.tool, 'replace_goal');
    assert.equal(goalPayload.native_goal_action.after_success.ack_new_mission, goalPayload.active_goal_conflict.commands.ack_new_mission);
    assert.equal(goalPayload.next_command, goalPayload.active_goal_conflict.next_command);
    assert.equal(
      goalPayload.active_goal_conflict.commands.ack_new_mission,
      `atris mission goal ack ${newMission.id} --runtime codex --status active --objective 'new urgent goal' --json`,
    );
    assert.equal(
      goalPayload.active_goal_conflict.commands.hold_old_mission,
      `atris mission pause ${oldMission.id} --reason 'visible goal replaced by ${newMission.id}' --json`,
    );

    const status = fs.readFileSync(path.join(dir, 'atris', 'status', 'codex-goal.md'), 'utf8');
    assert.match(status, new RegExp(`new mission created, but old mission ${oldMission.id} still owns the visible slot\\.`));
    assert.match(status, new RegExp(`new mission: ${newMission.id}`));
    assert.match(status, /native goal action: replace_goal/);
    assert.match(status, /native goal executable now: false/);

    const pausedGoal = runCli([
      'mission',
      'goal',
      '--native-goal-status',
      'paused',
      '--native-goal-objective',
      oldMission.objective,
      '--json',
    ], { cwd: dir });
    assert.equal(pausedGoal.status, 0, pausedGoal.stderr || pausedGoal.stdout);
    const pausedGoalPayload = JSON.parse(pausedGoal.stdout);
    assert.equal(pausedGoalPayload.action, 'paused_goal_conflict');
    assert.equal(pausedGoalPayload.active_goal_conflict.status, 'paused_goal_conflict');
    assert.equal(pausedGoalPayload.active_goal_conflict.new_mission_id, newMission.id);
    assert.equal(pausedGoalPayload.active_goal_conflict.active_mission_id, oldMission.id);
    assert.equal(pausedGoalPayload.active_goal_conflict.runtime_goal_state.status, 'paused');
    assert.equal(pausedGoalPayload.active_goal_conflict.runtime_goal_state.objective, oldMission.objective);
    assert.equal(pausedGoalPayload.native_goal_action.tool, 'replace_goal');
    assert.equal(pausedGoalPayload.native_goal_action.available, false);
    assert.equal(pausedGoalPayload.native_goal_action.args.current_status, 'paused');
    assert.match(pausedGoalPayload.next_command, /Resume the paused Codex goal/);
    assert.equal(
      pausedGoalPayload.active_goal_conflict.commands.refresh_after_resume,
      `atris mission goal --native-goal-status active --native-goal-objective 'old visible goal' --json`,
    );

    const holdOld = runCli(['mission', 'pause', oldMission.id, '--reason', `visible goal replaced by ${newMission.id}`, '--json'], { cwd: dir });
    assert.equal(holdOld.status, 0, holdOld.stderr || holdOld.stdout);
    const afterHold = runCli(['mission', 'goal', '--json'], { cwd: dir });
    assert.equal(afterHold.status, 0, afterHold.stderr || afterHold.stdout);
    const afterHoldPayload = JSON.parse(afterHold.stdout);
    assert.equal(afterHoldPayload.action, 'codex_goal_candidate');
    assert.equal(afterHoldPayload.goal.reason, 'direct_run');
    assert.equal(afterHoldPayload.goal.mission_id, newMission.id);
    assert.equal(afterHoldPayload.goal.next_command, `Call native Codex create_goal({ objective: "new urgent goal" }), then run atris mission goal ack ${newMission.id} --runtime codex --status active --objective 'new urgent goal' --json`);
  } finally {
    cleanupTempDir(dir);
  }
});

test('mission goal ack supersedes stale older Codex native acks', () => {
  const dir = makeTempDir();
  try {
    fs.mkdirSync(path.join(dir, 'atris'), { recursive: true });
    appendMissionState(dir, {
      id: 'mission-old-one',
      slug: 'old-one',
      objective: 'old one',
      status: 'ready',
      runner: 'codex_goal',
      created_at: '2026-07-01T00:00:00.000Z',
      updated_at: '2026-07-01T00:00:00.000Z',
      native_goal_ack: {
        runtime: 'codex',
        status: 'active',
        objective: 'old one',
        acknowledged_at: '2026-07-01T00:00:01.000Z',
      },
    });
    appendMissionState(dir, {
      id: 'mission-old-two',
      slug: 'old-two',
      objective: 'old two',
      status: 'running',
      runner: 'codex_goal',
      created_at: '2026-07-01T00:01:00.000Z',
      updated_at: '2026-07-01T00:01:00.000Z',
      native_goal_ack: {
        runtime: 'codex',
        status: 'active',
        objective: 'old two',
        acknowledged_at: '2026-07-01T00:01:01.000Z',
      },
    });

    const run = runCli(['mission', 'run', 'new handoff goal', '--no-preflight', '--json'], { cwd: dir });
    assert.equal(run.status, 0, run.stderr || run.stdout);
    const runPayload = JSON.parse(run.stdout);
    const newMission = runPayload.mission;
    assert.equal(runPayload.codex_goal_state.action, 'active_goal_conflict');

    const ack = runCli([
      'mission',
      'goal',
      'ack',
      newMission.id,
      '--runtime',
      'codex',
      '--status',
      'active',
      '--objective',
      'new handoff goal',
      '--json',
    ], { cwd: dir });
    assert.equal(ack.status, 0, ack.stderr || ack.stdout);
    const ackPayload = JSON.parse(ack.stdout);
    assert.equal(ackPayload.action, 'native_goal_acknowledged');
    assert.equal(ackPayload.superseded_native_goal_acks.length, 2);
    assert.equal(ackPayload.codex_goal_state.action, 'codex_goal_candidate');
    assert.equal(ackPayload.codex_goal_state.goal.mission_id, newMission.id);
    assert.equal(ackPayload.codex_goal_state.requires_native_goal_start, false);
    assert.equal(ackPayload.codex_goal_state.requires_native_goal_replace, false);

    const goal = runCli(['mission', 'goal', '--json'], { cwd: dir });
    assert.equal(goal.status, 0, goal.stderr || goal.stdout);
    const goalPayload = JSON.parse(goal.stdout);
    assert.equal(goalPayload.action, 'codex_goal_candidate');
    assert.equal(goalPayload.goal.mission_id, newMission.id);

    for (const oldId of ['mission-old-one', 'mission-old-two']) {
      const status = runCli(['mission', 'status', oldId, '--json'], { cwd: dir });
      assert.equal(status.status, 0, status.stderr || status.stdout);
      const oldMission = JSON.parse(status.stdout).missions[0];
      assert.equal(oldMission.native_goal_ack.status, 'superseded');
      assert.equal(oldMission.native_goal_ack.superseded_by_mission_id, newMission.id);
      assert.equal(oldMission.native_goal_ack.superseded_by_objective, 'new handoff goal');
    }
  } finally {
    cleanupTempDir(dir);
  }
});

test('mission run --take-goal-slot pauses slot owner in one move', () => {
  const dir = makeTempDir();
  try {
    fs.mkdirSync(path.join(dir, 'atris'), { recursive: true });

    const oldRun = runCli(['mission', 'run', 'old slot owner goal', '--no-preflight', '--json'], { cwd: dir });
    assert.equal(oldRun.status, 0, oldRun.stderr || oldRun.stdout);
    const oldMission = JSON.parse(oldRun.stdout).mission;
    ackNativeCodexGoal(dir, oldMission);

    const newRun = runCli(['mission', 'run', 'new slot taker goal', '--no-preflight', '--take-goal-slot', '--json'], { cwd: dir });
    assert.equal(newRun.status, 0, newRun.stderr || newRun.stdout);
    const runPayload = JSON.parse(newRun.stdout);
    const newMission = runPayload.mission;
    assert.equal(runPayload.action, 'mission_run_started');
    assert.equal(runPayload.codex_goal_state.action, 'codex_goal_candidate');
    assert.equal(runPayload.codex_goal_state.goal.mission_id, newMission.id);
    assert.equal(runPayload.goal_slot_handoff.paused_mission_id, oldMission.id);
    assert.equal(runPayload.goal_slot_handoff.reason, `visible goal replaced by ${newMission.id}`);

    const oldStatus = runCli(['mission', 'status', oldMission.id, '--json'], { cwd: dir });
    assert.equal(oldStatus.status, 0, oldStatus.stderr || oldStatus.stdout);
    assert.equal(JSON.parse(oldStatus.stdout).missions[0].status, 'paused');
  } finally {
    cleanupTempDir(dir);
  }
});

test('mission goal ack matches by mission id despite objective text drift', () => {
  const dir = makeTempDir();
  try {
    fs.mkdirSync(path.join(dir, 'atris'), { recursive: true });

    const started = runCli([
      'mission',
      'start',
      '--no-verify',
      'Fix widget handoff',
      '--owner',
      'mission-lead',
      '--runner',
      'codex_goal',
      '--verify',
      'node -e "process.exit(0)"',
      '--json',
    ], { cwd: dir });
    assert.equal(started.status, 0, started.stderr || started.stdout);
    const mission = JSON.parse(started.stdout).mission;

    const ack = runCli([
      'mission',
      'goal',
      'ack',
      mission.id,
      '--runtime',
      'codex',
      '--status',
      'active',
      '--objective',
      'Fix widget handoff.',
      '--json',
    ], { cwd: dir });
    assert.equal(ack.status, 0, ack.stderr || ack.stdout);
    const ackPayload = JSON.parse(ack.stdout);
    assert.equal(ackPayload.action, 'native_goal_acknowledged');
    assert.equal(ackPayload.native_goal_ack.mission_id, mission.id);
    assert.equal(ackPayload.native_goal_ack.objective, 'Fix widget handoff');
    assert.equal(ackPayload.native_goal_ack.reported_objective, 'Fix widget handoff.');
    assert.equal(ackPayload.codex_goal_state.goal.requires_native_goal_start, false);
  } finally {
    cleanupTempDir(dir);
  }
});

test('mission room turns messy input into a shareable receipt', () => {
  const dir = makeTempDir();
  try {
    fs.mkdirSync(path.join(dir, 'atris'), { recursive: true });
    const memberDir = path.join(dir, 'atris', 'team', 'mission-lead');
    fs.mkdirSync(path.join(memberDir, 'logs'), { recursive: true });
    fs.writeFileSync(path.join(memberDir, 'MEMBER.md'), '# Mission Lead\n\nOwns Mission Room loops.\n', 'utf8');
    fs.writeFileSync(path.join(memberDir, 'MISSION.md'), '# Mission\n\nTurn messy intent into proof-backed missions.\n', 'utf8');
    fs.writeFileSync(path.join(memberDir, 'now.md'), '# Now\n\nMission Room context slice.\n', 'utf8');
    fs.writeFileSync(path.join(memberDir, 'logs', '2026-06-30.md'), '# Mission Lead Log\n\n- last proof: thinking.md memory\n', 'utf8');
    fs.mkdirSync(path.join(dir, 'atris', 'logs', '2026'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'atris', 'logs', '2026', '2026-06-30.md'), '# Daily Log\n\n- next: proactive mission room\n', 'utf8');

    const input = 'limited runway. Acme PO exists but we cannot collect it tonight. Warm buyer mission loops waste time. We need product-led growth. Pick one concrete product proof that helps us get cash or adoption fast.';
    const res = runCli(['mission', 'room', input, '--owner', 'mission-lead', '--json'], { cwd: dir });
    assert.equal(res.status, 0, res.stderr || res.stdout);
    assert.equal(res.stderr, '');

    const payload = JSON.parse(res.stdout);
    assert.equal(payload.ok, true);
    assert.equal(payload.action, 'mission_room_created');
    assert.equal(payload.room.schema, 'atris.mission_room.v1');
    assert.equal(payload.room.name, 'Ship Product-Led Cash Proof Mission Room');
    assert.match(payload.room.target_outcome, /proof-backed mission/);
    assert.equal(payload.room.clarifying_questions.length, 3);
    assert.match(payload.room.clarifying_questions[0].question, /undeniably done/);
    assert.equal(payload.room.approval_packet.status, 'awaiting_operator_approval');
    assert.match(payload.room.approval_packet.operator_role, /judgment, priority, and final accept/);
    assert.deepEqual(payload.room.approval_packet.decision_options, ['approve', 'revise', 'stop']);
    assert.equal(payload.room.goal_chain.mode, 'approval_gated');
    assert.match(payload.room.goal_chain.loop, /clarify -> approve packet -> set one goal/);
    assert.equal(payload.room.chat_zone.schema, 'atris.mission_room_chat_zone.v1');
    assert.equal(payload.room.chat_zone.status, 'clarifying');
    assert.match(payload.room.chat_zone.execution_policy, /Do not start a mission goal until the operator approves/);
    assert.match(payload.room.chat_zone.result_landing_policy, /only after a bounded goal runs/);
    assert.equal(payload.room.chat_zone.plan_preview.mission, payload.room.name);
    assert.equal(payload.room.timeline_preview.schema, 'atris.mission_room_timeline_preview.v1');
    assert.equal(payload.room.timeline_preview.mode, 'human_goal_chain');
    assert.deepEqual(
      payload.room.timeline_preview.items.map((item) => item.title),
      ['Messy ask captured', 'Goal set', 'Goal done', 'Next goal set', 'Mission accomplished'],
    );
    assert.equal(payload.room.timeline_preview.items.every((item) => item.did && item.meant), true);
    assert.equal(payload.room.task_plan_preview.schema, 'atris.mission_room_task_plan_preview.v1');
    assert.equal(payload.room.task_plan_preview.order, 'task_first');
    assert.equal(payload.room.task_plan_preview.mission, payload.room.name);
    assert.match(payload.room.task_plan_preview.first_goal, /Prove .* Mission Room/);
    assert.match(payload.room.task_plan_preview.stop_rule, /one proof receipt/);
    assert.equal(payload.room.task_plan_preview.member_route.suggested_member, 'mission-lead');
    assert.equal(payload.room.task_plan_preview.member_route.editable, true);
    assert.match(payload.room.task_plan_preview.preview_then_route, /First understand the task/);
    assert.equal(payload.room.member_route.status, 'suggested_member');
    assert.equal(payload.room.member_route.suggested_member, 'mission-lead');
    assert.equal(payload.room.member_route.editable, true);
    assert.match(payload.room.member_route.approval_prompt, /Approve or change the member/);
    assert.match(payload.room.member_route.change_hint, /--owner <member>/);
    assert.equal(payload.room.result.schema, 'atris.mission_room_result.v1');
    assert.equal(payload.room.result.status, 'pending_goal_run');
    assert.equal(payload.room.result.landing.status, 'pending_goal_run');
    assert.match(payload.room.result.landing.changed, /Room open:/);
    assert.match(payload.room.result.landing.checked, /no mission goal has run yet/);
    assert.equal(payload.room.result.landing.proof, null);
    assert.match(payload.room.result.landing.decision, /Approve to start one bounded goal/);
    assert.deepEqual(
      payload.room.result.landing.timeline_preview.map((item) => item.title),
      ['Messy ask captured', 'Goal set', 'Goal done', 'Next goal set', 'Mission accomplished'],
    );
    assert.equal(payload.room.member_context.status, 'member_selected');
    assert.equal(payload.room.member_context.member_exists, true);
    assert.equal(payload.room.context.selected_member, 'mission-lead');
    assert.equal(payload.room.context.available_members.includes('mission-lead'), true);
    assert.equal(payload.room.member_context.files.some((file) => file.path === 'atris/team/mission-lead/MEMBER.md'), true);
    assert.equal(payload.room.member_context.files.some((file) => file.path === 'atris/team/mission-lead/logs/2026-06-30.md'), true);
    assert.equal(payload.room.memory_context.thinking.path, 'atris/thinking.md');
    assert.equal(payload.room.memory_context.thinking.exists, true);
    assert.equal(payload.room.memory_context.workspace_log.path, 'atris/logs/2026/2026-06-30.md');
    assert.equal(payload.room.proactive_next_mission.status, 'suggested_after_operator_approval');
    assert.match(payload.room.proactive_next_mission.objective, /first proof receipt/);
    assert.equal(payload.room.proactive_next_mission.selected_member, 'mission-lead');
    assert.equal(payload.room.proactive_next_mission.context_paths.includes('atris/thinking.md'), true);
    assert.equal(payload.room.proactive_next_mission.context_paths.includes('atris/team/mission-lead/MEMBER.md'), true);
    assert.equal(payload.room.proactive_next_mission.context_paths.includes('atris/logs/2026/2026-06-30.md'), true);
    assert.equal(payload.room.thinking_memory.path, 'atris/thinking.md');
    assert.match(payload.room.thinking_memory.purpose, /how the operator thinks/);
    assert.match(payload.room.first_proof_step, /smallest artifact or change/);
    assert.match(payload.room.verifier, /Receipt must include mission name/);
    assert.match(payload.room.share_line, /chaos to proof/);
    assert.match(payload.room.next_command, /After approval: atris mission start/);
    assert.match(payload.receipt_path, /^atris\/runs\/mission-room-/);

    const receiptPath = path.join(dir, payload.receipt_path);
    assert.equal(fs.existsSync(receiptPath), true);
    const thinkingPath = path.join(dir, 'atris/thinking.md');
    assert.equal(fs.existsSync(thinkingPath), true);
    const thinking = fs.readFileSync(thinkingPath, 'utf8');
    assert.match(thinking, /# thinking\.md/);
    assert.match(thinking, /Team logs say what happened\./);
    assert.match(thinking, /This file says how the operator thinks\./);
    assert.match(thinking, new RegExp(payload.room.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    const receipt = JSON.parse(fs.readFileSync(receiptPath, 'utf8'));
    assert.equal(receipt.schema, 'atris.mission_room_receipt.v1');
    assert.equal(receipt.product_wedge, 'Chaos -> Mission Room');
    assert.equal(receipt.room.name, payload.room.name);
    assert.equal(receipt.room.approval_packet.status, 'awaiting_operator_approval');
    assert.equal(receipt.room.chat_zone.status, 'clarifying');
    assert.equal(receipt.room.task_plan_preview.order, 'task_first');
    assert.equal(receipt.room.timeline_preview.schema, 'atris.mission_room_timeline_preview.v1');
    assert.equal(receipt.room.member_route.editable, true);
    assert.equal(receipt.room.result.landing.status, 'pending_goal_run');
    assert.equal(receipt.room.member_context.status, 'member_selected');
    assert.equal(receipt.room.proactive_next_mission.selected_member, 'mission-lead');
    assert.equal(receipt.thinking_memory.path, 'atris/thinking.md');
  } finally {
    cleanupTempDir(dir);
  }
});

test('mission room text output leads with chat zone before execution', () => {
  const dir = makeTempDir();
  try {
    fs.mkdirSync(path.join(dir, 'atris'), { recursive: true });
    const memberDir = path.join(dir, 'atris', 'team', 'mission-lead');
    fs.mkdirSync(path.join(memberDir, 'logs'), { recursive: true });
    fs.writeFileSync(path.join(memberDir, 'MEMBER.md'), '# Mission Lead\n\nOwns Mission Room loops.\n', 'utf8');
    fs.writeFileSync(path.join(memberDir, 'MISSION.md'), '# Mission\n\nTurn messy intent into proof-backed missions.\n', 'utf8');
    fs.writeFileSync(path.join(memberDir, 'now.md'), '# Now\n\nMission Room context slice.\n', 'utf8');

    const input = 'I need a chat zone where we clarify the mission, preview the plan, then approve before any goal runs.';
    const res = runCli(['mission', 'room', input, '--owner', 'mission-lead'], { cwd: dir });
    assert.equal(res.status, 0, res.stderr || res.stdout);

    assert.match(res.stdout, /Chat zone: clarifying \(no goal runs until approve\)/);
    assert.match(res.stdout, /Task plan preview:/);
    assert.match(res.stdout, /Approval: .*approve\/revise\/stop/);
    assert.match(res.stdout, /Result landing: pending_goal_run -> stays pending until a goal runs and proof exists/);
    assert.match(res.stdout, /After approve: atris mission start/);
    assert.doesNotMatch(res.stdout, /\n  Next:/);
  } finally {
    cleanupTempDir(dir);
  }
});

test('mission room trusted mode previews then permits one bounded run', () => {
  const dir = makeTempDir();
  try {
    fs.mkdirSync(path.join(dir, 'atris'), { recursive: true });
    const memberDir = path.join(dir, 'atris', 'team', 'mission-lead');
    fs.mkdirSync(path.join(memberDir, 'logs'), { recursive: true });
    fs.writeFileSync(path.join(memberDir, 'MEMBER.md'), '# Mission Lead\n\nOwns Mission Room loops.\n', 'utf8');
    fs.writeFileSync(path.join(memberDir, 'MISSION.md'), '# Mission\n\nTurn messy intent into proof-backed missions.\n', 'utf8');
    fs.writeFileSync(path.join(memberDir, 'now.md'), '# Now\n\nMission Room context slice.\n', 'utf8');

    const input = 'one-message autonomy: improve atris-cli usefully without creating junk state';
    const res = runCli(['mission', 'room', input, '--owner', 'mission-lead', '--room-auto-run', '--json'], { cwd: dir });
    assert.equal(res.status, 0, res.stderr || res.stdout);

    const payload = JSON.parse(res.stdout);
    assert.equal(payload.room.execution_mode, 'trusted_run');
    assert.equal(payload.room.goal_chain.mode, 'trusted_run');
    assert.equal(payload.room.chat_zone.status, 'ready_to_run');
    assert.match(payload.room.chat_zone.execution_policy, /Trusted run/);
    assert.equal(payload.room.result.landing.status, 'ready_to_run');
    assert.match(payload.room.next_command, /^After preview:/);
    assert.match(payload.room.approval_packet.approved_next_command, /--verify "git diff --check"/);
  } finally {
    cleanupTempDir(dir);
  }
});

test('mission run trusted room selects real task before creating mission state', () => {
  const dir = makeTempDir();
  try {
    fs.mkdirSync(path.join(dir, 'atris'), { recursive: true });
    fs.mkdirSync(path.join(dir, '.atris', 'state'), { recursive: true });
    const memberDir = path.join(dir, 'atris', 'team', 'mission-lead');
    fs.mkdirSync(path.join(memberDir, 'logs'), { recursive: true });
    fs.writeFileSync(path.join(memberDir, 'MEMBER.md'), '# Mission Lead\n\nOwns Mission Room loops.\n', 'utf8');
    fs.writeFileSync(path.join(memberDir, 'MISSION.md'), '# Mission\n\nTurn messy intent into proof-backed missions.\n', 'utf8');
    fs.writeFileSync(path.join(memberDir, 'now.md'), '# Now\n\nMission Room context slice.\n', 'utf8');
    fs.writeFileSync(path.join(dir, '.atris', 'state', 'tasks.projection.json'), JSON.stringify({
      tasks: [
        {
          id: 'task-1',
          display_id: 'CLI-758',
          title: 'Make atris go execute one useful bounded slice',
          status: 'open',
          tag: 'autonomy',
          workspace_root: dir,
        },
      ],
    }, null, 2), 'utf8');

    const input = 'one-message autonomy: execute one useful atris-cli slice without creating junk state';
    const res = runCli(['mission', 'run', input, '--owner', 'mission-lead', '--json'], { cwd: dir });
    assert.equal(res.status, 0, res.stderr || res.stdout);

    const payload = JSON.parse(res.stdout);
    assert.equal(payload.action, 'mission_run_started');
    assert.equal(payload.mission.objective, 'Make atris go execute one useful bounded slice');
    assert.equal(payload.mission.verifier, 'git diff --check');
    assert.equal(payload.mission.xp_task, undefined);
    assert.deepEqual(payload.mission.task_ids, ['task-1']);
    const repeat = runCli(['mission', 'run', input, '--owner', 'mission-lead', '--json'], { cwd: dir });
    assert.equal(repeat.status, 0, repeat.stderr || repeat.stdout);
    const reused = JSON.parse(repeat.stdout);
    assert.equal(reused.mission.id, payload.mission.id);
    assert.equal(reused.mission.current_task_id, 'task-1');
    assert.deepEqual(reused.mission.task_ids, ['task-1']);
    assert.equal(payload.mission.current_task_id, 'task-1');
    assert.equal(payload.mission.task_ref, 'CLI-758');
    assert.equal(payload.mission.task_scope_ref, 'CLI-758');
    assert.equal(payload.codex_goal_state.goal.task_spine.task_ref, 'CLI-758');
    assert.match(payload.codex_goal_state.goal.task_spine.current_step_command, /--goal-id CLI-758/);
    assert.equal(payload.mission.mission_run_preflight.trusted_run, true);
    assert.equal(payload.mission.mission_run_preflight.selected_target.task_id, 'task-1');
    assert.equal(payload.mission.mission_run_preflight.selected_target.ref, 'CLI-758');
    assert.notEqual(payload.mission.objective, input);
    assert.doesNotMatch(payload.mission.objective, /go go go/i);

    const attach = runCli(['mission', 'attach-task', payload.mission.id, '--json'], { cwd: dir });
    assert.equal(attach.status, 0, attach.stderr || attach.stdout);
    const attached = JSON.parse(attach.stdout);
    assert.equal(attached.action, 'mission_task_spine_exists');
    assert.equal(attached.task_spine.task_ref, 'CLI-758');
    assert.match(attached.task_spine.current_step_command, /--goal-id CLI-758/);
  } finally {
    cleanupTempDir(dir);
  }
});

test('mission run rejects unrelated wish shaping and preserves the raw objective', () => {
  const dir = makeTempDir();
  try {
    fs.mkdirSync(path.join(dir, 'atris'), { recursive: true });
    fs.mkdirSync(path.join(dir, '.atris', 'state'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.atris', 'state', 'wishes.jsonl'), `${JSON.stringify({
      id: '065b3d7e',
      text: 'magic wand should work on blocks not just apps',
      status: 'needs_input',
      questions: ['Which surface should change?'],
    })}\n`, 'utf8');

    const rawObjective = 'activation preflight receipt schema EXECUTE';
    const res = runCli([
      'mission', 'run', rawObjective, '--room-auto-run', '--owner', 'mission-lead', '--json',
    ], { cwd: dir });
    assert.equal(res.status, 0, res.stderr || res.stdout);

    const payload = JSON.parse(res.stdout);
    assert.equal(payload.mission.objective, rawObjective);
    assert.equal(payload.mission.mission_run_preflight.shaping_rejected, true);
    assert.match(payload.mission.mission_run_preflight.shaping_rejected_reason, /magic wand should work on blocks not just apps/);
    assert.match(payload.mission.mission_run_preflight.shaping_rejected_reason, /065b3d7e/);
    assert.equal(payload.mission.mission_run_preflight.selected_target, null);
  } finally {
    cleanupTempDir(dir);
  }
});

test('mission run keeps shaping when the selected wish shares a significant token', () => {
  const dir = makeTempDir();
  try {
    fs.mkdirSync(path.join(dir, 'atris'), { recursive: true });
    fs.mkdirSync(path.join(dir, '.atris', 'state'), { recursive: true });
    const wishTitle = 'activation preflight should produce a receipt';
    fs.writeFileSync(path.join(dir, '.atris', 'state', 'wishes.jsonl'), `${JSON.stringify({
      id: 'shared99',
      text: wishTitle,
      status: 'needs_input',
      questions: ['Which receipt format?'],
    })}\n`, 'utf8');

    const rawObjective = 'activation readiness receipt schema EXECUTE';
    const res = runCli([
      'mission', 'run', rawObjective, '--room-auto-run', '--owner', 'mission-lead', '--json',
    ], { cwd: dir });
    assert.equal(res.status, 0, res.stderr || res.stdout);

    const payload = JSON.parse(res.stdout);
    assert.equal(payload.mission.objective, wishTitle);
    assert.equal(payload.mission.mission_run_preflight.shaping_rejected, undefined);
    assert.equal(payload.mission.mission_run_preflight.selected_target.ref, 'shared99');
  } finally {
    cleanupTempDir(dir);
  }
});

test('mission room names next-mission decisions instead of recycling prior mission words', () => {
  const dir = makeTempDir();
  try {
    fs.mkdirSync(path.join(dir, 'atris'), { recursive: true });
    const memberDir = path.join(dir, 'atris', 'team', 'mission-lead');
    fs.mkdirSync(path.join(memberDir, 'logs'), { recursive: true });
    fs.writeFileSync(path.join(memberDir, 'MEMBER.md'), '# Mission Lead\n\nOwns Mission Room loops.\n', 'utf8');
    fs.writeFileSync(path.join(memberDir, 'MISSION.md'), '# Mission\n\nTurn messy intent into proof-backed missions.\n', 'utf8');
    fs.writeFileSync(path.join(memberDir, 'now.md'), '# Now\n\nMission Room context slice.\n', 'utf8');

    const input = 'We are using Atris Mission Room live right now. Keshav wants to decide the next useful mission after the cash-proof Mission Room. The immediate decision should be what mission to start next tonight.';
    const res = runCli(['mission', 'room', input, '--owner', 'mission-lead', '--json'], { cwd: dir });
    assert.equal(res.status, 0, res.stderr || res.stdout);

    const payload = JSON.parse(res.stdout);
    assert.equal(payload.room.name, 'Decide Next Useful Mission Room');
    assert.notEqual(payload.room.name, 'Ship Cash Proof Mission Room');
    assert.match(payload.room.approval_packet.approve_question, /Decide Next Useful Mission Room/);
    assert.match(payload.room.proactive_next_mission.objective, /Decide Next Useful Mission Room/);
    assert.match(payload.receipt_path, /decide-next-useful-mission-room/);
  } finally {
    cleanupTempDir(dir);
  }
});

test('mission room names messy input goal-chain runs specifically', () => {
  const dir = makeTempDir();
  try {
    fs.mkdirSync(path.join(dir, 'atris'), { recursive: true });
    const memberDir = path.join(dir, 'atris', 'team', 'mission-lead');
    fs.mkdirSync(path.join(memberDir, 'logs'), { recursive: true });
    fs.writeFileSync(path.join(memberDir, 'MEMBER.md'), '# Mission Lead\n\nOwns Mission Room loops.\n', 'utf8');
    fs.writeFileSync(path.join(memberDir, 'MISSION.md'), '# Mission\n\nTurn messy intent into proof-backed missions.\n', 'utf8');
    fs.writeFileSync(path.join(memberDir, 'now.md'), '# Now\n\nMission Room context slice.\n', 'utf8');

    const input = 'messy shower test: user gives messy input and Atris must turn it into the right mission input, choose the right member, set a visible goal, think bottleneck-first, create tasks if needed, and land a specific finish-line plan';
    const res = runCli(['mission', 'room', input, '--owner', 'mission-lead', '--json'], { cwd: dir });
    assert.equal(res.status, 0, res.stderr || res.stdout);

    const payload = JSON.parse(res.stdout);
    assert.equal(payload.room.name, 'Messy Input Goal Chain Mission Room');
    assert.match(payload.room.approval_packet.approve_question, /Messy Input Goal Chain Mission Room/);
    assert.match(payload.room.proactive_next_mission.objective, /Messy Input Goal Chain Mission Room/);
    assert.match(payload.receipt_path, /messy-input-goal-chain-mission-room/);
  } finally {
    cleanupTempDir(dir);
  }
});

test('mission prune-runs previews and deletes only old unreferenced run clutter', () => {
  const dir = makeTempDir();
  try {
    const runsDir = path.join(dir, 'atris', 'runs');
    const stateDir = path.join(dir, '.atris', 'state');
    fs.mkdirSync(runsDir, { recursive: true });
    fs.mkdirSync(stateDir, { recursive: true });

    const oldUnreferenced = path.join(runsDir, 'old-unreferenced.json');
    const oldText = path.join(runsDir, 'old-note.txt');
    const oldReferenced = path.join(runsDir, 'old-referenced.json');
    const recent = path.join(runsDir, 'recent.json');
    fs.writeFileSync(oldUnreferenced, JSON.stringify({
      schema: 'atris.mission_receipt.v1',
      mission_id: 'old',
      objective: 'old clutter',
      result: { kind: 'mission_tick', tick: { summary: 'old clutter summary' } },
    }), 'utf8');
    fs.writeFileSync(oldText, 'temporary note', 'utf8');
    fs.writeFileSync(oldReferenced, JSON.stringify({
      schema: 'atris.mission_receipt.v1',
      mission_id: 'referenced',
      objective: 'referenced proof',
      result: { passed: true },
    }), 'utf8');
    fs.writeFileSync(recent, JSON.stringify({ schema: 'atris.mission_receipt.v1', mission_id: 'recent' }), 'utf8');
    const oldDate = new Date('2026-01-01T00:00:00.000Z');
    fs.utimesSync(oldUnreferenced, oldDate, oldDate);
    fs.utimesSync(oldText, oldDate, oldDate);
    fs.utimesSync(oldReferenced, oldDate, oldDate);
    fs.writeFileSync(path.join(stateDir, 'missions.jsonl'), JSON.stringify({
      id: 'mission-referenced',
      receipt_path: 'atris/runs/old-referenced.json',
    }) + '\n', 'utf8');

    const preview = runCli(['mission', 'prune-runs', '--days', '1', '--keep-newest', '1', '--json'], { cwd: dir });
    assert.equal(preview.status, 0, preview.stderr || preview.stdout);
    const previewPayload = JSON.parse(preview.stdout);
    assert.equal(previewPayload.applied, false);
    assert.equal(previewPayload.prune_count, 2);
    assert(previewPayload.candidates.some((entry) => entry.path === 'atris/runs/old-unreferenced.json'));
    assert(previewPayload.candidates.some((entry) => entry.path === 'atris/runs/old-note.txt'));
    assert.equal(fs.existsSync(oldUnreferenced), true);

    const applied = runCli(['mission', 'prune-runs', '--days', '1', '--keep-newest', '1', '--apply', '--json'], { cwd: dir });
    assert.equal(applied.status, 0, applied.stderr || applied.stdout);
    const payload = JSON.parse(applied.stdout);
    assert.equal(payload.applied, true);
    assert.equal(payload.deleted_count, 2);
    assert.match(payload.manifest_path, /^atris\/runs\/_archive\/prune-/);
    assert.equal(fs.existsSync(oldUnreferenced), false);
    assert.equal(fs.existsSync(oldText), false);
    assert.equal(fs.existsSync(oldReferenced), true);
    assert.equal(fs.existsSync(recent), true);
    const manifest = JSON.parse(fs.readFileSync(path.join(dir, payload.manifest_path), 'utf8'));
    assert.equal(manifest.schema, 'atris.runs_prune_manifest.v1');
    assert.equal(manifest.pruned_count, 2);
    assert(manifest.entries.some((entry) => entry.compact?.objective === 'old clutter'));
  } finally {
    cleanupTempDir(dir);
  }
});

test('mission run preserves native goal ack block behind --manual-ack', () => {
  const dir = makeTempDir();
  try {
    fs.mkdirSync(path.join(dir, 'atris'), { recursive: true });

    const run = runCli(['mission', 'run', 'handshake test', '--no-preflight', '--json'], { cwd: dir });
    assert.equal(run.status, 0, run.stderr || run.stdout);
    const started = JSON.parse(run.stdout);
    const id = started.mission.id;

    const blockedTick = runCli(['mission', 'tick', id, '--summary', 'work before ack', '--json'], { cwd: dir });
    assert.equal(blockedTick.status, 2, blockedTick.stderr || blockedTick.stdout);
    const blockedTickPayload = JSON.parse(blockedTick.stdout);
    assert.equal(blockedTickPayload.ok, false);
    assert.equal(blockedTickPayload.code, 'native_goal_not_started');
    assert.equal(blockedTickPayload.native_goal_action.tool, 'create_goal');
    assert.match(blockedTickPayload.next_action, /mission goal ack/);

    const blockedRun = runCli(['mission', 'run', id, '--json', '--no-claude', '--manual-ack'], { cwd: dir });
    assert.equal(blockedRun.status, 2, blockedRun.stderr || blockedRun.stdout);
    assert.equal(JSON.parse(blockedRun.stdout).code, 'native_goal_not_started');

    const ack = runCli([
      'mission',
      'goal',
      'ack',
      id,
      '--runtime',
      'codex',
      '--status',
      'active',
      '--objective',
      'handshake test',
      '--json',
    ], { cwd: dir });
    assert.equal(ack.status, 0, ack.stderr || ack.stdout);
    const ackPayload = JSON.parse(ack.stdout);
    assert.equal(ackPayload.action, 'native_goal_acknowledged');
    assert.equal(ackPayload.native_goal_ack.status, 'active');
    assert.equal(ackPayload.codex_goal_state.goal.visible_goal.status, 'active');
    assert.equal(ackPayload.codex_goal_state.goal.requires_native_goal_start, false);

    const tick = runCli(['mission', 'tick', id, '--summary', 'work after ack', '--json'], { cwd: dir });
    assert.equal(tick.status, 0, tick.stderr || tick.stdout);
    assert.equal(JSON.parse(tick.stdout).action, 'mission_tick');
  } finally {
    cleanupTempDir(dir);
  }
});

test('mission goal recovers a matching usage-limited native goal without duplicate create', () => {
  const dir = makeTempDir();
  try {
    fs.mkdirSync(path.join(dir, 'atris'), { recursive: true });

    const run = runCli(['mission', 'run', 'usage limited recovery', '--no-preflight', '--json'], { cwd: dir });
    assert.equal(run.status, 0, run.stderr || run.stdout);
    const mission = JSON.parse(run.stdout).mission;

    const goal = runCli([
      'mission',
      'goal',
      '--native-goal-status',
      'usageLimited',
      '--native-goal-objective',
      mission.objective,
      '--json',
    ], { cwd: dir });
    assert.equal(goal.status, 0, goal.stderr || goal.stdout);
    const payload = JSON.parse(goal.stdout);
    assert.equal(payload.action, 'codex_goal_candidate');
    assert.equal(payload.goal.mission_id, mission.id);
    assert.equal(payload.goal.runtime_goal_state.status, 'usage_limited');
    assert.equal(payload.requires_native_goal_start, false);
    assert.equal(payload.requires_native_goal_recovery, true);
    assert.equal(payload.native_goal_action, null);
    assert.equal(payload.native_goal_recovery.commands.ack_current_goal, `atris mission goal ack ${mission.id} --runtime codex --status active --objective 'usage limited recovery' --json`);
    assert.match(payload.goal.next_command, /do not call create_goal/);
    assert.match(payload.goal.next_command, /hand off to a fresh agent/);
    assert.doesNotMatch(payload.goal.next_command, /Call native Codex create_goal/);

    const status = fs.readFileSync(path.join(dir, 'atris', 'status', 'codex-goal.md'), 'utf8');
    assert.match(status, /visible goal: needs_ack_recovery/);
    assert.match(status, /visible goal ack recovery:/);
    assert.match(status, /usage-limited handoff:/);
    assert.doesNotMatch(status, /visible goal create:/);
  } finally {
    cleanupTempDir(dir);
  }
});

test('mission tick prints usage-limited recovery instead of native goal create', () => {
  const dir = makeTempDir();
  try {
    fs.mkdirSync(path.join(dir, 'atris'), { recursive: true });

    const run = runCli(['mission', 'run', 'tick usage limited recovery', '--no-preflight', '--json'], { cwd: dir });
    assert.equal(run.status, 0, run.stderr || run.stdout);
    const mission = JSON.parse(run.stdout).mission;

    const tick = runCli([
      'mission',
      'tick',
      mission.id,
      '--native-goal-status',
      'usageLimited',
      '--native-goal-objective',
      mission.objective,
      '--summary',
      'work while goal is limited',
      '--json',
    ], { cwd: dir });
    assert.equal(tick.status, 2, tick.stderr || tick.stdout);
    const payload = JSON.parse(tick.stdout);
    assert.equal(payload.code, 'native_goal_recovery_required');
    assert.equal(payload.requires_native_goal_start, false);
    assert.equal(payload.requires_native_goal_recovery, true);
    assert.equal(payload.native_goal_action, null);
    assert.match(payload.next_action, /do not call create_goal/);
    assert.match(payload.next_action, /mission goal ack/);
    assert.match(payload.native_goal_recovery.commands.handoff_to_fresh_agent, /atris mission status/);
    assert.doesNotMatch(payload.next_action, /Call native Codex create_goal/);
  } finally {
    cleanupTempDir(dir);
  }
});

test('mission ack attach preserves state when commands race', async () => {
  const dir = makeTempDir();
  try {
    fs.mkdirSync(path.join(dir, 'atris'), { recursive: true });

    const objective = 'ack attach race mission';
    const started = runCli([
      'mission',
      'start',
      '--no-verify',
      objective,
      '--owner',
      'mission-lead',
      '--runner',
      'codex_goal',
      '--verify',
      'node -e "process.exit(0)"',
      '--json',
    ], { cwd: dir });
    assert.equal(started.status, 0, started.stderr || started.stdout);
    const mission = JSON.parse(started.stdout).mission;

    const [ack, attach] = await Promise.all([
      runCliAsync([
        'mission',
        'goal',
        'ack',
        mission.id,
        '--runtime',
        'codex',
        '--status',
        'active',
        '--objective',
        objective,
        '--json',
      ], { cwd: dir }),
      runCliAsync(['mission', 'attach-task', mission.id, '--json'], { cwd: dir }),
    ]);
    assert.equal(ack.status, 0, ack.stderr || ack.stdout);
    assert.equal(attach.status, 0, attach.stderr || attach.stdout);

    const status = runCli(['mission', 'status', mission.id, '--json'], { cwd: dir });
    assert.equal(status.status, 0, status.stderr || status.stdout);
    const saved = JSON.parse(status.stdout).missions[0];
    assert.equal(saved.native_goal_ack.status, 'active');
    assert.equal(saved.native_goal_ack.objective, objective);
    assert.equal(saved.task_spine.has_task, true);
    assert.equal(saved.task_spine.task_ref, saved.xp_task.ref);

    const goal = runCli(['mission', 'goal', '--json'], { cwd: dir });
    assert.equal(goal.status, 0, goal.stderr || goal.stdout);
    const goalPayload = JSON.parse(goal.stdout);
    assert.equal(goalPayload.goal.visible_goal.status, 'active');
    assert.equal(goalPayload.goal.task_spine.has_task, true);
    assert.equal(goalPayload.goal.next_command, 'atris mission run --due --max-ticks 1 --complete-on-pass');
  } finally {
    cleanupTempDir(dir);
  }
});

test('mission run with overnight self-improve objective configures a heartbeat-shaped mission', () => {
  const dir = makeTempDir();
  try {
    fs.mkdirSync(path.join(dir, 'atris'), { recursive: true });

    const rawObjective = 'work overnight and see where we can self improve. goal after goal nonstop 6 hours';
    const run = runCli([
      'mission',
      'run',
      rawObjective,
      '--json',
    ], { cwd: dir });
    assert.equal(run.status, 0, run.stderr || run.stdout);

    const payload = JSON.parse(run.stdout);
    assert.equal(payload.ok, true);
    assert.equal(payload.action, 'mission_run_started');
    assert.equal(payload.mission.owner, 'auto-improver');
    assert.equal(payload.mission.cadence, '13m');
    assert.equal(payload.mission.always_on, true);
    assert.equal(payload.mission.verifier, 'git diff --check');
    assert.equal(payload.mission.overnight_loop.requested_hours, 6);
    assert.equal(payload.mission.overnight_loop.cadence, '13m');
    assert.match(payload.mission.overnight_loop.install_command, /--hours 6/);
    assert.match(payload.mission.stop_condition, /run for 6 hours/);
    assert.equal(payload.mission.raw_objective, rawObjective);
    assert.equal(payload.mission.mission_run_preflight.raw_objective, rawObjective);
    assert.equal(payload.mission.objective, rawObjective);
    assert.equal(payload.codex_goal_state.goal.objective, payload.mission.mission_run_preflight.visible_goal_objective);
    assert.equal(payload.mission.xp_task.ref, payload.codex_goal_state.goal.task_spine.task_ref);
    assert.equal(fs.existsSync(path.join(dir, payload.mission.mission_run_preflight.room_receipt_path)), true);
  } finally {
    cleanupTempDir(dir);
  }
});

test('mission run treats plain time as a finish-early budget by default', () => {
  const dir = makeTempDir();
  try {
    fs.mkdirSync(path.join(dir, 'atris'), { recursive: true });

    const run = runCli([
      'mission',
      'run',
      'fix the hvac dispatch handoff in 20 minutes',
      '--json',
    ], { cwd: dir });
    assert.equal(run.status, 0, run.stderr || run.stdout);

    const payload = JSON.parse(run.stdout);
    assert.equal(payload.action, 'mission_run_started');
    assert.equal(payload.budget_contract.policy, 'stop_when_done');
    assert.equal(payload.budget_contract.requested_seconds, 1200);
    assert.equal(payload.budget_contract.plain_language, 'Finish early if solved.');
    assert.equal(payload.mission.max_wall_seconds, 1200);
    assert.match(payload.mission.stop_condition, /run for 20 minutes, or stop early when proof is strong enough/);
  } finally {
    cleanupTempDir(dir);
  }
});

test('mission run treats hyphenated time as a real long-run budget', () => {
  const dir = makeTempDir();
  try {
    fs.mkdirSync(path.join(dir, 'atris'), { recursive: true });

    const run = runCli([
      'mission',
      'run',
      'make mission run work for 5-hour long missions',
      '--json',
    ], { cwd: dir });
    assert.equal(run.status, 0, run.stderr || run.stdout);

    const payload = JSON.parse(run.stdout);
    assert.equal(payload.action, 'mission_run_started');
    assert.equal(payload.budget_contract.policy, 'spend_full_budget');
    assert.equal(payload.budget_contract.requested_seconds, 18000);
    assert.equal(payload.budget_contract.budget_label, '5 hours');
    assert.equal(payload.budget_contract.plain_language, 'Use the whole time.');
    assert.equal(payload.mission.max_wall_seconds, 18000);
    assert.match(payload.mission.stop_condition, /run for 5 hours; use the whole time unless blocked or unsafe/);
    assert.match(payload.budget_contract.stop_rule, /keep picking the next useful move until time is up/);
  } finally {
    cleanupTempDir(dir);
  }
});

test('mission run treats spend-duration roadmap work as full-budget thinking time', () => {
  const dir = makeTempDir();
  try {
    fs.mkdirSync(path.join(dir, 'atris'), { recursive: true });

    const run = runCli([
      'mission',
      'run',
      'Spend 2 hours building the invincible Atris roadmap from the actual software we have created',
      '--json',
    ], { cwd: dir });
    assert.equal(run.status, 0, run.stderr || run.stdout);

    const payload = JSON.parse(run.stdout);
    assert.equal(payload.action, 'mission_run_started');
    assert.equal(payload.budget_contract.policy, 'spend_full_budget');
    assert.equal(payload.budget_contract.requested_seconds, 7200);
    assert.equal(payload.budget_contract.budget_label, '2 hours');
    assert.equal(payload.budget_contract.plain_language, 'Use the whole time.');
    assert.match(payload.budget_contract.stop_rule, /keep picking the next useful move until time is up/);
    assert.match(payload.mission.stop_condition, /run for 2 hours; use the whole time unless blocked or unsafe/);
  } finally {
    cleanupTempDir(dir);
  }
});

test('mission run lets stop-when-done override explicit spend-duration work', () => {
  const dir = makeTempDir();
  try {
    fs.mkdirSync(path.join(dir, 'atris'), { recursive: true });

    const run = runCli([
      'mission',
      'run',
      'Spend 2 hours cleaning one flaky smoke test',
      '--stop-when-done',
      '--json',
    ], { cwd: dir });
    assert.equal(run.status, 0, run.stderr || run.stdout);

    const payload = JSON.parse(run.stdout);
    assert.equal(payload.action, 'mission_run_started');
    assert.equal(payload.budget_contract.policy, 'stop_when_done');
    assert.equal(payload.budget_contract.requested_seconds, 7200);
    assert.equal(payload.budget_contract.plain_language, 'Finish early if solved.');
    assert.match(payload.mission.stop_condition, /run for 2 hours, or stop early when proof is strong enough/);
  } finally {
    cleanupTempDir(dir);
  }
});

test('mission run supports explicit whole-budget mode without manager jargon', () => {
  const dir = makeTempDir();
  try {
    fs.mkdirSync(path.join(dir, 'atris'), { recursive: true });

    const run = runCli([
      'mission',
      'run',
      'fix the hvac dispatch handoff; use the whole 20 minutes',
      '--json',
    ], { cwd: dir });
    assert.equal(run.status, 0, run.stderr || run.stdout);

    const payload = JSON.parse(run.stdout);
    assert.equal(payload.budget_contract.policy, 'spend_full_budget');
    assert.equal(payload.budget_contract.requested_seconds, 1200);
    assert.equal(payload.budget_contract.plain_language, 'Use the whole time.');
    assert.match(payload.mission.stop_condition, /run for 20 minutes; use the whole time unless blocked or unsafe/);
    assert.match(payload.budget_contract.stop_rule, /keep picking the next useful move until time is up/);
  } finally {
    cleanupTempDir(dir);
  }
});

test('mission run can plan and advance a validated child-goal chain', () => {
  const dir = makeTempDir();
  try {
    fs.mkdirSync(path.join(dir, 'atris'), { recursive: true });
    const run = runCli([
      'mission',
      'run',
      'show me 3 or 4 goals done towards a novel mission that is validated and understandable',
      '--no-preflight',
      '--owner',
      'auto-improver',
      '--json',
    ], { cwd: dir });
    assert.equal(run.status, 0, run.stderr || run.stdout);
    const payload = JSON.parse(run.stdout);
    const mission = payload.mission;

    assert.equal(mission.goal_chain.schema, 'atris.mission_goal_chain.v1');
    assert.equal(mission.goal_chain.target_count, 4);
    assert.equal(mission.goal_chain.done_count, 0);
    assert.equal(mission.goal_chain.goals.length, 4);
    assert.match(mission.goal_chain.pause_rule, /Pause when the chain has proof/);

    const statusBefore = runCli(['mission', 'status', mission.id], { cwd: dir });
    assert.equal(statusBefore.status, 0, statusBefore.stderr || statusBefore.stdout);
    assert.match(statusBefore.stdout, /goal chain: 0\/4 done/);

    ackNativeCodexGoal(dir, mission);
    let latest = mission;
    for (let index = 1; index <= 4; index += 1) {
      const tickArgs = [
        'mission',
        'tick',
        mission.id,
        '--summary',
        `goal ${index}: proof recorded for child goal ${index}`,
        '--json',
      ];
      if (index === 3) tickArgs.splice(6, 0, '--verify', 'node -e "process.exit(0)"');
      const tick = runCli(tickArgs, { cwd: dir });
      assert.equal(tick.status, 0, tick.stderr || tick.stdout);
      const tickPayload = JSON.parse(tick.stdout);
      latest = tickPayload.mission;
      assert.equal(latest.goal_chain.done_count, index);
      assert.equal(latest.goal_chain.goals[index - 1].status, 'done');
      if (index === 3) {
        assert.equal(tickPayload.verifier_result.passed, true);
        assert.equal(latest.status, 'running');
        assert.match(latest.next_action, /continue child goal 4/);
      }
    }

    assert.equal(latest.status, 'ready');
    assert.equal(latest.goal_chain.status, 'validated');
    assert.equal(latest.goal_chain.pause_ready, true);
    assert.match(latest.next_action, /mission feels good/);

    const status = runCli(['mission', 'status', mission.id], { cwd: dir });
    assert.equal(status.status, 0, status.stderr || status.stdout);
    assert.match(status.stdout, /goal chain: 4\/4 done/);
    assert.match(status.stdout, /\[x\] 4\. Explain the pause or next goal/);
  } finally {
    cleanupTempDir(dir);
  }
});

test('mission run recognizes set-accomplish-next wording as a child-goal chain', () => {
  const dir = makeTempDir();
  try {
    fs.mkdirSync(path.join(dir, 'atris'), { recursive: true });
    const rawObjective = 'investigate codebase for 10 minutes; set a goal, accomplish it, then synthesize findings into the next useful goal';
    const run = runCli([
      'mission',
      'run',
      rawObjective,
      '--no-preflight',
      '--owner',
      'architect',
      '--json',
    ], { cwd: dir });
    assert.equal(run.status, 0, run.stderr || run.stdout);
    const payload = JSON.parse(run.stdout);

    assert.equal(payload.mission.goal_chain.schema, 'atris.mission_goal_chain.v1');
    assert.equal(payload.mission.goal_chain.target_count, 4);
    assert.match(payload.mission.goal_chain.plain_language, /several small goals/);
    assert.match(payload.mission.next_action, /continue child goal 1/);
  } finally {
    cleanupTempDir(dir);
  }
});

test('mission run accepts one-word fuzzy intent as a new mission', () => {
  const dir = makeTempDir();
  try {
    fs.mkdirSync(path.join(dir, 'atris'), { recursive: true });

    const run = runCli(['mission', 'run', 'improve', '--no-preflight', '--json'], { cwd: dir });
    assert.equal(run.status, 0, run.stderr || run.stdout);
    const payload = JSON.parse(run.stdout);
    assert.equal(payload.action, 'mission_run_started');
    assert.equal(payload.mission.objective, 'improve');
    assert.equal(payload.mission.runner, 'codex_goal');
    assert.equal(payload.codex_goal_state.goal.objective, 'improve');
  } finally {
    cleanupTempDir(dir);
  }
});

test('mission run with atris2 runner writes Atris-owned goal state without Codex ack', () => {
  const dir = makeTempDir();
  try {
    fs.mkdirSync(path.join(dir, 'atris'), { recursive: true });

    const run = runCli(['mission', 'run', 'ax fast visible goal', '--runner', 'atris2', '--no-preflight', '--json'], { cwd: dir });
    assert.equal(run.status, 0, run.stderr || run.stdout);
    const payload = JSON.parse(run.stdout);
    assert.equal(payload.action, 'mission_run_started');
    assert.equal(payload.mission.runner, 'atris2');
    assert.equal(payload.mission.model, 'atris:fast');
    assert.equal(payload.requires_native_goal_start, false);
    assert.equal(payload.native_goal_action, null);
    assert.equal(payload.codex_goal_state, null);
    assert.equal(payload.atris_goal_state.action, 'atris_goal_candidate');
    assert.equal(payload.atris_goal_state.goal.objective, 'ax fast visible goal');
    assert.equal(payload.atris_goal_state.goal.runner, 'atris2');
    assert.equal(payload.atris_goal_state.goal.visible_goal.status, 'active');
    assert.equal(payload.atris_goal_state.goal.requires_native_goal_start, false);
    assert.equal(payload.atris_goal_state.goal.atris_tool_contract.blocked_without_platform_goal_write, false);
    assert.equal(fs.existsSync(path.join(dir, '.atris', 'state', 'atris_goal.json')), true);
    assert.equal(fs.existsSync(path.join(dir, 'atris', 'status', 'atris-goal.md')), true);

    const atrisGoal = runCli(['mission', 'goal', '--runtime', 'atris', '--json'], { cwd: dir });
    assert.equal(atrisGoal.status, 0, atrisGoal.stderr || atrisGoal.stdout);
    const atrisGoalPayload = JSON.parse(atrisGoal.stdout);
    assert.equal(atrisGoalPayload.action, 'atris_goal_candidate');
    assert.equal(atrisGoalPayload.goal.mission_id, payload.mission.id);
    assert.equal(atrisGoalPayload.goal.objective, 'ax fast visible goal');
    assert.equal(atrisGoalPayload.requires_native_goal_start, false);

    const codexGoal = runCli(['mission', 'goal', '--json'], { cwd: dir });
    assert.equal(codexGoal.status, 0, codexGoal.stderr || codexGoal.stdout);
    assert.equal(JSON.parse(codexGoal.stdout).action, 'no_goal_candidate');
  } finally {
    cleanupTempDir(dir);
  }
});

test('mission objective shorthand starts a visible-goal mission', () => {
  const dir = makeTempDir();
  try {
    fs.mkdirSync(path.join(dir, 'atris'), { recursive: true });

    const run = runCli(['mission', 'fix', 'the', 'issue', '--no-preflight', '--json'], { cwd: dir });
    assert.equal(run.status, 0, run.stderr || run.stdout);
    const payload = JSON.parse(run.stdout);
    assert.equal(payload.action, 'mission_run_started');
    assert.equal(payload.mission.objective, 'fix the issue');
    assert.equal(payload.mission.runner, 'codex_goal');
    assert.equal(payload.codex_goal_state.goal.objective, 'fix the issue');
    assert.equal(
      payload.codex_goal_state.goal.visible_goal.operations.refresh_on_phase_change,
      'atris mission goal --json before continuing changed work',
    );
    assert.match(payload.codex_goal_state.goal.codex_tool_contract.phase_change_refresh, /active objective still matches/);
  } finally {
    cleanupTempDir(dir);
  }
});

test('remote-computer mission run preserves the local mission spine contract', () => {
  const dir = makeTempDir();
  try {
    fs.mkdirSync(path.join(dir, 'atris'), { recursive: true });
    fs.mkdirSync(path.join(dir, '.atris'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.atris', 'business.json'), JSON.stringify({
      business_id: 'biz-remote-parity',
      workspace_id: 'ws-remote-parity',
      slug: 'remote-parity',
    }), 'utf8');

    const local = runCli([
      'mission',
      'run',
      'mission parity acceptance',
      '--no-preflight',
      '--owner',
      'mission-lead',
      '--runner',
      'codex_goal',
      '--verify',
      'node -e "process.exit(0)"',
      '--json',
    ], { cwd: dir });
    assert.equal(local.status, 0, local.stderr || local.stdout);
    const localPayload = JSON.parse(local.stdout);

    const remote = runCli([
      'mission',
      'run',
      'mission parity acceptance remote',
      '--no-preflight',
      '--owner',
      'mission-lead',
      '--runner',
      'atris2',
      '--verify',
      'node -e "process.exit(0)"',
      '--json',
    ], { cwd: dir });
    assert.equal(remote.status, 0, remote.stderr || remote.stdout);
    const remotePayload = JSON.parse(remote.stdout);

    assert.equal(localPayload.action, 'mission_run_started');
    assert.equal(remotePayload.action, 'mission_run_started');
    assert.equal(localPayload.mission.owner, remotePayload.mission.owner);
    assert.equal(localPayload.mission.lane, remotePayload.mission.lane);
    assert.equal(localPayload.mission.verifier, remotePayload.mission.verifier);
    assert.equal(remotePayload.mission.business_id, 'biz-remote-parity');
    assert.equal(remotePayload.mission.workspace_id, 'ws-remote-parity');
    assert.equal(remotePayload.mission.model, 'atris:fast');

    const localGoal = localPayload.codex_goal_state.goal;
    const remoteGoal = remotePayload.atris_goal_state.goal;
    assert.equal(localGoal.visible_goal.source, 'atris_mission');
    assert.equal(remoteGoal.visible_goal.source, 'atris_mission');
    assert.equal(localGoal.task_spine.schema, 'atris.mission_task_spine.v1');
    assert.equal(remoteGoal.task_spine.schema, 'atris.mission_task_spine.v1');
    assert.equal(localGoal.task_spine.owner, remoteGoal.task_spine.owner);
    assert.equal(localGoal.task_spine.lane, remoteGoal.task_spine.lane);
    assert.equal(localGoal.task_spine.has_task, false);
    assert.equal(remoteGoal.task_spine.has_task, false);
    assert.match(localGoal.task_spine.ensure_task_command, /atris mission attach-task/);
    assert.match(remoteGoal.task_spine.ensure_task_command, /atris mission attach-task/);
    assert.equal(localPayload.requires_native_goal_start, true);
    assert.equal(remotePayload.requires_native_goal_start, false);
    assert.equal(remoteGoal.atris_tool_contract.blocked_without_platform_goal_write, false);
  } finally {
    cleanupTempDir(dir);
  }
});

test('mission run --help prints help instead of starting a mission', () => {
  const dir = makeTempDir();
  try {
    fs.mkdirSync(path.join(dir, 'atris'), { recursive: true });

    const run = runCli(['mission', 'run', '--help'], { cwd: dir });
    assert.equal(run.status, 0, run.stderr || run.stdout);
    assert.equal(run.stderr, '');
    assert.match(run.stdout, /atris mission run/);
    assert.equal(fs.existsSync(path.join(dir, '.atris', 'state', 'missions.jsonl')), false);
  } finally {
    cleanupTempDir(dir);
  }
});

test('mission start --help prints help instead of starting a mission', () => {
  const dir = makeTempDir();
  try {
    fs.mkdirSync(path.join(dir, 'atris'), { recursive: true });

    const run = runCli(['mission', 'start', '--help'], { cwd: dir });
    assert.equal(run.status, 0, run.stderr || run.stdout);
    assert.equal(run.stderr, '');
    assert.match(run.stdout, /Usage: atris mission start/);
    assert.equal(fs.existsSync(path.join(dir, '.atris', 'state', 'missions.jsonl')), false);
  } finally {
    cleanupTempDir(dir);
  }
});

test('mission start help prints help instead of starting a mission', () => {
  const dir = makeTempDir();
  try {
    fs.mkdirSync(path.join(dir, 'atris'), { recursive: true });

    const run = runCli(['mission', 'start', 'help'], { cwd: dir });
    assert.equal(run.status, 0, run.stderr || run.stdout);
    assert.equal(run.stderr, '');
    assert.match(run.stdout, /Usage: atris mission start/);
    assert.equal(fs.existsSync(path.join(dir, '.atris', 'state', 'missions.jsonl')), false);
  } finally {
    cleanupTempDir(dir);
  }
});

test('mission start ignores literal ellipsis placeholders when reusing active twins', () => {
  const dir = makeTempDir();
  try {
    fs.mkdirSync(path.join(dir, 'atris', 'team', 'onboarding'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'atris', 'team', 'onboarding', 'MEMBER.md'), '# Onboarding\n', 'utf8');
    const objective = 'Golden path: zero-knowledge onboarding walk';
    const first = runCli(['mission', 'start', '--no-verify', objective, '--owner', 'onboarding', '--json'], { cwd: dir });
    assert.equal(first.status, 0, first.stderr || first.stdout);
    const firstPayload = JSON.parse(first.stdout);

    const second = runCli(['mission', 'start', '--no-verify', objective, '--owner', 'onboarding', '...', '--json'], { cwd: dir });
    assert.equal(second.status, 0, second.stderr || second.stdout);
    const secondPayload = JSON.parse(second.stdout);
    assert.equal(secondPayload.action, 'mission_reused');
    assert.equal(secondPayload.mission.id, firstPayload.mission.id);

    const missionRows = fs.readFileSync(path.join(dir, '.atris', 'state', 'missions.jsonl'), 'utf8')
      .trim()
      .split(/\r?\n/)
      .filter(Boolean);
    assert.equal(missionRows.length, 1);
  } finally {
    cleanupTempDir(dir);
  }
});

test('mission run accepts owner prefix before fuzzy intent', () => {
  const dir = makeTempDir();
  try {
    fs.mkdirSync(path.join(dir, 'atris', 'team', 'validator'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'atris', 'team', 'validator', 'MEMBER.md'), '# Validator\n', 'utf8');

    const run = runCli(['mission', 'run', 'validator', 'check proof', '--no-preflight', '--json'], { cwd: dir });
    assert.equal(run.status, 0, run.stderr || run.stdout);
    const payload = JSON.parse(run.stdout);
    assert.equal(payload.action, 'mission_run_started');
    assert.equal(payload.mission.objective, 'check proof');
    assert.equal(payload.mission.owner, 'validator');
    assert.equal(payload.mission.owner_resolution, 'explicit_member_owner');
  } finally {
    cleanupTempDir(dir);
  }
});

test('completed mission run seeds the next useful goal', () => {
  const dir = makeTempDir();
  try {
    fs.mkdirSync(path.join(dir, 'atris'), { recursive: true });

    const run = runCli([
      'mission',
      'run',
      'ship fuzzy intent',
      '--no-preflight',
      '--owner',
      'mission-lead',
      '--verify',
      'node -e "process.exit(0)"',
      '--json',
    ], { cwd: dir });
    assert.equal(run.status, 0, run.stderr || run.stdout);
    const started = JSON.parse(run.stdout);
    assert.equal(started.mission.started_from, 'mission_run_objective');
    assert.equal(started.mission.continue_on_complete, true);
    ackNativeCodexGoal(dir, started.mission);

    const tick = runCli(['mission', 'tick', started.mission.id, '--verify', '--complete-on-pass', '--json'], { cwd: dir });
    assert.equal(tick.status, 0, tick.stderr || tick.stdout);
    const payload = JSON.parse(tick.stdout);
    assert.equal(payload.mission.status, 'complete');
    assert.equal(payload.continuation_goal.inserted, true);
    assert.equal(payload.continuation_goal.mission.started_from, 'mission_run_continuation');
    assert.equal(payload.continuation_goal.mission.parent_mission_id, started.mission.id);
    assert.equal(
      payload.continuation_goal.mission.objective,
      'Decide and start the next useful mission after: ship fuzzy intent',
    );
    assert.equal(payload.codex_goal_state.action, 'codex_goal_candidate');
    assert.equal(payload.codex_goal_state.goal.mission_id, payload.continuation_goal.mission.id);
    assert.equal(payload.codex_goal_state.goal.objective, payload.continuation_goal.mission.objective);

    const goal = runCli(['mission', 'goal', '--json'], { cwd: dir });
    assert.equal(goal.status, 0, goal.stderr || goal.stdout);
    const goalPayload = JSON.parse(goal.stdout);
    assert.equal(goalPayload.action, 'codex_goal_candidate');
    assert.equal(goalPayload.goal.mission_id, payload.continuation_goal.mission.id);

    const next = runCli([
      'mission',
      'run',
      'make the next mission real',
      '--no-preflight',
      '--owner',
      'mission-lead',
      '--json',
    ], { cwd: dir });
    assert.equal(next.status, 0, next.stderr || next.stdout);
    const nextPayload = JSON.parse(next.stdout);
    assert.equal(nextPayload.mission.objective, 'make the next mission real');
    assert.equal(nextPayload.completed_continuation_goal.completed, true);
    assert.equal(nextPayload.completed_continuation_goal.mission.id, payload.continuation_goal.mission.id);
    assert.equal(nextPayload.completed_continuation_goal.mission.status, 'complete');
    assert.equal(nextPayload.completed_continuation_goal.mission.continued_by_mission_id, nextPayload.mission.id);
    assert.equal(nextPayload.codex_goal_state.goal.mission_id, nextPayload.mission.id);

    const continuationStatus = runCli(['mission', 'status', payload.continuation_goal.mission.id, '--json'], { cwd: dir });
    assert.equal(continuationStatus.status, 0, continuationStatus.stderr || continuationStatus.stdout);
    const continuationPayload = JSON.parse(continuationStatus.stdout);
    assert.equal(continuationPayload.missions[0].status, 'complete');
    assert.equal(continuationPayload.missions[0].continued_by_mission_id, nextPayload.mission.id);
  } finally {
    cleanupTempDir(dir);
  }
});

test('continuation mission chooses next mission instead of passing on inherited long-run verifier', () => {
  const dir = makeTempDir();
  try {
    fs.mkdirSync(path.join(dir, 'atris'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'atris', 'reports'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'atris', 'reports', '2099-01-01-proof.md'), [
      '# Proof',
      '',
      'Suggested target: make the concrete follow-up real.',
      '',
    ].join('\n'), 'utf8');
    appendMissionState(dir, {
      id: 'mission-choice-continuation',
      slug: 'mission-choice-continuation',
      objective: 'Decide and start the next useful mission after: work overnight and self improve goal after goal',
      status: 'planning',
      runner: 'codex_goal',
      verifier: '',
      started_from: 'mission_run_continuation',
      continuation_policy: 'choose_next_mission',
      parent_mission_id: 'mission-parent',
      parent_objective: 'work overnight and self improve goal after goal',
      native_goal_ack: {
        runtime: 'codex',
        status: 'active',
        objective: 'Decide and start the next useful mission after: work overnight and self improve goal after goal',
      },
      created_at: '2026-06-30T12:00:00.000Z',
      updated_at: '2026-06-30T12:00:00.000Z',
    });

    const status = runCli(['mission', 'status', 'mission-choice-continuation', '--json'], { cwd: dir });
    assert.equal(status.status, 0, status.stderr || status.stdout);
    const statusPayload = JSON.parse(status.stdout);
    assert.equal(statusPayload.missions[0].verifier, '');
    assert.equal(statusPayload.missions[0].effective_verifier, undefined);
    assert.equal(statusPayload.missions[0].next_action, 'next move');

    const due = runCli(['mission', 'run', '--due', '--no-claude', '--max-ticks', '1', '--complete-on-pass', '--json'], { cwd: dir });
    assert.equal(due.status, 0, due.stderr || due.stdout);
    assert.deepEqual(JSON.parse(due.stdout), {
      ok: true,
      action: 'run_skipped',
      reason: 'no_due_mission',
      mission: null,
    });

    const attached = runCli(['mission', 'attach-task', 'mission-choice-continuation', '--json'], { cwd: dir });
    assert.equal(attached.status, 0, attached.stderr || attached.stdout);
    const attachedPayload = JSON.parse(attached.stdout);
    assert.match(attachedPayload.mission.next_action, /atris mission run 'Make the concrete follow-up real' --owner mission-lead/);
    assert.doesNotMatch(attachedPayload.mission.next_action, /<next useful mission>/);

    const ack = ackNativeCodexGoal(dir, attachedPayload.mission);
    assert.equal(ack.codex_goal_state.goal.visible_goal.status, 'active');
    assert.match(ack.codex_goal_state.goal.next_command, /atris mission run 'Make the concrete follow-up real' --owner mission-lead/);
    assert.doesNotMatch(ack.codex_goal_state.goal.next_command, /<next useful mission>/);

    const next = runCli(['mission', 'run', 'Make the concrete follow-up real', '--owner', 'mission-lead', '--no-preflight', '--json'], { cwd: dir });
    assert.equal(next.status, 0, next.stderr || next.stdout);
    const nextPayload = JSON.parse(next.stdout);
    assert.equal(nextPayload.mission.objective, 'Make the concrete follow-up real');
    assert.equal(nextPayload.completed_continuation_goal.completed, true);
    assert.equal(nextPayload.completed_continuation_goal.mission.id, 'mission-choice-continuation');
    assert.equal(nextPayload.completed_continuation_goal.mission.continued_by_mission_id, nextPayload.mission.id);
  } finally {
    cleanupTempDir(dir);
  }
});

test('continuation mission includes member value preview before starting next mission', { skip: !hasNodeSqlite() && 'node:sqlite unavailable' }, () => {
  const dir = makeTempDir();
  try {
    fs.mkdirSync(path.join(dir, 'atris'), { recursive: true });
    writeMemberProfile(dir, 'researcher', 'Demo Reliability Owner');
    fs.writeFileSync(path.join(dir, 'ROADMAP.md'), [
      '# Roadmap',
      '',
      '## Open loop items',
      '',
      '- [ ] Ship ax connector turn isolation and Gmail receipt previews',
      '',
    ].join('\n'), 'utf8');
    appendMissionState(dir, {
      id: 'mission-choice-preview',
      slug: 'mission-choice-preview',
      owner: 'researcher',
      objective: 'Decide and start the next useful mission after: run awake loop with member taste',
      status: 'planning',
      runner: 'codex_goal',
      verifier: '',
      started_from: 'mission_run_continuation',
      continuation_policy: 'choose_next_mission',
      parent_mission_id: 'mission-parent',
      parent_objective: 'run awake loop with member taste',
      native_goal_ack: {
        runtime: 'codex',
        status: 'active',
        objective: 'Decide and start the next useful mission after: run awake loop with member taste',
      },
      created_at: '2026-06-30T12:00:00.000Z',
      updated_at: '2026-06-30T12:00:00.000Z',
    });

    const env = { ATRIS_TASKS_DB: path.join(dir, '.atris', 'tasks.db') };
    const attached = runCli(['mission', 'attach-task', 'mission-choice-preview', '--json'], { cwd: dir, env });
    assert.equal(attached.status, 0, attached.stderr || attached.stdout);
    const attachedPayload = JSON.parse(attached.stdout);
    assert.match(attachedPayload.mission.next_action, /atris mission run 'Ship ax connector turn isolation and Gmail receipt previews' --owner researcher/);
    assert.equal(attachedPayload.mission.next_action_preview.schema, 'atris.mission_value_preview.v1');
    assert.equal(attachedPayload.mission.next_action_preview.profile.id, 'usability_operator');
    assert.equal(attachedPayload.mission.next_action_preview.profile.role, 'Demo Reliability Owner');
    assert.match(attachedPayload.mission.next_action_preview.profile.role_reason, /optimize usability/);
    assert(attachedPayload.mission.next_action_preview.value_signals.some(signal => signal.id === 'usability'));
    assert.equal(
      attachedPayload.mission.next_action_preview.feynman.what,
      'Make ax safer with Gmail: keep each chat request separate, and show a clear preview or receipt before Gmail actions.',
    );
    assert.match(attachedPayload.mission.next_action_preview.feynman.why_now, /Member role says optimize usability/);
    assert.match(attachedPayload.mission.next_action_preview.feynman.why_now, /easier or faster/);
    assert.match(attachedPayload.mission.next_action_preview.feynman.validation, /before\/after receipt/);

    const ack = ackNativeCodexGoal(dir, attachedPayload.mission, env);
    assert.equal(ack.codex_goal_state.goal.next_action_preview.feynman.what, attachedPayload.mission.next_action_preview.feynman.what);

    const goal = runCli(['mission', 'goal', '--json'], { cwd: dir, env });
    assert.equal(goal.status, 0, goal.stderr || goal.stdout);
    const goalPayload = JSON.parse(goal.stdout);
    assert.equal(goalPayload.goal.next_action_preview.feynman.what, attachedPayload.mission.next_action_preview.feynman.what);

    const status = runCli(['mission', 'status', 'mission-choice-preview'], { cwd: dir, env });
    assert.equal(status.status, 0, status.stderr || status.stdout);
    assert.match(status.stdout, /preview: Make ax safer with Gmail/);
  } finally {
    cleanupTempDir(dir);
  }
});

test('member role taste filters cover technical and security preview rationale', { skip: !hasNodeSqlite() && 'node:sqlite unavailable' }, () => {
  const cases = [
    {
      slug: 'technical-owner',
      role: 'Technical Architect',
      title: 'Build compiler benchmark harness',
      profile: 'technical_homerun',
      signal: 'technical',
      reason: /chase validated technical homeruns/,
      whyNow: /technical bet/,
      validation: /small benchmark|regression test/,
    },
    {
      slug: 'security-owner',
      role: 'Security Risk Guard',
      title: 'Harden Gmail connector approval privacy isolation',
      profile: 'security_guard',
      signal: 'trust',
      reason: /guard risk/,
      whyNow: /trust failures/,
      validation: /unsafe state/,
    },
  ];

  for (const item of cases) {
    const dir = makeTempDir();
    try {
      fs.mkdirSync(path.join(dir, 'atris'), { recursive: true });
      writeMemberProfile(dir, item.slug, item.role);
      fs.writeFileSync(path.join(dir, 'ROADMAP.md'), [
        '# Roadmap',
        '',
        '## Open loop items',
        '',
        `- [ ] ${item.title}`,
        '',
      ].join('\n'), 'utf8');
      appendMissionState(dir, {
        id: `mission-choice-${item.slug}`,
        slug: `mission-choice-${item.slug}`,
        owner: item.slug,
        objective: `Decide and start the next useful mission after: ${item.slug} awake loop`,
        status: 'planning',
        runner: 'codex_goal',
        verifier: '',
        started_from: 'mission_run_continuation',
        continuation_policy: 'choose_next_mission',
        parent_mission_id: 'mission-parent',
        parent_objective: `${item.slug} awake loop`,
        native_goal_ack: {
          runtime: 'codex',
          status: 'active',
          objective: `Decide and start the next useful mission after: ${item.slug} awake loop`,
        },
        created_at: '2026-06-30T12:00:00.000Z',
        updated_at: '2026-06-30T12:00:00.000Z',
      });

      const env = { ATRIS_TASKS_DB: path.join(dir, '.atris', 'tasks.db') };
      const attached = runCli(['mission', 'attach-task', `mission-choice-${item.slug}`, '--json'], { cwd: dir, env });
      assert.equal(attached.status, 0, attached.stderr || attached.stdout);
      const preview = JSON.parse(attached.stdout).mission.next_action_preview;
      assert.equal(preview.schema, 'atris.mission_value_preview.v1');
      assert.equal(preview.profile.id, item.profile);
      assert.equal(preview.profile.role, item.role);
      assert.match(preview.profile.role_reason, item.reason);
      assert(preview.value_signals.some(signal => signal.id === item.signal));
      assert.match(preview.feynman.why_now, item.whyNow);
      assert.match(preview.feynman.validation, item.validation);
      assert.match(preview.feynman.what, /\.$/);
    } finally {
      cleanupTempDir(dir);
    }
  }
});

test('continuation mission uses taste memory and recent logs when scoring next mission', { skip: !hasNodeSqlite() && 'node:sqlite unavailable' }, () => {
  const dir = makeTempDir();
  const previousDb = process.env.ATRIS_TASKS_DB;
  let taskDb = null;
  try {
    const taskDbPath = path.join(dir, '.atris', 'tasks.db');
    process.env.ATRIS_TASKS_DB = taskDbPath;
    taskDb = require('../lib/task-db');
    taskDb.close();

    fs.mkdirSync(path.join(dir, 'atris'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'atris', 'team', 'auto-improver', 'logs'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'atris', 'logs', '2026'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'ROADMAP.md'), [
      '# Roadmap',
      '',
      '## Open loop items',
      '',
      '- [ ] Build compiler benchmark harness',
      '- [ ] Ship onboarding proof preview for customer demo',
      '',
    ].join('\n'), 'utf8');
    fs.writeFileSync(path.join(dir, 'atris', 'thinking.md'), [
      '# thinking.md',
      '',
      '- limited runway means prefer user/revenue proof over clever work.',
      '- Everything should be plain English and easy to understand.',
      '- Proof and receipts matter before accept.',
      '',
    ].join('\n'), 'utf8');
    fs.writeFileSync(path.join(dir, 'atris', 'team', 'auto-improver', 'MISSION.md'), [
      '# Auto-Improver Mission',
      '',
      '- Prevent repeated token waste.',
      '- Keep technical work only when it creates visible proof.',
      '',
    ].join('\n'), 'utf8');
    fs.writeFileSync(path.join(dir, 'atris', 'logs', '2026', '2026-07-01.md'), [
      '# 2026-07-01',
      '',
      '- Recent logs are working memory: focus on demo-ready proof and users.',
      '',
    ].join('\n'), 'utf8');
    fs.writeFileSync(path.join(dir, 'atris', 'team', 'auto-improver', 'logs', '2026-07-01.md'), [
      '# 2026-07-01',
      '',
      '- Working memory: do not waste tokens; simplify the next preview.',
      '',
    ].join('\n'), 'utf8');
    const db = taskDb.open();
    const acceptedTask = taskDb.addTask(db, {
      title: 'Accepted demo proof path',
      status: 'done',
      tag: 'taste',
      workspaceRoot: taskDb.workspaceRoot(dir),
    });
    taskDb.reviewTask(db, {
      id: acceptedTask.id,
      actor: 'keshav',
      reward: 1,
      proof: 'Plain customer demo proof was accepted.',
    });
    const revisedTask = taskDb.addTask(db, {
      title: 'Rejected jargon plan',
      status: 'review',
      claimedBy: 'auto-improver',
      tag: 'taste',
      workspaceRoot: taskDb.workspaceRoot(dir),
    });
    taskDb.reviseTask(db, {
      id: revisedTask.id,
      actor: 'keshav',
      note: 'Too much jargon; explain in simple terms first.',
    });
    appendMissionState(dir, {
      id: 'mission-choice-memory',
      slug: 'mission-choice-memory',
      owner: 'auto-improver',
      objective: 'Decide and start the next useful mission after: use taste memory',
      status: 'planning',
      runner: 'codex_goal',
      verifier: '',
      started_from: 'mission_run_continuation',
      continuation_policy: 'choose_next_mission',
      parent_mission_id: 'mission-parent',
      parent_objective: 'use taste memory',
      native_goal_ack: {
        runtime: 'codex',
        status: 'active',
        objective: 'Decide and start the next useful mission after: use taste memory',
      },
      created_at: '2026-06-30T12:00:00.000Z',
      updated_at: '2026-06-30T12:00:00.000Z',
    });

    const attached = runCli(['mission', 'attach-task', 'mission-choice-memory', '--json'], { cwd: dir, env: { ATRIS_TASKS_DB: taskDbPath } });
    assert.equal(attached.status, 0, attached.stderr || attached.stdout);
    const payload = JSON.parse(attached.stdout);
    assert.match(payload.mission.next_action, /atris mission run 'Ship onboarding proof preview for customer demo' --owner auto-improver/);
    const preview = payload.mission.next_action_preview;
    assert.equal(preview.taste_memory.schema, 'atris.mission_taste_memory.v1');
    assert.equal(preview.taste_memory.sources.thinking_md.present, true);
    assert.equal(preview.taste_memory.sources.member_mission.present, true);
    assert.equal(preview.taste_memory.sources.recent_logs.length, 2);
    assert.equal(preview.taste_memory.sources.task_history.accepted.length, 1);
    assert.equal(preview.taste_memory.sources.task_history.revised.length, 1);
    assert(preview.score.memory_boost > 0);
    assert(preview.taste_memory.signals.some((signal) => signal.id === 'working_memory'));
    assert.match(preview.feynman.why_now, /Taste memory says:/);
    assert.match(preview.feynman.taste, /runway|plain-English|proof|working memory/i);
  } finally {
    if (taskDb) taskDb.close();
    if (previousDb === undefined) delete process.env.ATRIS_TASKS_DB;
    else process.env.ATRIS_TASKS_DB = previousDb;
    cleanupTempDir(dir);
  }
});

test('continuation mission stops instead of returning placeholder when no concrete next mission exists', () => {
  const dir = makeTempDir();
  try {
    fs.mkdirSync(path.join(dir, 'atris'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'atris', 'logs', '2099'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'atris', 'logs', '2099', '2099-01-01.md'), [
      '# Log 2099-01-01',
      '',
      '## Inbox',
      '',
      '- **I1:** test idea',
      '',
    ].join('\n'), 'utf8');
    appendMissionState(dir, {
      id: 'mission-choice-empty',
      slug: 'mission-choice-empty',
      objective: 'Decide and start the next useful mission after: finish an empty long run',
      status: 'planning',
      runner: 'codex_goal',
      verifier: '',
      started_from: 'mission_run_continuation',
      continuation_policy: 'choose_next_mission',
      parent_mission_id: 'mission-parent-empty',
      parent_objective: 'finish an empty long run',
      native_goal_ack: {
        runtime: 'codex',
        status: 'active',
        objective: 'Decide and start the next useful mission after: finish an empty long run',
      },
      created_at: '2026-06-30T12:00:00.000Z',
      updated_at: '2026-06-30T12:00:00.000Z',
    });

    const attached = runCli(['mission', 'attach-task', 'mission-choice-empty', '--json'], { cwd: dir });
    assert.equal(attached.status, 0, attached.stderr || attached.stdout);
    const attachedPayload = JSON.parse(attached.stdout);
    assert.match(attachedPayload.mission.next_action, /atris mission stop mission-choice-empty --reason 'no concrete follow-up mission found in Atris state' --json/);
    assert.doesNotMatch(attachedPayload.mission.next_action, /<next useful mission>/);
    assert.equal(attachedPayload.mission.next_action_preview.stop_reason, 'no concrete follow-up mission found in Atris state');

    const ack = ackNativeCodexGoal(dir, attachedPayload.mission);
    assert.match(ack.codex_goal_state.goal.next_command, /atris mission stop mission-choice-empty --reason 'no concrete follow-up mission found in Atris state' --json/);
    assert.doesNotMatch(ack.codex_goal_state.goal.next_command, /<next useful mission>/);
    assert.doesNotMatch(ack.codex_goal_state.goal.next_command, /test idea/);
    assert.equal(ack.codex_goal_state.goal.next_action_preview.stop_reason, 'no concrete follow-up mission found in Atris state');
  } finally {
    cleanupTempDir(dir);
  }
});

test('continuation mission refreshes stale placeholder preview after task spine exists', () => {
  const dir = makeTempDir();
  try {
    fs.mkdirSync(path.join(dir, 'atris', 'logs', '2099'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'atris', 'logs', '2099', '2099-01-01.md'), [
      '# Log 2099-01-01',
      '',
      '## Inbox',
      '',
      '- **I1:** test idea',
      '',
    ].join('\n'), 'utf8');
    appendMissionState(dir, {
      id: 'mission-choice-stale-preview',
      slug: 'mission-choice-stale-preview',
      objective: 'Decide and start the next useful mission after: finish stale preview run',
      status: 'planning',
      runner: 'codex_goal',
      verifier: '',
      started_from: 'mission_run_continuation',
      continuation_policy: 'choose_next_mission',
      parent_mission_id: 'mission-parent-stale-preview',
      parent_objective: 'finish stale preview run',
      task_ids: ['task-1'],
      xp_task: {
        task_id: 'task-1',
        ref: 'CLI-1',
      },
      next_action: "decide next mission, then run: atris mission run 'test idea' --owner mission-lead",
      next_action_preview: {
        candidate: { title: 'test idea' },
        feynman: { what: 'Test idea.' },
      },
      native_goal_ack: {
        runtime: 'codex',
        status: 'active',
        objective: 'Decide and start the next useful mission after: finish stale preview run',
      },
      created_at: '2026-06-30T12:00:00.000Z',
      updated_at: '2026-06-30T12:00:00.000Z',
    });

    const goal = runCli(['mission', 'goal', '--json'], { cwd: dir });
    assert.equal(goal.status, 0, goal.stderr || goal.stdout);
    const goalPayload = JSON.parse(goal.stdout);
    assert.match(goalPayload.goal.next_command, /atris mission stop mission-choice-stale-preview --reason 'no concrete follow-up mission found in Atris state' --json/);
    assert.equal(goalPayload.goal.next_action_preview.stop_reason, 'no concrete follow-up mission found in Atris state');

    const attached = runCli(['mission', 'attach-task', 'mission-choice-stale-preview', '--json'], { cwd: dir });
    assert.equal(attached.status, 0, attached.stderr || attached.stdout);
    const attachedPayload = JSON.parse(attached.stdout);
    assert.equal(attachedPayload.action, 'mission_task_spine_exists');
    assert.match(attachedPayload.mission.next_action, /atris mission stop mission-choice-stale-preview --reason 'no concrete follow-up mission found in Atris state' --json/);
    assert.equal(attachedPayload.mission.next_action_preview.stop_reason, 'no concrete follow-up mission found in Atris state');
  } finally {
    cleanupTempDir(dir);
  }
});

test('continuation mission rejects placeholder report fallback targets', () => {
  const dir = makeTempDir();
  try {
    fs.mkdirSync(path.join(dir, 'atris', 'reports'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'atris', 'reports', '2099-01-01-proof.md'), [
      '# Proof',
      '',
      'Suggested target: test idea',
      '',
    ].join('\n'), 'utf8');
    appendMissionState(dir, {
      id: 'mission-choice-junk-report',
      slug: 'mission-choice-junk-report',
      objective: 'Decide and start the next useful mission after: finish junk report',
      status: 'planning',
      runner: 'codex_goal',
      verifier: '',
      started_from: 'mission_run_continuation',
      continuation_policy: 'choose_next_mission',
      parent_mission_id: 'mission-parent-junk-report',
      parent_objective: 'finish junk report',
      native_goal_ack: {
        runtime: 'codex',
        status: 'active',
        objective: 'Decide and start the next useful mission after: finish junk report',
      },
      created_at: '2026-06-30T12:00:00.000Z',
      updated_at: '2026-06-30T12:00:00.000Z',
    });

    const attached = runCli(['mission', 'attach-task', 'mission-choice-junk-report', '--json'], { cwd: dir });
    assert.equal(attached.status, 0, attached.stderr || attached.stdout);
    const attachedPayload = JSON.parse(attached.stdout);
    assert.match(attachedPayload.mission.next_action, /atris mission stop mission-choice-junk-report --reason 'no concrete follow-up mission found in Atris state' --json/);
    assert.doesNotMatch(attachedPayload.mission.next_action, /test idea/);
  } finally {
    cleanupTempDir(dir);
  }
});

test('continuation mission chooses certified review next task over junk inbox', () => {
  if (!hasNodeSqlite()) return;
  const dir = makeTempDir();
  const dbPath = path.join(dir, 'tasks.db');
  const env = { ATRIS_TASKS_DB: dbPath, NODE_NO_WARNINGS: '1' };
  try {
    fs.mkdirSync(path.join(dir, 'atris', 'logs', '2099'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'atris', 'logs', '2099', '2099-01-01.md'), [
      '# Log 2099-01-01',
      '',
      '## Inbox',
      '',
      '- **I1:** test idea',
      '',
    ].join('\n'), 'utf8');
    const db = taskStore.open(dbPath);
    taskStore.addTask(db, {
      title: 'Certified parent proof',
      tag: 'mission',
      workspaceRoot: taskStore.workspaceRoot(dir),
      status: 'review',
      claimedBy: 'codex',
      metadata: {
        agent_certified: true,
        latest_agent_next_task: 'Ship onboarding proof preview for customer demo',
      },
    });
    taskStore.close();
    appendMissionState(dir, {
      id: 'mission-choice-certified-next',
      slug: 'mission-choice-certified-next',
      objective: 'Decide and start the next useful mission after: finish certified review',
      status: 'planning',
      runner: 'codex_goal',
      verifier: '',
      started_from: 'mission_run_continuation',
      continuation_policy: 'choose_next_mission',
      parent_mission_id: 'mission-parent-certified-next',
      parent_objective: 'finish certified review',
      native_goal_ack: {
        runtime: 'codex',
        status: 'active',
        objective: 'Decide and start the next useful mission after: finish certified review',
      },
      created_at: '2026-06-30T12:00:00.000Z',
      updated_at: '2026-06-30T12:00:00.000Z',
    });

    const attached = runCli(['mission', 'attach-task', 'mission-choice-certified-next', '--json'], { cwd: dir, env });
    assert.equal(attached.status, 0, attached.stderr || attached.stdout);
    const attachedPayload = JSON.parse(attached.stdout);
    assert.match(attachedPayload.mission.next_action, /atris mission run 'Ship onboarding proof preview for customer demo' --owner mission-lead/);
    assert.doesNotMatch(attachedPayload.mission.next_action, /test idea/);
    assert.equal(attachedPayload.mission.next_action_preview.candidate.source, 'certified_review_next_task');
  } finally {
    taskStore.close();
    cleanupTempDir(dir);
  }
});

test('continuation mission resumes a planning mission instead of stopping when all candidates are handled', () => {
  const dir = makeTempDir();
  try {
    fs.mkdirSync(path.join(dir, 'atris', 'logs', '2099'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'atris', 'logs', '2099', '2099-01-01.md'), [
      '# Log 2099-01-01',
      '',
      '## Inbox',
      '',
      '- **I1:** test idea',
      '',
    ].join('\n'), 'utf8');
    appendMissionState(dir, {
      id: 'mission-planned-harvest-clarity',
      slug: 'mission-planned-harvest-clarity',
      objective: 'Make harvest output easy to read in one glance',
      status: 'planning',
      owner: 'auto-improver',
      runner: 'codex_goal',
      verifier: '',
      created_at: '2026-06-30T11:00:00.000Z',
      updated_at: '2026-06-30T11:05:00.000Z',
    });
    appendMissionState(dir, {
      id: 'mission-choice-resume',
      slug: 'mission-choice-resume',
      objective: 'Decide and start the next useful mission after: finish a fully tracked run',
      status: 'planning',
      runner: 'codex_goal',
      verifier: '',
      started_from: 'mission_run_continuation',
      continuation_policy: 'choose_next_mission',
      parent_mission_id: 'mission-parent-resume',
      parent_objective: 'finish a fully tracked run',
      native_goal_ack: {
        runtime: 'codex',
        status: 'active',
        objective: 'Decide and start the next useful mission after: finish a fully tracked run',
      },
      created_at: '2026-06-30T12:00:00.000Z',
      updated_at: '2026-06-30T12:00:00.000Z',
    });

    const attached = runCli(['mission', 'attach-task', 'mission-choice-resume', '--json'], { cwd: dir });
    assert.equal(attached.status, 0, attached.stderr || attached.stdout);
    const attachedPayload = JSON.parse(attached.stdout);
    assert.match(attachedPayload.mission.next_action, /atris mission run mission-planned-harvest-clarity --json/);
    assert.doesNotMatch(attachedPayload.mission.next_action, /atris mission stop/);
    assert.doesNotMatch(attachedPayload.mission.next_action, /test idea/);
    assert.equal(attachedPayload.mission.next_action_preview.schema, 'atris.next_mission_resume_preview.v1');
    assert.equal(attachedPayload.mission.next_action_preview.resume_mission_id, 'mission-planned-harvest-clarity');
    assert.equal(attachedPayload.mission.next_action_preview.resume_owner, 'auto-improver');
  } finally {
    cleanupTempDir(dir);
  }
});

test('continuation mission skips report target that was already handled', () => {
  const dir = makeTempDir();
  try {
    fs.mkdirSync(path.join(dir, 'atris', 'reports'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'atris', 'reports', '2099-01-01-proof.md'), [
      '# Proof',
      '',
      'Suggested target: repeat done thing.',
      '',
    ].join('\n'), 'utf8');
    appendMissionState(dir, {
      id: 'mission-repeat-done-thing',
      slug: 'mission-repeat-done-thing',
      objective: 'Repeat done thing',
      status: 'complete',
      runner: 'codex_goal',
      verifier: '',
      created_at: '2026-06-30T11:00:00.000Z',
      updated_at: '2026-06-30T11:05:00.000Z',
      completed_at: '2026-06-30T11:05:00.000Z',
    });
    appendMissionState(dir, {
      id: 'mission-choice-handled-report',
      slug: 'mission-choice-handled-report',
      objective: 'Decide and start the next useful mission after: finish handled report',
      status: 'planning',
      runner: 'codex_goal',
      verifier: '',
      started_from: 'mission_run_continuation',
      continuation_policy: 'choose_next_mission',
      parent_mission_id: 'mission-parent-handled-report',
      parent_objective: 'finish handled report',
      native_goal_ack: {
        runtime: 'codex',
        status: 'active',
        objective: 'Decide and start the next useful mission after: finish handled report',
      },
      created_at: '2026-06-30T12:00:00.000Z',
      updated_at: '2026-06-30T12:00:00.000Z',
    });

    const attached = runCli(['mission', 'attach-task', 'mission-choice-handled-report', '--json'], { cwd: dir });
    assert.equal(attached.status, 0, attached.stderr || attached.stdout);
    const attachedPayload = JSON.parse(attached.stdout);
    assert.match(attachedPayload.mission.next_action, /atris mission stop mission-choice-handled-report --reason 'no concrete follow-up mission found in Atris state' --json/);
    assert.doesNotMatch(attachedPayload.mission.next_action, /Repeat done thing/);

    const ack = ackNativeCodexGoal(dir, attachedPayload.mission);
    assert.match(ack.codex_goal_state.goal.next_command, /atris mission stop mission-choice-handled-report --reason 'no concrete follow-up mission found in Atris state' --json/);
    assert.doesNotMatch(ack.codex_goal_state.goal.next_command, /Repeat done thing/);
  } finally {
    cleanupTempDir(dir);
  }
});

test('continuation mission skips report target that already exists as ready work', () => {
  const dir = makeTempDir();
  try {
    fs.mkdirSync(path.join(dir, 'atris', 'reports'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'atris', 'reports', '2099-01-02-proof.md'), [
      '# Proof',
      '',
      'Suggested target: repeat active thing.',
      '',
    ].join('\n'), 'utf8');
    appendMissionState(dir, {
      id: 'mission-repeat-active-thing',
      slug: 'mission-repeat-active-thing',
      objective: 'Repeat active thing',
      status: 'ready',
      runner: 'codex_goal',
      verifier: '',
      created_at: '2026-06-30T11:00:00.000Z',
      updated_at: '2026-06-30T11:05:00.000Z',
    });
    appendMissionState(dir, {
      id: 'mission-choice-active-report',
      slug: 'mission-choice-active-report',
      objective: 'Decide and start the next useful mission after: finish active report',
      status: 'planning',
      runner: 'codex_goal',
      verifier: '',
      started_from: 'mission_run_continuation',
      continuation_policy: 'choose_next_mission',
      parent_mission_id: 'mission-parent-active-report',
      parent_objective: 'finish active report',
      native_goal_ack: {
        runtime: 'codex',
        status: 'active',
        objective: 'Decide and start the next useful mission after: finish active report',
      },
      created_at: '2026-06-30T12:00:00.000Z',
      updated_at: '2026-06-30T12:00:00.000Z',
    });

    const attached = runCli(['mission', 'attach-task', 'mission-choice-active-report', '--json'], { cwd: dir });
    assert.equal(attached.status, 0, attached.stderr || attached.stdout);
    const attachedPayload = JSON.parse(attached.stdout);
    assert.match(attachedPayload.mission.next_action, /atris mission stop mission-choice-active-report --reason 'no concrete follow-up mission found in Atris state' --json/);
    assert.doesNotMatch(attachedPayload.mission.next_action, /Repeat active thing/);
  } finally {
    cleanupTempDir(dir);
  }
});

test('bare mission run asks for input instead of resuming an old mission', () => {
  const dir = makeTempDir();
  try {
    fs.mkdirSync(path.join(dir, 'atris'), { recursive: true });
    startMission(dir, 'old saved mission');

    const run = runCli(['mission', 'run', '--json'], { cwd: dir });
    assert.equal(run.status, 1);
    assert.equal(run.stderr, '');
    const payload = JSON.parse(run.stdout);
    assert.equal(payload.ok, false);
    assert.equal(payload.action, 'mission_input_required');
    assert.match(payload.error, /atris mission run --due --headless/);
    assert.match(payload.error, /atris mission run <explicit-mission-id>/);
    assert.equal(payload.prompt, 'What mission should Atris run?');
    assert.equal(payload.owner, 'mission-lead');
    assert.equal(payload.owner_prompt, 'Which team member should own it?');
    assert.match(payload.example, /atris mission run "make onboarding magical"/);
  } finally {
    cleanupTempDir(dir);
  }
});

test('mission run with owner only asks for the missing mission', () => {
  const dir = makeTempDir();
  try {
    fs.mkdirSync(path.join(dir, 'atris', 'team', 'mission-lead'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'atris', 'team', 'mission-lead', 'MEMBER.md'), '# Mission Lead\n', 'utf8');

    const run = runCli(['mission', 'run', 'mission-lead', '--json'], { cwd: dir });
    assert.equal(run.status, 1);
    const payload = JSON.parse(run.stdout);
    assert.equal(payload.action, 'mission_input_required');
    assert.match(payload.error, /atris mission run --due --headless/);
    assert.equal(payload.owner, 'mission-lead');
    assert.match(payload.example, /--owner mission-lead/);
  } finally {
    cleanupTempDir(dir);
  }
});

test('mission run kills a worker that exceeds the remaining wall', () => {
  const dir = makeTempDir();
  try {
    fs.mkdirSync(path.join(dir, 'atris'), { recursive: true });
    const started = runCli([
      'mission', 'start', 'wall-bound worker', '--owner', 'mission-lead',
      '--runner', 'claude', '--no-verify', '--json',
    ], { cwd: dir });
    assert.equal(started.status, 0, started.stderr || started.stdout);
    const mission = JSON.parse(started.stdout).mission;
    const run = runCli([
      'mission', 'run', mission.id, '--max-wall', '0.05', '--max-ticks', '1', '--no-verify', '--json',
    ], {
      cwd: dir,
      env: {
        ATRIS_RUNNER_BIN: process.execPath,
        ATRIS_RUNNER_COMMAND_TEMPLATE: `${process.execPath} -e "setInterval(() => {}, 1000)"`,
      },
    });
    assert.equal(run.status, 0, run.stderr || run.stdout);
    const payload = JSON.parse(run.stdout);
    assert.equal(payload.pause_reason, 'max-wall-reached');
    assert.equal(payload.ticks[0].status, 'errored');
    assert.equal(payload.ticks[0].reason, 'wall-exceeded-during-tick');
    assert.equal(payload.ticks[0].claude.timed_out, true);
  } finally {
    cleanupTempDir(dir);
  }
});

test('detached mission driver records its exit reason in state and log', () => {
  const dir = makeTempDir();
  try {
    fs.mkdirSync(path.join(dir, 'atris'), { recursive: true });
    const started = runCli([
      'mission', 'start', 'record detached driver exit', '--owner', 'mission-lead',
      '--runner', 'claude', '--no-verify', '--json',
    ], { cwd: dir });
    assert.equal(started.status, 0, started.stderr || started.stdout);
    const mission = JSON.parse(started.stdout).mission;

    const run = runCli([
      'mission', 'run', mission.id, '--max-wall', '1', '--max-ticks', '1',
      '--no-claude', '--no-verify', '--json',
    ], {
      cwd: dir,
      env: { ATRIS_MISSION_DRIVER_DETACHED: '1' },
    });
    assert.equal(run.status, 0, run.stderr || run.stdout);

    const shortId = mission.id.slice(-8).replace(/[^a-zA-Z0-9_-]/g, '');
    const state = JSON.parse(fs.readFileSync(
      path.join(dir, '.atris', 'state', `mission-driver-${shortId}.json`),
      'utf8',
    ));
    assert.match(state.exited_at, /^\d{4}-\d{2}-\d{2}T/);
    assert.equal(state.exit_reason, 'max-ticks-reached');
    assert.equal(typeof state.remaining_budget_seconds, 'number');

    const logLines = fs.readFileSync(
      path.join(dir, 'atris', 'logs', `mission-${shortId}-driver.log`),
      'utf8',
    ).trim().split('\n');
    const exitRecord = JSON.parse(logLines.at(-1));
    assert.equal(exitRecord.event, 'mission_driver_exit');
    assert.equal(exitRecord.exit_reason, 'max-ticks-reached');
  } finally {
    cleanupTempDir(dir);
  }
});

test('detached always-on full-budget driver continues past a healthy max-ticks boundary', async () => {
  const dir = makeTempDir();
  let runPromise = null;
  try {
    fs.mkdirSync(path.join(dir, 'atris'), { recursive: true });
    const now = new Date().toISOString();
    const missionId = 'mission-detached-full-budget-loop';
    appendMissionState(dir, {
      id: missionId,
      slug: missionId,
      objective: 'keep the detached loop alive for the full budget',
      status: 'running',
      runner: 'claude',
      verifier: 'node -e "process.exit(0)"',
      always_on: true,
      cadence: '1s',
      max_ticks: 1,
      max_wall_seconds: 30,
      created_at: now,
      started_at: now,
      updated_at: now,
      budget_contract: {
        policy: 'spend_full_budget',
        requested_seconds: 30,
        budget_label: '30 seconds',
        plain_language: 'Use the whole time.',
        stop_rule: 'keep picking the next useful move until time is up',
      },
    });

    runPromise = runCliAsync([
      'mission', 'run', missionId, '--max-ticks', '1', '--no-claude', '--json',
    ], {
      cwd: dir,
      env: { ATRIS_MISSION_DRIVER_DETACHED: '1' },
    });
    const afterTwoTicks = await waitForMissionTicks(dir, missionId, 2);
    // Expire the saved contract only after two real ticks. The driver is now
    // between cadence cycles, so its next budget check observes the deadline
    // without depending on how long child processes took under suite load.
    appendMissionState(dir, {
      ...afterTwoTicks,
      started_at: new Date(Date.now() - 31_000).toISOString(),
      updated_at: new Date().toISOString(),
    });

    const run = await runPromise;
    runPromise = null;
    assert.equal(run.status, 0, run.stderr || run.stdout);
    const payload = JSON.parse(run.stdout);
    assert.equal(payload.pause_reason, 'budget-exhausted');
    assert.ok(payload.tick_count >= 2, `expected at least two ticks, got ${payload.tick_count}`);

    const shortId = missionId.slice(-8).replace(/[^a-zA-Z0-9_-]/g, '');
    const state = JSON.parse(fs.readFileSync(
      path.join(dir, '.atris', 'state', `mission-driver-${shortId}.json`),
      'utf8',
    ));
    assert.equal(state.exit_reason, 'budget-exhausted');
    assert.equal(state.remaining_budget_seconds, 0);
  } finally {
    if (runPromise) await runPromise.catch(() => {});
    cleanupTempDir(dir);
  }
});

test('mission run --due selects an active verifier mission for loop heartbeats', () => {
  const dir = makeTempDir();
  try {
    fs.mkdirSync(path.join(dir, 'atris'), { recursive: true });
    startMission(dir, 'mission without verifier');
    const started = runCli([
      'mission',
      'start',
      '--no-verify',
      'due verifier mission',
      '--owner',
      'mission-lead',
      '--verify',
      'node -e "process.exit(0)"',
      '--json',
    ], { cwd: dir });
    assert.equal(started.status, 0, started.stderr || started.stdout);
    const mission = JSON.parse(started.stdout).mission;

    const due = runCli(['mission', 'run', '--due', '--no-claude', '--complete-on-pass', '--json'], { cwd: dir });
    assert.equal(due.status, 0, due.stderr || due.stdout);
    const payload = JSON.parse(due.stdout);
    assert.equal(payload.action, 'mission_run');
    assert.equal(payload.mission.id, mission.id);
    assert.equal(payload.mission.status, 'complete');
    assert.equal(payload.ticks[0].reason, 'no-claude-mode');
    assert.equal(payload.ticks[0].verifier_passed, true);

    const next = runCli(['mission', 'run', '--due', '--no-claude', '--json'], { cwd: dir });
    assert.equal(next.status, 0, next.stderr || next.stdout);
    assert.deepEqual(JSON.parse(next.stdout), {
      ok: true,
      action: 'run_skipped',
      reason: 'no_due_mission',
      mission: null,
    });
  } finally {
    cleanupTempDir(dir);
  }
});

test('mission run --due selects acknowledged always-on caller-session missions without verifier', () => {
  const dir = makeTempDir();
  try {
    fs.mkdirSync(path.join(dir, 'atris'), { recursive: true });
    appendMissionState(dir, {
      id: 'newer-unacked-codex-loop',
      slug: 'newer-unacked-codex-loop',
      objective: 'newer unacked codex loop',
      status: 'planning',
      runner: 'codex_goal',
      verifier: '',
      always_on: true,
      cadence: '13m',
      xp_task_enabled: true,
      task_ids: ['task-unacked'],
      task_id: 'task-unacked',
      task_ref: 'CLI-U',
      created_at: '2026-05-03T00:00:00.000Z',
      updated_at: '2026-05-03T00:00:00.000Z',
    });
    appendMissionState(dir, {
      id: 'acked-codex-loop',
      slug: 'acked-codex-loop',
      objective: 'acked codex loop',
      status: 'planning',
      runner: 'codex_goal',
      verifier: '',
      always_on: true,
      cadence: '13m',
      xp_task_enabled: true,
      task_ids: ['task-acked'],
      task_id: 'task-acked',
      task_ref: 'CLI-A',
      native_goal_ack: {
        runtime: 'codex',
        status: 'active',
        objective: 'acked codex loop',
        acknowledged_at: '2026-05-02T00:01:00.000Z',
      },
      created_at: '2026-05-02T00:00:00.000Z',
      updated_at: '2026-05-02T00:00:00.000Z',
    });

    const due = selectDueMission(dir);
    assert.equal(due.id, 'acked-codex-loop');

    const run = runCli(['mission', 'run', '--due', '--no-claude', '--no-verify', '--no-drain', '--max-ticks', '1', '--json'], { cwd: dir });
    assert.equal(run.status, 0, run.stderr || run.stdout);
    const payload = JSON.parse(run.stdout);
    assert.equal(payload.action, 'mission_run');
    assert.equal(payload.mission.id, 'acked-codex-loop');
    assert.equal(payload.mission.status, 'running');
    assert.equal(payload.mission.next_action, 'next move: run atris mission run acked-codex-loop');
    assert.equal(payload.ticks[0].reason, 'caller-session-runner');
    assert.equal(payload.ticks[0].verifier_passed, undefined);
  } finally {
    cleanupTempDir(dir);
  }
});

test('mission run uses the repo default when the stored verifier is empty', () => {
  const dir = makeTempDir();
  try {
    spawnSync('git', ['init', '-q', '-b', 'master'], { cwd: dir });
    fs.mkdirSync(path.join(dir, 'atris'), { recursive: true });
    // A repo test script exists, but the mission lane must not silently freeze
    // a broad suite as the default (it killed missions 2026-07-16); the safe
    // baseline `git diff --check` is frozen instead.
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ scripts: { test: 'node -e "process.exit(0)"' } }));
    appendMissionState(dir, {
      id: 'default-verifier-run',
      slug: 'default-verifier-run',
      objective: 'default verifier run',
      status: 'planning',
      runner: 'claude',
      verifier: '',
      created_at: '2026-05-02T00:00:00.000Z',
      updated_at: '2026-05-02T00:00:00.000Z',
    });

    const run = runCli(['mission', 'run', 'default-verifier-run', '--no-claude', '--no-drain', '--max-ticks', '1', '--json'], { cwd: dir });
    assert.equal(run.status, 0, run.stderr || run.stdout);
    const payload = JSON.parse(run.stdout);
    assert.equal(payload.ticks[0].verifier_passed, true);
    assert.equal(payload.mission.verifier, '');
    assert.equal(payload.mission.verifier_result.command, 'git diff --check');
  } finally {
    cleanupTempDir(dir);
  }
});

test('mission run --due --headless skips caller-session missions', () => {
  const dir = makeTempDir();
  try {
    fs.mkdirSync(path.join(dir, 'atris'), { recursive: true });
    appendMissionState(dir, {
      id: 'older-headless-mission',
      slug: 'older-headless-mission',
      objective: 'older headless mission',
      status: 'planning',
      runner: 'drill',
      verifier: 'test -f .atris/state/drill-runner-touch.txt',
      created_at: '2026-05-01T00:00:00.000Z',
      updated_at: '2026-05-01T00:00:00.000Z',
    });
    appendMissionState(dir, {
      id: 'newer-caller-mission',
      slug: 'newer-caller-mission',
      objective: 'newer caller mission',
      status: 'planning',
      runner: 'codex_goal',
      verifier: 'true',
      created_at: '2026-05-02T00:00:00.000Z',
      updated_at: '2026-05-02T00:00:00.000Z',
    });

    assert.equal(selectDueMission(dir).id, 'newer-caller-mission');
    assert.equal(selectDueMission(dir, new Date(), { headlessOnly: true }).id, 'older-headless-mission');

    const run = runCli(['mission', 'run', '--due', '--headless', '--max-ticks', '1', '--complete-on-pass', '--json'], { cwd: dir });
    assert.equal(run.status, 0, run.stderr || run.stdout);
    const payload = JSON.parse(run.stdout);
    assert.equal(payload.mission.id, 'older-headless-mission');
    assert.equal(payload.ticks.length, 1);
    assert.equal(payload.ticks[0].reason, 'drill-runner');
    assert.equal(payload.ticks[0].verifier_passed, true);
  } finally {
    cleanupTempDir(dir);
  }
});

test('mission tick keeps task-backed always-on caller-session missions runnable without verifier', () => {
  const dir = makeTempDir();
  try {
    fs.mkdirSync(path.join(dir, 'atris'), { recursive: true });
    appendMissionState(dir, {
      id: 'acked-codex-loop',
      slug: 'acked-codex-loop',
      objective: 'acked codex loop',
      status: 'running',
      runner: 'codex_goal',
      verifier: '',
      always_on: true,
      cadence: '13m',
      xp_task_enabled: true,
      task_ids: ['task-acked'],
      task_id: 'task-acked',
      task_ref: 'CLI-A',
      native_goal_ack: {
        runtime: 'codex',
        status: 'active',
        objective: 'acked codex loop',
        acknowledged_at: '2026-05-02T00:01:00.000Z',
      },
      created_at: '2026-05-02T00:00:00.000Z',
      updated_at: '2026-05-02T00:00:00.000Z',
    });

    const tick = runCli(['mission', 'tick', 'acked-codex-loop', '--summary', 'recorded useful progress', '--json'], { cwd: dir });
    assert.equal(tick.status, 0, tick.stderr || tick.stdout);
    const payload = JSON.parse(tick.stdout);
    assert.equal(payload.action, 'mission_tick');
    assert.equal(payload.mission.status, 'running');
    assert.equal(payload.mission.next_action, 'next move: run atris mission run acked-codex-loop');
  } finally {
    cleanupTempDir(dir);
  }
});

test('explicit caller-session mission run exits after one recorded tick', () => {
  const dir = makeTempDir();
  try {
    fs.mkdirSync(path.join(dir, 'atris'), { recursive: true });
    appendMissionState(dir, {
      id: 'explicit-codex-loop',
      slug: 'explicit-codex-loop',
      objective: 'explicit codex loop',
      status: 'paused',
      runner: 'codex_goal',
      verifier: 'node -e "process.exit(0)"',
      always_on: true,
      cadence: '13m',
      xp_task_enabled: true,
      task_ids: ['task-explicit'],
      task_id: 'task-explicit',
      task_ref: 'CLI-X',
      native_goal_ack: {
        runtime: 'codex',
        status: 'active',
        objective: 'explicit codex loop',
        acknowledged_at: '2026-05-02T00:01:00.000Z',
      },
      paused_at: '2026-05-02T00:02:00.000Z',
      stop_reason: 'aborted',
      created_at: '2026-05-02T00:00:00.000Z',
      updated_at: '2026-05-02T00:00:00.000Z',
    });

    const run = runCli(['mission', 'run', 'explicit-codex-loop', '--no-preflight', '--no-drain', '--json'], { cwd: dir });
    assert.equal(run.status, 0, run.stderr || run.stdout);
    assert.equal(run.stderr, '');
    const payload = JSON.parse(run.stdout);
    assert.equal(payload.action, 'mission_run');
    assert.equal(payload.ran_ticks, 1);
    assert.equal(payload.tick_count, 1);
    assert.equal(payload.pause_reason, null);
    assert.equal(payload.mission.status, 'ready');
    assert.equal(payload.mission.paused_at, null);
    assert.equal(payload.mission.stop_reason, null);
    assert.match(payload.mission.resumed_at, /^20/);
    assert.equal(payload.mission.next_action, 'next move: run atris mission run explicit-codex-loop');
    assert.equal(payload.ticks[0].reason, 'caller-session-runner');
    assert.equal(payload.ticks[0].verifier_passed, true);
    assert.equal(fs.existsSync(path.join(dir, '.atris', 'state', 'mission-explicit-codex-loop.lock')), false);

    const humanRun = runCli(['mission', 'run', 'explicit-codex-loop', '--no-preflight', '--no-drain'], { cwd: dir });
    assert.equal(humanRun.status, 0, humanRun.stderr || humanRun.stdout);
    assert.match(humanRun.stdout, /Changed: Recorded a proof heartbeat for this always-on mission\./);
    assert.doesNotMatch(humanRun.stdout, /Changed: explicit codex loop is ready for review\./);
  } finally {
    cleanupTempDir(dir);
  }
});

test('mission run landing points to self-improvement seed when no task is queued', () => {
  const dir = makeTempDir();
  try {
    fs.mkdirSync(path.join(dir, 'atris'), { recursive: true });
    appendMissionState(dir, {
      id: 'seeded-codex-loop',
      slug: 'seeded-codex-loop',
      objective: 'seeded codex loop',
      status: 'ready',
      runner: 'codex_goal',
      verifier: 'node -e "process.exit(0)"',
      always_on: true,
      cadence: '13m',
      xp_task_enabled: false,
      native_goal_ack: {
        runtime: 'codex',
        status: 'active',
        objective: 'seeded codex loop',
        acknowledged_at: '2026-05-02T00:01:00.000Z',
      },
      created_at: '2026-05-02T00:00:00.000Z',
      updated_at: '2026-05-02T00:00:00.000Z',
    });

    const run = runCli(['mission', 'run', 'seeded-codex-loop', '--no-preflight', '--no-drain'], { cwd: dir });
    assert.equal(run.status, 0, run.stderr || run.stdout);
    assert.match(run.stdout, /Next: Create the next proof-backed self-improvement task\./);
    assert.doesNotMatch(run.stdout, /Next: Run the next proof step\./);
  } finally {
    cleanupTempDir(dir);
  }
});

test('mission run landing uses evidence-backed self-improvement target', () => {
  const dir = makeTempDir();
  try {
    fs.mkdirSync(path.join(dir, 'atris', 'reports'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'atris', 'reports', '2099-01-01-proof.md'), [
      '# Proof',
      '',
      'Suggested target: add a command that creates and claims the suggested self-improvement task from the loop seed.',
      '',
    ].join('\n'), 'utf8');
    appendMissionState(dir, {
      id: 'evidence-codex-loop',
      slug: 'evidence-codex-loop',
      objective: 'evidence codex loop',
      status: 'ready',
      runner: 'codex_goal',
      verifier: 'node -e "process.exit(0)"',
      always_on: true,
      cadence: '13m',
      xp_task_enabled: false,
      native_goal_ack: {
        runtime: 'codex',
        status: 'active',
        objective: 'evidence codex loop',
        acknowledged_at: '2026-05-02T00:01:00.000Z',
      },
      created_at: '2026-05-02T00:00:00.000Z',
      updated_at: '2026-05-02T00:00:00.000Z',
    });

    const run = runCli(['mission', 'run', 'evidence-codex-loop', '--no-preflight', '--no-drain'], { cwd: dir });
    assert.equal(run.status, 0, run.stderr || run.stdout);
    assert.match(run.stdout, /Next: Add a command that creates and claims the suggested self-improvement task from the loop seed\./);
    assert.doesNotMatch(run.stdout, /Next: Run the next proof step\./);
  } finally {
    cleanupTempDir(dir);
  }
});

test('mission run --create-next materializes the evidence-backed task', () => {
  const dir = makeTempDir();
  try {
    fs.mkdirSync(path.join(dir, 'atris', 'reports'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'atris', 'reports', '2099-01-01-proof.md'), [
      '# Proof',
      '',
      'Suggested target: add mission run create-next so a heartbeat can materialize the suggested loop task.',
      '',
    ].join('\n'), 'utf8');
    appendMissionState(dir, {
      id: 'create-next-codex-loop',
      slug: 'create-next-codex-loop',
      objective: 'create next codex loop',
      status: 'ready',
      runner: 'codex_goal',
      verifier: 'node -e "process.exit(0)"',
      always_on: true,
      cadence: '13m',
      xp_task_enabled: false,
      native_goal_ack: {
        runtime: 'codex',
        status: 'active',
        objective: 'create next codex loop',
        acknowledged_at: '2026-05-02T00:01:00.000Z',
      },
      created_at: '2026-05-02T00:00:00.000Z',
      updated_at: '2026-05-02T00:00:00.000Z',
    });

    const run = runCli(['mission', 'run', 'create-next-codex-loop', '--no-preflight', '--no-drain', '--create-next'], { cwd: dir });
    assert.equal(run.status, 0, run.stderr || run.stdout);
    const projection = JSON.parse(fs.readFileSync(path.join(dir, '.atris', 'state', 'tasks.projection.json'), 'utf8'));
    const task = projection.tasks.find((row) => row.title === 'Add mission run create-next so a heartbeat can materialize the suggested loop task');
    assert.ok(task);
    assert.ok(
      run.stdout.includes(`Changed: Created and claimed next task: ${task.display_id} ${task.title}.`),
      run.stdout,
    );
    assert.ok(
      run.stdout.includes(`Next: Created next task: ${task.display_id} ${task.title}.`),
      run.stdout,
    );
    const receipt = readSummaryReceipt(dir, run.stdout);
    assert.equal(receipt.result?.created_next?.ok, true);
    assert.equal(receipt.result?.created_next?.task?.display_id, task.display_id);
    assert.equal(receipt.result?.landing?.changed, `Created and claimed next task: ${task.display_id} ${task.title}.`);
    assert.equal(receipt.result?.landing?.timeline_command, 'atris mission timeline create-next-codex-loop --limit 5');
    assert.equal(receipt.result?.landing?.export_command, 'atris mission timeline create-next-codex-loop --all --write');
    assert.equal(receipt.result?.landing?.prune_preview_command, 'atris mission timeline create-next-codex-loop --prune-preview');
    assert.equal(receipt.result?.landing?.next, `Created next task: ${task.display_id} ${task.title}.`);
    assert.equal(task?.status, 'claimed');
    assert.equal(task?.claimed_by, 'mission-lead');
  } finally {
    cleanupTempDir(dir);
  }
});

test('mission run --create-next names the active task when duplicate protection skips creation', () => {
  const dir = makeTempDir();
  try {
    fs.mkdirSync(path.join(dir, 'atris', 'reports'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'atris', 'reports', '2099-01-01-proof.md'), [
      '# Proof',
      '',
      'Suggested target: show the active task in mission run create-next landing when duplicate protection skips creation.',
      '',
    ].join('\n'), 'utf8');
    appendMissionState(dir, {
      id: 'create-next-active-codex-loop',
      slug: 'create-next-active-codex-loop',
      objective: 'create next active codex loop',
      status: 'ready',
      runner: 'codex_goal',
      verifier: 'node -e "process.exit(0)"',
      always_on: true,
      cadence: '13m',
      xp_task_enabled: false,
      native_goal_ack: {
        runtime: 'codex',
        status: 'active',
        objective: 'create next active codex loop',
        acknowledged_at: '2026-05-02T00:01:00.000Z',
      },
      created_at: '2026-05-02T00:00:00.000Z',
      updated_at: '2026-05-02T00:00:00.000Z',
    });

    const created = runCli(['loop', 'create-next', '--as', 'auto-improver', '--json'], { cwd: dir });
    assert.equal(created.status, 0, created.stderr || created.stdout);
    const task = JSON.parse(created.stdout).task;

    const run = runCli(['mission', 'run', 'create-next-active-codex-loop', '--no-preflight', '--no-drain', '--create-next'], { cwd: dir });
    assert.equal(run.status, 0, run.stderr || run.stdout);
    assert.ok(
      run.stdout.includes(`Changed: Kept active task: ${task.display_id} ${task.title}. No duplicate was created.`),
      run.stdout,
    );
    assert.ok(
      run.stdout.includes(`Next: Continue active task: ${task.display_id} ${task.title}.`),
      run.stdout,
    );
    const receipt = readSummaryReceipt(dir, run.stdout);
    assert.equal(receipt.result?.created_next?.reason, 'active_task');
    assert.equal(receipt.result?.created_next?.move?.ref, task.display_id);
    assert.equal(receipt.result?.landing?.changed, `Kept active task: ${task.display_id} ${task.title}. No duplicate was created.`);
    assert.equal(receipt.result?.landing?.timeline_command, 'atris mission timeline create-next-active-codex-loop --limit 5');
    assert.equal(receipt.result?.landing?.export_command, 'atris mission timeline create-next-active-codex-loop --all --write');
    assert.equal(receipt.result?.landing?.prune_preview_command, 'atris mission timeline create-next-active-codex-loop --prune-preview');
    assert.equal(receipt.result?.landing?.next, `Continue active task: ${task.display_id} ${task.title}.`);

    const projection = JSON.parse(fs.readFileSync(path.join(dir, '.atris', 'state', 'tasks.projection.json'), 'utf8'));
    assert.equal(projection.tasks.filter((row) => row.title === task.title).length, 1);
  } finally {
    cleanupTempDir(dir);
  }
});

test('mission run --due skips paused missions', () => {
  const dir = makeTempDir();
  try {
    fs.mkdirSync(path.join(dir, 'atris'), { recursive: true });
    appendMissionState(dir, {
      id: 'paused-due',
      slug: 'paused-due',
      objective: 'paused due mission',
      status: 'paused',
      verifier: 'true',
      created_at: '2026-05-01T00:00:00.000Z',
      updated_at: '2026-05-01T00:00:00.000Z',
    });
    appendMissionState(dir, {
      id: 'runnable-due',
      slug: 'runnable-due',
      objective: 'runnable due mission',
      status: 'running',
      verifier: 'true',
      created_at: '2026-05-02T00:00:00.000Z',
      updated_at: '2026-05-02T00:00:00.000Z',
    });

    const due = selectDueMission(dir);
    assert.equal(due.id, 'runnable-due');
  } finally {
    cleanupTempDir(dir);
  }
});

test('mission run --due skips blocked caller-session missions', () => {
  const dir = makeTempDir();
  try {
    fs.mkdirSync(path.join(dir, 'atris'), { recursive: true });
    appendMissionState(dir, {
      id: 'old-codex-due',
      slug: 'old-codex-due',
      objective: 'old codex due mission',
      status: 'running',
      runner: 'codex_goal',
      verifier: 'true',
      created_at: '2026-05-01T00:00:00.000Z',
      updated_at: '2026-05-01T00:00:00.000Z',
    });
    appendMissionState(dir, {
      id: 'current-codex-due',
      slug: 'current-codex-due',
      objective: 'current codex due mission',
      status: 'blocked',
      runner: 'codex_goal',
      verifier: 'true',
      created_at: '2026-05-02T00:00:00.000Z',
      updated_at: '2026-05-02T00:00:00.000Z',
    });

    const due = selectDueMission(dir);
    assert.equal(due.id, 'old-codex-due');
  } finally {
    cleanupTempDir(dir);
  }
});

test('mission run --due skips human-gated verifier missions', () => {
  const dir = makeTempDir();
  try {
    fs.mkdirSync(path.join(dir, 'atris'), { recursive: true });
    appendMissionState(dir, {
      id: 'old-agent-due',
      slug: 'old-agent-due',
      objective: 'old agent due mission',
      status: 'running',
      runner: 'codex_goal',
      verifier: 'true',
      created_at: '2026-05-01T00:00:00.000Z',
      updated_at: '2026-05-01T00:00:00.000Z',
    });
    appendMissionState(dir, {
      id: 'current-human-gated',
      slug: 'current-human-gated',
      objective: 'current human gated mission',
      status: 'ready',
      runner: 'codex_goal',
      verifier: 'true',
      human_asks: ['Keshav approves publish voice and title'],
      created_at: '2026-05-02T00:00:00.000Z',
      updated_at: '2026-05-02T00:00:00.000Z',
    });

    const due = selectDueMission(dir);
    assert.equal(due.id, 'old-agent-due');
  } finally {
    cleanupTempDir(dir);
  }
});

test('mission goal emits the Codex goal candidate from mission state', () => {
  const dir = makeTempDir();
  try {
    fs.mkdirSync(path.join(dir, 'atris'), { recursive: true });
    startMission(dir, 'mission without verifier');
    const started = runCli([
      'mission',
      'start',
      '--no-verify',
      'codex visible goal mission',
      '--owner',
      'mission-lead',
      '--runner',
      'codex_goal',
      '--verify',
      'node -e "process.exit(0)"',
      '--json',
    ], { cwd: dir });
    assert.equal(started.status, 0, started.stderr || started.stdout);
    const mission = JSON.parse(started.stdout).mission;

    const selected = selectCodexGoalMission(dir);
    assert.equal(selected.mission.id, mission.id);
    assert.equal(selected.reason, 'due');

    const goal = runCli(['mission', 'goal', '--json'], { cwd: dir });
    assert.equal(goal.status, 0, goal.stderr || goal.stdout);
    const payload = JSON.parse(goal.stdout);
    assert.equal(payload.action, 'codex_goal_candidate');
    assert.equal(payload.goal.mission_id, mission.id);
    assert.equal(payload.goal.reason, 'due');
    assert.equal(fs.realpathSync(payload.state_path), fs.realpathSync(path.join(dir, '.atris', 'state', 'codex_goal.json')));
    assert.equal(fs.realpathSync(payload.status_path), fs.realpathSync(path.join(dir, 'atris', 'status', 'codex-goal.md')));
    assert.equal(payload.goal.objective, 'codex visible goal mission');
    assert.match(payload.goal.next_command, /create_goal/);
    assert.match(payload.goal.next_command, new RegExp(`mission goal ack ${mission.id}`));
    assert.equal(payload.requires_native_goal_start, true);
    assert.equal(payload.native_goal_action.tool, 'create_goal');
    assert.equal(payload.goal.requires_native_goal_start, true);
    assert.equal(payload.goal.native_goal_action.args.objective, 'codex visible goal mission');
    assert.equal(payload.goal.task_spine.has_task, false);
    assert.equal(payload.goal.task_spine.ensure_task_command, `atris mission attach-task ${mission.id} --json`);
    assert.match(payload.goal.replace_after, /complete this Codex task and stop/);
    assert.equal(payload.goal.visible_goal.schema, 'atris.visible_chat_goal_bridge.v1');
    assert.equal(payload.goal.visible_goal.runtime, 'codex');
    assert.equal(payload.goal.visible_goal.source, 'atris_mission');
    assert.equal(payload.goal.visible_goal.mission_id, mission.id);
    assert.equal(payload.goal.visible_goal.desired_objective, payload.goal.objective);
    assert.equal(payload.goal.visible_goal.status, 'needs_runtime_write');
    assert.equal(payload.goal.visible_goal.operations.read_current_goal, 'get_goal');
    assert.equal(
      payload.goal.visible_goal.operations.create_when_no_goal,
      'create_goal({ objective: goal.objective })',
    );
    assert.equal(
      payload.goal.visible_goal.operations.ack_after_create,
      `atris mission goal ack ${mission.id} --runtime codex --status active --objective 'codex visible goal mission' --json`,
    );
    assert.equal(
      payload.goal.visible_goal.operations.complete_after_proof,
      'update_goal({ status: "complete" })',
    );
    assert.equal(payload.goal.visible_goal.operations.refresh_next_candidate, 'atris mission goal --json');
    assert.deepEqual(payload.goal.codex_tool_contract, {
      current_policy: 'keep one visible Codex /goal active for the selected Atris mission',
      read_current_goal: 'get_goal',
      complete_current_goal: 'update_goal({ status: "complete" })',
      select_next_goal: 'atris mission goal --json',
      set_next_goal: 'use goal.visible_goal only when get_goal reports no goal for this task',
      visible_goal_bridge: 'goal.visible_goal',
      platform_requirement: 'Codex runtime must create a new task when a completed task needs a different objective.',
      phase_change_refresh: 'continue in this task only while its active objective still matches',
      runtime_tool_sequence: 'get_goal -> if no goal, create_goal({ objective }) -> acknowledge -> do matching work -> update_goal({ status: "complete" }) after proof -> stop this task',
      blocked_without_platform_goal_write: true,
      mission_id: mission.id,
    });
    const state = JSON.parse(fs.readFileSync(payload.state_path, 'utf8'));
    assert.equal(state.schema, 'atris.codex_goal_controller.v1');
    assert.equal(state.action, 'codex_goal_candidate');
    assert.equal(state.goal.mission_id, mission.id);
    const status = fs.readFileSync(payload.status_path, 'utf8');
    assert.match(status, /Codex Goal Controller/);
    assert.match(status, /visible goal: needs_runtime_write/);
    assert.match(status, /visible goal create: create_goal\(\{ objective: goal\.objective \}\)/);
  } finally {
    cleanupTempDir(dir);
  }
});

test('mission goal skips caller-session missions that cannot use the native Codex ack', () => {
  const dir = makeTempDir();
  try {
    fs.mkdirSync(path.join(dir, 'atris'), { recursive: true });
    appendMissionState(dir, {
      id: 'older-codex-goal',
      slug: 'older-codex-goal',
      objective: 'eligible native Codex goal',
      status: 'running',
      runner: 'codex_goal',
      verifier: 'true',
      created_at: '2026-05-01T00:00:00.000Z',
      updated_at: '2026-05-01T00:00:00.000Z',
    });
    appendMissionState(dir, {
      id: 'newer-caller-session',
      slug: 'newer-caller-session',
      objective: 'caller session work with no native goal contract',
      status: 'running',
      runner: 'caller_session',
      verifier: 'true',
      created_at: '2026-05-02T00:00:00.000Z',
      updated_at: '2026-05-02T00:00:00.000Z',
    });

    const selected = selectCodexGoalMission(dir);
    assert.equal(selected.mission.id, 'older-codex-goal');

    const goal = runCli(['mission', 'goal', '--json'], { cwd: dir });
    assert.equal(goal.status, 0, goal.stderr || goal.stdout);
    const payload = JSON.parse(goal.stdout);
    assert.equal(payload.action, 'codex_goal_candidate');
    assert.equal(payload.goal.mission_id, 'older-codex-goal');
    assert.equal(payload.goal.requires_native_goal_start, true);
    assert.match(payload.goal.native_goal_ack_command, /mission goal ack older-codex-goal/);
  } finally {
    cleanupTempDir(dir);
  }
});

test('mission goal emits no native goal when only caller-session work exists', () => {
  const dir = makeTempDir();
  try {
    fs.mkdirSync(path.join(dir, 'atris'), { recursive: true });
    appendMissionState(dir, {
      id: 'caller-session-only',
      slug: 'caller-session-only',
      objective: 'caller session work with no native goal contract',
      status: 'running',
      runner: 'caller_session',
      verifier: 'true',
      created_at: '2026-05-02T00:00:00.000Z',
      updated_at: '2026-05-02T00:00:00.000Z',
    });

    assert.equal(selectCodexGoalMission(dir), null);

    const goal = runCli(['mission', 'goal', '--json'], { cwd: dir });
    assert.equal(goal.status, 0, goal.stderr || goal.stdout);
    const payload = JSON.parse(goal.stdout);
    assert.equal(payload.action, 'no_goal_candidate');
    assert.equal(payload.goal, undefined);
    assert.equal(payload.requires_native_goal_start, undefined);
  } finally {
    cleanupTempDir(dir);
  }
});

test('mission goal skips human-gated ready missions', () => {
  const dir = makeTempDir();
  try {
    fs.mkdirSync(path.join(dir, 'atris'), { recursive: true });
    appendMissionState(dir, {
      id: 'older-codex-work',
      slug: 'older-codex-work',
      objective: 'older executable codex mission',
      status: 'running',
      runner: 'codex_goal',
      verifier: 'true',
      created_at: '2026-05-01T00:00:00.000Z',
      updated_at: '2026-05-01T00:00:00.000Z',
    });
    appendMissionState(dir, {
      id: 'new-human-review',
      slug: 'new-human-review',
      objective: 'new human review mission',
      status: 'ready',
      runner: 'codex_goal',
      verifier: 'true',
      human_asks: ['Keshav approves publish voice and title'],
      created_at: '2026-05-02T00:00:00.000Z',
      updated_at: '2026-05-02T00:00:00.000Z',
    });

    const selected = selectCodexGoalMission(dir);
    assert.equal(selected.mission.id, 'older-codex-work');

    const goal = runCli(['mission', 'goal', '--json'], { cwd: dir });
    assert.equal(goal.status, 0, goal.stderr || goal.stdout);
    const payload = JSON.parse(goal.stdout);
    assert.equal(payload.action, 'codex_goal_candidate');
    assert.equal(payload.goal.mission_id, 'older-codex-work');
  } finally {
    cleanupTempDir(dir);
  }
});

test('mission goal prefers active work over newer ready review work', () => {
  const dir = makeTempDir();
  try {
    fs.mkdirSync(path.join(dir, 'atris'), { recursive: true });
    appendMissionState(dir, {
      id: 'older-codex-work',
      slug: 'older-codex-work',
      objective: 'older executable codex mission',
      status: 'running',
      runner: 'codex_goal',
      verifier: 'true',
      created_at: '2026-05-01T00:00:00.000Z',
      updated_at: '2026-05-01T00:00:00.000Z',
    });
    appendMissionState(dir, {
      id: 'newer-codex-review',
      slug: 'newer-codex-review',
      objective: 'newer codex mission waiting for review',
      status: 'ready',
      runner: 'codex_goal',
      verifier: 'true',
      created_at: '2026-05-02T00:00:00.000Z',
      updated_at: '2026-05-02T00:00:00.000Z',
    });

    const selected = selectCodexGoalMission(dir);
    assert.equal(selected.mission.id, 'older-codex-work');
  } finally {
    cleanupTempDir(dir);
  }

  const atrisDir = makeTempDir();
  try {
    fs.mkdirSync(path.join(atrisDir, 'atris'), { recursive: true });
    appendMissionState(atrisDir, {
      id: 'older-atris-work',
      slug: 'older-atris-work',
      objective: 'older executable atris mission',
      status: 'running',
      runner: 'atris2',
      verifier: 'true',
      created_at: '2026-05-01T00:00:00.000Z',
      updated_at: '2026-05-01T00:00:00.000Z',
    });
    appendMissionState(atrisDir, {
      id: 'newer-atris-review',
      slug: 'newer-atris-review',
      objective: 'newer atris mission waiting for review',
      status: 'ready',
      runner: 'atris2',
      verifier: 'true',
      created_at: '2026-05-02T00:00:00.000Z',
      updated_at: '2026-05-02T00:00:00.000Z',
    });

    const selected = selectAtrisGoalMission(atrisDir);
    assert.equal(selected.mission.id, 'older-atris-work');
  } finally {
    cleanupTempDir(atrisDir);
  }
});

test('mission goal skips agent-certified mission tasks waiting for human accept', { skip: !hasNodeSqlite() && 'node:sqlite unavailable' }, () => {
  const dir = makeTempDir();
  const previousDb = process.env.ATRIS_TASKS_DB;
  let taskDb = null;
  try {
    const taskDbPath = path.join(dir, '.atris', 'tasks.db');
    process.env.ATRIS_TASKS_DB = taskDbPath;
    taskDb = require('../lib/task-db');
    taskDb.close();

    fs.mkdirSync(path.join(dir, 'atris'), { recursive: true });
    const db = taskDb.open();
    const task = taskDb.addTask(db, {
      title: 'Mission XP: certified waiting task',
      status: 'review',
      claimedBy: 'auto-improver',
      tag: 'agent-xp',
      workspaceRoot: taskDb.workspaceRoot(dir),
      metadata: {
        approval_status: 'pending',
        agent_review_pass_count: 2,
        agent_certified: true,
        goal_id: 'human-waiting-codex',
      },
    });

    appendMissionState(dir, {
      id: 'older-codex-work',
      slug: 'older-codex-work',
      objective: 'older executable codex mission',
      status: 'running',
      runner: 'codex_goal',
      verifier: 'true',
      created_at: '2026-05-01T00:00:00.000Z',
      updated_at: '2026-05-01T00:00:00.000Z',
    });
    appendMissionState(dir, {
      id: 'human-waiting-codex',
      slug: 'human-waiting-codex',
      objective: 'certified mission waiting for human accept',
      status: 'ready',
      runner: 'codex_goal',
      verifier: 'true',
      always_on: true,
      task_id: task.id,
      current_task_id: task.id,
      task_ids: [task.id],
      xp_task: {
        task_id: task.id,
        ref: 'CLI-999',
      },
      created_at: '2026-05-02T00:00:00.000Z',
      updated_at: '2026-05-02T00:00:00.000Z',
    });

    const selected = selectCodexGoalMission(dir);
    assert.equal(selected.mission.id, 'older-codex-work');
    const due = selectDueMission(dir);
    assert.equal(due.id, 'older-codex-work');

    const goal = runCli(['mission', 'goal', '--json'], { cwd: dir, env: { ATRIS_TASKS_DB: taskDbPath } });
    assert.equal(goal.status, 0, goal.stderr || goal.stdout);
    const payload = JSON.parse(goal.stdout);
    assert.equal(payload.action, 'codex_goal_candidate');
    assert.equal(payload.goal.mission_id, 'older-codex-work');
  } finally {
    if (taskDb) taskDb.close();
    if (previousDb === undefined) delete process.env.ATRIS_TASKS_DB;
    else process.env.ATRIS_TASKS_DB = previousDb;
    cleanupTempDir(dir);
  }
});

test('mission goal seeds next-move continuation after certified mission waits for human accept', { skip: !hasNodeSqlite() && 'node:sqlite unavailable' }, () => {
  const dir = makeTempDir();
  const previousDb = process.env.ATRIS_TASKS_DB;
  let taskDb = null;
  try {
    const taskDbPath = path.join(dir, '.atris', 'tasks.db');
    process.env.ATRIS_TASKS_DB = taskDbPath;
    taskDb = require('../lib/task-db');
    taskDb.close();

    fs.mkdirSync(path.join(dir, 'atris'), { recursive: true });
    const db = taskDb.open();
    const task = taskDb.addTask(db, {
      title: 'Mission XP: certified waiting task',
      status: 'review',
      claimedBy: 'auto-improver',
      tag: 'agent-xp',
      workspaceRoot: taskDb.workspaceRoot(dir),
      metadata: {
        approval_status: 'pending',
        agent_review_pass_count: 2,
        agent_certified: true,
        goal_id: 'human-waiting-codex',
      },
    });

    appendMissionState(dir, {
      id: 'human-waiting-codex',
      slug: 'human-waiting-codex',
      objective: 'certified mission waiting for human accept',
      status: 'ready',
      runner: 'codex_goal',
      verifier: 'true',
      always_on: true,
      continue_on_complete: true,
      receipt_path: 'atris/runs/proof.json',
      task_id: task.id,
      current_task_id: task.id,
      task_ids: [task.id],
      xp_task: {
        task_id: task.id,
        ref: 'CLI-999',
      },
      created_at: '2026-05-02T00:00:00.000Z',
      updated_at: '2026-05-02T00:00:00.000Z',
    });

    const goal = runCli(['mission', 'goal', '--json'], { cwd: dir, env: { ATRIS_TASKS_DB: taskDbPath } });
    assert.equal(goal.status, 0, goal.stderr || goal.stdout);
    const payload = JSON.parse(goal.stdout);
    assert.equal(payload.action, 'codex_goal_candidate');
    assert.equal(payload.goal.reason, 'next_move_continuation_seeded');
    assert.equal(
      payload.goal.objective,
      'Decide and start the next useful mission after: certified mission waiting for human accept',
    );
    assert.equal(payload.goal.seeded_continuation_goal.inserted, true);
    assert.equal(payload.goal.seeded_continuation_goal.parent.id, 'human-waiting-codex');
    assert.equal(payload.goal.mission_id, payload.goal.seeded_continuation_goal.mission.id);
    assert.equal(payload.goal.seeded_continuation_goal.mission.started_from, 'mission_run_continuation');
    assert.equal(payload.goal.seeded_continuation_goal.mission.continuation_policy, 'choose_next_mission');

    const secondGoal = runCli(['mission', 'goal', '--json'], { cwd: dir, env: { ATRIS_TASKS_DB: taskDbPath } });
    assert.equal(secondGoal.status, 0, secondGoal.stderr || secondGoal.stdout);
    const secondPayload = JSON.parse(secondGoal.stdout);
    assert.equal(secondPayload.goal.mission_id, payload.goal.mission_id);
  } finally {
    if (taskDb) taskDb.close();
    if (previousDb === undefined) delete process.env.ATRIS_TASKS_DB;
    else process.env.ATRIS_TASKS_DB = previousDb;
    cleanupTempDir(dir);
  }
});

test('mission goal ignores completed handoff continuations when seeding the next mission', { skip: !hasNodeSqlite() && 'node:sqlite unavailable' }, () => {
  const dir = makeTempDir();
  const previousDb = process.env.ATRIS_TASKS_DB;
  let taskDb = null;
  try {
    const taskDbPath = path.join(dir, '.atris', 'tasks.db');
    process.env.ATRIS_TASKS_DB = taskDbPath;
    taskDb = require('../lib/task-db');
    taskDb.close();

    fs.mkdirSync(path.join(dir, 'atris'), { recursive: true });
    const db = taskDb.open();
    const staleTask = taskDb.addTask(db, {
      title: 'Mission XP: stale parent waiting',
      status: 'review',
      claimedBy: 'auto-improver',
      tag: 'agent-xp',
      workspaceRoot: taskDb.workspaceRoot(dir),
      metadata: {
        approval_status: 'pending',
        agent_review_pass_count: 2,
        agent_certified: true,
        goal_id: 'stale-parent',
      },
    });
    const currentTask = taskDb.addTask(db, {
      title: 'Mission XP: current planning waiting',
      status: 'review',
      claimedBy: 'auto-improver',
      tag: 'agent-xp',
      workspaceRoot: taskDb.workspaceRoot(dir),
      metadata: {
        approval_status: 'pending',
        agent_review_pass_count: 2,
        agent_certified: true,
        goal_id: 'current-planning',
      },
    });

    appendMissionState(dir, {
      id: 'current-planning',
      slug: 'current-planning',
      objective: 'current certified planning mission',
      status: 'planning',
      runner: 'codex_goal',
      continue_on_complete: true,
      task_id: currentTask.id,
      current_task_id: currentTask.id,
      task_ids: [currentTask.id],
      xp_task: {
        task_id: currentTask.id,
        ref: 'CLI-1000',
      },
      created_at: '2026-05-02T00:00:00.000Z',
      updated_at: '2026-05-02T00:00:00.000Z',
    });
    appendMissionState(dir, {
      id: 'stale-parent',
      slug: 'stale-parent',
      objective: 'stale parent mission',
      status: 'ready',
      runner: 'codex_goal',
      continue_on_complete: true,
      continuation_seeded_mission_id: 'stale-continuation',
      task_id: staleTask.id,
      current_task_id: staleTask.id,
      task_ids: [staleTask.id],
      xp_task: {
        task_id: staleTask.id,
        ref: 'CLI-999',
      },
      created_at: '2026-05-03T00:00:00.000Z',
      updated_at: '2026-05-03T00:00:00.000Z',
    });
    appendMissionState(dir, {
      id: 'stale-continuation',
      slug: 'stale-continuation',
      objective: 'Decide and start the next useful mission after: stale parent mission',
      status: 'complete',
      runner: 'codex_goal',
      started_from: 'mission_run_continuation',
      continuation_policy: 'choose_next_mission',
      parent_mission_id: 'stale-parent',
      continued_by_mission_id: 'already-started',
      created_at: '2026-05-03T00:01:00.000Z',
      updated_at: '2026-05-03T00:01:00.000Z',
    });

    const goal = runCli(['mission', 'goal', '--json'], { cwd: dir, env: { ATRIS_TASKS_DB: taskDbPath } });
    assert.equal(goal.status, 0, goal.stderr || goal.stdout);
    const payload = JSON.parse(goal.stdout);
    assert.equal(payload.action, 'codex_goal_candidate');
    assert.equal(payload.goal.reason, 'next_move_continuation_seeded');
    assert.equal(payload.goal.seeded_continuation_goal.parent.id, 'current-planning');
    assert.notEqual(payload.goal.mission_id, 'stale-continuation');
    assert.equal(
      payload.goal.objective,
      'Decide and start the next useful mission after: current certified planning mission',
    );
  } finally {
    if (taskDb) taskDb.close();
    if (previousDb === undefined) delete process.env.ATRIS_TASKS_DB;
    else process.env.ATRIS_TASKS_DB = previousDb;
    cleanupTempDir(dir);
  }
});

test('mission goal skips blocked caller-session missions', () => {
  const dir = makeTempDir();
  try {
    fs.mkdirSync(path.join(dir, 'atris'), { recursive: true });
    appendMissionState(dir, {
      id: 'old-codex-due',
      slug: 'old-codex-due',
      objective: 'old codex goal mission',
      status: 'running',
      runner: 'codex_goal',
      verifier: 'true',
      created_at: '2026-05-01T00:00:00.000Z',
      updated_at: '2026-05-01T00:00:00.000Z',
    });
    appendMissionState(dir, {
      id: 'current-codex-due',
      slug: 'current-codex-due',
      objective: 'current codex goal mission',
      status: 'blocked',
      runner: 'codex_goal',
      verifier: 'true',
      created_at: '2026-05-02T00:00:00.000Z',
      updated_at: '2026-05-02T00:00:00.000Z',
    });

    const selected = selectCodexGoalMission(dir);
    assert.equal(selected.mission.id, 'old-codex-due');
    assert.equal(selected.reason, 'due');
  } finally {
    cleanupTempDir(dir);
  }
});

test('mission goal selects the next active mission after the prior goal mission is complete', () => {
  const dir = makeTempDir();
  try {
    fs.mkdirSync(path.join(dir, 'atris'), { recursive: true });
    const first = startMission(dir, 'completed codex goal mission');
    const complete = runCli([
      'mission',
      'complete',
      first.id,
      '--proof',
      'done',
      '--json',
    ], { cwd: dir });
    assert.equal(complete.status, 0, complete.stderr || complete.stdout);

    const secondStarted = runCli([
      'mission',
      'start',
      '--no-verify',
      'replacement codex goal mission',
      '--owner',
      'mission-lead',
      '--runner',
      'codex_goal',
      '--verify',
      'node -e "process.exit(0)"',
      '--json',
    ], { cwd: dir });
    assert.equal(secondStarted.status, 0, secondStarted.stderr || secondStarted.stdout);
    const second = JSON.parse(secondStarted.stdout).mission;

    const goal = runCli(['mission', 'goal', '--json'], { cwd: dir });
    assert.equal(goal.status, 0, goal.stderr || goal.stdout);
    const payload = JSON.parse(goal.stdout);
    assert.equal(payload.action, 'codex_goal_candidate');
    assert.equal(payload.goal.mission_id, second.id);
    assert.equal(payload.goal.mission_objective, 'replacement codex goal mission');
    assert.notEqual(payload.goal.mission_id, first.id);
  } finally {
    cleanupTempDir(dir);
  }
});

test('mission completion automatically refreshes Codex goal controller to next mission', () => {
  const dir = makeTempDir();
  try {
    fs.mkdirSync(path.join(dir, 'atris'), { recursive: true });
    const firstStarted = runCli([
      'mission',
      'start',
      '--no-verify',
      'first codex goal mission',
      '--owner',
      'mission-lead',
      '--runner',
      'codex_goal',
      '--verify',
      'node -e "process.exit(0)"',
      '--json',
    ], { cwd: dir });
    assert.equal(firstStarted.status, 0, firstStarted.stderr || firstStarted.stdout);
    const first = JSON.parse(firstStarted.stdout).mission;

    const secondStarted = runCli([
      'mission',
      'start',
      '--no-verify',
      'next codex goal mission',
      '--owner',
      'mission-lead',
      '--runner',
      'codex_goal',
      '--verify',
      'node -e "process.exit(0)"',
      '--json',
    ], { cwd: dir });
    assert.equal(secondStarted.status, 0, secondStarted.stderr || secondStarted.stdout);
    const second = JSON.parse(secondStarted.stdout).mission;

    ackNativeCodexGoal(dir, first);

    // Completion gate requires verifier evidence: pass the verifier first.
    const ticked = runCli(['mission', 'tick', first.id, '--verify', '--json'], { cwd: dir });
    assert.equal(ticked.status, 0, ticked.stderr || ticked.stdout);

    const completed = runCli([
      'mission',
      'complete',
      first.id,
      '--proof',
      'done',
      '--json',
    ], { cwd: dir });
    assert.equal(completed.status, 0, completed.stderr || completed.stdout);
    const payload = JSON.parse(completed.stdout);
    assert.equal(payload.mission.status, 'complete');
    assert.equal(payload.codex_goal_state.action, 'codex_goal_candidate');
    assert.equal(payload.codex_goal_state.goal.mission_id, second.id);

    const state = JSON.parse(fs.readFileSync(path.join(dir, '.atris', 'state', 'codex_goal.json'), 'utf8'));
    assert.equal(state.goal.mission_id, second.id);
    assert.notEqual(state.goal.mission_id, first.id);
  } finally {
    cleanupTempDir(dir);
  }
});

test('mission goal heartbeat refreshes controller state without heavy work', () => {
  const dir = makeTempDir();
  try {
    fs.mkdirSync(path.join(dir, 'atris'), { recursive: true });
    const started = runCli([
      'mission',
      'start',
      '--no-verify',
      'heartbeat codex goal mission',
      '--owner',
      'mission-lead',
      '--runner',
      'codex_goal',
      '--verify',
      'node -e "process.exit(0)"',
      '--json',
    ], { cwd: dir });
    assert.equal(started.status, 0, started.stderr || started.stdout);
    const mission = JSON.parse(started.stdout).mission;

    const heartbeat = runCli(['mission', 'goal', '--heartbeat', '--json'], { cwd: dir });
    assert.equal(heartbeat.status, 0, heartbeat.stderr || heartbeat.stdout);
    const payload = JSON.parse(heartbeat.stdout);
    assert.equal(payload.action, 'codex_goal_heartbeat');
    assert.equal(payload.goal.mission_id, mission.id);
    assert.equal(payload.heartbeat.due, true);
    assert.equal(payload.heartbeat.seconds_until_due, 0);
    assert.equal(payload.heartbeat.recommended_sleep_seconds, 0);
    assert.equal(payload.heartbeat.heavy_work_performed, false);
    assert.match(payload.heartbeat.next_heavy_command, /create_goal/);
    assert.match(payload.heartbeat.next_heavy_command, new RegExp(`mission goal ack ${mission.id}`));

    const state = JSON.parse(fs.readFileSync(payload.state_path, 'utf8'));
    assert.equal(state.action, 'codex_goal_heartbeat');
    assert.equal(state.heartbeat.heavy_work_performed, false);
    assert.equal(state.goal.mission_id, mission.id);
    assert.equal(state.goal.visible_goal.status, 'needs_runtime_write');
    assert.equal(state.goal.requires_native_goal_start, true);
  } finally {
    cleanupTempDir(dir);
  }
});

test('mission goal normalizes engine mission owners into functional owners', () => {
  const dir = makeTempDir();
  try {
    fs.mkdirSync(path.join(dir, 'atris'), { recursive: true });
    appendMissionState(dir, {
      id: 'mission-engine-owned-signals',
      objective: 'Watch chat log task signals and infer the next bounded action',
      owner: 'codex',
      runner: 'codex_goal',
      lane: 'code',
      status: 'planning',
      verifier: 'node -e "process.exit(0)"',
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    });

    const goal = runCli(['mission', 'goal', '--json'], { cwd: dir });
    assert.equal(goal.status, 0, goal.stderr || goal.stdout);
    const payload = JSON.parse(goal.stdout);
    assert.equal(payload.goal.owner, 'signal-scout');
    assert.equal(payload.goal.executed_by, 'codex');
    assert.equal(payload.goal.task_spine.owner, 'signal-scout');
    assert.equal(payload.goal.task_spine.requested_owner, 'codex');
    assert.equal(payload.goal.task_spine.executed_by, 'codex');
    assert.equal(payload.goal.task_spine.owner_resolution, 'engine_owner_resolved_by_task_signal');
    assert.equal(payload.mission.owner, 'signal-scout');
    assert.equal(payload.mission.requested_owner, 'codex');
    assert.equal(payload.mission.executed_by, 'codex');
    assert.match(payload.goal.next_command, /create_goal/);
    assert.match(payload.goal.next_command, /mission goal ack mission-engine-owned-signals/);
    assert.equal(payload.goal.requires_native_goal_start, true);
    assert.equal(payload.goal.task_spine.ensure_task_command, 'atris mission attach-task mission-engine-owned-signals --json');
  } finally {
    cleanupTempDir(dir);
  }
});

test('mission goal-loop attaches task spine before due mission work', () => {
  if (!hasNodeSqlite()) return;
  const dir = makeTempDir();
  const env = { ATRIS_TASKS_DB: path.join(dir, 'tasks.db'), ATRIS_AGENT_ID: 'mission-lead' };
  try {
    fs.mkdirSync(path.join(dir, 'atris'), { recursive: true });
    const started = runCli([
      'mission',
      'start',
      '--no-verify',
      'loop setup codex goal mission',
      '--owner',
      'mission-lead',
      '--runner',
      'codex_goal',
      '--verify',
      'node -e "process.exit(0)"',
      '--json',
    ], { cwd: dir, env });
    assert.equal(started.status, 0, started.stderr || started.stdout);
    const mission = JSON.parse(started.stdout).mission;

    const waiting = runCli(['mission', 'goal-loop', '--max-iterations', '1', '--no-claude', '--json'], { cwd: dir, env });
    assert.equal(waiting.status, 0, waiting.stderr || waiting.stdout);
    const waitingPayload = JSON.parse(waiting.stdout);
    assert.equal(waitingPayload.action, 'codex_goal_loop');
    assert.equal(waitingPayload.heavy_runs, 0);
    assert.equal(waitingPayload.setup_runs, 0);
    assert.equal(waitingPayload.events[0].heartbeat.goal.requires_native_goal_start, true);
    assert.equal(waitingPayload.events[0].run, undefined);

    ackNativeCodexGoal(dir, mission, env);

    const loop = runCli(['mission', 'goal-loop', '--max-iterations', '1', '--no-claude', '--json'], { cwd: dir, env });
    assert.equal(loop.status, 0, loop.stderr || loop.stdout);
    const payload = JSON.parse(loop.stdout);
    assert.equal(payload.action, 'codex_goal_loop');
    assert.equal(payload.iterations, 1);
    assert.equal(payload.heavy_runs, 0);
    assert.equal(payload.setup_runs, 1);
    assert.equal(payload.events[0].heartbeat.goal.next_command, `atris mission attach-task ${mission.id} --json`);
    assert.equal(payload.events[0].run.action, 'mission_attach_task');
    assert.equal(payload.events[0].run.payload.action, 'mission_task_spine_attached');
    assert.equal(payload.events[0].run.payload.task_spine.goal_id, mission.id);
    assert.equal(payload.events[0].after_run.goal.task_spine.has_task, true);
    assert.equal(payload.events[0].after_run.goal.next_command, 'atris mission run --due --max-ticks 1 --complete-on-pass');
    assert.equal(payload.final_state.goal.task_spine.has_task, true);
    assert.equal(payload.final_state.goal.next_command, 'atris mission run --due --max-ticks 1 --complete-on-pass');
  } finally {
    cleanupTempDir(dir);
  }
});

test('mission goal-loop runs due mission work once and refreshes final state', () => {
  if (!hasNodeSqlite()) return;
  const dir = makeTempDir();
  const env = { ATRIS_TASKS_DB: path.join(dir, 'tasks.db'), ATRIS_AGENT_ID: 'mission-lead' };
  try {
    fs.mkdirSync(path.join(dir, 'atris'), { recursive: true });
    const started = runCli([
      'mission',
      'start',
      '--no-verify',
      'loop due codex goal mission',
      '--owner',
      'mission-lead',
      '--runner',
      'codex_goal',
      '--verify',
      'node -e "process.exit(0)"',
      '--xp-task',
      '--json',
    ], { cwd: dir, env });
    assert.equal(started.status, 0, started.stderr || started.stdout);
    const mission = JSON.parse(started.stdout).mission;

    ackNativeCodexGoal(dir, mission, env);

    const loop = runCli(['mission', 'goal-loop', '--max-iterations', '1', '--no-claude', '--json'], { cwd: dir, env });
    assert.equal(loop.status, 0, loop.stderr || loop.stdout);
    const payload = JSON.parse(loop.stdout);
    assert.equal(payload.action, 'codex_goal_loop');
    assert.equal(payload.iterations, 1);
    assert.equal(payload.heavy_runs, 1);
    assert.equal(payload.setup_runs, 0);
    assert.equal(payload.events[0].heartbeat.goal.mission_id, mission.id);
    assert.equal(payload.events[0].heartbeat.heartbeat.due, true);
    assert.equal(payload.events[0].run.action, 'mission_run_due');
    assert.equal(payload.events[0].run.payload.action, 'mission_run');
    assert.equal(payload.events[0].run.payload.mission.id, mission.id);
    assert.equal(payload.events[0].run.payload.mission.status, 'ready');
    assert.equal(payload.final_state.action, 'codex_goal_heartbeat');
    assert.equal(payload.final_state.goal.mission_id, mission.id);
    assert.equal(payload.final_state.goal.mission_status, 'ready');
    assert.match(payload.final_state.goal.next_command, new RegExp(`^atris task current-step --goal-id ${mission.id}`));
  } finally {
    cleanupTempDir(dir);
  }
});

test('mission goal-loop does not schedule work in a completed Codex task', () => {
  const dir = makeTempDir();
  try {
    fs.mkdirSync(path.join(dir, 'atris'), { recursive: true });
    appendMissionState(dir, {
      id: 'scheduled-mission-needs-new-task',
      slug: 'scheduled-mission-needs-new-task',
      objective: 'monitor the next due signal',
      owner: 'mission-lead',
      status: 'running',
      runner: 'codex_goal',
      verifier: 'node -e "process.exit(0)"',
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    });

    const loop = runCli([
      'mission',
      'goal-loop',
      '--max-iterations',
      '2',
      '--no-claude',
      '--native-goal-status',
      'complete',
      '--native-goal-objective',
      'finished original task',
      '--json',
    ], { cwd: dir });
    assert.equal(loop.status, 2, loop.stderr || loop.stdout);
    const payload = JSON.parse(loop.stdout);
    assert.equal(payload.ok, false);
    assert.equal(payload.status, 'completed_task_closed');
    assert.equal(payload.iterations, 1);
    assert.equal(payload.heavy_runs, 0);
    assert.equal(payload.setup_runs, 0);
    assert.equal(payload.events[0].run, undefined);
    assert.equal(payload.final_state.action, 'completed_task_closed');
    assert.match(payload.next_action, /new Codex task/);
  } finally {
    cleanupTempDir(dir);
  }
});

test('mission goal reports no candidate when no mission is active', () => {
  const dir = makeTempDir();
  try {
    fs.mkdirSync(path.join(dir, 'atris'), { recursive: true });
    const mission = startMission(dir, 'finished codex goal');
    const stop = runCli(['mission', 'stop', mission.id, '--reason', 'done', '--json'], { cwd: dir });
    assert.equal(stop.status, 0, stop.stderr || stop.stdout);

    const goal = runCli(['mission', 'goal', '--json'], { cwd: dir });
    assert.equal(goal.status, 0, goal.stderr || goal.stdout);
    const payload = JSON.parse(goal.stdout);
    assert.equal(payload.ok, true);
    assert.equal(payload.action, 'no_goal_candidate');
    assert.equal(payload.mission, null);
    assert.equal(fs.realpathSync(payload.state_path), fs.realpathSync(path.join(dir, '.atris', 'state', 'codex_goal.json')));
    const state = JSON.parse(fs.readFileSync(payload.state_path, 'utf8'));
    assert.equal(state.action, 'no_goal_candidate');
    assert.equal(state.mission, null);
  } finally {
    cleanupTempDir(dir);
  }
});

test('always-on missions become due again after cadence even after verifier passes', () => {
  const dir = makeTempDir();
  try {
    fs.mkdirSync(path.join(dir, 'atris'), { recursive: true });
    const started = runCli([
      'mission',
      'start',
      '--no-verify',
      'recurring mission',
      '--owner',
      'mission-lead',
      '--runner',
      'codex_goal',
      '--verify',
      'node -e "process.exit(0)"',
      '--always-on',
      '--cadence',
      '1h',
      '--json',
    ], { cwd: dir });
    assert.equal(started.status, 0, started.stderr || started.stdout);
    const mission = JSON.parse(started.stdout).mission;
    ackNativeCodexGoal(dir, mission);

    const firstRun = runCli(['mission', 'run', '--due', '--no-claude', '--max-ticks', '1', '--complete-on-pass', '--json'], { cwd: dir });
    assert.equal(firstRun.status, 0, firstRun.stderr || firstRun.stdout);
    const firstPayload = JSON.parse(firstRun.stdout);
    assert.equal(firstPayload.mission.status, 'ready');
    assert.equal(firstPayload.ticks[0].tick_index, 1);
    assert.equal(firstPayload.mission.last_tick_index, 1);
    assert.equal(firstPayload.mission.verifier_result.passed, true);

    const heartbeat = runCli(['mission', 'goal', '--heartbeat', '--json'], { cwd: dir });
    assert.equal(heartbeat.status, 0, heartbeat.stderr || heartbeat.stdout);
    const heartbeatPayload = JSON.parse(heartbeat.stdout);
    assert.equal(heartbeatPayload.goal.mission_id, firstPayload.mission.id);
    assert.equal(heartbeatPayload.goal.reason, 'active');
    assert.equal(heartbeatPayload.heartbeat.due, false);
    assert.equal(heartbeatPayload.heartbeat.next_heavy_command, `atris mission attach-task ${firstPayload.mission.id} --json`);

    const afterCadence = new Date(Date.parse(firstPayload.mission.last_tick_at) + (60 * 60 * 1000) + 1000);
    const dueAgain = selectDueMission(dir, afterCadence);
    assert.equal(dueAgain.id, firstPayload.mission.id);

    const secondRun = runCli(['mission', 'run', firstPayload.mission.id, '--no-claude', '--max-ticks', '1', '--complete-on-pass', '--json'], { cwd: dir });
    assert.equal(secondRun.status, 0, secondRun.stderr || secondRun.stdout);
    const secondPayload = JSON.parse(secondRun.stdout);
    assert.equal(secondPayload.mission.status, 'ready');
    assert.equal(secondPayload.ticks[0].tick_index, 2);
    assert.equal(secondPayload.mission.last_tick_index, 2);
  } finally {
    cleanupTempDir(dir);
  }
});

test('manual always-on missions do not auto-rerun after verifier passes', () => {
  const dir = makeTempDir();
  try {
    fs.mkdirSync(path.join(dir, 'atris'), { recursive: true });
    const started = runCli([
      'mission',
      'start',
      '--no-verify',
      'manual no-op mission',
      '--owner',
      'mission-lead',
      '--verify',
      'node -e "process.exit(0)"',
      '--always-on',
      '--json',
    ], { cwd: dir });
    assert.equal(started.status, 0, started.stderr || started.stdout);

    const firstRun = runCli(['mission', 'run', '--due', '--no-claude', '--max-ticks', '1', '--complete-on-pass', '--json'], { cwd: dir });
    assert.equal(firstRun.status, 0, firstRun.stderr || firstRun.stdout);
    const firstPayload = JSON.parse(firstRun.stdout);
    assert.equal(firstPayload.mission.status, 'ready');
    assert.equal(firstPayload.mission.verifier_result.passed, true);
    assert.equal(selectDueMission(dir), null);

    const goal = runCli(['mission', 'goal', '--json'], { cwd: dir });
    assert.equal(goal.status, 0, goal.stderr || goal.stdout);
    assert.equal(JSON.parse(goal.stdout).action, 'no_goal_candidate');

    const directRun = runCli(['mission', 'run', firstPayload.mission.id, '--no-claude', '--max-ticks', '1', '--complete-on-pass', '--json'], { cwd: dir });
    assert.equal(directRun.status, 0, directRun.stderr || directRun.stdout);
    const directPayload = JSON.parse(directRun.stdout);
    assert.equal(directPayload.mission.status, 'ready');
    assert.equal(directPayload.ticks[0].tick_index, 2);
  } finally {
    cleanupTempDir(dir);
  }
});

test('mission lock busy errors are JSON-readable', () => {
  const dir = makeTempDir();
  try {
    fs.mkdirSync(path.join(dir, 'atris'), { recursive: true });
    const mission = startMission(dir, 'lock busy mission');
    const lockPath = path.join(dir, '.atris', 'state', `mission-${mission.id}.lock`);
    fs.mkdirSync(path.dirname(lockPath), { recursive: true });
    fs.writeFileSync(lockPath, JSON.stringify({
      pid: process.pid,
      started_at: '2026-05-09T00:00:00.000Z',
    }), 'utf8');

    for (const [name, args] of [
      ['run', ['mission', 'run', mission.id, '--no-claude', '--json']],
      ['tick', ['mission', 'tick', mission.id, '--json']],
    ]) {
      const result = runCli(args, { cwd: dir });
      assert.equal(result.status, 3, name);
      assert.equal(result.stderr, '', name);
      const payload = JSON.parse(result.stdout);
      assert.equal(payload.ok, false, name);
      if (name === 'run') {
        assert.equal(jsonErrorDetail(payload), `another driver is already running mission ${mission.id} (pid ${process.pid})`);
      } else {
        assert.match(jsonErrorDetail(payload), new RegExp(`\\[mission ${name}\\] lock busy`), name);
      }
    }

    const humanRun = runCli(['mission', 'run', mission.id, '--no-claude'], { cwd: dir });
    assert.equal(humanRun.status, 3);
    assert.equal(humanRun.stdout, '');
    assert.match(humanRun.stderr, new RegExp(`another driver is already running mission ${mission.id} \\(pid ${process.pid}\\)`));
  } finally {
    cleanupTempDir(dir);
  }
});

test('mission lock reaps a dead owner before acquiring', () => {
  const dir = makeTempDir();
  try {
    fs.mkdirSync(path.join(dir, 'atris'), { recursive: true });
    const mission = startMission(dir, 'dead lock recovery mission');
    const lockFile = path.join(dir, '.atris', 'state', `mission-${mission.id}.lock`);
    fs.writeFileSync(lockFile, JSON.stringify({
      pid: 2147483647,
      started_at: '2026-07-11T00:00:00.000Z',
      mission_id: mission.id,
    }), 'utf8');

    const tick = runCli([
      'mission', 'tick', mission.id, '--summary', 'Recovered the interrupted mission lock, so work can continue without manual file cleanup.', '--json',
    ], { cwd: dir });
    assert.equal(tick.status, 0, tick.stderr || tick.stdout);
    assert.equal(JSON.parse(tick.stdout).mission.last_tick_index, 1);
    assert.equal(fs.existsSync(lockFile), false);
  } finally {
    cleanupTempDir(dir);
  }
});

test('mission help documents status filters', () => {
  const dir = makeTempDir();
  try {
    const help = runCli(['mission', '--help'], { cwd: dir });
    assert.equal(help.status, 0, help.stderr || help.stdout);
    assert.match(help.stdout, /Usage: atris mission/);
    assert.match(help.stdout, /Keep working on one goal/);
    assert.match(help.stdout, /atris spaceship|atris autopilot/);
    assert.doesNotMatch(help.stdout, /Autonomy recipe:|Backend\/web agents:|missions\.jsonl/);

    const full = runCli(['mission', 'help', '--full'], { cwd: dir });
    assert.equal(full.status, 0, full.stderr || full.stdout);
    assert.match(full.stdout, /mission status \[id\] \[--status <state>\] \[--limit <n>\] \[--local\] \[--json\]/);
    assert.match(full.stdout, /mission attach-task <id> \[--json\]/);
    assert.match(full.stdout, /mission report \[id\] \[--limit <n>\] \[--local\] \[--json\]/);
    assert.match(full.stdout, /mission timeline \[id\] \[--limit <n>\] \[--all\] \[--prune-preview\] \[--write\] \[--json\]/);
    assert.match(full.stdout, /rolls up sibling git-worktree missions/);
    assert.match(full.stdout, /mission goal \[--runtime codex\|atris\] \[--heartbeat\] \[--native-goal-status active\|paused\|usageLimited\|complete\] \[--native-goal-objective "\.\.\."\] \[--manual-ack\] \[--allow-native-goal-supersede\] \[--json\]/);
    assert.match(full.stdout, /mission goal ack <id> --runtime codex --status active --objective "<objective>" --json/);
    assert.match(full.stdout, /mission goal-loop \[--max-wall 28800\] \[--max-iterations 32\] \[--no-claude\] \[--native-goal-status active\|paused\|usageLimited\|complete\] \[--native-goal-objective "\.\.\."\] \[--dry-run\] \[--once\] \[--json\]/);
    assert.match(full.stdout, /mission tick <id> \[--verify \["cmd"\]\] \[--complete-on-pass\] \[--self-drive\] \[--summary "\.\.\."\]\n\s+\[--native-goal-status active\|paused\|usageLimited\] \[--native-goal-objective "\.\.\."\] \[--json\]/);
    assert.match(full.stdout, /--spend-full-budget\|--use-whole-budget\|--stop-when-done/);
    assert.match(full.stdout, /--preflight\|--no-preflight\|--room-preflight\|--no-room-preflight/);
    assert.match(full.stdout, /short time like "20 minutes" means finish early/);
    assert.match(full.stdout, /long\/sleep time like "5 hours" keeps using the budget/);
    assert.match(full.stdout, /Autonomy recipe:/);
    assert.match(full.stdout, /Codex sessions: read native get_goal, then pass its status into atris mission goal --native-goal-status <status>/);
    assert.match(full.stdout, /Overnight controller: atris mission goal --heartbeat --json/);
    assert.match(full.stdout, /Bounded overnight runner: atris mission goal-loop --max-wall 28800 --no-claude --json/);
    assert.match(full.stdout, /Headless: start with --runner claude --cadence "15m" --always-on/);
    assert.match(full.stdout, /Backend\/web agents:/);
    assert.match(full.stdout, /--status active shows planning\/running\/ready\/paused\/blocked missions/);

    for (const args of [['mission', 'status', '--help'], ['mission', 'status', '-h'], ['mission', 'status', 'help']]) {
      const statusHelp = runCli(args, { cwd: dir });
      assert.equal(statusHelp.status, 0, statusHelp.stderr || statusHelp.stdout);
      assert.match(statusHelp.stdout, /^Usage: atris mission status \[id\]/);
      assert.match(statusHelp.stdout, /remaining budget, next action, and proof inspection command/);
      assert.doesNotMatch(statusHelp.stderr, /Mission .* not found/);
    }
    for (const subcommand of ['report', 'timeline']) {
      for (const helpArg of ['--help', '-h', 'help']) {
        const subcommandHelp = runCli(['mission', subcommand, helpArg], { cwd: dir });
        assert.equal(subcommandHelp.status, 0, subcommandHelp.stderr || subcommandHelp.stdout);
        assert.match(subcommandHelp.stdout, new RegExp(`^Usage: atris mission ${subcommand}`));
        assert.doesNotMatch(subcommandHelp.stderr, /Mission .* not found/);
      }
    }
    for (const subcommand of ['doctor', 'watch']) {
      for (const helpArg of ['--help', '-h', 'help']) {
        const subcommandHelp = runCli(['mission', subcommand, helpArg], { cwd: dir });
        assert.equal(subcommandHelp.status, 0, subcommandHelp.stderr || subcommandHelp.stdout);
        assert.match(subcommandHelp.stdout, new RegExp(`^Usage: atris mission ${subcommand}`));
        assert.doesNotMatch(subcommandHelp.stdout, /Mission doctor:|problem\(s\) across/);
        assert.doesNotMatch(subcommandHelp.stderr, /Mission .* not found/);
      }
    }
    for (const subcommand of ['layers', 'prune-runs']) {
      for (const helpArg of ['--help', '-h', 'help']) {
        const subcommandHelp = runCli(['mission', subcommand, helpArg], { cwd: dir });
        assert.equal(subcommandHelp.status, 0, subcommandHelp.stderr || subcommandHelp.stdout);
        assert.match(subcommandHelp.stdout, new RegExp(`^Usage: atris mission ${subcommand}`));
        assert.doesNotMatch(subcommandHelp.stdout, /Layer growth curve:|Landing:\n  Changed:/);
      }
    }
    for (const subcommand of ['goal', 'goal-loop']) {
      for (const helpArg of ['--help', '-h', 'help']) {
        const stateFile = path.join(dir, '.atris', 'state', 'codex_goal.json');
        fs.rmSync(stateFile, { force: true });
        const subcommandHelp = runCli(['mission', subcommand, helpArg], { cwd: dir });
        assert.equal(subcommandHelp.status, 0, subcommandHelp.stderr || subcommandHelp.stdout);
        assert.match(subcommandHelp.stdout, new RegExp(`^Usage: atris mission ${subcommand}`));
        assert.match(subcommandHelp.stdout, /Help is read-only/);
        assert.equal(fs.existsSync(stateFile), false);
        assert.doesNotMatch(subcommandHelp.stdout, /Codex \/goal:|"ran_heavy_work":true/);
      }
    }
    // These mutating verbs used to fall through to the handler on --help:
    // `mission stop <id> --help` resolved the id and STOPPED the mission. The
    // dangerous form carries an id before the flag, so test that shape — a
    // regression would resolve the (non-existent) id and print "not found"
    // instead of usage.
    for (const subcommand of ['stop', 'complete', 'attach-task', 'ping']) {
      for (const args of [
        ['mission', subcommand, 'mission-9999-99-99-none', '--help'],
        ['mission', subcommand, 'mission-9999-99-99-none', '-h'],
        ['mission', subcommand, 'help'],
      ]) {
        const h = runCli(args, { cwd: dir });
        assert.equal(h.status, 0, `${args.join(' ')}: ${h.stderr || h.stdout}`);
        assert.match(h.stdout, new RegExp(`^Usage: atris mission ${subcommand}`));
        assert.doesNotMatch(`${h.stdout}\n${h.stderr}`, /not found/);
      }
    }
  } finally {
    cleanupTempDir(dir);
  }
});

test('mission start/run/tick help variants print usage, exit 0, and create no state', () => {
  if (!hasNodeSqlite()) return;
  const cases = [
    ['mission', 'start', '--help'],
    ['mission', 'start', '-h'],
    ['mission', 'start', 'help'],
    ['mission', 'run', '--help'],
    ['mission', 'tick', '--help'],
  ];
  for (const args of cases) {
    const dir = makeTempDir();
    const dbPath = path.join(dir, 'tasks.db');
    try {
      fs.mkdirSync(path.join(dir, 'atris'), { recursive: true });
      fs.mkdirSync(path.join(dir, '.atris', 'state'), { recursive: true });
      const result = runCli(args, { cwd: dir, env: { ATRIS_TASKS_DB: dbPath, NODE_NO_WARNINGS: '1' } });
      assert.equal(result.status, 0, `${args.join(' ')} exit: ${result.stderr || result.stdout}`);
      assert.match(result.stdout, /atris mission/, `${args.join(' ')} stdout: ${result.stdout}`);

      const missionsPath = path.join(dir, '.atris', 'state', 'missions.jsonl');
      assert.equal(fs.existsSync(missionsPath) && fs.statSync(missionsPath).size > 0, false, `${args.join(' ')} created mission state`);

      if (fs.existsSync(dbPath)) {
        const db = taskStore.open(dbPath);
        const tasks = taskStore.listTasks(db, { workspaceRoot: taskStore.workspaceRoot(dir) });
        taskStore.close();
        assert.equal(tasks.length, 0, `${args.join(' ')} created task rows`);
      }
    } finally {
      cleanupTempDir(dir);
    }
  }
});

test('a missing-id hint never walks the system temp folder and stops after its scan limit', () => {
  const { listSiblingWorkspaceMissionHints } = require('../commands/mission');
  const parent = makeTempDir();
  try {
    for (const name of ['a-workspace', 'b-workspace']) {
      appendMissionState(path.join(parent, name), { id: 'mission-far-away', slug: 'far-away', objective: 'Far away', status: 'running', updated_at: '2026-07-02T00:00:00.000Z' });
    }
    const here = path.join(parent, 'here');
    fs.mkdirSync(here);
    assert.equal(listSiblingWorkspaceMissionHints('mission-far-away', here).length, 2);
    assert.deepEqual(listSiblingWorkspaceMissionHints('mission-far-away', here, 5, { tmpRoot: parent }), [], 'the temp folder is never scanned');
    assert.ok(listSiblingWorkspaceMissionHints('mission-far-away', here, 5, { scanLimit: 1 }).length <= 1, 'the scan stops at its limit');
  } finally {
    fs.rmSync(parent, { recursive: true, force: true });
  }
});
