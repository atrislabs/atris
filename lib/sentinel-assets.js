'use strict';

// Which protected folders may be checked right now, and what the person's
// Atris account hears about each check. The checks run on this computer, only
// while it is on. Nothing here runs in the cloud.
//
// A folder is read only when it was added on this computer and is not paused.
// While `online` is on it also has to be active in the account, where the
// person said that they may protect it. That is never said from here.
//
// Pausing and removing here count at once and need no internet. They stay on
// this computer. The account hears of a pause, but what is switched on there
// only the person changes, signed in on the website, never this login. A change made there counts here as soon as the
// account is asked. When it can not be asked, its last answer stands, and a
// folder it never knew waits.
//
//   ~/.atris/sentinel/projects.json   paused: { at } by --pause,
//                                     there: paused or removed in the account, resumed_at, as: its name there,
//                                     asset: what it is there, should assets.json get lost
//   ~/.atris/sentinel/assets.json     for each account: folder id to asset
//   ~/.atris/sentinel/reports/        one file for each check on its way

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const health = require('./sentinel-health');
const consent = require('./sentinel-consent');
const cloud = require('./sentinel-cloud');
const { cleanName } = require('./sentinel-folder-text');
const { hides } = require('./sentinel-folder');

const online = () => require('./sentinel-online');
const answer = (deps) => consent.readSettings({ homeDir: health.homeOf(deps) }).folders_online || {};
const file = (deps) => path.join(health.base(deps), 'assets.json');
const pageUrl = () => `${require('../utils/api').getAppBaseUrl()}/dashboard/sentinel`;

// Damaged notes count as none: then no folder is active until the account was asked.
function notesOf(id, deps) {
  let all = {};
  try { all = health.readJson(file(deps), {}) || {}; } catch {}
  return { links: {}, waits: {}, asked: [], removed: {}, ...all[id] };
}
function save(id, notes, deps) {
  let all = {};
  try { all = health.readJson(file(deps), {}) || {}; } catch {}
  health.writeJson(file(deps), { ...all, [id]: notes });
}
// Added to the account, and no check arrived there yet.
const isNew = (folder, deps) => { const l = linkOf(folder, deps); return Boolean(l) && !l.told && !waiting(deps).some((r) => r.folder === folder); };
const linkOf = (folder, deps) => notesOf(answer(deps).account, deps).links[folder] || null;

// ---------------------------------------------------------------- may it be read

const said = (p) => p.as || cleanName(path.basename(p.path)) || p.name;

// Why this folder is not read now, or '' when it may be. Asked from the files
// each time, because a person can pause it from another window.
function held(folder, deps) {
  const p = health.readProjects(deps).projects.find((x) => x.id === folder);
  if (!p) return 'it is not on the list of this computer.';
  const back = `atris sentinel protect --resume ${quote(p.path)}`;
  if (p.paused) return `paused. to go on: ${back}`;
  if (p.there === 'removed') return `it was removed in your Atris account. add it again at ${pageUrl()}, or take it off this computer: atris sentinel protect --stop ${quote(p.path)}`;
  const { account } = answer(deps);
  if (!account) return p.there ? `it was paused in your Atris account. to go on: ${back}` : '';
  const notes = notesOf(account, deps);
  if (notes.old || (notes.links[folder] || {}).status === 'active') return '';
  if (notes.links[folder]) return `it is paused in your Atris account. only you can change that there: ${pageUrl()}`;
  if (!notes.known || !notes.asked.includes(folder)) return 'your Atris account could not be asked yet if this folder is active there.';
  return notes.waits[folder] || `it is not in your Atris account yet. add "${said(p)}" at ${pageUrl()}`;
}
const quote = (s) => (/^[\w./~@+-]+$/.test(s) ? s : `'${s.replace(/'/g, "'\\''")}'`);

// The checks the person chose for it, or undefined for all of them.
const checksOf = (folder, deps) => (linkOf(folder, deps) || {}).checks;
const hoursOf = (folder, deps) => (linkOf(folder, deps) || {}).hours || 0;
// Removed there means deleted there, so this account hears nothing more of these.
const removedThere = (id, deps) => new Set(Object.keys(notesOf(id, deps).removed));

function change(folder, set, deps) {
  const data = health.readProjects(deps);
  const p = data.projects.find((x) => x.id === folder);
  if (!p) return;
  set(p);
  health.writeJson(path.join(health.base(deps), 'projects.json'), data);
}
// Two switches, and a folder is read only with both on. This one is the
// person's here, and nothing the account says ever turns it.
const pause = (folder, on, deps) => change(folder, (p) => { if (on) p.paused = { at: new Date().toISOString() }; else { delete p.paused; delete p.there; p.resumed_at = new Date().toISOString(); } }, deps);
const setThere = (folder, status, deps) => {
  const p = health.readProjects(deps).projects.find((x) => x.id === folder);
  if (p && (p.there || 'active') !== status) change(folder, (x) => { if (status === 'active') { delete x.there; x.resumed_at = new Date().toISOString(); } else x.there = status; }, deps);
};
const nameIt = (folder, as, deps) => change(folder, (p) => { p.as = cleanName(as); }, deps);

// ---------------------------------------------------------------- the account

// One call. no: why there is no usable answer, in words for a person.
async function caller(id, deps) {
  const { c, silent } = await online().signIn(id, deps);
  return async (method, at, body = null) => {
    const no = (reason) => ({ status: 0, no: online().whyNot({ reason }, silent) });
    if (!c) return no('the server said 401');
    let res;
    try { res = await cloud.request(method, `${deps.base || cloud.apiBase()}/sentinel/${at}`, { token: c.token, body, timeoutMs: 15000, wholeMs: 30000, mostBytes: 1e7, still: () => answer(deps).account === id }); } catch (e) { return e.stopped ? { status: 0, no: 'it was switched off meanwhile' } : no(e.message); }
    if (res.status < 500 && !(res.json && typeof res.json === 'object')) return no('the answer did not come from Atris');
    return { status: res.status, json: res.json, ok: res.status >= 200 && res.status < 300, no: res.status < 300 ? '' : online().whyNot({ reason: cloud.httpError(res) }, silent) };
  };
}

// An account without an invitation or a plan, or a server that does not know
// this. Never taken for a removed folder.
const NOT_YET = 'this Atris account does not have Sentinel online';
const KEPT = `${NOT_YET}. results are kept on this computer`;

// Asks the account which folders are active and brings both sides together.
// Returns why it did not work, or ''.
async function ask(id, call, deps) {
  const r = await call('GET', 'assets');
  const notes = notesOf(id, deps);
  if (r.status === 404 && !notes.known) { save(id, { ...notes, old: true }, deps); return notes.old ? '' : `${NOT_YET}, so the folders there can not be chosen on the page`; } // said once. the checks here go on as they did
  if (r.status === 404) return KEPT;
  if (!r.ok) return r.no;
  if (!Array.isArray(r.json.assets)) return 'the answer of Atris could not be read';
  const there = new Map(r.json.assets.filter((a) => a && a.id && a.status !== 'removed' && (a.runs_on || 'computer') === 'computer').map((a) => [String(a.id), a]));
  const { projects } = health.readProjects(deps);
  const listed = (folder) => projects.some((p) => p.id === folder);
  const links = { ...notes.links };
  const removed = { ...notes.removed };
  for (const [folder, link] of Object.entries(links)) {
    const a = there.get(link.asset);
    setThere(folder, a ? a.status : 'removed', deps);
    if (a) link.status = a.status; else { delete links[folder]; removed[folder] = true; }
  }
  const waits = {};
  const free = projects.filter((p) => !links[p.id]);
  for (const p of free) {
    const a = there.get(p.asset) || [...there.values()].find((x) => cleanName(x.name) === said(p));
    if (!a) continue;
    const asset = String(a.id);
    const [holder] = Object.entries(links).find(([, l]) => l.asset === asset) || [];
    const other = ` add this one under a name of its own at ${pageUrl()}, then: atris sentinel protect ${quote(p.path)} --as "that name"`;
    const ours = a.id === p.asset;
    if ((holder && listed(holder)) || (!ours && free.filter((x) => said(x) === said(p)).length > 1)) waits[p.id] = `more than one folder here is called "${said(p)}".${other}`;
    else if (!ours && !holder && a.last_check) waits[p.id] = `another computer already reports as "${said(p)}", or this one did before its notes were lost.${other}`;
    else {
      if (holder) delete links[holder]; // that folder is not on the list any more
      links[p.id] = { asset, status: a.status };
      change(p.id, (x) => { x.asset = asset; }, deps);
      delete removed[p.id];
      setThere(p.id, a.status, deps);
    }
  }
  for (const link of Object.values(links)) {
    const a = there.get(link.asset);
    Object.assign(link, { name: cleanName(a.name), repo: String(a.repo || a.name), hours: a.check_every_hours === 168 ? 168 : 24, checks: Array.isArray(a.checks) ? a.checks.map(String) : undefined });
  }
  save(id, { links, waits, removed, asked: projects.map((p) => p.id), known: true }, deps);
  return '';
}

// The folders whose asset has not heard yet that this computer knows them, or
// that they were paused or resumed here.
const pausedHere = (folder, deps) => health.readProjects(deps).projects.some((p) => p.id === folder && p.paused);
const unsaid = (id, deps) => Object.entries(notesOf(id, deps).links).filter(([folder, l]) => l.status === 'active' && l.said !== pausedHere(folder, deps) && health.isListed(folder, deps));
async function sayLinked(id, call, deps) {
  let problem = '';
  for (const [folder, { asset }] of unsaid(id, deps)) {
    const paused = pausedHere(folder, deps);
    const r = await call('POST', `assets/${encodeURIComponent(asset)}/linked`, { paused });
    if (!r.ok) { problem = r.no; continue; }
    const notes = notesOf(id, deps);
    notes.links[folder].said = paused;
    save(id, notes, deps);
  }
  return problem;
}

// Asks (ask: which folders are active), then sends what waits: checks and fixes. Never throws. Returns why not all of it arrived, or ''.
async function tell(deps, { ask: first = false } = {}) {
  let turn;
  try {
    const { account } = answer(deps);
    if (!account) return '';
    const fixes = require('./sentinel-proposals');
    const { old } = notesOf(account, deps);
    if (!first && (old || (!waiting(deps).length && !unsaid(account, deps).length && !fixes.wanted(deps)))) return '';
    turn = await online().myTurn(deps, 'assets.lock');
    if (!turn.ok) return 'another check is telling it right now';
    const call = await caller(account, deps);
    let no = first ? await ask(account, call, deps) : '';
    if (notesOf(account, deps).known) {
      no = await sayLinked(account, call, deps) || no;
      no = await sendReports(account, call, deps) || no;
      no = await fixes.sync(account, call, deps) || no;
    }
    return no;
  } catch (e) { return `it could not be sent: ${health.reason(e)}`; } finally { if (turn && turn.ok) turn.release(); }
}

// ---------------------------------------------------------------- one check, one report

const CHECKS = ['files', 'agents', 'parts'];
const UNIT = { files: 'files', agents: 'files', parts: 'packages', code: 'parts' };
const SLOW_OR_BIG = { slow: 'timed_out', huge: 'too_big', big: 'too_big' };

// What one chosen check did. Done means that it saw all it should, and nothing
// of its kind in the folder is a whole answer too.
function resultOf(id, h, hours) {
  const area = (x) => h.areas.find((a) => a.id === x);
  const [a, files] = [area(id), area('files')];
  const say = (outcome, covered, total, reason) => ({ id, outcome, covered, total, unit: UNIT[id], ...(outcome === 'done' ? {} : { reason }) });
  if (!a) return (h.looked || []).includes(id) ? say('done', 0, 0) : say('failed', 0, 0, files && files.state !== 'checked' && !files.off ? 'unreadable' : 'error');
  if (id === 'files') {
    if (a.state !== 'checked') return say('failed', 0, a.files || 0, a.why || 'unreadable');
    const shut = Object.entries(a.unread || {}).filter(([why, n]) => n && hides(why, h.kind));
    const hidden = shut.reduce((n, x) => n + x[1], 0);
    // A file of a kind Sentinel does not know was seen and not read, so it is in neither number.
    const total = Math.max(hidden, (a.files || 0) - ((a.unread || {}).format || 0));
    return hidden || !total ? say('partial', Math.max(0, total - hidden), total, shut.length && shut.every(([why]) => SLOW_OR_BIG[why]) ? SLOW_OR_BIG[shut[0][0]] : 'unreadable') : say('done', total, total);
  }
  const [read, of] = [a.read || 0, a.of || 0];
  if (id === 'code') {
    if (a.state !== 'checked' || !a.same || !health.within(a.checked_at, hours * 3600000, new Date(h.checked_at))) return say('partial', 0, of, a.broke ? 'error' : 'no_recent_review');
    return a.whole ? say('done', read, of) : say('partial', read, of, a.limited ? 'no_recent_review' : 'stopped');
  }
  // Some stay here on purpose. With all others compared that is no gap, and with none compared nothing was done.
  if (a.why === 'kept_private') return { ...say(read ? 'done' : 'partial', read, of), reason: a.why };
  if (a.why === 'source_unknown') return say('partial', read, of, a.why);
  if (a.state !== 'checked') return say('failed', 0, of, a.why || 'error');
  return a.missing || read < of ? say('partial', read, of, a.why || 'unreadable') : say('done', read, of);
}

// The whole check. Without its files a check of a folder did not work.
function outcomeOf(h, { checks = CHECKS, hours = 24 } = {}) {
  const results = checks.filter((id) => UNIT[id]).map((id) => resultOf(id, h, hours));
  const files = results.find((r) => r.id === 'files');
  const sum = (k) => (files ? files[k] : results.reduce((n, r) => n + r[k], 0));
  const failed = files ? files.outcome === 'failed' : results.every((r) => r.outcome === 'failed');
  // An AI review that read it all goes along when it was not chosen too. Only that can say that a fix worked.
  const code = checks.includes('code') ? null : resultOf('code', h, hours);
  return { outcome: failed ? 'failed' : results.every((r) => r.outcome === 'done') ? 'done' : 'partial', covered: sum('covered'), total: sum('total'), results: [...results, ...(code && code.outcome === 'done' && code.total ? [code] : [])] };
}
const noneOf = (checks = CHECKS, reason) => ({ outcome: 'failed', covered: 0, total: 0, results: checks.filter((id) => UNIT[id]).map((id) => ({ id, outcome: 'failed', covered: 0, total: 0, unit: UNIT[id], reason })) });

const dir = (deps) => path.join(health.base(deps), 'reports');
function waiting(deps) {
  let names = [];
  try { names = fs.readdirSync(dir(deps)).filter((n) => /^[\w-]+\.json$/.test(n)); } catch {}
  const list = names.flatMap((n) => { try { return [{ ...health.readJson(path.join(dir(deps), n), null), at: path.join(dir(deps), n) }]; } catch { return []; } });
  return list.filter((r) => r.folder).sort((a, b) => (a.started_at < b.started_at ? -1 : 1));
}
const write = (r, deps) => health.writeJson(path.join(dir(deps), `${r.check_id}.json`), r);

// A check that starts now. It is noted before the first file is read, so one
// that is cut off still gets told, as failed. Null when nobody is to hear it.
function begin(folder, deps) {
  const link = linkOf(folder, deps);
  if (!link) return null;
  const r = { check_id: crypto.randomUUID(), account: answer(deps).account, asset: link.asset, folder, started_at: new Date().toISOString() };
  write({ ...r, checks: link.checks }, deps);
  return (h, stopped) => write({ ...r, ...(h ? outcomeOf(h, link) : noneOf(link.checks, stopped ? 'stopped' : 'error')), finished_at: new Date().toISOString(), ai: aiHelps(deps) }, deps);
}

// Only rules of our own ran, so it cost nothing. What a person's own AI used is not known.
function aiHelps(deps) { try { const ai = health.optional('sentinel-ai', deps); return Boolean(ai && ai.aiState(deps)); } catch { return true; } }

// Called by the one round that may run. Whatever is not finished by now never will be.
function cutOff(deps) {
  for (const { at, checks, ...r } of waiting(deps)) if (!r.outcome) write({ ...r, ...noneOf(checks, 'stopped'), finished_at: new Date().toISOString(), ai: true }, deps);
}

// The first thing an account hears of a folder is the check it had before.
function firstReports(deps) {
  const { account } = answer(deps);
  for (const [folder, link] of Object.entries(notesOf(account, deps).links)) {
    const h = health.readHealth(folder, deps);
    if (link.told || !h || !(link.checks || CHECKS).every((id) => (h.looked || []).includes(id)) || waiting(deps).some((r) => r.folder === folder && r.asset === link.asset)) continue;
    write({ check_id: crypto.randomUUID(), account, asset: link.asset, folder, started_at: h.checked_at, finished_at: new Date(Date.parse(h.checked_at) + (h.took_ms || 0)).toISOString(), ...outcomeOf(h, link), ai: aiHelps(deps) }, deps);
  }
}

async function sendReports(account, call, deps) {
  const list = waiting(deps).filter((r) => r.outcome && r.account === account);
  const mine = require('../package.json').version;
  let problem = '';
  let kept = 0;
  for (const { at, folder, asset, ai, account: _, refused, ...r } of list) {
    const link = linkOf(folder, deps);
    const drop = () => fs.rmSync(at, { force: true });
    if (!link || link.asset !== asset) { drop(); continue; }
    if (link.status !== 'active') continue; // paused meanwhile. it was a real check, so it waits
    if (refused === mine) { kept += 1; continue; } // a newer Sentinel tries it again
    // How things are goes along with the newest check only, and as it is now.
    const newest = list.findLast((x) => x.folder === folder).check_id === r.check_id && r.outcome !== 'failed';
    const body = { ...r, cost: ai ? null : { model_calls: 0, input_tokens: 0, output_tokens: 0, credits: 0 }, events: newest ? online().linesFor(folder, link.repo, deps).slice(0, 200) : [] };
    const post = () => call('POST', `assets/${encodeURIComponent(asset)}/checks`, body);
    let res = await post();
    if (res.status === 422 && body.events.length) { body.events = []; res = await post(); } // the events go on their own way too, and there one odd one holds back no other
    if (res.ok) {
      drop();
      const notes = notesOf(account, deps);
      const done = r.results.filter((x) => x.outcome === 'done').map((x) => x.id);
      if (notes.links[folder]) { Object.assign(notes.links[folder], { told: r.finished_at, last: { check_id: r.check_id, started_at: r.started_at, done } }); save(account, notes, deps); }
      // Packages of unknown source hide nothing about the ones that were compared.
      const sure = [...done, ...r.results.filter((x) => x.reason === 'source_unknown').map((x) => x.id)];
      if (newest) online().closedBy(folder, body.events.filter((e) => e.status === 'resolved' && sure.includes(e.found_by)).map((e) => e.fingerprint), deps);
    } else if (res.status === 422) {
      kept += 1;
      write({ ...r, folder, asset, ai, account, refused: mine }, deps);
    } else if (res.status === 404) { // this one is gone, or the account has no plan any more
      const r = await call('GET', 'assets');
      if (r.ok && !(r.json.assets || []).some((x) => x && String(x.id) === asset)) continue;
      problem = r.ok || r.status === 404 ? KEPT : r.no;
      break;
    } else if (res.status !== 409) { // not active there any more. the next question tells more
      problem = res.no;
      if (!res.status || res.status >= 500 || res.status === 401 || res.status === 403) break;
    }
  }
  return problem || (kept ? `Atris could not read the result of ${health.one(kept, 'check')}, so the page does not show ${kept === 1 ? 'it' : 'them'}. ${kept === 1 ? 'it is' : 'they are'} kept on this computer, and a newer version of atris tries again` : '');
}

module.exports = { begin, checksOf, cutOff, firstReports, held, hoursOf, isNew, linkOf, nameIt, outcomeOf, pageUrl, pause, quote, removedThere, tell };
