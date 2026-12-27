const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { autolandMemberRun, gitCodeState } = require('../lib/member-autoland');

function git(args, cwd) {
  const res = spawnSync('git', args, { cwd, encoding: 'utf8' });
  assert.equal(res.status, 0, `git ${args.join(' ')}: ${res.stderr}`);
  return res.stdout.trim();
}

// A fake gh that appends each call's arguments to a log and serves pull
// request JSON from a config file the test can rewrite.
function writeFakeGh(bin, log, config) {
  fs.writeFileSync(path.join(bin, 'gh'), [
    '#!/usr/bin/env node',
    "const fs = require('fs');",
    `fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(process.argv.slice(2)) + '\\n');`,
    `const cfg = fs.existsSync(${JSON.stringify(config)}) ? JSON.parse(fs.readFileSync(${JSON.stringify(config)}, 'utf8')) : {};`,
    "const [a, b] = process.argv.slice(2);",
    "if (cfg.change && a === 'pr' && b === cfg.change.when) fs.writeFileSync(cfg.change.file, cfg.change.text);",
    // A commit lands in the mission folder while gh is being asked about PRs.
    `if (a === 'pr' && b === 'view') { console.log(JSON.stringify(require(${JSON.stringify(require.resolve('./helpers/landing-pr'))})(cfg.afterPush))); process.exit(0); }`,
    "if (a === 'pr' && b === 'list' && cfg.commitOnList) require('child_process').execFileSync('sh', ['-c', 'echo late > late.txt && git add late.txt && git commit -qm late'], { cwd: cfg.commitOnList });",
    "if (a === 'pr' && b === 'list') console.log(JSON.stringify(cfg.list || []));",
    "if (a === 'pr' && b === 'create') console.log(cfg.createUrl || 'https://github.com/acme/repo/pull/7');",
  ].join('\n'), { mode: 0o755 });
}

// A main checkout with a bare origin, a mission worktree on its own branch,
// and the fake gh on PATH.
function fixture({ policy, branch = 'codex/member-work', gh = {} } = {}) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-member-autoland-'));
  const origin = path.join(base, 'origin.git');
  const main = path.join(base, 'main');
  git(['init', '--bare', '-b', 'master', origin], base);
  git(['init', '-b', 'master', main], base);
  git(['config', 'user.email', 'test@example.com'], main);
  git(['config', 'user.name', 'Test'], main);
  fs.writeFileSync(path.join(main, 'README.md'), '# fixture\n');
  fs.writeFileSync(path.join(main, '.gitignore'), 'atris/runs/\natris/status/\n');
  git(['add', '.'], main);
  git(['commit', '-m', 'init'], main);
  git(['remote', 'add', 'origin', origin], main);
  git(['push', '-q', 'origin', 'master'], main);
  if (policy !== undefined) {
    fs.mkdirSync(path.join(main, '.atris', 'policy'), { recursive: true });
    fs.writeFileSync(path.join(main, '.atris', 'policy', 'autoland.json'), policy);
  }
  const worktree = path.join(base, 'wt');
  git(['worktree', 'add', '-q', '-b', branch, worktree, 'master'], main);
  fs.writeFileSync(path.join(worktree, 'work.txt'), 'done\n');
  git(['add', '.'], worktree);
  git(['commit', '-q', '-m', 'member work'], worktree);

  const bin = path.join(base, 'bin');
  const log = path.join(base, 'gh-calls.jsonl');
  const config = path.join(base, 'gh-config.json');
  fs.mkdirSync(bin);
  fs.writeFileSync(config, JSON.stringify(gh));
  writeFakeGh(bin, log, config);
  const fx = { base, origin, worktree, bin, log, config, branch };
  writeRunReceipt(fx);
  return fx;
}

function passingTick(overrides = {}) {
  return {
    status: 'ran',
    tick_index: 1,
    engine_id: 'claude',
    verifier_passed: true,
    referee_result: { passed: true, mode: 'engine', engine: 'codex', output: 'VERDICT: PASS' },
    ...overrides,
  };
}

// The receipt shape a real run saves in the mission folder: every tick with
// its check and referee, whether the folder was clean, and the code tree.
function writeRunReceipt(fx, { missionId = 'mission-test', offsetMs = 0, ticks, gitTree, clean = true, kind = 'mission_run_summary' } = {}) {
  const dir = path.join(fx.worktree, 'atris', 'runs');
  fs.mkdirSync(dir, { recursive: true });
  const at = new Date(Date.now() + offsetMs).toISOString();
  const headTree = git(['rev-parse', 'HEAD^{tree}'], fx.worktree);
  const runTicks = (ticks || [passingTick()]).map((tick) => (
    tick && !('reviewed_git_tree' in tick) ? { ...tick, reviewed_git_tree: headTree } : tick));
  const receipt = {
    schema: 'atris.mission_receipt.v1',
    tree_hash: 'doctrine-only',
    clean,
    git_tree: gitTree === undefined ? headTree : gitTree,
    mission_id: missionId,
    at,
    result: kind === 'mission_run_summary'
      ? { kind, tick_count: runTicks.length, ticks: runTicks }
      : { kind, tick: runTicks[0] },
  };
  fs.writeFileSync(path.join(dir, `mission-${missionId}-${at.replace(/[:.]/g, '-')}.json`), JSON.stringify(receipt));
}

function ghCalls(fx) {
  if (!fs.existsSync(fx.log)) return [];
  return fs.readFileSync(fx.log, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

function mission(overrides = {}) {
  return {
    id: 'mission-test',
    objective: 'Tidy the member board so finished work reads plainly to the operator every morning',
    owner: 'executor',
    runner: 'claude',
    lane: 'workspace',
    metadata: {},
    task_ids: [],
    verifier_result: { passed: true, command: 'git diff --check' },
    worktree: { branch: 'codex/member-work' },
    last_tick_at: '2000-01-01T00:00:00.000Z',
    last_tick_status: 'ran',
    last_tick_index: 1,
    ...overrides,
  };
}

function withFakeGh(fx, fn) {
  const saved = process.env.PATH;
  process.env.PATH = `${fx.bin}${path.delimiter}${saved}`;
  try {
    return fn();
  } finally {
    process.env.PATH = saved;
    fs.rmSync(fx.base, { recursive: true, force: true });
  }
}

test('policy missing: branch stays, gh is never called', () => {
  const fx = fixture();
  withFakeGh(fx, () => {
    const out = autolandMemberRun({ mission: mission(), cwd: fx.worktree, loadTask: () => null });
    assert.equal(out.auto_merge, false);
    assert.equal(out.gate, 'policy');
    assert.deepEqual(ghCalls(fx), []);
  });
});

test('policy on and every gate passes: pushes, opens a pull request, turns on auto-merge only', () => {
  const fx = fixture({ policy: JSON.stringify({ enabled: true, owner: 'keshav' }) });
  withFakeGh(fx, () => {
    const m = mission();
    const out = autolandMemberRun({ mission: m, cwd: fx.worktree, summary: 'Board reads plainly; check passed.', loadTask: () => null });
    assert.equal(out.auto_merge, true, out.line);
    assert.equal(out.url, 'https://github.com/acme/repo/pull/7');
    assert.match(out.line, /pull\/7/);
    const calls = ghCalls(fx);
    const head = git(['rev-parse', 'HEAD'], fx.worktree);
    assert.deepEqual(calls[0].slice(0, 8), ['pr', 'list', '--head', 'codex/member-work', '--base', 'master', '--state', 'open']);
    assert.deepEqual(calls[1].slice(0, 6), ['pr', 'create', '--head', 'codex/member-work', '--base', 'master']);
    assert.equal(calls[1][calls[1].indexOf('--title') + 1], m.objective.slice(0, 70));
    assert.equal(calls[1][calls[1].indexOf('--body') + 1], 'Board reads plainly; check passed.');
    assert.deepEqual(calls[3], ['pr', 'merge', '7', '--auto', '--merge', '--match-head-commit', head]);
    assert.deepEqual(calls[2].slice(0, 3), ['pr', 'view', '7']);
    assert.equal(calls.length, 4);
    for (const call of calls.filter((c) => c[1] === 'merge')) assert.ok(call.includes('--auto'), 'never a plain merge');
    assert.ok(git(['ls-remote', fx.origin, 'refs/heads/codex/member-work'], fx.base), 'branch pushed');
  });
});

test('tool bookkeeping in the mission folder does not hold the branch', () => {
  const fx = fixture({ policy: JSON.stringify({ enabled: true, owner: 'keshav' }) });
  withFakeGh(fx, () => {
    fs.mkdirSync(path.join(fx.worktree, '.atris', 'state'), { recursive: true });
    fs.writeFileSync(path.join(fx.worktree, '.atris', 'state', 'tasks.projection.json'), '{"tasks":[]}\n');
    assert.equal(gitCodeState(fx.worktree).clean, true);
    const out = autolandMemberRun({ mission: mission(), cwd: fx.worktree, loadTask: () => null });
    assert.equal(out.auto_merge, true, out.line);
  });
});

test('protected mission metadata: branch stays, gh is never called', () => {
  const fx = fixture({ policy: JSON.stringify({ enabled: true }) });
  withFakeGh(fx, () => {
    const out = autolandMemberRun({
      mission: mission({ metadata: { protected_lane_note: 'Never self-land: touches session minting.' } }),
      cwd: fx.worktree,
      loadTask: () => null,
    });
    assert.equal(out.gate, 'protected');
    assert.deepEqual(ghCalls(fx), []);
  });
});

test('linked billing task: branch stays, gh is never called', () => {
  const fx = fixture({ policy: JSON.stringify({ enabled: true }) });
  withFakeGh(fx, () => {
    const out = autolandMemberRun({
      mission: mission({ task_ids: ['T-1'] }),
      cwd: fx.worktree,
      loadTask: (id) => ({ id, tag: 'billing', title: 'Fix the plan page', metadata: {} }),
    });
    assert.equal(out.gate, 'protected');
    assert.match(out.line, /billing/);
    assert.deepEqual(ghCalls(fx), []);
  });
});

test('no review verdict: branch stays, gh is never called', () => {
  const fx = fixture({ policy: JSON.stringify({ enabled: true }) });
  const tick = (referee, engine = 'claude') => [passingTick({ engine_id: engine, referee_result: referee })];
  withFakeGh(fx, () => {
    const cases = [
      { ticks: tick(null) },
      { ticks: tick({ passed: false, mode: 'engine', engine: 'codex' }) },
      // The worker graded itself: same engine on both sides.
      { ticks: tick({ passed: true, mode: 'engine', engine: 'claude' }) },
      // Renaming the same runner does not provide an independent review.
      { ticks: tick({ passed: true, mode: 'engine', engine: 'antigravity' }, 'agy') },
      { ticks: tick({ passed: true, mode: 'engine', engine: 'atris-2-fast' }, 'atris2-fast') },
      { ticks: tick({ passed: true, mode: 'engine', engine: 'auto' }) },
      { ticks: tick({ passed: true, mode: 'engine', engine: 'unknown-runner' }) },
      { ticks: tick({ passed: true, mode: 'engine', engine: 'codex' }, '') },
      // The member's own name is not a second reviewer.
      { ticks: tick({ passed: true, mode: 'engine', engine: 'executor' }) },
      // Worker engine unknown, so independence cannot be shown.
      { ticks: tick({ passed: true, mode: 'engine', engine: 'codex' }, ''), mission: { runner: 'auto' } },
    ];
    for (const c of cases) {
      fs.rmSync(path.join(fx.worktree, 'atris', 'runs'), { recursive: true, force: true });
      writeRunReceipt(fx, { ticks: c.ticks });
      const out = autolandMemberRun({ mission: mission(c.mission || {}), cwd: fx.worktree, loadTask: () => null });
      assert.equal(out.gate, 'review', JSON.stringify(c));
    }
    // A pass saved on the mission object alone is not this run's receipt.
    fs.rmSync(path.join(fx.worktree, 'atris', 'runs'), { recursive: true, force: true });
    const loose = mission({
      review_verdict: { passed: true, reviewer: 'codex' },
      verifier_result: { passed: true, referee: { passed: true, mode: 'engine', engine: 'codex' } },
    });
    assert.equal(autolandMemberRun({ mission: loose, cwd: fx.worktree, loadTask: () => null }).gate, 'review');
    assert.deepEqual(ghCalls(fx), []);
  });
});

test('automatic merging checks the model family against every worker on the run', () => {
  const fx = fixture({ policy: JSON.stringify({ enabled: true }) });
  const reviewed = (engine_id, model, engine, reviewerModel, observed) => passingTick({
    engine_id, model, claude: { model_ran: observed },
    referee_result: { passed: true, mode: 'engine', engine, model: reviewerModel },
  });
  withFakeGh(fx, () => {
    for (const ticks of [
      [reviewed('claude', '', 'fable', '')],
      [passingTick({ referee_result: { passed: true, mode: 'engine', engine: 'opencode',
        requested_model: 'claude-opus-5-5', model: 'gpt-6', model_ran: 'gpt-6' } })],
      [reviewed('codex', '', 'opencode', 'openai/gpt-6.2-sol')],
      [reviewed('cursor', 'claude-opus-5-5', 'haiku', '')],
      [reviewed('claude', '', 'cursor', '')],
      [reviewed('opencode', '', 'codex', '')],
      [reviewed('cursor', 'gemini-3-pro', 'codex', '', 'openai/gpt-6')],
      [reviewed('claude', '', 'codex', 'anthropic/claude-sonnet-5')],
      [reviewed('opencode', '', 'codex', '', 'gemini-3-pro'),
        { ...reviewed('claude', '', 'agy', 'gemini-3-flash'), tick_index: 2 }],
    ]) {
      fs.rmSync(path.join(fx.worktree, 'atris', 'runs'), { recursive: true, force: true });
      writeRunReceipt(fx, { ticks });
      const last = ticks.at(-1);
      const out = autolandMemberRun({ mission: mission({ runner: last.engine_id, last_tick_index: last.tick_index }),
        workerEngine: last.engine_id, cwd: fx.worktree, loadTask: () => null });
      assert.equal(out.gate, 'review', JSON.stringify(ticks));
      assert.match(out.line, /model family/);
      assert.deepEqual(ghCalls(fx), []);
    }
  });
});

test('a referee from another engine opens the review gate when the run names its worker engine', () => {
  const fx = fixture({ policy: JSON.stringify({ enabled: true }) });
  withFakeGh(fx, () => {
    writeRunReceipt(fx, { offsetMs: 1000, ticks: [passingTick({ engine_id: 'codex', referee_result: { passed: true, mode: 'engine', engine: 'claude', output: 'VERDICT: PASS' } })] });
    const m = mission({ runner: 'auto' });
    const out = autolandMemberRun({ mission: m, cwd: fx.worktree, workerEngine: 'codex', loadTask: () => null });
    assert.equal(out.auto_merge, true, out.line);
    assert.deepEqual(ghCalls(fx).map((c) => c.slice(0, 2)), [['pr', 'list'], ['pr', 'create'], ['pr', 'view'], ['pr', 'merge']]);
  });
});

test('a review recorded on an older code tree holds the branch', () => {
  const fx = fixture({ policy: JSON.stringify({ enabled: true }) });
  withFakeGh(fx, () => {
    const reviewedTree = git(['rev-parse', 'HEAD^{tree}'], fx.worktree);
    writeRunReceipt(fx, { gitTree: reviewedTree });
    fs.writeFileSync(path.join(fx.worktree, 'work.txt'), 'changed after the review\n');
    git(['commit', '-qam', 'unreviewed change'], fx.worktree);
    const out = autolandMemberRun({ mission: mission(), cwd: fx.worktree, loadTask: () => null });
    assert.equal(out.gate, 'review');
    assert.match(out.line, /not recorded on the code/);
    // A receipt with no code tree at all holds too.
    writeRunReceipt(fx, { offsetMs: 1000, gitTree: null });
    assert.equal(autolandMemberRun({ mission: mission(), cwd: fx.worktree, loadTask: () => null }).gate, 'review');
    assert.deepEqual(ghCalls(fx), []);
  });
});

test('a failing referee on the latest run holds even when an older run passed', () => {
  const fx = fixture({ policy: JSON.stringify({ enabled: true }) });
  withFakeGh(fx, () => {
    const check = { passed: true, status: 0, referee: { passed: false } };
    assert.equal(autolandMemberRun({ mission: mission({ verifier_result: check }), cwd: fx.worktree }).gate, 'check');
    writeRunReceipt(fx, { offsetMs: 500, ticks: [passingTick({
      referee_result: { ...passingTick().referee_result, timed_out: true },
    })] });
    assert.equal(autolandMemberRun({ mission: mission(), cwd: fx.worktree }).gate, 'review');
    // Older passing run is written by the fixture; the newer run failed review.
    writeRunReceipt(fx, {
      offsetMs: 1000,
      ticks: [passingTick({ referee_result: { passed: false, mode: 'engine', engine: 'codex', output: 'VERDICT: FAIL' } })],
    });
    const out = autolandMemberRun({ mission: mission(), cwd: fx.worktree, loadTask: () => null });
    assert.equal(out.gate, 'review');
    assert.match(out.line, /did not pass/);
    // One failing tick among passing ones on the same run also holds.
    writeRunReceipt(fx, {
      offsetMs: 2000,
      ticks: [
        passingTick({ referee_result: { passed: false, mode: 'engine', engine: 'codex' } }),
        passingTick({ tick_index: 2 }),
      ],
    });
    const multi = autolandMemberRun({ mission: mission({ last_tick_index: 2 }), cwd: fx.worktree, loadTask: () => null });
    assert.equal(multi.gate, 'review');
    assert.match(multi.line, /did not pass/);
    // Another mission's passing receipt does not count for this one.
    fs.rmSync(path.join(fx.worktree, 'atris', 'runs'), { recursive: true, force: true });
    writeRunReceipt(fx, { missionId: 'mission-test-other' });
    assert.equal(autolandMemberRun({ mission: mission(), cwd: fx.worktree, loadTask: () => null }).gate, 'review');
    assert.deepEqual(ghCalls(fx), []);
  });
});

test('malformed task_ids hold the branch', () => {
  const fx = fixture({ policy: JSON.stringify({ enabled: true }) });
  withFakeGh(fx, () => {
    for (const taskIds of ['T-1', [''], ['T-1', 7], [null], { 0: 'T-1' }, null]) {
      const out = autolandMemberRun({ mission: mission({ task_ids: taskIds }), cwd: fx.worktree, loadTask: (id) => ({ id, title: 'fine', metadata: {} }) });
      assert.equal(out.gate, 'protected', JSON.stringify(taskIds));
    }
    assert.deepEqual(ghCalls(fx), []);
  });
});

test('a billing task linked through xp_task.task_id holds the branch', () => {
  const fx = fixture({ policy: JSON.stringify({ enabled: true }) });
  withFakeGh(fx, () => {
    const seen = [];
    const loadTask = (id) => {
      seen.push(id);
      return id === 'XP-9' ? { id, tag: 'billing', title: 'Plan page copy', metadata: {} } : { id, title: 'fine', metadata: {} };
    };
    const out = autolandMemberRun({ mission: mission({ xp_task: { task_id: 'XP-9' } }), cwd: fx.worktree, loadTask });
    assert.equal(out.gate, 'protected');
    assert.match(out.line, /billing/);
    assert.deepEqual(seen, ['XP-9']);
    // Every other link field is read too, and an unreadable one holds.
    for (const field of ['task_id', 'task_ref', 'current_task_id']) {
      const held = autolandMemberRun({ mission: mission({ [field]: 'GONE-1' }), cwd: fx.worktree, loadTask: () => null });
      assert.equal(held.gate, 'protected', field);
      assert.match(held.line, /GONE-1/);
    }
    const viaRef = autolandMemberRun({ mission: mission({ xp_task: { ref: 'GONE-2' } }), cwd: fx.worktree, loadTask: () => { throw new Error('db locked'); } });
    assert.equal(viaRef.gate, 'protected');
    assert.deepEqual(ghCalls(fx), []);
  });
});

test('protected metadata tags, title hashtags, and metadata text hold the branch', () => {
  const fx = fixture({ policy: JSON.stringify({ enabled: true }) });
  withFakeGh(fx, () => {
    const clean = { id: 'T-1', title: 'Tidy the board', metadata: {} };
    const cases = [
      { task: { ...clean, metadata: { tags: ['security'] } }, lane: /security/ },
      { task: { ...clean, metadata: { todo_tags: ['ux', 'deploy'] } }, lane: /deploy/ },
      { task: { ...clean, metadata: { tag: 'payments' } }, lane: /payments/ },
      { task: { ...clean, title: 'Tidy the board #customer' }, lane: /customer/ },
      { task: { ...clean, metadata: { details: 'This rotates the service token for the worker.' } }, lane: /security/ },
      { task: { ...clean, metadata: { body: 'Human review required before this lands.' } }, lane: /human review required/ },
      { task: { ...clean, metadata: { description: 'Adds a stripe webhook.' } }, lane: /billing/ },
    ];
    for (const c of cases) {
      const out = autolandMemberRun({ mission: mission({ task_ids: ['T-1'] }), cwd: fx.worktree, loadTask: () => c.task });
      assert.equal(out.gate, 'protected', JSON.stringify(c.task));
      assert.match(out.line, c.lane);
    }
    // The same metadata on the mission itself holds too.
    const own = autolandMemberRun({ mission: mission({ metadata: { tags: ['security'] } }), cwd: fx.worktree, loadTask: () => null });
    assert.equal(own.gate, 'protected');
    const details = autolandMemberRun({ mission: mission({ metadata: { details: 'Touches session minting.' } }), cwd: fx.worktree, loadTask: () => null });
    assert.equal(details.gate, 'protected');
    assert.deepEqual(ghCalls(fx), []);
  });
});

test('a numeric branch name merges by the created pull request number, pinned to the pushed commit', () => {
  const fx = fixture({
    policy: JSON.stringify({ enabled: true }),
    branch: '1234',
    gh: { list: [], createUrl: 'https://github.com/acme/repo/pull/88' },
  });
  withFakeGh(fx, () => {
    const out = autolandMemberRun({ mission: mission({ worktree: { branch: '1234' } }), cwd: fx.worktree, loadTask: () => null });
    assert.equal(out.auto_merge, true, out.line);
    const head = git(['rev-parse', 'HEAD'], fx.worktree);
    const calls = ghCalls(fx);
    assert.deepEqual(calls[1].slice(0, 6), ['pr', 'create', '--head', '1234', '--base', 'master']);
    assert.deepEqual(calls[3], ['pr', 'merge', '88', '--auto', '--merge', '--match-head-commit', head]);
    for (const call of calls.filter((c) => c[1] === 'merge')) assert.notEqual(call[2], '1234', 'never merge by branch name');
  });
});

test('an existing pull request into a different base is not used', () => {
  const fx = fixture({
    policy: JSON.stringify({ enabled: true }),
    gh: {
      // gh hands back a pull request from the same head into another base.
      list: [{ number: 41, headRefName: 'codex/member-work', baseRefName: 'release', headRefOid: 'x', isCrossRepository: false }],
      createUrl: 'https://github.com/acme/repo/pull/90',
    },
  });
  withFakeGh(fx, () => {
    const out = autolandMemberRun({ mission: mission(), cwd: fx.worktree, loadTask: () => null });
    assert.equal(out.auto_merge, true, out.line);
    const calls = ghCalls(fx);
    assert.deepEqual(calls.map((c) => c.slice(0, 2)), [['pr', 'list'], ['pr', 'create'], ['pr', 'view'], ['pr', 'merge']]);
    assert.equal(calls[3][2], '90');
    assert.ok(!calls.some((c) => c.includes('41')), 'the other-base pull request is never touched');
  });
});

test('an existing pull request from this branch into the main branch is reused by number', () => {
  const fx = fixture({
    policy: JSON.stringify({ enabled: true }),
    gh: { list: [{ ...existingPR }] },
  });
  withFakeGh(fx, () => {
    const out = autolandMemberRun({ mission: mission(), cwd: fx.worktree, loadTask: () => null });
    assert.equal(out.auto_merge, true, out.line);
    const calls = ghCalls(fx);
    assert.deepEqual(calls.map((c) => c.slice(0, 2)), [['pr', 'list'], ['pr', 'view'], ['pr', 'merge']]);
    assert.deepEqual(calls[2].slice(0, 5), ['pr', 'merge', '55', '--auto', '--merge']);
  });
});

test('malformed or switched-off policy holds the branch too', () => {
  for (const policy of ['{not json', JSON.stringify({ enabled: 'true' }), JSON.stringify({ enabled: false })]) {
    const fx = fixture({ policy });
    withFakeGh(fx, () => {
      const out = autolandMemberRun({ mission: mission(), cwd: fx.worktree, loadTask: () => null });
      assert.equal(out.gate, 'policy');
      assert.deepEqual(ghCalls(fx), []);
    });
  }
});

test('unsaved changes in the mission folder hold the branch', () => {
  const fx = fixture({ policy: JSON.stringify({ enabled: true }) });
  withFakeGh(fx, () => {
    // A tracked file edited but not committed.
    fs.writeFileSync(path.join(fx.worktree, 'work.txt'), 'fixed but not committed\n');
    let out = autolandMemberRun({ mission: mission(), cwd: fx.worktree, loadTask: () => null });
    assert.equal(out.gate, 'unsaved');
    assert.equal(out.line, 'left the branch for you: unsaved changes; the check may not match what would merge');
    git(['checkout', '--', 'work.txt'], fx.worktree);
    // A new file that is not ignored.
    fs.writeFileSync(path.join(fx.worktree, 'helper.js'), 'module.exports = 1;\n');
    out = autolandMemberRun({ mission: mission(), cwd: fx.worktree, loadTask: () => null });
    assert.equal(out.gate, 'unsaved');
    fs.rmSync(path.join(fx.worktree, 'helper.js'));
    // Changes git was told to hide still count as unsaved.
    const hide = (args, edit) => {
      git(args, fx.worktree);
      if (edit) fs.writeFileSync(path.join(fx.worktree, 'work.txt'), 'hidden edit\n');
      const res = autolandMemberRun({ mission: mission(), cwd: fx.worktree, loadTask: () => null });
      assert.equal(res.gate, 'unsaved', args.join(' '));
    };
    hide(['update-index', '--assume-unchanged', 'work.txt'], true);
    git(['update-index', '--no-assume-unchanged', 'work.txt'], fx.worktree);
    git(['checkout', '--', 'work.txt'], fx.worktree);
    // Marked, even with no edit yet, the flag alone holds.
    hide(['update-index', '--skip-worktree', 'work.txt'], false);
    git(['update-index', '--no-skip-worktree', 'work.txt'], fx.worktree);
    git(['config', 'status.showUntrackedFiles', 'no'], fx.worktree);
    fs.writeFileSync(path.join(fx.worktree, 'helper.js'), 'module.exports = 1;\n');
    assert.equal(autolandMemberRun({ mission: mission(), cwd: fx.worktree, loadTask: () => null }).gate, 'unsaved');
    fs.rmSync(path.join(fx.worktree, 'helper.js'));
    git(['config', '--unset', 'status.showUntrackedFiles'], fx.worktree);
    // The run itself ended dirty, even though the folder is clean now.
    writeRunReceipt(fx, { offsetMs: 1000, clean: false, gitTree: null });
    out = autolandMemberRun({ mission: mission(), cwd: fx.worktree, loadTask: () => null });
    assert.equal(out.gate, 'review');
    assert.match(out.line, /unsaved changes/);
    assert.deepEqual(ghCalls(fx), []);
  });
});

test('review must cover every step of the final run and nothing may come after it', () => {
  const fx = fixture({ policy: JSON.stringify({ enabled: true }) });
  withFakeGh(fx, () => {
    const reset = () => fs.rmSync(path.join(fx.worktree, 'atris', 'runs'), { recursive: true, force: true });
    const gate = (m = mission()) => autolandMemberRun({ mission: m, cwd: fx.worktree, loadTask: () => null });

    // A final step that errored with no check or referee, after a passing one.
    reset();
    writeRunReceipt(fx, { ticks: [passingTick(), { status: 'errored', tick_index: 2, engine_id: 'claude' }] });
    let out = gate(mission({ last_tick_index: 2, last_tick_status: 'errored' }));
    assert.equal(out.gate, 'review');
    out = gate(mission({ last_tick_index: 2 }));
    assert.equal(out.gate, 'review');
    assert.match(out.line, /did not pass its check/);

    // A step whose check failed, even with a passing referee.
    reset();
    writeRunReceipt(fx, { ticks: [passingTick({ verifier_passed: false })] });
    assert.match(gate().line, /did not pass its check/);

    // The newest receipt is a step receipt, so the run never finished.
    reset();
    writeRunReceipt(fx, { kind: 'mission_run_tick' });
    assert.match(gate().line, /has not finished/);

    // The mission ran another step after the receipt.
    reset();
    writeRunReceipt(fx);
    assert.match(gate(mission({ last_tick_at: new Date(Date.now() + 60000).toISOString() })).line, /ran again/);
    assert.match(gate(mission({ last_tick_index: 3 })).line, /ran again/);
    assert.equal(gate(mission({ last_tick_at: undefined })).gate, 'review');

    // The final review saw a different code tree than the one checked out.
    reset();
    writeRunReceipt(fx, { ticks: [passingTick({ reviewed_git_tree: 'f'.repeat(40) })] });
    assert.match(gate().line, /review did not see the code/);

    // A commit made after the receipt, even one that keeps the same code tree.
    reset();
    writeRunReceipt(fx);
    const later = String(Math.floor(Date.now() / 1000) + 120);
    const res = spawnSync('git', ['commit', '-q', '--allow-empty', '-m', 'after review'], {
      cwd: fx.worktree,
      encoding: 'utf8',
      env: { ...process.env, GIT_COMMITTER_DATE: `${later} +0000`, GIT_AUTHOR_DATE: `${later} +0000` },
    });
    assert.equal(res.status, 0, res.stderr);
    assert.match(gate().line, /committed after/);
    assert.deepEqual(ghCalls(fx), []);
  });
});

test('protected text anywhere in metadata holds the branch', () => {
  const fx = fixture({ policy: JSON.stringify({ enabled: true }) });
  withFakeGh(fx, () => {
    const clean = { id: 'T-1', title: 'Tidy the board', metadata: {} };
    const cases = [
      { metadata: { what_changes: 'Never self-land this one.' }, lane: /never self-land/ },
      { metadata: { explanation: 'Rotates the service token on the worker.' }, lane: /security/ },
      { metadata: { task_goal: 'Human must accept before merge.' }, lane: /human must accept/ },
      { metadata: { notes: { inner: 'Adds a stripe webhook.' } }, lane: /billing/ },
      { metadata: { notes: [{ inner: ['Production deploy after merge.'] }] }, lane: /deploy/ },
      // Tags are read under any tag key, at any depth.
      { metadata: { labels: { tags: ['ux', 'security'] } }, lane: /security/ },
      { metadata: { routing: { lane: 'payments' } }, lane: /payments/ },
      // Strings nested anywhere below a tag key are tags too.
      { metadata: { tags: { primary: 'security' } }, lane: /security/ },
      { metadata: { tag: { name: 'payments' } }, lane: /payments/ },
      { metadata: { lane: { name: 'deploy' } }, lane: /deploy/ },
      { metadata: { todo_tags: [{ kind: ['billing'] }] }, lane: /billing/ },
      // Too deep to read whole holds instead of guessing.
      { metadata: { a: { b: { c: { d: { e: { f: { g: 'ok' } } } } } } }, lane: /too large/ },
      { metadata: { blob: 'x'.repeat(70 * 1024) }, lane: /too large/ },
    ];
    for (const c of cases) {
      const out = autolandMemberRun({ mission: mission({ task_ids: ['T-1'] }), cwd: fx.worktree, loadTask: () => ({ ...clean, metadata: c.metadata }) });
      assert.equal(out.gate, 'protected', JSON.stringify(c.metadata).slice(0, 80));
      assert.match(out.line, c.lane);
      const own = autolandMemberRun({ mission: mission({ metadata: c.metadata }), cwd: fx.worktree, loadTask: () => null });
      assert.equal(own.gate, 'protected', `mission ${JSON.stringify(c.metadata).slice(0, 80)}`);
    }
    assert.deepEqual(ghCalls(fx), []);
  });
});

test('a needs-human or decision tag holds the branch', () => {
  const fx = fixture({ policy: JSON.stringify({ enabled: true }) });
  withFakeGh(fx, () => {
    const clean = { id: 'T-1', title: 'Tidy the board', metadata: {} };
    const rows = [
      { ...clean, tag: 'needs-human' },
      { ...clean, lane: 'needs-human' },
      { ...clean, metadata: { tags: ['decision'] } },
      { ...clean, metadata: { labels: { tags: { primary: 'needs_human' } } } },
      { ...clean, title: 'Pick a plan #decision' },
    ];
    for (const row of rows) {
      const out = autolandMemberRun({ mission: mission({ task_ids: ['T-1'] }), cwd: fx.worktree, loadTask: () => row });
      assert.equal(out.gate, 'protected', JSON.stringify(row));
      assert.match(out.line, /human decision/);
      const own = autolandMemberRun({ mission: mission({ ...row, id: 'mission-test', objective: row.title }), cwd: fx.worktree, loadTask: () => null });
      assert.equal(own.gate, 'protected', `mission ${JSON.stringify(row)}`);
    }
    assert.deepEqual(ghCalls(fx), []);
  });
});

test('a linked task whose stored metadata is malformed holds the branch', () => {
  const fx = fixture({ policy: JSON.stringify({ enabled: true }) });
  withFakeGh(fx, () => {
    const taskDb = require('../lib/task-db');
    const db = taskDb.open(path.join(fx.base, 'tasks.sqlite'));
    try {
      const created = taskDb.addTask(db, { title: 'Tidy the board', tag: 'workspace', workspaceRoot: fx.worktree, metadata: { note: 'fine' } });
      const loadTask = (id) => taskDb.getTask(db, id);
      // Well-formed metadata reads cleanly and does not hold on its own.
      assert.equal(loadTask(created.id).metadata_unreadable, undefined);
      for (const stored of ['{"tags": ["security"', 'security', '"a string"', '[1, 2]', '42']) {
        db.prepare('UPDATE tasks SET metadata = ? WHERE id = ?').run(stored, created.id);
        assert.equal(loadTask(created.id).metadata_unreadable, true, stored);
        const out = autolandMemberRun({ mission: mission({ task_ids: [created.id] }), cwd: fx.worktree, loadTask });
        assert.equal(out.gate, 'protected', stored);
        assert.match(out.line, /metadata could not be read/);
      }
      // A loader that hands back non-object metadata directly holds too.
      for (const metadata of ['{"tags":["security"]}', ['security'], 7]) {
        const out = autolandMemberRun({ mission: mission({ task_ids: ['T-1'] }), cwd: fx.worktree, loadTask: () => ({ id: 'T-1', title: 'Tidy', metadata }) });
        assert.equal(out.gate, 'protected', JSON.stringify(metadata));
      }
    } finally {
      taskDb.close(db);
    }
    assert.deepEqual(ghCalls(fx), []);
  });
});

// A commit lands in the mission folder after the review gate passed, either
// while git asks GitHub for its main branch or while gh lists pull requests.
// Only the reviewed commit may be pushed and merged.
test('a commit made after the review gate is never pushed or merged', () => {
  const realGit = spawnSync('git', ['--exec-path'], { encoding: 'utf8' }).stdout.trim() + '/git';
  for (const moment of ['ls-remote', 'pr list']) {
    const fx = fixture({ policy: JSON.stringify({ enabled: true }) });
    if (moment === 'pr list') fs.writeFileSync(fx.config, JSON.stringify({ commitOnList: fx.worktree }));
    else {
      fs.writeFileSync(path.join(fx.bin, 'git'), [
        '#!/usr/bin/env node',
        "const { spawnSync, execFileSync } = require('child_process');",
        `const git = ${JSON.stringify(realGit)};`,
        'const args = process.argv.slice(2);',
        `if (args[0] === 'ls-remote' && args.includes('--symref') && process.cwd() === ${JSON.stringify(fs.realpathSync(fx.worktree))}) {`,
        "  require('fs').writeFileSync('late.txt', 'late\\n');",
        "  execFileSync(git, ['add', 'late.txt']);",
        "  execFileSync(git, ['commit', '-qm', 'late']);",
        '}',
        "const res = spawnSync(git, args, { stdio: 'inherit' });",
        'process.exit(res.status === null ? 1 : res.status);',
      ].join('\n'), { mode: 0o755 });
    }
    withFakeGh(fx, () => {
      const reviewed = git(['rev-parse', 'HEAD'], fx.worktree);
      const out = autolandMemberRun({ mission: mission(), cwd: fx.worktree, loadTask: () => null });
      const late = git(['rev-parse', 'HEAD'], fx.worktree);
      assert.notEqual(late, reviewed, `a commit landed during ${moment}`);
      assert.equal(out.auto_merge, true, out.line);
      const remote = git(['ls-remote', fx.origin, 'refs/heads/codex/member-work'], fx.base).split('\t')[0];
      assert.equal(remote, reviewed, `only the reviewed commit is pushed (${moment})`);
      const merge = ghCalls(fx).find((c) => c[1] === 'merge');
      assert.deepEqual(merge.slice(3), ['--auto', '--merge', '--match-head-commit', reviewed]);
      assert.doesNotMatch(git(['ls-tree', '--name-only', remote], fx.worktree), /late\.txt/);
    });
  }
});

// Drives the real CLI end to end: a fake codex worker, a fake claude
// referee that passes, a bare origin, and the fake gh. Run output is
// gitignored the way this repo ignores it.
function runIgnitedMember({ codexLines, claudeLines = [], cliArgs }, check) {
  const cliPath = path.resolve(__dirname, '..', 'bin', 'atris.js');
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-member-autoland-cli-'));
  const root = path.join(base, 'repo');
  const origin = path.join(base, 'origin.git');
  const bin = path.join(base, 'bin');
  const log = path.join(base, 'gh-calls.jsonl');
  try {
    fs.mkdirSync(path.join(root, 'atris', 'team', 'executor'), { recursive: true });
    fs.mkdirSync(path.join(root, '.atris', 'policy'), { recursive: true });
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(root, 'atris', 'team', 'executor', 'MEMBER.md'), '---\nname: executor\nrole: Test Member\n---\n\n# executor\n');
    fs.writeFileSync(path.join(root, '.atris', 'policy', 'autoland.json'), JSON.stringify({ enabled: true, owner: 'keshav' }));
    fs.writeFileSync(path.join(root, '.gitignore'), '.atris/\natris/runs/\natris/status/\n');
    git(['init', '-q', '--bare', '-b', 'master', origin], base);
    git(['init', '-q', '-b', 'master'], root);
    git(['config', 'user.email', 'test@example.com'], root);
    git(['config', 'user.name', 'Test'], root);
    git(['add', '.'], root);
    git(['commit', '-qm', 'baseline'], root);
    git(['remote', 'add', 'origin', origin], root);
    git(['push', '-q', 'origin', 'master'], root);
    const script = (file, lines) => fs.writeFileSync(path.join(bin, file), ['#!/bin/sh', ...lines, ''].join('\n'), { mode: 0o755 });
    // A login shell can replace PATH before starting a worker or referee.
    require('./helpers/fixture-shell')(bin);
    const home = path.join(base, 'home');
    fs.mkdirSync(home);
    // The live-steps support check runs 'codex exec --help'; answer it without
    // doing the job.
    script('codex', ['if [ "$2" = "--help" ]; then echo "usage: codex exec"; exit 0; fi', ...codexLines(base)]);
    script('claude', [
      'if [ "$1" = "--help" ]; then echo "--output-format --permission-mode --resume --session-id --include-partial-messages"; exit 0; fi',
      ...claudeLines,
      `echo '${JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'VERDICT: PASS' })}'`,
    ]);
    writeFakeGh(bin, log, path.join(base, 'gh-config.json'));

    const res = spawnSync(process.execPath, [
      cliPath, 'member', 'run', 'executor', 'Write work.txt',
      '--engine', 'codex', '--referee', '--referee-engine', 'claude', '--ignite', ...cliArgs,
    ], {
      cwd: root,
      encoding: 'utf8',
      timeout: 120000,
      env: {
        HOME: home, USERPROFILE: home, TMPDIR: base, ATRIS_SKIP_UPDATE_CHECK: '1',
        PATH: [bin, path.dirname(process.execPath), process.env.PATH].join(path.delimiter),
      },
    });
    const out = `${res.stdout}\n${res.stderr}`;
    const calls = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line)) : [];
    check({ res, out, calls, origin, base });
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
}

// Live repro: a real ignited run passed its check and a claude referee, but
// auto-merge held at review because the referee rides on the saved check
// result, not a separate field.
test('a real ignited run with a passing cross-engine referee turns on auto-merge', () => {
  runIgnitedMember({
    codexLines: () => [
      'echo done > work.txt',
      'git add work.txt >/dev/null 2>&1 && git commit -qm "write work.txt" >/dev/null 2>&1',
      'echo "wrote work.txt"',
    ],
    cliArgs: ['--verify', 'test -s work.txt'],
  }, ({ res, out, calls, origin, base }) => {
    assert.equal(res.status, 0, out);
    assert.match(out, /merges on its own once checks pass: https:\/\/github\.com\/acme\/repo\/pull\/7/, out);
    assert.deepEqual(calls.map((c) => c.slice(0, 2)), [['pr', 'list'], ['pr', 'create'], ['pr', 'view'], ['pr', 'merge']], out);
    assert.deepEqual(calls[3].slice(2, 6), ['7', '--auto', '--merge', '--match-head-commit']);
    const branch = calls[1][calls[1].indexOf('--head') + 1];
    assert.equal(git(['ls-remote', origin, `refs/heads/${branch}`], base).split('\t')[0], calls[3][6], 'pushed commit is the pinned one');
  });
});

// Review repro: tick one passes check and referee, then tick two's worker
// commits broken code and errors out, so no check or referee runs on it. The
// mission still carries tick one's passing check. This must not merge.
test('a later failed worker that commits unreviewed code does not reuse the earlier pass', () => {
  runIgnitedMember({
    codexLines: (base) => [
      `if [ -f ${JSON.stringify(path.join(base, 'counter'))} ]; then echo broken > work.txt; git add work.txt && git commit -qm broken; echo worker-failed >&2; exit 1; fi`,
      `touch ${JSON.stringify(path.join(base, 'counter'))}`,
      'echo done > work.txt',
      'git add work.txt && git commit -qm first-pass',
      'echo wrote work.txt',
    ],
    cliArgs: ['--verify', 'test "$(cat work.txt)" = done', '--minutes', '1', '--spend-full-budget', '--max-ticks', '2', '--max-wall', '20', '--cadence', '0'],
  }, ({ out, calls }) => {
    assert.match(out, /\[tick 2\] status=errored/, out);
    assert.doesNotMatch(out, /merges on its own/, out);
    assert.deepEqual(calls.filter((c) => c[1] === 'merge'), [], out);
  });
});

// Review repro: the command check passes, then the referee itself commits
// failing code and says pass. The referee did not review what would merge.
test('a referee that changes the code during review fails the step and nothing merges', () => {
  runIgnitedMember({
    codexLines: () => [
      'echo done > work.txt',
      'git add work.txt >/dev/null 2>&1 && git commit -qm "write work.txt" >/dev/null 2>&1',
      'echo "wrote work.txt"',
    ],
    claudeLines: ['echo broken > work.txt; git add work.txt >/dev/null 2>&1; git commit -qm reviewer-change >/dev/null 2>&1'],
    cliArgs: ['--verify', 'test "$(cat work.txt)" = done'],
  }, ({ out, calls }) => {
    assert.doesNotMatch(out, /merges on its own/, out);
    assert.deepEqual(calls.filter((c) => c[1] === 'merge'), [], out);
    const worktree = (out.match(/^worktree: (.+)$/m) || [])[1];
    assert.ok(worktree, out);
    assert.equal(fs.readFileSync(path.join(worktree, 'work.txt'), 'utf8'), 'broken\n', 'the referee did commit a change');
    const runs = path.join(worktree, 'atris', 'runs');
    const summary = fs.readdirSync(runs).sort().map((name) => JSON.parse(fs.readFileSync(path.join(runs, name), 'utf8')))
      .filter((r) => r.result && r.result.kind === 'mission_run_summary').pop();
    const tick = summary.result.ticks[0];
    assert.equal(tick.verifier_passed, false);
    assert.equal(tick.referee_result.passed, false);
    assert.equal(tick.referee_result.reason, 'code changed during review');
  });
});

test('a git replacement ref cannot make the code check read different code', () => {
  const { gitCodeState } = require('../lib/member-autoland');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-replace-'));
  const plainEnv = { ...process.env };
  delete plainEnv.GIT_NO_REPLACE_OBJECTS;
  const git = (...args) => require('child_process').execFileSync('git', args, { cwd: dir, encoding: 'utf8', env: plainEnv }).trim();
  try {
    git('init', '-q');
    git('config', 'user.email', 't@t'); git('config', 'user.name', 't');
    fs.writeFileSync(path.join(dir, 'work.txt'), 'done\n');
    git('add', 'work.txt'); git('commit', '-qm', 'done');
    const reviewed = git('rev-parse', 'HEAD');
    fs.writeFileSync(path.join(dir, 'work.txt'), 'broken\n');
    git('commit', '-qam', 'broken');
    const pushed = git('rev-parse', 'HEAD');
    const realTree = git('--no-replace-objects', 'rev-parse', 'HEAD^{tree}');
    // Make HEAD look like the reviewed commit to anything honoring replace refs.
    git('replace', pushed, reviewed);
    assert.notEqual(git('rev-parse', 'HEAD^{tree}'), realTree, 'the trick works on plain git');
    assert.equal(gitCodeState(dir).tree, realTree, 'the check reads the real code');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('automatic landing refuses a review receipt outside the mission checkout', { skip: process.platform === 'win32' }, () => {
  const fx = fixture({ policy: JSON.stringify({ enabled: true }) });
  withFakeGh(fx, () => {
    const dir = path.join(fx.worktree, 'atris', 'runs');
    const file = path.join(dir, fs.readdirSync(dir)[0]);
    const copy = path.join(fx.base, 'other.json');
    fs.renameSync(file, copy);
    fs.symlinkSync(copy, file);
    const out = autolandMemberRun({ mission: mission(), cwd: fx.worktree });
    assert.equal(out.gate, 'review', out.line);
    assert.deepEqual(ghCalls(fx), []);
    assert.equal(git(['ls-remote', fx.origin, 'refs/heads/' + fx.branch], fx.base), '');
  });
});

for (const [when, gate] of [['list', 'approval'], ['create', 'approval'], ['list', 'policy'], ['create', 'review'], ['view', 'approval']]) {
  test('automatic landing rechecks ' + gate + ' after pr ' + when, () => {
    const fx = fixture({ policy: JSON.stringify({ enabled: true }) });
    withFakeGh(fx, () => {
      const task = path.join(fx.base, 'task.json');
      fs.writeFileSync(task, JSON.stringify({ id: 'T-1', title: 'Tidy the board', metadata: {} }));
      const dir = path.join(fx.worktree, 'atris', 'runs');
      const file = gate === 'review' ? path.join(dir, fs.readdirSync(dir)[0])
        : gate === 'policy' ? path.join(fx.base, 'main', '.atris', 'policy', 'autoland.json') : task;
      const row = JSON.parse(fs.readFileSync(file));
      if (gate === 'review') row.result.ticks[0].referee_result.passed = false;
      if (gate === 'policy') row.enabled = false;
      if (gate === 'approval') row.metadata.approval_status = 'revise';
      fs.writeFileSync(fx.config, JSON.stringify({ change: { when, file, text: JSON.stringify(row) } }));
      const out = autolandMemberRun({ mission: mission({ task_ids: ['T-1'] }), cwd: fx.worktree,
        loadTask: () => JSON.parse(fs.readFileSync(task)) });
      assert.equal(out.gate, gate, out.line);
      assert.equal(out.auto_merge, false);
      assert.deepEqual(ghCalls(fx).map(c => c[1]), when === 'list' ? ['list'] : when === 'create' ? ['list', 'create'] : ['list', 'create', 'view']);
    });
  });
}

for (const local of [true, false]) {
  test('automatic landing checks the linked task again before ' + (local ? 'local merge' : 'push'), () => {
    const fx = fixture({ policy: JSON.stringify({ enabled: true }) });
    withFakeGh(fx, () => {
      if (local) git(['remote', 'remove', 'origin'], fx.worktree);
      const main = path.join(fx.base, 'main');
      const initial = git(['rev-parse', 'HEAD'], main);
      const task = { id: 'T-1', title: 'Tidy the board', metadata: {} };
      const land = loadTask => autolandMemberRun({ mission: mission({ task_ids: [task.id] }), cwd: fx.worktree, loadTask });
      for (const gate of ['approval', 'protected']) {
        let first = true;
        const out = land(() => {
          if (first) { first = false; return task; }
          if (gate === 'protected') throw Error('unavailable');
          return { ...task, title: 'Changed request' };
        });
        assert.equal(out.gate, gate, out.line);
        assert.equal(git(['rev-parse', 'HEAD'], main), initial);
        assert.equal(git(['ls-remote', fx.origin, 'refs/heads/' + fx.branch], fx.base), '');
        assert.deepEqual(ghCalls(fx), []);
      }
      const allowed = land(() => structuredClone(task));
      assert.equal(local ? allowed.merged : allowed.auto_merge, true, allowed.line);
    });
  });
}

const existingPR = {
  number: 55, headRefName: 'codex/member-work', baseRefName: 'master', isCrossRepository: false,
  isDraft: false, labels: [], reviewDecision: '',
};
for (const [reason, fields] of Object.entries({
  draft: { isDraft: true }, changes: { reviewDecision: 'CHANGES_REQUESTED' },
  required: { reviewDecision: 'REVIEW_REQUIRED' }, label: { labels: [{ name: 'call owner' }] },
  unknown: { labels: null },
})) {
  test('first landing leaves the remote branch untouched on a review hold: ' + reason, () => {
    const fx = fixture({ policy: JSON.stringify({ enabled: true, green_landing_hold_labels: ['call owner'] }),
      gh: { list: [{ ...existingPR, ...fields }] } });
    withFakeGh(fx, () => {
      git(['push', 'origin', 'HEAD^:refs/heads/' + fx.branch], fx.worktree);
      const read = () => git(['ls-remote', fx.origin, 'refs/heads/' + fx.branch], fx.base);
      const before = read();
      const out = autolandMemberRun({ mission: mission(), cwd: fx.worktree });
      assert.equal(read(), before);
      assert.equal(out.auto_merge, false);
      assert.match(out.line, /#55/);
      assert.deepEqual(ghCalls(fx).map(c => c[1]), ['list']);
    });
  });
}
for (const [reason, fields] of Object.entries({
  changes: { reviewDecision: 'CHANGES_REQUESTED' }, draft: { isDraft: true },
  moved: { headRefOid: 'other' }, fork: { isCrossRepository: true }, closed: { state: 'CLOSED' },
  retargeted: { baseRefName: 'release' }, missing: { reviewDecision: null },
})) {
  test('first landing checks the pull request again after push or creation: ' + reason, () => {
    const list = reason === 'changes' ? [existingPR] : [];
    const fx = fixture({ policy: JSON.stringify({ enabled: true }), gh: { list, afterPush: fields } });
    withFakeGh(fx, () => {
      const out = autolandMemberRun({ mission: mission(), cwd: fx.worktree });
      assert.equal(out.auto_merge, false);
      assert.deepEqual(ghCalls(fx).map(c => c[1]), list.length ? ['list', 'view'] : ['list', 'create', 'view']);
      assert.ok(out.url);
    });
  });
}
