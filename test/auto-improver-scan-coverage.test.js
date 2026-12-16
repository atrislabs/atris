const test = require('node:test');
const { localDay } = require('../lib/local-day');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const cliPath = path.join(__dirname, '..', 'bin', 'atris.js');

function runCli(args, cwd) {
  const env = { ...process.env, ATRIS_SKIP_UPDATE_CHECK: '1', ATRIS_TASKS_DB: path.join(cwd, '.atris', 'tasks.db') };
  delete env.ANTHROPIC_API_KEY;
  return spawnSync(process.execPath, [cliPath, ...args], { cwd, env, encoding: 'utf8', timeout: 20000 });
}

function dateDaysAgo(days) {
  return new Date(Date.now() - days * 864e5).toISOString().slice(0, 10);
}

function workspace(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-scan-coverage-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const project = path.join(dir, 'atris');
  const member = path.join(project, 'team', 'builder');
  const logs = path.join(member, 'logs');
  fs.mkdirSync(project);
  const created = runCli(['member', 'create', 'auto-improver', '--description=Reads recent logs'], dir);
  assert.equal(created.status, 0, created.stderr || created.stdout);
  fs.mkdirSync(logs, { recursive: true });
  const name = dateDaysAgo(1) + '.md';
  function scan(lines) {
    if (lines) fs.writeFileSync(path.join(logs, name), ['# builder log', ...lines, ''].join('\n'));
    const wake = runCli(['member', 'wake', 'auto-improver', '--json'], dir);
    assert.equal(wake.status, 0, wake.stderr || wake.stdout);
    return JSON.parse(wake.stdout).auto_improver.scan.log_signals;
  }
  return { project, member, scan, name };
}

const twice = line => [line, line];
const failed = '- note: Released by builder: the work ran but its check failed: npm run test:fast';

test('auto-improver scan reads recent member logs even when old team files pile up', t => {
  const { project, scan, name } = workspace(t);
  const busy = path.join(project, 'team', 'zz-archivist', 'logs');
  fs.mkdirSync(busy, { recursive: true });
  for (let i = 0; i < 300; i += 1) {
    fs.writeFileSync(path.join(busy, '2025-01-' + String(i).padStart(3, '0') + '-old.md'), '# old\n');
  }
  const signals = scan(twice('- ERROR worktree push rejected by stale lock'));
  const hit = signals.repeated_failures.find(failure => /stale lock/.test(failure.pattern));
  assert.equal(hit.count, 2);
  assert.equal(hit.evidence[0].path, 'atris/team/builder/logs/' + name);
});

test('auto-improver scan skips mission goal lines and empty error fields', t => {
  const { scan } = workspace(t);
  const signals = scan([
    ...twice('- mission: The team briefing tells the truth: no empty commit ids or leftover error text'),
    ...twice('  "error": null,'),
    ...twice(failed),
  ]);
  assert.equal(signals.repeated_failures.length, 1);
  assert.match(signals.repeated_failures[0].pattern, /check failed/);
});

test('auto-improver scan skips acceptance lines and goal-file stop rules', t => {
  const { scan, member } = workspace(t);
  fs.writeFileSync(path.join(member, 'goals.json'), JSON.stringify({ goals: [{
    title: 'Ship the handoff',
    acceptance: 'No blocked handoff stays open past a day.',
    stop_rule: 'Stop if proof is missing, risk is unclear, or the next move would require new authority.',
  }] }, null, 2));
  const signals = scan([...twice('- acceptance: One repeat error fixed per loop with a runnable test check.'), ...twice(failed)]);
  assert.equal(signals.repeated_failures.length, 1);
  assert.match(signals.repeated_failures[0].pattern, /check failed/);
  assert.equal(signals.unclear_next_action_count, 0);
});

test('auto-improver scan dates undated logs by when they were last written', t => {
  const { scan, project } = workspace(t);
  const logs = path.join(project, 'logs');
  fs.mkdirSync(logs, { recursive: true });
  const oldLog = path.join(logs, 'mission-0ld0ld00-driver.log');
  fs.writeFileSync(oldLog, twice('"error": "review_lane_run_unparseable",').join('\n'));
  const old = new Date(Date.now() - 60 * 864e5);
  fs.utimesSync(oldLog, old, old);
  fs.writeFileSync(path.join(logs, 'mission-n3wn3w00-driver.log'), twice('"error": "engine_exit_nonzero",').join('\n'));
  const failures = scan().repeated_failures;
  assert.equal(failures.length, 1);
  assert.match(failures[0].pattern, /engine_exit_nonzero/);
  assert.equal(failures[0].evidence[0].date, localDay());
});

test('auto-improver scan skips file names and look-back lines in the unclear count', t => {
  const { scan } = workspace(t);
  const unresolved = '- next: owner unclear for the stale lock cleanup';
  const signals = scan([
    '- receipt: atris/runs/mission-2026-10-14-a-single-unknown-word-never--8d6098be.json',
    '- learned: never act on an unknown merge state; ask again a few seconds later.',
    '- why: the stop rule "risk is unclear" counted as a missing next step.',
    unresolved,
  ]);
  assert.deepEqual(signals.unclear_next_actions.map(item => item.text), [unresolved]);
  assert.equal(signals.unclear_next_action_count, 1);
});

test('a journal event keeps repeat failures separate from its missing next step', t => {
  const { scan } = workspace(t);
  const heading = '## 00:58 · Member goal-from-mission blocked';
  const status = '- mission_status: blocked';
  const signals = scan([
    heading, status, '- next: rerun the blocked request',
    heading, status, '- next: owner still unclear',
    status, '- next: ...',
    status, '## 02:00 · Another job', '- next: run the tests',
  ]);
  assert.equal(signals.unclear_next_action_count, 3);
  assert.deepEqual(signals.unclear_next_actions.map(item => item.line), [7, 9, 10]);
  assert.equal(signals.repeated_failures.find(row => /goal-from-mission/.test(row.pattern)).count, 2);
});

test('a successful run can quote a regression goal without reporting a failure', t => {
  const { scan } = workspace(t);
  const goal = 'add a regression check for explicitly named human-only work.';
  const report = ' (codex) - ' + goal + ' - receipt: atris/runs/member-operate-validator.json';
  const signals = scan([
    ...twice('- goal: ' + goal), ...twice('- 06:33 operate operated' + report),
    ...twice('- 06:40 to 06:55, 2 times Waited: ' + goal + ' Why: No work. Next: Review changes. Proof: run.json'),
    ...twice('- 06:57 Done: ' + goal + ' Did: Fixed the regression in task render. Proof: next.json'),
    ...twice('- 07:00 Done. Did: Fixed a crash. Proof: ok.json'),
    ...twice('- 07:30 Waited: Check. Why: No work. Next: Rerun the blocked export. Proof: later.json'),
    ...twice('- 07:40 operate operated (codex) - Check - receipt: atris/runs/member-operate-validator.json - fixed a crash'),
    ...twice('- next: fix verifier failure or revise mission'),
    ...twice('- 12:55 operate failed' + report),
    ...twice('- 13:08 operate timed_out (codex) - Check export - receipt: atris/runs/member-operate-builder.json'),
    '- 02:10 regression in task render', '- 03:40 regression in task render',
    '   "Stop only when the task is in Review, blocked with a human ask, or accepted."',
    '- Stop if proof is unclear.',
  ]);
  assert.equal(signals.unclear_next_action_count, 0);
  assert.equal(signals.repeated_failures.length, 3);
  for (const pattern of [/operate failed/, /operate timed_out/, /regression in task render/]) {
    assert.equal(signals.repeated_failures.find(row => pattern.test(row.pattern)).count, 2);
  }
});

test('a daily receipt keeps its failure and unresolved action after the goal', t => {
  const { scan } = workspace(t);
  const signals = scan(twice('- 15:04 Failed: Check export. Why: HTTP 409. Next: owner TBD. Proof: run.json'));
  assert.equal(signals.repeated_failures[0].count, 2);
  assert.equal(signals.unclear_next_action_count, 2);
});

test('comments can quote the log format without opening another job', t => {
  const { scan } = workspace(t);
  const card = '- card: task:ABC:1:accept';
  const incomplete = '- text: Export blocked. Next: owner unclear';
  const signals = scan([
    "- note: Documented the fields (Next: / Verify:). The sample '- next: owner unclear' is covered. Verify: node --test",
    card, '- text: The blocked tool was replaced. All checks passed.',
    card, incomplete,
    '- card: task:XYZ:1:idea', '- text: export blocked. Next: TBD',
  ]);
  assert.deepEqual(signals.unclear_next_actions.map(row => row.text), [incomplete, '- text: export blocked. Next: TBD']);
});

function expectMissing(t, missing, actionable) {
  const signals = workspace(t).scan([...missing, ...actionable]);
  assert.equal(signals.unclear_next_action_count, missing.length);
  assert.deepEqual(signals.unclear_next_actions.map(item => item.text), missing);
}

test('unresolved owners still need action even when another field names a check', t => {
  expectMissing(t, [
    '- upload blocked. Next: still unclear if staging is ready',
    '- deploy blocked. Next: owner: **TBD**',
    '- build blocked. Next: owner still unknown',
    '- update blocked. Next: owner not assigned',
    '- blocked. Next: owner TBD. Verify: node --test',
  ], [
    '- deploy blocked. Verify: ./scripts/check.sh',
    '- parsing blocked. Next: fix an unknown host error',
    '- next: rerun the blocked export',
    '- Next: repair unknown-route errors in the parser',
  ]);
});

test('the first word of a real instruction does not make it a placeholder', t => {
  expectMissing(t, [
    '- Next: owner not yet assigned',
    '- Mission blocked. Next: owner unknown on the export task',
    '- ask: the queue cap is blocked. fix verifier failure or revise mission',
  ], [
    '- note: export is no longer blocked',
    '- Next: blocked export needs a rerun',
    '- Next: unknown-route --explain',
    '- Next: owner changed on the new job',
    '- Next: pending orders need review',
  ]);
});

test('each Next and Verify field has its own value', t => {
  expectMissing(t, [
    '- blocked. Next: inspect inbound queue. Verify: **TBD**',
    '- renewal blocked. Next: pending',
    '- workspace unknown. Verify: n/a',
    '- project blocked. Next: to be determined',
    '- retry blocked. Next: …',
  ], [
    '- release blocked. Next: rerun the blocked check.',
    '- state unknown. Verify: node --test test/unknown.test.js',
    '- update blocked. Next: vérifier le résultat.',
    '- ready blocked. **Next:** 确认发布',
  ]);
});
