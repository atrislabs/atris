'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { createHash } = require('node:crypto');
const feed = require('./feed-core');
const room = require('./feed-room');
const { holdsKey } = require('./feed-plain-words');
const { stateFile, writeJsonAtomic } = require('./element-ops');
const { acquireFileLock } = require('./file-lock');
const { appendJsonLine } = require('./json-file');
const { readCycleConfig, halfDayKey } = require('./element-cycle');

function readText(file, fallback) {
  try { return fs.readFileSync(file, 'utf8'); } catch (error) {
    if (error.code === 'ENOENT') return fallback;
    throw error;
  }
}

function readJson(file) {
  const text = readText(file, null);
  return text === null ? null : JSON.parse(text);
}

function personSlug(person) {
  if (/^[a-z0-9][a-z0-9_-]{0,79}$/.test(person)) return person;
  const slug = person.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').slice(0, 60);
  return (slug || 'person') + '.' + createHash('sha256').update(person).digest('hex').slice(0, 12);
}

function formatSpokenCard(card) {
  const who = card.worker || (card.project ? 'someone on ' + card.project : card.author?.name || 'someone');
  const sentence = text => /[.!?]$/.test(text) ? text : text + '.';
  const parts = [sentence(`${who} ${card.proof?.status === 'passed' ? 'finished' : 'reports'}: ${card.title}`)];
  if (card.perspective) parts.push(sentence(`their take: ${card.perspective.take}`));
  if (card.why) parts.push(sentence(card.why));
  if (card.needs_decision) {
    const reason = card.last_failure?.reason;
    if (reason && reason !== card.why) parts.push(sentence(reason));
    if (card.decision_question) parts.push('decision needed: ' + card.decision_question);
    else if (reason && card.can_decide && card.last_failure.saved === true) parts.push('do you want them to try again?');
    else if (!reason || card.can_decide) parts.push('a decision is needed.');
  } else if (card.finished_at) parts.push('no decision needed.');
  return parts.join(' ').replace(/\s*\u2014\s*/g, ', ').toLowerCase();
}

function snapshot(card) {
  return {
    ...card, spoken: formatSpokenCard(card), worker: card.worker ?? null, project: card.project || null,
    recap_by: card.recap_by || card.author || null, why: card.why || null, decision_question: card.decision_question || null,
    decision_needed: card.decision_needed ?? (card.needs_decision || null), evidence: card.evidence || [],
    carried_over: card.carried_over === true,
  };
}

function priority(card) {
  if (card.carried_over) return -1;
  return card.needs_decision || card.finished_at || card.kind === 'result' ? 1 : 0;
}

// Check cached and interrupted deliveries too. Older snapshots predate the
// current day/night boundary and can still say carried_over=false.
function eligible(ctx, card) {
  if (!ctx.fresh) return true;
  const at = Date.parse(card.created_at);
  if (card.carried_over || !Number.isFinite(at) || at > ctx.now) return false;
  return ctx.zone ? halfDayKey(at, ctx.zone) === ctx.cycleKey : ctx.now - at < 12 * 3600000;
}

// Older room files can contain unscreened text, including saved replies.
function containsKey(value) {
  if (typeof value === 'string') return holdsKey(value);
  return value !== null && typeof value === 'object' && Object.values(value).some(containsKey);
}

function scan(ctx) {
  const { cards, walk } = feed.listCards(ctx.root, { walk: true, env: ctx.env, now: ctx.now });
  const reasons = { outside_cycle: walk.outside_cycle, dismissed: walk.dismissed, session_or_waiting: 0, walk_command: 0, unreadable: walk.unreadable };
  const available = [];
  let heard = 0;
  for (const card of cards) {
    if (!eligible(ctx, card)) { reasons.older = (reasons.older || 0) + 1; continue; }
    if (card.dismissed || ctx.muted.has(card.id)) { reasons.dismissed++; continue; }
    if (card.source?.type === 'session' || ['waiting', 'session'].includes(card.kind) || card.state === 'waiting') { reasons.session_or_waiting++; continue; }
    if (!card.title?.trim() || containsKey(card)) { reasons.unreadable++; continue; }
    if (/^\/walk(?:\s|$)/i.test(card.title.trim())) { reasons.walk_command++; continue; }
    if (ctx.heardIds.has(card.id)) heard++;
    else available.push(card);
  }
  // When results arrive in the same millisecond, hear the one asking a question first.
  available.sort((a, b) => priority(b) - priority(a) || Date.parse(b.created_at) - Date.parse(a.created_at)
    || Number(!!b.needs_decision) - Number(!!a.needs_decision) || a.id.localeCompare(b.id));
  const state = available.length ? 'ready' : heard ? 'all_heard' : walk.total_raw ? 'filtered_out' : 'nothing_landed';
  return {
    available, state, last_published_at: walk.last_published_at,
    cycle: { active: Boolean(walk.cycle_key), cycle_key: walk.cycle_key, time_zone: walk.time_zone,
      next_boundary_at: walk.next_boundary === null ? null : new Date(walk.next_boundary).toISOString() },
    counts: { total_raw: walk.total_raw, in_cycle: walk.in_cycle, filtered_out: walk.total_raw - available.length - heard,
      heard, available: available.length, buffer_remaining: usableBuffer(ctx).length, handed: activeHand(ctx) ? 1 : 0 },
    filter_reasons: reasons,
  };
}

function activeHand(ctx) {
  const card = ctx.handed?.card;
  return card && eligible(ctx, card) && !ctx.muted.has(card.id) && !ctx.heardIds.has(card.id) ? card : null;
}

// A saved card is a copy. Before it is played, look at the live one: a card the person
// answered, dismissed or finished elsewhere is not news and must not ask again.
function stillOpen(ctx, card) {
  try {
    const live = feed.readCard(ctx.root, card.id, { env: ctx.env });
    return !live.dismissed && live.decision?.choice !== 'dismiss' && (live.needs_decision || !card.needs_decision);
  } catch (error) {
    return error.status !== 404; // a busy store never hides a card
  }
}

function usableBuffer(ctx) {
  if (!ctx.buffer || Date.parse(ctx.buffer.expires_at) <= ctx.now) return [];
  return ctx.buffer.cards.filter(card => eligible(ctx, card) && !ctx.heardIds.has(card.id) && !ctx.muted.has(card.id) && ctx.handed?.card.id !== card.id);
}

function prefetch(ctx, limit = 6) {
  if (!Number.isInteger(Number(limit)) || Number(limit) < 1) throw new feed.FeedError(400, 'use a positive whole number for the limit.');
  const { available, cycle, state, last_published_at } = scan(ctx);
  const cards = available.filter(card => card.id !== ctx.handed?.card.id).slice(0, Math.min(6, Number(limit))).map(snapshot);
  const ttl = ctx.now + (cards.length ? 300000 : 15000);
  const expires_at = new Date(cycle.active ? Math.min(ttl, Date.parse(cycle.next_boundary_at)) : ttl).toISOString();
  ctx.buffer = { fetched_at: new Date(ctx.now).toISOString(), expires_at, cycle_key: cycle.cycle_key, last_published_at, cards };
  writeJsonAtomic(ctx.file('buffer.json'), ctx.buffer);
  return { cards, ahead_count: cards.length, expires_at, cycle_key: cycle.cycle_key, caught_up: state !== 'ready', reason: state === 'ready' ? null : state };
}

function heard(ctx, id) {
  if (!id) throw new feed.FeedError(400, 'include the id of the card you heard.');
  let entry = ctx.history.find(row => row.id === id);
  const duplicate = Boolean(entry);
  if (!entry) {
    let card = ctx.handed?.card.id === id ? ctx.handed.card : ctx.buffer?.cards.find(item => item.id === id);
    if (!card) {
      const live = feed.listCards(ctx.root, { walk: true, env: ctx.env, now: ctx.now }).cards.find(item => item.id === id);
      if (!live || !live.title || containsKey(live)) throw new feed.FeedError(404, 'could not find that card to mark it heard.');
      card = snapshot(live);
    }
    entry = { n: (ctx.history.at(-1)?.n || 0) + 1, id, heard_at: new Date(ctx.now).toISOString(), spoken: card.spoken, card };
    // Commit the confirmation first. A retry also completes any interrupted cleanup.
    appendJsonLine(ctx.file('history.jsonl'), entry);
    ctx.history.push(entry);
    ctx.heardIds.add(id);
  }
  if (ctx.handed?.card.id === id) {
    fs.unlinkSync(ctx.file('handed.json'));
    ctx.handed = null;
  }
  if (ctx.buffer?.cards.some(card => card.id === id)) {
    ctx.buffer.cards = ctx.buffer.cards.filter(card => card.id !== id);
    writeJsonAtomic(ctx.file('buffer.json'), ctx.buffer);
  }
  return { recorded: !duplicate, duplicate, entry };
}

function refillInBackground(ctx, flags, ahead) {
  if (ahead.length > 2 || flags['no-bg'] || ctx.env.ATRIS_WALK_NO_BG === '1') return;
  const bin = path.join(__dirname, '..', 'bin', 'atris.js');
  const child = spawn(process.execPath, [bin, 'element', 'walk', 'prefetch', '--person', ctx.person, '--json', ...(ctx.fresh ? ['--fresh'] : [])],
    { cwd: ctx.root, env: ctx.env, detached: true, stdio: 'ignore' });
  child.on('error', () => {}); // The next call can always refill synchronously.
  child.unref();
}

function next(ctx, flags) {
  if (ctx.fresh && flags.heard !== undefined && flags.heard !== ctx.handed?.card.id && flags.heard !== ctx.history.at(-1)?.id) {
    throw new feed.FeedError(409, 'confirm only the card just presented. resume the walk to get its id.');
  }
  if (flags.heard !== undefined) heard(ctx, flags.heard);
  let ahead = usableBuffer(ctx);
  while (ahead.length && !stillOpen(ctx, ahead[0])) ahead = ahead.slice(1);
  if (activeHand(ctx) && stillOpen(ctx, ctx.handed.card)) {
    refillInBackground(ctx, flags, ahead);
    return { card: ctx.handed.card, ahead, caught_up: false, reason: null, resumed: true };
  }
  let cards = ahead;
  let reason = null;
  if (!cards.length) ({ cards, reason } = prefetch(ctx));
  if (!cards.length) return { card: null, ahead: [], caught_up: true, reason, resumed: false };
  const [card, ...remaining] = cards;
  // Persist the handoff before popping the buffer, so a crash can only resume it.
  ctx.handed = { card, handed_at: new Date(ctx.now).toISOString() };
  writeJsonAtomic(ctx.file('handed.json'), ctx.handed);
  ctx.buffer.cards = remaining;
  writeJsonAtomic(ctx.file('buffer.json'), ctx.buffer);
  refillInBackground(ctx, flags, remaining);
  return { card, ahead: remaining, caught_up: false, reason: null, resumed: false };
}

function historyEntry(ctx, n) {
  const entry = n === undefined ? ctx.history.at(-1) : ctx.history.find(row => row.n === Number(n) && /^\d+$/.test(n));
  if (!entry) throw new feed.FeedError(404, 'there is no heard card at that position.');
  return entry;
}

function currentCard(ctx, n) {
  if (n === undefined && activeHand(ctx)) return ctx.handed.card;
  return historyEntry(ctx, n).card;
}

function digIn(card) {
  const { worker, project, recap_by, evidence } = card;
  const out = { ok: true, has_evidence: Boolean(evidence.length), card_id: card.id, worker, project, recap_by, evidence };
  if (card.perspective) out.perspective = card.perspective;
  if (evidence.length) return { ...out, summary: evidence.map(item => item.label || item.ref).join(', ') };
  const plain = card.source?.type === 'note' && !card.finished_at;
  const message = plain ? 'no linked evidence, this is a plain note from ' + (card.author?.name || 'someone') : 'no linked evidence for this card';
  return { ...out, message };
}

function action(ctx, sub, args, flags) {
  switch (sub) {
    case 'start': {
      const out = next(ctx, flags);
      // Give the host a cheap queue and an explicit, retryable acknowledgement.
      // The host can contribute directly even when it cannot wake the team.
      out.confirm_after_playback = out.card?.id ?? null;
      out.needs_contribution = out.ahead.length < 3;
      if (flags.generate === true && out.needs_contribution) {
        if (feed.viewerOf(ctx.env).agent) out.generation = { state: 'host', asked: 0 };
        else {
          try {
            const plan = require('./feed-team').ping(ctx.root, { reason: 'walk', env: ctx.env, deps: ctx.deps });
            out.generation = { state: plan.pinged ? 'requested' : 'quiet', asked: plan.pinged, reason: plan.reason };
          } catch {
            // Generation failures never suppress a card already handed out.
            out.generation = { state: 'unavailable', asked: 0 };
          }
        }
      }
      return out;
    }
    case 'prefetch': return prefetch(ctx, flags.limit);
    case 'heard': return heard(ctx, args[0]);
    case 'next': return next(ctx, flags);
    case 'dig-in': return digIn(currentCard(ctx, args[0]));
    case 'back': {
      const entry = historyEntry(ctx, args[0]);
      const replies = new Map((entry.card.replies || []).map(reply => [reply.id, reply]));
      for (const reply of room.savedReplies(ctx.root, entry.id)) if (!containsKey(reply)) replies.set(reply.id, reply);
      return { ...entry, replay: true, replies: [...replies.values()] };
    }
    case 'comment': {
      const numbered = /^\d+$/.test(args[0]) && ctx.history.some(row => row.n === Number(args[0]));
      const card = currentCard(ctx, numbered ? args[0] : undefined);
      const words = (numbered ? args.slice(1) : args).join(' ');
      const speaker = flags.as || ctx.person;
      feed._internal.refuseKey('speaker', speaker);
      feed._internal.refuseKey('text', words);
      const as = speaker !== ctx.person && feed._internal.teamMembers(ctx.root).includes(feed._internal.slugOf(speaker)) ? speaker : null;
      return room.reply(ctx.root, card.id, words, { as, env: { ...ctx.env, USER: speaker }, deps: ctx.deps });
    }
    case 'status': {
      const { available, ...status } = scan(ctx);
      return { ...status, state: activeHand(ctx) ? 'ready' : status.state };
    }
    default: throw new feed.FeedError(400, 'choose prefetch, next, heard, dig-in, back, comment or status.');
  }
}

function walk(root, sub, args = [], flags = {}, { env = process.env, deps = {} } = {}) {
  const person = (flags.person || env.ATRIS_WALK_PERSON || env.USER || env.USERNAME || '').trim();
  feed._internal.refuseKey('person', person);
  if (!person) throw new feed.FeedError(400, 'choose a person for the walk.');
  const folder = stateFile(root, path.join('walk', personSlug(person)));
  const file = name => path.join(folder, name);
  const deadline = Date.now() + 5000;
  let lock = acquireFileLock(file('state.lock'));
  while (!lock.ok) {
    if (Date.now() >= deadline) throw new feed.FeedError(503, 'the walk is busy. try again in a moment.');
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    lock = acquireFileLock(file('state.lock'));
  }
  try {
    const history = readText(file('history.jsonl'), '').split('\n').flatMap(line => {
      try { return JSON.parse(line)?.card ? [JSON.parse(line)] : []; } catch { return []; } // one cut off line never ends the walk
    });
    const heardIds = new Set(history.map(row => row.id));
    const handed = readJson(file('handed.json'));
    const ctx = { root, file, person, env: { ...env, USER: person }, deps, now: deps.now ? deps.now() : Date.now(),
      history, heardIds, handed,
      buffer: readJson(file('buffer.json')), muted: new Set(readJson(file('muted.json')) || []) };
    if (sub === 'start' || flags.fresh === true) {
      ctx.fresh = true;
      ctx.zone = readCycleConfig(root)?.timeZone;
      if (ctx.zone) ctx.cycleKey = halfDayKey(ctx.now, ctx.zone);
    }
    return action(ctx, sub, args, flags);
  } finally { lock.release(); }
}

function render(sub, out) {
  switch (sub) {
    case 'start': return out.card?.spoken || 'nothing new this cycle.';
    case 'next': return out.card?.spoken || "You're caught up.";
    case 'dig-in': return (out.perspective ? out.perspective.input + '\n' : '') +
      (out.message || out.evidence.map(e => [e.label || e.ref, e.excerpt || e.ref].join('\n')).join('\n'));
    case 'back': return out.spoken;
    case 'heard': return out.duplicate ? 'already marked heard.' : 'marked heard.';
    case 'comment': return 'comment saved.';
    case 'prefetch': return out.ahead_count + ' ready to hear.';
    case 'status': return out.state.replace(/_/g, ' ') + '.';
  }
}

module.exports = { walk, formatSpokenCard, render };
