'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { spawn, spawnSync } = require('child_process');

const noCurl = spawnSync('curl', ['--version']).error;

test('the hub key reaches the hub and is not on the curl command line', { skip: noCurl || process.platform === 'win32' }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-key-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const curl = spawnSync('sh', ['-c', 'command -v curl'], { encoding: 'utf8' }).stdout.trim();
  fs.writeFileSync(path.join(dir, 'curl'), `#!/bin/sh\necho "$@" > '${dir}/args'\nexec '${curl}' "$@"\n`, { mode: 0o755 });
  let seen = null;
  const server = http.createServer((req, res) => { seen = req.headers.authorization; req.resume(); res.end('{}'); });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const script = `const r = require(${JSON.stringify(path.join(__dirname, '../lib/self-drive'))}).postBlockerToFleet({ task: { id: 't1' }, stopReason: 'x', mission: {} }); process.exit(r.posted ? 0 : 1)`;
  const child = spawn(process.execPath, ['-e', script], {
    env: { ...process.env, PATH: `${dir}${path.delimiter}${process.env.PATH}`, NO_PROXY: '127.0.0.1', SWARLO_TOKEN: 'hub-key-value', SWARLO_HUB_URL: `http://127.0.0.1:${server.address().port}` },
  });
  assert.equal(await new Promise((resolve) => child.on('close', resolve)), 0);
  assert.equal(seen, 'Bearer hub-key-value');
  assert.doesNotMatch(fs.readFileSync(path.join(dir, 'args'), 'utf8'), /hub-key-value/);
});
