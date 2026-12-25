const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { spawnSync } = require('child_process');

const AUTH = path.join(__dirname, '..', 'utils', 'auth.js');

function ask(secret) {
  const script = `require(${JSON.stringify(AUTH)}).promptUser('API token: ', ${secret ? '{ secret: true }' : '{}'}).then((a) => process.stderr.write('got:' + a))`;
  return spawnSync(process.execPath, ['-e', script], { input: 'tok_live_abc123\n', encoding: 'utf8' });
}

test('a secret prompt never prints the piped answer back', () => {
  const r = ask(true);
  assert.equal(r.stderr, 'got:tok_live_abc123');
  assert.match(r.stdout, /API token: /);
  assert.doesNotMatch(r.stdout, /tok_live_abc123/);
});

test('an ordinary prompt still echoes the piped answer', () => {
  const r = ask(false);
  assert.match(r.stdout, /tok_live_abc123/);
});

test('leaving a prompt with Ctrl+D says so and fails', () => {
  const script = `process.stdin.isTTY = true; require(${JSON.stringify(AUTH)}).promptUser('Pick: ')`;
  const r = spawnSync(process.execPath, ['-e', script], { input: '', encoding: 'utf8' });
  assert.equal(r.status, 130);
  assert.match(r.stdout, /Pick: \nCancelled\.\n$/);
});

test('a wrong token pasted at login is never saved', () => {
  const script = `const answers = ['2', 'garbage'];
    require('./utils/auth').promptUser = async () => answers.shift();
    require('./utils/auth').saveCredentials = () => console.log('SAVED');
    require('./utils/api').apiRequestJson = async () => ({ ok: false, status: 401 });
    process.stdin.isTTY = true;
    require('./commands/auth').loginAtris({ force: true });`;
  const r = spawnSync(process.execPath, ['-e', script], { cwd: path.dirname(__dirname), env: { PATH: process.env.PATH, HOME: require('os').tmpdir() }, encoding: 'utf8' });
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.doesNotMatch(r.stdout, /SAVED/);
  assert.match(r.stderr, /Nothing was saved/);
});

test('site deploy refuses plain http to another machine before any request', async () => {
  const { run } = require('../commands/site-deploy');
  const fs = require('fs');
  const os = require('os');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-https-'));
  fs.writeFileSync(path.join(dir, 'index.html'), 'hello');
  const calls = [];
  const errors = [];
  try {
    for (const base of ['http://api.example.com', 'http://10.0.0.5:8080']) {
      const code = await run([dir, '--name', 'plain-http', '--api-base', base, '--yes'], {
        loadCredentials: () => ({ token: 'user-token' }),
        fetch: async (url) => { calls.push(url); throw new Error('should not send'); },
        request: async (url) => { calls.push(url); throw new Error('should not send'); },
        log: () => {},
        error: (line) => errors.push(line),
      });
      assert.equal(code, 2);
    }
    assert.deepEqual(calls, []);
    assert.equal(errors.length, 2);
    assert.ok(errors.every((line) => /https/.test(line)));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
