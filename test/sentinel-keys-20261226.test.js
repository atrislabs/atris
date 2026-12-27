'use strict';

// Real keys that an agent writes into a file, each beside a line that only
// looks like one. The keys are made here and open nothing.

const test = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const { execFileSync } = require('node:child_process');
const guard = require('../lib/sentinel-guard');
const { keyIn } = require('../lib/sentinel-secret-shapes');

const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'keys-')));
const app = path.join(home, 'app');
fs.mkdirSync(app);
test.after(() => fs.rmSync(home, { recursive: true, force: true }));
const env = { HOME: home, PATH: process.env.PATH };
const key = (n, seed = 'a') => crypto.createHash('sha512').update(seed).digest('base64').replace(/[+/=]/g, '').slice(0, n);
const base64 = (text) => Buffer.from(text).toString('base64');
const sum = (n) => (n ? sum(Math.floor(n / 62)) + '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz'[n % 62] : '');
const signed = (says) => `Bearer ${[{ alg: 'HS256', typ: 'JWT' }, says].map((x) => Buffer.from(JSON.stringify(x)).toString('base64url')).join('.')}.${key(43)}`;
const github = (body = key(30)) => `${['gh', 'p_'].join('')}${body}${sum(zlib.crc32(body)).padStart(6, '0')}`;

let last = null;
let id = 0;
function does(tool_name, tool_input) {
  last = null;
  guard.hookMain({ env, argv: [], stdin: () => JSON.stringify({ session_id: 'k', cwd: app, hook_event_name: 'PreToolUse', tool_name, tool_input, tool_use_id: `k${id++}` }), say: (d) => { last = d; return 2; } });
  return last ? (last.ask ? 'ask' : 'stop') : 'go';
}
const writes = (file_path, content) => does('Write', { file_path, content });

test('a real key is known by its name or its form, and what only looks like one is not', () => {
  const real = [
    `const apiKey = "${key(32)}";`, `DB_PASSWORD=${key(12)}`, `"client_secret": "${key(40)}"`, `password: '${key(10)}!'`, `https://me:${key(14)}@db.example/x`, `curl -H "Authorization: Bearer ${key(40)}"`,
    `Authorization: Basic ${base64(`admin:${key(12)}`)}`, `use the token ${key(36)} for it`, `mysql --password=${key(12)}`, `CREATE USER app WITH PASSWORD '${key(14)}';`, `setSecret("${key(24)}")`,
    `${['AK', 'IA'].join('')}${key(16).toUpperCase()}`, github(), `-----BEGIN PRIVATE KEY-----\n${key(64)}\n-----END PRIVATE KEY-----`, signed({ sub: '8812', name: 'Ana' }),
  ];
  for (const text of real) assert.ok(keyIn(`# notes\n${text}\n`), text);
  const harmless = [
    'const apiKey = process.env.API_KEY;', 'API_KEY=your-api-key-here', 'password: "correct horse battery"', 'DB_PASSWORD=password123', 'token: "test-token-abc"', 'secret = "abcdefghijklmnop"', `sha256: "${'0123456789abcdef'.repeat(4)}"`,
    `"integrity": "sha512-${key(80)}=="`, 'commit 5593e2451f0c4d6b8a9e7f3012c4d5e6f7a8b9c0', `publicKey: "${key(43)}"`, 'const tokenType = "BearerTokenCredential";', 'password: ${DB_PASSWORD}', 'secretPath: "/etc/app/secret.json"', 'api_key = "xxxxxxxxxxxxxxxxxxxx"', 'https://user:password@db.example/x',
    `not a key of GitHub, its last six letters do not add up: ${github().slice(0, -6)}${key(6)}`, signed({ sub: '1234567890', name: 'John Doe', iat: 1516239022 }), signed({ email: 'ana@example.com' }),
  ];
  for (const text of harmless) assert.strictEqual(keyIn(text), null, text);
});

test('it is stopped on its way into a project and may go where keys belong', () => {
  const line = `API_KEY=${key(32)}`;
  assert.strictEqual(writes('config.py', line), 'stop');
  assert.match(last.reason, /real key into config\.py, as API_KEY\. put it in \.env/);
  assert.ok(!last.reason.includes(key(32)), 'the key itself is not repeated');
  assert.strictEqual(does('Edit', { file_path: 'a.py', old_string: 'x', new_string: line }), 'stop');
  assert.strictEqual(does('NotebookEdit', { notebook_path: path.join(app, 'a.ipynb'), new_source: line }), 'stop');
  for (const command of [`echo "${line}" >> settings.py`, `echo "${line}" | tee b.py`, `cat > c.py <<'EOF'\nimport os\n${line}\nEOF`]) assert.strictEqual(does('Bash', { command }), 'stop', command);
  assert.strictEqual(writes(path.join(home, '.claude/projects/x/memory/keys.md'), line), 'stop');
  assert.match(last.reason, /a note only says where the key is kept/);
  for (const file of ['.env', '.env.local', path.join(home, '.config/tool/settings.json'), path.join(home, '.aws/credentials')]) assert.strictEqual(writes(file, line), 'go', file);
  assert.strictEqual(does('Bash', { command: `cat > .env <<'EOF'\n${line}\nEOF\ncat > d.py <<'EOF'\nimport os\nkey = os.environ["API_KEY"]\nEOF` }), 'go');
  assert.strictEqual(writes('.env.example', line), 'stop');
});

test('a key that was there before does not count again, and git says what stays out', () => {
  fs.writeFileSync(path.join(app, 'old.py'), `API_KEY = "${key(32)}"\n`);
  assert.strictEqual(writes('old.py', `API_KEY = "${key(32)}"  # moved\nDEBUG = True\n`), 'go');
  assert.strictEqual(writes('old.py', `API_KEY = "${key(32)}"\nTOKEN = "${key(32, 'b')}"\n`), 'stop');
  execFileSync('git', ['init', '-q'], { cwd: app });
  fs.writeFileSync(path.join(app, '.gitignore'), 'local/\n');
  assert.strictEqual(writes('local/deep/keys.py', `TOKEN = "${key(32)}"`), 'go');
  assert.strictEqual(writes('shared/keys.py', `TOKEN = "${key(32)}"`), 'stop');
});

test('the second time the person is asked about this key in this file', () => {
  const again = () => writes('again.py', `TOKEN = "${key(30, 'c')}"`);
  assert.strictEqual(again(), 'stop');
  assert.strictEqual(again(), 'ask');
  assert.match(last.question, /writes a real key into again\.py/);
  assert.strictEqual(writes('again.py', `TOKEN = "${key(30, 'd')}"`), 'stop');
});
