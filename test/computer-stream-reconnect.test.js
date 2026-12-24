const test = require('node:test');
const assert = require('node:assert/strict');
const api = require('../utils/api');
const computer = require('../commands/computer');

test('a cloud run survives six failed polls and completes', async () => {
  let calls = 0;
  const request = async () => ++calls <= 6
    ? { ok: false }
    : { ok: true, data: { status: 'completed', events: [{ type: 'assistant_text', content: 'done' }, { type: 'complete' }] } };
  const original = api.apiRequestJson;
  api.apiRequestJson = request;
  try {
    const result = await computer.streamBusinessChatResult('token', { businessId: 'b', workspaceId: 'w' }, 'run', null, {
      quiet: true, sleep: async () => {}, apiRequestJson: request, write: () => {}, writeError: () => {},
    });
    assert.equal(result.ok, true);
    assert.equal(calls, 7);
  } finally {
    api.apiRequestJson = original;
  }
});

test('computer diff compares with the folder computer pull saved to, down to a same-size edit', () => {
  const root = require('node:path').resolve(__dirname, '..');
  const script = `
    require('${root}/utils/auth').loadCredentials = () => ({ token: 'test' });
    const { runComputer } = require('${root}/commands/computer');
    let price = '10';
    require('${root}/utils/api').apiRequestJson = async (url) => ({ ok: true, data: { files: [{ name: 'a.md', type: 'file', size: 2 }], content: price } });
    runComputer(['pull']).then(() => runComputer(['diff'])).then(() => { price = '99'; return runComputer(['diff']); });
  `;
  const cwd = require('node:fs').mkdtempSync(require('node:path').join(require('node:os').tmpdir(), 'computer-diff-'));
  const { stdout } = require('node:child_process').spawnSync(process.execPath, ['-e', script], { cwd, encoding: 'utf8', env: { ...process.env, HOME: cwd } });
  require('node:fs').rmSync(cwd, { recursive: true, force: true });
  assert.match(stdout, /0 new, 0 changed, 0 deleted, 1 unchanged[\s\S]*0 new, 1 changed/);
});
