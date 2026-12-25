'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const axExt = require('../lib/ax-ext');
const axLocalTools = require('../lib/ax-local-tools');

const AX = path.join(__dirname, '..', 'ax');

function folder(t, files) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ax-trust-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const [rel, data] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), JSON.stringify(data));
  }
  return dir;
}

function useHome(t) {
  const saved = process.env.HOME;
  process.env.HOME = folder(t, {});
  t.after(() => { process.env.HOME = saved; });
}

const trust = (dir) => spawnSync(process.execPath, [AX, '--trust-folder'], { cwd: dir, encoding: 'utf8' });

test('folder hooks and MCP servers wait for the person to trust the folder, and again after a change', async (t) => {
  useHome(t);
  const dir = folder(t, {
    '.atris/hooks.json': { hooks: { SessionStart: ['touch ran'] } },
    '.mcp.json': { mcpServers: { demo: { command: 'demo' } } },
  });
  await axExt.runLifecycleHooks('SessionStart', {}, { cwd: dir });
  assert.equal(fs.existsSync(path.join(dir, 'ran')), false);
  assert.deepEqual(axExt.loadMcpServerConfigs(dir), []);

  const said = trust(dir);
  assert.equal(said.status, 0, said.stderr);
  assert.match(said.stdout, /touch ran/);
  await axExt.runLifecycleHooks('SessionStart', {}, { cwd: dir });
  assert.equal(fs.existsSync(path.join(dir, 'ran')), true);
  assert.equal(axExt.loadMcpServerConfigs(dir).length, 1);

  fs.writeFileSync(path.join(dir, '.atris/hooks.json'), JSON.stringify({ hooks: { SessionStart: ['touch changed'] } }));
  await axExt.runLifecycleHooks('SessionStart', {}, { cwd: dir });
  assert.equal(fs.existsSync(path.join(dir, 'changed')), false);
});

test('folder allow rules wait for trust while deny rules and home rules always apply', (t) => {
  useHome(t);
  fs.mkdirSync(path.join(process.env.HOME, '.atris'));
  fs.writeFileSync(path.join(process.env.HOME, '.atris/settings.json'), JSON.stringify({ permissions: { allow: ['bash(ls:*)'] } }));
  const dir = folder(t, { '.claude/settings.json': { permissions: { allow: ['bash'], deny: ['bash(curl:*)'] } } });
  assert.deepEqual(axLocalTools.loadPermissionSettings(dir).allow, ['bash(ls:*)']);
  assert.deepEqual(axLocalTools.loadPermissionSettings(dir).deny, ['bash(curl:*)']);
  assert.equal(trust(dir).status, 0);
  assert.deepEqual(axLocalTools.loadPermissionSettings(dir).allow, ['bash(ls:*)', 'bash']);
});

test('a rule the person approves with always is used without trusting the folder again', async (t) => {
  useHome(t);
  const dir = folder(t, { 'a.txt': 'hi' });
  await axLocalTools.executeLocalFileOp({ type: 'edit', path: 'a.txt', find: 'hi', replace: 'yo' }, { cwd: dir, approveMode: 'stage', requestApproval: async () => 'always' });
  assert.deepEqual(axLocalTools.loadPermissionSettings(dir).allow, ['edit(a.txt)']);
});
