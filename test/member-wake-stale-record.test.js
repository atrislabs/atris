'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { scrubAgentEnv } = require('./helpers/agent-env');

const cli = path.resolve(__dirname, '../bin/atris.js');

function wakeWithRecord(t, timestamp) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-stale-wake-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const member = path.join(root, 'atris/team/scout');
  const state = path.join(root, '.atris/state');
  fs.mkdirSync(member, { recursive: true });
  fs.mkdirSync(state, { recursive: true });
  fs.writeFileSync(path.join(member, 'MEMBER.md'), '---\nname: scout\nrole: Scout\ndescription: Finds one useful thing.\n---\n');
  fs.writeFileSync(path.join(member, 'MISSION.md'), '# Mission\n\n## North Star\n\nFind one useful thing.\n\n<!-- atris-member-slug: scout -->\n');
  fs.writeFileSync(path.join(state, 'scorecards.jsonl'), `${JSON.stringify({ ts: timestamp, lesson: 'auto-review: receipts verified passing on disk: atris/runs/old-task.json' })}\n`);
  for (const args of [['init', '-q'], ['add', '-A'], ['-c', 'user.email=s@l', '-c', 'user.name=s', 'commit', '-qm', 's']]) {
    const result = spawnSync('git', args, { cwd: root, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
  }
  const result = spawnSync(process.execPath, [cli, 'member', 'wake', 'scout', '--json', '--dry-run', '--force'], {
    cwd: root, encoding: 'utf8', env: { ...scrubAgentEnv(), HOME: root, ATRIS_BACKEND_INSTALL_SIBLING: '0', ATRIS_TASKS_DB: path.join(root, 'tasks.db') },
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  return JSON.parse(result.stdout);
}

test('an old scorecard leaves an idle helper waiting', (t) => {
  const decision = wakeWithRecord(t, '2026-07-01T00:00:00Z');
  assert.ok(decision.decision);
  assert.doesNotMatch(JSON.stringify(decision), /autonomous_problem_discovery/);
  assert.equal(decision.decision, 'stop');
});

test('a fresh scorecard remains eligible for discovery', (t) => {
  const decision = wakeWithRecord(t, new Date().toISOString());
  assert.equal(decision.decision, 'set_objective');
  assert.equal(decision.reason, 'autonomous_problem_discovery:scorecards');
});
