'use strict';

// What powered a post in the feed: the tool or model a role ran on when it
// wrote a card, a revision, an answer or a comment ("Claude Code on Sam's
// MacBook Pro"). The role is who wrote it; this only says what ran it, so it
// never changes the author or what the role may do.
//
// Where the words come from, first that applies:
//   1. --engine "<words>" on the command (empty words: say nothing)
//   2. ATRIS_POWERED_BY, set by the feed when it starts a member's own run
//   3. a marker the tool itself sets in its shell (CLAUDECODE, CODEX_*, ...)
//      that names it, plus this computer's own name when that is cheap
// Nothing else is guessed: a marker that names no tool (ATRIS_AGENT_ID), a
// member's configured model the feed did not itself start, or a host name
// that is not words gives null.

const POWERED_BY_MAX = 60;

// Each marker names the tool that sets it. ATRIS_AGENT_ID and the mission
// markers say an agent is calling but not which, so they are not here.
const TOOL_MARKERS = [
  ['CLAUDECODE', 'Claude Code'],
  ['CLAUDE_CODE_ENTRYPOINT', 'Claude Code'],
  ['CODEX_THREAD_ID', 'Codex'],
  ['CODEX_SESSION_ID', 'Codex'],
  ['CODEX_SANDBOX', 'Codex'],
  ['CURSOR_AGENT', 'Cursor'],
  ['DEVIN_SESSION_ID', 'Devin'],
  ['OPENCODE_SESSION_ID', 'opencode'],
];

// Letters, numbers, spaces and a little punctuation. No dashes longer than a
// hyphen, no dots between words, no angle brackets, quotes or control marks.
const ALLOWED = /^[\p{L}\p{N} '.,()&+/:#_-]+$/u;

function feedError(status, message, extra) {
  const { FeedError } = require('./feed-core');
  return new FeedError(status, message, extra);
}

function tidy(raw) {
  return String(raw ?? '')
    .replace(/[\u{2018}\u{2019}\u{02bc}]/gu, "'")
    .replace(/[\u{0000}-\u{001f}\u{007f}-\u{009f}\u{200b}-\u{200f}\u{2028}-\u{202e}\u{2060}-\u{2069}\u{feff}]/gu, ' ')
    .split(/\s+/).filter(Boolean).join(' ');
}

// The words, or null when they cannot be shown. strict throws a plain reason
// instead, for words someone typed.
function cleanPoweredBy(raw, { strict = false } = {}) {
  if (raw === undefined || raw === null) return null;
  const text = tidy(raw);
  if (!text) return null;
  const refuse = (message) => {
    if (strict) throw feedError(400, message, { field: 'engine' });
    return null;
  };
  if (text.length > POWERED_BY_MAX) return refuse(`Say what powers this in at most ${POWERED_BY_MAX} characters.`);
  if (!ALLOWED.test(text)) return refuse('Say what powers this in plain words: letters, numbers and simple punctuation only.');
  if (require('./feed-plain-words').holdsKey(text)) return refuse(require('./feed-plain-words').SECRET_REFUSED);
  return text;
}

// The tool a marker in this shell names, or ''.
function toolFromEnv(env = process.env) {
  const hit = TOOL_MARKERS.find(([marker]) => String(env[marker] || '').trim() !== '');
  return hit ? hit[1] : '';
}

// This computer in words, only when that is known and cheap: the hosted
// Atris computer says so (ATRIS_RUNS_AS), a Mac has the name its owner gave
// it, ATRIS_MACHINE_NAME names any machine. Any other host name is a code,
// not words, so it is left out.
function placeWords(env = process.env, options = {}) {
  const runsOn = require('./runs-on');
  const runsAs = env.ATRIS_RUNS_AS !== undefined
    ? String(env.ATRIS_RUNS_AS).split(',').map((n) => n.trim().toLowerCase())
    : runsOn.runsAsNames();
  if (runsAs.includes('atris computer')) return 'the Atris computer';
  if (env.ATRIS_MACHINE_NAME) return tidy(env.ATRIS_MACHINE_NAME);
  const platform = options.platform || process.platform;
  if (platform !== 'darwin') return '';
  const name = options.machineName ? options.machineName() : runsOn.machineName();
  return name && name !== 'this computer' ? tidy(name) : '';
}

// "<what> on <where>", or just what when the place does not fit or is not words.
function withPlace(what, env, options) {
  const tool = cleanPoweredBy(what);
  if (!tool) return null;
  const place = placeWords(env, options);
  return (place && cleanPoweredBy(`${tool} on ${place}`)) || tool;
}

// What powered a post made from this shell, never guessed.
function detectPoweredBy(env = process.env, options = {}) {
  if (env.ATRIS_POWERED_BY !== undefined) return cleanPoweredBy(env.ATRIS_POWERED_BY);
  const tool = toolFromEnv(env);
  return tool ? withPlace(tool, env, options) : null;
}

// --engine wins when given (empty means say nothing); else what the shell shows.
function poweredByFor(flag, env = process.env, options = {}) {
  if (flag !== undefined) return cleanPoweredBy(flag, { strict: true });
  return detectPoweredBy(env, options);
}

// A model the feed itself ran for a member: its name, and this computer when
// it ran here. A cloud model runs at Atris, so no place.
function engineLabel(engine, env = process.env, options = {}) {
  if (!engine || !engine.name) return null;
  return engine.kind === 'local' ? withPlace(engine.name, env, options) : cleanPoweredBy(engine.name);
}

// ------------------------------------------------------------- the tally

const DAY_MS = 86400000;

// Per role, what powered the cards and comments it posted in the last `days`
// days, and how many of each. Posts with nothing recorded count under null,
// so the owner sees the gap too. Reads only.
function tally(root, { days = 7, env = process.env, now = Date.now() } = {}) {
  const c = require('./feed-core');
  const k = c._internal;
  const span = Number.parseInt(days, 10);
  if (!Number.isInteger(span) || span < 1 || span > 90) throw feedError(400, 'days is a whole number from 1 to 90.', { field: 'days' });
  const since = now - span * DAY_MS;
  const roles = new Map();
  const bump = (ref, poweredBy, field) => {
    const slug = k.slugOf(ref);
    if (!slug || !String(ref).startsWith('agent:')) return;
    if (!roles.has(slug)) roles.set(slug, new Map());
    const engines = roles.get(slug);
    const key = cleanPoweredBy(poweredBy);
    if (!engines.has(key)) engines.set(key, { powered_by: key, cards: 0, comments: 0 });
    engines.get(key)[field] += 1;
  };
  const db = k.openReadOnly(env);
  if (db) {
    try {
      const roots = k.viewRoots(root);
      const marks = roots.map(() => '?').join(', ');
      const rows = db.prepare(`SELECT ${k.COLUMNS} FROM tasks WHERE workspace_root IN (${marks}) AND created_at >= ?
        AND metadata LIKE '%"feed"%'`).all(...roots, since).map(k.rowOut);
      for (const row of rows) {
        if (!k.isIdea(row.metadata) || !k.visibleTask(roots, row)) continue;
        const feed = k.feedOf(row.metadata);
        bump(feed.author, feed.powered_by, 'cards');
      }
    } finally {
      db.close();
    }
  }
  const social = require('./feed-room').readSocial(root);
  for (const [id, entry] of Object.entries(social || {})) {
    if (id.startsWith('__') || !entry || !Array.isArray(entry.replies)) continue;
    for (const reply of entry.replies) {
      if (reply && (Date.parse(reply.at || '') || 0) >= since) bump(reply.by, reply.powered_by, 'comments');
    }
  }
  const order = (a, b) => (b.cards + b.comments) - (a.cards + a.comments) || String(a.powered_by).localeCompare(String(b.powered_by));
  return {
    version: c.FEED_VERSION,
    days: span,
    since: new Date(since).toISOString(),
    roles: [...roles.entries()].sort(([a], [b]) => a.localeCompare(b))
      .map(([memberName, engines]) => ({ member: memberName, engines: [...engines.values()].sort(order) })),
  };
}

module.exports = {
  tally,
  cleanPoweredBy,
  detectPoweredBy,
  poweredByFor,
  engineLabel,
};
