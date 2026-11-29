const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { doctorCommand } = require('../commands/doctor');

const ENV_VARS = [
  'HOME',
  'ATRIS_TOKEN',
  'ATRIS_PROFILE',
  'ATRIS_AGENT_TOKEN_FILE',
  'ATRIS_CLIENT_ID',
  'ATRIS_CLIENT_SECRET',
  'ATRIS_TEST_REAL_HOME',
  'ATRIS_TEST_STATE_DIR',
];

function makeTempDir(t, prefix) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

// Point HOME at a throwaway dir and strip ATRIS_* env so auth lookups can
// never touch the machine's real credentials, no matter what env the file
// is run under.
function isolateEnv(t, home) {
  const saved = {};
  for (const name of ENV_VARS) {
    saved[name] = {
      had: Object.prototype.hasOwnProperty.call(process.env, name),
      value: process.env[name],
    };
  }
  for (const name of ENV_VARS) delete process.env[name];
  process.env.HOME = home;
  t.after(() => {
    for (const name of ENV_VARS) {
      if (saved[name].had) process.env[name] = saved[name].value;
      else delete process.env[name];
    }
  });
}

function captureLog(t) {
  const lines = [];
  const orig = console.log;
  console.log = (...args) => lines.push(args.join(' '));
  t.after(() => { console.log = orig; });
  return lines;
}

// A fake atris install: package.json plus the public bin shim and entry,
// all inside the temp dir so nothing reads the real repo.
function makePackageRoot(t, root) {
  const pkg = path.join(root, 'pkg');
  fs.mkdirSync(path.join(pkg, 'bin'), { recursive: true });
  fs.writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ version: '9.9.9' }));
  fs.writeFileSync(path.join(pkg, 'bin', 'atris'), '#!/bin/sh\nexec node bin/atris.js\n');
  fs.writeFileSync(path.join(pkg, 'bin', 'atris.js'), '// entry\n');
  return pkg;
}

// A fake workspace: atris/atris.md marker so detectWorkspaceRoot stops here,
// optional team members, optional .git dir.
function makeWorkspace(t, root, { members = [], git = false } = {}) {
  const ws = path.join(root, 'ws');
  fs.mkdirSync(path.join(ws, 'atris'), { recursive: true });
  fs.writeFileSync(path.join(ws, 'atris', 'atris.md'), '# atris\n');
  for (const name of members) {
    const dir = path.join(ws, 'atris', 'team', name);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'MEMBER.md'), `# ${name}\n`);
  }
  if (git) fs.mkdirSync(path.join(ws, '.git'));
  return ws;
}

function fixture(t) {
  const root = makeTempDir(t, 'atris-doctor-test-');
  isolateEnv(t, path.join(root, 'home'));
  fs.mkdirSync(path.join(root, 'home'), { recursive: true });
  return {
    packageRoot: makePackageRoot(t, root),
    root,
  };
}

test('doctorCommand --json reports a ready setup and exits 0', (t) => {
  const { packageRoot, root } = fixture(t);
  const ws = makeWorkspace(t, root, { members: ['alice', 'bob'], git: true });
  const nested = path.join(ws, 'nested', 'deep');
  fs.mkdirSync(nested, { recursive: true });
  const lines = captureLog(t);

  const code = doctorCommand(['--json'], {
    packageRoot,
    cwd: nested,
    nodeVersion: 'v22.5.1',
    binInstalled: (bin) => bin === 'git' || bin === 'claude',
  });

  assert.equal(code, 0);
  const payload = JSON.parse(lines.join('\n'));
  assert.equal(payload.ok, true);
  assert.equal(payload.action, 'doctor');
  assert.equal(payload.version, '9.9.9');
  assert.equal(payload.version_line, 'atris v9.9.9');
  assert.equal(payload.node.version, 'v22.5.1');
  assert.equal(payload.node.major, 22);
  assert.equal(payload.task_support, true);
  assert.equal(payload.cli_runnable, true);
  assert.equal(payload.bin.shim, true);
  assert.equal(payload.auth.signed_in, false);
  assert.equal(payload.workspace_root, path.resolve(ws));
  assert.equal(payload.warnings.length, 0);
  assert.equal(payload.members.ready, true);
  assert.deepEqual(payload.members.member_names, ['alice', 'bob']);
  assert.equal(payload.members.git_installed, true);
  assert.equal(payload.members.git_repo, true);
  assert.deepEqual(payload.members.tools, ['claude']);
  assert.equal(payload.members.next, null);
});

test('doctorCommand renders human output with member next step', (t) => {
  const { packageRoot, root } = fixture(t);
  const ws = makeWorkspace(t, root, { members: ['alice'], git: false });
  const lines = captureLog(t);

  const code = doctorCommand([], {
    packageRoot,
    cwd: ws,
    nodeVersion: 'v22.0.0',
    binInstalled: (bin) => bin === 'git',
  });

  assert.equal(code, 0);
  const out = lines.join('\n');
  assert.match(out, /atris doctor/);
  assert.match(out, /atris\s+v9\.9\.9/);
  assert.match(out, /node\s+v22\.0\.0 \(new enough/);
  assert.match(out, /signed in\s+no/);
  assert.match(out, /things need fixing/);
  assert.match(out, /team\s+1 member\b/);
  assert.match(out, /git\s+installed; this folder has no git history/);
  assert.match(out, /fix: atris login/);
});

test('doctorCommand exits 1 when node is below task-support floor', (t) => {
  const { packageRoot, root } = fixture(t);
  const ws = makeWorkspace(t, root, { members: ['alice'], git: true });
  const lines = captureLog(t);

  const code = doctorCommand([], {
    packageRoot,
    cwd: ws,
    nodeVersion: 'v18.19.0',
    binInstalled: () => true,
  });

  assert.equal(code, 1);
  const out = lines.join('\n');
  assert.match(out, /node\s+v18\.19\.0/);
  assert.match(out, /too old/);
  assert.match(out, /fix: install node 22 or newer/);
});

test('doctorCommand reports empty workspace with no team as not ready', (t) => {
  const { packageRoot, root } = fixture(t);
  const bare = path.join(root, 'bare');
  fs.mkdirSync(path.join(bare, 'atris'), { recursive: true });
  fs.writeFileSync(path.join(bare, 'atris', 'atris.md'), '# atris\n');
  const lines = captureLog(t);

  const code = doctorCommand(['--json'], {
    packageRoot,
    cwd: bare,
    nodeVersion: 'v22.5.1',
    binInstalled: () => false,
  });

  assert.equal(code, 0);
  const payload = JSON.parse(lines.join('\n'));
  assert.equal(payload.workspace_root, path.resolve(bare));
  assert.equal(payload.members.ready, false);
  assert.equal(payload.members.members, 0);
  assert.deepEqual(payload.members.member_names, []);
  assert.deepEqual(payload.members.tools, []);
  assert.equal(payload.members.built_in_tool, false);
  assert.equal(payload.members.next, 'run atris init to add a team to this folder.');
});

test('doctorCommand prints usage and exits 0 on --help', (t) => {
  fixture(t);
  const lines = captureLog(t);

  const code = doctorCommand(['--help']);

  assert.equal(code, 0);
  assert.match(lines.join('\n'), /Usage: atris doctor \[--live\] \[--json\]/);
});

test('doctorCommand warns read-only when exported member copies drift behind MEMBER.md', (t) => {
  const { exportMembers } = require('../lib/member-export');
  const { packageRoot, root } = fixture(t);
  const ws = makeWorkspace(t, root, { members: ['alice'], git: true });
  const memberFile = path.join(ws, 'atris', 'team', 'alice', 'MEMBER.md');
  fs.writeFileSync(memberFile, '---\nrole: builder\ndescription: Builds things\n---\nOriginal rules.\n');

  // Initial export -> clean doctor with zero stale exports.
  exportMembers(ws);
  const cleanLines = captureLog(t);
  assert.equal(doctorCommand(['--json'], {
    packageRoot,
    cwd: ws,
    nodeVersion: 'v22.5.1',
    binInstalled: (bin) => bin === 'git' || bin === 'claude',
  }), 0);
  const cleanPayload = JSON.parse(cleanLines.join('\n'));
  assert.deepEqual(cleanPayload.members.stale_exports, []);
  assert.equal(cleanPayload.warnings.length, 0);

  // Edit MEMBER.md without re-exporting -> doctor flags stale copies without touching disk.
  const beforeCopy = fs.readFileSync(path.join(ws, '.claude', 'agents', 'alice.md'), 'utf8');
  fs.writeFileSync(memberFile, '---\nrole: builder\ndescription: Builds things\n---\nUpdated rules.\n');

  const driftLines = captureLog(t);
  assert.equal(doctorCommand(['--json'], {
    packageRoot,
    cwd: ws,
    nodeVersion: 'v22.5.1',
    binInstalled: (bin) => bin === 'git' || bin === 'claude',
  }), 0);
  const driftPayload = JSON.parse(driftLines.join('\n'));
  assert.ok(driftPayload.members.stale_exports.includes(path.join('.claude', 'agents', 'alice.md')));
  assert.ok(driftPayload.warnings.some((w) => w.includes('saved member copies are behind source') && w.includes('atris member export')));
  assert.equal(fs.readFileSync(path.join(ws, '.claude', 'agents', 'alice.md'), 'utf8'), beforeCopy);
});
