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
// Which folders are active there, one report for each check and the fixes that
// wait for a yes go first, see lib/sentinel-assets.js.
//
//   ~/.atris/sentinel/settings.json   folders_online: the person's answer
//   ~/.atris/sentinel/online.json     what each account heard

const path = require('path');
const auth = require('../utils/auth');
const consent = require('./sentinel-consent');
const events = require('./sentinel-events');
const health = require('./sentinel-health');
const assets = require('./sentinel-assets');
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

const FOUND_BY = { agents: 'agents', parts: 'parts', code: 'code' };

// One folder of `atris sentinel dashboard --json` as what the account gets.
// repo: its name there. open: what is open there already.
// each: what an AI review found in the code, for a folder that was added to the
// account. Each gets a line of its own under the id its fix has there too.
function eventsOf(folder, repo, open, each = null) {
  const about = (kind, key, { by, ...o }) => ({ ...events.makeEvent({ kind, repo, fingerprint: mark(folder.id, key), occurredAt: folder.checked_at, ...o }), found_by: by });
  const code = (each || []).map((f) => ({ ...about('threat', '', { by: 'code', severity: ['critical', 'high', 'medium', 'low'].includes(f.severity) ? f.severity : f.level === 'danger' ? 'high' : 'medium', title: OURS[f.rule][0], detail: `${OURS[f.rule][1]} The dashboard on your computer shows where.`, status: 'open', occurredAt: f.first_seen || folder.checked_at }), fingerprint: f.finding }));
  const list = [...folder.fix_now, ...folder.worth_a_look].filter((f) => !each || f.rule !== 'code:review').map((f) => {
    const [title, todo] = wordsFor(f);
    const kind = f.rule.startsWith('agents:') ? 'agent_check' : 'threat';
    // Two passwords in one file are one line. It stays that line when another one comes or goes.
    const key = f.ids.find((x) => (open[keyOf(folder.id, mark(folder.id, x))] || {}).kind === kind) || f.id;
    return about(kind, key, { by: FOUND_BY[f.rule.split(':')[0]] || 'files', severity: f.level === 'danger' ? 'high' : 'medium', title, detail: `${todo} The dashboard on your computer shows where.`, status: 'open', ...(f.first_seen ? { occurredAt: f.first_seen } : {}) });
  });
  // Without this the account would say that nobody looked at the AI helpers.
  const ai = folder.checked.find((a) => a.id === 'agents');
  if (ai && ai.state === 'checked' && !ai.missing && !list.some((e) => e.kind === 'agent_check')) list.push(about('agent_check', 'agents', { by: 'agents', title: 'The settings of the AI helpers here are fine.', status: 'resolved' }));
  return [events.folderEvent(folder, repo), ...list, ...code];
}

const found = (folder, deps) => (health.readHealth(folder, deps) || {}).findings || [];
// What is open in the code of a folder and was not marked as fine.
const codeOf = (p, deps) => found(p.id, deps).filter((f) => f.rule === 'code:review' && f.finding && f.level !== 'note' && !p.marked_fine.some((x) => x.ids.includes(f.id)));

// The folders as this account gets them. Without a result of a check, all stays
// as the account has it. Two folders of one name would be one there, so the
// later one gets a bit of its id. Once told, a name stays.
function linesOf(projects, { folders, open }, deps) {
  const names = { ...folders };
  return projects.flatMap((p) => {
    const name = events.folderName(p);
    names[p.id] = names[p.id] || (assets.linkOf(p.id, deps) || {}).repo || (Object.values(names).includes(name) ? `${name}-${p.id.slice(0, 4)}` : name);
    return p.checked_at ? eventsOf(p, names[p.id], open, assets.linkOf(p.id, deps) && codeOf(p, deps)).map((e) => ({ ...e, folder: p.id })) : Object.values(open).filter((e) => e.folder === p.id);
  });
}

// What the account of now gets, or would get.
const preview = (deps) => linesOf(stillThere(foldersNow(deps), deps), notesOf(answerOf(deps).account || idOf(active(deps)), deps), deps).map(({ folder, found_by: _, ...e }) => e);

// A folder that was removed in the account is over there.
const stillThere = (projects, deps, id = answerOf(deps).account) => { const gone = assets.removedThere(id, deps); return projects.filter((p) => !gone.has(p.id)); };

// The lines of one folder for the report of its check. None when the account
// knew it by another name before, or each line would stand there twice.
// What is over goes along, because Atris believes that from the check alone.
function linesFor(folder, repo, deps) {
  const notes = notesOf(answerOf(deps).account, deps);
  const shown = foldersNow(deps).filter((p) => p.id === folder);
  const now = linesOf(shown, notes, deps);
  const over = Object.values({ ...notes.gone, ...notes.open }).filter((e) => e.folder === folder && e.found_by && !now.some((x) => x.fingerprint === e.fingerprint)).map((e) => closed(e, shown, deps));
  return [...over, ...now].filter((e) => e.repo === repo).map(({ folder: _, repo: __, ...e }) => e);
}
// A report arrived that said these are over, and its check was whole. So they are over there too.
function closedBy(folder, marks, deps) {
  if (!marks.length) return;
  const { account } = answerOf(deps);
  const notes = notesOf(account, deps);
  const left = (list) => byKey(Object.values(list || {}).filter((e) => e.folder !== folder || !marks.includes(e.fingerprint)));
  keep(account, { ...notes, open: left(notes.open), gone: left(notes.gone) }, deps);
}

// ---------------------------------------------------------------- what it heard

// For each account: the folders it knows, what is open there, what it surely
// heard last in short, when that was and why the last try failed. Damaged notes
// count as none.
// Two folders can have the same problem in their code, under the same id. Here each has its own.
const keyOf = (folder, mark) => `${folder} ${mark}`;
const byKey = (list) => Object.fromEntries(list.map((e) => [keyOf(e.folder, e.fingerprint), e]));

const notesPath = (deps) => path.join(health.base(deps), 'online.json');
function allNotes(deps) {
  try { return Object.fromEntries(Object.entries(health.readJson(notesPath(deps), {})).filter(([, n]) => n.folders && Object.values(n.open).every(Boolean)).map(([id, n]) => [id, { ...n, open: byKey(Object.values(n.open)) }])); } catch { return {}; }
}
const notesOf = (id, deps) => ({ folders: {}, open: {}, heard: short([]), ...allNotes(deps)[id] });
const keep = (id, notes, deps) => health.writeJson(notesPath(deps), { ...allNotes(deps), [id]: notes });

// All that this account should know. A folder it is not shown any more gets a
// last word. That one stays open, or the account would say that nothing needs
// the person while it knows nothing any more.
const shownTo = (id, deps, projects) => (answerOf(deps).account === id ? stillThere(projects, deps) : []);
function newsFor(id, deps, projects = foldersNow(deps)) {
  const notes = notesOf(id, deps);
  const shown = shownTo(id, deps, projects);
  const removed = assets.removedThere(id, deps);
  const why = answerOf(deps).account === id ? 'Sentinel does not look after it any more.' : 'Seeing it online was switched off on the computer.';
  return [
    ...linesOf(shown, notes, deps),
    ...Object.entries(notes.folders).filter(([folder]) => !shown.some((p) => p.id === folder) && !removed.has(folder)).map(([folder, repo]) => notes.open[keyOf(folder, mark(folder, 'last'))] || { ...events.makeEvent({ kind: 'scan_finished', repo, severity: 'low', title: 'This folder is not shown here any more.', detail: `${why} What you see about it is from before.`, status: 'open', fingerprint: mark(folder, 'last') }), folder }),
  ];
}

// The same in short, to see if it changed. A last word is the same one, whenever it is said.
const isLast = (e) => e.fingerprint === mark(e.folder, 'last');
const short = (news) => events.fingerprint(JSON.stringify(news.map((e) => (isLast(e) ? e.folder : e))));

// The accounts that do not know how things are now.
const behind = (deps, projects = foldersNow(deps)) => [...new Set([answerOf(deps).account, ...Object.keys(allNotes(deps))])].filter((id) => id && short(newsFor(id, deps, projects)) !== notesOf(id, deps).heard);

// Closes what was open and is not any more, with the reason and the time. Only
// what a check did not find any more is solved. The rest is closed as a mere
// note, and the line of an older check keeps its time or it would look new. A
// last word gets the new time: a folder that was hidden on the page in the
// meantime is only shown again once something newer is heard of it.
const SOLVED = 'The last check did not find it any more.';
function whyOver({ fingerprint: id, folder, kind }, shown, deps) {
  if (id === mark(folder, 'last')) return 'This folder is shown here again.';
  const p = shown.find((x) => x.id === folder);
  if (!p) return 'This folder is not shown here any more.';
  const among = (rows) => rows.some((f) => f.ids.some((x) => mark(p.id, x) === id));
  if (among(p.marked_fine)) return 'You marked this as fine.';
  if (among([...p.fix_now, ...p.worth_a_look])) return 'It is still there, and part of another line now.';
  const same = found(p.id, deps).find((f) => f.finding === id);
  if (same && p.marked_fine.some((x) => x.ids.includes(same.id))) return 'You marked this as fine.';
  if (found(p.id, deps).some((f) => f.level === 'note' && (mark(p.id, f.id) === id || f === same))) return 'It is still there, but there is nothing to do about it now.';
  return kind === 'scan_finished' ? 'A newer check took its place.' : SOLVED;
}
function closed(e, shown, deps) {
  const detail = whyOver(e, shown, deps);
  return { ...e, status: 'resolved', detail, severity: detail === SOLVED ? e.severity : 'info', ...(e.kind === 'scan_finished' && !isLast(e) ? {} : { occurred_at: new Date().toISOString() }) };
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
  const [, status] = /^the server said (\d+)/.exec(reason) || [];
  if (['401', '403'].includes(status)) return silent ? 'your sign-in could not be renewed yet, because Atris did not answer' : SIGN_IN;
  return status ? `Atris had a problem and did not take it (error ${status})` : `Atris could not be reached. are you online? (${health.reason(reason)})`;
}

// Tells one account what is new for it, until nothing is. How things are is read
// again after every wait and right before anything leaves, so a switch that was
// turned off meanwhile counts at once. Returns why it did not work, or ''.
async function tell(id, deps) {
  for (;;) {
    const { c, silent } = await renewed(id, deps);
    const projects = foldersNow(deps);
    const notes = notesOf(id, deps);
    const news = newsFor(id, deps, projects);
    const now = short(news);
    if (now === notes.heard) return '';
    let problem = '';
    if (!c && idOf(active(deps))) problem = `this computer is signed in to another Atris account now${answerOf(deps).account === id ? '. to use that one, switch this off and on again' : ''}`;
    else if (!c) problem = SIGN_IN;
    else {
      const open = byKey(news.filter((e) => e.status === 'open'));
      const removed = assets.removedThere(id, deps);
      const known = (list) => Object.fromEntries(Object.entries(list || {}).filter(([folder, e]) => !removed.has(e.folder || folder)));
      Object.assign(notes, { folders: known(notes.folders), open: known(notes.open), gone: known(notes.gone) });
      const past = Object.entries(notes.open).filter(([key]) => !open[key]).map(([, e]) => e);
      const over = past.map((e) => closed(e, shownTo(id, deps, projects), deps));
      // Atris takes "it is gone" only from the report of a check. Until one with this in it arrived, it is kept here.
      const gone = Object.fromEntries(Object.entries({ ...notes.gone, ...byKey(past.filter((e) => e.found_by && assets.linkOf(e.folder, deps))) }).filter(([key]) => !open[key]));
      const next = { ...notes, gone, profile: c.source_profile, folders: { ...notes.folders, ...Object.fromEntries(news.map((e) => [e.folder, e.repo])) } };
      // Noted when it leaves. If no answer comes then, all of it may have arrived or none.
      let broke;
      const still = () => {
        try {
          if (short(newsFor(id, deps)) !== now) return false;
          keep(id, { ...next, open: { ...notes.open, ...open }, heard: '' }, deps);
          return true;
        } catch (e) { broke = e; return false; }
      };
      // What is open goes along each time, so a line that the person closed on the
      // page by mistake comes back. A last word that arrived is not said again.
      const r = await events.postEvents([...news.filter((e) => !(isLast(e) && notes.heard && notes.open[keyOf(e.folder, e.fingerprint)])), ...over], { token: c.token, base: deps.base, still });
      if (broke) throw broke;
      if (r.ok && !r.refused) keep(id, { ...next, open, heard: now, sent_at: new Date().toISOString(), problem: '' }, deps);
      else if (!r.stopped) {
        problem = whyNot(r, silent);
        if (!r.saved && /^the server said 4/.test(r.reason)) keep(id, notes, deps); // a plain no, so it heard nothing
      }
    }
    if (problem) { keep(id, { ...notesOf(id, deps), problem }, deps); return problem; }
  }
}

// Two at once could put an old answer over a newer one, so each waits its turn,
// for as long as one call may take. Whoever has it reads again after each call,
// so nothing gets lost when the wait is over.
async function myTurn(deps, lock = 'online.lock') {
  for (const end = Date.now() + 30000; ;) {
    const held = acquireFileLock(path.join(health.base(deps), lock), { staleAfterMs: 600000 });
    if (held.ok || Date.now() > end) return held;
    await new Promise((go) => { setTimeout(go, 250); });
  }
}

// Tells each account what is new for it, if anything is. Returns why one of
// them does not know everything: the one named, else the one it is switched on
// for. Never throws.
async function sync(deps, named) {
  let held;
  const first = await assets.tell(deps);
  try {
    const id = named || answerOf(deps).account;
    if (!behind(deps).length) return first;
    held = await myTurn(deps);
    let problem = '';
    if (held.ok) for (const x of behind(deps)) { const no = await tell(x, deps); if (x === id) problem = no; }
    return held.ok || !id ? problem || first : 'another check is telling it right now';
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
  return { on: Boolean(account), fixes: Boolean(answerOf(deps).fixes), email, signed_in: Boolean(idOf(active(deps))) && why !== SIGN_IN, sent_at: sent, problem: why };
}

// On is for the account that is signed in now. Off counts at once, and the
// account hears one last word. Returns why it does not know yet, or ''. Null
// when it is off and nobody waits for that word. fixes: the person was told that
// the lines a fix changes go along, and did not say no.
async function turn(on, deps, { fixes = false } = {}) {
  const c = active(deps);
  if (on && !idOf(c)) return SIGN_IN;
  const { account } = answerOf(deps);
  consent.saveSettings({ folders_online: on ? { account: idOf(c), email: c.email || undefined, profile: c.source_profile, fixes, at: new Date().toISOString() } : undefined }, { homeDir: health.homeOf(deps) });
  if (on) {
    await assets.tell(deps, { ask: true });
    assets.firstReports(deps);
  }
  const late = behind(deps);
  const id = on ? idOf(c) : late.includes(account) ? account : late[0];
  return id ? sync(deps, id) : null;
}

// For a person who waits for an answer: three seconds at most. The work goes on.
async function soon(work) {
  let late;
  try { return await Promise.race([work, new Promise((go) => { late = setTimeout(go, 3000); })]); } finally { clearTimeout(late); }
}

module.exports = { closedBy, linesFor, myTurn, online, owes, preview, signIn: renewed, soon, sync, turn, whyNot, OURS };
