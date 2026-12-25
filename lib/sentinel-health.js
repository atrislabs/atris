'use strict';

// The folders Sentinel protects on this computer, and how each one is doing.
//
//   ~/.atris/sentinel/projects.json      which folders, and what a person
//                                        marked as fine
//   ~/.atris/sentinel/health/<id>.json   the last check of one folder
//   ~/.atris/sentinel/seen/<id>.json     files already read, so the next
//                                        check reads only what changed
//
// A check runs what is free: every file, the AI helper settings, known holes
// in the parts a code project is built from. It adds what the last AI review
// of the code found. A part that could not be checked says so and is never
// counted as fine.

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const homeOf = (deps = {}) => deps.homeDir || process.env.HOME || os.homedir();
const base = (deps) => path.join(homeOf(deps), '.atris', 'sentinel');
const projectsPath = (deps) => path.join(base(deps), 'projects.json');
const healthPath = (id, deps) => path.join(base(deps), 'health', `${id}.json`);
const seenPath = (id, deps) => path.join(base(deps), 'seen', `${id}.json`);

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { if (e.code === 'ENOENT') return fallback; throw new Error(`${file} could not be read: ${e.message}`); }
}

// Written beside the old file and swapped in, so a crash never leaves half.
function writeJson(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
  fs.writeFileSync(tmp, `${JSON.stringify(data, null, 1)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

// ---------------------------------------------------------------- the list

function readProjects(deps) {
  const data = readJson(projectsPath(deps), { schema: 'atris.sentinel_projects.v1', projects: [] });
  if (!Array.isArray(data.projects)) throw new Error(`${projectsPath(deps)} is not a list of projects`);
  return data;
}

function findProject(word, deps) {
  const { projects } = readProjects(deps);
  const real = (p) => { try { return fs.realpathSync(path.resolve(p)); } catch { return path.resolve(p); } };
  return projects.find((p) => p.id === word) || projects.find((p) => p.path === real(word)) || projects.find((p) => p.name === word) || null;
}

function addProject(folder, deps) {
  const full = path.resolve(folder);
  let st;
  try { st = fs.statSync(full); } catch { throw new Error(`there is no folder at ${full}`); }
  if (!st.isDirectory()) throw new Error(`${full} is a file. give the folder it is in`);
  const real = fs.realpathSync(full);
  const data = readProjects(deps);
  const had = data.projects.find((p) => p.path === real);
  if (had) return { project: had, added: false };
  const project = { id: crypto.randomBytes(6).toString('hex'), name: path.basename(real) || real, path: real, added_at: new Date().toISOString(), fine: {} };
  data.projects.push(project);
  writeJson(projectsPath(deps), data);
  return { project, added: true };
}

function removeProject(id, deps) {
  const data = readProjects(deps);
  data.projects = data.projects.filter((p) => p.id !== id);
  writeJson(projectsPath(deps), data);
  for (const f of [healthPath(id, deps), seenPath(id, deps)]) fs.rmSync(f, { force: true });
}

// A person looked at a finding and says it is fine. It stays on the record
// as their decision. If what it points at changes, it comes back as new.
function markFine(id, finding, fine, deps) {
  const data = readProjects(deps);
  const p = data.projects.find((x) => x.id === id);
  if (!p) throw new Error('this folder is not on the list');
  p.fine = p.fine || {};
  if (fine) p.fine[finding] = new Date().toISOString(); else delete p.fine[finding];
  writeJson(projectsPath(deps), data);
  return p;
}

// ---------------------------------------------------------------- one check

const LEVEL = { critical: 'danger', high: 'danger', medium: 'look', low: 'note', informational: 'note' };
const one = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

function checkFiles(project, deps, onFile) {
  const folder = require('./sentinel-folder');
  const seen = readJson(seenPath(project.id, deps), null);
  const r = folder.checkFolder(project.path, { homeDir: homeOf(deps), onFile, seen });
  writeJson(seenPath(project.id, deps), r.seen);
  const left = Object.values(r.unread).reduce((a, b) => a + b, 0);
  const area = { id: 'files', name: 'Files', state: r.read || r.kind === 'empty' ? 'checked' : 'unchecked', say: r.files ? `read ${r.read} of ${one(r.files, 'file')}` : r.kind === 'empty' ? 'this folder is empty' : 'this computer did not let Sentinel read the folder', read: r.read, files: r.files, unread: r.unread, left };
  return { kind: r.kind, area, findings: r.findings, strip: strip(r) };
}

// The folder as at most 300 marks in file order, each one the worst of its
// files: 0 read, 1 not read, 2 worth a look, 3 fix now.
function strip(r) {
  const files = Object.entries(r.seen.files);
  const worst = new Map();
  for (const f of r.findings) { const n = { danger: 3, look: 2 }[f.level] || 0; if (n > (worst.get(f.file) || 0)) worst.set(f.file, n); }
  const size = Math.ceil(files.length / 300) || 1;
  const out = [];
  for (let i = 0; i < files.length; i += size) out.push(Math.max(...files.slice(i, i + size).map(([rel, f]) => worst.get(rel) || (f.read === 'none' ? 1 : 0))));
  return out;
}

function checkAgents(project, deps) {
  const agents = require('./sentinel-agents');
  const r = agents.runAgentCheck(project.path, { homeDir: homeOf(deps) });
  if (!r.files) return null; // no AI helper is set up here
  return {
    area: { id: 'agents', name: 'AI helpers', state: 'checked', say: `read ${one(r.files, 'settings file')} that tell${r.files === 1 ? 's' : ''} AI helpers what they may do` },
    findings: r.findings.map((f) => ({ id: `a-${f.fingerprint.slice(0, 12)}`, rule: `agents:${f.rule}`, level: LEVEL[f.severity] || 'note', title: f.title, detail: '', why: 'An AI helper with loose settings can be tricked into leaking or breaking things.', fix: f.fix, todo: 'Ask your AI to fix it', file: f.file, line: f.line || 0 })),
  };
}

async function checkParts(project, deps) {
  const watch = require('./sentinel-watch');
  const r = await watch.runWatch(project.path, { base: deps.osvBase || process.env.ATRIS_OSV_BASE || watch.OSV_BASE, ...(deps.request ? { request: deps.request } : {}) });
  if (!r.lockfiles.length) return null; // built from no outside parts
  const area = { id: 'parts', name: 'Outside parts', state: r.offline ? 'unchecked' : 'checked', say: r.offline ? 'could not reach the public list of known holes, so nothing was compared' : `compared ${one(r.packages, 'outside part')} with the public list of known holes`, ...(!r.offline && (r.incomplete || r.warnings.length) ? { missing: 'some of the lists of parts, or of what is known about them, could not be read' } : {}) };
  const byPart = new Map();
  for (const a of r.affected) if (!byPart.has(`${a.name}@${a.version}`)) byPart.set(`${a.name}@${a.version}`, a);
  return {
    area,
    findings: [...byPart.values()].map((a) => ({
      id: `p-${crypto.createHash('sha256').update(`${a.name}@${a.version}`).digest('hex').slice(0, 12)}`,
      rule: a.malicious ? 'parts:malicious' : 'parts:known-hole',
      level: a.malicious ? 'danger' : LEVEL[a.severity] || 'look',
      title: a.malicious ? 'An outside part of this app is known to be harmful' : 'An outside part of this app has a known hole',
      detail: `${a.name} ${a.version}`,
      why: a.malicious ? 'It was published to steal from the people who install it.' : 'Attackers read the same public list and try these holes first.',
      fix: a.fixed ? `Ask your developer or your AI to update ${a.name} to ${a.fixed}. atris sentinel watch --fix does it on a separate branch.` : a.unsure ? `A newer ${a.name} is out, but the public list did not answer when asked if it is safe. Check again later.` : `There is no safe newer version yet. Ask your developer or your AI if ${a.name} can be replaced.`,
      todo: a.fixed ? `Update ${a.name}` : 'Ask your developer',
      file: a.lockfile,
      line: 0,
    })),
  };
}

// What the last AI review of this code found. The review itself is asked for
// by a person, since it uses their AI.
function lastReview(project, kind) {
  if (kind !== 'code') return null;
  const audit = require('./security-audit');
  let last = null;
  try { last = audit.latestReview(project.path); } catch {}
  const area = { id: 'code', name: 'The code itself' };
  if (!last || !last.meta || audit.sourceWarning(last.meta)) return { area: { ...area, state: 'unchecked', say: 'no AI has read it yet. run atris sentinel to have one do it' }, findings: [] };
  const cov = last.meta.coverage || {};
  const read = (cov.fresh || 0) + (cov.carried || 0);
  if (!read) return { area: { ...area, state: 'unchecked', say: 'the last AI review could not read the code' }, findings: [] };
  const day = String(last.meta.finished_at || '').slice(0, 10);
  return {
    area: { ...area, state: 'checked', say: `an AI read ${read} of ${one(cov.in_scope || read, 'part')} on ${day}`, checked_at: last.meta.finished_at },
    findings: last.records.filter((r) => r.verdict === 'confirmed').map((r) => {
      const at = (r.trace || [])[(r.trace || []).length - 1] || {};
      return { id: `c-${String(r.fingerprint || crypto.createHash('sha256').update(`${r.title}\0${at.file}`).digest('hex')).slice(0, 12)}`, rule: 'code:review', level: LEVEL[(r.severity || {}).overall] || 'look', title: r.title, detail: '', why: r.impact || r.summary || '', fix: 'atris sentinel fix writes a fix and a test on a separate branch for you to look at.', todo: 'Ask your AI to fix it', file: at.file || '', line: at.line || 0 };
    }),
  };
}

// Check one folder now and save the result. Returns the saved health.
async function checkProject(project, deps = {}, { onFile = null, now = new Date() } = {}) {
  const before = readHealth(project.id, deps);
  const health = { schema: 'atris.sentinel_health.v1', id: project.id, name: project.name, path: project.path, checked_at: now.toISOString(), kind: '', areas: [], findings: [] };
  const started = Date.now();
  if (!fs.existsSync(project.path)) {
    health.areas.push({ id: 'files', name: 'Files', state: 'unchecked', say: 'the folder is not there any more' });
    health.kind = (before && before.kind) || '';
  } else {
    const files = checkFiles(project, deps, onFile);
    health.kind = files.kind;
    health.strip = files.strip;
    const parts = [files, checkAgents(project, deps), files.kind === 'code' ? await checkParts(project, deps) : null, lastReview(project, files.kind)];
    for (const p of parts) if (p) { health.areas.push(p.area); health.findings.push(...p.findings); }
  }
  const known = new Map(((before && before.findings) || []).map((f) => [f.id, f.first_seen]));
  for (const f of health.findings) f.first_seen = known.get(f.id) || health.checked_at;
  const now2 = new Set(health.findings.map((f) => f.id));
  // Only a finding from a part that was checked this time can be called gone.
  const checked = new Set(health.areas.filter((a) => a.state === 'checked').map((a) => a.id));
  const areaOf = (f) => ({ a: 'agents', p: 'parts', c: 'code' }[f.id[0]] || 'files');
  const kept = ((before && before.findings) || []).filter((f) => !now2.has(f.id) && !checked.has(areaOf(f)));
  health.findings.push(...kept);
  health.took_ms = Date.now() - started;
  const s = summary(health, project);
  const fixed = ((before && before.findings) || []).filter((f) => f.level !== 'note' && !now2.has(f.id) && checked.has(areaOf(f)));
  const events = (before && before.events) || [];
  const fresh = health.findings.filter((f) => f.level !== 'note' && f.first_seen === health.checked_at);
  if (!before) events.push({ at: health.checked_at, say: s.needs.length ? `First check. ${one(s.needs.length, 'thing')} to fix now` : 'First check. Nothing to fix now' });
  else {
    for (const f of fresh) events.push({ at: health.checked_at, say: `New: ${f.title}`, id: f.id });
    for (const f of fixed) events.push({ at: health.checked_at, say: `Gone: ${f.title}` });
  }
  health.events = events.slice(-60);
  health.checks = ((before && before.checks) || 0) + 1;
  health.fresh = before ? fresh.map((f) => f.id) : [];
  writeJson(healthPath(project.id, deps), health);
  return health;
}

function readHealth(id, deps) { return readJson(healthPath(id, deps), null); }

// ---------------------------------------------------------------- in one word

const STALE_MS = 8 * 24 * 3600 * 1000;

// state: needs (something to fix now), good, unchecked (nothing to say yet).
function summary(health, project = {}, now = new Date()) {
  const fine = (project && project.fine) || {};
  const open = ((health && health.findings) || []).filter((f) => !fine[f.id] && f.level !== 'note');
  const needs = open.filter((f) => f.level === 'danger');
  const looks = open.filter((f) => f.level === 'look');
  const areas = (health && health.areas) || [];
  const files = areas.find((a) => a.id === 'files');
  const old = health ? now - new Date(health.checked_at) : 0;
  const days = Math.floor(old / 86400000);
  let state = 'good';
  let say = looks.length ? `Nothing to fix now. ${one(looks.length, 'thing')} worth a look when you have time.` : 'Nothing to fix now.';
  if (!health) { state = 'unchecked'; say = 'Not checked yet.'; } else if (needs.length) { state = 'needs'; say = `${one(needs.length, 'thing')} to fix now${looks.length ? `, ${looks.length} more worth a look` : ''}.`; } else if (!files || files.state !== 'checked') { state = 'unchecked'; say = `Not checked: ${files ? files.say : 'no files were read'}.`; } else if (old > STALE_MS) { state = 'unchecked'; say = `The last check was ${days} days ago, so this may be out of date.`; }
  const { UNREAD } = require('./sentinel-folder');
  const missing = areas.filter((a) => a.state !== 'checked' || a.missing).map((a) => `${a.name}: ${a.state === 'checked' ? a.missing : a.say}`);
  if (files && files.left) missing.push(...Object.entries(files.unread).map(([why, n]) => `${n} ${(UNREAD[why] || [why, why])[n === 1 ? 0 : 1]}`));
  return { state, say, needs, looks, missing, fine: ((health && health.findings) || []).filter((f) => fine[f.id]) };
}

const STATE_WORDS = { needs: 'Needs you', good: 'Looks good', unchecked: 'Not checked yet' };

module.exports = { readProjects, findProject, addProject, removeProject, markFine, checkProject, readHealth, summary, STATE_WORDS, homeOf, base, readJson, writeJson, one };
