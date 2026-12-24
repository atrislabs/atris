const test = require('node:test');
const assert = require('node:assert/strict');

// Fail immediately if help tries to read credentials or contact the cloud.
const auth = require('../utils/auth');
const api = require('../utils/api');
let login = () => { throw new Error('unexpected login lookup'); };
auth.loadCredentials = () => login();
api.apiRequestJson = () => { throw new Error('unexpected network call'); };
const { runComputer } = require('../commands/computer');

test('exec and chat help never start a cloud run', async () => {
  const originalLog = console.log;
  const output = [];
  console.log = (...args) => output.push(args.join(' '));
  try {
    for (const subcommand of ['exec', 'chat']) {
      for (const flag of ['--help', '-h']) {
        output.length = 0;
        await runComputer([subcommand, 'task', flag]);
        assert.match(output.join('\n'), new RegExp(`Usage: atris computer ${subcommand}`));
      }
    }
    for (const subcommand of ['help', 'sleep', 'wake', 'onboard', 'activate', 'learn']) {
      output.length = 0;
      await runComputer([subcommand, '--help']);
      assert.match(output.join('\n'), /Usage: atris computer/);
    }
  } finally {
    console.log = originalLog;
  }
});

test('computer onboard does not say done when the computer refused a step', async (t) => {
  login = () => ({ token: 't' });
  t.mock.method(api, 'apiRequestJson', async () => ({ ok: false, status: 500, error: 'server broke' }));
  t.mock.method(console, 'error', () => {});
  const log = t.mock.method(console, 'log', () => {});
  await runComputer(['onboard', 'lab']);
  assert.equal(process.exitCode, 1);
  process.exitCode = 0;
  assert.doesNotMatch(JSON.stringify(log.mock.calls.map((call) => call.arguments)), /onboarded/);
});
