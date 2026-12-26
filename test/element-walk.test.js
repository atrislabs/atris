'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFile, execFileSync } = require('node:child_process');
const { promisify } = require('node:util');
const { project } = require('./helpers/feed-project');
const element = require('../commands/element');
const feed = require('../lib/feed-core');
const room = require('../lib/feed-room');
const cycle = require('../lib/element-cycle');

const bin = path.resolve(__dirname, '../bin/atris.js');
const evidence = [{ type: 'test', ref: 'checkout receipt', label: 'checkout check', excerpt: 'saved cart survived a restart' }];
const timeZone = 'America/New_York';
const state = (ctx, name) => path.join(ctx.root, '.atris/state/feed', name);
const history = ctx => fs.readFileSync(state(ctx, 'walk/owner/history.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
const encode = payload => Buffer.from(JSON.stringify(payload)).toString('base64');
const setCycle = ctx => fs.writeFileSync(path.join(ctx.root, 'atris/element-feed-cycle.json'), JSON.stringify({ cycle: 'day-and-night', timeZone }));

async function cli(ctx, args, { json = true, code = 0 } = {}) {
  const lines = [];
  const log = console.log;
  console.log = (...parts) => lines.push(parts.join(' '));
  try {
    assert.equal(await element.run(json ? [...args, '--json'] : args, { cwd: ctx.root, env: ctx.env, deps: ctx.deps }), code, lines.join('\n'));
  } finally { console.log = log; }
  return json ? JSON.parse(lines.join('\n')) : lines.join('\n');
}

function payload() {
  return { text: 'Customers can resume their orders.', as: 'writer', result: {
    v: 1, project: 'store', worker: 'scout', finished_at: '2026-03-07T23:00:00.000Z', why: 'Their cart stays saved.',
    key: 'store:cart:1', decision_needed: { question: 'Open it to everyone?' }, evidence: structuredClone(evidence),
  } };
}

test('structured results preserve authorship, finish time, evidence and honest proof across real CLI retries', async t => {
  const ctx = project(t);
  const p = payload();
  const args = ['element', 'result', '--payload-b64', encode(p), '--json'];
  const results = await Promise.all(Array.from({ length: 4 }, async () => {
    const { stdout } = await promisify(execFile)(process.execPath, [bin, ...args], { cwd: ctx.root, env: ctx.env });
    return JSON.parse(stdout);
  }));
  assert.equal(results.filter(row => !row.replayed).length, 1);
  assert.equal(new Set(results.map(row => row.card_id)).size, 1);
  const [note] = room.readNotes(ctx.root);
  assert.deepEqual(note.result, p.result);
  const card = feed.listCards(ctx.root, { env: ctx.env }).cards[0];
  assert.equal(card.author.id, 'agent:writer');
  assert.deepEqual(card.recap_by, card.author);
  assert.equal(card.worker, 'scout');
  assert.equal(card.project, p.result.project);
  assert.equal(card.finished_at, p.result.finished_at);
  assert.equal(card.why, p.result.why);
  assert.deepEqual(card.evidence, evidence);
  assert.equal(card.detail, evidence[0].label);
  assert.equal(card.needs_decision, true);
  assert.equal(card.decision_question, p.result.decision_needed.question);
  assert.equal(card.result_key, p.result.key);
  assert.equal(card.proof.status, 'none');
  const second = await cli(ctx, ['result', p.text, '--project', 'store', '--worker', ' ', '--key', 'different']);
  assert.equal(second.replayed, false);
  assert.equal(second.card.worker, null);
  assert.equal(second.card.finished_at, new Date(second.card.finished_at).toISOString());
  const plainRetry = await cli(ctx, ['result', p.text, '--project', 'store'], { code: 1 });
  assert.equal(plainRetry.error.code, 'near_copy');
  assert.equal(room.readNotes(ctx.root).length, 2);
});

test('every structured string is checked before storage, preview or transport, including text past the excerpt cap', async t => {
  const ctx = project(t);
  const secret = 'password=' + 'sample-for-test';
  for (const field of ['text', 'as', 'by', 'project', 'worker', 'key', 'finished_at', 'why', 'question', 'ref', 'label', 'excerpt']) {
    const p = payload();
    if (['as', 'by', 'text'].includes(field)) p[field] = secret;
    else if (field === 'question') p.result.decision_needed.question = secret;
    else if (['ref', 'label', 'excerpt'].includes(field)) p.result.evidence[0][field] = 'x '.repeat(610) + secret;
    else p.result[field] = secret;
    const out = await cli(ctx, ['result', '--payload-b64', encode(p)], { code: 1 });
    assert.equal(out.error.code, 'holds_key', field);
    assert.ok(!JSON.stringify(out).includes(secret));
  }
  ctx.deps.runRemote = () => assert.fail('a rejected payload reached transport');
  for (const flags of [[], ['--dry-run']]) {
    const out = await cli(ctx, ['publish', '--summary', 'Ready.', '--why', secret, '--to', 'walk-test', ...flags], { code: 1 });
    assert.equal(out.error.code, 'holds_key');
  }
  assert.equal(room.readNotes(ctx.root).length, 0);
  assert.equal((await cli(ctx, ['result', '--payload-b64', '{bad'], { code: 1 })).ok, false);
  const p = payload();
  p.result.evidence.push(...Array(5).fill(evidence[0]));
  assert.equal((await cli(ctx, ['result', '--payload-b64', encode(p)], { code: 1 })).ok, false);
  const file = path.join(ctx.root, 'proof.json');
  fs.writeFileSync(file, JSON.stringify([{ ...evidence[0], excerpt: 'a'.repeat(1300) }]));
  const out = await cli(ctx, ['result', 'Three checks landed.', '--project', 'store', '--run', 'run 1', '--test', 'check 1', '--evidence-file', 'proof.json']);
  assert.deepEqual(out.card.evidence.map(item => item.type), ['test', 'run', 'test']);
  assert.equal(out.card.evidence[0].excerpt.length, 1200);
});

test('half days follow the local calendar including year rollover and both offset changes', t => {
  const ctx = project(t);
  const cards = [{ id: 'old' }];
  assert.equal(cycle.readCycleConfig(ctx.root), null);
  assert.equal(cycle.filterCycleCards(ctx.root, cards, Date.now()).kept, cards);
  fs.writeFileSync(path.join(ctx.root, 'atris/element-feed-cycle.json'), '{"cycle":"weekly"}');
  assert.equal(cycle.readCycleConfig(ctx.root), null);
  setCycle(ctx);
  assert.deepEqual(cycle.readCycleConfig(ctx.root), { cycle: 'day-and-night', timeZone });
  function boundary(at, key, next) {
    assert.equal(cycle.halfDayKey(Date.parse(at), timeZone), key);
    assert.equal(cycle.nextBoundaryMs(Date.parse(at), timeZone), Date.parse(next));
  }
  boundary('2026-01-01T10:59:59.999Z', '2025-12-31:night', '2026-01-01T11:00Z');
  boundary('2026-12-10T11:00Z', '2026-12-10:day', '2026-12-10T23:00Z');
  boundary('2026-12-10T22:59:59.999Z', '2026-12-10:day', '2026-12-10T23:00Z');
  boundary('2026-12-10T23:00Z', '2026-12-10:night', '2026-12-11T11:00Z');
  boundary('2026-03-07T23:00Z', '2026-03-07:night', '2026-03-08T10:00Z');
  boundary('2026-03-08T10:00Z', '2026-03-08:day', '2026-03-08T22:00Z');
  boundary('2026-10-31T22:00Z', '2026-10-31:night', '2026-11-01T11:00Z');
  boundary('2026-11-01T05:30Z', '2026-10-31:night', '2026-11-01T11:00Z');
  boundary('2026-11-01T06:30Z', '2026-10-31:night', '2026-11-01T11:00Z');
});

test('arrival controls the default feed, open decisions carry cleanly, deltas and other shelves bypass the cycle', async t => {
  const ctx = project(t);
  setCycle(ctx);
  const p = payload().result;
  const rows = [
    ['000000000001', '2026-12-10T22:55Z', 'Old note.', null],
    ['000000000002', '2026-12-10T22:55Z', 'Please choose.', p],
    ['000000000003', '2026-12-10T23:05Z', 'Just arrived.', { ...p, finished_at: '2026-12-10T22:50Z', decision_needed: null }],
    ['000000000004', '2026-12-11T11:00Z', 'Tomorrow.', p],
  ].map(([id, at, text, result]) => ({ id, at, by: 'agent:writer', kind: 'post', text, ...(result ? { result } : {}) }));
  const now = Date.parse('2026-12-10T23:06Z');
  fs.mkdirSync(path.dirname(room.notesFile(ctx.root)), { recursive: true });
  fs.writeFileSync(room.notesFile(ctx.root), rows.map(row => JSON.stringify(row)).join('\n') + '\n');
  fs.writeFileSync(room.socialFile(ctx.root), JSON.stringify({ 'post:000000000001': { updated_at: '2026-12-10T23:06Z', replies: [{ by: 'user:owner', text: 'Late reply.' }] } }));
  const list = options => feed.listCards(ctx.root, { env: ctx.env, now, ...options }).cards;
  assert.deepEqual(list({}).map(c => c.title), ['Please choose.', 'Just arrived.']);
  assert.equal(list({})[0].carried_over, true);
  const decision = { created_at: rows[1].at, needs_decision: true };
  assert.notEqual(cycle.filterCycleCards(ctx.root, [decision], now).kept[0], decision);
  assert.equal(decision.carried_over, undefined);
  assert.ok(list({ since: '2026-12-10T23:00Z' }).some(c => c.title === 'Old note.'));
  const filters = ['working', 'done', 'parked', 'dismissed', 'needs_decision'];
  const shelves = filters.map(filter => list({ filter }));
  const file = path.join(ctx.root, 'atris/element-feed-cycle.json');
  fs.unlinkSync(file);
  assert.deepEqual(filters.map(filter => list({ filter })), shelves);
  setCycle(ctx);
  ctx.deps.now = () => now;
  const delivered = await cli(ctx, ['walk', 'next', '--no-bg']);
  const second = await cli(ctx, ['walk', 'next', '--heard', delivered.card.id, '--no-bg']);
  assert.deepEqual(new Set([delivered.card.title, second.card.title]), new Set(['Please choose.', 'Just arrived.']));
  assert.equal((await cli(ctx, ['walk', 'next', '--heard', second.card.id, '--no-bg'])).reason, 'all_heard');
});

test('two fresh results play once with offline evidence, fast handoff, honest replay and dropped-session recovery', async t => {
  const ctx = project(t);
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() }); // Same arrival time, the question leads.
  const results = [];
  for (const [i, title] of ['Returns are easier.', 'Carts stay saved.'].entries()) {
    const args = ['result', title, '--project', 'store', '--as', 'writer', '--key', 'store:' + i, '--evidence', JSON.stringify(evidence),
      ...(i ? ['--worker', 'scout', '--why', 'Customers can come back later.', '--decision', 'Open it to everyone?'] : [])];
    results.push(await cli(ctx, args));
    assert.equal((await cli(ctx, args)).replayed, true);
  }
  assert.equal(room.readNotes(ctx.root).length, 2);
  const realList = feed.listCards;
  let reads = 0;
  t.mock.method(feed, 'listCards', (...args) => { reads++; return realList(...args); });
  const ahead = await cli(ctx, ['walk', 'prefetch']);
  assert.equal(reads, 1);
  assert.equal(ahead.ahead_count, 2);
  assert.equal(ahead.cards[0].created_at, ahead.cards[1].created_at);
  assert.deepEqual(ahead.cards.map(c => c.evidence), [evidence, evidence]);
  for (const name of ['history.jsonl', 'handed.json']) assert.ok(!fs.existsSync(state(ctx, 'walk/owner/' + name)));
  const order = ahead.cards.map(c => c.id);
  const next = ['walk', 'next', '--no-bg'];
  const first = await cli(ctx, next);
  assert.equal(first.card.id, order[0]);
  assert.equal(first.resumed, false);
  assert.deepEqual(first.ahead, [ahead.cards[1]]);
  assert.equal(first.card.spoken, 'scout reports: carts stay saved. customers can come back later. decision needed: open it to everyone?');
  assert.equal((await cli(ctx, next)).resumed, true);
  assert.equal((await cli(ctx, next)).card.id, first.card.id);
  assert.equal((await cli(ctx, ['walk', 'status'])).counts.handed, 1);
  const beforeOffline = reads;
  const dig = await cli(ctx, ['walk', 'dig-in']);
  assert.deepEqual(dig.evidence, evidence);
  assert.equal(dig.has_evidence, true);
  assert.equal(dig.recap_by.id, 'agent:writer');
  assert.equal(dig.worker, 'scout');
  const start = performance.now();
  const second = await cli(ctx, [...next, '--heard', order[0]]);
  const elapsed = performance.now() - start;
  assert.ok(elapsed < 150, 'cached next took ' + elapsed + ' ms');
  assert.equal(second.card.id, order[1]);
  assert.match(second.card.spoken, /^someone on store reports/);
  assert.deepEqual(second.ahead, []);
  assert.equal(reads, beforeOffline);
  ctx.deps.now = () => Date.now() + 86400000;
  assert.equal((await cli(ctx, ['walk', 'heard', order[1]])).recorded, true);
  assert.equal((await cli(ctx, ['walk', 'heard', order[1]])).duplicate, true);
  delete ctx.deps.now;
  assert.deepEqual(history(ctx).map(row => row.id), order);
  assert.equal(history(ctx)[0].card.finished_at, first.card.finished_at);
  assert.equal(history(ctx)[0].card.decision_question, first.card.decision_question);
  assert.equal((await cli(ctx, next)).reason, 'all_heard');
  assert.equal(await cli(ctx, next, { json: false }), "You're caught up.");
  const saved = fs.readFileSync(state(ctx, 'walk/owner/history.jsonl'), 'utf8');
  t.mock.method(feed, 'listCards', () => assert.fail('replay read the live feed'));
  const back = await cli(ctx, ['walk', 'back', '1']);
  assert.equal(back.replay, true);
  assert.equal(back.id, order[0]);
  assert.equal((await cli(ctx, ['walk', 'dig-in', '1'])).evidence[0].excerpt, evidence[0].excerpt);
  assert.equal((await cli(ctx, ['walk', 'dig-in'])).card_id, order[1]);
  assert.equal((await cli(ctx, ['walk', 'back'])).id, order[1]);
  assert.equal(fs.readFileSync(state(ctx, 'walk/owner/history.jsonl'), 'utf8'), saved);
  assert.ok(!fs.existsSync(state(ctx, 'walk/owner/handed.json')));
});

test('status explains each empty state and a cached batch expires exactly at the boundary', async t => {
  const ctx = project(t);
  const observe = () => cli(ctx, ['walk', 'status']);
  assert.equal((await observe()).state, 'nothing_landed');
  setCycle(ctx);
  const before = Date.parse('2026-12-10T22:59:55Z');
  ctx.deps.now = () => before;
  const writeNotes = rows => {
    fs.mkdirSync(path.dirname(room.notesFile(ctx.root)), { recursive: true });
    fs.writeFileSync(room.notesFile(ctx.root), rows.map((text, i) => JSON.stringify({
      id: (i + 1).toString(16).padStart(12, '0'), at: new Date(before - (i ? i : 86400000)).toISOString(),
      by: 'user:owner', kind: 'post', text,
    })).join('\n') + '\n');
  };
  writeNotes(['Yesterday.', '/walk prefetch', 'Dismissed.', 'Muted.', 'Fresh.']);
  const id = i => 'post:' + i.toString(16).padStart(12, '0');
  room.markHidden(ctx.root, id(3), 'user:owner');
  fs.writeFileSync(state(ctx, 'walk/owner/muted.json'), JSON.stringify([id(4)]));
  feed.setWaiting(ctx.root, { session: 'chat', title: 'Waiting', ask: 'Ready?' });
  // Align the real session with the clock used by this fixture.
  const chats = JSON.parse(fs.readFileSync(state(ctx, 'waiting.json'), 'utf8'));
  chats.entries[0].created_at = new Date(before).toISOString();
  // Waiting chats have their own 24-hour lifetime. Keep the real reader on this date too.
  t.mock.method(Date, 'now', () => before);
  fs.writeFileSync(state(ctx, 'waiting.json'), JSON.stringify(chats));
  const ready = await observe();
  assert.deepEqual(ready.counts, { total_raw: 6, in_cycle: 5, filtered_out: 5, heard: 0, available: 1, buffer_remaining: 0, handed: 0 });
  assert.deepEqual(ready.filter_reasons, { outside_cycle: 1, dismissed: 2, session_or_waiting: 1, walk_command: 1, unreadable: 0 });
  assert.equal(ready.state, 'ready');
  assert.equal(ready.cycle.time_zone, timeZone);
  assert.equal(ready.last_published_at, chats.entries[0].created_at);
  const batch = await cli(ctx, ['walk', 'prefetch']);
  assert.equal(batch.cards[0].title, 'Fresh.');
  assert.equal(batch.expires_at, '2026-12-10T23:00:00.000Z');
  assert.equal((await observe()).counts.buffer_remaining, 1);
  ctx.deps.now = () => before + 5000;
  const empty = await cli(ctx, ['walk', 'next', '--no-bg']);
  assert.equal(empty.card, null);
  assert.equal(empty.caught_up, true);
  assert.equal(empty.reason, 'filtered_out');
  assert.equal((await observe()).state, 'filtered_out');
  const short = await cli(ctx, ['walk', 'prefetch']);
  assert.equal(short.expires_at, '2026-12-10T23:00:15.000Z');
});

test('plain notes, numbered comments, caller identity, person isolation and uncached confirmations', async t => {
  const ctx = project(t, ['codex', 'scout']);
  const a = room.say(ctx.root, { as: 'codex', text: 'Bookings opened.', env: ctx.env, deps: ctx.deps }).card.id;
  const b = room.say(ctx.root, { as: 'scout', text: 'The next train arrived.', env: ctx.env, deps: ctx.deps }).card.id;
  const confirmed = await cli(ctx, ['walk', 'heard', b]);
  assert.equal(confirmed.entry.n, 1);
  const next = await cli(ctx, ['walk', 'next', '--no-bg']);
  assert.equal(next.card.id, a);
  const dig = await cli(ctx, ['walk', 'dig-in']);
  assert.equal(dig.has_evidence, false);
  assert.equal(dig.message, 'no linked evidence, this is a plain note from codex');
  const comment = await cli(ctx, ['walk', 'comment', 'Looks good.']);
  assert.equal(comment.card.id, a);
  assert.equal(comment.reply.author.id, 'user:owner');
  const unmatched = await cli(ctx, ['walk', 'comment', '42', 'bookings']);
  assert.equal(unmatched.card.id, a);
  assert.equal(unmatched.reply.text, '42 bookings');
  const earlier = await cli(ctx, ['walk', 'comment', '1', 'Thanks for the news.']);
  assert.equal(earlier.card.id, b);
  assert.equal((await cli(ctx, ['walk', 'back', '1'])).replies.at(-1).id, earlier.reply.id);
  const guest = await cli(ctx, ['walk', 'comment', '--as', 'sam', 'I saw it too.']);
  assert.equal(guest.reply.author.id, 'user:sam');
  const as = await cli(ctx, ['walk', 'comment', '--as', 'scout', 'Found a second train.']);
  assert.equal(as.reply.author.id, 'agent:scout');
  assert.equal((await cli(ctx, ['walk', 'heard', a])).entry.n, 2);
  assert.equal((await cli(ctx, ['walk', 'comment', 'Good timing.'])).card.id, a);
  assert.equal((await cli(ctx, ['walk', 'status'])).state, 'all_heard');
  ctx.env.ATRIS_WALK_PERSON = 'sam';
  assert.equal((await cli(ctx, ['walk', 'status'])).counts.available, 2);
  assert.equal((await cli(ctx, ['walk', 'status', '--person', 'owner'])).state, 'all_heard');
  await cli(ctx, ['walk', 'next', '--no-bg', '--person', '../outside']);
  assert.ok(!fs.existsSync(state(ctx, 'outside/handed.json')));
  assert.equal((await cli(ctx, ['walk', 'heard', 'missing', '--person', 'owner'], { code: 1 })).error.status, 404);
});

test('prefetch ranks beyond the first feed page, caps the batch at six and can confirm directly from an expired buffer', async t => {
  const ctx = project(t);
  const rows = Array.from({ length: 130 }, (_, i) => ({
    id: (i + 1).toString(16).padStart(12, '0'), at: new Date(Date.now() - (150 - i) * 1000).toISOString(),
    by: 'agent:writer', kind: 'post', text: 'The shop opened.',
    ...(i === 50 ? { result: payload().result } : {}),
  }));
  fs.mkdirSync(path.dirname(room.notesFile(ctx.root)), { recursive: true });
  fs.writeFileSync(room.notesFile(ctx.root), rows.map(row => JSON.stringify(row)).join('\n'));
  const batch = await cli(ctx, ['walk', 'prefetch', '--limit', '100']);
  assert.equal(batch.cards.length, 6);
  assert.equal(batch.cards[0].id, 'post:' + rows[50].id);
  assert.equal(batch.cards[1].id, 'post:' + rows.at(-1).id);
  const file = state(ctx, 'walk/owner/buffer.json');
  const buffer = JSON.parse(fs.readFileSync(file));
  assert.equal(Date.parse(buffer.expires_at) - Date.parse(buffer.fetched_at), 300000);
  assert.equal((await cli(ctx, ['walk', 'prefetch', '--limit', '1'])).cards.length, 1);
  fs.unlinkSync(room.notesFile(ctx.root));
  ctx.deps.now = () => Date.parse(buffer.expires_at) + 900000;
  assert.equal((await cli(ctx, ['walk', 'heard', batch.cards[0].id])).recorded, true);
  assert.equal((await cli(ctx, ['walk', 'next', '--no-bg'])).reason, 'nothing_landed');
});

test('publishing ships only encoded data, captures real git evidence and resumes a partially acknowledged sweep', async t => {
  const ctx = project(t);
  const git = (...args) => execFileSync('git', args, { cwd: ctx.root, env: ctx.env, encoding: 'utf8' }).trim();
  git('init', '-q');
  git('config', 'user.name', 'Walk Test');
  git('config', 'user.email', 'walk@example.test');
  const refs = [];
  for (const [i, title] of ['Cart restored.', 'Cart restored.', 'Orders saved.'].entries()) {
    fs.writeFileSync(path.join(ctx.root, 'cart.txt'), 'cart ' + i);
    git('add', 'cart.txt');
    git('-c', 'commit.gpgsign=false', 'commit', '-qm', title);
    refs.push(git('rev-parse', 'HEAD'));
  }
  const sent = [];
  ctx.deps.runRemote = async (business, command) => {
    assert.equal(business, 'atris-labs');
    const matched = /^atris element result --payload-b64 ([A-Za-z0-9+/=]+) --json$/.exec(command);
    assert.ok(matched);
    sent.push(JSON.parse(Buffer.from(matched[1], 'base64').toString()));
    const { stdout } = await promisify(execFile)(process.execPath, [bin, 'element', 'result', '--payload-b64', matched[1], '--json'],
      { cwd: ctx.root, env: ctx.env });
    return JSON.parse(stdout);
  };
  const args = ['publish', '--to', 'atris-labs', '--project', 'shop', '--as', 'writer', '--worker', 'scout'];
  const flag = ['--summary', 'Carts are saved.', '--commit', refs[0], '--why', "it's ready; echo \"hello\"", '--key', 'cart:1'];
  const preview = await cli(ctx, [...args, ...flag, '--dry-run']);
  assert.equal(sent.length, 0);
  assert.match(preview.payloads[0].result.evidence[0].excerpt, /Cart restored\.[\s\S]*cart\.txt/);
  const posted = await cli(ctx, [...args, ...flag]);
  assert.equal(posted.published, 1);
  assert.deepEqual(sent[0].result.evidence, preview.payloads[0].result.evidence);
  const cursor = state(ctx, 'publish-cursor.json');
  const sweep = [...args, '--from-shipped', '--hours', '1'];
  const dry = await cli(ctx, [...sweep, '--limit', '2', '--dry-run']);
  assert.equal(dry.payloads.length, 2);
  assert.equal(fs.existsSync(cursor), false);
  const transport = ctx.deps.runRemote;
  let calls = 0;
  ctx.deps.runRemote = (...argv) => ++calls === 2 ? { ok: false } : transport(...argv);
  assert.equal((await cli(ctx, sweep, { code: 1 })).error.status, 502);
  assert.equal(JSON.parse(fs.readFileSync(cursor))['atris-labs'].length, 1);
  ctx.deps.runRemote = transport;
  assert.equal((await cli(ctx, [...sweep, '--limit', '1'])).published, 1);
  assert.equal((await cli(ctx, sweep)).published, 1);
  assert.equal((await cli(ctx, sweep)).published, 0);
  assert.equal((await cli(ctx, [...sweep, '--key', 'renamed'])).published, 0);
  assert.deepEqual(new Set(sent.slice(1).map(row => row.result.evidence[0].ref)), new Set(refs));
  const other = await cli(ctx, [...sweep, '--to', 'other', '--dry-run']);
  assert.equal(other.payloads.length, 3);
});

test('concurrent hears serialize and the python compatibility entry point preserves the arguments', async t => {
  const ctx = project(t);
  const { card_id } = await cli(ctx, ['result', 'The shop opened.', '--project', 'shop']);
  await cli(ctx, ['walk', 'next', '--no-bg']);
  const calls = await Promise.all(Array.from({ length: 4 }, async () => {
    const { stdout } = await promisify(execFile)(process.execPath, [bin, 'element', 'walk', 'heard', card_id, '--json'], { env: ctx.env, cwd: ctx.root });
    return JSON.parse(stdout);
  }));
  assert.equal(calls.filter(out => out.recorded).length, 1);
  assert.equal(history(ctx).length, 1);
  const shim = path.resolve(__dirname, '../scripts/element-walk-shim.py');
  assert.ok(require('../package.json').files.includes('scripts/element-walk-shim.py'));
  const env = { ...ctx.env, PATH: path.dirname(bin) + path.delimiter + ctx.env.PATH };
  const { stdout } = await promisify(execFile)('python3', [shim, 'next', '--no-bg', '--json'], { cwd: ctx.root, env });
  assert.equal(JSON.parse(stdout).reason, 'all_heard');
});

test('detached read-ahead replenishes only the buffer and leaves a dropped handoff intact', async t => {
  const ctx = project(t);
  for (let i = 0; i < 8; i++) {
    await cli(ctx, ['result', 'A new order landed.', '--project', 'store', '--key', 'order:' + i]);
  }
  await cli(ctx, ['walk', 'prefetch', '--limit', '1']);
  delete ctx.env.ATRIS_WALK_NO_BG;
  const hand = await cli(ctx, ['walk', 'next']);
  const file = state(ctx, 'walk/owner/buffer.json');
  const deadline = Date.now() + 5000;
  let cards = [];
  while (!cards.length && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 20));
    cards = JSON.parse(fs.readFileSync(file)).cards;
  }
  assert.equal(cards.length, 6);
  assert.ok(cards.every(card => card.id !== hand.card.id));
  assert.ok(!fs.existsSync(state(ctx, 'walk/owner/history.jsonl')));
  const resume = await cli(ctx, ['walk', 'next', '--no-bg']);
  assert.equal(resume.card.id, hand.card.id);
  assert.deepEqual(resume.ahead, cards);

  // An interrupted confirmation can leave the old handoff after the append.
  const handedFile = state(ctx, 'walk/owner/handed.json');
  const stale = fs.readFileSync(handedFile);
  await cli(ctx, ['walk', 'heard', hand.card.id]);
  fs.writeFileSync(handedFile, stale);
  assert.equal((await cli(ctx, ['walk', 'heard', hand.card.id])).duplicate, true);
  assert.ok(!fs.existsSync(handedFile));
  assert.equal(history(ctx).length, 1);
});

test('unreadable legacy cards are counted and keep their contents out of the walk', async t => {
  const ctx = project(t);
  const secret = 'password=' + 'sample-for-test';
  const notes = [
    { text: 'look at lib/feed-core.js', by: 'agent:writer' },
    { text: secret, by: 'user:owner' },
    { text: 'Corrupted evidence.', by: 'agent:writer', result: { v: 1, project: 'shop', evidence: 'broken' } },
  ].map((row, i) => ({ ...row, id: 'bbbbbbbbbbb' + i, kind: 'post', at: new Date().toISOString() }));
  fs.mkdirSync(path.dirname(room.notesFile(ctx.root)), { recursive: true });
  fs.writeFileSync(room.notesFile(ctx.root), notes.map(row => JSON.stringify(row)).join('\n'));
  const status = await cli(ctx, ['walk', 'status']);
  assert.equal(status.state, 'filtered_out');
  assert.equal(status.counts.total_raw, 3);
  assert.equal(status.filter_reasons.unreadable, 3);
  assert.ok(!JSON.stringify(status).includes(secret));
  assert.deepEqual((await cli(ctx, ['walk', 'prefetch'])).cards, []);
});

test('the computer command honors the selected destination and reads its acknowledgement after wake progress', async t => {
  const ctx = project(t);
  // Only the business API is replaced. The publisher starts the real computer CLI,
  // which parses --business, sends its terminal command and prints the remote acknowledgement.
  const preload = path.join(ctx.dir, 'business-api.cjs');
  const resolve = file => JSON.stringify(require.resolve(file));
  fs.writeFileSync(preload, `
    require(${resolve('../utils/auth')}).loadCredentials = () => ({ token: 'fixture' });
    const core = require(${resolve('../lib/computer-core')});
    core.resolveComputerCommandContext = async (_, options) => options.businessSlug === 'store' ? { businessId: 'b', workspaceId: 'w' } : null;
    core.ensureBusinessAwake = async () => { console.log('waking business computer'); return true; };
    require(${resolve('../utils/api')}).apiRequestJson = async (route, req) => {
      require('node:fs').appendFileSync(process.env.WALK_SENT_FILE, route + '\\n');
      const b64 = /^atris element result --payload-b64 ([A-Za-z0-9+/=]+) --json$/.exec(req.body.command)[1];
      const payload = JSON.parse(Buffer.from(b64, 'base64').toString());
      if (payload.by !== 'user:owner') throw new Error('wrong recap author');
      return { ok: true, data: { stdout: JSON.stringify({ ok: true, card_id: 'post:bbbbbbbbbbbb' }) } };
    };
  `);
  ctx.env.NODE_OPTIONS = '--require=' + preload;
  ctx.env.WALK_SENT_FILE = path.join(ctx.dir, 'routes.log');
  const args = ['publish', '--summary', 'A new order landed.', '--project', 'store'];
  assert.equal((await cli(ctx, [...args, '--to', 'store'])).published, 1);
  assert.equal((await cli(ctx, [...args, '--to', 'missing'], { code: 1 })).error.status, 502);
  assert.equal(fs.readFileSync(ctx.env.WALK_SENT_FILE, 'utf8'), '/business/b/workspaces/w/terminal\n');
});

test('a keyed result still replays after older ordinary notes rotate off disk', async t => {
  const ctx = project(t);
  const args = ['result', 'The order arrived.', '--key', 'order:1', '--project', 'store'];
  const first = await cli(ctx, args);
  const rows = Array.from({ length: 399 }, (_, i) => JSON.stringify({
    id: i.toString(16).padStart(12, '0'), at: new Date().toISOString(), by: 'user:owner', kind: 'post', text: 'hello',
  }));
  fs.appendFileSync(room.notesFile(ctx.root), rows.join('\n') + '\n');
  await cli(ctx, ['result', 'A fresh order arrived.', '--key', 'order:2', '--project', 'store']);
  assert.ok(fs.readFileSync(room.notesFile(ctx.root), 'utf8').trim().split('\n').length < 400);
  const again = await cli(ctx, args);
  assert.equal(again.replayed, true);
  assert.equal(again.card_id, first.card_id);
});

test('shipped task recaps retain their recorded finish and linked notes', async t => {
  const ctx = project(t);
  const when = new Date().toISOString();
  const file = path.join(ctx.root, '.atris/state/tasks.projection.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ tasks: [
    { id: 'order-1', status: 'done', title: 'Orders reopen.', summary: 'Buyers can return today.', completed_at: when },
    { id: 'waiting', status: 'done', title: 'Waiting on merge.', completed_at: when, metadata: { pull_request: { state: 'open' } } },
    { id: 'local', status: 'done', title: 'Local activity.', done_at: Date.now() },
  ] }));
  const preview = await cli(ctx, ['publish', '--from-shipped', '--dry-run', '--to', 'store']);
  assert.equal(preview.payloads.length, 1);
  const [p] = preview.payloads;
  assert.equal(p.by, 'user:owner');
  assert.equal(p.result.worker, null);
  assert.equal(p.result.finished_at, when);
  assert.deepEqual(p.result.evidence, [{ type: 'note', ref: 'order-1', label: 'Orders reopen', excerpt: 'Buyers can return today' }]);
});

test('shipped sweep skips a bad item holding a key instead of blocking valid items', async t => {
  const ctx = project(t);
  const when = new Date().toISOString();
  const file = path.join(ctx.root, '.atris/state/tasks.projection.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const secret = 'password=' + 'sample-for-test';
  fs.writeFileSync(file, JSON.stringify({ tasks: [
    { id: 'bad-1', status: 'done', title: 'Bad note.', summary: `Leaked ${secret}`, completed_at: when },
    { id: 'good-1', status: 'done', title: 'Orders reopen.', summary: 'Buyers can return today.', completed_at: when },
  ] }));
  const dry = await cli(ctx, ['publish', '--from-shipped', '--dry-run', '--to', 'store']);
  assert.equal(dry.payloads.length, 1);
  assert.equal(dry.payloads[0].result.evidence[0].ref, 'good-1');
  assert.equal(dry.skipped.length, 1);
  assert.equal(dry.skipped[0].ref, 'task:bad-1');
  ctx.deps.runRemote = async () => ({ ok: true, card_id: 'post:111111111111' });
  const sent = await cli(ctx, ['publish', '--from-shipped', '--to', 'store']);
  assert.equal(sent.published, 1);
  assert.equal(sent.skipped.length, 1);
  const again = await cli(ctx, ['publish', '--from-shipped', '--to', 'store']);
  assert.equal(again.published, 0);
  assert.equal(again.skipped, undefined);
});

test('recent activity follows current review and merge state without publishing local-only work', async t => {
  const ctx = project(t);
  const { root, db, env } = ctx;
  const tasks = require('../lib/task-db');
  const add = (title, status, metadata = {}) => tasks.getTask(db, tasks.addTask(db, { workspaceRoot: root, title, status, metadata }).id);
  const returned = add('Check orders', 'review');
  const pending = add('Confirm stock', 'done', { pull_request: { number: 31, state: 'open' } });
  const current = add('Count receipts', 'done');
  add('New local job', 'done');
  const file = path.join(root, '.atris/state/tasks.projection.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const saved = JSON.stringify({ tasks: [returned, pending, current].map(({ id, title }) =>
    ({ id, title, status: 'done', completed_at: new Date().toISOString() })) });
  fs.writeFileSync(file, saved);
  const dashboard = require('../lib/element-inspect').stateSnapshot(root, { env });
  const brief = await cli(ctx, ['shipped']);
  for (const view of [brief, dashboard.shipped]) {
    assert.deepEqual(view.landed.map(row => row.title).sort(), ['Count receipts', 'New local job']);
    assert.deepEqual(view.held.map(row => row.title).sort(), ['Check orders', 'Confirm stock']);
    assert.equal(view.task_source, 'live');
  }
  assert.equal(dashboard.loops.reviews.count, 1);
  const preview = await cli(ctx, ['publish','--from-shipped','--dry-run','--to','store']);
  assert.deepEqual(preview.payloads.map(p => p.result.evidence[0].ref), [current.id]);
  assert.equal(fs.readFileSync(file,'utf8'), saved);
});

test('a broken task database cannot revive a saved completion in recent activity', async t => {
  const ctx = project(t);
  const file = path.join(ctx.root, '.atris/state/tasks.projection.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ tasks: [{ id: 'old', status: 'done', title: 'Old report', completed_at: new Date().toISOString() }] }));
  const offline = await cli(ctx, ['shipped']);
  assert.equal(offline.landed.length, 1);
  assert.match(offline.summary_line, /saved task list/i);
  const bad = path.join(ctx.root, 'broken.db');
  fs.writeFileSync(bad, 'damaged');
  const isolated = { ...ctx, env: { ...ctx.env, ATRIS_TASKS_DB: bad } };
  const view = await cli(isolated, ['shipped']);
  assert.equal(view.task_source, 'unreadable');
  assert.match(view.summary_line, /task history unavailable/i);
  assert.doesNotMatch(JSON.stringify(view), /Old report/);
  const preview = await cli(isolated, ['publish','--from-shipped','--dry-run','--to','store']);
  assert.deepEqual(preview.payloads, []);
});

test('recent activity filters private drafts after relinking and keeps them out of publication', async t => {
  const ctx = project(t);
  const link = path.join(ctx.root, '.atris/business.json');
  const file = path.join(ctx.root, '.atris/state/tasks.projection.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(link, JSON.stringify({ business_id: 'bakery' }));
  const row = { id: 'local', workspace_root:ctx.root, title: 'Private order notes', status:'done',
    completed_at: new Date().toISOString(), metadata: { business_id:'bakery',
      feed: { gate:'before_start', business_day:'bakery/2026-12-26' } } };
  fs.writeFileSync(file, JSON.stringify({ tasks:[row] }));
  assert.equal((await cli(ctx,['shipped'])).landed.length,1);
  const preview = await cli(ctx, ['publish','--from-shipped','--dry-run','--to','store']);
  assert.deepEqual(preview.payloads, []);
  fs.writeFileSync(link, JSON.stringify({ business_id: 'cafe' }));
  assert.doesNotMatch(JSON.stringify(await cli(ctx,['shipped'])), /Private order notes/);
  const dashboard = require('../lib/element-inspect').stateSnapshot(ctx.root, { env:ctx.env });
  assert.doesNotMatch(JSON.stringify(dashboard.shipped), /Private order notes/);
});

test('a changed version or private live row blocks an older saved recap even with matching titles', async t => {
  const ctx = project(t);
  const { root, db } = ctx;
  const tasks = require('../lib/task-db');
  const file = path.join(root, '.atris/state/tasks.projection.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(path.join(root, '.atris/business.json'), JSON.stringify({ business_id: 'bakery' }));
  const saved = [];
  for (const title of ['Old version', 'Private draft', 'Current job']) {
    const metadata = title === 'Private draft'
      ? { business_id: 'bakery', feed: { gate: 'before_start', business_day: 'bakery/2026-12-26' } } : {};
    const { id } = tasks.addTask(db, { workspaceRoot: root, title, status: 'done', metadata });
    saved.push({ id, title, status: 'done', current_version: tasks.listTaskEvents(db, { taskId: id }).at(-1).version, completed_at: new Date().toISOString() });
    if (title === 'Old version') tasks.appendTaskEvent(db, { taskId: id, workspaceRoot: root, actor: 'scout', eventType: 'message', payload: { content: 'A later correction' } });
  }
  fs.writeFileSync(file, JSON.stringify({ tasks: saved }));
  const preview = await cli(ctx, ['publish', '--from-shipped', '--dry-run', '--to', 'store']);
  assert.deepEqual(preview.payloads.map(p => p.result.evidence[0].ref), [saved[2].id]);
});

test('Orb and Element offer the same current review after a business switch', async t => {
  const { root, env, db } = project(t);
  const { collectOrbContext } = require('../lib/orb-context');
  const tasks = require('../lib/task-db');
  const file = path.join(root, '.atris/state/tasks.projection.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(path.join(root, '.atris/business.json'), JSON.stringify({ business_id: 'cafe' }));
  const old = { id: 'old', title: 'Private bakery orders', status: 'review', metadata: {
    business_id: 'bakery', feed: { gate: 'before_start', business_day: 'bakery/2026-12-26' }
  } };
  const saved = JSON.stringify({ schema: 'atris.task_projection.v1', tasks: [old] });
  fs.writeFileSync(file, saved);
  const offline = await collectOrbContext(root, { env });
  assert.equal(offline.greeting_facts.reviewCount, 0);
  assert.doesNotMatch(JSON.stringify(offline), /Private bakery/);
  tasks.addTask(db, { workspaceRoot: root, title: old.title, status: old.status, metadata: old.metadata });
  tasks.addTask(db, { workspaceRoot: root, title: 'Count cups', status: 'review' });
  const live = await collectOrbContext(root, { env });
  assert.equal(live.greeting_facts.reviewCount, 1);
  assert.match(live.suggestions.find(item => item.kind === 'review').prompt, /Count cups/);
  assert.doesNotMatch(JSON.stringify(live), /Private bakery/);
  const orb = execFileSync(process.execPath, [bin, 'orb', '--json'], { cwd: root, env, encoding: 'utf8' });
  assert.match(orb, /Count cups/);
  assert.doesNotMatch(orb, /Private bakery/);
  assert.equal(fs.readFileSync(file,'utf8'), saved);
});

test('Orb cannot recommend an outdated review when the task store is damaged', async t => {
  const { root, env } = project(t);
  const file = path.join(root, '.atris/state/tasks.projection.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ schema: 'atris.task_projection.v1',
    tasks: [{ id: 'old', title: 'Old review', status: 'review' }] }));
  const bad = path.join(root, 'broken.db');
  fs.writeFileSync(bad, 'damaged');
  const context = await require('../lib/orb-context').collectOrbContext(root, {
    env: { ...env, ATRIS_TASKS_DB: bad }
  });
  assert.equal(context.greeting_facts.reviewCount, 0);
  assert.doesNotMatch(JSON.stringify(context), /Old review/);
});

test('activity and recap previews honor ordinary business and workspace tags on live and saved tasks', async t => {
  const ctx = project(t);
  const { root, db, env } = ctx;
  const store = require('../lib/task-db');
  const file = path.join(root, '.atris/state/tasks.projection.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const scope = { business_id: 'bakery', workspace_id: 'shop' };
  fs.writeFileSync(path.join(root, '.atris/business.json'), JSON.stringify(scope));
  const saved = [];
  for (const [title, metadata] of [
    ['Count cups', scope],
    ['Foreign orders', { business_id: 'cafe' }],
    ['Wholesale accounts', { ...scope, workspace_id: 'office' }],
    ['Damaged record', {}],
    ['Unrelated snapshot', scope],
  ]) {
    const { id } = store.addTask(db, { workspaceRoot: root, title, status: 'done', metadata });
    if (title === 'Damaged record') db.prepare('UPDATE tasks SET metadata = ? WHERE id = ?').run('{"business_id":', id);
    saved.push({ id, title, status: 'done', completed_at: new Date().toISOString(),
      ...(title === 'Unrelated snapshot' ? { workspace_id: 'office' } : {}) });
  }
  fs.writeFileSync(file, JSON.stringify({ tasks: saved }));
  const view = await cli(ctx, ['shipped']);
  assert.deepEqual(view.landed.map(item => item.title).sort(), ['Count cups', 'Unrelated snapshot']);
  const preview = await cli(ctx, ['publish', '--from-shipped', '--dry-run', '--to', 'store']);
  assert.deepEqual(preview.payloads.map(p => p.result.evidence[0].ref), [saved[0].id]);
  const offline = { ...ctx, env: { ...env, ATRIS_TASKS_DB: path.join(root, 'missing.db') } };
  saved[1].business_id = 'cafe';
  saved[2].metadata = { workspace_id: 'office' };
  saved[3].metadata = 'broken';
  fs.writeFileSync(file, JSON.stringify({ tasks: saved }));
  assert.deepEqual((await cli(offline, ['shipped'])).landed.map(row => row.title), ['Count cups']);
  const replay = await cli(offline, ['publish', '--from-shipped', '--dry-run', '--to', 'store']);
  assert.deepEqual(replay.payloads.map(p => p.result.evidence[0].ref), [saved[0].id]);
});

test('unreadable ownership stays marked through projection and pauses moves without exposing work in Orb', async t => {
  const { root, db, env } = project(t);
  const store = require('../lib/task-db');
  const { id } = store.addTask(db, { workspaceRoot: root, title: 'Private orders', status: 'open' });
  db.prepare('UPDATE tasks SET metadata = ? WHERE id = ?').run('[]', id);
  const projection = store.taskProjection(db, { workspaceRoot: root });
  assert.equal(projection.tasks.find(row => row.id === id).metadata_unreadable, true);
  const file = path.join(root, '.atris/state/tasks.projection.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(projection));
  fs.writeFileSync(path.join(root, 'ROADMAP.md'), '# Roadmap\n\n## Open loop items\n\n- [ ] Private orders\n');
  for (const local of [env, { ...env, ATRIS_TASKS_DB: path.join(root, 'offline.db') }]) {
    const orb = await require('../lib/orb-context').collectOrbContext(root, { env: local });
    assert.doesNotMatch(JSON.stringify(orb), /Private orders/);
    const snapshot = require('../lib/next-moves').workspaceTaskList(root, local);
    assert.deepEqual(require('../lib/next-moves').nextMoves(root, 3, snapshot), []);
  }
});
