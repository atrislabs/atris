'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

async function serve(t, answer) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pull-names-'));
  const server = http.createServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(answer(req.url)));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const saved = process.env.ATRIS_API_URL;
  process.env.ATRIS_API_URL = `http://127.0.0.1:${server.address().port}/api`;
  t.mock.method(console, 'log', () => {});
  t.after(() => {
    if (saved === undefined) delete process.env.ATRIS_API_URL;
    else process.env.ATRIS_API_URL = saved;
    server.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  return root;
}

test('computer pull writes only plain file names into the chosen folder', async (t) => {
  const root = await serve(t, (url) => (url.includes('/files?')
    ? { files: ['ok.md', '../outside.md', '..\\outside.md'].map((name) => ({ name, type: 'file' })) }
    : { content: 'text' }));
  const dir = path.join(root, 'out');
  await require('../commands/computer').computerPull('test-token', 'soul', dir);
  assert.deepEqual(fs.readdirSync(dir), ['ok.md']);
  assert.deepEqual(fs.readdirSync(root), ['out']);
});

test('a member journal pull stays inside that member folder', async (t) => {
  const root = await serve(t, () => ({ files: [
    { path: 'logs/today.md', content: 'mine' },
    { path: '../ann-lee/MEMBER.md', content: 'not mine' },
  ] }));
  const dir = path.join(root, 'ann');
  fs.mkdirSync(dir);
  assert.equal(await require('../commands/pull').pullMemberJournal('test-token', 'a1', 'ann', dir), 1);
  assert.equal(fs.readFileSync(path.join(dir, 'logs', 'today.md'), 'utf8'), 'mine');
  assert.equal(fs.existsSync(path.join(root, 'ann-lee')), false);
});
