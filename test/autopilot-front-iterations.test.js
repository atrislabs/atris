'use strict';

// The improve fallback (and older automation) spawns
// `atris autopilot --auto --iterations=1` and means exactly one leg.
// The front loop must honor that cap instead of running unbounded.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { spawn, execFileSync } = require('node:child_process');

const { legPlan, maxLegsFlag } = require('../commands/autopilot-front');

test('maxLegsFlag parses --iterations=N and --iterations N', () => {
  assert.equal(maxLegsFlag(['--auto', '--iterations=1']), 1);
  assert.equal(maxLegsFlag(['--iterations', '3']), 3);
  assert.equal(maxLegsFlag(['--auto']), null);
  assert.equal(maxLegsFlag(['--iterations=0']), null);
  assert.equal(maxLegsFlag(['--iterations=junk']), null);
});

test('autopilot member leg drives unchecked work', async (t) => {
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-autopilot-member-'));
  const root = path.join(sandbox, 'project');
  t.after(() => fs.rmSync(sandbox, { recursive: true, force: true }));
  const memberDir = path.join(root, 'atris', 'team', 'demo');
  fs.mkdirSync(memberDir, { recursive: true });
  fs.writeFileSync(path.join(memberDir, 'MEMBER.md'), '---\nname: demo\n---\n');
  assert.deepEqual(legPlan(root, 60, 'claude').args, ['member', 'run', 'demo', '--engine', 'claude', '--minutes', '5']);
  // The member can look for a second model. Never discover the host's
  // reviewer or inherit its account, even when a login shell resets PATH.
  const bin = path.join(sandbox, 'bin');
  fs.mkdirSync(bin);
  require('./helpers/fixture-shell')(bin);
  fs.symlinkSync(process.execPath, path.join(bin, 'node'));
  const git = execFileSync('/bin/sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
  fs.symlinkSync(git, path.join(bin, 'git'));
  const env = { HOME: sandbox, TMPDIR: sandbox, PATH: bin, GIT_CONFIG_NOSYSTEM: '1' };
  execFileSync(git, ['init', '-q'], { cwd: root, env });
  execFileSync(git, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
    'commit', '-qm', 'fixture', '--allow-empty'], { cwd: root, env });
  let turns = 0;
  const server = http.createServer((req, res) => {
    if (req.url !== '/api/atris2/turn') { res.writeHead(404); res.end(); return; }
    turns++;
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.end('data: {"type":"result","result":"finished bounded work"}\n\n');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const { port } = server.address();
  const cli = path.resolve(__dirname, '..', 'bin', 'atris.js');
  const child = spawn(process.execPath, [cli, 'autopilot', '--yes', '--once', '--leg-wall', '60'], {
    cwd: root,
    env: { ...env,
      ATRIS_SKIP_UPDATE_CHECK: '1', ATRIS_TOKEN: 'test-token',
      ATRIS_API_URL: `http://127.0.0.1:${port}/api` },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.on('data', (chunk) => { output += chunk; });
  child.stderr.on('data', (chunk) => { output += chunk; });
  const timeout = setTimeout(() => child.kill('SIGKILL'), 30000);
  const status = await new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('close', resolve);
  });
  clearTimeout(timeout);
  assert.equal(status, 0, output);
  assert.ok(turns > 0, 'the member must use the local turn server. ' + output);
  assert.match(output, /member demo chooses useful work/);
  assert.match(output, /\[mission run\]/);
  assert.doesNotMatch(output, /created, not started/);
  const checkout = output.match(/^worktree: (.+)$/m)?.[1] || root;
  assert.ok(fs.realpathSync(checkout).startsWith(fs.realpathSync(sandbox) + path.sep));
  const rows = fs.readFileSync(path.join(checkout, '.atris', 'state', 'missions.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  assert.ok(rows.some((row) => row.mission?.last_tick_status === 'ran' || row.last_tick_status === 'ran'));
});
