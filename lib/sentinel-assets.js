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
// this computer: only the person, signed in on the website, changes what the
// account has, never this login. A change made there counts here as soon as the
// account is asked. When it can not be asked, its last answer stands, and a
// folder it never knew waits.
//
//   ~/.atris/sentinel/projects.json   paused: { at, by }, resumed_at, as: its name there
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
  return { links: {}, waits: {}, asked: [], ...all[id] };
}
function save(id, notes, deps) {
  let all = {};
  try { all = health.readJson(file(deps), {}) || {}; } catch {}
  health.writeJson(file(deps), { ...all, [id]: notes });
}
const linkOf = (folder, deps) => notesOf(answer(deps).account, deps).links[folder] || null;

// ---------------------------------------------------------------- may it be read

const said = (p) => p.as || cleanName(path.basename(p.path)) || p.name;

// Why this folder is not read now, or '' when it may be. Asked from the files
// each time, because a person can pause it from another window.
function held(folder, deps) {
  const p = health.readProjects(deps).projects.find((x) => x.id === folder);
  if (!p) return 'it is not on the list of this computer.';
  const back = `atris sentinel protect --resume ${quote(p.path)}`;
  if (p.paused) return p.paused.by === 'removed' ? `it was removed in your Atris account. add it again at ${pageUrl()}, or take it off this computer: atris sentinel protect --stop ${quote(p.path)}` : `paused${p.paused.by === 'account' ? ' in your Atris account' : ''}. to go on: ${back}`;
  const { account } = answer(deps);
  if (!account) return '';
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
const removedThere = (deps) => new Set(health.readProjects(deps).projects.filter((p) => p.paused && p.paused.by === 'removed').map((p) => p.id));

function change(folder, set, deps) {
  const data = health.readProjects(deps);
  const p = data.projects.find((x) => x.id === folder);
  if (!p) return;
  set(p);
  health.writeJson(path.join(health.base(deps), 'projects.json'), data);
}
const pause = (folder, by, deps) => change(folder, (p) => { if (by) p.paused = { at: new Date().toISOString(), by }; else { delete p.paused; p.resumed_at = new Date().toISOString(); } }, deps);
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

// Asks the account which folders are active and brings both sides together.
// Returns why it did not work, or ''.
async function ask(id, call, deps) {
  const r = await call('GET', 'assets');
  const notes = notesOf(id, deps);
  if (r.status === 404 && !notes.known) { save(id, { ...notes, old: true }, deps); return ''; } // this server does not know folders yet
  if (!r.ok) return r.no;
  if (!Array.isArray(r.json.assets)) return 'the answer of Atris could not be read';
  const there = new Map(r.json.assets.filter((a) => a && a.id && a.status !== 'removed' && (a.runs_on || 'computer') === 'computer').map((a) => [String(a.id), a]));
  const { projects } = health.readProjects(deps);
  const listed = (folder) => projects.some((p) => p.id === folder);
  const links = { ...notes.links };
  for (const [folder, link] of Object.entries(links)) {
    const a = there.get(link.asset);
    // What changed there since the last answer counts here. What did not leaves a pause made here alone.
    if (listed(folder) && (a ? a.status : 'removed') !== link.status) pause(folder, { active: '', paused: 'account' }[a && a.status] ?? 'removed', deps);
    if (a) link.status = a.status; else delete links[folder];
  }
  const waits = {};
  const free = projects.filter((p) => !links[p.id]);
  for (const p of free) {
    const a = [...there.values()].find((x) => cleanName(x.name) === said(p));
    if (!a) continue;
    const asset = String(a.id);
    const [holder] = Object.entries(links).find(([, l]) => l.asset === asset) || [];
    const other = ` add this one under a name of its own at ${pageUrl()}, then: atris sentinel protect ${quote(p.path)} --as "that name"`;
    if ((holder && listed(holder)) || free.filter((x) => said(x) === said(p)).length > 1) waits[p.id] = `more than one folder here is called "${said(p)}".${other}`;
    else if (!holder && a.last_check) waits[p.id] = `another computer already reports as "${said(p)}".${other}`;
    else {
      if (holder) delete links[holder]; // that folder is not on the list any more
      links[p.id] = { asset, status: a.status };
      if (!p.paused || p.paused.by === 'removed') pause(p.id, '', deps);
    }
  }
  for (const link of Object.values(links)) {
    const a = there.get(link.asset);
    Object.assign(link, { name: cleanName(a.name), repo: String(a.repo || a.name), hours: a.check_every_hours === 168 ? 168 : 24, checks: Array.isArray(a.checks) ? a.checks.map(String) : undefined });
  }
  save(id, { links, waits, asked: projects.map((p) => p.id), known: true }, deps);
  return '';
}

// Asks (ask: which folders are active), then sends what waits: checks and fixes. Never throws. Returns why not all of it arrived, or ''.
async function tell(deps, { ask: first = false } = {}) {
  let turn;
  try {
    const { account } = answer(deps);
    if (!account) return '';
    const fixes = require('./sentinel-proposals');
    const { old } = notesOf(account, deps);
    if (!first && (old || (!waiting(deps).length && !fixes.wanted(deps)))) return '';
    turn = await online().myTurn(deps, 'assets.lock');
    if (!turn.ok) return 'another check is telling it right now';
    const call = await caller(account, deps);
    let no = first ? await ask(account, call, deps) : '';
    if (notesOf(account, deps).known) {
      no = await sendReports(account, call, deps) || no;
      no = await fixes.sync(account, call, deps) || no;
    }
    return no;
  } catch (e) { return `it could not be sent: ${health.reason(e)}`; } finally { if (turn && turn.ok) turn.release(); }
}

// ---------------------------------------------------------------- one check, one report

// How a check went. Done means that every chosen check saw all it should.
function outcomeOf(h, { checks = ['files', 'agents', 'parts'], hours = 24 } = {}) {
  const area = (id) => h.areas.find((a) => a.id === id);
  const files = area('files');
  const [total, hidden] = [files && !files.off ? files.files || 0 : 0, Object.entries((files && files.unread) || {}).reduce((n, [why, k]) => n + (hides(why, h.kind) ? k : 0), 0)];
  if (!files || (files.state !== 'checked' && !files.off)) return { outcome: 'failed', covered: 0, total };
  const whole = (id) => {
    const a = area(id);
    if (!a) return true; // nothing of that kind in this folder
    if (id === 'code') return a.state === 'checked' && health.within(a.checked_at, hours * 3600000, new Date(h.checked_at));
    return a.state === 'checked' && !a.missing && !a.broke;
  };
  const all = !hidden && !h.areas.some((a) => a.broke) && checks.every(whole);
  return { outcome: all ? 'done' : 'partial', covered: Math.max(0, total - hidden), total };
}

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
  write(r, deps);
  return (h) => write({ ...r, ...(h ? outcomeOf(h, link) : { outcome: 'failed', covered: 0, total: 0 }), finished_at: new Date().toISOString(), ai: aiHelps(deps) }, deps);
}

// Only rules of our own ran, so it cost nothing. What a person's own AI used is not known.
function aiHelps(deps) { try { const ai = health.optional('sentinel-ai', deps); return Boolean(ai && ai.aiState(deps)); } catch { return true; } }

// Called by the one round that may run. Whatever is not finished by now never will be.
function cutOff(deps) {
  for (const { at, ...r } of waiting(deps)) if (!r.outcome) write({ ...r, outcome: 'failed', covered: 0, total: 0, finished_at: new Date().toISOString(), ai: true }, deps);
}

// The first thing an account hears of a folder is the check it had before.
function firstReports(deps) {
  const { account } = answer(deps);
  for (const [folder, link] of Object.entries(notesOf(account, deps).links)) {
    const h = health.readHealth(folder, deps);
    if (link.told || !h || waiting(deps).some((r) => r.folder === folder && r.asset === link.asset)) continue;
    write({ check_id: crypto.randomUUID(), account, asset: link.asset, folder, started_at: h.checked_at, finished_at: new Date(Date.parse(h.checked_at) + (h.took_ms || 0)).toISOString(), ...outcomeOf(h, link), ai: aiHelps(deps) }, deps);
  }
}

async function sendReports(account, call, deps) {
  const list = waiting(deps).filter((r) => r.outcome && r.account === account);
  let problem = '';
  for (const { at, folder, asset, ai, account: _, ...r } of list) {
    const link = linkOf(folder, deps);
    const drop = () => fs.rmSync(at, { force: true });
    if (!link || link.asset !== asset) { drop(); continue; }
    if (link.status !== 'active') continue; // paused meanwhile. it was a real check, so it waits
    // How things are goes along with the newest check only, and as it is now.
    const newest = list.findLast((x) => x.folder === folder).check_id === r.check_id && r.outcome !== 'failed';
    const body = { ...r, cost: ai ? null : { model_calls: 0, input_tokens: 0, output_tokens: 0, credits: 0 }, events: newest ? online().linesFor(folder, link.repo, deps).slice(0, 200) : [] };
    const post = () => call('POST', `assets/${encodeURIComponent(asset)}/checks`, body);
    let res = await post();
    if (res.status === 422 && body.events.length) { body.events = []; res = await post(); } // the events go on their own way too, and there one odd one holds back no other
    if (res.ok) {
      drop();
      const notes = notesOf(account, deps);
      if (notes.links[folder]) { notes.links[folder].told = r.finished_at; save(account, notes, deps); }
    } else if (res.status === 409 || res.status === 404) {
      drop(); // not active there any more. the next question tells which
    } else {
      problem = res.no;
      if (!res.status || res.status >= 500 || res.status === 401 || res.status === 403) break;
      if (res.status === 422) { drop(); problem = `Atris did not take the check of ${link.name}`; }
    }
  }
  return problem;
}

module.exports = { begin, checksOf, cutOff, firstReports, held, hoursOf, linkOf, nameIt, outcomeOf, pageUrl, pause, quote, removedThere, tell };
