'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { campaignCommand } = require('../commands/campaign');
const stores = require('../lib/campaign-store');

// Count actual reads instead of timing a shared machine. One other campaign
// has a mission that contributes to the human-readable seat rating.
function show(t, args) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-campaign-reads-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const store = stores.createMemoryStore();
  for (let i = 0; i < 99; i++) {
    store.append({
      campaign_id: 'cmp-' + i, type: 'campaign_started', actor: 'builder',
      data: { title: 'Campaign ' + i, owner: 'builder', judge: 'false', budget: 10, seats: i === 1 ? ['builder'] : [] },
    });
  }
  const append = (type, data) => store.append({ campaign_id: 'cmp-2', type, actor: 'builder', data });
  append('mission_started', { mission_id: 'm-a', member: 'builder', objective: 'Check a fixture' });
  append('mission_ended', { mission_id: 'm-a', outcome: 'kept', cost_usd: 0 });
  t.mock.method(stores, 'openCampaignStore', () => store);
  const read = t.mock.method(store, 'read');
  const output = t.mock.method(console, 'log', () => {});
  const status = campaignCommand(['show', ...args], { store, campaignHome: home, actor: 'builder' });
  assert.equal(status, 0);
  const reads = read.mock.calls.map(c => c.arguments[0]);
  return { reads, text: output.mock.calls[0].arguments[0] };
}

test('a JSON campaign with seats reads only the requested history', (t) => {
  const { reads, text } = show(t, ['/dashboard/campaigns/cmp-1', '--json']);
  const result = JSON.parse(text);
  assert.equal(result.campaign.id, 'cmp-1');
  assert.equal(result.campaign.seats[0].member, 'builder');
  assert.equal(result.next.action, 'run_judge');
  assert.equal(result.schedule, null);
  assert.equal(reads.length, 1);
  assert.equal(reads[0], 'cmp-1');
});

test('a plain campaign with no seats reads only the requested history', (t) => {
  const { reads, text } = show(t, ['cmp-0']);
  assert.match(text, /seats\s+none/);
  assert.equal(reads.length, 1);
  assert.equal(reads[0], 'cmp-0');
});

test('the plain view still shows the seat rating earned in a different campaign', (t) => {
  const { text } = show(t, ['cmp-1']);
  assert.match(text, /seats\s+builder \(\d+ ovr\)/);
});
