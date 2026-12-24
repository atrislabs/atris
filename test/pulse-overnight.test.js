'use strict';

// Overnight: the heartbeat pushes campaigns first and keeps the Mac awake for its window.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { installCommand, uninstallCommand } = require('../commands/pulse');

function fakes() {
  let launchd = false;
  const spawnSync = (command, args) => {
    if (command === 'which') return { status: 1, stdout: '', stderr: '' };
    if (command === 'crontab') return { status: args[0] === '-l' ? 1 : 0, stdout: '', stderr: '' };
    if (command === 'launchctl') { launchd = args[0] === 'bootstrap'; return { status: 0, stdout: '', stderr: '' }; }
    throw new Error(`unexpected command: ${command} ${args.join(' ')}`);
  };
  return { spawnSync, installed: () => launchd };
}

function workspace(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pulse-night-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, '.atris', 'state'), { recursive: true });
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pulse-night-home-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  return { root, home };
}

test('an overnight install holds the Mac awake for exactly its window, and uninstall lets go', { skip: process.platform !== 'darwin' }, (t) => {
  const { root, home } = workspace(t);
  const f = fakes();
  const held = [];
  const out = installCommand(['--hours', '6'], root, { homeDir: home, spawnSync: f.spawnSync, writeOutput: () => {}, holdKeepAwake: (stateHome, seconds) => { held.push(seconds); return { pid: 4242, seconds }; } });
  assert.equal(out.ok, true);
  assert.deepEqual(held, [6 * 3600]);
  assert.deepEqual(out.keep_awake, { pid: 4242, seconds: 6 * 3600 });
  const released = [];
  const gone = uninstallCommand([], root, { homeDir: home, spawnSync: f.spawnSync, writeOutput: () => {}, releaseKeepAwake: (stateHome) => { released.push(stateHome); return true; } });
  assert.equal(gone.keep_awake_released, true);
  assert.equal(released.length, 1);
});

test('--no-keep-awake installs without holding the Mac awake', (t) => {
  const { root, home } = workspace(t);
  const f = fakes();
  let held = false;
  const out = installCommand(['--hours', '2', '--no-keep-awake'], root, { homeDir: home, spawnSync: f.spawnSync, writeOutput: () => {}, holdKeepAwake: () => { held = true; return { pid: 1, seconds: 1 }; } });
  assert.equal(out.ok, true);
  assert.equal(held, false);
  assert.equal(out.keep_awake, null);
});

test('tests that bring their own spawnSync never start a real caffeinate', (t) => {
  const { root, home } = workspace(t);
  const out = installCommand(['--hours', '1'], root, { homeDir: home, spawnSync: fakes().spawnSync, writeOutput: () => {} });
  assert.equal(out.ok, true);
  assert.equal(out.keep_awake, null);
});

test('install --no-autopilot bakes it into every tick of the heartbeat script', (t) => {
  const { root, home } = workspace(t);
  const out = installCommand(['--hours', '1', '--no-autopilot'], root, { homeDir: home, spawnSync: fakes().spawnSync, writeOutput: () => {} });
  assert.equal(out.ok, true);
  const script = fs.readFileSync(out.script_path, 'utf8');
  assert.match(script, /pulse tick --json --no-autopilot/);
});

test('without launchd the heartbeat goes in the crontab, beside the jobs already there', (t) => {
  const { root, home } = workspace(t);
  let table = '5 4 * * * /home/me/backup.sh\n';
  const spawnSync = (command, args, opts) => {
    if (command !== 'crontab') return { status: null, error: { code: 'ENOENT' }, stdout: '', stderr: '' };
    if (args[0] === '-') table = opts.input;
    return { status: 0, stdout: table, stderr: '' };
  };
  const out = installCommand(['--cadence', '2h'], root, { homeDir: home, spawnSync, writeOutput: () => {} });
  assert.equal(out.ok, true);
  assert.equal(table, `5 4 * * * /home/me/backup.sh\n23 */2 * * * ${out.script_path} # ${out.marker}\n`);
  assert.ok(!fs.existsSync(out.plist_path));
  const script = fs.readFileSync(out.script_path, 'utf8');
  assert.match(script, /^#!\/bin\/bash\n/);
  assert.ok(fs.existsSync(/^ATRIS="(.*)"$/m.exec(script)[1]), 'the tick runs a program that is there');
});

test('a tick that is still working is not a ghost and keeps its lock past the stale limit', (t) => {
  const { root } = workspace(t);
  const pulse = require('../lib/pulse');
  const pidFile = path.join(root, '.atris', 'state', 'pulse.lock', 'pid');
  const started = pulse.buildPulseReceipt({ tickIndex: 1, phase: 'started' });
  pulse.acquireLock(root);
  const later = Date.now() + pulse.STALE_TICK_MS + 1000;
  for (const [pid, reason, taken] of [[process.ppid, 'running', false], [2 ** 30, 'started_without_finish', true]]) {
    fs.writeFileSync(pidFile, String(pid));
    const seen = pulse.summarizePulse([{ ...started, pid }], later);
    assert.equal(seen.stale.reason, reason);
    assert.equal(seen.orphan_ticks.length, taken ? 1 : 0);
    assert.equal(pulse.acquireLock(root, later).acquired, taken);
  }
});
