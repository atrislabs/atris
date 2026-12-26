'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const CLI = path.join(__dirname, '..', 'bin', 'atris.js');
const REPO = path.join(__dirname, '..');

function tmp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'atris-cli-startup-'));
}

function cliEnv(home) {
  const env = { ...process.env };
  for (const name of Object.keys(env)) if (name.startsWith('ATRIS_')) delete env[name];
  return { ...env, HOME: home, ATRIS_SKIP_UPDATE_CHECK: '1', ATRIS_NONINTERACTIVE: '1' };
}

function loadedModules(args) {
  const home = tmp();
  const hook = path.join(home, 'loaded.js');
  fs.writeFileSync(hook, "process.on('exit', () => { process.stderr.write('\\nLOADED ' + JSON.stringify(Object.keys(require.cache)) + '\\n'); });\n");
  try {
    const run = spawnSync(process.execPath, ['-r', hook, CLI, ...args], {
      cwd: home,
      env: cliEnv(home),
      encoding: 'utf8',
      timeout: 10000,
    });
    assert.equal(run.status, 0, `${args.join(' ')}: ${run.stderr || run.stdout}`);
    const match = run.stderr.match(/LOADED (\[.*\])/);
    assert.ok(match, `module list missing from stderr: ${run.stderr}`);
    return JSON.parse(match[1]).map((file) => path.relative(REPO, file));
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
}

const INTERACTIVE_AND_CHAT_MODULES = [
  'lib/first-minute.js',
  'lib/context-gatherer.js',
  'lib/file-ops.js',
  'lib/mission-runtime-loop.js',
  'utils/auth.js',
  'utils/api.js',
  'utils/config.js',
  'commands/init.js',
  'commands/workflow.js',
  'commands/orb.js',
  'commands/sync.js',
  'commands/status.js',
  'commands/log.js',
  'commands/activate.js',
];

function assertInteractiveAndChatModulesAbsent(loaded, label) {
  for (const file of INTERACTIVE_AND_CHAT_MODULES) {
    assert.ok(!loaded.includes(file), `${label}: ${file} is not loaded`);
  }
}

test('version startup does not load interactive or chat machinery', () => {
  const loaded = loadedModules(['version']);
  assertInteractiveAndChatModulesAbsent(loaded, 'version');
});

test('help startup does not load interactive or chat machinery', () => {
  const loaded = loadedModules(['--help']);
  assertInteractiveAndChatModulesAbsent(loaded, 'help');
  assert.ok(!loaded.includes('utils/update-check.js'), 'help: utils/update-check.js is not loaded');
});

test('task startup does not load interactive, chat or update machinery', () => {
  const loaded = loadedModules(['task', 'list', '--json']);
  for (const file of INTERACTIVE_AND_CHAT_MODULES.filter((name) => name !== 'lib/first-minute.js')) {
    assert.ok(!loaded.includes(file), `task list: ${file} is not loaded`);
  }
  // commands/task itself uses first-minute for an empty board; the CLI shell
  // must not add the rest of the interactive stack around it.
  assert.ok(!loaded.includes('utils/update-check.js'), 'task list: utils/update-check.js is not loaded');
  assert.ok(!loaded.includes('commands/autoland.js'), 'task list uses autoland helpers without the command shell');
  assert.ok(loaded.includes('commands/task.js'), 'task list loads its own command');
});

test('shared cores use autoland helpers without loading the command shell', () => {
  require('../lib/mission-core');
  require('../lib/task-core');
  assert.equal(require.cache[require.resolve('../commands/autoland')], undefined);
});
