const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const repoRoot = path.resolve(__dirname, '..');
const cliPath = path.join(repoRoot, 'bin', 'atris.js');
// 15s was too tight under full-suite CPU contention: a scaffolding init that
// legitimately runs long got SIGTERM'd and the file flaked as a false "hung".
// 60s keeps the real-hang guard (interactive prompt waiting on stdin blocks
// forever) while clearing the load-induced slowdown.
const INIT_TIMEOUT_MS = 60000;
const STARTER_MEMBERS = ['customer-lead', 'executor', 'improver', 'mission-lead', 'navigator', 'validator'];

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'atris-init-non-interactive-'));
}

function cleanupTempDir(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
}

function listTeamMembers(dir) {
  const teamDir = path.join(dir, 'atris', 'team');
  return fs.readdirSync(teamDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith('_'))
    .filter((entry) => fs.existsSync(path.join(teamDir, entry.name, 'MEMBER.md')))
    .map((entry) => entry.name)
    .sort();
}

function runInit(args, { cwd, input, env } = {}) {
  return runCli(['init', ...args], { cwd, input, env, timeout: INIT_TIMEOUT_MS });
}

function runCli(args, { cwd, input, env, timeout = INIT_TIMEOUT_MS } = {}) {
  const result = spawnSync(process.execPath, [cliPath, ...args], {
    cwd,
    input,
    encoding: 'utf8',
    timeout,
    env: {
      ...process.env,
      HOME: cwd,
      ATRIS_SKIP_UPDATE_CHECK: '1',
      ...(env || {}),
    },
  });

  if (result.error && result.error.code === 'ETIMEDOUT') {
    assert.fail(`cli hung past ${timeout}ms (args: ${args.join(' ') || '(none)'})`);
  }

  if (result.error) {
    throw result.error;
  }

  return result;
}

test('init --yes exits without hanging and skips context gatherer', () => {
  const dir = makeTempDir();
  try {
    const res = runInit(['--yes'], { cwd: dir });
    assert.equal(res.status, 0, `stdout:\n${res.stdout}\nstderr:\n${res.stderr}`);
    assert.doesNotMatch(res.stdout, /context gatherer skipped/);
    assert.match(res.stdout, /^next: atris /m);
    assert.doesNotMatch(res.stdout, /What do you want to build|BOOTSTRAP REQUIRED|generate a complete `atris\/MAP\.md`/);
    assert.ok(fs.existsSync(path.join(dir, 'atris', 'atris.md')));
  } finally {
    cleanupTempDir(dir);
  }
});

test('init refuses the home folder and a folder it cannot write to, and creates nothing', () => {
  const dir = makeTempDir();
  const stub = path.join(dir, '.stub.js');
  try {
    for (const [patch, says] of [
      [`require('os').userInfo = () => ({ homedir: ${JSON.stringify(dir)} })`, /this is your home folder/],
      ["const fs = require('fs'); const real = fs.accessSync; fs.accessSync = (p, mode) => { if (mode === fs.constants.W_OK) throw new Error('EACCES'); real(p, mode); }", /you cannot write to/],
    ]) {
      fs.writeFileSync(stub, patch);
      const res = runInit(['--yes'], { cwd: dir, env: { NODE_OPTIONS: `--require=${stub}` } });
      assert.equal(res.status, 1);
      assert.match(res.stderr, says);
      assert.equal(fs.existsSync(path.join(dir, 'atris')), false);
    }
  } finally {
    cleanupTempDir(dir);
  }
});

test('init stops on a mistyped flag or a folder name before writing anything', () => {
  const dir = makeTempDir();
  try {
    for (const word of ['--minmal', 'my-app']) {
      const result = runInit([word], { cwd: dir });
      assert.equal(result.status, 2, result.stdout);
      assert.match(result.stderr, /Nothing was changed/);
      assert.deepEqual(fs.readdirSync(dir).filter((name) => name !== '.atris'), []);
    }
  } finally {
    cleanupTempDir(dir);
  }
});

test('init -y exits without hanging and skips context gatherer', () => {
  const dir = makeTempDir();
  try {
    const res = runInit(['-y'], { cwd: dir });
    assert.equal(res.status, 0, `stdout:\n${res.stdout}\nstderr:\n${res.stderr}`);
    assert.doesNotMatch(res.stdout, /context gatherer skipped/);
    assert.match(res.stdout, /^next: atris /m);
    assert.doesNotMatch(res.stdout, /What do you want to build|BOOTSTRAP REQUIRED|generate a complete `atris\/MAP\.md`/);
    assert.ok(fs.existsSync(path.join(dir, 'atris', 'atris.md')));
  } finally {
    cleanupTempDir(dir);
  }
});

test('init with piped stdin exits without hanging', () => {
  const dir = makeTempDir();
  try {
    const res = runInit([], { cwd: dir, input: '' });
    assert.equal(res.status, 0, `stdout:\n${res.stdout}\nstderr:\n${res.stderr}`);
    assert.doesNotMatch(res.stdout, /context gatherer skipped/);
    assert.match(res.stdout, /^next: atris /m);
    assert.doesNotMatch(res.stdout, /What do you want to build|BOOTSTRAP REQUIRED|generate a complete `atris\/MAP\.md`/);
    assert.ok(fs.existsSync(path.join(dir, 'atris', 'atris.md')));
  } finally {
    cleanupTempDir(dir);
  }
});

test('init with ATRIS_NO_INTERACTIVE skips context gatherer', () => {
  const dir = makeTempDir();
  try {
    const res = runInit([], { cwd: dir, env: { ATRIS_NO_INTERACTIVE: '1' } });
    assert.equal(res.status, 0, `stdout:\n${res.stdout}\nstderr:\n${res.stderr}`);
    assert.doesNotMatch(res.stdout, /context gatherer skipped/);
    assert.match(res.stdout, /^next: atris /m);
    assert.doesNotMatch(res.stdout, /What do you want to build|BOOTSTRAP REQUIRED|generate a complete `atris\/MAP\.md`/);
  } finally {
    cleanupTempDir(dir);
  }
});

test('init keeps default output grouped and restores file details with --verbose', () => {
  const quietDir = makeTempDir();
  const verboseDir = makeTempDir();
  try {
    const quiet = runInit(['--yes'], { cwd: quietDir });
    assert.equal(quiet.status, 0, `stdout:\n${quiet.stdout}\nstderr:\n${quiet.stderr}`);
    assert.doesNotMatch(quiet.stdout, /CONTEXT LOADED/);
    assert.doesNotMatch(quiet.stdout, /✓ Copied skill:|\.claude\/skills\//);
    assert.match(quiet.stdout, /workspace files ready \(\d+\)/);
    assert.match(quiet.stdout, /team members ready \(6\)/);
    assert.match(quiet.stdout, /^add more members any time: atris member create <name>$/m);
    assert.match(quiet.stdout, /set up for your coding tools \(\d+\)/);
    assert.match(quiet.stdout, /skills installed \(\d+\)/);

    const verbose = runInit(['--yes', '--verbose'], { cwd: verboseDir });
    assert.equal(verbose.status, 0, `stdout:\n${verbose.stdout}\nstderr:\n${verbose.stderr}`);
    assert.match(verbose.stdout, /✓ Created GETTING_STARTED\.md/);
    assert.match(verbose.stdout, /✓ Copied skill:/);
    assert.match(verbose.stdout, /^next: atris /m);
    assert.doesNotMatch(verbose.stdout, /What do you want to build/);
  } finally {
    cleanupTempDir(quietDir);
    cleanupTempDir(verboseDir);
  }
});

test('fresh init creates the six-member starter team with a safe customer lead', () => {
  const dir = makeTempDir();
  try {
    const res = runInit(['--yes'], { cwd: dir });
    assert.equal(res.status, 0, `stdout:\n${res.stdout}\nstderr:\n${res.stderr}`);
    assert.deepEqual(listTeamMembers(dir), STARTER_MEMBERS);
    for (const name of STARTER_MEMBERS) {
      const memberDir = path.join(dir, 'atris', 'team', name);
      for (const fileName of ['MEMBER.md', 'SOUL.md', 'MISSION.md', 'goals.json', 'goals.md']) {
        assert.ok(fs.existsSync(path.join(memberDir, fileName)), `${name}/${fileName} should exist`);
      }
      // The cards double as this repo's own team, so nothing about its code may travel.
      for (const file of ['MEMBER.md', 'START_HERE.md'].map((f) => path.join(memberDir, f)).filter(fs.existsSync)) {
        assert.doesNotMatch(fs.readFileSync(file, 'utf8'), /commands\/|bin\/atris\.js/, file);
      }
      for (const dirName of ['skills', 'tools', 'context', 'logs']) {
        assert.ok(fs.statSync(path.join(memberDir, dirName)).isDirectory(), `${name}/${dirName}/ should exist`);
      }
      assert.ok(fs.readdirSync(path.join(memberDir, 'logs')).some(file => file.endsWith('.md')));
    }
    assert.ok(fs.existsSync(path.join(dir, 'atris', 'team', '_template', 'MEMBER.md')));
    assert.ok(fs.existsSync(path.join(dir, 'atris', 'team', '_template', 'SOUL.md')));
    assert.ok(fs.existsSync(path.join(dir, 'atris', 'policies', 'ANTISLOP.md')));
    const customerLeadDir = path.join(dir, 'atris', 'team', 'customer-lead');
    assert.ok(fs.existsSync(path.join(customerLeadDir, 'SOUL.md')));
    assert.ok(fs.existsSync(path.join(customerLeadDir, 'START_HERE.md')));
    assert.ok(fs.existsSync(path.join(customerLeadDir, 'skills', 'customer-commitments', 'SKILL.md')));
    assert.ok(fs.statSync(path.join(customerLeadDir, 'tools')).isDirectory());
    assert.ok(fs.statSync(path.join(customerLeadDir, 'context')).isDirectory());
    assert.match(fs.readFileSync(path.join(customerLeadDir, 'MEMBER.md'), 'utf8'), /can-send: false/);
  } finally {
    cleanupTempDir(dir);
  }
});

test('init tells a Python project true things about itself and keeps a written map', (t) => {
  const dir = makeTempDir();
  t.after(() => cleanupTempDir(dir));
  for (const [rel, text] of [['pyproject.toml', '[project]\nname = "signer"\n'], ['README.md', '# signer\n'],
    ['src/signer/__init__.py', 'from .core import sign\n'], ['src/signer/core.py', '\ndef sign(value):\n    return value\n'],
    ['tests/test_core.py', 'def test_sign():\n    assert True\n']]) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), text);
  }
  const facts = /this project: 5 files, code in Python\. start reading at src\/signer\/__init__\.py\. run the tests with pytest\./;
  assert.match(runInit(['--yes'], { cwd: dir }).stdout, facts);
  for (const command of ['status', 'now', 'recap', 'plan', 'activate']) assert.match(runCli([command], { cwd: dir, env: { ATRIS_AGENT_PROOF_ONLY: '0' } }).stdout, facts, command);
  const mapFile = path.join(dir, 'atris', 'MAP.md');
  for (const line of ['- `src/signer/core.py:2` `sign`', '- run the tests: `pytest`']) assert.ok(fs.readFileSync(mapFile, 'utf8').includes(line), line);
  assert.match(runCli(['verify'], { cwd: dir }).stdout, /MAP\.md: Valid/);
  const ref = /atris task claim (\S+)/.exec(runCli([], { cwd: dir }).stdout)[1];
  runCli(['task', 'claim', ref, '--as', 'dev'], { cwd: dir });
  assert.match(runCli([], { cwd: dir }).stdout, /--verify "atris verify artifact atris\/MAP\.md/);
  assert.match(runCli(['verify', 'artifact', 'atris/MAP.md', '--min-lines', '3'], { cwd: dir }).stdout, /still the starter map/);
  const written = '# MAP.md\n\n> Generated by your AI agent after reading atris.md\n\n- `src/signer/core.py:2` signs a value\n';
  fs.writeFileSync(mapFile, written);
  runInit(['--yes', '--minimal'], { cwd: dir });
  assert.equal(fs.readFileSync(mapFile, 'utf8'), written);
});

test('init twice leaves one Project Context section per member card', (t) => {
  const dir = makeTempDir();
  t.after(() => cleanupTempDir(dir));
  const card = (m) => path.join(dir, 'atris', 'team', m, 'MEMBER.md');
  fs.writeFileSync(path.join(dir, 'package.json'), '{}');
  const [first, second] = [1, 2].map(() => runInit(['--yes', '--verbose'], { cwd: dir }));
  assert.match(first.stdout, /Injected project patterns/);
  assert.doesNotMatch(second.stdout, /Injected project patterns/);
  for (const m of ['executor', 'navigator', 'validator']) {
    assert.equal(fs.readFileSync(card(m), 'utf8').match(/^## Project Context$/gm).length, 1, m);
  }
  const updates = [1, 2].map(() => runCli(['update', '--yes'], { cwd: dir }));
  assert.doesNotMatch(updates[0].stdout, /Kept team/);
  assert.match(updates[1].stdout, /Already up to date/);
  const skill = path.join('atris', 'skills', 'atris', 'SKILL.md');
  assert.equal(fs.readFileSync(path.join(dir, skill), 'utf8'), fs.readFileSync(path.resolve(__dirname, '..', skill), 'utf8'));
});

test('notes and plain requests from a subfolder reach the project, a nested repo stays its own', (t) => {
  const dir = makeTempDir();
  t.after(() => cleanupTempDir(dir));
  const [sub, nested] = ['src', 'vendor'].map((name) => path.join(dir, name));
  for (const folder of [dir, sub, nested]) fs.mkdirSync(folder, { recursive: true });
  for (const cwd of [dir, nested]) spawnSync('git', ['init', '-q'], { cwd });
  runInit(['--yes'], { cwd: dir });
  assert.match(runCli(['log', 'a subfolder note'], { cwd: sub }).stdout, /captured I1/);
  assert.match(runCli(['make the export faster'], { cwd: sub }).stdout, /saved to your inbox: make the export faster/);
  runCli(['log', 'a nested note'], { cwd: nested });
  const digest = runCli(['logs'], { cwd: dir }).stdout;
  for (const kept of ['a subfolder note', 'make the export faster']) assert.ok(digest.includes(kept), digest);
  assert.doesNotMatch(digest, /nested note/);
  assert.equal(fs.existsSync(path.join(sub, 'atris')), false);
});

test('force init and update preserve extra members in an existing workspace', () => {
  const dir = makeTempDir();
  try {
    const init = runInit(['--yes'], { cwd: dir });
    assert.equal(init.status, 0, `stdout:\n${init.stdout}\nstderr:\n${init.stderr}`);

    const extraMemberDir = path.join(dir, 'atris', 'team', 'customer-guide');
    const extraMemberFile = path.join(extraMemberDir, 'MEMBER.md');
    fs.mkdirSync(extraMemberDir, { recursive: true });
    fs.writeFileSync(extraMemberFile, '# Customer Guide\n', 'utf8');

    const forcedInit = runInit(['--yes', '--force'], { cwd: dir });
    assert.equal(forcedInit.status, 0, `stdout:\n${forcedInit.stdout}\nstderr:\n${forcedInit.stderr}`);
    assert.equal(fs.readFileSync(extraMemberFile, 'utf8'), '# Customer Guide\n');

    const update = runCli(['update', '--yes'], { cwd: dir });
    assert.equal(update.status, 0, `stdout:\n${update.stdout}\nstderr:\n${update.stderr}`);
    assert.equal(fs.readFileSync(extraMemberFile, 'utf8'), '# Customer Guide\n');
  } finally {
    cleanupTempDir(dir);
  }
});

test('init --minimal writes lessons.md and does not create INTUITION.md', () => {
  const dir = makeTempDir();
  try {
    const existing = path.join(dir, 'atris', 'INTUITION.md');
    fs.mkdirSync(path.dirname(existing), { recursive: true });
    fs.writeFileSync(existing, '# keep me\n', 'utf8');
    const res = runInit(['--minimal', '--yes'], { cwd: dir });
    assert.equal(res.status, 0, `stdout:\n${res.stdout}\nstderr:\n${res.stderr}`);
    assert.ok(fs.existsSync(path.join(dir, 'atris', 'lessons.md')));
    assert.equal(fs.readFileSync(existing, 'utf8'), '# keep me\n');
  } finally {
    cleanupTempDir(dir);
  }
});

test('init --minimal on a fresh folder does not write INTUITION.md', () => {
  const dir = makeTempDir();
  try {
    const res = runInit(['--minimal', '--yes'], { cwd: dir });
    assert.equal(res.status, 0, `stdout:\n${res.stdout}\nstderr:\n${res.stderr}`);
    assert.ok(fs.existsSync(path.join(dir, 'atris', 'lessons.md')));
    assert.equal(fs.existsSync(path.join(dir, 'atris', 'INTUITION.md')), false);
  } finally {
    cleanupTempDir(dir);
  }
});

test('first-use command after init talks like first-minute instead of MAP homework', () => {
  const dir = makeTempDir();
  try {
    const init = runInit(['--yes'], { cwd: dir });
    assert.equal(init.status, 0, `stdout:\n${init.stdout}\nstderr:\n${init.stderr}`);

    const minute = runCli([], { cwd: dir });
    const res = runCli(['help me choose the first useful step for this project'], { cwd: dir });
    assert.equal(minute.status, 0, `stdout:\n${minute.stdout}\nstderr:\n${minute.stderr}`);
    assert.equal(res.status, 0, `stdout:\n${res.stdout}\nstderr:\n${res.stderr}`);
    assert.match(res.stdout, /map this folder so agents can find things/);
    assert.match(res.stdout, /ready to start|you are working on/);
    assert.match(res.stdout, /^next: atris task (claim|ready) /m);
    assert.equal(
      (res.stdout.match(/^next: (.+)$/m) || [])[1],
      (minute.stdout.match(/^next: (.+)$/m) || [])[1]
    );
    assert.doesNotMatch(res.stdout, /First useful step: help me choose/);
    assert.doesNotMatch(res.stdout, /next setup: open atris\/MAP\.md/);
    assert.doesNotMatch(res.stdout, /^Mission: atris mission start/m);
    assert.doesNotMatch(res.stdout, /BOOTSTRAP REQUIRED|generate a complete `atris\/MAP\.md`/);
  } finally {
    cleanupTempDir(dir);
  }
});
