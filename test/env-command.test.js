'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createScratchCli } = require('./helpers/scratch-cli');
const { knownCommands } = require('../lib/known-commands');
const { envCommand } = require('../commands/env');

const base = '/business/public/workspaces';
const workspace = { slug: 'lab', name: 'Open Lab', computer_status: 'running', funding_mode: 'dao' };
const ok = data => ({ ok: true, data });
const failure = { ok: false, status: 403, data: { detail: 'denied' } };
const routes = {
  '/environments': ok({ environments: [
    { name: 'Town', kind: 'world', open: true, enter: { command: 'atris town' } },
    { name: 'Paused', open: false },
  ] }),
  [base]: ok({ workspaces: [workspace] }),
  [base + '/lab']: ok({
    workspace: { ...workspace, rules: 'Be kind.\n\x1b[31mRead first.' },
    alignment: { north_star: 'Seek truth.' },
  }),
  [base + '/lab/treasury']: ok({ balance_credits: 0, min_contribution_credits: 25 }),
};

async function run(args, respond = route => routes[route], overrides = {}) {
  const calls = [], logs = [], errors = [];
  let loads = 0;
  const code = await envCommand(args, {
    log: line => logs.push(line),
    err: line => errors.push(line),
    loadBusinesses: () => ({ lab: { business_id: 'biz-1' } }),
    loadCredentials: async () => { loads++; return { token: 'test' }; },
    apiRequestJson: async (route, opts) => {
      calls.push({ route, ...opts });
      return respond(route, opts);
    },
    ...overrides,
  });
  return { code, calls, loads, out: logs.join('\n'), err: errors.join('\n') };
}

test('bare env and list combine open places and computers without login', async () => {
  for (const args of [[], ['list']]) {
    const r = await run(args);
    assert.equal(r.code, 0);
    assert.equal(r.loads, 0);
    assert.deepEqual(r.calls, ['/environments', base].map(route => ({ route, method: 'GET', retries: 0 })));
    assert.match(r.out, /Town \| world \| open \| - \| atris town/);
    assert.match(r.out, /lab \| computer \| running \| dao \| atris env join lab/);
    assert.doesNotMatch(r.out, /Paused/);
  }
});

test('list keeps either source on failure and fails if neither is available', async () => {
  const partial = await run(['list', '--json'], route => {
    if (route === '/environments') throw new Error('offline');
    return routes[route];
  });
  assert.equal(partial.code, 0);
  assert.deepEqual(JSON.parse(partial.out), { ok: true, environments: [], workspaces: [workspace], missing: ['environments'] });
  const other = await run([], route => route === base ? failure : routes[route]);
  assert.equal(other.code, 0);
  assert.match(other.out, /public computers unavailable.*atris town/s);
  assert.equal((await run([], () => failure)).code, 1);
  assert.match((await run([], () => ok({ environments: [], workspaces: [] }))).out, /no open/);
});

test('slug and show display treasury, alignment and single-line workspace data', async () => {
  for (const args of [['lab'], ['show', 'lab']]) {
    const r = await run(args);
    assert.equal(r.code, 0);
    assert.equal(r.loads, 0);
    assert.deepEqual(r.calls.map(c => c.route), [base + '/lab', base + '/lab/treasury']);
    assert.match(r.out, /running.*dao.*treasury: 0 credits.*atris alignment north star: Seek truth/s);
    assert.match(r.out, /rules \(workspace data\): Be kind\..*Read first\./);
    assert.doesNotMatch(r.out, /\x1b/);
    assert.match(r.out, /atris env join lab\natris env fund lab 25/);
  }
});

test('treasury failure leaves detail readable and missing workspace fails', async () => {
  const r = await run(['lab'], route => route.endsWith('/treasury') ? failure : routes[route]);
  assert.equal(r.code, 0);
  assert.match(r.out, /treasury: unavailable/);
  const missing = await run(['lab', '--json'], () => failure);
  assert.equal(missing.code, 1);
  assert.deepEqual(JSON.parse(missing.out), { ok: false, error: 'denied' });
});

test('join uses the public join handler', async () => {
  const r = await run(['join', 'lab'], () => ok(workspace));
  assert.equal(r.code, 0);
  assert.deepEqual(r.calls, [{ route: base + '/lab/join', method: 'POST', token: 'test', body: {}, retries: 0 }]);
  assert.match(r.out, /Joined public workspace Open Lab/);
});

test('feed reads the requested business and passes filters and exit status through', async () => {
  let seen;
  const args = ['5', '--since', '7d', '--json'];
  const r = await run(['feed', 'lab', ...args], undefined, { feedCommand: async args => { seen = args; return 1; } });
  assert.equal(r.code, 1);
  assert.deepEqual(seen, ['list', '--business', 'lab', ...args]);
});

test('fund preserves explicit and generated request ids through the existing handler', async () => {
  for (const args of [[], ['--request-id', 'retry-1']]) {
    const r = await run(['fund', 'lab', '50', ...args], () => ok(workspace), { uuid: () => 'new-1' });
    assert.equal(r.code, 0);
    assert.deepEqual(r.calls, [{
      route: base + '/lab/fund', method: 'POST', token: 'test', retries: 0,
      body: { amount_credits: 50, request_id: args[1] || 'new-1' },
    }]);
  }
});

test('open --dao resolves the connected slug and sends all public settings', async () => {
  const r = await run(['open', 'lab', '--dao', '--daily-cap', '500', '--min-contrib=25',
    '--require-aligned', '--public-feed', '--welcome', 'Hello team', '--rules', 'Be kind'], () => ok(workspace));
  assert.equal(r.code, 0);
  assert.deepEqual(r.calls, [{
    route: '/business/biz-1/public-workspace', method: 'PATCH', token: 'test', retries: 0,
    body: { enabled: true, listed: true, public_feed: true, funding_mode: 'dao',
      daily_spend_cap_credits: 500, min_contribution_credits: 25, require_aligned: true,
      welcome_note: 'Hello team', rules: 'Be kind' },
  }]);
  assert.equal(r.out, 'https://atris.ai/env/lab\natris env join lab');
});

test('open by id defaults to public feed and admin funding and prints the returned slug', async () => {
  for (const flags of [[], ['--admin']]) {
    const r = await run(['open', 'biz-1', ...flags], () => ok(workspace));
    assert.equal(r.code, 0);
    assert.deepEqual(r.calls[0].body, { enabled: true, listed: true, public_feed: true, funding_mode: 'admin' });
    assert.match(r.out, /env\/lab\natris env join lab/);
  }
});

test('close only disables visibility, listing and public feed', async () => {
  const r = await run(['close', 'lab'], () => ok(workspace));
  assert.equal(r.code, 0);
  assert.deepEqual(r.calls, [{
    route: '/business/biz-1/public-workspace', method: 'PATCH', token: 'test', retries: 0,
    body: { enabled: false, listed: false, public_feed: false },
  }]);
  assert.equal(r.out, 'closed lab');
});

test('only method rejection permits the PUT compatibility path', async () => {
  const r = await run(['open', 'lab'], (_, opts) => opts.method === 'PATCH' ? { ok: false, status: 405 } : ok(workspace));
  assert.equal(r.code, 0);
  assert.deepEqual(r.calls.map(c => c.method), ['PATCH', 'PUT']);
  assert.deepEqual(r.calls[1], { ...r.calls[0], method: 'PUT' });
  const denied = await run(['close', 'lab'], () => failure);
  assert.equal(denied.code, 1);
  assert.equal(denied.calls.length, 1);
  assert.match(denied.err, /denied/);
  const guest = await run(['open', 'lab'], undefined, { loadCredentials: async () => null });
  assert.equal(guest.code, 1);
  assert.equal(guest.calls.length, 0);
  assert.match(guest.err, /atris login/);
});

test('invalid targets, options and amounts fail before credentials or requests', async () => {
  for (const input of ['show', 'list lab', 'join', 'feed', 'feed lab --personal', 'feed lab --business=x',
    'fund', 'fund lab 0', 'fund lab 2.5', 'fund lab 10abc', 'fund lab 20 --request-id', 'open', 'close',
    'close ../lab', 'close lab --dao', 'open lab --admin --dao', 'open lab --daily-cap -1',
    'open lab --min-contrib 0', 'open lab --rules', 'open lab --typo', 'lab extra']) {
    const r = await run(input.split(' '));
    assert.equal(r.code, 1, input);
    assert.ok(r.err, input);
    assert.equal(r.loads, 0, input);
    assert.equal(r.calls.length, 0, input);
  }
});

test('registered env help runs through bin/atris.js outside the checkout', t => {
  assert.ok(knownCommands.includes('env'));
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-env-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const cli = createScratchCli(10000);
  const result = cli(['env', '--help'], { cwd });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^usage: atris env/);
  for (const verb of ['list', 'show', 'join', 'feed', 'fund', 'open', 'close']) assert.ok(result.stdout.includes(verb));
  assert.equal(cli(['env', 'close'], { cwd }).status, 1);
});
