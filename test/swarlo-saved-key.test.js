'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { spawn } = require('child_process');

const BIN = path.join(__dirname, '..', 'bin', 'atris.js');

async function hub(t) {
  const seen = [];
  const server = http.createServer((req, res) => {
    seen.push(req.headers.authorization || '');
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(req.url === '/api/register' ? { api_key: 'new-key', member_id: 'cli' } : {}));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  return { url: `http://127.0.0.1:${server.address().port}`, seen };
}

async function setup(t, target, state) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'swarlo-key-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, 'home');
  const project = path.join(root, 'project');
  fs.mkdirSync(path.join(home, '.swarlo'), { recursive: true });
  fs.mkdirSync(path.join(project, '.swarlo'), { recursive: true });
  fs.writeFileSync(path.join(project, '.swarlo', 'config.json'), JSON.stringify({ server: target.url, hub: 'atris' }));
  fs.writeFileSync(path.join(home, '.swarlo', 'fleet-state.json'), JSON.stringify({ api_key: 'saved-key', hub_id: 'atris', member_id: 'me', ...state }));
  const env = { ...process.env, HOME: home, ATRIS_SKIP_UPDATE_CHECK: '1' };
  for (const key of ['SWARLO_SERVER', 'SWARLO_HUB', 'SWARLO_TOKEN', 'SWARLO_API_KEY']) delete env[key];
  const child = spawn(process.execPath, [BIN, 'fleet', 'members', '--global'], { cwd: project, env, stdio: 'ignore' });
  await new Promise((resolve) => child.on('close', resolve));
  return home;
}

test('a saved hub key is sent only to the hub that issued it', async (t) => {
  const other = await hub(t);
  await setup(t, other, { hub_url: 'http://localhost:8090' });
  assert.ok(other.seen.length > 0);
  assert.equal(other.seen.includes('Bearer saved-key'), false);

  const own = await hub(t);
  await setup(t, own, { hub_url: own.url });
  assert.ok(own.seen.includes('Bearer saved-key'));
});

test('swarm lookups follow the same rule, and a key with no saved address stays on this computer', (t) => {
  const { loadSponsorKey } = require('../lib/swarm');
  const { findTokenFor } = require('../lib/swarm-comms');
  const { savedFleetKey } = require('../lib/swarlo-members');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'swarlo-key-home-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  fs.mkdirSync(path.join(home, '.swarlo'));
  fs.writeFileSync(path.join(home, '.swarlo', 'fleet-state.json'), JSON.stringify({ api_key: 'saved-key', hub_id: 'atris', hub_url: 'http://localhost:8090' }));
  assert.notEqual(loadSponsorKey('atris', home, { server: 'https://hub.example' }), 'saved-key');
  assert.equal(loadSponsorKey('atris', home, { server: 'http://localhost:8090/' }), 'saved-key');
  assert.notEqual(findTokenFor('builder', { server: 'https://hub.example', hub: 'atris', home }), 'saved-key');
  assert.equal(findTokenFor('builder', { server: 'http://localhost:8090', hub: 'atris', home }), 'saved-key');
  const old = { api_key: 'saved-key', hub_id: 'atris' };
  assert.equal(savedFleetKey(old, { server: 'https://hub.example', hub: 'atris' }), '');
  assert.equal(savedFleetKey(old, { server: 'http://localhost:8090', hub: 'atris' }), 'saved-key');
});

test('the saved hub key file is readable only by its owner', { skip: process.platform === 'win32' }, async (t) => {
  const other = await hub(t);
  const home = await setup(t, other, { hub_url: 'http://localhost:8090' });
  assert.equal(fs.statSync(path.join(home, '.swarlo', 'fleet-state.json')).mode & 0o077, 0);
});
