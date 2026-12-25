'use strict';

// Sentinel events: what Sentinel did or found between reviews, sent to
// POST /api/sentinel/events (the v2 contract). agents, guard and watch all
// report through here.
//
//   text     every title and detail is a fixed sentence template. The only
//            values put into it are slots that pass a strict shape check
//            (package names, versions, advisory ids, counts). The filled
//            sentence then passes the same plain-prose allowlist and secret
//            scan review uploads use (lib/sentinel-cloud.js plain()).
//   resolve  the last reported open findings per project and kind live in
//            ~/.atris/sentinel/state. A finding that is gone on a later run
//            is sent again as resolved. The state moves only after an upload
//            succeeds, so a failed upload is caught up next time.
//   queue    the guard hook appends blocked events to
//            ~/.atris/sentinel/queue.jsonl. flushQueue() sends them later.
//
// Upload failures never throw: every call returns { ok, reason }.
//
// Zero external deps (Node built-ins only).

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const KINDS = ['blocked', 'threat', 'agent_check', 'scan_started', 'scan_finished'];
const SEVERITIES = ['critical', 'high', 'medium', 'low', 'info'];
const MAX_EVENTS_PER_CALL = 200;
const MAX_BODY_BYTES = 256 * 1024;
const MAX_TITLE = 300;
const MAX_DETAIL = 1000;

function cloud() {
  return require('./sentinel-cloud');
}

function homeDir(env = process.env) {
  return env.HOME || os.homedir();
}

function sentinelDir(env = process.env) {
  return path.join(homeDir(env), '.atris', 'sentinel');
}

function hash(...parts) {
  return crypto.createHash('sha256').update(parts.map((p) => String(p == null ? '' : p)).join('\u0000')).digest('hex');
}

function fingerprint(...parts) {
  return `f-${hash(...parts).slice(0, 12)}`;
}

// ---------------------------------------------------------------- text

// Shapes a slot value may take. Anything else is replaced by the slot's
// fallback words, never cleaned up and kept.
const SLOT_SHAPES = {
  package: /^(?:@[a-z0-9][a-z0-9._-]{0,80}\/)?[A-Za-z0-9][A-Za-z0-9._-]{0,100}$/,
  module: /^[a-z0-9][a-z0-9._-]{0,80}(?:\/[A-Za-z0-9][A-Za-z0-9._-]{0,80}){0,6}$/,
  version: /^v?[0-9][0-9A-Za-z.+-]{0,40}$/,
  advisory: /^[A-Z]{2,10}-[A-Za-z0-9-]{3,40}$/,
  count: /^[0-9]{1,7}$/,
  word: /^[A-Za-z][A-Za-z -]{0,60}$/,
};

function slotOk(kind, value) {
  const shape = SLOT_SHAPES[kind];
  if (!shape) return false;
  const v = String(value == null ? '' : value);
  if (!shape.test(v)) return false;
  if (strictSecret(v)) return false;
  // The dashboard refuses some values that fit the shape (15.0.0-canary.3,
  // esbuild-darwin-arm64). Those get the fallback words, so one odd
  // package never holds back the whole upload.
  if (!serverPlain(v)) return false;
  return true;
}

function serverPlain(text) {
  try { return require('./sentinel-server-plain').serverPlain(text); } catch { return false; }
}

// The same strict check every other send point uses: the scanner rules
// plus the password and connection string shapes.
function strictSecret(text) {
  try { return cloud().strictSecretHit(text); } catch { return true; }
}

// fillPlain('Version {version} fixes it.', { version: ['version', '1.3.1', 'a newer version'] })
// The template, with each slot swapped for a plain placeholder word, must
// pass plain(). Then each slot goes in only when it matches its shape.
function fillPlain(template, slots = {}, max = MAX_TITLE) {
  const { plain, FALLBACK_SENTENCE } = cloud();
  const names = Object.keys(slots);
  let probe = String(template);
  for (const name of names) probe = probe.split(`{${name}}`).join('slotvalue');
  if (/\{[a-z]+\}/.test(probe)) return FALLBACK_SENTENCE;
  if (plain(probe, max) !== probe.replace(/\s+/g, ' ').trim()) return FALLBACK_SENTENCE;
  let out = String(template);
  for (const name of names) {
    const [kind, value, fallback] = slots[name];
    const v = slotOk(kind, value) ? String(value) : String(fallback || 'one');
    out = out.split(`{${name}}`).join(v);
  }
  out = out.replace(/\s+/g, ' ').trim();
  if (out.length > max) return FALLBACK_SENTENCE;
  if (!serverPlain(out)) return FALLBACK_SENTENCE;
  return out;
}

// ---------------------------------------------------------------- events

// A project name leaves only when it is a plain folder name: letters and
// digits of any language, dot, dash and underscore, at most 100, and no secret
// shape. Anything else is sent as "project".
const REPO_SHAPE = /^[\p{L}\p{M}\p{N}._-]{1,100}$/u;
function cleanRepo(name) {
  const s = String(name == null ? '' : name);
  return REPO_SHAPE.test(s) && !strictSecret(s) ? s : 'project';
}

// The project name for any Sentinel upload: lib/sentinel-guard.js
// projectName (git remote repo name, else folder name) passed through the
// secret check above.
function repoName(root) {
  return cleanRepo(require('./sentinel-guard').projectName(root || process.cwd()));
}

function makeEvent({ kind, repo, severity = 'info', title, detail = '', status, fingerprint: fp, occurredAt = new Date() }) {
  if (!KINDS.includes(kind)) throw new Error(`unknown event kind: ${kind}`);
  const { plain, FALLBACK_SENTENCE } = cloud();
  const sev = SEVERITIES.includes(severity) ? severity : 'info';
  // Titles and details come from fillPlain already. plain() runs again here
  // so no caller can skip the allowlist.
  const cleanTitle = guardText(title, MAX_TITLE) || FALLBACK_SENTENCE;
  const cleanDetail = detail ? guardText(detail, MAX_DETAIL) : '';
  const ev = {
    kind,
    repo: cleanRepo(repo),
    severity: sev,
    title: cleanTitle,
    status: status === 'resolved' ? 'resolved' : (status === 'open' ? 'open' : (kind === 'threat' || kind === 'agent_check' ? 'open' : 'resolved')),
    fingerprint: /^f-[0-9a-f]{12}$/.test(String(fp || '')) ? fp : fingerprint(kind, repo, title),
    occurred_at: (occurredAt instanceof Date ? occurredAt : new Date(occurredAt)).toISOString(),
  };
  if (cleanDetail) ev.detail = cleanDetail;
  // Last pass: the secret scan over every field that leaves.
  for (const k of Object.keys(ev)) {
    if (!strictSecret(String(ev[k]))) continue;
    if (k === 'repo') ev.repo = 'project';
    else if (k === 'title') ev.title = FALLBACK_SENTENCE;
    else if (k === 'detail') delete ev.detail;
    else if (k === 'fingerprint') ev.fingerprint = fingerprint(kind, ev.repo, ev.title);
  }
  return ev;
  function guardText(text, max) {
    const s = String(text == null ? '' : text).replace(/\s+/g, ' ').trim();
    if (!s) return '';
    if (s.length > max) return FALLBACK_SENTENCE;
    // Versions (1.3.1) are the one shape plain() refuses that a filled
    // template may hold. Mask them for the check, keep them in the text.
    // Package names sit only in "the <name> package you use", and only
    // when the name has a package or module shape.
    const masked = s
      .replace(/\bthe (\S+) package you use\b/g, (all, name) => (slotOk('package', name) || slotOk('module', name) ? 'the slotvalue package you use' : all))
      .replace(/\bv?[0-9]+(?:\.[0-9A-Za-z+-]+)+\b/g, 'slotvalue');
    if (plain(masked, max) !== masked) return FALLBACK_SENTENCE;
    if (strictSecret(s)) return FALLBACK_SENTENCE;
    if (!serverPlain(s)) return FALLBACK_SENTENCE;
    return s;
  }
}

// ---------------------------------------------------------------- upload

function chunks(events) {
  const out = [];
  let cur = [];
  const size = (list) => Buffer.byteLength(JSON.stringify({ events: list }));
  for (const ev of events) {
    if (cur.length >= MAX_EVENTS_PER_CALL || (cur.length && size([...cur, ev]) > MAX_BODY_BYTES)) { out.push(cur); cur = []; }
    cur.push(ev);
  }
  if (cur.length) out.push(cur);
  return out;
}

// still: asked before each call, when its events are about to leave. No means
// that things changed, so these and the rest stay here.
async function postEvents(events, { token, base, timeoutMs = 15000, still = null } = {}) {
  if (!events || !events.length) return { ok: true, saved: 0, calls: 0 };
  if (!token) return { ok: false, reason: 'not logged in', saved: 0 };
  // Every event passes makeEvent once more on the way out, whoever built it.
  events = events.map((e) => makeEvent({ kind: e.kind, repo: e.repo, severity: e.severity, title: e.title, detail: e.detail, status: e.status, fingerprint: e.fingerprint, occurredAt: e.occurred_at || new Date() }));
  const c = cloud();
  let url = base;
  if (!url) { try { url = c.apiBase(); } catch (e) { return { ok: false, reason: e.message, saved: 0 }; } }
  let saved = 0;
  let calls = 0;
  let refused = 0;
  const how = { c, url, token, timeoutMs, still };
  for (const batch of chunks(events)) {
    let res;
    try {
      res = await sendBatch(batch, how);
    } catch (e) {
      return { ok: false, reason: e.message, stopped: e.stopped, saved, calls };
    }
    calls += 1;
    if (res.status === 422) {
      // The server refused something in this batch. Send the rest without
      // it: halves until the refused events stand alone, then set them
      // aside. One odd event never holds back the others again.
      const split = await sendSplit(batch, how);
      calls += split.calls;
      saved += split.saved;
      refused += split.refused;
      if (split.error) return { ok: false, reason: split.error, stopped: split.stopped, saved, calls, refused };
      continue;
    }
    if (res.status < 200 || res.status >= 300) return { ok: false, reason: c.httpError(res), saved, calls };
    saved += Number(res.json && res.json.saved) || batch.length;
  }
  return refused ? { ok: true, saved, calls, refused } : { ok: true, saved, calls };
}

// One call, with an end also when the answer comes in drops. The sign-in page
// of a hotel or the no of a firewall is no answer from Atris.
async function sendBatch(batch, { c, url, token, timeoutMs, still }) {
  const res = await c.request('POST', `${url}/sentinel/events`, { token, body: { events: batch }, timeoutMs, wholeMs: 2 * timeoutMs, mostBytes: 1e6, still });
  const said = res.json || {};
  if (res.status < 300 ? !Number.isInteger(said.saved) : res.status < 500 && !res.json) throw new Error('the answer did not come from Atris');
  return res;
}

async function sendSplit(batch, how) {
  const out = { saved: 0, calls: 0, refused: 0, error: '' };
  if (batch.length <= 1) { out.refused = batch.length; return out; }
  const mid = Math.ceil(batch.length / 2);
  for (const half of [batch.slice(0, mid), batch.slice(mid)]) {
    let res;
    try { res = await sendBatch(half, how); } catch (e) { return Object.assign(out, { error: e.message, stopped: e.stopped }); }
    out.calls += 1;
    if (res.status === 422) {
      const more = await sendSplit(half, how);
      out.saved += more.saved; out.calls += more.calls; out.refused += more.refused;
      if (more.error) return Object.assign(out, { error: more.error, stopped: more.stopped });
      continue;
    }
    if (res.status < 200 || res.status >= 300) { out.error = how.c.httpError(res); return out; }
    out.saved += Number(res.json && res.json.saved) || half.length;
  }
  return out;
}

// ---------------------------------------------------------------- resolve

function statePath(root, kind, env = process.env) {
  let real = path.resolve(root);
  try { real = fs.realpathSync(real); } catch {}
  return path.join(sentinelDir(env), 'state', `${hash(real).slice(0, 16)}-${kind}.json`);
}

function readState(root, kind, env) {
  try {
    const s = JSON.parse(fs.readFileSync(statePath(root, kind, env), 'utf8'));
    return s && typeof s.open === 'object' && s.open ? s.open : {};
  } catch { return {}; }
}

function writeState(root, kind, open, env) {
  const file = statePath(root, kind, env);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify({ root: path.resolve(root), kind, open, updated_at: new Date().toISOString() }, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

// The open events of this run, plus a resolved copy of each finding the
// last upload reported open that is gone now. hold(fp) true keeps a gone
// finding open: it is not sent as resolved and stays in the state. A
// later run can resolve it (a fix that is only on a side branch).
//
// read: the locations (lockfiles) this run read. A finding's recorded
// locations are merged, never replaced: one leaves the set only when this
// run read it and it no longer holds the finding. A finding resolves only
// when its set is empty.
function withResolved(root, kind, openEvents, { env = process.env, now = new Date(), hold = null, meta = null, read = null } = {}) {
  const before = readState(root, kind, env);
  const current = new Set(openEvents.map((e) => e.fingerprint));
  const resolved = [];
  const held = [];
  const heldLocations = [];
  const next = {};
  const unreadOf = (prev) => (read && prev && Array.isArray(prev.lockfiles) ? prev.lockfiles.filter((l) => !read.has(l)) : []);
  for (const [fp, prev] of Object.entries(before)) {
    if (current.has(fp)) continue;
    const left = unreadOf(prev);
    if (left.length) { held.push(fp); heldLocations.push(fp); next[fp] = { ...prev, lockfiles: left }; continue; }
    if (hold && hold(fp, prev)) { held.push(fp); next[fp] = prev; continue; }
    resolved.push(makeEvent({ kind, repo: prev.repo, severity: prev.severity, title: prev.title, detail: prev.detail, status: 'resolved', fingerprint: fp, occurredAt: now }));
  }
  // meta: local-only facts kept beside a finding (never uploaded), like
  // which lockfiles held it.
  for (const e of openEvents) {
    const m = (meta && meta.get(e.fingerprint)) || {};
    const entry = { repo: e.repo, severity: e.severity, title: e.title, detail: e.detail || '', ...m };
    if (Array.isArray(m.lockfiles)) entry.lockfiles = [...new Set([...m.lockfiles, ...unreadOf(before[e.fingerprint])])];
    next[e.fingerprint] = entry;
  }
  return { events: [...openEvents, ...resolved], resolved, held, heldLocations, commit: () => writeState(root, kind, next, env) };
}

// Upload one run's findings of one kind and move the state on success.
async function reportFindings(root, kind, openEvents, { token, base, env = process.env, upload = true, extra = [], hold = null, meta = null, read = null } = {}) {
  const plan = withResolved(root, kind, openEvents, { env, hold, meta, read });
  const held = plan.held.length;
  const heldLocations = plan.heldLocations.length;
  if (!upload) return { ok: true, skipped: 'no-upload', sent: 0, resolved: plan.resolved.length, held, heldLocations };
  if (!token) return { ok: false, skipped: 'not-logged-in', reason: 'not logged in', sent: 0, resolved: plan.resolved.length, held, heldLocations };
  const res = await postEvents([...extra, ...plan.events], { token, base });
  if (res.ok) {
    try { plan.commit(); } catch {}
    try { await flushQueue({ token, base, env }); } catch {}
  }
  return { ...res, sent: res.ok ? Math.max(0, plan.events.length + extra.length - (res.refused || 0)) : 0, resolved: plan.resolved.length, held, heldLocations };
}

// ---------------------------------------------------------------- review fixes

// Review findings a later review closed (status fixed in a review upload).
// The overview counts a fix when a stored open event comes back resolved,
// so a finding never sent open goes first as open (dated when its review
// found it) and then as resolved in a second call. One call would store it
// resolved and the fix would never count. Local state remembers what was
// sent: uploading the same review again never counts a fix twice.
// Open review findings are not sent as events: the overview already counts
// them from the review itself.
//
// The record is keyed by the shared project name, not the checkout path, so
// every copy of one project on this machine shares it. Each entry is keyed
// by the closure id: the project name plus the finding's fingerprint, the
// same pair the server stores the event under.
//
// Accepted limit: the server has no idempotency field yet. Two machines
// (or two uploads racing on one) can each send the open then resolved pair
// for one finding. Both land on the same stored event and it stays one
// row. Its fixed time moves to the later send.
const REVIEW_STATE_KIND = 'review';
const FIXED_DETAIL = 'A later review found the line that closes this problem.';

function reviewStatePath(repo, env) {
  return path.join(sentinelDir(env), 'state', `review-${hash(cleanRepo(repo)).slice(0, 16)}.json`);
}

function closureId(repo, fp) {
  return `${cleanRepo(repo)}/${fp}`;
}

function readStateFile(file) {
  try {
    const s = JSON.parse(fs.readFileSync(file, 'utf8'));
    return { open: (s && s.open) || {}, resolved: (s && s.resolved) || {} };
  } catch { return { open: {}, resolved: {} }; }
}

// Earlier builds keyed this record by checkout path; fold that one in so a
// fix already sent from this checkout is not sent again.
function readReviewState(root, repo, env) {
  const state = readStateFile(reviewStatePath(repo, env));
  if (root) {
    const legacy = readStateFile(statePath(root, REVIEW_STATE_KIND, env));
    for (const part of ['open', 'resolved']) {
      for (const [fp, at] of Object.entries(legacy[part])) {
        const id = fp.includes('/') ? fp : closureId(repo, fp);
        if (!state[part][id]) state[part][id] = at;
      }
    }
  }
  return state;
}

function writeReviewState(repo, state, env) {
  const file = reviewStatePath(repo, env);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify({ repo: cleanRepo(repo), kind: REVIEW_STATE_KIND, ...state, updated_at: new Date().toISOString() }, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

function reviewFixEvent(body, f, status, at) {
  return makeEvent({
    kind: 'threat',
    repo: body.repo,
    severity: f.severity === 'informational' ? 'info' : f.severity,
    title: f.title,
    detail: status === 'resolved' ? FIXED_DETAIL : '',
    status,
    fingerprint: f.id,
    occurredAt: at,
  });
}

async function reportReviewFixes(root, body, { token, base, env = process.env, foundAt = null, now = new Date() } = {}) {
  const repo = cleanRepo(body && body.repo);
  const findings = ((body && body.findings) || []).filter((f) => f && /^f-[0-9a-f]{12}$/.test(String(f.id || '')));
  const fixed = findings.filter((f) => f.status === 'fixed');
  const state = readReviewState(root, repo, env);
  const id = (f) => closureId(repo, f.id);
  // A finding open again can be fixed again later and count again.
  const back = findings.filter((f) => f.status === 'open' && state.resolved[id(f)]);
  if (back.length) {
    for (const f of back) delete state.resolved[id(f)];
    try { writeReviewState(repo, state, env); } catch {}
  }
  if (!fixed.length) return { ok: true, sent: 0, fixed: 0 };
  const todo = fixed.filter((f) => !state.resolved[id(f)]);
  if (!todo.length) return { ok: true, sent: 0, fixed: 0, already: fixed.length };
  if (!token) return { ok: false, reason: 'not logged in', sent: 0, fixed: 0 };
  const found = foundAt && !Number.isNaN(Date.parse(foundAt)) ? new Date(foundAt) : now;
  const opening = todo.filter((f) => !state.open[id(f)]);
  if (opening.length) {
    const res = await postEvents(opening.map((f) => reviewFixEvent(body, f, 'open', found)), { token, base });
    if (!res.ok) return { ...res, sent: 0, fixed: 0 };
    for (const f of opening) state.open[id(f)] = found.toISOString();
    try { writeReviewState(repo, state, env); } catch {}
  }
  const res = await postEvents(todo.map((f) => reviewFixEvent(body, f, 'resolved', now)), { token, base });
  if (!res.ok) return { ...res, sent: opening.length, fixed: 0 };
  for (const f of todo) { state.resolved[id(f)] = now.toISOString(); delete state.open[id(f)]; }
  try { writeReviewState(repo, state, env); } catch {}
  return { ok: true, sent: opening.length + todo.length, fixed: todo.length };
}

// ---------------------------------------------------------------- protected folders

// What a project name may not hold, such as a space, becomes a dash. A folder
// gets a name of ours when nothing else is left, when the name looks like a
// key, and when nobody could see it, so that its whole path stands here.
function folderName({ name, id }) {
  const own = [...name.normalize('NFC').replace(/[^\p{L}\p{M}\p{N}._-]+/gu, '-').replace(/^-+|-+$/g, '')].slice(0, 90).join('');
  return own && !/[\\/]/.test(name) && !strictSecret(own) ? own : `folder-${id.slice(0, 4)}`;
}

// One folder of `atris sentinel dashboard --json` as one scan_finished event,
// or null when it was never checked. This only builds the event. Sending it is
// for a switch the person turns on, and that knows its name in the account
// (lib/sentinel-online.js).
//
// A folder that could not be checked is open until it can be, or the account
// would say that nothing needs the person.
//
// Only counts, names of areas and the reasons in lib/sentinel-folder.js go into
// the sentences, so a file name cannot get in. not_checked decides how much was
// left out: what this file has no plain words for is counted, never dropped.
// A folder gets one row a day on the server, so checks every hour do not push
// older events out.
function folderEvent(folder, repo = folderName(folder)) {
  if (!folder.checked_at) return null;
  const { UNREAD } = require('./sentinel-folder');
  const { one } = require('./sentinel-health');
  const files = folder.checked.find((a) => a.id === 'files') || {};
  const late = folder.state === 'unchecked' && files.state === 'checked';
  const areas = folder.checked.filter((a) => a.state !== 'checked' || a.missing).map((a) => {
    if (a.id === 'files') return 'the files in it';
    return slotOk('word', a.name) ? `${a.missing ? 'part of ' : ''}${a.name.replace(/^[A-Z](?![A-Z])/, (c) => c.toLowerCase())}` : '';
  });
  const reasons = Object.entries(files.left ? files.unread : {}).map(([why, n]) => (UNREAD[why] ? `${n} ${UNREAD[why][n === 1 ? 0 : 1]}` : ''));
  const named = [...(late ? ['anything that changed since then'] : []), ...areas, ...reasons].filter((t) => cloud().plain(t) === t && serverPlain(t));
  const missed = folder.not_checked.length + (late ? 1 : 0) || (folder.state === 'part' ? 1 : 0);
  const leftOut = () => {
    const rest = missed - named.length;
    const all = rest > 0 ? [...named, `${named.length ? `${rest} more` : one(rest, 'thing')} that the dashboard on the computer names`] : named;
    return `Not checked: ${all.length > 1 ? `${all.slice(0, -1).join(', ')} and ` : ''}${all.at(-1)}.`;
  };
  while (missed && leftOut().length > MAX_DETAIL) named.pop();

  const [fix, look] = [folder.fix_now.length, folder.worth_a_look.length];
  const state = fix ? 'Needs you' : missed ? 'Partly checked' : 'Looks good';
  let title = `${state}: ${fix ? '{fix}' : 'nothing'} to fix now${look ? ' and {look} worth a look' : ''}.`;
  if (folder.state === 'unchecked') title = late ? 'The last check of this folder is too long ago to rely on.' : 'This folder could not be checked.';
  return makeEvent({
    kind: 'scan_finished',
    repo,
    severity: fix ? 'high' : folder.state !== 'good' ? 'medium' : look ? 'low' : 'info',
    title: fillPlain(title, { fix: ['count', fix, 'some'], look: ['count', look, 'some'] }),
    detail: missed ? leftOut() : 'Nothing that Sentinel can read was left out.',
    status: folder.state === 'unchecked' ? 'open' : 'resolved',
    fingerprint: fingerprint('scan_finished', folder.id, folder.checked_at.slice(0, 10)),
    occurredAt: folder.checked_at,
  });
}

// ---------------------------------------------------------------- queue

function queuePath(env = process.env) {
  return path.join(sentinelDir(env), 'queue.jsonl');
}

function readQueueFile(file) {
  let text = '';
  try { text = fs.readFileSync(file, 'utf8'); } catch { return []; }
  const out = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      const ev = JSON.parse(line);
      if (ev && KINDS.includes(ev.kind)) out.push(ev);
    } catch {}
  }
  return out;
}

function queueSize(env = process.env) {
  return readQueueFile(queuePath(env)).length;
}

// Send every queued event. The queue is moved aside first so the hook can
// keep appending; on failure the unsent events go back.
async function flushQueue({ token, base, env = process.env } = {}) {
  const file = queuePath(env);
  if (!fs.existsSync(file)) return { ok: true, sent: 0 };
  if (!token) return { ok: false, reason: 'not logged in', sent: 0, waiting: queueSize(env) };
  const sending = `${file}.sending-${process.pid}-${Date.now()}`;
  try { fs.renameSync(file, sending); } catch (e) { return { ok: false, reason: e.message, sent: 0 }; }
  // Rebuild each event through makeEvent so a hand-edited queue line still
  // leaves only plain prose.
  const events = [];
  for (const raw of readQueueFile(sending)) {
    try { events.push(makeEvent({ kind: raw.kind, repo: raw.repo, severity: raw.severity, title: raw.title, detail: raw.detail, status: raw.status, fingerprint: raw.fingerprint, occurredAt: raw.occurred_at || new Date() })); } catch {}
  }
  const res = await postEvents(events, { token, base });
  if (res.ok) {
    try { fs.unlinkSync(sending); } catch {}
    return { ok: true, sent: events.length };
  }
  try {
    const back = fs.readFileSync(sending, 'utf8');
    fs.appendFileSync(file, back.endsWith('\n') || !back ? back : `${back}\n`, { mode: 0o600 });
    fs.unlinkSync(sending);
  } catch {}
  return { ok: false, reason: res.reason, sent: 0, waiting: events.length };
}

module.exports = {
  KINDS,
  SEVERITIES,
  fingerprint,
  fillPlain,
  slotOk,
  repoName,
  cleanRepo,
  makeEvent,
  folderEvent,
  folderName,
  postEvents,
  chunks,
  reportFindings,
  reportReviewFixes,
  readState,
  statePath,
  queuePath,
  queueSize,
  flushQueue,
  sentinelDir,
};
