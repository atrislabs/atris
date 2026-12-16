const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cp = require('node:child_process');

const repoRoot = path.join(__dirname, '..');
const cliPath = path.join(repoRoot, 'bin', 'atris.js');

function tempDir(prefix) {
  return fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), prefix));
}

function withTemp(prefix, fn) {
  const dir = tempDir(prefix);
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function writeRequireScanWrapper(dir, entryPath, args, afterRequire = '') {
  const reportPath = path.join(dir, 'loaded.json');
  const wrapperPath = path.join(dir, 'require-scan.js');
  fs.writeFileSync(wrapperPath, `'use strict';
const fs = require('node:fs');
const Module = require('node:module');
const loaded = [];
const originalLoad = Module._load;
Module._load = function scanLoad(request, parent, isMain) {
  loaded.push(request);
  return originalLoad.apply(this, arguments);
};
process.on('exit', () => {
  fs.writeFileSync(${JSON.stringify(reportPath)}, JSON.stringify(loaded));
});
process.argv = [process.execPath, ${JSON.stringify(entryPath)}, ...${JSON.stringify(args)}];
const scannedModule = require(${JSON.stringify(entryPath)});
${afterRequire}
`, 'utf8');
  return { reportPath, wrapperPath };
}

function runRequireScan(dir, entryPath, args, afterRequire = '') {
  const { reportPath, wrapperPath } = writeRequireScanWrapper(dir, entryPath, args, afterRequire);
  const result = cp.spawnSync(process.execPath, [wrapperPath], {
    cwd: dir,
    env: { ...process.env, ATRIS_SKIP_UPDATE_CHECK: '1', HOME: dir },
    encoding: 'utf8',
  });
  assert.ok(fs.existsSync(reportPath), `require scan missing; stdout:\n${result.stdout}\nstderr:\n${result.stderr}`);
  return { result, loaded: JSON.parse(fs.readFileSync(reportPath, 'utf8')) };
}

function scanCli(args, expectedStatus) {
  return withTemp(`atris-cli-${args[0].replace(/-/g, '')}-startup-`, (dir) => {
    const { result, loaded } = runRequireScan(dir, cliPath, args);
    assert.equal(result.status, expectedStatus, result.stderr);
    return loaded;
  });
}

function assertNoneLoaded(loaded, lane) {
  assert.deepEqual(loaded.filter((request) => lane.test(request)), []);
}

test('lightweight cli paths do not load interactive, auth, mission, or task-store lanes', () => {
  const helpLane = /first-minute|state-detection|context-gatherer|mission-runtime-loop|task-db|node:sqlite|lib[/\\]usage|\.\.\/lib\/usage|utils[/\\](auth|api)|\.\.\/utils\/(auth|api)/;
  assertNoneLoaded(scanCli(['--help'], 0), helpLane);

  const commandLane = /first-minute|state-detection|context-gatherer|task-db|node:sqlite|commands[/\\](workflow|init|sync|log|activate|status|orb)|\.\.\/commands\/(workflow|init|sync|log|activate|status|orb)/;
  assertNoneLoaded(scanCli(['version'], 0), commandLane);
  assertNoneLoaded(scanCli(['taks'], 2), /first-minute|commands[/\\]workflow|\.\.\/commands\/workflow|task-db|node:sqlite/);
});

test('lightweight workspace resolvers do not open the task store', () => {
  const cases = [
    ['mission-root', path.join(repoRoot, 'lib', 'mission-root.js'), 'scannedModule.resolveWorkspaceRoot(process.cwd());'],
    ['usage', path.join(repoRoot, 'lib', 'usage.js'), 'scannedModule.recordUsage(\'help\', process.cwd());'],
  ];
  for (const [name, entryPath, afterRequire] of cases) {
    withTemp(`atris-${name}-light-`, (dir) => {
      cp.execSync('git init -q', { cwd: dir });
      if (name === 'usage') fs.mkdirSync(path.join(dir, '.atris'), { recursive: true });
      const { result, loaded } = runRequireScan(dir, entryPath, [], afterRequire);
      assert.equal(result.status, 0, result.stderr);
      if (name === 'usage') assert.ok(fs.existsSync(path.join(dir, '.atris', 'state', 'usage.jsonl')), 'usage was actually recorded');
      assert.deepEqual(loaded.filter((request) => request === './task-db' || request === 'node:sqlite'), []);
    });
  }
});
