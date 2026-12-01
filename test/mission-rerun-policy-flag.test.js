'use strict';

// A mission started with "use the whole time" kept that policy on every later
// run, so `atris mission run <id> --stop-when-done --complete-on-pass` left a
// proven mission running. The policy flag on a rerun must win.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { scrubAgentEnv } = require('./helpers/agent-env');

const cliPath = path.resolve(__dirname, '..', 'bin', 'atris.js');

function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-rerun-policy-'));
  const bin = path.join(dir, 'bin');
  const home = path.join(dir, 'home');
  fs.mkdirSync(bin);
  fs.mkdirSync(home);
  fs.mkdirSync(path.join(dir, 'atris'));
  fs.writeFileSync(path.join(bin, 'claude'), [
    '#!/bin/sh',
    'if [ "$1" = "--help" ]; then echo "--output-format --permission-mode --resume --session-id --include-partial-messages"; exit 0; fi',
    'n=$(ls step-*.txt 2>/dev/null | wc -l | tr -d " ")',
    'touch "step-$n.txt"',
    'echo "{\\"type\\":\\"result\\",\\"is_error\\":false,\\"result\\":\\"step $n\\"}"',
    '',
  ].join('\n'));
  fs.chmodSync(path.join(bin, 'claude'), 0o755);
  const env = {
    ...scrubAgentEnv(process.env),
    ATRIS_SKIP_UPDATE_CHECK: '1',
    HOME: home,
    ATRIS_TASKS_DB: path.join(dir, '.atris', 'tasks.db'),
    CODEX_HOME: path.join(home, '.codex'),
    ATRIS_MACHINE_ROSTER_PATH: path.join(home, 'roster.json'),
    ATRIS_MACHINE_ROSTER_MD_PATH: path.join(home, 'roster.md'),
    ATRIS_ROSTER_SESSIONS_DIR: path.join(home, 'roster-sessions'),
    PATH: `${bin}${path.delimiter}${process.env.PATH}`,
  };
  const run = (args) => {
    const result = spawnSync(process.execPath, [cliPath, ...args], { cwd: dir, env, encoding: 'utf8', timeout: 60000 });
    assert.equal(result.status, 0, result.stderr || result.stdout);
    return JSON.parse(result.stdout);
  };
  return { dir, run };
}

test('rerun --stop-when-done ends a whole-time mission once it is proven', () => {
  const { dir, run } = setup();
  try {
    const mission = run(['mission', 'start', 'keep stepping', '--owner', 'mission-lead', '--runner', 'claude',
      '--verify', 'ls step-0.txt', '--json']).mission;
    const first = run(['mission', 'run', mission.id, '--max-ticks', '2', '--max-wall', '300',
      '--spend-full-budget', '--json']);
    assert.equal(first.mission.status, 'running');
    assert.equal(first.mission.budget_contract.policy, 'spend_full_budget');

    const finish = run(['mission', 'run', mission.id, '--max-ticks', '2', '--stop-when-done',
      '--complete-on-pass', '--json']);
    assert.equal(finish.mission.status, 'complete', finish.mission.next_action);
    assert.equal(finish.tick_count, 1);
    assert.equal(finish.mission.budget_contract.policy, 'stop_when_done');
    assert.equal(finish.mission.budget_contract.requested_seconds, 300, 'the saved time is kept');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('rerun with no policy flag keeps the saved policy', () => {
  const { dir, run } = setup();
  try {
    const mission = run(['mission', 'start', 'keep stepping', '--owner', 'mission-lead', '--runner', 'claude',
      '--verify', 'ls step-0.txt', '--json']).mission;
    run(['mission', 'run', mission.id, '--max-ticks', '1', '--max-wall', '300', '--spend-full-budget', '--json']);
    const again = run(['mission', 'run', mission.id, '--max-ticks', '1', '--complete-on-pass', '--json']);
    assert.equal(again.mission.budget_contract.policy, 'spend_full_budget');
    assert.equal(again.mission.status, 'running');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
