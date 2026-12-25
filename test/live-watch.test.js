'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { confirm, alert } = require('../scripts/live-watch');

const good = {
  'https://atris.ai/': { status: 200 },
  'https://atris.ai/login': { status: 200, text: '<script src="/_next/a.js"></script>' },
  'https://atris.ai/_next/a.js': { status: 200 },
  'https://atris.ai/api/health': { status: 200, text: '{"backend":"ok"}' },
  'https://api.atris.ai/api/health': { status: 200, text: JSON.stringify({ database: 'connected', commit: 'a'.repeat(40) }) },
  'https://api.atris.ai/mcp': { status: 401 },
  [`https://api.github.com/repos/atrislabs/atrisos-backend/compare/master...${'a'.repeat(40)}`]: { status: 200, text: '{"status":"behind"}' },
};
const site = (changes = {}) => async (url) => ({ text: '', ms: 200, refused: false, says: 'failed', ...good[url], ...changes[url] });
const seen = async (changes, options) => {
  const found = await confirm({ get: site(changes), wait: async () => {}, token: 't', ...options });
  return Object.keys(found).filter((key) => found[key] && found[key] !== 'ok');
};

test('each breakage is reported as itself, once, with nothing piled on top', async () => {
  const web = 'https://atris.ai';
  const health = 'https://api.atris.ai/api/health';
  const compare = Object.keys(good).at(-1);
  for (const [changes, expected] of [
    [{}, []],
    [{ [`${web}/`]: { status: 500 } }, ['website-down']],
    [{ [`${web}/`]: { ms: 9000 } }, ['website-slow']],
    [{ [`${web}/login`]: { status: 500 } }, ['sign-in-down']],
    [{ [`${web}/_next/a.js`]: { status: 404 } }, ['sign-in-down']],
    [{ [`${web}/api/health`]: { text: '{"backend":"unreachable"}' } }, ['website-cut-off']],
    [{ [health]: { status: 0 }, 'https://api.atris.ai/mcp': { status: 0 }, [`${web}/api/health`]: { text: '{"backend":"unreachable"}' } }, ['server-down']],
    [{ [health]: { ms: 9000 } }, ['server-slow']],
    [{ [health]: { text: '{"database":"error"}' } }, ['database-down']],
    [{ 'https://api.atris.ai/mcp': { status: 500 } }, ['connector-down']],
    [{ [compare]: { text: '{"status":"diverged"}' } }, ['version-unexpected']],
    [{ [`${web}/`]: { status: 403, refused: true } }, []],
  ]) assert.deepEqual(await seen(changes), expected);
});

test('one failed try is not an outage', async () => {
  let calls = 0;
  const down = site({ 'https://atris.ai/': { status: 500 } });
  const get = (url) => (url === 'https://atris.ai/' && (calls += 1) > 1 ? site()(url) : down(url));
  assert.deepEqual(await seen({}, { get }), []);
});

test('a problem alerts once, stays quiet while it lasts, and closes once', async () => {
  const issues = [];
  const sent = [];
  const api = async (method, path, body) => {
    if (method === 'GET') return issues.filter((issue) => issue.state === 'open');
    sent.push(`${method} ${path}`);
    if (path === 'issues') issues.push({ ...body, number: 1, state: 'open', user: { login: 'github-actions[bot]' }, created_at: new Date().toISOString() });
    if (method === 'PATCH') Object.assign(issues[0], body);
    return {};
  };
  const bad = { 'database-down': 'the server says its database check failed' };
  await alert(bad, api);
  await alert(bad, api);
  await alert({ 'database-down': null }, api); // could not check: say nothing
  assert.deepEqual(sent, ['POST issues']);
  assert.match(issues[0].body, /What is broken[\s\S]*Who it affects[\s\S]*What to do/);
  await alert({ 'database-down': 'ok' }, api);
  await alert({ 'database-down': 'ok' }, api);
  assert.deepEqual(sent, ['POST issues', 'POST issues/1/comments', 'PATCH issues/1']);
});
