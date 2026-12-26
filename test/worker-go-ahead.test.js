'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { goAheadPromptLines, goAheadRequest } = require('../lib/worker-go-ahead');
const { listMissions } = require('../commands/mission');
const { scrubAgentEnv } = require('./helpers/agent-env');

const CLI = path.join(__dirname, '..', 'bin', 'atris.js');
const STEP = 'Get 25 more Figma seats, about 375 dollars a month';
const RUNNER_ENV = ['ATRIS_RUNNER_PROFILE', 'ATRIS_RUNNER_MODEL', 'ATRIS_RUNNER_BIN', 'ATRIS_RUNNER_COMMAND_TEMPLATE',
  'ATRIS_CLAUDE_MODEL', 'ATRIS_CLAUDE_BIN', 'ATRIS_CLAUDE_COMMAND_TEMPLATE', 'ATRIS_DISPATCH_DEPTH', 'ATRIS_DISPATCH_MAX_DEPTH'];

// Stands in for a worker that follows its brief: it buys only once the brief
// says yes to that step, and otherwise asks. It is not evidence that a real one does.
const WORKER = `#!${process.execPath}
const fs = require('fs');
if (process.argv.includes('--help')) {
  console.log('--output-format --permission-mode --resume --session-id --include-partial-messages --verbose --model --effort');
  process.exit(0);
}
let brief = process.argv.join('\\n');
try { brief += fs.readFileSync(0, 'utf8'); } catch {}
if (!brief.includes('Mission Tick')) process.exit(0);
fs.appendFileSync(process.env.WORKER_LOG, brief + '\\n=====\\n');
const at = process.argv.indexOf('--session-id') + 1 || process.argv.indexOf('--resume') + 1;
const session_id = at ? process.argv[at] : undefined;
const said = (heading) => (brief.split(heading)[1] || '').split('\\n\\n')[0].includes(${JSON.stringify(STEP)});
let result = 'Checked the plan and the seat count.\\ngo_ahead: ${STEP}\\nlayer: environment';
if (said('The person said yes to these')) {
  fs.writeFileSync(process.env.WORKER_BOUGHT, 'yes');
  result = 'Added the seats.\\nlayer: environment';
} else if (said('The person said no to these')) result = 'Left the seats alone.\\nlayer: environment';
console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id }));
console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result, session_id }));
`;

function workspace(t) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'worker-go-ahead-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const root = path.join(base, 'project');
  const home = path.join(base, 'home');
  const bin = path.join(base, 'bin');
  for (const dir of [path.join(root, 'atris'), home, bin]) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(root, 'atris', 'atris.md'), '# project\n');
  for (const name of ['claude', 'codex']) fs.writeFileSync(path.join(bin, name), WORKER, { mode: 0o755 });
  const env = scrubAgentEnv(process.env);
  for (const name of RUNNER_ENV) delete env[name];
  const bought = path.join(base, 'bought');
  const log = path.join(base, 'briefs');
  const atris = (...args) => spawnSync(process.execPath, [CLI, ...args], {
    cwd: root,
    encoding: 'utf8',
    timeout: 60000,
    env: {
      ...env,
      HOME: home,
      PATH: `${bin}${path.delimiter}${process.env.PATH}`,
      ATRIS_SKIP_UPDATE_CHECK: '1',
      ATRIS_TASKS_DB: path.join(root, '.atris', 'tasks.db'),
      ATRIS_MACHINE_ROSTER_PATH: path.join(home, 'roster.json'),
      ATRIS_MACHINE_ROSTER_MD_PATH: path.join(home, 'roster.md'),
      WORKER_LOG: log,
      WORKER_BOUGHT: bought,
    },
  });
  const mission = () => listMissions(root)[0];
  const run = () => atris('mission', 'run', mission().id, '--max-ticks', '1');
  return { atris, mission, run, bought: () => fs.existsSync(bought), briefs: () => fs.readFileSync(log, 'utf8') };
}

function askedWorkspace(t) {
  const ws = workspace(t);
  const wished = ws.atris('wish', 'look into our design tool seats for the new cohort starting on monday');
  assert.ok(ws.mission(), wished.stdout + wished.stderr);
  const ran = ws.run();
  assert.equal(ws.mission().status, 'paused', ran.stdout + ran.stderr);
  assert.equal(ws.mission().stop_reason, 'waiting-for-go-ahead');
  assert.match(ws.briefs(), /## Ask before these steps/);
  assert.equal(ws.bought(), false);
  return ws;
}

test('a worker that asks is stopped, and does the step only after a yes', (t) => {
  const ws = askedWorkspace(t);
  assert.match(ws.atris('wish', 'list').stdout, /waiting on you/);
  assert.match(ws.atris('decide').stdout, /25 more Figma seats/);

  assert.equal(ws.run().status, 2, 'it cannot run again while the question is open');
  assert.equal(ws.bought(), false);

  ws.atris('decide', '1', 'y');
  ws.run();
  assert.equal(ws.bought(), true);
});

test('after a no the worker is told not to do the step', (t) => {
  const ws = askedWorkspace(t);
  assert.match(ws.atris('decide', '1', 'n').stdout, /will not do that/);
  ws.run();
  assert.equal(ws.bought(), false);
  assert.match(ws.briefs(), /The person said no to these/);
});

test('the brief carries the rule for wishes only, and a yes given at the start', () => {
  assert.deepEqual(goAheadPromptLines({ objective: 'tidy the docs' }), []);
  const fresh = goAheadPromptLines({ wish_id: 'w', wish_text: 'refund order 4417' }).join('\n');
  assert.match(fresh, /ordinary email or messages to people do not need a yes/);
  assert.doesNotMatch(fresh, /The person said yes/);
  assert.match(goAheadPromptLines({ wish_id: 'w', wish_text: 'refund order 4417', go_ahead_given: true }).join('\n'),
    /said yes to these[\s\S]*refund order 4417/);
});

test('only a real request in the receipt counts as asking', () => {
  assert.equal(goAheadRequest('did it\n- `go_ahead:` Delete the 40 old backups\nlayer: x'), 'Delete the 40 old backups');
  for (const text of ['', 'all done', 'go_ahead: none', 'go_ahead: <the one step, in plain words>', 'the go_ahead: line was not needed']) {
    assert.equal(goAheadRequest(text), '', text);
  }
});
