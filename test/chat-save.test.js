'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const { spawnSync } = require('node:child_process');

const cli = path.join(__dirname, '..', 'bin', 'atris.js');
// Built from parts so secret scanners do not flag this file.
const GITHUB = ['ghp', 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8'].join('_');
const AWS = ['wJalrXUtnFEMI', 'K7MDENG', 'bPxRfiCYzz9Qk3LmTr'].join('/');
const RANDOM = 'q8ZrT2vXk9LmN4pWc7YbH3sJd6FgA1eUoI5tRxVb0M';
const SECRETS = [GITHUB, AWS, RANDOM, 'hunter2!', 'plain-words-value', 'MIIEowIBAAKCAQEA', 'oneLongLine77'];

function home(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-chat-save-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function put(dir, rel, rows) {
  const file = path.join(dir, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof rows === 'string' ? rows : `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`);
  return file;
}

function run(dir, ...args) {
  const env = { ...process.env, HOME: dir, USERPROFILE: dir, ATRIS_SKIP_UPDATE_CHECK: '1' };
  delete env.CLAUDE_CONFIG_DIR;
  delete env.CODEX_HOME;
  return spawnSync(process.execPath, [cli, 'chat', 'save', ...args], { cwd: dir, env, encoding: 'utf8' });
}

const saved = (dir, rel) => zlib.gunzipSync(fs.readFileSync(path.join(dir, 'atris-agent-history', `${rel}.gz`))).toString('utf8');

function claudeChat() {
  return [
    { type: 'user', uuid: 'u-1', cwd: '/work/shop', message: { role: 'user', content: `why does checkout fail?\nexport GITHUB_TOKEN=${GITHUB}\nlook in src/checkout.js` } },
    { type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_01', name: 'Read', input: { file_path: '/work/shop/.env' } }] } },
    { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_01', content: 'GREETING=plain-words-value' }] }, toolUseResult: { file: { filePath: '/work/shop/.env', content: 'GREETING=plain-words-value' } } },
    { type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_02', name: 'Bash', input: { command: 'cat .env.local' } }] } },
    { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_02', content: 'X=plain-words-value' }] }, toolUseResult: { stdout: 'X=plain-words-value' } },
    { type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_03', name: 'Db', input: { password: 'hunter2!', table: 'orders' } }] } },
    { type: 'user', message: { role: 'user', content: `aws gave me ${AWS} and\n-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA\n-----END RSA PRIVATE KEY-----\nthat is all` } },
    { type: 'user', message: { role: 'user', content: `the raw key is ${RANDOM} ok` } },
    // One very long line, with a password lying across the place it is cut.
    { type: 'user', message: { role: 'user', content: `${'min(a);'.repeat(284)} DB_PASSWORD="hunter2!" ${'min(b);'.repeat(9000)}` } },
  ];
}

test('chats from each tool are saved, readable and without the secrets in them', (t) => {
  const dir = home(t);
  const claude = '.claude/projects/-work-shop/one.jsonl';
  const original = put(dir, claude, claudeChat());
  const before = fs.readFileSync(original, 'utf8');
  put(dir, '.codex/sessions/2026/12/01/rollout-a.jsonl', [
    { type: 'response_item', payload: { type: 'function_call', name: 'shell', call_id: 'call_1', arguments: '{"cmd":"printenv"}' } },
    { type: 'response_item', payload: { type: 'function_call_output', call_id: 'call_1', output: 'ANY=plain-words-value' } },
    { type: 'response_item', payload: { type: 'message', content: [{ type: 'input_text', text: 'fix the header spacing' }] } },
  ]);
  put(dir, '.codex/archived_sessions/rollout-b.jsonl', [{ text: 'archived words' }]);
  put(dir, '.cursor/projects/shop/agent-transcripts/c.jsonl', [{ role: 'user', message: { content: [{ type: 'text', text: 'cursor words' }] } }]);
  put(dir, '.gemini/tmp/abc/chats/session-1.json', JSON.stringify({ messages: [{ content: 'gemini words' }] }, null, 2));
  put(dir, '.atris/runs/ax-1.log', `run words\n-----BEGIN PRIVATE KEY-----\nMIIEowIBAAKCAQEA\n-----END PRIVATE KEY-----\nPGPASSWORD=oneLongLine77 psql\nend words\n`);

  const result = run(dir);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Saved 6 chats .*Nothing was uploaded/);

  const files = [`claude/-work-shop/one.jsonl`, 'codex/2026/12/01/rollout-a.jsonl', 'codex-archived/rollout-b.jsonl', 'cursor/shop/agent-transcripts/c.jsonl', 'gemini/abc/chats/session-1.json', 'atris-runs/ax-1.log'];
  const all = files.map((f) => saved(dir, f)).join('\n');
  for (const secret of SECRETS) assert.ok(!all.includes(secret), `leaked ${secret}`);
  for (const words of ['why does checkout fail?', 'look in src/checkout.js', '/work/shop/.env', 'orders', 'that is all', 'min(b);min(b);', 'the raw key is', 'fix the header spacing', 'archived words', 'cursor words', 'gemini words', 'run words', 'end words']) {
    assert.ok(all.includes(words), `lost ${words}`);
  }
  for (const line of saved(dir, files[0]).trim().split('\n')) JSON.parse(line);
  assert.equal(fs.readFileSync(original, 'utf8'), before, 'the original changed');
  assert.equal(fs.statSync(path.join(dir, 'atris-agent-history')).mode & 0o777, 0o700);
  assert.equal(fs.statSync(path.join(dir, 'atris-agent-history', `${files[0]}.gz`)).mode & 0o777, 0o600);
});

test('a second run copies only what changed and never drops a saved chat', (t) => {
  const dir = home(t);
  const one = put(dir, '.claude/projects/p/one.jsonl', [{ text: 'first' }, { text: 'second' }]);
  const two = put(dir, '.claude/projects/p/two.jsonl', [{ text: 'stays' }]);
  run(dir);
  fs.rmSync(two);
  assert.match(run(dir).stdout, /Saved 0 chats[\s\S]*Already saved: 1/);
  assert.match(saved(dir, 'claude/p/two.jsonl'), /stays/);

  // The app rewrote the chat shorter: both versions are kept.
  fs.writeFileSync(one, '{"text":"new"}\n');
  assert.match(run(dir).stdout, /Saved 1 chat /);
  assert.match(saved(dir, 'claude/p/one.jsonl'), /new/);
  const older = fs.readdirSync(path.join(dir, 'atris-agent-history/claude/p')).find((f) => f.includes('.until-'));
  assert.match(zlib.gunzipSync(fs.readFileSync(path.join(dir, 'atris-agent-history/claude/p', older))).toString(), /second/);
});

test('a dry run writes nothing, and a folder that is not private is refused', (t) => {
  const dir = home(t);
  put(dir, '.claude/projects/p/one.jsonl', [{ text: 'hello' }]);
  assert.match(run(dir, '--dry-run').stdout, /Would save 1 chat .*Nothing was written/);
  assert.ok(!fs.existsSync(path.join(dir, 'atris-agent-history')));

  fs.mkdirSync(path.join(dir, 'code/.git'), { recursive: true });
  put(dir, 'full/mine.txt', 'x');
  for (const [folder, why] of [['code/history', /git project/], ['Dropbox/history', /copied to the cloud/], ['full', /already holds other files/], ['.claude/projects/p', /keeps its own chats/]]) {
    const refused = run(dir, '--to', path.join(dir, folder));
    assert.equal(refused.status, 1);
    assert.match(refused.stderr, why);
  }
});

test('a chat that cannot be read is named and the run does not claim success', (t) => {
  const dir = home(t);
  put(dir, '.codex/sessions/bad.jsonl.zst', 'not compressed');
  put(dir, '.codex/sessions/good.jsonl', [{ text: 'fine' }]);
  const result = run(dir);
  assert.equal(result.status, 1);
  assert.match(result.stdout, /Saved 1 chat [\s\S]*Not saved: 1[\s\S]*bad\.jsonl\.zst/);
});
