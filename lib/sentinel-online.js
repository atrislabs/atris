'use strict';

// The protected folders in the person's own Atris account, to look at from a
// phone or to ask an AI about. Off until the person turns it on, and then only
// for the account that is signed in at that moment.
//
// After each check the account hears what the dashboard here says: one event
// for the check of each folder and one for each open problem. The name of the
// folder goes along, and every sentence is one of Sentinel's own. A file, its
// name, its words, an outside part, a site or a person never goes along.
//
//   ~/.atris/sentinel/settings.json   folders_online: the person's answer
//   ~/.atris/sentinel/online.json     what the account was told is open, so
//                                     that it hears when this is over

const path = require('path');
const consent = require('./sentinel-consent');
const events = require('./sentinel-events');
const health = require('./sentinel-health');
const { acquireFileLock } = require('./file-lock');
const { RULES } = require('./sentinel-folder');

const mark = (folder, key) => events.fingerprint('folder', folder, key); // the same thing keeps its row in the account
const answerOf = (deps) => consent.readSettings({ homeDir: health.homeOf(deps) }).folders_online;
const notesPath = (deps) => path.join(health.base(deps), 'online.json');
const foldersNow = (deps) => require('./sentinel-dashboard').state(deps).projects;

// ---------------------------------------------------------------- what is said

// The words of these come from a review, another person, an AI or a list of
// parts. The account gets ours. All other findings have fixed words already.
const OURS = {
  'parts:malicious': ['An outside part of this app is known to be harmful.', 'Ask whoever built it, or your AI, to take it out.'],
  'parts:known-hole': ['An outside part of this app has a known weak spot.', 'Ask whoever built it, or your AI, to update it.'],
  'code:review': ['The last AI review of this code left a problem open.', 'Ask your AI to fix it.'],
  'network:file': ['Somebody in your network warned about a file here.', 'Do not open it.'],
  'network:site': ['Somebody in your network warned about a site that a file here links to.', 'Do not sign in or pay there.'],
  'ai:trick': ['An AI took a file here for a trick.', 'Do not do what it asks before you have asked the sender in another way.'],
};
function wordsFor(f) {
  if (OURS[f.rule]) return OURS[f.rule];
  if (RULES[f.rule]) return [`${RULES[f.rule].title}.`, RULES[f.rule].fix];
  return f.rule.startsWith('agents:') ? [f.title, f.fix] : ['Something here needs a look.', ''];
}

// One folder of `atris sentinel dashboard --json` as what the account gets.
function eventsOf(folder) {
  const check = events.folderEvent(folder);
  if (!check) return [];
  const about = (kind, key, o) => events.makeEvent({ kind, repo: check.repo, fingerprint: mark(folder.id, key), occurredAt: folder.checked_at, ...o });
  const list = [...folder.fix_now, ...folder.worth_a_look].map((f) => {
    const [title, todo] = wordsFor(f);
    return about(f.rule.startsWith('agents:') ? 'agent_check' : 'threat', f.id, { severity: f.level === 'danger' ? 'high' : 'medium', title, detail: `${todo} The dashboard on your computer shows where.`, status: 'open', ...(f.first_seen ? { occurredAt: f.first_seen } : {}) });
  });
  // Without this the account would say that nobody looked at the AI helpers.
  const ai = folder.checked.find((a) => a.id === 'agents');
  if (ai && ai.state === 'checked' && !ai.missing && !list.some((e) => e.kind === 'agent_check')) list.push(about('agent_check', 'agents', { title: 'The settings of the AI helpers here are fine.', status: 'resolved' }));
  return [check, ...list];
}

const preview = (deps) => foldersNow(deps).flatMap(eventsOf);

// ---------------------------------------------------------------- the account

const SIGN_IN = 'this computer is not signed in to Atris. sign in with: atris login';
const savedSignIn = (deps) => deps.account || require('../utils/auth').readActiveCredentials() || {};

// Who is signed in here. A sign-in that is about to run out is renewed, because
// the timer may be the only one to use it for weeks.
async function signedIn(deps) {
  if (deps.account) return deps.account;
  const auth = require('../utils/auth');
  let c = savedSignIn(deps);
  if (c.refresh_token && auth.shouldRefreshToken(c.token)) {
    const r = await auth.performTokenRefresh(c, require('../utils/api').apiRequestJson, { validate: false }).catch(() => ({}));
    if (r.ok) c = r.payload.credentials;
  }
  const id = String(c.user_id || (auth.decodeJwtClaims(c.token) || {}).sub || '');
  return { token: id && c.token, id };
}

// Damaged notes count as none.
function readNotes(deps) {
  try { return health.readJson(notesPath(deps), {}) || {}; } catch { return {}; }
}

// How it is, for the page, the terminal and an AI.
function online(deps) {
  const on = Boolean(answerOf(deps));
  const { sent_at: sent = null, problem = '' } = on ? readNotes(deps) : {};
  return { on, signed_in: Boolean(savedSignIn(deps).token), sent_at: sent, problem };
}

// Two at once could put an old answer over a newer one, so each waits its turn.
async function myTurn(deps) {
  for (let i = 0; ; i += 1) {
    const held = acquireFileLock(path.join(health.base(deps), 'online.lock'), { staleAfterMs: 600000 });
    if (held.ok || i > 100) return held;
    await new Promise((go) => { setTimeout(go, 250); });
  }
}

// Why something that was open is not any more. Not everything that ends is solved.
function whyOver(id, { folder, kind }, folders, closing) {
  if (closing) return 'Seeing this folder online was switched off.';
  const p = folders.find((x) => x.id === folder);
  if (!p) return 'Sentinel no longer looks after this folder.';
  if (p.marked_fine.some((f) => f.ids.some((x) => mark(p.id, x) === id))) return 'You marked this as fine.';
  return kind === 'scan_finished' ? 'It was checked again later.' : 'The last check did not find it any more.';
}

// The last word about a folder. It stays open, or the account would say that
// nothing needs the person while it knows nothing any more.
const lastWord = (p) => [events.folderEvent(p)].filter(Boolean).map((e) => events.makeEvent({ ...e, severity: 'low', title: 'This folder is not shown here any more.', detail: 'Seeing it online was switched off on the computer. What you see about it is from before.', status: 'open', fingerprint: mark(p.id, 'off') }));

// Tells the account what is open now, and what is over since the last time.
// closing: the answer that was just taken back, so this is the last time. Never
// throws. Returns why it did not work, or ''.
async function tell(deps, closing) {
  let held;
  try {
    held = await myTurn(deps);
    if (!held.ok) return 'another check is still sending';
    const answer = closing || answerOf(deps); // the person may have switched it off while this waited
    if (!answer) return '';
    const who = await signedIn(deps);
    const old = readNotes(deps);
    let open = old.account === answer.account ? old.open || {} : {};
    let problem = '';
    if (!who.token) problem = SIGN_IN;
    else if (who.id !== answer.account) problem = 'this computer is signed in to another Atris account now. to use that one, switch this off and on again';
    else {
      const folders = foldersNow(deps);
      const list = folders.flatMap((p) => (closing ? lastWord : eventsOf)(p).map((e) => [e, p.id]));
      const opened = Object.fromEntries(list.filter(([e]) => e.status === 'open').map(([{ kind, repo, severity, title, fingerprint }, folder]) => [fingerprint, { folder, kind, repo, severity, title }]));
      const now = list.map(([e]) => e);
      const over = Object.entries(open).filter(([id]) => !now.some((e) => e.fingerprint === id)).map(([id, e]) => ({ ...e, detail: whyOver(id, e, folders, closing), status: 'resolved', fingerprint: id }));
      const r = await events.postEvents([...now, ...over], { token: who.token, base: deps.base });
      open = r.ok ? opened : { ...open, ...opened }; // some of it may have arrived
      if (!r.ok) problem = require('./sentinel-cloud').isSignInFailure(r.reason) ? SIGN_IN : /^the server said/.test(r.reason) ? `it could not be sent: ${r.reason}` : `Atris could not be reached (${r.reason})`;
      else if (r.refused) problem = `your account did not take ${health.one(r.refused, 'line')} of it`;
    }
    health.writeJson(notesPath(deps), { account: answer.account, sent_at: problem ? old.sent_at : new Date().toISOString(), problem, open });
    return problem;
  } catch (e) { return `it could not be sent: ${health.reason(e)}`; } finally { if (held && held.ok) held.release(); }
}

// After a check, or when the person decided something. Returns why it did not
// work, or ''. again: only if the last try failed.
async function sync(deps, { again = false } = {}) {
  return !answerOf(deps) || (again && !readNotes(deps).problem) ? '' : tell(deps);
}

// Off is off at once. The account gets one last word, or it would show old
// problems for good. Off again tries that once more, if it did not get through.
// Returns why it did not work, '' when it did, null when it was off already.
async function turn(on, deps) {
  const { account, problem } = readNotes(deps);
  const before = answerOf(deps) || (problem ? { account } : null);
  const save = (answer) => consent.saveSettings({ folders_online: answer }, { homeDir: health.homeOf(deps) });
  if (!on) { save(undefined); return before && tell(deps, before); }
  const who = await signedIn(deps);
  if (!who.token) return SIGN_IN;
  save({ account: who.id, at: new Date().toISOString() });
  return tell(deps);
}

module.exports = { online, preview, sync, turn, OURS };
