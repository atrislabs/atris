'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { project, changed } = require('./helpers/feed-project');
const { walk } = require('../lib/element-walk');
const publisher = require('../lib/element-publish');
const room = require('../lib/feed-room');
const team = require('../lib/feed-team');

function step(ctx, action = 'start', flags = {}, args = []) {
  return walk(ctx.root, action, args, { 'no-bg': true, ...flags }, ctx);
}

function send(ctx, id, extra = {}) {
  return publisher.result(ctx.root, 'The second group answered sooner.', {
    project: 'studio', worker: 'scout', as: 'scout', key: id, angle: 'contrarian',
    input: 'We showed two groups a sample.', take: 'Try the smaller sample first.', ...extra,
  }, ctx.env);
}

function cli(ctx, ...args) {
  const stdout = execFileSync(process.execPath, [path.resolve(__dirname, '../bin/atris.js'),
    'element', ...args, '--json'], { cwd: ctx.root, env: ctx.env, encoding: 'utf8' });
  return JSON.parse(stdout);
}

test('a new walk excludes an old handoff and six carried decisions without losing them', t => {
  const ctx = project(t);
  fs.writeFileSync(path.join(ctx.root, 'atris/element-feed-cycle.json'),
    JSON.stringify({ cycle: 'day-and-night', timeZone: 'America/New_York' }));
  const at = Date.parse('2026-12-10T22:59:50Z');
  let now = at;
  ctx.deps.now = () => now;
  const rows = Array.from({ length: 7 }, (_, i) => ({
    id: String(i + 1).padStart(12, '0'), kind: 'ask', text: 'Can we open the shop?', by: 'agent:scout',
    at: new Date(at - i).toISOString(), result: { v: 1, project: 'store',
      finished_at: new Date(at - i).toISOString(), decision_needed: { question: 'Open?' } },
  }));
  const write = () => fs.writeFileSync(room.notesFile(ctx.root), rows.map(x => JSON.stringify(x)).join('\n') + '\n');
  fs.mkdirSync(path.dirname(room.notesFile(ctx.root)), { recursive: true });
  write();
  const dropped = step(ctx);
  assert.equal(dropped.card.carried_over, false);
  now = at + 12000;
  assert.equal(step(ctx, 'prefetch').ahead_count, 6);
  assert.equal(step(ctx).card, null);
  assert.equal(step(ctx, 'status', { fresh: true }).counts.heard, 0);
  assert.equal(step(ctx, 'next').card.id, dropped.card.id);
  rows.push({ id: 'aaaaaaaaaaaa', kind: 'post', by: 'agent:scout', text: 'A new buyer answered.', at: new Date(now).toISOString() });
  write();
  const fresh = step(ctx);
  assert.equal(fresh.card.title, 'A new buyer answered.');
  assert.equal(fresh.ahead.length, 0);
  assert.equal(step(ctx, 'start', { heard: fresh.card.id }).caught_up, true);
  assert.equal(step(ctx, 'status').counts.available, 7);
  assert.equal(step(ctx, 'status').counts.heard, 1);
});

test('bare CLI starts fresh, confirms one after playback, and retries cannot skip a card', t => {
  const ctx = project(t);
  for (let i = 0; i < 8; i++) send(ctx, 'trial-' + i);
  const first = cli(ctx, 'walk', '--no-bg');
  assert.equal(first.ahead.length, 5);
  assert.equal(first.confirm_after_playback, first.card.id);
  assert.equal(first.needs_contribution, false);
  assert.equal(cli(ctx, 'walk', 'start', '--no-bg').card.id, first.card.id);
  assert.throws(() => step(ctx, 'start', { heard: first.ahead[1].id }), /just presented/);
  const read = () => cli(ctx, 'walk', 'start', '--heard', first.card.id, '--no-bg');
  const second = read();
  assert.equal(second.card.id, first.ahead[0].id);
  assert.equal(read().card.id, second.card.id);
  assert.equal(step(ctx, 'status').counts.heard, 1);
  assert.equal(step(ctx, 'status', { person: 'visitor' }).counts.heard, 0);
  assert.equal(step(ctx, 'back').id, first.card.id);
  assert.match(step(ctx, 'dig-in').perspective.input, /two groups/);
});

test('two workspaces can contribute the same local key, retries retain attribution and separate takes from evidence', async t => {
  const ctx = project(t);
  const local = send(ctx, 'one');
  assert.equal(send(ctx, 'one').card_id, local.card_id);
  const flags = { project: 'second', worker: 'writer', to: 'central', as: 'writer', key: 'one',
    summary: 'The second group answered sooner.', angle: 'connection',
    input: 'The first group waited for examples.', take: 'Lead with the sample next time.' };
  ctx.deps.runRemote = async (business, command) => {
    assert.equal(business, 'central');
    return cli(ctx, ...command.split(' ').slice(2, -1));
  };
  const post = () => publisher.publish(ctx.root, flags, ctx);
  const second = (await post()).results[0];
  assert.notEqual(second.card_id, local.card_id);
  assert.equal((await post()).results[0].replayed, true);
  const fresh = step(ctx, 'prefetch', { fresh: true });
  const remote = fresh.cards.find(card => card.id === second.card_id);
  assert.equal(fresh.ahead_count, 2);
  assert.equal(remote.worker, 'writer');
  assert.equal(remote.recap_by.id, 'agent:writer');
  assert.equal(remote.perspective.angle, 'connection');
  assert.equal(remote.perspective.input, flags.input);
  assert.equal(remote.proof.status, 'none');
  assert.match(remote.spoken, /their take: lead with the sample/);
  assert.ok(!remote.spoken.includes('waited for examples'));
});

test('reject incomplete or unsafe takes before saving or dispatching them', async t => {
  const ctx = project(t);
  for (const extra of [{ worker: '' }, { take: '' }, { input: ' ' }, { angle: 'proof' },
    { input: 'password=' + 'test-fixture-value' }, { take: 'a'.repeat(300) }]) {
    assert.throws(() => send(ctx, 'x', extra));
  }
  let calls = 0;
  ctx.deps.runRemote = async () => { calls++; };
  await assert.rejects(publisher.publish(ctx.root, { summary: 'The shop opened.', worker: 'writer', as: 'writer',
    project: 'store', input: 'New orders arrived.', take: 'password=' + 'test-fixture-value', to: 'central' }, ctx));
  assert.equal(room.readNotes(ctx.root).length, 0);
  assert.equal(calls, 0);
});

test('empty walks ask once per change, respect agent boundaries and accept a new input', t => {
  const ctx = project(t);
  const ask = () => step(ctx, 'start', { generate: true });
  assert.equal(step(ctx).card, null);
  assert.equal(ctx.thinkers.length, 0);
  assert.deepEqual(step({ ...ctx, env: ctx.agentEnv }, 'start', { generate: true }).generation, { state: 'host', asked: 0 });
  assert.equal(ctx.thinkers.length, 0);
  const first = ask();
  assert.equal(first.generation.state, 'requested', JSON.stringify(first.generation));
  assert.equal(ctx.thinkers[0].reason, 'walk');
  assert.equal(ask().generation.state, 'quiet');
  assert.equal(ctx.thinkers.length, 1);
  send(ctx, 'trial');
  assert.equal(ask().generation.state, 'requested');
  assert.equal(ctx.thinkers.length, 2);
  assert.equal(ask().generation.state, 'quiet');
  const prompt = team.ideaPrompt(ctx.root, 'writer', 'walk');
  assert.match(prompt, /contrarian prediction/);
  assert.match(prompt, /Try the smaller sample first/);
  assert.match(prompt, /We showed two groups/);
});

test('a local thought makes a playable new card without triggering itself', async t => {
  const ctx = project(t);
  changed(ctx);
  ctx.deps.answer = () => 'POST\nTEXT: My take is to sample the harder cases first.\nEND\n';
  const first = step(ctx, 'start', { generate: true });
  assert.equal(first.generation.state, 'requested');
  await team.think(ctx.root, [ctx.thinkers[0].names[0]], { ...ctx, reason: 'walk' });
  const newCard = step(ctx, 'start', { generate: true });
  assert.match(newCard.card.title, /harder cases first/);
  assert.equal(newCard.generation.state, 'quiet');
  assert.equal(ctx.thinkers.length, 1);
  assert.equal(ctx.turns.length, 1);
});
