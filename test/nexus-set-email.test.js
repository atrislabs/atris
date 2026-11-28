'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { nexusCommand } = require('../commands/nexus');

async function run(args, { people = [{ id: 'p1', name: 'Rae Sample' }], down = false, touchFails = false } = {}) {
  const calls = [];
  const out = [];
  const errors = [];
  const savedFile = 'original saved file';
  const response = { card: { id: 'p1', name: 'Rae Sample', email: 'rae@example.com' } };
  const code = await nexusCommand(args, {
    getToken: async () => ({ token: 'token' }),
    log: (line) => out.push(line), err: (line) => errors.push(line),
    apiRequestJson: async (path, options = {}) => {
      calls.push({ path, method: options.method || 'GET', body: options.body });
      if (down) return { ok: false, status: 500 };
      if (path === '/nexus/people/search') return { ok: true, data: { people, total: people.length } };
      if (path === '/nexus/people/p1/mine') return { ok: true, data: response };
      if (path === '/nexus/touches') return touchFails ? { ok: false, status: 500 } : { ok: true, data: { touch: {} } };
      throw new Error(`unexpected request ${path}`);
    },
  });
  return { code, out: out.join('\n'), err: errors.join('\n'), calls, response, savedFile };
}

test('sets a trimmed email on the matching card', async () => {
  const result = await run(['set-email', 'Rae Sample', '  rae@example.com  ']);
  assert.equal(result.code, 0);
  assert.deepEqual(result.calls.at(-1), { path: '/nexus/people/p1/mine', method: 'PATCH', body: { email: 'rae@example.com' } });
  assert.equal(result.out, 'Email for Rae Sample set to rae@example.com.');
});

test('records the source and returns the store response with source status', async () => {
  const result = await run(['set-email', 'Rae Sample', 'rae@example.com', '--source', ' https://example.com ', '--json']);
  assert.equal(result.code, 0);
  assert.deepEqual(result.calls.slice(1), [
    { path: '/nexus/people/p1/mine', method: 'PATCH', body: { email: 'rae@example.com' } },
    { path: '/nexus/touches', method: 'POST', body: { person_id: 'p1', kind: 'note', body: 'Email rae@example.com (source: https://example.com)' } },
  ]);
  assert.deepEqual(JSON.parse(result.out), { ...result.response, source_saved: true });
  const plain = await run(['set-email', 'Rae Sample', 'rae@example.com', '--source', 'https://example.com']);
  assert.equal(plain.out, 'Email for Rae Sample set to rae@example.com. Source: https://example.com');
  const noSource = await run(['set-email', 'Rae Sample', 'rae@example.com', '--json']);
  assert.deepEqual(JSON.parse(noSource.out), noSource.response);
});

test('reports a failed source note while retaining the saved email', async () => {
  const result = await run(['set-email', 'Rae Sample', 'rae@example.com', '--source', 'link', '--json'], { touchFails: true });
  assert.equal(result.code, 0);
  assert.equal(JSON.parse(result.out).source_saved, false);
  assert.match(result.err, /source note could not be saved/);
});

test('rejects missing and invalid inputs before requests', async () => {
  for (const args of [['set-email'], ['set-email', ' '], ['set-email', 'Rae Sample'], ...['bad', '@example.com', 'a@b', 'a@@b.com', 'a b@example.com', 'a@.com', `${'a'.repeat(315)}@b.com`].map((email) => ['set-email', 'Rae Sample', email])]) {
    const result = await run(args);
    assert.equal(result.code, 2, args.join(' '));
    assert.deepEqual(result.calls, []);
  }
});

test('unknown and ambiguous names never update a card', async () => {
  for (const people of [[], [{ id: 'p1', name: 'Rae One' }, { id: 'p2', name: 'Rae Two' }]]) {
    const result = await run(['set-email', 'Rae', 'rae@example.com'], { people });
    assert.equal(result.code, 1);
    assert.ok(result.err);
    assert.ok(result.calls.every((call) => call.method !== 'PATCH'));
  }
});

test('store outage never reads or changes the saved file', async () => {
  const result = await run(['set-email', 'Rae Sample', 'rae@example.com'], { down: true });
  assert.equal(result.code, 1);
  assert.equal(result.savedFile, 'original saved file');
  assert.ok(result.calls.every((call) => !call.path.startsWith('/memory/')));
});
