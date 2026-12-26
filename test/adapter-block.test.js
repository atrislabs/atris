'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { ask, validateRows } = require('../lib/adapter-block');

const ci = { adapter: 'github', query: { repo: 'org/app', workflow: 'ci.yml' } };
const team = { adapter: 'atris', query: { team: 'pine' } };

test('unknown questions and write options are refused before any I/O', async () => {
  let calls = 0;
  const count = () => { calls++; };
  for (const q of [null, {}, { ...ci, method: 'POST' }, { ...team, adapter: 'shell' },
    { ...team, query: { ...team.query, route: '/other' } }, { ...team, query: { team: '../other' } },
    { ...ci, query: { ...ci.query, repo: 'org/app?x' } }, { ...ci, query: { ...ci.query, workflow: 'deploy.yml' } }]) {
    await assert.rejects(ask(q, { runCheck: count, apiRequestJson: count }), /unsupported question/);
  }
  assert.equal(calls, 0);
});

test('CI rows have a timestamp and repository provenance without actor details', async () => {
  const run = { id: 1, run_attempt: 1, status: 'completed', conclusion: 'success',
    actor: 'private', repository: { full_name: 'org/app' } };
  const deps = { runCheck: () => ({ status: 0, stdout: JSON.stringify({ total_count: 1, workflow_runs: [run] }) }) };
  const data = await ask(ci, deps);
  assert.ok(Number.isFinite(Date.parse(data.observed_at)));
  assert.deepEqual(data.rows, [{ id: 1, attempt: 1, status: 'completed', conclusion: 'success' }]);
  assert.equal(data.source, 'https://github.com/org/app/actions/workflows/ci.yml');
  assert.throws(() => validateRows(ci, { ...data, source: 'other' }), /wrong repository/);
  run.repository.full_name = 'org/other';
  await assert.rejects(ask(ci, deps), /incomplete/);
});

test('group observations cannot be reused for another team or duplicated network', () => {
  const row = { source: '/networks/founders/groups', joined: 2 };
  const data = { source: '/computers', team: 'pine', rows: [row] };
  validateRows(team, data);
  for (const change of [{ team: 'oak' }, { rows: [row, row] }, { rows: [{ ...row, source: '/elsewhere' }] }]) {
    assert.throws(() => validateRows(team, { ...data, ...change }), /invalid group rows/);
  }
});

test('network guidance accepts earlier observations but refuses contradictory counts', () => {
  const row = { source: '/networks/shop/groups', joined: 1 };
  const data = { source: '/computers', team: 'pine', rows: [row] };
  validateRows(team, data);
  for (const change of [{ waiting: -1 }, { paused: '1' }, { rows: [{ ...row, visible: 0 }] },
    { rows: [{ ...row, visible: 1.5 }] }]) {
    assert.throws(() => validateRows(team, { ...data, ...change }), /invalid group rows/);
  }
});
