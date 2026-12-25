'use strict';

// What a person does in the Atris app works on a computer whose commands run as
// an agent, only with a grant the Atris server checks (lib/person-grant.js).
// The server here is a stand-in with the real one's rules: minted for one card
// and one action, or for the exact words of one command, two minutes, used once
// (backend services/element_decision_grant.py).

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const tasks = require('../lib/task-db');
const feed = require('../lib/feed-core');
const room = require('../lib/feed-room');
const personGrant = require('../lib/person-grant');
const { run } = require('../commands/decision-feed');
const { project } = require('./helpers/feed-project');

const PERSON = '4f1c2b9a-0d3e-4a55-9c1f-2b7e6d8a1c00';
// The server's own count of a command's words, written out here so the code under test is never its own judge.
const digestOf = (words) => crypto.createHash('sha256').update(words.join('\0')).digest('hex');

function server({ now = () => Date.now() } = {}) {
  const grants = new Map();
  const calls = [];
  return {
    calls,
    mint(cardId, action, { ttlMs = 120 * 1000, userId = PERSON, businessId = 'biz-1', digest } = {}) {
      const grant = `${crypto.randomBytes(24).toString('base64url')}~${crypto.randomBytes(32).toString('base64url')}`;
      grants.set(grant, { cardId, action, digest, userId, businessId, expires: now() + ttlMs, used: false });
      return grant;
    },
    mintFor(words, options) { return this.mint('', 'act', { ...options, digest: digestOf(words) }); },
    async redeemGrant(body) {
      calls.push(body);
      const found = grants.get(body.grant);
      if (!found || found.used) return { ok: false };
      found.used = true; // burned on any use, as the server does
      if (now() >= found.expires || found.cardId !== body.card_id || found.action !== body.action || found.digest !== body.digest) return { ok: false };
      return { ok: true, user_id: found.userId, business_id: found.businessId, card_id: found.cardId, action: found.action, ...(found.digest ? { digest: found.digest } : {}) };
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
  return { ...ctx.env, ATRIS_AGENT_ID: 'workspace-7', ATRIS_FEED_MEMBER_GAP_SECONDS: '0' };
}

function propose(ctx, fields = {}) {
  return feed.proposeCard(ctx.root, { as: 'scout', title: 'Call the ten oldest leads', why: 'Old leads answer more often', env: ctx.env, ...fields }).card;
}

function waiting(ctx, card) {
  return feed.listCards(ctx.root, { filter: 'all', limit: 100, env: ctx.env }).cards.find((c) => c.id === card.id);
}

const decideCli = (ctx, args, deps) => send(ctx, [...args, '--json'], null, deps);

// One command as the server sends it: its words, then the grant for exactly those words.
async function send(ctx, words, grant, deps) {
  const streamed = [];
  const out = await captured(() => run(grant ? [...words, '--person-grant', grant] : words,
    { cwd: ctx.root, env: computerEnv(ctx), deps: { ...ctx.deps, ...deps }, write: (line) => streamed.push(line) }));
  return { code: out.code, text: out.text + streamed.join(''), body: out.text ? JSON.parse(out.text) : null };
}

// Everything the project keeps: its files and its tasks.
function kept(ctx) {
  const files = fs.readdirSync(ctx.root, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile())
    .map((entry) => path.join(entry.parentPath, entry.name)).sort().map((file) => `${file}\n${fs.readFileSync(file, 'utf8')}`);
  return [...files, ...['tasks', 'task_events'].map((table) => JSON.stringify(ctx.db.prepare(`SELECT * FROM ${table}`).all()))].join('\n');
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

test('words grant: every feed command only a person may run works with a grant for exactly its words, and keeps who that was', async (t) => {
  const ctx = project(t);
  const cloud = server();
  Object.assign(ctx.deps, { spawnHost: () => null, spawnTagged: () => null,
    answer: () => 'I can start now.\nCHOICES ["Start now", "Wait a week"]\nREVISE {"title": "Call the five oldest leads"}' });
  const [idea, other, one, two, line] = ['Call the ten oldest leads', 'Print a small price card', 'Plan the winter market', 'Thank the first buyers', 'Write a gift guide'].map((title) => propose(ctx, { title }));
  for (const card of [one, two, line]) feed.decide(ctx.root, card.id, 'approve', { env: ctx.env, deps: ctx.deps });
  ctx.db.prepare('UPDATE tasks SET created_at = created_at - 60000').run(); // old enough to be scrolled past
  const post = room.say(ctx.root, { text: 'I want buyers to come back', env: ctx.env, deps: ctx.deps }).card;
  const said = room.reply(ctx.root, post.id, 'Send each buyer a note in spring.', { as: 'writer', fromAsk: true, env: ctx.env, deps: ctx.deps }).reply;
  const taught = require('../lib/feed-digest').addNote(ctx.root, { text: 'The owner likes short notes.', scope: 'team', from: 'a card' });

  const only = async (words, worked) => {
    const before = kept(ctx);
    assert.equal((await send(ctx, words)).body.error.status, 403, `${words.join(' ')} is refused without a grant`);
    assert.equal(kept(ctx), before, `${words.join(' ')} without a grant changes nothing`);
    const grant = cloud.mintFor(words);
    const out = await send(ctx, words, grant, cloud);
    assert.ok(out.code === 0 && worked(out.body), `${words.join(' ')} -> ${out.text}`);
    for (const half of grant.split('~')) assert.ok(!(out.text + kept(ctx)).includes(half), 'the grant is never shown or kept');
  };
  for (const [words, worked] of [
    [['theme', 'set', '--json', '--', 'Reach one hundred happy buyers'], (b) => b.theme.text === 'Reach one hundred happy buyers'],
    [['member', 'off', '--json', '--', 'closer'], (b) => b.on === 2],
    [['member', 'on', '--json', '--', 'closer'], (b) => b.on === 3],
    [['settings', 'set', 'default-engine', '--json', '--', 'claude'], (b) => b.default_engine === 'claude'],
    [['settings', 'set', 'standing-yes', 'off', '--json'], (b) => b.standing_yes.on === false],
    [['notes', 'forget', '--json', '--', taught.id], (b) => b.forgot.id === taught.id],
    [['say', '--json', '--', 'Two lines\nand a \u{1F525}'], (b) => b.card.title === 'Two lines and a \u{1F525}' && b.card.author.name === 'You'],
    [['say', '--ask', '--json', '--', 'Who can call them on Friday?'], (b) => b.card.kind === 'ask'],
    [['reply', '--json', '--', post.id, 'What about gift boxes?'], (b) => b.reply.author.name === 'You'],
    [['react', '--json', '--', post.id, '\u{1F525}'], (b) => b.card.reactions[0].mine === true],
    [['work', '--reply', said.id, '--json', '--', post.id], (b) => b.work.member === 'writer'],
    [['discuss', '--json', '--', post.id], (b) => b.started],
    [['talk', '--json', '--', idea.id, 'Can you start tomorrow?'], (b) => b.reply.from.id === 'agent:scout' && b.card.title === 'Call the five oldest leads' && b.card.can_decide],
    [['talk', '--choose', 'c1', '--json', '--', idea.id], (b) => b.message.text === 'Start now' && b.message.from.name === 'You'],
    [['talk', '--member', 'closer', '--json', '--', idea.id, 'What would you charge?'], (b) => b.said.author.name === 'You' && b.reply.author.id === 'agent:closer' && b.card.can_decide],
    [['ping', '--reason', 'refresh', '--json', '--', 'writer'], (b) => b.pinged === 1],
    [['more', '--json'], (b) => b.pinged > 0],
    [['pass', '--json', '--', idea.id], (b) => b.passed === 1],
    [['dismiss', '--json', '--', other.id, post.id], (b) => b.dismissed.length === 2],
    [['dismiss', '--undo', '--json', '--', post.id], (b) => b.restored[0] === post.id],
    [['move', line.id, '--to', '1', '--json'], (b) => b.position === 1],
    [['unqueue', '--json', '--', line.id], (b) => b.card.needs_decision],
    [['repair', '--json'], (b) => b.ok],
    [['setup', '--json'], (b) => b.asks.waiting],
    [['setup', 'skip', '--json'], (b) => b.skipped],
    [['start', '--json', '--', ctx.root], (b) => b.folder === ctx.root],
  ]) await only(words, worked);

  // A post stays "You" on this computer. Beside it is who the server said it was, and never on a teammate's words.
  const saved = (name) => JSON.parse(fs.readFileSync(path.join(ctx.root, '.atris', 'state', 'feed', name), 'utf8'));
  const message = ctx.db.prepare("SELECT payload FROM task_events WHERE event_type = 'message'").all().map((row) => JSON.parse(row.payload));
  const notes = room.readNotes(ctx.root);
  const comments = Object.values(room.readSocial(ctx.root)).flatMap((entry) => entry.replies || []);
  for (const record of [
    notes.find((note) => note.text.startsWith('Two lines')), comments.find((reply) => reply.text === 'What about gift boxes?'),
    saved('work.json')[post.id][0], saved('discussions.json')[post.id].rounds[0], message.find((m) => m.content === 'Start now').feed,
  ]) assert.deepEqual([record.person, record.via, /^[0-9a-f]{12}$/.test(record.person_grant)], [`user:${PERSON}`, 'person_grant', true], JSON.stringify(record));
  assert.equal(Object.values(tasks.getTask(ctx.db, other.source.id).metadata.feed.decisions)[0].by, `user:${PERSON}`, 'a decision among several is that person\'s');
  for (const record of [...notes, ...comments, ...message.map((m) => m.feed)]) if (/^agent:/.test(record.by) || record.from === 'member') assert.equal(record.person, undefined, JSON.stringify(record));
  await only(['clear', '--confirm', '--json'], (b) => b.cleared);
});

test('words grant: other words, another business, a second or late use, or a command it is not for is refused and nothing changes', async (t) => {
  const ctx = project(t);
  const cloud = server();
  const card = propose(ctx);
  fs.mkdirSync(path.join(ctx.root, '.atris'), { recursive: true });
  fs.writeFileSync(path.join(ctx.root, '.atris', 'business.json'), JSON.stringify({ business_id: 'biz-1' }));
  const say = ['say', '--json', '--', 'Thank the first ten buyers'];
  const spent = cloud.mintFor(say);
  assert.equal((await send(ctx, say, spent, cloud)).code, 0);
  const next = ['say', '--json', '--', 'Who grows the best roses?'];
  const before = kept(ctx);
  const own = (words) => [words, cloud.mintFor(words)];
  for (const [why, [words, grant], answer] of [
    ['a changed word', [['say', '--json', '--', 'Who grows the worst roses?'], cloud.mintFor(next)]],
    ['a changed flag', [['say', '--ask', '--json', '--', 'Who grows the best roses?'], cloud.mintFor(next)]],
    ['the same words split another way', [['say', '--json', '--', 'Who grows', 'the best roses?'], cloud.mintFor(next)]],
    ['another business', [next, cloud.mintFor(next, { businessId: 'biz-2' })]],
    ['a second use', [say, spent]],
    ['a late one', [say, cloud.mintFor(say, { ttlMs: 0 })]],
    ['a yes on a card', [next, cloud.mint(card.id, 'approve')]],
    ['deciding a card', own(['decide', card.id, 'approve', '--json'])],
    ['dismissing one card', own(['dismiss', card.id, '--json'])],
    ['speaking as a teammate', own(['say', '--as', 'scout', '--json', '--', 'I found two new buyers.'])],
    ['the background half', own(['discuss', '--run', '--json', '--', card.id, 'abc'])],
    ['a command that is for anyone', own(['cards', '--json'])],
    ['an answer for other words', own(next), { digest: digestOf(say) }],
    ['an answer that names no words', own(next), { digest: undefined }],
    ['an answer for a card', own(next), { card_id: card.id }],
    ['an answer that names no person', own(next), { user_id: 'agent:scout' }],
  ]) {
    const out = await send(ctx, words, grant, { redeemGrant: async (body) => ({ ...(await cloud.redeemGrant(body)), ...answer }) });
    assert.deepEqual([out.code, out.body.error && out.body.error.status, out.body.error && out.body.error.code], [1, 403, 'person_grant'], `${why} -> ${out.text}`);
    assert.equal(kept(ctx), before, why);
  }
  assert.equal((await send(ctx, next, cloud.mintFor(next), { redeemGrant: async () => { throw new Error('offline'); } })).body.error.status, 503);
  assert.equal(kept(ctx), before);
});

test('words grant: the digest is fixed, and only the environment that command was handed is the person, never a copy or a child', async (t) => {
  const ctx = project(t);
  const cloud = server();
  const env = computerEnv(ctx);
  // Worked out in Python, so the server and this command line cannot drift apart unnoticed.
  for (const [words, digest] of [
    [['react', '--json', '--', 'post:01ABC', '\u{1F525}'], '057af1d9af2f7a0edef52c991438a9aa1e037ee807b71fbf399f098f5606a9cf'],
    [['say', '--ask', '--json', '--', 'Who can call them?\nI am free on Friday.'], '2339ff17cf1b5bdc94ed072c63b064152ccdd39d93578162211131db5c957aa8'],
  ]) {
    const grant = cloud.mintFor(words);
    const own = await personGrant.actAs(grant, words, { env, deps: cloud });
    assert.deepEqual(cloud.calls.at(-1), { grant, card_id: '', action: 'act', digest });
    assert.deepEqual(feed.viewerOf(own), { agent: '', person: 'user:owner', actor: `user:${PERSON}`, via: 'person_grant', grant_ref: digestOf([grant]).slice(0, 12) });
    assert.deepEqual({ ...own }, env, 'nothing in it says so, so a child inherits nothing');
    for (const copy of [env, { ...own }, Object.create(own)]) assert.equal(feed.viewerOf(copy).agent, 'ATRIS_AGENT_ID');
    const child = require('node:child_process').spawnSync(process.execPath, [path.join(__dirname, '..', 'bin', 'atris.js'), 'feed', 'say', '--json', '--', 'Hello'], { cwd: ctx.root, env: own, encoding: 'utf8' });
    assert.equal(JSON.parse(child.stdout).error.status, 403);
  }
});

test('words grant: teammates answer in the background and in the person\'s own process as themselves, and no agent can start them', async (t) => {
  const ctx = project(t);
  const cloud = server();
  const halves = [];
  Object.assign(ctx.deps, {
    spawnHost: (_root, ...round) => { halves.push(['discuss', '--run', '--json', '--', ...round]); },
    spawnTagged: (_root, ...round) => { halves.push(['discuss', '--run', '--tagged', '--json', '--', ...round]); },
    answer: (prompt) => (/You are Atris, the host/.test(prompt) ? 'PICK writer: the words'
      : /thinking up ideas/.test(prompt) ? 'IDEA\nTITLE: Print a small price card\nWHY: Clear prices sell more\nEND\n'
        : `${/You are (\w+)/.exec(prompt)[1]} would ask three buyers about it first.`),
  });
  const sent = async (...words) => { const out = await send(ctx, words, cloud.mintFor(words), cloud); assert.equal(out.code, 0, out.text); return out.body; };
  const names = (id) => room.replies(ctx.root, id, { env: ctx.env }).replies.map((reply) => reply.author.id);
  const team = require('../lib/feed-team');
  const acting = new Set(); // whose environment a teammate's own work is handed
  for (const name of ['answerTalk', 'askMember']) { const real = team[name]; t.mock.method(team, name, (root, options) => { acting.add(feed.viewerOf(options.env).agent); return real(root, options); }); }
  const { card } = await sent('say', '--json', '--', 'How do we bring buyers back?');
  await sent('discuss', '--json', '--', card.id);
  // On its own an agent can neither ask a teammate nor pass itself off as a round.
  assert.equal((await send(ctx, ['talk', '--member', 'scout', '--json', '--', card.id])).body.error.code, 'agent_caller');
  await assert.rejects(team.askMember(ctx.root, { member: 'scout', cardId: card.id, round: { root: ctx.root, cardId: card.id, member: 'scout' }, env: computerEnv(ctx), deps: ctx.deps }), (e) => e.status === 403);
  await send(ctx, halves[0]);
  await sent('reply', '--json', '--', card.id, '@closer what would you charge?');
  for (const half of [halves[1], ...halves]) await send(ctx, half); // again: a round runs once
  assert.deepEqual(names(card.id), ['agent:writer', 'user:owner', 'agent:closer']);
  // --stream runs the teammates in the person's own process.
  const second = (await sent('say', '--json', '--', 'Should we open on Sundays?')).card;
  await sent('discuss', '--stream', '--json', '--', second.id);
  assert.deepEqual(names(second.id), ['agent:writer']);
  await sent('ping', '--stream', '--json', '--', 'scout');
  const made = feed.listCards(ctx.root, { filter: 'all', env: ctx.env }).cards.find((c) => c.title === 'Print a small price card');
  assert.equal(tasks.getTask(ctx.db, made.source.id).metadata.feed.created_by, 'agent:scout', 'an idea a teammate had is never the person\'s');
  await sent('talk', '--json', '--', made.id, 'When can you start?');
  assert.deepEqual([...acting], ['ATRIS_AGENT_ID'], 'the computer\'s agent, never the person');
});
