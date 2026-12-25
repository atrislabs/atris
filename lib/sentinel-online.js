'use strict';

// The protected folders in the person's own Atris account, to look at from a
// phone or to ask an AI about. Off until the person turns it on, and then only
// for the account that is signed in at that moment.
//
// The account hears what the dashboard here says: one event for the check of
// each folder and one for each open problem. The name of the folder goes along,
// and every sentence is one of Sentinel's own. A file, its name, its words, an
// outside part, a site or a person never goes along.
//
// Every try asks the same: what should the account know now, and what did it
// hear last? So a try that failed, a program that was ended on the way and a
// switch turned off without the internet all end well with the next try.
//
//   ~/.atris/sentinel/settings.json   folders_online: the person's answer
//   ~/.atris/sentinel/online.json     what each account heard

const path = require('path');
const auth = require('../utils/auth');
const consent = require('./sentinel-consent');
const events = require('./sentinel-events');
const health = require('./sentinel-health');
const { acquireFileLock } = require('./file-lock');
const { RULES } = require('./sentinel-folder');

const mark = (folder, key) => events.fingerprint('folder', folder, key); // the same thing keeps its row in the account
const answerOf = (deps) => consent.readSettings({ homeDir: health.homeOf(deps) }).folders_online || {};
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

// ---------------------------------------------------------------- what it heard

// For each account: the folders it knows, what is open there, what it surely
// heard last in short, when that was and why the last try failed. Damaged notes
// count as none.
const notesPath = (deps) => path.join(health.base(deps), 'online.json');
function allNotes(deps) {
  try { return health.readJson(notesPath(deps), {}) || {}; } catch { return {}; }
}
const notesOf = (id, deps) => ({ folders: {}, open: {}, ...allNotes(deps)[id] });
const keep = (id, notes, deps) => health.writeJson(notesPath(deps), { ...allNotes(deps), [id]: notes });

// The folders this account may see, and those it knows from before.
function sees(id, deps, projects) {
  const shown = answerOf(deps).account === id ? projects : [];
  return { shown, before: Object.entries(notesOf(id, deps).folders).filter(([f]) => !shown.some((p) => p.id === f)) };
}

// What an account should know, in short: enough to see that it changed.
function short(id, deps, projects) {
  const ids = (list) => list.map((f) => f.id);
  return events.fingerprint(JSON.stringify(sees(id, deps, projects).shown.map((p) => [p.id, p.checked_at, p.state, ids(p.fix_now), ids(p.worth_a_look)])));
}

// The accounts that do not know how things are now.
function behind(deps, projects = foldersNow(deps)) {
  const known = allNotes(deps);
  return [...new Set([answerOf(deps).account, ...Object.keys(known)])].filter((id) => id && short(id, deps, projects) !== (known[id] || {}).heard);
}

// All that this account should know. A folder it is not shown any more gets a
// last word. That one stays open, or the account would say that nothing needs
// the person while it knows nothing any more.
function newsFor(id, deps, projects) {
  const { open } = notesOf(id, deps);
  const { shown, before } = sees(id, deps, projects);
  const why = answerOf(deps).account === id ? 'Sentinel does not look after it any more.' : 'Seeing it online was switched off on the computer.';
  return [
    // Without a result of a check, all stays as the account has it.
    ...shown.flatMap((p) => (p.checked_at ? eventsOf(p).map((e) => ({ ...e, folder: p.id })) : Object.values(open).filter((e) => e.folder === p.id))),
    ...before.map(([folder, repo]) => open[mark(folder, 'last')] || { ...events.makeEvent({ kind: 'scan_finished', repo, severity: 'low', title: 'This folder is not shown here any more.', detail: `${why} What you see about it is from before.`, status: 'open', fingerprint: mark(folder, 'last') }), folder }),
  ];
}

// Why something that was open is not any more. Not everything that ends is solved.
function whyOver({ fingerprint: id, folder, kind }, shown, deps) {
  if (id === mark(folder, 'last')) return 'This folder is shown here again.';
  const p = shown.find((x) => x.id === folder);
  if (!p) return 'This folder is not shown here any more.';
  if (p.marked_fine.some((f) => f.ids.some((x) => mark(p.id, x) === id))) return 'You marked this as fine.';
  if (((health.readHealth(p.id, deps) || {}).findings || []).some((f) => f.level === 'note' && mark(p.id, f.id) === id)) return 'It is still there, but there is nothing to do about it now.';
  return kind === 'scan_finished' ? 'A newer check took its place.' : 'The last check did not find it any more.';
}

// ---------------------------------------------------------------- the account

const SIGN_IN = 'this computer is not signed in to Atris. sign in with: atris login';
const active = (deps) => deps.signIn || auth.readActiveCredentials() || {};
const idOf = (c) => (c && c.token && auth.accountOf(c)) || '';

// The sign-in of this account on this computer: the active one, or the profile
// it was switched on with (atris switch).
function signInOf(id, deps) {
  const answer = answerOf(deps);
  const profile = answer.account === id ? answer.profile : notesOf(id, deps).profile;
  return [active(deps), profile && { ...auth.loadProfile(profile), source_profile: profile }].find((c) => idOf(c) === id);
}

// One that is about to run out is renewed first, because the timer may be the
// only one to use it for weeks. Nobody waits long for this. Returns the sign-in
// as it is after that, somebody else may have signed in meanwhile, and whether
// Atris gave no answer.
async function renewed(id, deps) {
  const c = signInOf(id, deps);
  if (!c || deps.signIn || !c.refresh_token || !auth.shouldRefreshToken(c.token)) return { c };
  let silent = false;
  const ask = async (at, o) => {
    const r = await require('../utils/api').apiRequestJson(at, { ...o, timeoutMs: 10000, retries: 0 });
    silent = !r.status || r.status >= 500;
    return r;
  };
  await auth.performTokenRefresh(c, ask, { validate: false }).catch(() => {});
  return { c: signInOf(id, deps), silent };
}

// Why it did not arrive, in words that help. What the server wrote stays out.
function whyNot({ reason, refused }, silent) {
  if (refused) return `your account did not take ${health.one(refused, 'line')} of it`;
  if (require('./sentinel-cloud').isSignInFailure(reason)) return silent ? 'your sign-in could not be renewed yet, because Atris did not answer' : SIGN_IN;
  const [, status] = /^the server said (\d+)/.exec(reason) || [];
  return status ? `Atris had a problem and did not take it (error ${status})` : `Atris could not be reached. are you online? (${health.reason(reason)})`;
}

// Tells one account what is new for it, until nothing is. How things are is read
// again after every wait, so a switch that was turned off meanwhile counts at
// once. Returns why it did not work, or ''.
async function tell(id, deps) {
  for (;;) {
    const { c, silent } = await renewed(id, deps);
    const projects = foldersNow(deps);
    const now = short(id, deps, projects);
    const notes = notesOf(id, deps);
    if (now === notes.heard) return '';
    let problem = '';
    if (!c && idOf(active(deps))) problem = `this computer is signed in to another Atris account now${answerOf(deps).account === id ? '. to use that one, switch this off and on again' : ''}`;
    else if (!c) problem = SIGN_IN;
    else {
      const news = newsFor(id, deps, projects);
      const open = Object.fromEntries(news.filter((e) => e.status === 'open').map((e) => [e.fingerprint, e]));
      const over = Object.values(notes.open).filter((e) => !open[e.fingerprint]).map((e) => ({ ...e, status: 'resolved', detail: whyOver(e, sees(id, deps, projects).shown, deps) }));
      const next = { ...notes, profile: c.source_profile, folders: { ...notes.folders, ...Object.fromEntries(news.map((e) => [e.folder, e.repo])) } };
      // Noted before it leaves. If no answer comes, all of it may have arrived or none.
      keep(id, { ...next, open: { ...notes.open, ...open }, heard: '' }, deps);
      const r = await events.postEvents([...news, ...over], { token: c.token, base: deps.base, still: () => short(id, deps, foldersNow(deps)) === now });
      if (r.ok && !r.refused) keep(id, { ...next, open, heard: now, sent_at: new Date().toISOString(), problem: '' }, deps);
      else if (!r.stopped) problem = whyNot(r, silent);
    }
    if (problem) { keep(id, { ...notesOf(id, deps), problem }, deps); return problem; }
  }
}

// Two at once could put an old answer over a newer one, so each waits its turn,
// for as long as one call may take. Whoever has it reads again after each call,
// so nothing gets lost when the wait is over.
async function myTurn(deps) {
  for (const end = Date.now() + 30000; ;) {
    const held = acquireFileLock(path.join(health.base(deps), 'online.lock'), { staleAfterMs: 600000 });
    if (held.ok || Date.now() > end) return held;
    await new Promise((go) => { setTimeout(go, 250); });
  }
}

// Tells each account what is new for it, if anything is. Returns why one of
// them does not know everything: the one named, else the one it is switched on
// for. Never throws.
async function sync(deps, named) {
  let held;
  try {
    const id = named || answerOf(deps).account;
    if (!behind(deps).length) return '';
    held = await myTurn(deps);
    let problem = '';
    if (held.ok) for (const x of behind(deps)) { const no = await tell(x, deps); if (x === id) problem = no; }
    return held.ok || !id ? problem : 'another check is telling it right now';
  } catch (e) { return `it could not be sent: ${health.reason(e)}`; } finally { if (held && held.ok) held.release(); }
}

// Whether somebody still waits for news that can be told from here.
const owes = (deps) => behind(deps).some((id) => signInOf(id, deps));

// How it is, for the page, the terminal and an AI. A problem while it is off
// means that the account was not told yet.
function online(deps, projects) {
  const { account, email = '' } = answerOf(deps);
  const late = behind(deps, projects);
  const id = account || late[0];
  const { sent_at: sent = null, problem } = id ? notesOf(id, deps) : {};
  const why = late.includes(id) ? problem || 'the last check was not sent yet' : '';
  return { on: Boolean(account), email, signed_in: Boolean(idOf(active(deps))) && why !== SIGN_IN, sent_at: sent, problem: why };
}

// On is for the account that is signed in now. Off counts at once, and the
// account hears one last word. Returns why it does not know yet, or ''. Null
// when it was off already and nobody waits for that word.
async function turn(on, deps) {
  const save = (answer) => consent.saveSettings({ folders_online: answer }, { homeDir: health.homeOf(deps) });
  const c = active(deps);
  if (on && !idOf(c)) return SIGN_IN;
  if (on) save({ account: idOf(c), email: c.email || undefined, profile: c.source_profile, at: new Date().toISOString() });
  const id = answerOf(deps).account || behind(deps)[0];
  if (!on) save(undefined);
  return id ? sync(deps, id) : null;
}

module.exports = { online, owes, preview, sync, turn, OURS };
