'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { computerLogin, parseLoginArgs, findComputer } = require('../commands/computer-login');
const { runComputer } = require('../commands/computer');

const TOKEN = `sk-ant-oat01-${'a1B2_c3-'.repeat(8)}`;
const COMPUTERS = [
  { business_id: 'biz-a', name: 'Alpha', slug: 'alpha', linked: false, engine: null, shared_sign_in: false },
  { business_id: 'biz-b', name: 'Beta', slug: 'beta', linked: true, engine: 'claude', shared_sign_in: false },
  { business_id: 'biz-c', name: 'Gamma', slug: 'gamma', linked: true, engine: 'claude', shared_sign_in: true },
];
const OLD_RUN = { execution_id: 'run-old', status: 'completed', billing_mode: 'business_pays', on_subscription: false };
const GOOD_RUN = { execution_id: 'run-new', status: 'completed', billing_mode: 'claude_app', on_subscription: true };

function harness({ responses = {}, signIn = { credential: TOKEN }, binding = null, before = OLD_RUN, after = GOOD_RUN, reply = 'OK' } = {}) {
  const calls = [];
  const out = [];
  const err = [];
  let lastRunCalls = 0;
  const deps = {
    log: (line) => out.push(String(line)),
    error: (line) => err.push(String(line)),
    loadCredentials: async () => ({ token: 'atris-session' }),
    readBusinessBinding: () => binding,
    claudeSignIn: () => signIn,
    codexSignIn: () => signIn,
    runTest: () => ({ ok: true, reply }),
    apiRequestJson: async (pathname, options) => {
      calls.push({ pathname, options });
      const key = `${options.method} ${pathname.split('?')[0]}`;
      if (responses[key]) return responses[key];
      if (key === 'GET /ai-computer/subscription') return { ok: true, status: 200, data: { computers: COMPUTERS } };
      if (key === 'POST /ai-computer/subscription/link') {
        const ids = options.body.business_id ? [options.body.business_id] : COMPUTERS.map((item) => item.business_id);
        return { ok: true, status: 200, data: { linked: ids.map((business_id) => ({ business_id, engine: options.body.engine })), failed: [] } };
      }
      if (key === 'POST /ai-computer/subscription/unlink') return { ok: true, status: 200, data: { unlinked: ['biz-b'], failed: [] } };
      if (key === 'GET /ai-computer/subscription/last-run') {
        lastRunCalls += 1;
        return { ok: true, status: 200, data: { run: lastRunCalls === 1 ? before : after } };
      }
      throw new Error(`unexpected call ${key}`);
    },
  };
  return { deps, calls, out, err, text: () => [...out, ...err].join('\n') };
}

const linkCall = (h) => h.calls.find((call) => call.pathname === '/ai-computer/subscription/link');

test('one command signs in and covers every computer you own', async () => {
  const h = harness();
  const code = await computerLogin([], h.deps);

  assert.equal(code, 0);
  assert.deepEqual(linkCall(h).options.body, { engine: 'claude', credential: TOKEN });
  assert.match(h.text(), /on 3 computers: Alpha, Beta, Gamma/);
  assert.match(h.text(), /only on runs you start/);
});

test('the sign-in is never printed', async () => {
  const h = harness({ binding: { business_id: 'biz-a' } });
  await computerLogin([], h.deps);

  assert.equal(h.text().includes(TOKEN), false);
});

test('inside a computer folder it proves the run used the subscription', async () => {
  const h = harness({ binding: { business_id: 'biz-a', slug: 'alpha-local-name' } });
  const code = await computerLogin([], h.deps);

  assert.equal(code, 0);
  assert.match(h.text(), /Proven: that job ran on your claude subscription/);
});

test('a test run paid the normal way is reported as not working', async () => {
  const h = harness({
    binding: { business_id: 'biz-a' },
    after: { execution_id: 'run-new', status: 'completed', billing_mode: 'business_pays', on_subscription: false },
  });
  const code = await computerLogin([], h.deps);

  assert.equal(code, 2);
  assert.match(h.text(), /Not working: that job was paid as "business_pays"/);
});

test('the same record as before the test does not count as proof', async () => {
  const stale = { execution_id: 'run-old', status: 'completed', billing_mode: 'claude_app', on_subscription: true };
  const h = harness({ binding: { business_id: 'biz-a' }, before: stale, after: stale });
  const code = await computerLogin([], h.deps);

  assert.equal(code, 2);
  assert.match(h.text(), /no new record/);
});

test('a first ever run counts as new', async () => {
  const h = harness({ binding: { business_id: 'biz-a' }, before: null });

  assert.equal(await computerLogin([], h.deps), 0);
});

test('a subscription run that failed is not called proven', async () => {
  const h = harness({ binding: { business_id: 'biz-a' }, after: { ...GOOD_RUN, status: 'failed' } });
  const code = await computerLogin([], h.deps);

  assert.equal(code, 2);
  assert.match(h.text(), /did not finish cleanly \(failed\)/);
  assert.doesNotMatch(h.text(), /Proven/);
});

test('a subscription run with no OK reply is not called proven', async () => {
  const h = harness({ binding: { business_id: 'biz-a' }, reply: 'Error: signed out' });

  assert.equal(await computerLogin([], h.deps), 2);
  assert.doesNotMatch(h.text(), /Proven/);
});

test('a computer with the older shared sign-in gets an honest caveat', async () => {
  const h = harness();
  const code = await computerLogin(['--check', '--business', 'gamma'], h.deps);

  assert.equal(code, 0);
  assert.match(h.text(), /cannot tell the two apart/);
  assert.doesNotMatch(h.text(), /Proven/);
});

test('--business limits the sign-in to one computer you own', async () => {
  const h = harness();
  const code = await computerLogin(['--business', 'Alpha', '--no-test'], h.deps);

  assert.equal(code, 0);
  assert.equal(linkCall(h).options.body.business_id, 'biz-a');
});

test('--business typed before login still limits it to that one computer', async () => {
  const h = harness();
  const before = process.exitCode;
  const code = await runComputer(['--business', 'Alpha', 'login', '--no-test'], h.deps);
  process.exitCode = before;

  assert.equal(code, 0);
  assert.equal(linkCall(h).options.body.business_id, 'biz-a');
});

test('--business typed before login --unlink removes it from that one computer only', async () => {
  const h = harness();
  const before = process.exitCode;
  await runComputer(['-b', 'beta', 'login', '--unlink'], h.deps);
  process.exitCode = before;

  const unlink = h.calls.find((call) => call.pathname.endsWith('/unlink'));
  assert.deepEqual(unlink.options.body, { business_id: 'biz-b' });
});

test('a computer you do not own stops before any sign-in', async () => {
  let signedIn = false;
  const h = harness();
  h.deps.claudeSignIn = () => { signedIn = true; return { credential: TOKEN }; };
  const code = await computerLogin(['--business', 'someone-else'], h.deps);

  assert.equal(code, 1);
  assert.equal(signedIn, false);
  assert.match(h.text(), /do not own a computer named "someone-else"/);
});

test('a failed sign-in changes nothing', async () => {
  const h = harness({ signIn: { error: 'No sign-in came back from Claude.' } });
  const code = await computerLogin([], h.deps);

  assert.equal(code, 1);
  assert.equal(linkCall(h), undefined);
  assert.match(h.text(), /Nothing was changed/);
});

test('computers the server could not reach are named, not hidden', async () => {
  const h = harness({
    responses: {
      'POST /ai-computer/subscription/link': {
        ok: true, status: 200, data: { linked: [{ business_id: 'biz-a', engine: 'claude' }], failed: ['biz-b'] },
      },
    },
  });
  const code = await computerLogin(['--no-test'], h.deps);

  assert.equal(code, 1);
  assert.match(h.text(), /on 1 computer: Alpha/);
  assert.match(h.text(), /could not be added to 1: Beta/);
});

test('a server error on the link does not claim nothing changed', async () => {
  const h = harness({ responses: { 'POST /ai-computer/subscription/link': { ok: false, status: 500, error: 'boom' } } });
  const code = await computerLogin(['--no-test'], h.deps);

  assert.equal(code, 1);
  assert.doesNotMatch(h.text(), /Nothing was changed/);
  assert.match(h.text(), /Some computers may have it/);
});

test('a refusal on the link says nothing changed', async () => {
  const h = harness({ responses: { 'POST /ai-computer/subscription/link': { ok: false, status: 403, error: 'You can only link a subscription to a computer you own.' } } });
  const code = await computerLogin(['--no-test'], h.deps);

  assert.equal(code, 1);
  assert.match(h.text(), /Nothing was changed/);
});

test('an account that is not allowed hears so before signing in', async () => {
  let signedIn = false;
  const h = harness({ responses: { 'GET /ai-computer/subscription': { ok: false, status: 403, error: 'Admin privileges required' } } });
  h.deps.claudeSignIn = () => { signedIn = true; return { credential: TOKEN }; };
  const code = await computerLogin([], h.deps);

  assert.equal(code, 1);
  assert.equal(signedIn, false);
});

test('a server without the feature says it needs a deploy', async () => {
  const h = harness({ responses: { 'GET /ai-computer/subscription': { ok: false, status: 404, error: 'Not Found' } } });
  const code = await computerLogin([], h.deps);

  assert.equal(code, 1);
  assert.match(h.text(), /needs the latest deploy/);
});

test('--status lists computers without signing in', async () => {
  const h = harness();
  const code = await computerLogin(['--status'], h.deps);

  assert.equal(code, 0);
  assert.equal(h.calls.length, 1);
  assert.match(h.text(), /Alpha\s+no subscription/);
  assert.match(h.text(), /Beta\s+claude subscription/);
});

test('setup help exits before loading the account, choosing a computer or starting a login', async () => {
  for (const flag of ['--help', '-h', 'help']) {
    const h = harness();
    h.deps.loadCredentials = h.deps.prompt = () => assert.fail('help must stay local');
    assert.equal(await runComputer(['setup', flag], h.deps), 0);
    assert.match(h.text(), /atris computer setup/);
    assert.match(h.text(), /ChatGPT \(Codex\) or Claude/);
    assert.match(h.text(), /atris computer login --status --business/);
    assert.match(h.text(), /settings → models/i);
    assert.deepEqual(h.calls, []);
  }
});

test('the codex command and status use the ChatGPT account name from Settings', async () => {
  const h = harness({ responses: { 'GET /ai-computer/subscription': { ok: true, data: {
    computers: [{ name: 'Studio', linked: true, engine: 'codex', business_id: 'studio' }],
  } } } });
  assert.equal(await computerLogin(['--help'], h.deps), 0);
  assert.match(h.text(), /atris computer login codex\s+connect a ChatGPT subscription through Codex/);
  assert.equal(h.calls.length, 0);
  assert.equal(await computerLogin(['--status', '--business', 'studio'], h.deps), 0);
  assert.match(h.text(), /Studio\s+codex subscription \(ChatGPT\)/);
});

test('the CLI can show setup help with no account and no input', (t) => {
  const { execFileSync } = require('node:child_process');
  const fs = require('node:fs');
  const cwd = fs.mkdtempSync(require('node:path').join(require('node:os').tmpdir(), 'computer-help-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const text = execFileSync(process.execPath, [require.resolve('../bin/atris.js'), 'computer', 'setup', '--help'], {
    cwd, encoding: 'utf8', input: '', timeout: 10000,
    env: { ...process.env, HOME: cwd, ATRIS_APP_URL: 'https://app.local/', ATRIS_SKIP_UPDATE_CHECK: '1' },
  });
  assert.match(text, /https:\/\/app\.local\/dashboard\/settings\?focus=models/);
  assert.doesNotMatch(text, /which computer\?|which coding accounts|run: atris login/i);
});

test('status filters by one project, including selectors before the command and member links', async () => {
  for (const args of [
    ['login', '--status', '--business', 'Beta'],
    ['--business=biz-b', 'login', '--status'],
    ['-b', 'beta', 'login', 'status'],
    ['login', '-b', 'beta', '--status'],
    ['login', '--status', '--business', '/dashboard/beta/sam?view=files'],
    ['setup', '--status', '--business', 'beta'],
  ]) {
    const h = harness();
    h.deps.prompt = h.deps.claudeSignIn = h.deps.codexSignIn = h.deps.runTest = () => assert.fail('read only');
    assert.equal(await runComputer(args, h.deps), 0);
    assert.match(h.text(), /Beta\s+claude subscription/);
    assert.doesNotMatch(h.text(), /Alpha|Gamma|biz-a|biz-c/);
    assert.match(h.text(), /dashboard\/settings\?focus=models&computer=biz-b/);
    assert.deepEqual(h.calls.map(c => [c.options.method, c.pathname]), [['GET', '/ai-computer/subscription']]);
  }
});

test('a missing, ambiguous or invalid project never falls back to unrelated subscriptions', async () => {
  const computers = [...COMPUTERS, { name: 'Beta', slug: 'other', business_id: 'biz-d', linked: true }];
  for (const key of ['missing', 'beta', 'https://example.org/dashboard/beta', '/dashboard/settings']) {
    const h = harness({ responses: { 'GET /ai-computer/subscription': { ok: true, data: { computers } } } });
    assert.equal(await computerLogin(['--status', '--business', key], h.deps), 1);
    assert.deepEqual(h.out, []);
    assert.doesNotMatch(h.text(), /Alpha|Beta|Gamma|biz-|subscription|example.org/);
    if (key === 'beta') assert.match(h.text(), /more than one/i);
    if (key === 'missing') assert.match(h.text(), /project owner/i);
    assert.ok(h.calls.every(c => c.options.method === 'GET'));
  }
});

test('missing or repeated selectors cannot launch setup, sign in or list every project', async () => {
  for (const args of [
    ['login', '--business', '--status'],
    ['--business=', 'login', '--status'],
    ['login', '--status', '--business='],
    ['login', '--status', '-b'],
    ['-b', 'alpha', 'login', '--status', '--business', 'beta'],
  ]) {
    const h = harness();
    h.deps.loadCredentials = () => assert.fail('invalid request must stay local');
    const before = process.exitCode;
    try { assert.equal(await runComputer(args, h.deps), 1); }
    finally { process.exitCode = before; }
    assert.deepEqual(h.out, []);
    assert.deepEqual(h.calls, []);
  }
});

test('status keeps a failed or incomplete response private', async () => {
  for (const response of [
    { ok: false, status: 403, error: 'private@example.org' },
    { ok: true, data: { computers: [null] } },
    { ok: true, data: { computers: [{ name: 'private@example.org' }] } },
  ]) {
    const h = harness({ responses: { 'GET /ai-computer/subscription': response } });
    assert.equal(await computerLogin(['--status', '--business', 'beta'], h.deps), 1);
    assert.deepEqual(h.out, []);
    assert.doesNotMatch(h.text(), /@|no subscription/);
  }
});

test('a disconnected project gets the exact settings link and a clear next step', async () => {
  const h = harness();
  assert.equal(await computerLogin(['--status', '--business', 'alpha'], h.deps), 0);
  assert.match(h.text(), /Alpha\s+no subscription/);
  assert.match(h.text(), /connect or manage accounts in settings → models/i);
  assert.match(h.text(), /settings\?focus=models&computer=biz-a/);
  assert.doesNotMatch(h.text(), /Beta|Gamma/);
});

test('connected models use only subscription fields and never expose contact details or inactive accounts', async () => {
  const computers = [{
    business_id: 'a+b', name: 'Lab', slug: 'lab', linked: true, engine: 'codex', model: 'gpt-5.4',
    engines: [
      { engine: 'claude', model: 'claude-sonnet-4-6', account_email: 'private@example.org' },
      { engine: 'codex', model: 'gpt-5.4', account_email: 'hidden@example.org' },
      { engine: 'unknown', model: 'private-model' },
    ],
  }, { name: 'Older', linked: true, engine: 'claude', model: 'claude-opus-4-6' },
  { name: 'Off', linked: false, engine: 'codex', model: 'gpt-old' },
  { name: 'Quiet', linked: true, engine: 'codex', model: 'private@example.org' }];
  const h = harness({ responses: { 'GET /ai-computer/subscription': { ok: true, data: { computers } } } });
  assert.equal(await computerLogin(['--status'], h.deps), 0);
  assert.equal(h.text().match(/gpt-5\.4/g)?.length, 1);
  assert.match(h.text(), /Lab.*codex.*gpt-5\.4/);
  assert.match(h.text(), /Lab.*claude.*claude-sonnet-4-6/);
  assert.match(h.text(), /Older.*claude.*claude-opus-4-6/);
  assert.match(h.text(), /Off\s+no subscription/);
  assert.doesNotMatch(h.text(), /@|unknown|private|gpt-old/);
  const scoped = harness({ responses: { 'GET /ai-computer/subscription': { ok: true, data: { computers } } } });
  assert.equal(await computerLogin(['--status', '--business=lab'], scoped.deps), 0);
  assert.match(scoped.text(), /settings\?focus=models&computer=a%2Bb/);
});

test('--check proves an already signed-in computer without a new sign-in', async () => {
  let signedIn = false;
  const h = harness();
  h.deps.claudeSignIn = () => { signedIn = true; return { credential: TOKEN }; };
  const code = await computerLogin(['--check', '--business', 'beta'], h.deps);

  assert.equal(code, 0);
  assert.equal(signedIn, false);
  assert.match(h.text(), /Proven/);
});

test('--check on a computer with no subscription says to sign in first', async () => {
  const h = harness();
  const code = await computerLogin(['--check', '--business', 'alpha'], h.deps);

  assert.equal(code, 1);
  assert.match(h.text(), /has no subscription yet/);
});

test('--unlink removes it', async () => {
  const h = harness();
  const code = await computerLogin(['--unlink', '--business', 'beta'], h.deps);

  assert.equal(code, 0);
  const unlink = h.calls.find((call) => call.pathname.endsWith('/unlink'));
  assert.deepEqual(unlink.options.body, { business_id: 'biz-b' });
});

test('codex is chosen by name and an unknown option is refused', async () => {
  assert.equal(parseLoginArgs(['codex']).engine, 'codex');
  assert.equal(parseLoginArgs([]).engine, 'claude');
  assert.match(parseLoginArgs(['--nope']).error, /unknown option/);
  assert.equal(findComputer(COMPUTERS, 'BETA').business_id, 'biz-b');
});

test('the computer help does not list login: it works for anyone who knows it, and is not advertised', async () => {
  const lines = [];
  const realLog = console.log;
  console.log = (...parts) => lines.push(parts.join(' '));
  try {
    await runComputer(['--help'], {});
  } finally {
    console.log = realLog;
  }
  const modes = lines.filter((line) => /^\s{2}\S/.test(line));
  assert.ok(modes.some((line) => /^\s{2}setup\s/.test(line)), 'help printed its list');
  assert.equal(modes.some((line) => /^\s{2}login\s/.test(line)), false);
});
