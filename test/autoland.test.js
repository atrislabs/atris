const test = require('./helpers/test-part').splitTests('1/8');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const repoRoot = path.resolve(__dirname, '..');
const cliPath = path.join(repoRoot, 'bin', 'atris.js');
const autoland = require('../lib/autoland');
const { evaluateAutoAccept } = require('../lib/auto-accept-certified');
const { withTaskReadyResult } = require('./helpers/task-result');
const VERIFIED_DIFF_CHECK = 'node --test verify.test.js && git diff --check';

function makeTempRepo() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-autoland-test-'));
  const repo = path.join(base, 'repo');
  fs.mkdirSync(repo, { recursive: true });
  runGit(['init', '-b', 'master'], repo);
  runGit(['config', 'user.email', 'test@example.com'], repo);
  runGit(['config', 'user.name', 'Test'], repo);
  fs.writeFileSync(path.join(repo, 'README.md'), '# fixture\n');
  fs.writeFileSync(path.join(repo, 'verify.test.js'), "require('node:test')('readme exists', () => { require('node:assert/strict').match(require('node:fs').readFileSync('README.md', 'utf8'), /^# fixture/); });\n");
  runGit(['add', '.'], repo);
  runGit(['commit', '-m', 'init'], repo);
  fs.mkdirSync(path.join(repo, 'atris'), { recursive: true });
  const state = path.join(repo, '.atris', 'state');
  fs.mkdirSync(state, { recursive: true });
  const trustedBuilder = Array.from({ length: 10 }, () => JSON.stringify({ claimed_by: 'builder', outcome: 'accepted' }));
  fs.writeFileSync(path.join(state, 'career_xp_receipts.jsonl'), `${trustedBuilder.join('\n')}\n`);
  fs.writeFileSync(path.join(state, 'scorecards.jsonl'), '');
  return { base, repo };
}

function cleanupTempDir(base) {
  fs.rmSync(base, { recursive: true, force: true });
}

function runGit(args, cwd, extraEnv = {}) {
  const result = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    timeout: 15000,
    env: { ...process.env, ...extraEnv },
  });
  assert.equal(result.status, 0, `git ${args.join(' ')}: ${result.stderr || result.stdout}`);
  return result;
}

function commitOnBranch(repo, branch, file, { backdate = '' } = {}) {
  runGit(['checkout', '-q', '-b', branch, 'master'], repo);
  fs.writeFileSync(path.join(repo, file), `${branch}\n`);
  runGit(['add', '.'], repo);
  const env = backdate ? { GIT_AUTHOR_DATE: backdate, GIT_COMMITTER_DATE: backdate } : {};
  runGit(['commit', '-m', `work on ${branch}`], repo, env);
  runGit(['checkout', '-q', 'master'], repo);
}

// Live accepts refuse to run inside an agent session, so the fixture CLI
// runs with the agent env markers stripped — same as a cron tick. The task
// db is isolated per fixture repo (the real one lives in ~/.atris).
function runCli(args, cwd, extraEnv = null) {
  const env = {
    ...process.env,
    ATRIS_SKIP_UPDATE_CHECK: '1',
    CI: 'true',
    ATRIS_TASKS_DB: path.join(cwd, '.atris', 'state', 'fixture-tasks.db'),
  };
  delete env.CLAUDECODE;
  delete env.CLAUDE_CODE_ENTRYPOINT;
  delete env.CLAUDE_CODE_SSE_PORT;
  delete env.CODEX_SANDBOX;
  delete env.CURSOR_AGENT;
  delete env.DEVIN_SESSION_ID;
  delete env.ATRIS_AGENT_PROOF_ONLY;
  if (extraEnv) Object.assign(env, extraEnv);
  const result = spawnSync(process.execPath, [cliPath, ...withTaskReadyResult(args)], {
    cwd,
    encoding: 'utf8',
    timeout: 30000,
    env,
  });
  if (result.error) throw result.error;
  return result;
}

function projectionByRef(repo) {
  const projection = JSON.parse(fs.readFileSync(path.join(repo, '.atris', 'state', 'tasks.projection.json'), 'utf8'));
  return Object.fromEntries(projection.tasks.map((t) => [t.display_id, t]));
}

// Create a task and walk it to certified: proof from the builder, then a
// second proof pass from an independent reviewer (2 passes, 2 actors).
function certifiedTask(repo, title, { tag = 'code' } = {}) {
  const created = runCli(['task', 'new', title, '--tag', tag, '--json'], repo);
  assert.equal(created.status, 0, created.stderr || created.stdout);
  const id = JSON.parse(created.stdout).task?.display_id
    || JSON.parse(created.stdout).task?.id
    || JSON.parse(created.stdout).display_id
    || JSON.parse(created.stdout).id;
  assert.ok(id, `no task id in: ${created.stdout.slice(0, 200)}`);
  assert.equal(runCli(['task', 'claim', String(id), '--as', 'builder'], repo).status, 0);
  const proof = 'Receipt saved at atris/runs/demo-receipt.json. Evidence inspected: clean tree, change verified in place.';
  assert.equal(runCli(['task', 'ready', String(id), '--proof', proof, '--as', 'builder'], repo).status, 0);
  assert.equal(runCli(['task', 'ready', String(id), '--proof', proof, '--as', 'codex-review'], repo).status, 0);
  return String(id);
}

function certifiedVerifiedTask(repo, title, { verify, proof = '', tag = 'code', work = false } = {}) {
  const created = runCli(['task', 'new', title, '--tag', tag, '--json'], repo);
  assert.equal(created.status, 0, created.stderr || created.stdout);
  const id = JSON.parse(created.stdout).task?.display_id
    || JSON.parse(created.stdout).task?.id
    || JSON.parse(created.stdout).display_id
    || JSON.parse(created.stdout).id;
  assert.ok(id, `no task id in: ${created.stdout.slice(0, 200)}`);
  assert.equal(runCli(['task', 'claim', String(id), '--as', 'builder'], repo).status, 0);
  if (work) verify = shipWork(repo, title, verify);
  const builderArgs = ['task', 'ready', String(id), '--verify', verify, '--as', 'builder'];
  if (proof) builderArgs.push('--proof', proof);
  const builderReady = runCli(builderArgs, repo);
  assert.equal(builderReady.status, 0, builderReady.stderr || builderReady.stdout);
  const reviewerArgs = ['task', 'ready', String(id), '--verify', verify, '--as', 'codex-review'];
  if (proof) reviewerArgs.push('--proof', proof);
  const reviewerReady = runCli(reviewerArgs, repo);
  assert.equal(reviewerReady.status, 0, reviewerReady.stderr || reviewerReady.stdout);
  return String(id);
}

// Real work for a tick to land: a committed test file pushed to an origin
// remote, so the landing proof can find it on origin/master. Returns the
// check that exercises it, chained before any extra check the test wants.
function shipWork(repo, name, extraVerify = '') {
  const origin = `${repo}-origin.git`;
  if (!fs.existsSync(origin)) {
    runGit(['init', '-q', '--bare', '-b', 'master', origin], repo);
    runGit(['remote', 'add', 'origin', origin], repo);
  }
  const slug = String(name).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40);
  const file = `test/${slug}.test.js`;
  fs.mkdirSync(path.join(repo, 'test'), { recursive: true });
  fs.writeFileSync(path.join(repo, file), "require('node:test')('feature', () => {});\n");
  runGit(['add', file], repo);
  runGit(['commit', '-q', '-m', `Ship ${slug}`], repo);
  runGit(['push', '-q', 'origin', 'master'], repo);
  const check = `node --test ${file}`;
  return extraVerify ? `${check} && ${extraVerify}` : check;
}

function landedWorkTask(repo, title) {
  return certifiedVerifiedTask(repo, title, { verify: '', work: true });
}

function replaceLatestProof(repo, ref, proof, legacyVerify = '') {
  const task = projectionByRef(repo)[ref];
  assert.ok(task, 'task must exist before replacing its proof');
  const script = [
    "const { DatabaseSync } = require('node:sqlite');",
    'const sqlite = new DatabaseSync(process.argv[1]);',
    'try {',
    "  const row = sqlite.prepare('SELECT metadata FROM tasks WHERE id = ?').get(process.argv[2]);",
    "  const metadata = JSON.parse(row.metadata || '{}');",
    '  metadata.latest_agent_proof = process.argv[3];',
    '  if (process.argv[4]) metadata.verify = process.argv[4];',
    "  sqlite.prepare('UPDATE tasks SET metadata = ?, updated_at = ? WHERE id = ?').run(JSON.stringify(metadata), Date.now(), process.argv[2]);",
    '} finally {',
    '  sqlite.close();',
    '}',
  ].join('\n');
  const seeded = spawnSync(process.execPath, [
    '-e',
    script,
    path.join(repo, '.atris', 'state', 'fixture-tasks.db'),
    task.id,
    proof,
    legacyVerify,
  ], {
    encoding: 'utf8',
    env: { ...process.env, NODE_NO_WARNINGS: '1' },
  });
  assert.equal(seeded.status, 0, seeded.stderr || seeded.stdout);
}

test('digest and alarm compose in plain language', () => {
  const digest = autoland.composeDigest({
    accepted: {
      auto: [
        { ref: 'CLI-1', title: 'Mission XP: Fix mission budget inference', happened: 'Slow mission budgets cost users trust, so long runs now keep using the promised time.', landed: true },
        { ref: 'CLI-2', title: 'Manual member checks waste users time: hourly loops keep work moving', landed: true },
        { ref: 'CLI-6', title: 'Add --hourly flag so users save time', landed: true },
        { ref: 'CLI-4', title: 'Mission XP: Decide and start the next useful mission after: x', happened: 'Stopped with reason: no concrete follow-up mission found.', landed: true },
        { ref: 'CLI-5', title: 'Mission XP: Decide and start the next useful mission after: y', happened: 'The continuation did not start fake work.', landed: true },
      ],
      human: [{ ref: 'CLI-3', title: 'Ship release' }],
    },
    waiting: [{ ref: 'CLI-9', title: 'Send invoice', tag: 'billing', hours: 30 }],
    waitingWishes: [
      { text: 'make onboarding better', need: 'Who is onboarding for?' },
    ],
    landed: { branches: 2, due: 1 },
    project: 'atris-cli',
    nextMoves: {
      moves: [
        { title: 'Finish the taste filters: scores should use the role weights', owner: 'auto-improver' },
        { title: 'Give the stuck codex mission an engine or stop it', owner: null },
        {
          title: 'Operators stop trusting reports the first time one reads wrong, so every day the linguist reads yesterday\'s operator surfaces exactly as sent and files one bounded language fix',
          owner: 'task-planner',
          kind: 'mission_ready',
          label: '#13 operators stop trusting',
        },
      ],
      unexplained: 2,
    },
  });
  assert.match(digest, /^atris atris-cli: last 24 hours$/m);
  assert.doesNotMatch(digest, /: yesterday$/m);
  assert.match(digest, /5 landed; 3 clear results, each verified twice with proof on file/);
  assert.match(digest, /- slow mission budgets cost users trust/);
  assert.match(digest, /- manual member checks waste users time/);
  // Clean-stop check-offs fold into the on-ask count; results get air between
  // them so the whole message fits a laptop screen with no scrolling.
  assert.match(digest, /\n\n- slow mission budgets/);
  // The readable result still shows, but unexplained rows are hidden behind
  // a count until they carry a day-one PM sentence.
  assert.match(digest, /- add hourly flag so users save time/);
  assert.match(digest, /1 more result when you want them: atris autoland digest/);
  // v5: no self-news ("you approved N") and no separate workers tally; each
  // result carries its author inline instead.
  assert.doesNotMatch(digest, /you approved|workers:/);
  assert.doesNotMatch(digest, /\bexplained\b/);
  // Waiting items only render when they can explain themselves.
  assert.match(digest, /task approvals waiting on you \(0 clear next actions\/1 total; approve or bounce: atris task reviews\):/);
  assert.match(digest, /- 1 review stayed hidden because its next action was unclear/);
  assert.doesNotMatch(digest, /Send invoice/);
  assert.match(digest, /1 wish waiting on you:/);
  assert.match(digest, /- make onboarding better: Who is onboarding for\?/);
  assert.doesNotMatch(digest, /wish-/);
  assert.match(digest, /in the air: 2 pieces, 1 overdue/);
  assert.match(digest, /next, if you agree:/);
  assert.match(digest, /taste filters.*\(best fit: auto-improver\)/);
  assert.match(digest, /stuck codex mission/);
  assert.match(digest, /review proof from task-planner for operators stop trusting reports the first time one reads wrong so finished work can leave the queue/);
  assert.doesNotMatch(digest, /#13|surfaces exactly|review proof for operators stop trusting.*best fit/);
  assert.match(digest, /- 2 more queued moves stay hidden until their owners write clear next actions/);
  // One tail pointer: the 'more results' line already names the command, so
  // the closing line only appears when nothing else pointed there.
  assert.equal((digest.match(/atris autoland digest/g) || []).length, 1);
  assert.doesNotMatch(digest, /branch|worktree|ttl|certif(?!ied)|--hourly/i);

  const completeMissionName = autoland.composeDigest({
    accepted: { auto: [], human: [] },
    waiting: [],
    landed: null,
    project: 'atris-cli',
    nextMoves: [{
      title: 'Keep every human-facing surface small and current: waiting items, wishes, and landed branches',
      label: '#13 keep every human',
      kind: 'mission_ready',
    }],
  });
  assert.match(completeMissionName, /review proof for keep every human-facing surface small and current/);
  assert.doesNotMatch(completeMissionName, /review proof for keep every human so/);

  const vagueMissionName = autoland.composeDigest({
    accepted: { auto: [], human: [] },
    waiting: [],
    landed: null,
    project: 'atris-cli',
    nextMoves: [{
      title: 'New ideas from existing primitives: compose what already exists (day loop, wish loop, housekeeper) into new capabilities. Each tick writes one idea brief.',
      label: '#16 new ideas from existing primitives',
      owner: 'brainstormer',
      kind: 'mission_ready',
    }],
  });
  assert.match(vagueMissionName, /review proof from brainstormer for compose what already exists into new capabilities so finished work can leave the queue/);
  assert.doesNotMatch(vagueMissionName, /review proof from brainstormer for new ideas from existing primitives/);

  const quiet = autoland.composeDigest({
    accepted: { auto: [], human: [] },
    waiting: [],
    landed: { branches: 2, due: 0 },
    project: 'atris-cli',
  });
  assert.match(quiet, /task approvals waiting on you: nothing/);
  assert.match(quiet, /in the air: 2 pieces, all fresh/);
  assert.match(quiet, /the full story: atris autoland digest/);
  assert.doesNotMatch(quiet, /next, if you agree/);

  const oneUnexplained = autoland.composeDigest({
    accepted: { auto: [], human: [] },
    waiting: [],
    landed: null,
    project: 'atris-cli',
    nextMoves: { moves: [], unexplained: 1 },
  });
  assert.match(oneUnexplained, /1 queued move stays hidden until its owner writes a clear next action/);
  assert.doesNotMatch(oneUnexplained, /atris now/);
  assert.doesNotMatch(oneUnexplained, /idea|explain itself/);

  const alarm = autoland.composeAlarm({
    waiting: [{ ref: 'CLI-9', title: 'Send invoice', hours: 30 }],
    project: 'atris-cli',
    alarmHours: 24,
  });
  assert.match(alarm, /1 piece of finished work has been waiting on you for over 24h/);
  assert.match(alarm, /CLI-9 \(30h\)/);
});

test('digest acceptance history is not capped by the compact done-task projection', () => {
  const { base, repo } = makeTempRepo();
  const taskDb = require('../lib/task-db');
  const dbPath = path.join(repo, '.atris', 'state', 'fixture-tasks.db');
  const db = taskDb.open(dbPath);
  try {
    const workspaceRoot = fs.realpathSync(repo);
    const acceptedAt = new Date().toISOString();
    const titleOnly = taskDb.addTask(db, {
      title: 'Title-only result lets operators inspect accepted work, so the daily story stays complete.',
      workspaceRoot,
      status: 'done',
      metadata: {
        accepted_at: acceptedAt,
        auto_accepted_at: acceptedAt,
        landing: { status: 'landed' },
      },
    });
    db.prepare('UPDATE tasks SET created_at = ? WHERE id = ?').run(Date.now() - 10000, titleOnly.id);
    for (let i = 1; i <= 10; i += 1) {
      taskDb.addTask(db, {
        title: `Accepted result ${i} saves operator time`,
        workspaceRoot,
        status: 'done',
        metadata: {
          accepted_at: acceptedAt,
          auto_accepted_at: acceptedAt,
          landing: { status: 'landed' },
          result: `Accepted result ${i} saves operator time, so the daily count stays trustworthy.`,
          ...(i !== 1 ? { landing_happened: `Full story ${i} lets operators inspect the accepted result, so daily review stays trustworthy.` } : {}),
        },
      });
    }
    const compact = taskDb.taskProjection(db, { workspaceRoot });
    assert.equal(compact.tasks.filter((task) => task.status === 'done').length, 8);
    const history = require('../commands/autoland').readAcceptedTaskHistory(workspaceRoot, [], dbPath);
    assert.equal(autoland.acceptedInLastDay(history).auto.length, 11);
    taskDb.close(db);
    const digest = runCli(['autoland', 'digest'], repo);
    assert.equal(digest.status, 0, digest.stderr || digest.stdout);
    assert.match(digest.stdout, /^atris repo: last 24 hours\n11 landed;/);
    assert.match(digest.stdout, /8 more results in the full story below/);
    assert.equal((digest.stdout.match(/^  - /gm) || []).length, 8);
    assert.match(digest.stdout, /^  - Accepted result 1 saves operator time, so the daily count stays trustworthy\.$/m);
    assert.match(digest.stdout, /^  - Title-only result lets operators inspect accepted work, so the daily story stays complete\.$/m);
    assert.doesNotMatch(digest.stdout, /^  REP-\d+/m);
  } finally {
    taskDb.close(db);
    cleanupTempDir(base);
  }
});

test('digest says accepted, not landed, for work without a passed landing proof', () => {
  const digest = autoland.composeDigest({
    accepted: {
      auto: [
        { ref: 'CLI-1', title: 'Faster boot saves users time', happened: 'Boot now takes one second, so users start working sooner.', landed: true },
        { ref: 'CLI-2', title: 'Clearer errors save users time', happened: 'Errors now name the fix, so users recover sooner.' },
      ],
      human: [],
    },
    waiting: [],
    landed: null,
    project: 'atris-cli',
  });
  assert.match(digest, /^2 accepted, 1 landed;/m);
  assert.doesNotMatch(digest, /^2 landed/m);
});

test('digest folds unclear landed results across members into one count', () => {
  const unclear = Array.from({ length: 4 }, (_, index) => ({
    ref: `CLI-${index + 1}`,
    title: 'Refactor internals',
    member: `member-${index + 1}`,
    landed: true,
  }));
  const digest = autoland.composeDigest({
    accepted: { auto: unclear, human: [] },
    waiting: [],
    landed: null,
    project: 'atris-cli',
  });
  assert.match(digest, /4 landed results stayed hidden because their outcomes were unclear/);
  assert.equal((digest.match(/stayed hidden because/g) || []).length, 1);
  assert.doesNotMatch(digest, /member-1|could not explain themselves/);
});

test('unclear accepted-but-not-landed results read as plain English, never "accepteds"', () => {
  const unclear = Array.from({ length: 3 }, (_, index) => ({
    ref: `CLI-${index + 1}`,
    title: 'Refactor internals',
    member: `member-${index + 1}`,
  }));
  const digest = autoland.composeDigest({
    accepted: { auto: unclear, human: [] },
    waiting: [],
    landed: null,
    project: 'atris-cli',
  });
  assert.match(digest, /3 accepted results stayed hidden because their outcomes were unclear/);
  assert.doesNotMatch(digest, /accepteds/);
});

test('expanded story excludes a saved landing when its digest result did not clear the headline gate', () => {
  const accepted = {
    auto: [{ ref: 'REP-1', title: 'Refactor internal worker', result: '', happened: '' }],
    human: [],
  };
  const tasks = [{
    display_id: 'REP-1',
    metadata: {
      landing_happened: 'Operators can inspect the saved result, so review stays trustworthy.',
    },
  }];
  const rows = require('../commands/autoland').digestStoryRows(accepted, tasks);
  assert.deepEqual(rows, []);
});

test('expanded digest points to the full story below instead of rerunning itself', () => {
  const accepted = Array.from({ length: 4 }, (_, index) => ({
    ref: `CLI-${index + 1}`,
    happened: `Operators can read result ${index + 1}, so they can act without opening a receipt.`,
  }));
  const digest = autoland.composeDigest({
    accepted: { auto: accepted, human: [] },
    waiting: [],
    landed: null,
    project: 'atris-cli',
    fullStory: true,
  });

  assert.match(digest, /1 more result in the full story below/);
  assert.doesNotMatch(digest, /atris autoland digest/);
});

test('operatorReady: a queue sentence earns its digest surface with a why, no agent jargon', () => {
  const { operatorReady } = require('../commands/autoland');
  // Carries a cost the operator can feel, no identifiers.
  assert.ok(operatorReady('Agents burn tokens hand-rolling state parsers: add one shared inspect view'));
  assert.ok(operatorReady('Slow boot makes every demo start with an apology: cache the workspace scan'));
  // No why an operator can use.
  assert.ok(!operatorReady('Novel goal-chain demo: prove 4 child goals can validate a mission'));
  assert.ok(!operatorReady('Operators can inspect the daily report'));
  assert.ok(!operatorReady('Users can open the finished work'));
  assert.ok(operatorReady('Operators can inspect the daily report, preventing unclear work from reaching approval'));
  assert.ok(operatorReady('Reviewers can inspect one proof packet, reducing the risk of approving stale context'));
  // Why present but written in agent vocabulary (snake_case, flags, ids).
  assert.ok(!operatorReady('Make codex_goal slot handoff faster for users'));
  assert.ok(!operatorReady('Add --inspect flag so users save time'));
  assert.ok(!operatorReady('CLI-788 failed because the continuation stopped'));
});

test('result gate accepts a complete act-on phrase but rejects a dangling on ending', () => {
  const complete = autoland.explainResult('Atris now shows its refresh minute, so operators can judge whether the current truth is fresh enough to act on.');
  assert.equal(complete.ok, true, complete.reason);
  assert.equal(autoland.explainResult('Shoppers now pay $1.15 instead of $1.14 because prices keep every cent').ok, true);
  assert.equal(autoland.explainResult('Anyone opening this project can now find the invoice code and its tests without searching.').ok, true);
  // Two real sentences agents wrote and task ready refused.
  assert.equal(autoland.explainResult('The team can now see where an older small-iPhone customer gets stuck after paying, which helps users get value from Pro and reduces the risk of refunds.').ok, true);
  assert.equal(autoland.explainResult('Operators can now read where a freelancer gets stuck between the first visit and using a paid plan, which helps users by showing what to fix first.').ok, true);
  assert.match(autoland.explainResult('Reviewers can now read the landingResult without opening the code.').reason, /"landingResult"/);
  const dangling = autoland.explainResult('Atris now shows its refresh minute, so operators know the current truth and act on.');
  assert.equal(dangling.ok, false);
  assert.match(dangling.reason, /ends mid-thought/);
});

test('digest falls back to the complete landing when shortening the result removes its why', () => {
  const digest = autoland.composeDigest({
    accepted: {
      auto: [{
        ref: 'REPORT-1',
        result: 'Operators can now read a complete review action for finished missions in the daily digest with the evidence and owner presented in one place, so proof no longer appears cut off.',
        happened: 'Read the full review request in the daily digest, preventing a cut-off sentence from hiding what you need to approve.',
        member: 'linguist',
      }],
      human: [],
    },
    waiting: [],
    landed: null,
    project: 'atris-cli',
  });

  assert.match(digest, /read the full review request.*preventing a cut-off sentence/);
  assert.doesNotMatch(digest, /could not explain themselves|operators can now read a complete review action/);
});

test('digest reports protected reviews before certification', () => {
  const digest = autoland.composeDigest({
    accepted: { auto: [], human: [] },
    waiting: [],
    protectedWaiting: [
      { ref: 'CLI-2', reason: 'denied_tag_security' },
    ],
    landed: null,
    project: 'atris-cli',
  });

    assert.match(digest, /1 protected review waiting on you; inspect: atris task reviews/);
  assert.doesNotMatch(digest, /task approvals waiting on you: nothing/);

  const { base, repo } = makeTempRepo();
  try {
    const created = runCli(['task', 'new', 'Keep the customer-facing sentence clear so operators can approve it', '--tag', 'security', '--json'], repo);
    assert.equal(created.status, 0, created.stderr || created.stdout);
    const task = JSON.parse(created.stdout).task || JSON.parse(created.stdout);
    const ref = task.display_id || task.id;
    assert.equal(runCli(['task', 'claim', ref, '--as', 'linguist'], repo).status, 0);
    const ready = runCli([
      'task', 'ready', ref, '--verify', 'git diff --check', '--as', 'linguist',
    ], repo);
    assert.equal(ready.status, 0, ready.stderr || ready.stdout);

    const live = runCli(['autoland', 'digest'], repo);
    assert.equal(live.status, 0, live.stderr || live.stdout);
    assert.match(live.stdout, /1 protected review waiting on you; inspect: atris task reviews/);
    assert.doesNotMatch(live.stdout, /task approvals waiting on you: nothing/);
  } finally {
    cleanupTempDir(base);
  }
});

test('autoland status does not call one-pass protected work approval-ready', () => {
  const { base, repo } = makeTempRepo();
  try {
    const created = runCli(['task', 'new', 'Keep the protected sentence clear so a human can judge it', '--tag', 'security', '--json'], repo);
    assert.equal(created.status, 0, created.stderr || created.stdout);
    const task = JSON.parse(created.stdout).task || JSON.parse(created.stdout);
    const ref = task.display_id || task.id;
    assert.equal(runCli(['task', 'claim', ref, '--as', 'linguist'], repo).status, 0);
    const ready = runCli([
      'task', 'ready', ref, '--verify', 'git diff --check', '--as', 'linguist',
    ], repo);
    assert.equal(ready.status, 0, ready.stderr || ready.stdout);

    const status = runCli(['autoland', 'status'], repo);
    assert.equal(status.status, 0, status.stderr || status.stdout);
    assert.match(status.stdout, /yours to decide first: 1 protected review\./);
    assert.match(status.stdout, new RegExp(`${ref} waits for you; it touches security, so it is your decision\\.`));
    assert.doesNotMatch(status.stdout, /yours to approve/);
    assert.doesNotMatch(status.stdout, /protected reviews waiting on you/);
    assert.doesNotMatch(status.stdout, /waits for you {2}/);
  } finally {
    cleanupTempDir(base);
  }
});

test('autoland status speaks in plain sentences and puts your decisions first', () => {
  const { base, repo } = makeTempRepo();
  try {
    const landing = certifiedVerifiedTask(repo, 'Fix the landing page typo so visitors trust the page', {
      verify: VERIFIED_DIFF_CHECK,
    });
    const heldBack = certifiedTask(repo, 'Tidy the settings copy so the panel reads clearly');
    replaceLatestProof(repo, heldBack, '');
    const created = runCli(['task', 'new', 'Keep the protected wording clear so a human can judge it', '--tag', 'security', '--json'], repo);
    assert.equal(created.status, 0, created.stderr || created.stdout);
    const task = JSON.parse(created.stdout).task || JSON.parse(created.stdout);
    const protectedRef = task.display_id || task.id;
    assert.equal(runCli(['task', 'claim', protectedRef, '--as', 'linguist'], repo).status, 0);
    const ready = runCli([
      'task', 'ready', protectedRef, '--verify', 'git diff --check', '--as', 'linguist',
    ], repo);
    assert.equal(ready.status, 0, ready.stderr || ready.stdout);

    const status = runCli(['autoland', 'status'], repo);
    assert.equal(status.status, 0, status.stderr || status.stdout);
    assert.match(status.stdout, new RegExp(`${protectedRef} waits for you; it touches security, so it is your decision\\.`));
    // No recent tick receipt in this fixture, so status tells the honest schedule.
    assert.match(status.stdout, new RegExp(`${landing} passes the recheck, then lands once the hourly heartbeat runs \\(start one with atris autoland tick\\)\\.`));
    assert.match(status.stdout, new RegExp(`${heldBack} stays put; `));
    assert.doesNotMatch(status.stdout, /rechecks then lands/);
    assert.doesNotMatch(status.stdout, /held back {2,}/);
    assert.doesNotMatch(status.stdout, /not ready yet:/);
    assert.doesNotMatch(status.stdout, /ready for heartbeat recheck/);
    assert.doesNotMatch(status.stdout, /landing on their own after the hourly recheck/);
    assert.ok(
      status.stdout.indexOf('yours to decide first') < status.stdout.indexOf('ready to land once the hourly heartbeat runs'),
      `waiting-on-you section should print before self-landing section:\n${status.stdout}`,
    );
  } finally {
    cleanupTempDir(base);
  }
});

test('digest next moves withhold duplicate objective review until promised time is used', () => {
  const { base, repo } = makeTempRepo();
  try {
    const stateDir = path.join(repo, '.atris', 'state');
    fs.mkdirSync(stateDir, { recursive: true });
    const missions = Array.from({ length: 5 }, (_, index) => ({
      id: `mission-${index + 1}`,
      objective: `Tidy paperclips ${index + 1}`,
      owner: `member-${index + 1}`,
      status: 'ready',
      receipt_path: `atris/runs/mission-${index + 1}.json`,
      ...(index === 0 ? {
        created_at: new Date().toISOString(),
        budget_contract: { policy: 'spend_full_budget', requested_seconds: 21600 },
      } : {}),
    }));
    missions.push({
      id: 'mission-active-duplicate',
      objective: 'Tidy paperclips 2',
      owner: 'member-active',
      status: 'ready',
      receipt_path: 'atris/runs/mission-active-duplicate.json',
      created_at: new Date().toISOString(),
      budget_contract: { policy: 'spend_full_budget', requested_seconds: 21600 },
    });
    fs.writeFileSync(path.join(stateDir, 'missions.jsonl'), `${missions.map(JSON.stringify).join('\n')}\n`);

    const next = require('../commands/autoland').digestNextMoves(repo);

    assert.equal(next.moves.length, 3);
    assert.ok(next.moves.every((move) => move.kind === 'mission_ready'));
    assert.ok(next.moves.every((move) => /^member-[3-5]$/.test(move.owner)));
    assert.ok(next.moves.every((move) => move.owner !== 'member-1'));
    assert.ok(next.moves.every((move) => move.owner !== 'member-2'));
    assert.equal(next.unexplained, 0);
  } finally {
    cleanupTempDir(base);
  }
});

test('clarify: the gate strips agent jargon and closes the thought before an operator reads it', () => {
  const { clarify } = autoland;
  // Flag dashes, task ids, and snake_case are what an operator cannot act on;
  // the gate removes them so a borrowed title reads as plain language.
  const cleaned = clarify('CLI-844 add --inspect flag so agent_state parsers stop burning tokens');
  assert.doesNotMatch(cleaned, /CLI-\d+/);
  assert.doesNotMatch(cleaned, /--[a-z]/);
  assert.doesNotMatch(cleaned, /[a-z]_[a-z]/);
  assert.match(cleaned, /inspect flag/);
  assert.match(cleaned, /agent state parsers/);
  // A cleaned title with a real why now passes the operator gate it failed raw.
  assert.ok(!autoland.operatorReady('Add --inspect flag so users save time'));
  assert.ok(autoland.operatorReady(clarify('Add --inspect flag so users save time')));
  // Long lines close on a whole clause inside the budget: the sentence ends at
  // its last complete clause, reads whole, and drops no ellipsis mid-thought.
  const long = clarify('Cache the workspace scan so slow boot stops making every demo start with an apology, which costs trust', 95);
  assert.ok(long.endsWith('apology'), long);
  assert.doesNotMatch(long, /which costs trust/);
  assert.doesNotMatch(long, /\.\.\.$/);
  // A clean sentence passes through untouched.
  assert.equal(clarify('Slow boot makes every demo start with an apology'), 'Slow boot makes every demo start with an apology');
});

test('live update: a landing texts its capability sentence the moment it lands', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-autoland-live-update-'));
  try {
    const tasks = [
      { display_id: 'CLI-1', title: 'Fix onboarding', claimed_by: 'onboarding', metadata: { landing_happened: 'A new user now reaches task setup before any proof tick, so Atris avoids a fake first receipt.' } },
      { display_id: 'CLI-2', title: 'Mission XP: Decide and start the next useful mission after: x', metadata: { landing_happened: 'Stopped with reason: no concrete follow-up mission found.' } },
    ];
    const text = autoland.composeLiveUpdate({ landedRefs: ['CLI-1', 'CLI-2'], tasks, project: 'atris-cli', root });
    assert.match(text, /atris atris-cli: just landed/);
    assert.match(text, /- a new user now reaches task setup before any proof tick/);
    assert.match(text, /\(onboarding, needs review\)/);
    // Clean-stop check-offs never page the operator.
    assert.doesNotMatch(text, /no concrete follow-up/);
    // A landing that is nothing but clean stops sends no text at all.
    assert.equal(autoland.composeLiveUpdate({ landedRefs: ['CLI-2'], tasks, project: 'atris-cli', root }), '');
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  }
});

test('digest and live update render plain trust labels without scores', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-autoland-trust-labels-'));
  const state = path.join(root, '.atris', 'state');
  fs.mkdirSync(state, { recursive: true });
  const outcomes = (actor, passed, failed) => [
    ...Array.from({ length: passed }, () => ({ claimed_by: actor, outcome: 'accepted' })),
    ...Array.from({ length: failed }, () => ({ claimed_by: actor, outcome: 'rejected' })),
  ];
  fs.writeFileSync(path.join(state, 'career_xp_receipts.jsonl'), [
    ...outcomes('steady', 9, 1),
    ...outcomes('apprentice', 7, 3),
    ...outcomes('rookie', 4, 0),
  ].map(JSON.stringify).join('\n') + '\n');
  fs.writeFileSync(path.join(state, 'scorecards.jsonl'), '');

  const items = [
    { ref: 'CLI-1', member: 'steady', title: 'Clear checks save operators time when work lands.' },
    { ref: 'CLI-2', member: 'apprentice', title: 'Focused checks reduce risk when work lands.' },
    { ref: 'CLI-3', member: 'rookie', title: 'Independent review prevents failures when work lands.' },
  ];
  const digest = autoland.composeDigest({
    accepted: { auto: items, human: [] },
    waiting: [],
    landed: { branches: 0, due: 0 },
    project: 'atris-cli',
    root,
  });
  assert.match(digest, /\(steady\)/);
  assert.match(digest, /\(apprentice, newer, spot-checked\)/);
  assert.match(digest, /\(rookie, needs review\)/);
  assert.doesNotMatch(digest, /\d+%/);

  const tasks = items.map((item) => ({
    display_id: item.ref,
    title: item.title,
    claimed_by: item.member,
    metadata: { landing_happened: item.title },
  }));
  const live = autoland.composeLiveUpdate({ landedRefs: items.map((item) => item.ref), tasks, project: 'atris-cli', root });
  assert.match(live, /\(steady\)/);
  assert.match(live, /\(apprentice, newer, spot-checked\)/);
  assert.match(live, /\(rookie, needs review\)/);
});

test('live update receipt keeps the exact sent text when the daily digest is sent too', async () => {
  const { base, repo } = makeTempRepo();
  const commandsAutoland = require('../commands/autoland');
  const originalSend = autoland.sendImessage;
  const agentEnvKeys = ['CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_CODE_SSE_PORT', 'CODEX_SANDBOX', 'CURSOR_AGENT', 'DEVIN_SESSION_ID', 'ATRIS_AGENT_PROOF_ONLY'];
  const savedAgentEnv = Object.fromEntries(agentEnvKeys.map((key) => [key, process.env[key]]));
  const savedTaskDb = process.env.ATRIS_TASKS_DB;
  const sentTexts = [];
  try {
    for (const key of agentEnvKeys) delete process.env[key];
    process.env.ATRIS_TASKS_DB = path.join(repo, '.atris', 'state', 'fixture-tasks.db');
    const taskRef = landedWorkTask(repo, 'Make live landing messages auditable for operators');
    const policy = {
      enabled: true,
      enabled_by: 'keshav',
      strict_verify: false,
      imessage_to: '+15555550100',
      digest_hour: new Date().getHours(),
      daily_experiment: false,
      janitor: false,
    };
    autoland.writePolicy(repo, policy);
    autoland.sendImessage = (_root, _to, text) => {
      sentTexts.push(text);
      return { ok: true, output: 'sent' };
    };
    const receipt = { at: new Date().toISOString(), landed: [], alarms: 0, digest_sent: false, enabled: true };

    await commandsAutoland.runTickBody(repo, { json: false, policy, receipt });

    assert.deepEqual(receipt.landed, [taskRef]);
    assert.equal(receipt.live_update_sent, true);
    assert.equal(receipt.digest_sent, true);
    assert.equal(sentTexts.length, 2);
    assert.equal(receipt.live_update_text, sentTexts[0]);
    assert.equal(receipt.digest_text, sentTexts[1]);
    assert.match(receipt.live_update_text, /^atris repo: just landed\n\n- operators can now trust completed test work faster because the result is clear \(builder\)$/);
    assert.match(receipt.receipt_path, /^atris\/runs\/autoland-tick-/);
    const persisted = JSON.parse(fs.readFileSync(path.join(repo, receipt.receipt_path), 'utf8'));
    assert.equal(persisted.live_update_sent, true);
    assert.equal(persisted.live_update_text, sentTexts[0]);
    assert.equal(persisted.digest_text, sentTexts[1]);
  } finally {
    autoland.sendImessage = originalSend;
    for (const key of agentEnvKeys) {
      if (savedAgentEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedAgentEnv[key];
    }
    if (savedTaskDb === undefined) delete process.env.ATRIS_TASKS_DB;
    else process.env.ATRIS_TASKS_DB = savedTaskDb;
    cleanupTempDir(base);
  }
});

test('heartbeat digest status distinguishes sent, saved, and not due', () => {
  const { digestTickStatus } = require('../commands/autoland');
  assert.equal(digestTickStatus({ digest_due: true, digest_sent: true }), 'sent');
  assert.equal(digestTickStatus({ digest_due: true, digest_sent: false }), 'saved');
  assert.equal(digestTickStatus({ digest_due: false, digest_sent: false }), 'not due');
});

test('historical digest landing repairs the accepted as-exists fragment', () => {
  const text = autoland.historicalLandingText('Read the artifact check as exists and not empty, preventing machine paths from obscuring the proof.');
  assert.equal(text, 'Read the artifact check as a saved file that exists and is not empty, preventing machine paths from obscuring the proof.');
  assert.doesNotMatch(text, /as exists/);
});

test('due digest without a phone is composed and saved in the durable heartbeat receipt', () => {
  const { base, repo } = makeTempRepo();
  try {
    autoland.writePolicy(repo, {
      enabled: true,
      enabled_by: 'keshav',
      digest_hour: new Date().getHours(),
      imessage_to: null,
      daily_experiment: false,
      janitor: false,
    });

    const tick = runCli(['autoland', 'tick', '--json'], repo);
    assert.equal(tick.status, 0, tick.stderr || tick.stdout);
    const receipt = JSON.parse(tick.stdout.trim().split('\n').pop());
    assert.equal(receipt.digest_due, true);
    assert.equal(receipt.digest_sent, false);
    assert.match(receipt.digest_text, /^atris repo: last 24 hours/m);
    assert.equal(require('../commands/autoland').digestTickStatus(receipt), 'saved');
    const persisted = JSON.parse(fs.readFileSync(path.join(repo, receipt.receipt_path), 'utf8'));
    assert.equal(persisted.digest_text, receipt.digest_text);
    assert.equal(persisted.digest_due, true);
  } finally {
    cleanupTempDir(base);
  }
});

test('alarm dedupe: a task pings once per window', () => {
  const now = Date.now();
  const waiting = [{ ref: 'CLI-9', hours: 30 }, { ref: 'CLI-8', hours: 10 }];
  const state = { alerts: {} };
  const due = autoland.dueForAlarm(waiting, state, { alarmHours: 24, now });
  assert.deepEqual(due.map((d) => d.ref), ['CLI-9']);
  autoland.markAlerted(state, due, now);
  assert.deepEqual(autoland.dueForAlarm(waiting, state, { alarmHours: 24, now: now + 3600000 }), []);
  const later = now + 25 * 3600000;
  assert.deepEqual(autoland.dueForAlarm(waiting, state, { alarmHours: 24, now: later }).map((d) => d.ref), ['CLI-9']);
});

test('policy file gates live accept authorization', () => {
  const { base, repo } = makeTempRepo();
  try {
    // default is ON with an inferred owner; only an explicit off blocks
    const defaultAuth = autoland.liveAcceptAuthorization(repo);
    assert.equal(defaultAuth.ok, true);
    assert.ok(defaultAuth.actor);
    autoland.writePolicy(repo, { enabled: true, enabled_by: 'keshav' });
    const auth = autoland.liveAcceptAuthorization(repo);
    assert.equal(auth.ok, true);
    assert.equal(auth.actor, 'keshav');
    autoland.writePolicy(repo, { enabled: false, enabled_by: 'keshav' });
    assert.equal(autoland.liveAcceptAuthorization(repo).ok, false);
  } finally {
    cleanupTempDir(base);
  }
});

test('status presents default autoland owner as inferred, not configured state', () => {
  const { base, repo } = makeTempRepo();
  try {
    const status = runCli(['autoland', 'status'], repo);
    assert.equal(status.status, 0, status.stderr || status.stdout);
    assert.doesNotMatch(status.stdout, /accepting as Test/);
    assert.doesNotMatch(status.stdout, /—/);
    assert.match(status.stdout, /policy: on by default for this workspace \(no policy set; would accept as Test\)\. set it: atris autoland on/);
  } finally {
    cleanupTempDir(base);
  }
});

test('cron line is labeled and removable', () => {
  const line = autoland.buildCronLine('/tmp/some-project');
  assert.match(line, /# ATRIS_AUTOLAND_SOME_PROJECT$/);
  assert.match(line, /autoland tick/);
});

// Status asks the crontab whether the hourly line is live, with a short
// limit: a crontab that hangs makes the answer unknown, never a long wait.
test('autoland status gives up on a stalled crontab quickly and says unknown', () => {
  const { base, repo } = makeTempRepo();
  const fakeBin = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-slow-crontab-'));
  const crontab = path.join(fakeBin, 'crontab');
  try {
    fs.writeFileSync(crontab, '#!/bin/sh\nexec /bin/sleep 20\n', 'utf8');
    fs.chmodSync(crontab, 0o755);
    const started = Date.now();
    const status = runCli(['autoland', 'status'], repo, { PATH: `${fakeBin}:${process.env.PATH}`, HOME: base });
    assert.equal(status.status, 0, status.stderr || status.stdout);
    assert.match(status.stdout, /heartbeat: unknown - run atris autoland on to check and repair/);
    assert.ok(Date.now() - started < 8000, 'read-only status must not wait out a stalled crontab');
  } finally {
    cleanupTempDir(fakeBin);
    cleanupTempDir(base);
  }
});

test('autoland status holds probation work without executing recorded verifiers', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-autoland-plan-'));
  const marker = path.join(base, 'verifier-ran');
  const verifyFile = path.join(base, 'slow.test.js');
  try {
    fs.writeFileSync(verifyFile, `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'ran');\n`, 'utf8');
    const evaluation = evaluateAutoAccept({
      id: 'task-plan-only',
      display_id: 'CLI-PLAN',
      status: 'review',
      tag: 'code',
      review: { approval_status: 'pending' },
      metadata: { verify: `node --test ${verifyFile}` },
      workspace_root: base,
    }, { acceptAll: true, executeVerify: false });
    assert.equal(evaluation.eligible, false);
    assert.equal(evaluation.reason, 'probation_needs_review');
    assert.equal(fs.existsSync(marker), false);
  } finally {
    cleanupTempDir(base);
  }
});

test('autoland help forms are read-only and do not run a heartbeat', () => {
  const { base, repo } = makeTempRepo();
  try {
    const codeTask = certifiedTask(repo, 'Help must not land work', { tag: 'code' });
    autoland.writePolicy(repo, { enabled: true, enabled_by: 'keshav', strict_verify: false });

    for (const args of [
      ['autoland', '--help'],
      ['autoland', 'tick', '--help'],
      ['autoland', 'tick', 'help'],
      ['autoland', 'bogus', '--help'],
    ]) {
      const help = runCli(args, repo);
      assert.equal(help.status, 0, help.stderr || help.stdout);
      assert.match(help.stdout, /atris autoland: you approve the policy once/);
      assert.doesNotMatch(help.stdout, /—/);
      assert.match(help.stdout, /atris autoland tick \[--json\]/);
      assert.match(help.stdout, /tick --help never lands work/);
      assert.match(help.stdout, /fast suite: npm run test:fast/);
      assert.match(help.stdout, /focused: node --test <focused files>/);
      assert.doesNotMatch(help.stdout, /&&/);
      assert.doesNotMatch(help.stdout, /autoland tick:/);
    }

    const projection = JSON.parse(fs.readFileSync(path.join(repo, '.atris', 'state', 'tasks.projection.json'), 'utf8'));
    const byRef = Object.fromEntries(projection.tasks.map((t) => [t.display_id, t]));
    assert.equal(byRef[codeTask].status, 'review');
    assert.equal(byRef[codeTask].metadata.accepted_by, undefined);
    assert.equal(fs.existsSync(path.join(repo, '.atris', 'state', 'autoland.json')), false);
  } finally {
    cleanupTempDir(base);
  }
});

test('live auto-accept refuses without policy, lands with it, blocks denied lanes', () => {
  const { base, repo } = makeTempRepo();
  try {
    const codeTask = certifiedVerifiedTask(repo, 'Fix the flaky moves test', { tag: 'code', verify: VERIFIED_DIFF_CHECK });
    const billingTask = certifiedVerifiedTask(repo, 'Send the June invoice', { tag: 'billing', verify: 'git diff --check' });

    // explicit off: live refuses
    autoland.writePolicy(repo, { enabled: false, enabled_by: 'keshav' });
    const refused = runCli(['task', 'auto-accept-certified', '--json'], repo);
    assert.notEqual(refused.status, 0);
    assert.match(refused.stdout + refused.stderr, /human_accept_confirmation_required/);

    // owner flips the policy back on: the code task lands, billing stays for the human
    autoland.writePolicy(repo, { enabled: true, enabled_by: 'keshav', strict_verify: false });
    const tick = runCli(['autoland', 'tick', '--json'], repo);
    assert.equal(tick.status, 0, tick.stderr || tick.stdout);
    const receipt = JSON.parse(tick.stdout.trim().split('\n').pop());
    assert.deepEqual(receipt.accepted, [codeTask]);
    // Accepted is not landed: this task never committed anything of its own,
    // so a passing check cannot make the receipt say landed.
    assert.deepEqual(receipt.landed, []);
    assert.equal(receipt.accepted_not_landed.length, 1);
    assert.equal(receipt.accepted_not_landed[0].ref, codeTask);
    assert.notEqual(receipt.accepted_not_landed[0].status, 'landed');

    const status = runCli(['task', 'status', '--json'], repo);
    const projection = JSON.parse(fs.readFileSync(path.join(repo, '.atris', 'state', 'tasks.projection.json'), 'utf8'));
    const byRef = Object.fromEntries(projection.tasks.map((t) => [t.display_id, t]));
    assert.equal(byRef[codeTask].status, 'done');
    assert.equal(byRef[codeTask].metadata.accepted_by, 'keshav');
    assert.ok(byRef[codeTask].metadata.auto_accepted_at);
    assert.equal(byRef[billingTask].status, 'review');
    assert.equal(status.status, 0);
  } finally {
    cleanupTempDir(base);
  }
});

test('tick blocks uncited suite-green proof and cites the needed run in its receipt', () => {
  const { base, repo } = makeTempRepo();
  try {
    const ref = proofBackedTask(repo, 'Reject an uncited green claim');
    replaceLatestProof(repo, ref, 'Command passed: git diff --check (exit 0). suite green.');
    autoland.writePolicy(repo, { enabled: true, enabled_by: 'keshav', accept_all: true });

    const tick = runCli(['autoland', 'tick', '--json'], repo);
    assert.equal(tick.status, 0, tick.stderr || tick.stdout);
    const receipt = JSON.parse(tick.stdout.trim().split('\n').pop());
    assert.deepEqual(receipt.landed, []);
    assert.deepEqual(receipt.citation_blocks, [{
      ref,
      reason: 'cite a fetched CI run URL (--proof-url with --i-fetched), a run id, or a commit-pinned verify command with exit 0 before claiming the suite is green',
    }]);
    assert.equal(projectionByRef(repo)[ref].status, 'review');
  } finally {
    cleanupTempDir(base);
  }
});

test('tick lands the same suite-green proof when it cites a fetched CI run URL', () => {
  const { base, repo } = makeTempRepo();
  try {
    const ref = certifiedVerifiedTask(repo, 'Land a cited green claim', {
      verify: 'git diff --check',
      work: true,
      proof: 'suite green [i-fetched] https://github.com/acme/repo/actions/runs/123456789',
    });
    autoland.writePolicy(repo, { enabled: true, enabled_by: 'keshav', strict_verify: false });

    const tick = runCli(['autoland', 'tick', '--json'], repo);
    assert.equal(tick.status, 0, tick.stderr || tick.stdout);
    const receipt = JSON.parse(tick.stdout.trim().split('\n').pop());
    assert.deepEqual(receipt.landed, [ref]);
    assert.equal(receipt.citation_blocks, undefined);
    assert.equal(projectionByRef(repo)[ref].status, 'done');
  } finally {
    cleanupTempDir(base);
  }
});

test('tick still lands an ordinary command proof with exit 0', () => {
  const { base, repo } = makeTempRepo();
  try {
    const ref = certifiedVerifiedTask(repo, 'Land an ordinary local verify', {
      verify: 'git diff --check',
      work: true,
      proof: 'Command passed: git diff --check (exit 0).',
    });
    autoland.writePolicy(repo, { enabled: true, enabled_by: 'keshav', strict_verify: false });

    const tick = runCli(['autoland', 'tick', '--json'], repo);
    assert.equal(tick.status, 0, tick.stderr || tick.stdout);
    const receipt = JSON.parse(tick.stdout.trim().split('\n').pop());
    assert.deepEqual(receipt.landed, [ref]);
    assert.equal(projectionByRef(repo)[ref].status, 'done');
  } finally {
    cleanupTempDir(base);
  }
});

// Walk a task only to first proof: builder ready, no second reviewer. The tick
// must supply the second-actor check itself by re-running the proof's command.
function proofBackedTask(repo, title, { tag = 'code', work = false } = {}) {
  const created = runCli(['task', 'new', title, '--tag', tag, '--json'], repo);
  assert.equal(created.status, 0, created.stderr || created.stdout);
  const id = JSON.parse(created.stdout).task?.display_id || JSON.parse(created.stdout).task?.id;
  assert.ok(id, `no task id in: ${created.stdout.slice(0, 200)}`);
  assert.equal(runCli(['task', 'claim', String(id), '--as', 'builder'], repo).status, 0);
  const verify = work ? shipWork(repo, title, 'git diff --check') : VERIFIED_DIFF_CHECK;
  assert.equal(runCli(['task', 'ready', String(id), '--verify', verify, '--as', 'builder'], repo).status, 0);
  return String(id);
}

test('tick certifies proof-backed reviews by re-running their check, then lands them', () => {
  const { base, repo } = makeTempRepo();
  try {
    const codeTask = proofBackedTask(repo, 'One-tick landing', { tag: 'code', work: true });
    const securityTask = proofBackedTask(repo, 'Rotate the signing key', { tag: 'security' });
    const noCheckCreated = runCli(['task', 'new', 'No runnable check', '--tag', 'code', '--json'], repo);
    const noCheckTask = String(JSON.parse(noCheckCreated.stdout).task?.display_id);
    assert.equal(runCli(['task', 'claim', noCheckTask, '--as', 'builder'], repo).status, 0);
    // meaningful proof (receipt path) but no runnable command to re-run
    assert.equal(runCli(['task', 'ready', noCheckTask, '--proof', 'Receipt saved at atris/runs/demo-receipt.json, reviewed the rendered output end to end.', '--as', 'builder'], repo).status, 0);

    autoland.writePolicy(repo, { enabled: true, enabled_by: 'keshav', strict_verify: false });
    const tick = runCli(['autoland', 'tick', '--json'], repo);
    assert.equal(tick.status, 0, tick.stderr || tick.stdout);
    const receipt = JSON.parse(tick.stdout.trim().split('\n').pop());
    // one heartbeat: the code task is certified by the re-run check AND landed
    assert.equal(receipt.reviews_certified, 1);
    assert.deepEqual(receipt.landed, [codeTask]);

    const projection = JSON.parse(fs.readFileSync(path.join(repo, '.atris', 'state', 'tasks.projection.json'), 'utf8'));
    const byRef = Object.fromEntries(projection.tasks.map((t) => [t.display_id, t]));
    assert.equal(byRef[codeTask].status, 'done');
    // the protected lane and the check-less proof both keep waiting for a human
    assert.equal(byRef[securityTask].status, 'review');
    assert.equal(byRef[securityTask].review.agent_certified, false);
    assert.equal(byRef[noCheckTask].status, 'review');
    assert.equal(byRef[noCheckTask].review.agent_certified, false);
  } finally {
    cleanupTempDir(base);
  }
});

test('tick reuses the certification verifier result at landing', () => {
  const { base, repo } = makeTempRepo();
  const marker = path.join(repo, 'cross-phase-verify-runs.txt');
  try {
    const codeTask = proofBackedTask(repo, 'One check across certification and landing', { tag: 'code', work: true });
    const fakeBin = path.join(base, 'fake-bin');
    const fakeGit = path.join(fakeBin, 'git');
    fs.mkdirSync(fakeBin, { recursive: true });
    fs.writeFileSync(fakeGit, [
      '#!/bin/sh',
      `if [ "$1" = "diff" ] && [ "$2" = "--check" ]; then echo run >> ${JSON.stringify(marker)}; fi`,
      'exec /usr/bin/git "$@"',
      '',
    ].join('\n'));
    fs.chmodSync(fakeGit, 0o755);
    fs.writeFileSync(marker, '');

    autoland.writePolicy(repo, {
      enabled: true,
      enabled_by: 'keshav',
      strict_verify: false,
      daily_experiment: false,
      janitor: false,
    });
    const tick = runCli(['autoland', 'tick', '--json'], repo, {
      PATH: `${fakeBin}:${process.env.PATH}`,
    });
    assert.equal(tick.status, 0, tick.stderr || tick.stdout);
    const receipt = JSON.parse(tick.stdout.trim().split('\n').pop());
    assert.equal(receipt.reviews_certified, 1, JSON.stringify(receipt));
    assert.deepEqual(receipt.landed, [codeTask]);
    assert.equal(fs.readFileSync(marker, 'utf8').trim().split('\n').filter(Boolean).length, 1);
    assert.equal(projectionByRef(repo)[codeTask].status, 'done');
  } finally {
    cleanupTempDir(base);
  }
});

test('tick runs a failing certification verifier once and never lands it', () => {
  const { base, repo } = makeTempRepo();
  const marker = path.join(repo, 'failed-cross-phase-verify-runs.txt');
  try {
    const codeTask = proofBackedTask(repo, 'Failed certification stays in review', { tag: 'code' });
    const fakeBin = path.join(base, 'fake-bin');
    const fakeGit = path.join(fakeBin, 'git');
    fs.mkdirSync(fakeBin, { recursive: true });
    fs.writeFileSync(fakeGit, [
      '#!/bin/sh',
      `if [ "$1" = "diff" ] && [ "$2" = "--check" ]; then echo run >> ${JSON.stringify(marker)}; exit 1; fi`,
      'exec /usr/bin/git "$@"',
      '',
    ].join('\n'));
    fs.chmodSync(fakeGit, 0o755);
    fs.writeFileSync(marker, '');

    autoland.writePolicy(repo, {
      enabled: true,
      enabled_by: 'keshav',
      strict_verify: false,
      daily_experiment: false,
      janitor: false,
    });
    const tick = runCli(['autoland', 'tick', '--json'], repo, {
      PATH: `${fakeBin}:${process.env.PATH}`,
    });
    assert.equal(tick.status, 0, tick.stderr || tick.stdout);
    const receipt = JSON.parse(tick.stdout.trim().split('\n').pop());
    assert.equal(receipt.reviews_certified, 0, JSON.stringify(receipt));
    assert.deepEqual(receipt.landed, []);
    assert.equal(fs.readFileSync(marker, 'utf8').trim().split('\n').filter(Boolean).length, 1);
    assert.equal(projectionByRef(repo)[codeTask].status, 'review');
  } finally {
    cleanupTempDir(base);
  }
});

test('tick revises certified stale allowlisted verify instead of awarding reward', () => {
  const { base, repo } = makeTempRepo();
  try {
    fs.writeFileSync(path.join(repo, 'stale-proof.js'), 'const ok = 1;\n');
    runGit(['add', 'stale-proof.js'], repo);
    runGit(['commit', '-qm', 'Commit the initial passing check'], repo);
    const codeTask = certifiedVerifiedTask(repo, 'Stale proof must not land', {
      verify: 'node --check stale-proof.js',
    });
    fs.writeFileSync(path.join(repo, 'stale-proof.js'), 'function nope {\n');

    autoland.writePolicy(repo, { enabled: true, enabled_by: 'keshav', strict_verify: false });
    const tick = runCli(['autoland', 'tick', '--json'], repo);
    assert.equal(tick.status, 0, tick.stderr || tick.stdout);
    const receipt = JSON.parse(tick.stdout.trim().split('\n').pop());
    assert.deepEqual(receipt.landed, []);
    assert.equal(receipt.revised, 1);

    const byRef = projectionByRef(repo);
    assert.equal(byRef[codeTask].status, 'claimed');
    assert.equal(byRef[codeTask].metadata.auto_accepted_at, undefined);
    assert.equal(byRef[codeTask].metadata.accepted_at, undefined);
    assert.match(byRef[codeTask].metadata.human_revision_note, /node --check stale-proof\.js \(exit 1\)/);
    assert.match(byRef[codeTask].metadata.human_revision_note, /submitted commit passed.*later edits/i);
    assert.equal(byRef[codeTask].metadata.verify_cache.code_source, 'checkout');
    assert.equal(byRef[codeTask].metadata.verify_cache.code_sha, null);
  } finally {
    cleanupTempDir(base);
  }
});

test('tick lands certified allowlisted verify when the landing re-run passes', () => {
  const { base, repo } = makeTempRepo();
  try {
    fs.writeFileSync(path.join(repo, 'fresh-proof.js'), 'const ok = 1;\n');
    // The checked file ships with the work; an untracked one could not back a landing.
    runGit(['add', 'fresh-proof.js'], repo);
    const codeTask = certifiedVerifiedTask(repo, 'Fresh proof can land', {
      verify: 'node --check fresh-proof.js',
      work: true,
    });

    autoland.writePolicy(repo, { enabled: true, enabled_by: 'keshav', strict_verify: false });
    const tick = runCli(['autoland', 'tick', '--json'], repo);
    assert.equal(tick.status, 0, tick.stderr || tick.stdout);
    const receipt = JSON.parse(tick.stdout.trim().split('\n').pop());
    assert.deepEqual(receipt.landed, [codeTask]);
    assert.equal(receipt.revised, 0);

    const byRef = projectionByRef(repo);
    assert.equal(byRef[codeTask].status, 'done');
    assert.ok(byRef[codeTask].metadata.auto_accepted_at);
  } finally {
    cleanupTempDir(base);
  }
});

for (const edited of [false, true]) test('one heartbeat shares identical checks across tasks, project edited = ' + edited, () => {
  const { base, repo } = makeTempRepo();
  // Counting the checks must not itself add a change to the project.
  const marker = path.join(base, 'shared-verify-runs.txt');
  try {
    const first = certifiedVerifiedTask(repo, 'First task shares a verifier', {
      verify: VERIFIED_DIFF_CHECK,
    });
    const second = certifiedVerifiedTask(repo, 'Second task shares a verifier', {
      verify: VERIFIED_DIFF_CHECK,
    });
    const before = projectionByRef(repo);
    assert.equal(before[first].metadata.verify, VERIFIED_DIFF_CHECK);
    assert.equal(before[second].metadata.verify, VERIFIED_DIFF_CHECK);
    if (edited) fs.writeFileSync(path.join(repo, 'new.txt'), 'local change\n');
    const fakeBin = path.join(base, 'fake-bin');
    const fakeGit = path.join(fakeBin, 'git');
    fs.mkdirSync(fakeBin, { recursive: true });
    fs.writeFileSync(fakeGit, [
      '#!/bin/sh',
      `if [ "$1" = "diff" ] && [ "$2" = "--check" ]; then echo run >> ${JSON.stringify(marker)}; fi`,
      'exec /usr/bin/git "$@"',
      '',
    ].join('\n'));
    fs.chmodSync(fakeGit, 0o755);
    fs.writeFileSync(marker, '');

    autoland.writePolicy(repo, {
      enabled: true,
      enabled_by: 'keshav',
      strict_verify: true,
      accept_all: true,
      daily_experiment: false,
      janitor: false,
    });
    const sweep = runCli(['task', 'auto-accept-certified', '--json', '--all'], repo, {
      PATH: `${fakeBin}:${process.env.PATH}`,
    });
    assert.equal(sweep.status, 0, sweep.stderr || sweep.stdout);
    const receipt = JSON.parse(sweep.stdout);
    assert.deepEqual(receipt.results.filter((row) => row.action === 'accepted').map((row) => row.ref).sort(), [first, second].sort());
    const runs = fs.readFileSync(marker, 'utf8').trim().split('\n').filter(Boolean).length;
    assert.equal(runs, edited ? 2 : 1, JSON.stringify(receipt));
  } finally {
    cleanupTempDir(base);
  }
});

test('one cached verifier failure revises every matching task', () => {
  const { base, repo } = makeTempRepo();
  const marker = path.join(repo, 'shared-failure-runs.txt');
  try {
    const first = certifiedVerifiedTask(repo, 'First task shares a failing verifier', {
      verify: VERIFIED_DIFF_CHECK,
    });
    const second = certifiedVerifiedTask(repo, 'Second task shares a failing verifier', {
      verify: VERIFIED_DIFF_CHECK,
    });
    const fakeBin = path.join(base, 'fake-bin');
    const fakeGit = path.join(fakeBin, 'git');
    fs.mkdirSync(fakeBin, { recursive: true });
    fs.writeFileSync(fakeGit, [
      '#!/bin/sh',
      `if [ "$1" = "diff" ] && [ "$2" = "--check" ]; then echo run >> ${JSON.stringify(marker)}; exit 1; fi`,
      'exec /usr/bin/git "$@"',
      '',
    ].join('\n'));
    fs.chmodSync(fakeGit, 0o755);
    fs.writeFileSync(marker, '');

    autoland.writePolicy(repo, {
      enabled: true,
      enabled_by: 'keshav',
      strict_verify: false,
    });
    const sweep = runCli(['task', 'auto-accept-certified', '--json', '--no-strict-verify'], repo, {
      PATH: `${fakeBin}:${process.env.PATH}`,
    });
    assert.equal(sweep.status, 0, sweep.stderr || sweep.stdout);
    const receipt = JSON.parse(sweep.stdout);
    assert.equal(receipt.revised, 2, JSON.stringify(receipt.results));
    assert.equal(fs.readFileSync(marker, 'utf8').trim().split('\n').filter(Boolean).length, 1);
    const after = projectionByRef(repo);
    assert.equal(after[first].status, 'claimed');
    assert.equal(after[second].status, 'claimed');
  } finally {
    cleanupTempDir(base);
  }
});

test('tick never executes a non-allowlisted verify at landing — it bounces the task instead', () => {
  const { base, repo } = makeTempRepo();
  try {
    const script = path.join(repo, 'unsafe-verify.sh');
    fs.writeFileSync(script, '#!/usr/bin/env bash\ntest -s README.md\n');
    fs.chmodSync(script, 0o755);
    runGit(['add', 'unsafe-verify.sh'], repo);
    runGit(['commit', '-qm', 'Add a check the machine must never launch'], repo);
    // Old certified jobs predate receipt binding. New jobs stop before a
    // second pass can certify a command outside the allowlist.
    const codeTask = certifiedTask(repo, 'Unsafe proof bounces instead of landing blind');
    const old = runCli(['task', 'receipt', codeTask, '--verify', 'bash unsafe-verify.sh', '--json'], repo);
    assert.equal(old.status, 0, old.stderr || old.stdout);
    const record = JSON.parse(old.stdout);
    replaceLatestProof(repo, codeTask, `[verified] \`${record.command}\` passed (exit 0)\nReceipt: ${record.receipt_path}`, record.command);
    fs.writeFileSync(script, '#!/usr/bin/env bash\ntouch should-never-run\nexit 9\n');

    autoland.writePolicy(repo, { enabled: true, enabled_by: 'keshav', strict_verify: false });
    const tick = runCli(['autoland', 'tick', '--json'], repo);
    assert.equal(tick.status, 0, tick.stderr || tick.stdout);
    const receipt = JSON.parse(tick.stdout.trim().split('\n').pop());
    // Non-allowlisted verify is never run (a run would surface exit 9 as
    // verify_failed) — but landing unchecked is no longer the fallback: the
    // task goes back for an allowlisted verify instead of minting XP blind.
    assert.deepEqual(receipt.landed, []);

    const byRef = projectionByRef(repo);
    assert.notEqual(byRef[codeTask].status, 'done');
    assert.ok(!byRef[codeTask].metadata.auto_accepted_at);
    assert.match(String(byRef[codeTask].metadata.human_revision_note || ''), /runnable verify/, JSON.stringify(receipt));
    assert.equal(fs.existsSync(path.join(repo, 'should-never-run')), false);
  } finally {
    cleanupTempDir(base);
  }
});

test('auto-accept-certified json includes unsafe verify blockers with a reason', () => {
  const { base, repo } = makeTempRepo();
  try {
    const created = runCli(['task', 'new', 'Unsafe verify blocker', '--tag', 'code', '--json'], repo);
    assert.equal(created.status, 0, created.stderr || created.stdout);
    const ref = String(JSON.parse(created.stdout).task?.display_id);
    assert.equal(runCli(['task', 'claim', ref, '--as', 'builder'], repo).status, 0);
    // --no-falsify-check: this fixture NEEDS the unsafe no-op verify to reach
    // the autoland blocker it is testing; the falsifier probe would refuse it.
    const ready = runCli(['task', 'ready', ref, '--verify', 'true', '--no-falsify-check', '--as', 'builder'], repo);
    assert.equal(ready.status, 0, ready.stderr || ready.stdout);

    // This reads the blocker the review list shows, so the tick's reroute
    // (which sends such a job back to its builder in the same pass, see
    // test/check-shape-reroute.test.js) is switched off here.
    autoland.writePolicy(repo, { enabled: true, enabled_by: 'keshav', strict_verify: false, check_reroute: false });
    const tick = runCli(['autoland', 'tick', '--json'], repo);
    assert.equal(tick.status, 0, tick.stderr || tick.stdout);
    const receipt = JSON.parse(tick.stdout.trim().split('\n').pop());
    assert.equal(receipt.reviews_certified, 0);
    assert.deepEqual(receipt.landed, []);

    const preview = runCli(['task', 'auto-accept-certified', '--json'], repo);
    assert.equal(preview.status, 0, preview.stderr || preview.stdout);
    const payload = JSON.parse(preview.stdout);
    const item = payload.queue.items.find(row => row.display_id === ref);
    assert.ok(item, JSON.stringify(payload.queue));
    assert.equal(item.queue_role, 'blocked');
    assert.equal(item.reason, 'verification_command_unsupported');
    assert.equal(projectionByRef(repo)[ref].metadata.verify, 'true');
    assert.equal(item.next_command, `atris task show ${ref}`);
    assert.equal(item.accept_command, null);
    assert.match(item.next_action_detail, /direct check/);
  } finally {
    cleanupTempDir(base);
  }
});

test('tick from an agent session lands under the standing policy with a real-number receipt', () => {
  const { base, repo } = makeTempRepo();
  const agentEnv = { CLAUDECODE: '1' };
  try {
    // a proof-backed row: runnable check, NOT yet agent_certified — the tick
    // must certify it via strict verify and land it in one heartbeat
    const codeTask = proofBackedTask(repo, 'Agent-session landing', { tag: 'code', work: true });

    // guard intact: without the standing policy, an agent env cannot
    // live-accept even with a per-run human-confirmation claim
    const refused = runCli(['task', 'auto-accept-certified', '--confirm-human-accept', '--as', 'keshavrao', '--json'], repo, agentEnv);
    assert.equal(JSON.parse(refused.stdout).reason, 'agent_proof_only_human_accept_blocked');

    autoland.writePolicy(repo, { enabled: true, enabled_by: 'keshav', strict_verify: false });
    // the tick invoked WITH agent markers (a Claude session running
    // `atris autoland tick`): before the fix, the spawned sweep failTask'd
    // on agentProofOnlyMode and the receipt showed landed:[] with null
    // certified/scanned — a blind heartbeat that looked like "no work".
    const tick = runCli(['autoland', 'tick', '--json'], repo, agentEnv);
    assert.equal(tick.status, 0, tick.stderr || tick.stdout);
    const receipt = JSON.parse(tick.stdout.trim().split('\n').pop());
    assert.equal(receipt.accept_error, undefined, JSON.stringify(receipt));
    assert.deepEqual(receipt.landed, [codeTask]);
    // the receipt carries the sweep's real numbers, never nulls when rows exist
    assert.equal(typeof receipt.certified, 'number');
    assert.equal(typeof receipt.scanned, 'number');
    assert.ok(receipt.scanned >= 1, JSON.stringify(receipt));

    const projection = JSON.parse(fs.readFileSync(path.join(repo, '.atris', 'state', 'tasks.projection.json'), 'utf8'));
    const byRef = Object.fromEntries(projection.tasks.map((t) => [t.display_id, t]));
    assert.equal(byRef[codeTask].status, 'done');
    // the accept actor is the policy owner, not the agent
    assert.equal(byRef[codeTask].metadata.accepted_by, 'keshav');
  } finally {
    cleanupTempDir(base);
  }
});

test('tick still certifies when policy contains drain_reviews false', () => {
  const { base, repo } = makeTempRepo();
  try {
    const id = proofBackedTask(repo, 'Drain reviews ignored', { tag: 'code', work: true });
    autoland.writePolicy(repo, {
      enabled: true,
      enabled_by: 'keshav',
      strict_verify: false,
      drain_reviews: false,
    });
    const tick = runCli(['autoland', 'tick', '--json'], repo);
    assert.equal(tick.status, 0, tick.stderr || tick.stdout);
    const receipt = JSON.parse(tick.stdout.trim().split('\n').pop());
    assert.equal(receipt.reviews_certified, 1);
    assert.deepEqual(receipt.landed, [id]);
  } finally {
    cleanupTempDir(base);
  }
});

test('two passes from one actor cannot land until the tick independently re-runs the check', () => {
  const { base, repo } = makeTempRepo();
  try {
    const id = proofBackedTask(repo, 'Same reviewer twice', { tag: 'code', work: true });
    // second pass by the SAME actor: not certified and not landable
    // (needs_independent_reviewer) until a distinct actor re-runs the check
    const verify = projectionByRef(repo)[id].metadata.verify;
    assert.equal(runCli(['task', 'ready', String(id), '--verify', verify, '--as', 'builder'], repo).status, 0);

    autoland.writePolicy(repo, { enabled: true, enabled_by: 'keshav', strict_verify: false });
    const tick = runCli(['autoland', 'tick', '--json'], repo);
    assert.equal(tick.status, 0, tick.stderr || tick.stdout);
    const receipt = JSON.parse(tick.stdout.trim().split('\n').pop());
    assert.equal(receipt.reviews_certified, 1);
    assert.deepEqual(receipt.landed, [id]);
  } finally {
    cleanupTempDir(base);
  }
});

test('landing sweep auto-lands merged branch residue', () => {
  const { base, repo } = makeTempRepo();
  try {
    runGit(['branch', 'merged-residue'], repo);

    const sweep = require('../commands/autoland').sweepLanding(repo);

    assert.equal(sweep.reaped.branches, 1);
    assert.equal(runGit(['branch', '--list', 'merged-residue'], repo).stdout.trim(), '');
    assert.equal(sweep.after.landed, 0);
  } finally {
    cleanupTempDir(base);
  }
});

test('landing sweep reaps TTL-expired work through the salvage contract', () => {
  const { base, repo } = makeTempRepo();
  try {
    commitOnBranch(repo, 'expired-work', 'expired.txt', { backdate: '2026-05-01T00:00:00' });

    const sweep = require('../commands/autoland').sweepLanding(repo);

    assert.equal(sweep.reaped.branches, 1);
    assert.ok(sweep.reaped.bundle, 'expired unmerged work must be bundled before deletion');
    assert.ok(fs.existsSync(sweep.reaped.bundle));
    assert.equal(runGit(['branch', '--list', 'expired-work'], repo).stdout.trim(), '');
  } finally {
    cleanupTempDir(base);
  }
});

test('landing sweep leaves a recent live worktree untouched', () => {
  const { base, repo } = makeTempRepo();
  try {
    const wtPath = path.join(base, 'fresh-live-wt');
    runGit(['worktree', 'add', '-b', 'fresh-live-work', wtPath, 'master'], repo);

    const sweep = require('../commands/autoland').sweepLanding(repo);

    assert.equal(sweep.reaped.worktrees, 0);
    assert.equal(fs.existsSync(wtPath), true);
    assert.match(runGit(['branch', '--list', 'fresh-live-work'], repo).stdout, /fresh-live-work/);
  } finally {
    cleanupTempDir(base);
  }
});

test('landing sweep escalates 48h-stale active work into the digest', () => {
  const { base, repo } = makeTempRepo();
  try {
    const staleDate = new Date(Date.now() - 72 * 60 * 60 * 1000).toISOString();
    commitOnBranch(repo, 'stale-active-work', 'stale-active.txt', { backdate: staleDate });

    const sweep = require('../commands/autoland').sweepLanding(repo);
    assert.equal(sweep.reaped.branches, 0);
    assert.equal(runGit(['branch', '--list', 'stale-active-work'], repo).stdout.trim().replace(/^\*\s*/, ''), 'stale-active-work');
    assert.deepEqual(sweep.stale.map((item) => item.name), ['stale-active-work']);

    const digest = autoland.composeDigest({
      accepted: { auto: [], human: [] },
      waiting: [],
      landed: { branches: 2, due: 0 },
      project: 'demo',
      landingSweep: {
        stale_count: sweep.stale.length,
        stale: sweep.stale,
        human_count: sweep.human.length,
        human: sweep.human,
      },
    });
    assert.match(digest, /stuck in the air past 48h: 1 piece needs a human/);
    assert.match(digest, /oldest: stale-active-work \(\d+h\); inspect: atris land/);
    assert.match(digest, /in the air: 2 pieces, 1 stale/);
    assert.doesNotMatch(digest, /all fresh/);

    const plural = autoland.composeDigest({
      accepted: { auto: [], human: [] },
      waiting: [],
      landed: null,
      project: 'demo',
      landingSweep: { stale_count: 2, stale: sweep.stale },
    });
    assert.match(plural, /2 pieces need a human/);
    assert.doesNotMatch(plural, /2 pieces needs/);
  } finally {
    cleanupTempDir(base);
  }
});

test('tick drains the landing hourly: landed branches reap themselves every run', () => {
  const { base, repo } = makeTempRepo();
  try {
    // a branch with no commits ahead of master is residue — the exact thing
    // that piles into "N overdue" on the boot banner when no human reaps
    runGit(['branch', 'residue-branch'], repo);
    autoland.writePolicy(repo, { enabled: true, enabled_by: 'keshav', strict_verify: false });

    const tick = runCli(['autoland', 'tick', '--json'], repo);
    assert.equal(tick.status, 0, tick.stderr || tick.stdout);
    const receipt = JSON.parse(tick.stdout.trim().split('\n').pop());
    assert.equal(receipt.reaped.branches, 1);
    const branches = runGit(['branch', '--list', 'residue-branch'], repo);
    assert.equal(branches.stdout.trim(), '');

    // same day, second tick: the sweep still runs, but has nothing left to reap
    const again = runCli(['autoland', 'tick', '--json'], repo);
    const receipt2 = JSON.parse(again.stdout.trim().split('\n').pop());
    assert.equal(receipt2.reaped.branches, 0);
    const state = JSON.parse(fs.readFileSync(path.join(repo, '.atris', 'state', 'autoland.json'), 'utf8'));
    assert.equal(state.last_reap_date, new Date().toISOString().slice(0, 10));
    assert.ok(state.last_reap_at);
  } finally {
    cleanupTempDir(base);
  }
});

test('tick janitor and landing sweep remove only old clean copies', () => {
  const { base, repo } = makeTempRepo();
  try {
    const freshWt = path.join(base, 'fresh-wt');
    const oldWt = path.join(base, 'old-wt');
    const dirtyWt = path.join(base, 'dirty-wt');
    runGit(['worktree', 'add', '-b', 'fresh-residue', freshWt, 'master'], repo);
    runGit(['worktree', 'add', '-b', 'old-residue', oldWt, 'master'], repo);
    runGit(['worktree', 'add', '-b', 'dirty-residue', dirtyWt, 'master'], repo);
    // Git's own removal check obeys this display preference too.
    runGit(['config', 'status.showUntrackedFiles', 'no'], repo);
    fs.writeFileSync(path.join(dirtyWt, 'scratch.txt'), 'unsaved\n');
    const oldStamp = new Date(Date.now() - 61 * 60 * 1000);
    fs.utimesSync(oldWt, oldStamp, oldStamp);
    fs.utimesSync(dirtyWt, oldStamp, oldStamp);

    autoland.writePolicy(repo, { enabled: true, enabled_by: 'keshav', strict_verify: false });
    const tick = runCli(['autoland', 'tick', '--json'], repo);
    assert.equal(tick.status, 0, tick.stderr || tick.stdout);
    const receipt = JSON.parse(tick.stdout.trim().split('\n').pop());
    // Both cleanup paths run in one tick. The second must respect what the
    // first kept, even when the last commit on that branch already landed.
    const totalReapedWorktrees = (Number(receipt.worktrees_reaped) || 0)
      + ((receipt.reaped && Number(receipt.reaped.worktrees)) || 0);
    assert.equal(totalReapedWorktrees, 1);
    assert.equal(fs.existsSync(freshWt), true);
    assert.equal(fs.existsSync(oldWt), false);
    assert.equal(fs.readFileSync(path.join(dirtyWt, 'scratch.txt'), 'utf8'), 'unsaved\n');
    assert.match(runGit(['branch', '--list', 'fresh-residue'], repo).stdout, /fresh-residue/);
    assert.equal(runGit(['branch', '--list', 'old-residue'], repo).stdout.trim(), '');
    assert.match(runGit(['branch', '--list', 'dirty-residue'], repo).stdout, /dirty-residue/);
    assert.ok(receipt.reaped.keptWorktrees.some(line => line.endsWith('dirty-wt (unsaved changes)')));
    assert.equal(receipt.reaped.patches, 0);
    assert.equal(receipt.reaped.untracked, 0);
  } finally {
    cleanupTempDir(base);
  }
});

test('accept_all policy: check-less work bounces back for a verify, protected lanes wait', () => {
  const { base, repo } = makeTempRepo();
  try {
    // one pass, one actor, no runnable check — even accept_all refuses to land
    // it (landing an unverified proof mints XP the signal chain can't trust);
    // the tick revises it back with instructions to record a verify instead.
    const created = runCli(['task', 'new', 'Loose bar bounces back', '--tag', 'code', '--json'], repo);
    const id = String(JSON.parse(created.stdout).task?.display_id);
    assert.equal(runCli(['task', 'claim', id, '--as', 'builder'], repo).status, 0);
    assert.equal(runCli(['task', 'ready', id, '--proof', 'Receipt saved at atris/runs/demo-receipt.json, reviewed the rendered output end to end.', '--as', 'builder'], repo).status, 0);
    const billingTask = certifiedTask(repo, 'Wire the vendor payment', { tag: 'billing' });

    autoland.writePolicy(repo, { enabled: true, enabled_by: 'keshav', accept_all: true });
    const tick = runCli(['autoland', 'tick', '--json'], repo);
    assert.equal(tick.status, 0, tick.stderr || tick.stdout);
    const receipt = JSON.parse(tick.stdout.trim().split('\n').pop());
    assert.ok(!receipt.landed.includes(id), `expected ${id} NOT in ${JSON.stringify(receipt.landed)}`);
    assert.ok(!receipt.landed.includes(billingTask));

    const projection = JSON.parse(fs.readFileSync(path.join(repo, '.atris', 'state', 'tasks.projection.json'), 'utf8'));
    const byRef = Object.fromEntries(projection.tasks.map((t) => [t.display_id, t]));
    // bounced back to the builder (claimed), carrying the revise note
    assert.equal(byRef[id].status, 'claimed');
    assert.equal(byRef[billingTask].status, 'review');
  } finally {
    cleanupTempDir(base);
  }
});

test('tick is a no-op when the policy is off', () => {
  const { base, repo } = makeTempRepo();
  try {
    certifiedTask(repo, 'Some certified work', { tag: 'code' });
    autoland.writePolicy(repo, { enabled: false, enabled_by: 'keshav' });
    const tick = runCli(['autoland', 'tick', '--json'], repo);
    assert.equal(tick.status, 0);
    const receipt = JSON.parse(tick.stdout.trim().split('\n').pop());
    assert.equal(receipt.enabled, false);
    assert.deepEqual(receipt.landed, []);
  } finally {
    cleanupTempDir(base);
  }
});

test('autoland tick survives a throwing wish sweep', async () => {
  const { base, repo } = makeTempRepo();
  const commandsAutoland = require('../commands/autoland');
  const wish = require('../commands/wish');
  const original = wish.sweepWishes;
  try {
    autoland.writePolicy(repo, { enabled: true, enabled_by: 'keshav', accept_all: true });
    wish.sweepWishes = () => {
      throw new Error('wish sweep exploded');
    };
    const receipt = {
      at: new Date().toISOString(),
      landed: [],
      alarms: 0,
      digest_sent: false,
      enabled: true,
    };
    const code = await commandsAutoland.runTickBody(repo, {
      json: false,
      policy: autoland.readPolicy(repo),
      receipt,
    });
    assert.equal(code, 0);
    assert.match(receipt.wish_dispatch_error, /wish sweep exploded/);
    assert.deepEqual(receipt.landed, []);
  } finally {
    wish.sweepWishes = original;
    cleanupTempDir(base);
  }
});

test('tick lock: a live concurrent tick is skipped, a stale lock is not', () => {
  const { base, repo } = makeTempRepo();
  try {
    autoland.writePolicy(repo, { enabled: true, enabled_by: 'keshav', accept_all: true });
    const lockPath = path.join(repo, '.atris', 'state', 'autoland.tick.lock');
    fs.mkdirSync(path.dirname(lockPath), { recursive: true });
    // live: this test process's pid, fresh timestamp
    fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, at: Date.now() }));
    const skipped = runCli(['autoland', 'tick', '--json'], repo);
    const receipt = JSON.parse(skipped.stdout.trim().split('\n').pop());
    assert.equal(receipt.skipped_reason, 'tick_already_running');
    assert.deepEqual(receipt.landed, []);
    // stale: same pid but an hour old — the tick runs and clears the lock
    fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, at: Date.now() - 60 * 60 * 1000 }));
    const ran = runCli(['autoland', 'tick', '--json'], repo);
    const receipt2 = JSON.parse(ran.stdout.trim().split('\n').pop());
    assert.equal(receipt2.skipped_reason, undefined);
    assert.equal(fs.existsSync(lockPath), false);
  } finally {
    cleanupTempDir(base);
  }
});

test('a failed landing sweep is not a secret: receipt, state, status, digest all carry it', () => {
  const outer = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-autoland-test-'));
  const repo = path.join(outer, 'repo');
  fs.mkdirSync(repo, { recursive: true });
  runGit(['init', '-b', 'trunk'], repo); // no master/main: the sweep throws
  runGit(['config', 'user.email', 'test@example.com'], repo);
  runGit(['config', 'user.name', 'Test'], repo);
  fs.writeFileSync(path.join(repo, 'README.md'), '# fixture\n');
  runGit(['add', '.'], repo);
  runGit(['commit', '-m', 'init'], repo);
  try {
    autoland.writePolicy(repo, { enabled: true, enabled_by: 'keshav', accept_all: true });
    const tick = runCli(['autoland', 'tick', '--json'], repo);
    const receipt = JSON.parse(tick.stdout.trim().split('\n').pop());
    assert.match(String(receipt.reap_error), /master|main/);
    const state = JSON.parse(fs.readFileSync(path.join(repo, '.atris', 'state', 'autoland.json'), 'utf8'));
    assert.match(state.last_reap_error.error, /master|main/);
    const status = runCli(['autoland', 'status'], repo);
    assert.match(status.stdout, /cleanup trouble/);
    const digest = runCli(['autoland', 'digest'], repo);
    assert.match(digest.stdout, /cleanup trouble: the landing sweep failed/);
  } finally {
    cleanupTempDir(outer);
  }
});

test('daily tick expires missions parked for a week, keeps fresh and running ones', () => {
  const { base, repo } = makeTempRepo();
  try {
    autoland.writePolicy(repo, { enabled: true, enabled_by: 'keshav', accept_all: true });
    const stateDir = path.join(repo, '.atris', 'state');
    fs.mkdirSync(stateDir, { recursive: true });
    const old = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000).toISOString();
    const missions = [
      // updated_at fresh on purpose: machine re-saves bump it daily, so
      // expiry must key off last_tick_at/created_at, never updated_at.
      { schema: 'atris.mission.v1', id: 'mission-old-paused', owner: 'neo', objective: 'ancient smoke test', status: 'paused', created_at: old, last_tick_at: old, updated_at: new Date().toISOString() },
      { schema: 'atris.mission.v1', id: 'mission-old-auth', owner: 'neo', objective: 'needs login', status: 'paused', stop_reason: 'auth-required', created_at: old, last_tick_at: old, updated_at: new Date().toISOString() },
      { schema: 'atris.mission.v1', id: 'mission-old-running', owner: 'neo', objective: 'long haul, still ticking', status: 'running', created_at: old, updated_at: old },
      { schema: 'atris.mission.v1', id: 'mission-fresh-paused', owner: 'neo', objective: 'paused yesterday', status: 'paused', created_at: new Date().toISOString(), updated_at: new Date().toISOString() },
    ];
    fs.writeFileSync(path.join(stateDir, 'missions.jsonl'), missions.map((m) => JSON.stringify(m)).join('\n') + '\n');
    const tick = runCli(['autoland', 'tick', '--json'], repo);
    const receipt = JSON.parse(tick.stdout.trim().split('\n').pop());
    assert.equal(receipt.mission_expiry_error, undefined);
    // the hourly janitor (48h paused leash) reaches the old paused mission
    // before the daily 7-day expiry does
    assert.equal(receipt.missions_stopped, 1);
    assert.equal(receipt.missions_held, 1);
    assert.deepEqual(receipt.missions_held_refs, ['mission-old-auth']);
    assert.deepEqual(receipt.missions_held_reasons, { 'auth-required': 1 });
    const { loadMissionMap } = require('../commands/mission');
    const map = loadMissionMap(repo);
    assert.equal(map.get('mission-old-paused').status, 'stopped');
    assert.match(map.get('mission-old-paused').stop_reason, /expired after 48\+ idle hours/);
    assert.match(map.get('mission-old-paused').stop_reason, /revive with: atris mission tick/);
    assert.equal(map.get('mission-old-auth').status, 'paused');
    assert.equal(map.get('mission-old-auth').stop_reason, 'auth-required');
    assert.equal(map.get('mission-old-running').status, 'running');
    assert.equal(map.get('mission-fresh-paused').status, 'paused');
    const state = autoland.readState(repo);
    assert.equal(state.janitor.missions_held, 1);
    assert.equal(state.janitor.mission_holds['mission-old-auth'].reason, 'auth-required');
  } finally {
    cleanupTempDir(base);
  }
});

// CLI-810: the janitor folds `mission stop` (paused > 48h) and
// `worktree cleanup --apply` (merged into base) into every hourly tick,
// with counts on the tick line and an off switch in the policy json.
test('janitor: a zombie paused mission and a merged worktree disappear on the next tick', () => {
  const { base, repo } = makeTempRepo();
  try {
    autoland.writePolicy(repo, { enabled: true, enabled_by: 'keshav', accept_all: true });
    const stateDir = path.join(repo, '.atris', 'state');
    fs.mkdirSync(stateDir, { recursive: true });
    const threeDaysAgo = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000).toISOString();
    const missions = [
      { schema: 'atris.mission.v1', id: 'mission-zombie', owner: 'neo', objective: 'left paused', status: 'paused', created_at: threeDaysAgo, last_tick_at: threeDaysAgo, updated_at: new Date().toISOString() },
      { schema: 'atris.mission.v1', id: 'mission-alive', owner: 'neo', objective: 'still running', status: 'running', created_at: threeDaysAgo, updated_at: threeDaysAgo },
    ];
    fs.writeFileSync(path.join(stateDir, 'missions.jsonl'), missions.map((m) => JSON.stringify(m)).join('\n') + '\n');
    // a clean worktree whose head is already merged into base, backdated
    // past the fresh-worktree grace window so the janitor may reap it
    const wtPath = path.join(base, 'merged-wt');
    runGit(['worktree', 'add', '-b', 'task/merged-fixture', wtPath], repo);
    const staleStamp = new Date(Date.now() - 61 * 60 * 1000);
    fs.utimesSync(wtPath, staleStamp, staleStamp);
    autoland.writeState(repo, { alerts: {}, last_digest_date: new Date().toISOString().slice(0, 10) });
    const tick = runCli(['autoland', 'tick', '--json'], repo);
    assert.equal(tick.status, 0, tick.stderr || tick.stdout);
    const receipt = JSON.parse(tick.stdout.trim().split('\n').pop());
    assert.equal(receipt.janitor_mission_error, undefined);
    assert.equal(receipt.janitor_worktree_error, undefined);
    assert.equal(receipt.missions_stopped, 1);
    assert.deepEqual(receipt.missions_stopped_refs, ['mission-zombie']);
    assert.equal(receipt.worktrees_reaped, 1);
    const { loadMissionMap } = require('../commands/mission');
    const map = loadMissionMap(repo);
    assert.equal(map.get('mission-zombie').status, 'stopped');
    assert.match(map.get('mission-zombie').stop_reason, /expired after 48\+ idle hours \(was paused\)/);
    assert.equal(map.get('mission-alive').status, 'running');
    assert.equal(fs.existsSync(wtPath), false, 'merged worktree should be removed');
    // counts accumulate for the daily digest
    const state = autoland.readState(repo);
    assert.equal(state.janitor.missions_stopped, 1);
    assert.equal(state.janitor.worktrees_reaped, 1);
    // human tick line carries both counts
    const plain = runCli(['autoland', 'tick'], repo);
    assert.match(plain.stdout, /janitor stopped \d+ missions? \+ reaped \d+ worktrees?/);
    assert.match(plain.stdout, /wishes: \d+ dispatched, \d+ waiting on operator/);
  } finally {
    cleanupTempDir(base);
  }
});

test('janitor: policy janitor:false leaves the zombie mission while landing sweep still protects fresh worktrees', () => {
  const { base, repo } = makeTempRepo();
  try {
    autoland.writePolicy(repo, { enabled: true, enabled_by: 'keshav', accept_all: true, janitor: false });
    const stateDir = path.join(repo, '.atris', 'state');
    fs.mkdirSync(stateDir, { recursive: true });
    const threeDaysAgo = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000).toISOString();
    fs.writeFileSync(path.join(stateDir, 'missions.jsonl'), JSON.stringify(
      { schema: 'atris.mission.v1', id: 'mission-zombie', owner: 'neo', objective: 'left paused', status: 'paused', created_at: threeDaysAgo, last_tick_at: threeDaysAgo, updated_at: threeDaysAgo }
    ) + '\n');
    const wtPath = path.join(base, 'merged-wt');
    runGit(['worktree', 'add', '-b', 'task/merged-fixture', wtPath], repo);
    // janitor:false disables mission/worktree janitor cleanup, but the
    // landing sweep still runs hourly and protects this fresh side copy.
    autoland.writeState(repo, { alerts: {}, last_reap_date: new Date().toISOString().slice(0, 10) });
    const tick = runCli(['autoland', 'tick', '--json'], repo);
    assert.equal(tick.status, 0, tick.stderr || tick.stdout);
    const receipt = JSON.parse(tick.stdout.trim().split('\n').pop());
    assert.equal(receipt.missions_stopped, 0);
    assert.equal(receipt.worktrees_reaped, 0);
    const { loadMissionMap } = require('../commands/mission');
    assert.equal(loadMissionMap(repo).get('mission-zombie').status, 'paused');
    assert.equal(fs.existsSync(wtPath), true, 'worktree must survive with janitor off');
  } finally {
    cleanupTempDir(base);
  }
});

test('digest carries the janitor tally in plain language, silent when it did nothing', () => {
  const baseArgs = {
    accepted: { auto: [], human: [] },
    waiting: [],
    landed: null,
    project: 'demo',
  };
  const withTally = autoland.composeDigest({ ...baseArgs, janitor: { missions_stopped: 2, worktrees_reaped: 1 } });
  assert.match(withTally, /tidied up: 2 stale missions stopped, 1 merged worktree cleared/);
  const withReasons = autoland.composeDigest({
    ...baseArgs,
    janitor: {
      missions_stopped: 1,
      worktrees_reaped: 0,
      mission_stop_reasons: { 'paused-idle': 1 },
      mission_holds: {
        'mission-auth': { id: 'mission-auth', reason: 'auth-required' },
      },
    },
  });
  assert.match(withReasons, /held: 1 mission awaiting login \(auth-required\)/);
  assert.match(withReasons, /stopped: 1 mission stale after the idle window \(paused-idle\)/);
  const without = autoland.composeDigest({ ...baseArgs, janitor: null });
  assert.doesNotMatch(without, /tidied up/);
});

test('daily tick verifies planning missions after all linked repair tasks close', () => {
  const { base, repo } = makeTempRepo();
  try {
    const missionId = 'mission-closed-task-planning';
    fs.writeFileSync(path.join(repo, 'proof.txt'), 'verifier can pass\n', 'utf8');
    runGit(['add', 'proof.txt'], repo);
    runGit(['commit', '-qm', 'Include the mission verifier input'], repo);
    const add = runCli([
      'task',
      'add',
      'Repair the golden path blocker',
      '--tag',
      'golden-path',
      '--goal-id',
      missionId,
      '--json',
    ], repo);
    assert.equal(add.status, 0, add.stderr || add.stdout);
    const ref = JSON.parse(add.stdout).task.display_id;
    assert.equal(runCli(['task', 'claim', ref, '--as', 'builder'], repo).status, 0);
    assert.equal(runCli([
      'task',
      'ready',
      ref,
      '--verify',
      VERIFIED_DIFF_CHECK,
      '--as',
      'builder',
      '--json',
    ], repo).status, 0);

    const stateDir = path.join(repo, '.atris', 'state');
    fs.mkdirSync(stateDir, { recursive: true });
    fs.writeFileSync(path.join(stateDir, 'missions.jsonl'), `${JSON.stringify({
      schema: 'atris.mission.v1',
      id: missionId,
      owner: 'onboarding',
      objective: 'Golden path closure smoke',
      status: 'planning',
      runner: 'manual',
      cadence: 'manual',
      verifier: 'test -f proof.txt',
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    })}\n`);

    autoland.writePolicy(repo, { enabled: true, enabled_by: 'keshav', accept_all: true });
    const tick = runCli(['autoland', 'tick', '--json'], repo);
    assert.equal(tick.status, 0, tick.stderr || tick.stdout);
    const receipt = JSON.parse(tick.stdout.trim().split('\n').pop());
    assert.deepEqual(receipt.verified_missions.map((mission) => mission.id), [missionId]);
    assert.equal(receipt.verified_missions[0].result, 'passed');
    assert.equal(receipt.mission_verify_errors, undefined, JSON.stringify(receipt.mission_verify_errors));

    const projection = JSON.parse(fs.readFileSync(path.join(repo, '.atris', 'state', 'tasks.projection.json'), 'utf8'));
    const repairTask = projection.tasks.find((task) => task.display_id === ref);
    assert.equal(repairTask.status, 'done');
    const { loadMissionMap } = require('../commands/mission');
    const mission = loadMissionMap(repo).get(missionId);
    assert.equal(mission.status, 'ready');
    assert.equal(mission.verifier_result.passed, true);
  } finally {
    cleanupTempDir(base);
  }
});

test('daily experiment hook runs when policy allows', () => {
  const { base, repo } = makeTempRepo();
  try {
    fs.mkdirSync(path.join(repo, 'atris'), { recursive: true });
    autoland.writePolicy(repo, { enabled: true, enabled_by: 'keshav', daily_experiment: true });
    autoland.writeState(repo, {
      alerts: {},
      last_reap_date: new Date().toISOString().slice(0, 10),
      last_digest_date: new Date().toISOString().slice(0, 10),
    });
    const tick = runCli(['autoland', 'tick', '--json'], repo);
    assert.equal(tick.status, 0, tick.stderr || tick.stdout);
    const receipt = JSON.parse(tick.stdout.trim().split('\n').pop());
    assert.ok(receipt.daily_experiment);
    assert.equal(receipt.daily_experiment_skipped, undefined);
    assert.equal(receipt.daily_experiment.result.reason, 'queue_empty');
  } finally {
    cleanupTempDir(base);
  }
});

test('daily experiment hook is skipped when daily_experiment is false', () => {
  const { base, repo } = makeTempRepo();
  try {
    fs.mkdirSync(path.join(repo, 'atris'), { recursive: true });
    autoland.writePolicy(repo, { enabled: true, enabled_by: 'keshav', daily_experiment: false });
    autoland.writeState(repo, {
      alerts: {},
      last_reap_date: new Date().toISOString().slice(0, 10),
      last_digest_date: new Date().toISOString().slice(0, 10),
    });
    const tick = runCli(['autoland', 'tick', '--json'], repo);
    assert.equal(tick.status, 0, tick.stderr || tick.stdout);
    const receipt = JSON.parse(tick.stdout.trim().split('\n').pop());
    assert.equal(receipt.daily_experiment_skipped, true);
    assert.equal(receipt.daily_experiment, undefined);
  } finally {
    cleanupTempDir(base);
  }
});

// Regression: cron has no Homebrew PATH, so every `npm run ...` verifier
// returned ENOENT, mapped to verify_failed, and 16 landable rows were skipped
// silently every hour for 20 days. Two separate guarantees below: recorded
// checks must be runnable without a shell, and a check the harness cannot
// execute must never be reported as a verdict on the diff.
test('verify commands run without inheriting a shell PATH', () => {
  const { runVerifyCommand } = require('../lib/auto-accept-certified');
  const cronLikeEnv = { PATH: '/usr/bin:/bin', HOME: process.env.HOME };
  const original = process.env;
  try {
    process.env = cronLikeEnv;
    const result = runVerifyCommand('node --check test/autoland.test.js', repoRoot);
    assert.equal(result.reason, 'verify_passed', JSON.stringify(result));
    assert.equal(result.ok, true);
  } finally {
    process.env = original;
  }
});

test('an unrunnable check is an alarm, never a failing verdict', () => {
  const { runVerifyCommand } = require('../lib/auto-accept-certified');
  const result = runVerifyCommand('atris-not-a-real-binary verify-artifact README.md', repoRoot);
  // Either the allowlist rejects it or the spawn cannot find it; what must
  // never happen is it coming back as verify_failed, which reads as "the
  // work is bad" when the truth is "this machine could not check".
  assert.notEqual(result.reason, 'verify_failed', JSON.stringify(result));
  assert.equal(result.ok, false);
});

test('a missing verifier binary blocks accept-all instead of landing unchecked', () => {
  const task = {
    id: 't1',
    display_id: 'WEB-1',
    status: 'review',
    tag: 'web',
    metadata: { verify: 'tsc', agent_certified: true },
    review: { approval_status: 'pending', proof: 'Ran: tsc = exit 0' },
  };
  const evaluation = evaluateAutoAccept(task, {
    acceptAll: true,
    strictVerify: false,
    executeVerify: true,
    verifyCache: new Map(),
  });
  if (evaluation.eligible) {
    assert.fail('accept-all landed a task whose recorded check could not be executed');
  }
});

// Regression: WEB-410 declared "PROTECTED LANE: auth/session minting ...
// never self-land" in its own title, carried tag 'endgame', and auto-landed
// on 2026-07-25. Safety routed through a tag field authors leave empty fails
// open silently.
test('a protected lane declared in the task text blocks auto-accept', () => {
  const { declaredProtectedLane } = require('../lib/auto-accept-certified');
  const task = {
    id: 't1',
    display_id: 'WEB-410',
    status: 'review',
    tag: 'endgame',
    title: 'Seeded-session funnel smoke. PROTECTED LANE: auth/session minting — engine proposes the diff, orchestrator reviews pre-land, never self-land.',
    metadata: { agent_certified: true },
    review: { approval_status: 'pending', proof: 'Ran: npm test = exit 0' },
  };
  assert.ok(declaredProtectedLane(task), 'declaration not detected');
  const evaluation = evaluateAutoAccept(task, {
    acceptAll: true, strictVerify: false, executeVerify: false, verifyCache: new Map(),
  });
  assert.equal(evaluation.eligible, false);
  assert.equal(evaluation.reason, 'declared_protected_lane');
});

// An untagged row cannot be assumed safe: WEB-406 (Stripe checkout + paywall)
// landed carrying no tag at all.
test('an untagged money-lane task is caught by its text', () => {
  const { sniffedProtectedLane } = require('../lib/auto-accept-certified');
  const task = {
    id: 't2',
    display_id: 'WEB-406',
    status: 'review',
    tag: null,
    title: 'Free-user personal computer paywall screen (Pro/Business checkout) + fix execute slug uuid bug',
    metadata: { agent_certified: true },
    review: { approval_status: 'pending', proof: 'Ran: npm test = exit 0' },
  };
  assert.equal(sniffedProtectedLane(task).lane, 'billing');
  const evaluation = evaluateAutoAccept(task, {
    acceptAll: true, strictVerify: false, executeVerify: false, verifyCache: new Map(),
  });
  assert.equal(evaluation.eligible, false);
  assert.equal(evaluation.reason, 'untagged_protected_lane_text');
});

// The failure mode of an over-eager guard is a wedged loop, which is the same
// outage as failing open. Ordinary untagged frontend work must still land.
test('ordinary untagged work is not held by the protected-lane guards', () => {
  const { declaredProtectedLane, sniffedProtectedLane } = require('../lib/auto-accept-certified');
  const ordinary = [
    'Fix design-gate red on master: LoginOptions.tsx shipped 13 arbitrary-hex classes',
    'GM tidy pack: drop duplicate dashboard refetch on group-chip change',
    'OrbChatPanel: tool calls must render above assistant text',
    'Member view v1: click a member to see their real process (receipts as RunTimeline)',
    'Fix member detail wake refresh and inline chat focus',
  ];
  for (const title of ordinary) {
    const task = { title, tag: null, objective: '' };
    assert.equal(declaredProtectedLane(task), null, `false declared match: ${title}`);
    assert.equal(sniffedProtectedLane(task), null, `false lane match: ${title}`);
  }
});

// Regression: the read-only status path (executeVerify:false) said five rows
// would "pass the recheck, then land" all night while every hourly tick
// skipped them as verify_command_not_allowed. Status must apply the same
// command allowlist the landing gate applies.
test('status path refuses a disallowed check instead of promising a landing', () => {
  const task = {
    id: 'task-status-truth',
    display_id: 'CLI-TRUTH',
    status: 'review',
    tag: 'code',
    metadata: { verify: 'bash scripts/never-allowlisted.sh', agent_certified: true },
    review: { approval_status: 'pending', proof: 'Ran: bash = exit 0' },
    events: [
      { event_type: 'proof_ready', actor: 'codex' },
      { event_type: 'reviewed', actor: 'claude' },
    ],
  };
  const evaluation = evaluateAutoAccept(task, {
    acceptAll: true,
    strictVerify: false,
    executeVerify: false,
  });
  assert.equal(evaluation.eligible, false);
  assert.equal(evaluation.reason, 'verify_command_not_allowed');
});

test('every job a run leaves waiting keeps its reason, and the status line names the causes', () => {
  const { stuckBacklogNote, waitingReasonRows } = require('../commands/autoland');
  const rows = waitingReasonRows([
    { ref: 'CLI-1', action: 'skipped', reason: 'skill_eval_receipt_required', message: 'long text' },
    { ref: 'CLI-2', action: 'skipped', reason: 'skill_eval_receipt_required' },
    { ref: 'CLI-3', action: 'skipped', reason: 'verify_command_not_allowed' },
    { ref: 'CLI-4', action: 'skipped' },
    { ref: 'CLI-5', action: 'accepted', reason: 'certified_strict_verify' },
    null,
  ]);
  assert.deepEqual(rows, [
    { ref: 'CLI-1', reason: 'skill_eval_receipt_required' },
    { ref: 'CLI-2', reason: 'skill_eval_receipt_required' },
    { ref: 'CLI-3', reason: 'verify_command_not_allowed' },
    { ref: 'CLI-4', reason: 'unknown' },
  ]);
  assert.deepEqual(waitingReasonRows(undefined), []);

  const note = stuckBacklogNote({ certified: 4, scanned: 4, accepted: [], landed: [], waiting_reasons: rows });
  assert.equal(
    note,
    ', 4/4 certified in review, none landed (2 skill_eval_receipt_required, 1 unknown, 1 verify_command_not_allowed)',
  );
  assert.equal(
    stuckBacklogNote({ certified: 2, scanned: 2, accepted: [], landed: [] }),
    ', 2/2 certified in review, none landed',
  );
});

test('certification-stage waiting reasons are retained, deduplicated, and surfaced when none are scanned', () => {
  const { stuckBacklogNote, waitingReasonRows } = require('../commands/autoland');
  const rows = waitingReasonRows(
    [
      { ref: 'CLI-1', action: 'skipped', reason: 'probation_needs_review' },
      { ref: 'CLI-2', action: 'accepted' },
    ],
    [
      { ref: 'CLI-1', action: 'skipped', reason: 'already_landable' },
      { ref: 'CLI-2', action: 'skipped', reason: 'already_landable' },
      { ref: 'CLI-3', action: 'skipped', reason: 'already_landable' },
      { ref: 'CLI-4', action: 'skipped', reason: 'no_runnable_check_in_proof' },
      { ref: 'CLI-4', action: 'deferred', reason: 'time_budget' },
      { ref: 'CLI-5', action: 'verify_failed', reason: 'verify_failed' },
      { ref: 'CLI-6', action: 'certify_failed', reason: 'not_ready' },
      { ref: 'CLI-7', action: 'deferred', reason: 'time_budget' },
    ],
  );
  assert.deepEqual(rows, [
    { ref: 'CLI-1', reason: 'probation_needs_review' },
    { ref: 'CLI-4', reason: 'no_runnable_check_in_proof', stage: 'certification' },
    { ref: 'CLI-5', reason: 'verify_failed', stage: 'certification' },
    { ref: 'CLI-6', reason: 'not_ready', stage: 'certification' },
    { ref: 'CLI-7', reason: 'time_budget', stage: 'certification' },
  ]);
  assert.equal(
    stuckBacklogNote({ certified: 0, scanned: 0, accepted: [], landed: [], waiting_reasons: [rows[1]] }),
    ', none certified to land (1 no_runnable_check_in_proof)',
  );
});

test('tick persists both certification-stage and accept-stage waiting reasons on disk', () => {
  const { base, repo } = makeTempRepo();
  try {
    const noCheckCreated = runCli(['task', 'new', 'Missing runnable check', '--tag', 'code', '--json'], repo);
    const uncertifiedRef = String(JSON.parse(noCheckCreated.stdout).task?.display_id);
    assert.equal(runCli(['task', 'claim', uncertifiedRef, '--as', 'builder'], repo).status, 0);
    assert.equal(
      runCli(['task', 'ready', uncertifiedRef, '--proof', 'Receipt saved at atris/runs/demo-receipt.json, reviewed end to end.', '--as', 'builder'], repo).status,
      0,
    );

    const secRef = certifiedVerifiedTask(repo, 'Rotate signing key', {
      tag: 'security',
      verify: 'git diff --check',
      proof: 'Command passed: git diff --check (exit 0).',
    });

    autoland.writePolicy(repo, {
      enabled: true,
      enabled_by: 'keshav',
      strict_verify: true,
      daily_experiment: false,
      janitor: false,
    });
    const tick = runCli(['autoland', 'tick', '--json'], repo);
    assert.equal(tick.status, 0, tick.stderr || tick.stdout);
    const receipt = JSON.parse(tick.stdout.trim().split('\n').pop());
    const saved = JSON.parse(fs.readFileSync(path.join(repo, receipt.receipt_path), 'utf8'));
    const byRef = Object.fromEntries((saved.waiting_reasons || []).map((row) => [row.ref, row]));
    assert.equal(byRef[uncertifiedRef]?.reason, 'no_runnable_check_in_proof', JSON.stringify(saved.waiting_reasons));
    assert.equal(byRef[uncertifiedRef]?.stage, 'certification', JSON.stringify(saved.waiting_reasons));
    assert.equal(byRef[secRef]?.reason, 'denied_tag_security', JSON.stringify(saved.waiting_reasons));
  } finally {
    cleanupTempDir(base);
  }
});
