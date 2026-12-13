'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { campaignCommand } = require('../commands/campaign');
const stores = require('../lib/campaign-store');
const { summarizeStoreRsi } = require('../lib/campaign-rsi');

function fixture(t) {
  const campaignHome = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-rsi-reads-'));
  t.after(() => fs.rmSync(campaignHome, { recursive: true, force: true }));
  const store = stores.createMemoryStore();
  for (let i = 0; i < 99; i++) {
    store.append({
      campaign_id: 'cmp-' + i, type: 'campaign_started', actor: 'builder',
      data: { title: 'Campaign ' + i, owner: 'builder', judge: 'false', budget: 10, seats: i === 1 ? ['builder'] : [] },
    });
  }
  const append = (type, data) => store.append({ campaign_id: 'cmp-2', type, actor: 'builder', data });
  append('judge_ran', { passed: false, reading: 0.25 });
  append('mission_started', { mission_id: 'm-a', member: 'builder', objective: 'Check a fixture' });
  append('mission_ended', { mission_id: 'm-a', outcome: 'kept', cost_usd: 0.5 });
  append('judge_ran', { passed: false, reading: 0.75 });
  t.mock.method(stores, 'openCampaignStore', () => store);
  const read = t.mock.method(store, 'read');
  const output = t.mock.method(console, 'log', () => {});
  async function run(...args) {
    read.mock.resetCalls();
    const status = await campaignCommand(args, { store, campaignHome, actor: 'builder', env: {} });
    const reads = read.mock.calls.map(c => c.arguments[0]);
    return { status, reads, text: output.mock.calls.at(-1).arguments[0] };
  }
  return { store, run, append };
}

test('seated show reads each campaign once including the requested campaign', async t => {
  const { store, run } = fixture(t);
  const expected = summarizeStoreRsi(store).members[0].overall;
  const { status, text, reads } = await run('show', 'cmp-1');
  assert.equal(status, 0);
  assert.ok(text.includes('builder (' + expected + ' ovr)'), 'rating includes the work done in cmp-2');
  assert.equal(reads.length, 99);
  assert.deepEqual(new Set(reads), new Set(store.campaignIds()));
});

test('a full report reads once in store order and the next report sees new work', async t => {
  const { store, run, append } = fixture(t);
  const ids = store.campaignIds();
  const report = await run('rsi', '--no-write', '--json');
  const { rsi } = JSON.parse(report.text);
  assert.equal(rsi.total_reward, 0.5);
  assert.deepEqual(rsi.campaigns.map(c => c.campaign_id), ids);
  assert.deepEqual(report.reads, ids);
  append('mission_started', { mission_id: 'm-b', member: 'builder', objective: 'Check again' });
  append('mission_ended', { mission_id: 'm-b', outcome: 'kept', cost_usd: 0.25 });
  append('judge_ran', { passed: true, reading: 1 });
  const again = await run('rsi', '--no-write', '--json');
  assert.deepEqual(again.reads, ids);
  assert.equal(JSON.parse(again.text).rsi.total_reward, 0.75);
});

test('a filtered report shares one read with validation and still rejects missing IDs', async t => {
  const { run } = fixture(t);
  const filtered = await run('rsi', 'cmp-2', '--no-write', '--json');
  assert.equal(JSON.parse(filtered.text).rsi.campaigns_count, 1);
  assert.deepEqual(filtered.reads, ['cmp-2']);
  const missing = await run('rsi', 'cmp-missing', '--no-write', '--json');
  assert.equal(missing.status, 1);
  assert.match(JSON.parse(missing.text).error, /no campaign cmp-missing/);
  assert.deepEqual(missing.reads, ['cmp-missing']);
});

test('only a full report skips unreadable neighbors while direct errors stay visible', t => {
  const { store } = fixture(t);
  const bad = new Error('unreadable history');
  const reader = {
    campaignIds: () => ['cmp-2', 'cmp-broken', 'cmp-bad', 'cmp-1'],
    read(id) {
      if (id === 'cmp-broken') throw bad;
      if (id === 'cmp-bad') return [{}];
      return store.read(id);
    },
  };
  assert.deepEqual(summarizeStoreRsi(reader).campaigns.map(c => c.campaign_id), ['cmp-2', 'cmp-1']);
  assert.throws(() => summarizeStoreRsi(reader, 'cmp-broken'), err => err === bad);
  assert.equal(summarizeStoreRsi(reader, 'cmp-bad').campaigns_count, 0);
});
