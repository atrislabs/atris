'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { nexusCommand } = require('../commands/nexus');

async function run(args, request) {
  const out = [];
  const errs = [];
  const code = await nexusCommand(args, {
    log: (line) => out.push(String(line)),
    err: (line) => errs.push(String(line)),
    getToken: async () => ({ token: 'tok' }),
    apiRequestJson: request,
    now: () => new Date(2026, 10, 30, 12),
    useStore: false,
  });
  return { code, out: out.join('\n'), errs: errs.join('\n') };
}

const PAIRS = {
  pairs: [{
    keep: 'a', drop: 'b', reasons: ['same_name_and_company', 'same_email'],
    cards: [{ id: 'a', name: 'Rae Sample', company_name: 'Sample Co' }, { id: 'b', name: 'Rae Sample', company_name: 'Sample Co' }],
  }],
  total: 1,
  capped: false,
};

test('doubles lists each pair with its reasons and never asks for a person called "doubles"', async () => {
  const calls = [];
  const request = async (pathname, options) => {
    calls.push(`${options.method} ${pathname}`);
    return { ok: true, status: 200, data: PAIRS };
  };
  for (const word of ['doubles', 'duplicates']) {
    const { code, out } = await run([word], request);
    assert.equal(code, 0);
    assert.match(out, /1 person looks saved twice\./);
    assert.match(out, /Rae Sample \(Sample Co\) and Rae Sample \(Sample Co\): same name and company, same email/);
    assert.match(out, /Merge them on the Nexus screen/);
  }
  assert.deepEqual(calls, ['GET /nexus/people/duplicates?limit=20', 'GET /nexus/people/duplicates?limit=20']);
});

test('doubles says so when no one is saved twice, and refuses a bad limit before any call', async () => {
  const empty = await run(['doubles'], async () => ({ ok: true, status: 200, data: { pairs: [], total: 0 } }));
  assert.equal(empty.code, 0);
  assert.equal(empty.out, 'No one is saved twice.');
  const bad = await run(['doubles', '--limit', 'zero'], async () => { throw new Error('no call expected'); });
  assert.equal(bad.code, 2);
});

test('search with a list and no words means everyone on that list, not "needs words"', async () => {
  const { errs } = await run(['search', '--group', 'Florida'], async () => { throw new Error('no call expected'); });
  assert.doesNotMatch(errs, /needs words/);
  const bare = await run(['search'], async () => { throw new Error('no call expected'); });
  assert.match(bare.errs, /needs words to look for/);
});
