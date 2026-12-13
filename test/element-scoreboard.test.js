'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { scoreboard } = require('../lib/element-scoreboard');

const base = { at: '2026-12-12T21:00:00Z', card_id: 'c', owner: 'a', proof: 'ref', verified: true };
const run = rows => scoreboard(rows, '2026-12-12', 'America/Los_Angeles');

test('repeated evidence and shared credit never multiply XP', () => {
  const events = ['accepted', 'approved', 'completed', 'shipped', 'activated', 'paid']
    .map(stage => ({ ...base, stage }));
  const out = run([...events, ...events.map(e => ({ ...e, owner: 'b' }))]);
  assert.deepEqual(out.credits.map(c => c.xp), [5, 5, 15, 25, 50]);
  assert.equal(out.xp, 100);
  assert.deepEqual(out.members, { a: 100 });
  assert.equal(out.counts.shipped, 1);
});

test('carry the previous ceiling across local midnight', () => {
  const out = run([{ ...base, stage: 'shipped' },
    { ...base, at: '2026-12-12T07:59:59Z', stage: 'completed' }]);
  assert.equal(out.xp, 25);
  assert.equal(out.counts.completed, 0);
});

test('incomplete or unverified data is ignored', () => {
  const out = run([{ ...base, verified: false, stage: 'paid' },
    { ...base, stage: 'shipped', proof: '' }, { ...base, stage: 'posted' }, null]);
  assert.equal(out.ignored, 4);
  assert.equal(out.xp, 0);
});

test('only checked and accepted matching Element receipts earn completion credit', () => {
  const receipt = { ...base, complete: true, state: 'accepted', steps: { checked: true, result: true } };
  const out = run([{ ...base, receipt }, { ...base, receipt: { ...receipt, state: 'review' } }]);
  assert.equal(out.ignored, 1);
  assert.equal(out.xp, 25);
});

test('card six replay: a blocked Swarlo claim with three draft PRs is not a shipment', () => {
  const item = { task_key: 'install', member_name: 'walsh', status: 'blocked', created_at: base.at };
  const out = run([{ ...item, post_id: '1', kind: 'claim' },
    { ...item, post_id: '2', kind: 'failed', content: '3 draft PRs. Test packaged app.' }]);
  assert.equal(out.counts.started, 1);
  assert.equal(out.counts.shipped, 0);
  assert.equal(out.xp, 0);
  assert.deepEqual(out.blockers, [{ id: 'install', owner: 'walsh', next: '3 draft PRs. Test packaged app.' }]);
});
