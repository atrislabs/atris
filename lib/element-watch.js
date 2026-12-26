'use strict';

// Local presence only. Never copy the plan, network data or credentials into
// the status file. A watch can exit without running cleanup (Ctrl+C or crash).
const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { pidAlive } = require('./feed-run-state');
const { feedScopeKey } = require('./feed-digest');

function directory(root, room, env) {
  const key = createHash('sha256').update(JSON.stringify([root, room])).digest('hex');
  return path.join(env.ATRIS_HOME || path.join(env.HOME || require('node:os').homedir(), '.atris'), 'watches', key);
}

function safeOwner(owner) {
  return typeof owner === 'string' && /^[a-z0-9_-]{1,64}$/i.test(owner)
    && !require('./feed-plain-words').holdsKey(owner) ? owner : 'Element';
}

function startWatch(root, room, owner, env = process.env) {
  const dir = directory(root, room, env);
  const file = path.join(dir, randomUUID() + '.json');
  const state = { pid: process.pid, owner: safeOwner(owner), proposed: false };
  function save() {
    try {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      fs.writeFileSync(file + '.tmp', JSON.stringify({ ...state, updated: Date.now() }), { mode: 0o600 });
      fs.renameSync(file + '.tmp', file);
    } catch { /* A display failure must not retry a proposal. */ }
  }
  const timer = setInterval(save, 30000);
  timer.unref();
  return {
    update(status, delay = 0) {
      state.status = status;
      state.proposed ||= status === 'proposed';
      state.delay = delay;
      state.next = delay ? Date.now() + delay : null;
      save();
    },
    close() {
      clearInterval(timer);
      try { fs.unlinkSync(file); } catch {}
    },
  };
}

const blockers = new Map([
  ['retry', 'Business plan unavailable'],
  ['inbox_space', 'Waiting for room in the inbox'],
  ['plan_revision', 'Waiting for clearer wording'],
  ['draft_changed', 'Draft paused because the plan changed'],
  ['draft_revision', 'Draft paused. Check the new plan’s wording'],
  ['draft_paused', 'Draft paused because the plan has no next move'],
  ['idle', 'Waiting for a dated move'],
]);

function activeWatches(root, env = process.env, notices = []) {
  const room = feedScopeKey(root);
  if (!room) return [];
  const dir = directory(root, room, env);
  const rows = [];
  function unavailable() {
    const warning = 'Could not read all local business watches.';
    if (!notices.includes(warning)) notices.push(warning);
  }
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (err) {
    if (err.code !== 'ENOENT') unavailable();
    return rows;
  }
  for (const entry of entries) {
    if (!entry.isFile() || !/^[-a-f0-9]{36}\.json$/.test(entry.name)) continue;
    try {
      const s = JSON.parse(fs.readFileSync(path.join(dir, entry.name), 'utf8'));
      const age = Date.now() - s.updated;
      if (!(age >= 0 && age < 90000) || !pidAlive(s.pid)) continue;
      const owner = safeOwner(s.owner);
      if (!Number.isInteger(s.delay) || s.delay < 0 || s.delay > 3600000 || (s.delay && !Number.isFinite(s.next))) {
        unavailable();
        continue;
      }
      rows.push({
        id: entry.name.slice(0, -5), owner, title: 'Hourly business plan',
        status: s.status === 'checking' ? 'checking' : s.status === 'retry' ? 'retrying' : 'watching',
        blocker: blockers.get(s.status) || null,
        landed: s.proposed === true ? 'Created a private proposal' : null,
        next_check_ms: s.delay, next_check_at: s.next && new Date(s.next).toISOString(),
        review_next: s.next ? 'Check again at ' + new Date(s.next).toLocaleTimeString() : null,
      });
    } catch (err) {
      if (err.code !== 'ENOENT') unavailable();
    }
  }
  return rows;
}

module.exports = { startWatch, activeWatches };
