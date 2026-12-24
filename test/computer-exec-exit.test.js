const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const path = require('node:path');

const root = path.resolve(__dirname, '..');

for (const [scenario, messages, argv = ['exec', 'hello']] of [
  ['not-ready', ['Computer did not become ready in time.']],
  ['fallback-fails', ['Failed: chat failed', 'Fallback failed: proxy failed']],
  ['no-business', ['Failed: request failed']],
  ['no-business', ['Failed: request failed'], ['sleep']],
  ['no-business', ['nothing was run. looked for: typo'], ['sleep', '--business', 'typo']],
  ['not-ready', ['Computer did not become ready in time.'], ['run', 'ls']],
  ['lost-answer', ['found the first run']],
  ['lost-answer', ['found the first run'], ['chat', '--message', 'hi']],
  ['pull-fails', ['b.md: not pulled. disk error'], ['pull', 'soul', require('node:os').tmpdir()]],
  ['remote-exit-1', ['Exit: 1'], ['run', 'npm test']],
]) {
  test(`computer ${argv[0]} exits nonzero when ${scenario}`, () => {
    const script = `
      const scenario = process.argv[1];
      require('./utils/auth').loadCredentials = () => ({ token: 'test' });
      const core = require('./lib/computer-core');
      core.resolveComputerCommandContext = async () => scenario === 'no-business' ? null : { businessId: 'b', workspaceId: 'w' };
      core.ensureBusinessAwake = async () => scenario !== 'not-ready';
      core.runBusinessPromptViaRunnerProxy = async () => ({ ok: false, error: 'proxy failed' });
      require('./utils/api').apiRequestJson = async (url, options) => scenario === 'lost-answer' ? url.endsWith('/chat') ? (global.sent = options.body, { ok: false, status: 504 })
        : { ok: true, data: { status: 'failed', rows: [{ session_id: sent.session_id, execution_id: 'e1' }], events: [{ type: 'error', error: url.includes('execution_id=e1') && 'found the first run' }] } }
        : scenario === 'no-business'
        ? { ok: false, errorMessage: 'request failed' }
        : scenario === 'pull-fails' ? url.includes('/files?') ? { ok: true, data: { files: [{ name: 'b.md', type: 'file' }] } } : { ok: false, error: 'disk error' }
        : scenario === 'remote-exit-1' ? { ok: true, data: { exit_code: 1 } } : { ok: false, error: 'chat failed' };
      require('./commands/computer').runComputer(process.argv.slice(2)).catch(err => { console.error(err); process.exitCode = 2; });
    `;
    const result = spawnSync(process.execPath, ['-e', script, scenario, ...argv], { cwd: root, encoding: 'utf8' });
    assert.equal(result.signal, null);
    for (const message of messages) assert.ok(result.stderr.includes(message), result.stderr);
    assert.equal(result.status, 1, `${scenario} should exit with status 1`);
  });
}

test('a refused wake is told apart from a slow one', () => {
  const { wakeRefusal } = require('../lib/computer-core');
  assert.deepEqual([402, 504].map((status) => wakeRefusal({ ok: false, status, error: 'not paid' })), ['not paid', '']);
});
