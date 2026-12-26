'use strict';

const { createHash, randomUUID } = require('node:crypto');
const { checkoutScope, sameCheckoutScope } = require('./workspace-root');
const { cadence } = require('./cadence-block');

// Repeating Element posts: a person schedules "@<member> <words>" to land on a
// cadence, and tickSchedules fires the due ones through ops.postIdempotent so a
// repeated tick inside the same slot can never double-post. State is one small
// JSON map under .atris/state/feed/, same folder and atomic write style as
// idempotency.json and leases.json in element-ops.

const path = require('path');
const feed = require('./feed-core');
const ops = require('./element-ops');
const { readJson, writeJsonAtomic } = ops;

const SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,48}$/i;
const MIN_EVERY_MS = 1000;
const MESSAGE_MAX = 500;

function schedulesFile(root) {
  return path.join(root, '.atris', 'state', 'feed', 'schedules.json');
}

function atMs(nowMs) {
  const n = Number(nowMs);
  return Number.isFinite(n) ? n : Date.now();
}

// The file is a map keyed by schedule id; an older array shape still reads.
function loadSchedules(root) {
  const raw = readJson(schedulesFile(root), {});
  const list = Array.isArray(raw) ? raw : Object.values(raw && typeof raw === 'object' ? raw : {});
  const map = {};
  for (const entry of list) {
    if (entry && typeof entry === 'object' && typeof entry.id === 'string' && entry.id) {
      map[entry.id] = entry;
    }
  }
  return map;
}

function saveSchedules(root, map) {
  writeJsonAtomic(schedulesFile(root), map);
}

// The Inspector and CLI share this file. Keep read, post and save together,
// using a separate lock so posting can still take the feed runner lock.
function withSchedules(root, fn) {
  return feed._internal.withQueueLock(root, fn, {
    lockName: 'schedules.lock', busy: 'A schedule is being updated. Try again in a moment.',
  });
}

// Older reminders have no recorded owner. Keep them local to an
// unlinked folder. A newly linked team cannot inherit their messages.
function inScope(entry, scope) {
  const origin = entry.scope === undefined ? {} : entry.scope;
  return origin && typeof origin === 'object' && !Array.isArray(origin) && sameCheckoutScope(origin, scope);
}

function pauseNotice(paused) {
  return paused ? { notice: 'some reminders are paused. restore the original business and workspace or recreate older reminders under a new name.' } : {};
}

function addSchedule(root, options) {
  return withSchedules(root, () => addLocked(root, options));
}

function addLocked(root, { id = null, every, ttl, to, message, nowMs = Date.now() } = {}) {
  const at = atMs(nowMs);
  const intervalMs = ops.parseDuration(every, 0);
  if (!Number.isFinite(intervalMs) || intervalMs < MIN_EVERY_MS) {
    throw new feed.FeedError(400, 'every must be a duration of at least 1s (use e.g. 30s, 5m, 1h)');
  }
  const member = String(to === null || to === undefined ? '' : to).trim().replace(/^@+/, '');
  if (!SLUG_RE.test(member)) {
    throw new feed.FeedError(400, 'schedule needs a member to post to, like builder or @builder');
  }
  const text = String(message === null || message === undefined ? '' : message).trim();
  if (!text) throw new feed.FeedError(400, 'schedule needs a message to post');
  if (text.length > MESSAGE_MAX) {
    throw new feed.FeedError(400, `schedule message is too long (max ${MESSAGE_MAX} characters)`);
  }

  const map = loadSchedules(root);
  const provided = id === null || id === undefined ? '' : String(id).trim();
  let scheduleId;
  if (provided) {
    if (!SLUG_RE.test(provided)) throw new feed.FeedError(400, `invalid schedule id: ${id}`);
    scheduleId = provided;
  } else {
    const base = `${member}-${at.toString(36)}`;
    scheduleId = base;
    for (let n = 2; map[scheduleId]; n += 1) scheduleId = `${base}-${n}`;
  }

  const scope = checkoutScope(root);
  if (!scope || (Object.hasOwn(map, scheduleId) && !inScope(map[scheduleId], scope))) {
    throw new feed.FeedError(409, 'check the business link or choose another schedule name');
  }
  const nextRunMs = at + intervalMs;
  const expiresAt = ttl === undefined ? undefined : at + ops.parseDuration(ttl, 0);
  if (!Number.isFinite(new Date(nextRunMs).getTime()) || (expiresAt !== undefined &&
      (!Number.isFinite(new Date(expiresAt).getTime()) || expiresAt <= nextRunMs))) {
    throw new feed.FeedError(400, 'use a valid interval and a lifetime longer than the interval');
  }
  const entry = {
    ...(expiresAt === undefined ? {} : { expires_at: new Date(expiresAt).toISOString() }),
    id: scheduleId,
    scope,
    generation: randomUUID(),
    to: member,
    message: text,
    every: String(every),
    every_ms: intervalMs,
    created_at: new Date(at).toISOString(),
    next_run_ms: nextRunMs,
    next_run_at: new Date(nextRunMs).toISOString(),
    last_run_at: null,
    run_count: 0,
  };
  map[scheduleId] = entry;
  saveSchedules(root, map);
  return { version: feed.FEED_VERSION, schedule: entry };
}

function removeSchedule(root, id) {
  return withSchedules(root, () => removeLocked(root, id));
}

function removeLocked(root, id) {
  const cleanId = String(id === null || id === undefined ? '' : id).trim();
  const map = loadSchedules(root);
  const existed = Object.hasOwn(map, cleanId) && inScope(map[cleanId], checkoutScope(root));
  if (existed) {
    delete map[cleanId];
    saveSchedules(root, map);
  }
  return { version: feed.FEED_VERSION, removed: existed, id: cleanId };
}

function timing(entry, nowMs) {
  if (entry.next_run_ms === null) return { status: 'finished', due: false };
  if (!entry.to || typeof entry.to !== 'string' || !entry.message || typeof entry.message !== 'string' ||
      !Number.isSafeInteger(entry.every_ms) || entry.every_ms < MIN_EVERY_MS) {
    return { status: 'invalid', due: false };
  }
  return cadence({
    at: entry.next_run_ms, everyMs: entry.every_ms,
    expiresAt: entry.expires_at === undefined ? undefined : Date.parse(entry.expires_at),
  }, nowMs);
}

// A late tick still belongs to the most recent scheduled occurrence. Using
// the wall clock can consume the next slot when the interval starts off-hour.
function scheduledAt(entry, nowMs) {
  return nowMs - ((nowMs - entry.next_run_ms) % entry.every_ms);
}

function schedulePlan(root, map, at) {
  const visible = [];
  const due = [];
  const scope = checkoutScope(root);
  let paused = false;
  for (const entry of Object.values(map)) {
    if (!inScope(entry, scope)) { paused = true; continue; }
    const decision = timing(entry, at);
    visible.push({ entry, decision });
    if (decision.due) {
      const scheduled = scheduledAt(entry, at);
      due.push({ entry, scheduled, slot: Math.floor(scheduled / entry.every_ms), next: decision.nextAt });
    }
  }
  due.sort((a, b) => a.entry.next_run_ms - b.entry.next_run_ms);
  // Bind the button to the actual occurrence, even after missed ticks.
  // A waiting reminder or another business's change need not interrupt it.
  const pending = due.filter(({ entry, slot }) => entry.last_slot !== slot);
  const key = pending.length ? createHash('sha256').update(JSON.stringify(pending)).digest('hex') : null;
  return { visible, due, pending, key, paused };
}

function listSchedules(root, nowMs = Date.now()) {
  const runMs = (entry) => {
    const n = entry.next_run_ms ?? Infinity;
    return Number.isFinite(n) ? n : Number.POSITIVE_INFINITY;
  };
  const { visible, key, paused } = schedulePlan(root, loadSchedules(root), nowMs);
  const schedules = visible
    .map(({ entry, decision }) => {
      if (['invalid', 'expired', 'finished'].includes(decision.status)) {
        return { ...entry, status: decision.status, next_run_at: null, next_run_ms: null };
      }
      if (decision.due && entry.last_slot === Math.floor(scheduledAt(entry, nowMs) / entry.every_ms)) {
        const next = decision.nextAt;
        return { ...entry, status: next === null ? 'finished' : 'waiting', next_run_ms: next,
          next_run_at: next === null ? null : new Date(next).toISOString() };
      }
      return { ...entry, status: decision.status };
    })
    .sort((a, b) => runMs(a) - runMs(b) || String(a.id).localeCompare(String(b.id)));
  return { version: feed.FEED_VERSION, schedules, ...(key ? { schedule_key: key } : {}), ...pauseNotice(paused) };
}

function tickSchedules(root, options = {}) {
  if (options.dryRun) return tick(root, options);
  return withSchedules(root, () => tick(root, options));
}

function tick(root, { nowMs = Date.now(), env = process.env, deps = {}, dryRun = false, expectedKey } = {}) {
  const at = atMs(nowMs);
  const map = loadSchedules(root);
  const plan = schedulePlan(root, map, at);
  const due = expectedKey === undefined ? plan.due : plan.pending;
  let { paused } = plan;
  // Inspector clicks must still describe the same batch under the write
  // lock. CLI ticks deliberately run what is due at invocation time.
  if (expectedKey !== undefined && (!plan.key || expectedKey !== plan.key)) {
    throw new feed.FeedError(409, 'the reminders changed. review the updated list before running them.');
  }
  if (dryRun) {
    const planned = plan.pending.map(({ entry, next }) => ({
      id: entry.id, to: entry.to, next_run_at: next === null ? null : new Date(next).toISOString(),
    }));
    return { version: feed.FEED_VERSION, dry_run: true, planned, count: planned.length, ...pauseNotice(paused) };
  }

  const fired = [];
  for (const { entry, scheduled, slot, next } of due) {
    // A previous post may have changed the checkout binding.
    if (!inScope(entry, checkoutScope(root))) { paused = true; continue; }
    const slotKey = `sched:${entry.generation || entry.id}:${slot}`;
    const stamp = new Date(scheduled).toISOString().slice(0, 16).replace('T', ' ');
    const nextCount = (Number(entry.run_count) || 0) + 1;
    const body = `@${entry.to} ${entry.message} (${stamp} UTC)`;
    const repeatBody = `Scheduled run #${nextCount} for @${entry.to} (${stamp} UTC).`;
    let cardId = entry.last_card_id || null;
    let replayed = entry.last_slot === slot;
    if (!replayed) {
      if (cardId) {
        try {
          require('./feed-room').reply(root, cardId, repeatBody, { env, deps });
        } catch (error) {
          // Only a missing thread permits a new post. A reply can already be
          // durable if the process stopped before saving its schedule slot.
          if (error.code === 'same_reply') replayed = true;
          else if (error.status === 404) cardId = null;
          else throw error;
        }
      }
      if (!cardId) {
        if (!inScope(entry, checkoutScope(root))) { paused = true; continue; }
        const posted = ops.postIdempotent(root, { text: body, idKey: slotKey, env, deps });
        cardId = posted.card_id ?? null;
        replayed = Boolean(posted.replayed);
      }
    }
    entry.next_run_ms = next;
    entry.next_run_at = next === null ? null : new Date(next).toISOString();
    entry.last_run_at = new Date(at).toISOString();
    entry.last_card_id = cardId;
    if (entry.last_slot !== slot) entry.run_count = nextCount;
    entry.last_slot = slot;
    // A later failure must not replay this reply when the batch retries.
    saveSchedules(root, map);
    fired.push({
      id: entry.id,
      to: entry.to,
      card_id: cardId,
      run_count: entry.run_count,
      replayed,
      next_run_at: entry.next_run_at,
    });
  }

  return { version: feed.FEED_VERSION, now: new Date(at).toISOString(), fired, count: fired.length, ...pauseNotice(paused) };
}

module.exports = { addSchedule, listSchedules, removeSchedule, tickSchedules };
