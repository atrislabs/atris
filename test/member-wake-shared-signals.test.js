'use strict';

// A member with no goal may only adopt shared master-loop and company-summary
// rows that name it. Rows for another member, or for nobody, must not become its work.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { scrubAgentEnv } = require('./helpers/agent-env');

const cli = path.resolve(__dirname, '../bin/atris.js');
const ACTION = 'Patch the onboarding drop found in the shared signal';

function wake(t, { member = 'research-scout', files, env = {} }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-shared-signal-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const memberDir = path.join(root, 'atris/team', member);
  const state = path.join(root, '.atris/state');
  fs.mkdirSync(memberDir, { recursive: true });
  fs.mkdirSync(state, { recursive: true });
  fs.writeFileSync(path.join(memberDir, 'MEMBER.md'), `---\nname: ${member}\nrole: Scout\ndescription: Finds one useful thing.\n---\n`);
  fs.writeFileSync(path.join(memberDir, 'MISSION.md'), `# Mission\n\n## North Star\n\nFind one useful thing.\n\n<!-- atris-member-slug: ${member} -->\n`);
  for (const [name, rows] of Object.entries(files)) {
    const body = name.endsWith('.jsonl') ? rows.map((row) => JSON.stringify(row)).join('\n') + '\n' : JSON.stringify(rows[0]);
    fs.writeFileSync(path.join(state, name), body);
  }
  for (const args of [['init', '-q'], ['add', '-A'], ['-c', 'user.email=s@l', '-c', 'user.name=s', 'commit', '-qm', 's']]) {
    const result = spawnSync('git', args, { cwd: root, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
  }
  const result = spawnSync(process.execPath, [cli, 'member', 'wake', member, '--json', '--dry-run', '--force'], {
    cwd: root, encoding: 'utf8',
    env: { ...scrubAgentEnv(), HOME: root, ATRIS_BACKEND_INSTALL_SIBLING: '0', ATRIS_TASKS_DB: path.join(root, 'tasks.db'), ...env },
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  return JSON.parse(result.stdout);
}

const row = (extra = {}) => ({
  recommended_next_action: ACTION,
  current_blocker: 'Onboarding users stall before any objective exists.',
  created_at: new Date().toISOString(),
  ...extra,
});

test('a goal-less member ignores a master-loop row named for another member', (t) => {
  const decision = wake(t, { files: {
    'master_loop_events.jsonl': [row({ member: 'someone-else' })],
    'company_yc_wow_latest.json': [row()],
  } });
  assert.equal(decision.decision, 'stop');
  assert.equal(decision.reason, 'no_active_goal');
});

test('a goal-less member ignores shared rows that name nobody', (t) => {
  const decision = wake(t, { files: {
    'master_loop_events.jsonl': [row()],
    'company_yc_wow_latest.json': [row()],
  } });
  assert.equal(decision.decision, 'stop');
  assert.equal(decision.reason, 'no_active_goal');
});

test('the named member still sees its own master-loop row', (t) => {
  const decision = wake(t, { files: {
    'master_loop_events.jsonl': [row({ member: 'someone-else' }), row({ assigned_to: 'research-scout' })],
  } });
  assert.equal(decision.decision, 'set_objective');
  assert.equal(decision.reason, 'autonomous_problem_discovery:master_loop_events');
});

test('the named member still sees its own company summary', (t) => {
  const decision = wake(t, { files: {
    'company_yc_wow_latest.json': [row({ owner: 'research-scout' })],
  } });
  assert.equal(decision.decision, 'set_objective');
  assert.equal(decision.reason, 'autonomous_problem_discovery:company_yc_wow_latest');
});

test('prefixed shared sources from external roots follow the same rule', (t) => {
  const external = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-shared-signal-ext-'));
  t.after(() => fs.rmSync(external, { recursive: true, force: true }));
  fs.mkdirSync(path.join(external, '.atris/state'), { recursive: true });
  fs.writeFileSync(path.join(external, '.atris/state/master_loop_events.jsonl'), `${JSON.stringify(row({ member: 'someone-else' }))}\n${JSON.stringify(row())}\n`);
  const decision = wake(t, { files: {}, env: { ATRIS_MEMBER_SIGNAL_ROOTS: external } });
  assert.equal(decision.decision, 'stop');
  assert.equal(decision.reason, 'no_active_goal');
});

test('scorecards stay open to a goal-less member without an owner', (t) => {
  const decision = wake(t, { files: { 'scorecards.jsonl': [row()] } });
  assert.equal(decision.decision, 'set_objective');
  assert.equal(decision.reason, 'autonomous_problem_discovery:scorecards');
});
