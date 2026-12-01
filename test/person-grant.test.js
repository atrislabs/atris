'use strict';

// A tap in the Atris app decides a card on a computer whose commands run as an
// agent, only with a grant the Atris server checks (lib/person-grant.js). The
// server here is a stand-in with the real one's rules: minted for one card and
// one action, two minutes, used once (backend services/element_decision_grant.py).

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const tasks = require('../lib/task-db');
const feed = require('../lib/feed-core');
const personGrant = require('../lib/person-grant');
const { run } = require('../commands/decision-feed');
const { project } = require('./helpers/feed-project');

const PERSON = '4f1c2b9a-0d3e-4a55-9c1f-2b7e6d8a1c00';

function server({ now = () => Date.now() } = {}) {
  const grants = new Map();
  const calls = [];
  return {
    calls,
    mint(cardId, action, { ttlMs = 120 * 1000, userId = PERSON } = {}) {
      const grant = `${crypto.randomBytes(24).toString('base64url')}~${crypto.randomBytes(32).toString('base64url')}`;
      grants.set(grant, { cardId, action, userId, expires: now() + ttlMs, used: false });
      return grant;
    },
    async redeemGrant(body) {
      calls.push(body);
      const found = grants.get(body.grant);
      if (!found || found.used) return { ok: false };
      found.used = true; // burned on any use, as the server does
      if (now() >= found.expires || found.cardId !== body.card_id || found.action !== body.action) return { ok: false };
      return { ok: true, user_id: found.userId, business_id: 'biz-1', card_id: found.cardId, action: found.action };
    },
  };
}

function captured(fn) {
  const lines = [];
  const log = console.log;
  console.log = (line) => lines.push(String(line));
  return Promise.resolve().then(fn).finally(() => { console.log = log; }).then((code) => ({ code, text: lines.join('\n') }));
}

// The business computer's own shell: every command carries its agent id.
function computerEnv(ctx) {
  return { ...ctx.env, ATRIS_AGENT_ID: 'workspace-7' };
}

function propose(ctx, fields = {}) {
  return feed.proposeCard(ctx.root, { as: 'scout', title: 'Call the ten oldest leads', why: 'Old leads answer more often', env: ctx.env, ...fields }).card;
}

function waiting(ctx, card) {
  return feed.listCards(ctx.root, { filter: 'all', limit: 100, env: ctx.env }).cards.find((c) => c.id === card.id);
}

async function decideCli(ctx, args, deps) {
  const out = await captured(() => run([...args, '--json'], { cwd: ctx.root, env: computerEnv(ctx), deps: { ...ctx.deps, ...deps } }));
  return { code: out.code, body: JSON.parse(out.text) };
}

test('person grant: a checked tap from the app approves as the signed-in person, on a computer that runs as an agent', async (t) => {
  const ctx = project(t);
  const card = propose(ctx);
  const cloud = server();
  const grant = cloud.mint(card.id, 'approve');

  const { code, body } = await decideCli(ctx, ['decide', card.id, 'approve', '--person-grant', grant], { redeemGrant: cloud.redeemGrant });
  assert.equal(code, 0, JSON.stringify(body));
  assert.equal(body.decision.choice, 'approve');
  assert.equal(body.decision.by, `user:${PERSON}`, 'recorded as the person the server named');
  assert.equal(body.replayed, false);
  assert.deepEqual(cloud.calls, [{ grant, card_id: card.id, action: 'approve' }]);
  assert.equal(ctx.spawned.length, 1, 'the approved work started');

  const event = ctx.db.prepare("SELECT actor, payload FROM task_events WHERE event_type = 'feed_decision'").get();
  assert.equal(event.actor, `user:${PERSON}`);
  const payload = JSON.parse(event.payload);
  assert.equal(payload.via, 'person_grant');
  assert.match(payload.person_grant, /^[0-9a-f]{12}$/);
  assert.ok(!event.payload.includes(grant.split('~')[0]), 'the grant itself is never kept');
});

test('person grant: with no grant the agent session is refused as before', async (t) => {
  const ctx = project(t);
  const card = propose(ctx);
  const { code, body } = await decideCli(ctx, ['decide', card.id, 'approve'], {});
  assert.equal(code, 1);
  assert.equal(body.error.status, 403);
  assert.match(body.error.message, /Only a person can decide/);
  assert.equal(waiting(ctx, card).needs_decision, true);
  assert.equal(ctx.spawned.length, 0);
});

test('person grant: forged, malformed, expired, replayed and other-card grants are refused and nothing changes', async (t) => {
  const ctx = project(t);
  const card = propose(ctx);
  const other = propose(ctx, { as: 'writer', title: 'Thank the first ten buyers' });
  let clock = Date.now();
  const cloud = server({ now: () => clock });

  const refusedWith = async (grant, cardId = card.id, choice = 'approve') => {
    const { code, body } = await decideCli(ctx, ['decide', cardId, choice, '--person-grant', grant], { redeemGrant: cloud.redeemGrant });
    assert.equal(code, 1, `${grant} -> ${JSON.stringify(body)}`);
    assert.equal(body.error.status, 403);
    assert.equal(body.error.code, 'person_grant');
  };

  // Forged: well formed, never minted.
  await refusedWith(`${'A'.repeat(32)}~${'B'.repeat(43)}`);
  // Malformed ones never reach the server.
  const before = cloud.calls.length;
  for (const bad of ['', 'yes', '1', 'abc~def', `${'A'.repeat(32)}`, `${'A'.repeat(32)}~${'B'.repeat(43)};rm`]) await refusedWith(bad);
  assert.equal(cloud.calls.length, before);
  // Expired.
  const old = cloud.mint(card.id, 'approve', { ttlMs: 1000 });
  clock += 5000;
  await refusedWith(old);
  // For another card, or another action, on this card.
  await refusedWith(cloud.mint(other.id, 'approve'));
  await refusedWith(cloud.mint(card.id, 'dismiss'), card.id, 'approve');
  // Replayed: the first use is good, the second is refused.
  const once = cloud.mint(other.id, 'approve');
  assert.equal((await decideCli(ctx, ['decide', other.id, 'approve', '--person-grant', once], { redeemGrant: cloud.redeemGrant })).code, 0);
  await refusedWith(once, other.id);

  assert.equal(waiting(ctx, card).needs_decision, true, 'the card still waits');
  assert.equal(ctx.spawned.length, 1, 'only the one good grant started work');
});

test('person grant: a server answer for another card or action, or one without a person, is refused', async (t) => {
  const ctx = project(t);
  const card = propose(ctx);
  const grant = `${'A'.repeat(32)}~${'B'.repeat(43)}`;
  for (const answer of [
    { ok: true, user_id: PERSON, card_id: 'task:someone-else', action: 'approve' },
    { ok: true, user_id: PERSON, card_id: card.id, action: 'dismiss' },
    { ok: true, user_id: '', card_id: card.id, action: 'approve' },
    { ok: true, user_id: 'agent:scout', card_id: card.id, action: 'approve' },
    { ok: 'true', user_id: PERSON, card_id: card.id, action: 'approve' },
    null,
  ]) {
    const { code, body } = await decideCli(ctx, ['decide', card.id, 'approve', '--person-grant', grant], { redeemGrant: async () => answer });
    assert.equal(code, 1, JSON.stringify(answer));
    assert.equal(body.error.status, 403);
  }
  assert.equal(waiting(ctx, card).needs_decision, true);
});

test('person grant: when Atris cannot be reached nothing changes and the person can try again', async (t) => {
  const ctx = project(t);
  const card = propose(ctx);
  const { code, body } = await decideCli(ctx, ['decide', card.id, 'approve', '--person-grant', `${'A'.repeat(32)}~${'B'.repeat(43)}`], {
    redeemGrant: async () => { throw new Error('offline'); },
  });
  assert.equal(code, 1);
  assert.equal(body.error.status, 503);
  assert.equal(waiting(ctx, card).needs_decision, true);
});

test('person grant: only a proof the grant check made counts; a look-alike object is refused', (t) => {
  const ctx = project(t);
  const card = propose(ctx);
  const fake = Object.freeze({ person: `user:${PERSON}`, user_id: PERSON, card_id: card.id, action: 'approve', grant_ref: 'abc' });
  assert.throws(() => feed.decide(ctx.root, card.id, 'approve', { env: computerEnv(ctx), deps: ctx.deps, personGrant: fake }), (e) => e.status === 403);
  assert.throws(() => feed.decide(ctx.root, card.id, 'approve', { env: ctx.env, deps: ctx.deps, personGrant: fake }), (e) => e.status === 403,
    'a bad grant is refused even where no agent marker is set');
  assert.equal(waiting(ctx, card).needs_decision, true);
});

test('person grant: dismiss from the app records the person\'s dismissal; a grant is for one card and one action', async (t) => {
  const ctx = project(t);
  const card = propose(ctx);
  const other = propose(ctx, { as: 'writer', title: 'Thank the first ten buyers' });
  const cloud = server();

  // A grant to approve cannot dismiss, and one grant cannot take two cards.
  const approveProof = await personGrant.redeem(cloud.mint(card.id, 'approve'), { cardId: card.id, action: 'approve', deps: { redeemGrant: cloud.redeemGrant } });
  assert.throws(() => feed.dismissCards(ctx.root, [card.id], { env: computerEnv(ctx), deps: ctx.deps, personGrant: approveProof }), (e) => e.status === 403);
  const two = await decideCli(ctx, ['dismiss', card.id, other.id, '--person-grant', cloud.mint(card.id, 'dismiss')], { redeemGrant: cloud.redeemGrant });
  assert.equal(two.body.error.status, 403);
  // No grant: refused as before.
  assert.equal((await decideCli(ctx, ['dismiss', card.id], {})).body.error.status, 403);

  const { code, body } = await decideCli(ctx, ['dismiss', card.id, '--person-grant', cloud.mint(card.id, 'dismiss')], { redeemGrant: cloud.redeemGrant });
  assert.equal(code, 0, JSON.stringify(body));
  assert.deepEqual(body.dismissed, [card.id]);
  const task = tasks.getTask(ctx.db, card.source.id);
  assert.equal(task.status, 'archived');
  assert.equal(task.metadata.feed.decisions[card.id].by, `user:${PERSON}`);
  assert.equal(task.metadata.feed.decisions[card.id].via, 'person_grant');
  assert.equal(waiting(ctx, other).needs_decision, true, 'the other card is untouched');
});

test('person grant: the check always goes to the Atris server, whatever the environment says', async (t) => {
  const seen = [];
  const realFetch = globalThis.fetch;
  const saved = { api: process.env.ATRIS_API_URL, backend: process.env.ATRIS_BACKEND_URL };
  process.env.ATRIS_API_URL = 'http://127.0.0.1:9/api';
  process.env.ATRIS_BACKEND_URL = 'http://127.0.0.1:9';
  globalThis.fetch = async (url, init) => {
    seen.push({ url: String(url), redirect: init.redirect });
    return new Response(JSON.stringify({ detail: 'no' }), { status: 403, headers: { 'Content-Type': 'application/json' } });
  };
  t.after(() => {
    globalThis.fetch = realFetch;
    if (saved.api === undefined) delete process.env.ATRIS_API_URL; else process.env.ATRIS_API_URL = saved.api;
    if (saved.backend === undefined) delete process.env.ATRIS_BACKEND_URL; else process.env.ATRIS_BACKEND_URL = saved.backend;
  });
  await assert.rejects(personGrant.redeem(`${'A'.repeat(32)}~${'B'.repeat(43)}`, { cardId: 'task:x', action: 'approve' }), (e) => e.status === 403);
  assert.deepEqual(seen, [{ url: 'https://api.atris.ai/api/element/decision-grants/redeem', redirect: 'error' }]);
});

test('person grant: approving finished work runs the accept check as the person, without the agent markers', async (t) => {
  const ctx = project(t);
  const id = tasks.addTask(ctx.db, { workspaceRoot: ctx.root, title: 'Rewrite the welcome note', status: 'review', claimedBy: 'writer' }).id;
  const card = feed.listCards(ctx.root, { filter: 'all', limit: 100, env: ctx.env }).cards.find((c) => c.source.id === id);
  const cloud = server();
  const seen = [];
  const accept = (_root, taskId, actor, { env }) => { seen.push({ taskId, actor, marked: Boolean(env.ATRIS_AGENT_ID) }); return { ok: true }; };
  const { code, body } = await decideCli(ctx, ['decide', card.id, 'approve', '--person-grant', cloud.mint(card.id, 'approve')], { redeemGrant: cloud.redeemGrant, accept });
  assert.equal(code, 0, JSON.stringify(body));
  assert.equal(body.outcome.reason, 'accepted');
  assert.deepEqual(seen, [{ taskId: id, actor: `user:${PERSON}`, marked: false }]);
});

test('person grant: listed from an agent session, a card shows its own reason first, the agent reason only when nothing else holds it', (t) => {
  const ctx = project(t);
  const card = propose(ctx);
  const agentView = (id) => feed.listCards(ctx.root, { filter: 'all', limit: 100, env: computerEnv(ctx) }).cards.find((c) => c.id === id);
  assert.match(agentView(card.id).cannot_decide_reason, /Only a person can decide/);
  feed.decide(ctx.root, card.id, 'approve', { env: ctx.env, deps: ctx.deps });
  const after = feed.readCard(ctx.root, card.id, { env: computerEnv(ctx) });
  assert.equal(after.can_decide, false);
  assert.doesNotMatch(after.cannot_decide_reason, /Only a person/);
});

test('person grant: a grant minted for another business is refused when this workspace is bound to a business', async (t) => {
  const fs = require('fs');
  const path = require('path');
  const ctx = project(t);
  fs.mkdirSync(path.join(ctx.root, '.atris'), { recursive: true });
  fs.writeFileSync(path.join(ctx.root, '.atris', 'business.json'), JSON.stringify({ business_id: 'biz-b' }), 'utf8');
  const card = propose(ctx);
  const cloud = server();
  const wrongBizGrant = cloud.mint(card.id, 'approve');
  const { code, body } = await decideCli(ctx, ['decide', card.id, 'approve', '--person-grant', wrongBizGrant], { redeemGrant: cloud.redeemGrant });
  assert.equal(code, 1);
  assert.match(body.error.message, /could not be checked/i);
  assert.equal(feed.readCard(ctx.root, card.id, { env: ctx.env }).decision, null);
});

test('person grant: dismiss --undo rejects before redeeming so the grant is not burned', async (t) => {
  const ctx = project(t);
  const card = propose(ctx);
  let calls = 0;
  const { code } = await decideCli(
    ctx,
    ['dismiss', card.id, '--undo', '--person-grant', `${'A'.repeat(32)}~${'B'.repeat(43)}`],
    { redeemGrant: async () => { calls += 1; return { ok: true }; } },
  );
  assert.equal(code, 1);
  assert.equal(calls, 0);
});
