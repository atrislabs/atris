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
const { apart } = require('./sentinel-apart');

const homeOf = (deps = {}) => deps.homeDir || process.env.HOME || os.homedir();
const base = (deps) => path.join(homeOf(deps), '.atris', 'sentinel');
const projectsPath = (deps) => path.join(base(deps), 'projects.json');
const healthPath = (id, deps) => path.join(base(deps), 'health', `${id}.json`);
const seenPath = (id, deps) => path.join(base(deps), 'seen', `${id}.json`);

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { if (e.code === 'ENOENT') return fallback; throw new Error(`${file} could not be read: ${e.message}`); }
}

// Notes Sentinel keeps for itself. Damaged ones count as missing, since the next
// check writes them new, and tell() gets the reason.
function readNotes(file, usable, tell = () => {}) {
  try {
    const notes = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (usable(notes)) return notes;
    tell('they are not in the form Sentinel writes');
  } catch (e) { if (e.code !== 'ENOENT') tell(reason(e)); }
  return null;
}

// Why something failed. The common reasons have plain words, the rest keep the
// computer's own, on one line.
const WHY = { ENOSPC: 'the disk is full', EROFS: 'this disk can only be read', EACCES: 'this account may not read or write there', EPERM: 'this account may not read or write there', EIO: 'the disk gave an error', ENOMEM: 'the computer has no memory left' };
const reason = (e) => (e && WHY[e.code]) || require('./sentinel-folder-text').cleanName((e && e.message) || e, 200);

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
  if (!data || !Array.isArray(data.projects)) throw new Error(`${projectsPath(deps)} is not a list of projects`);
  // How often the timer checks goes along with each folder, because summary()
  // needs it to tell what is out of date. Hidden, so it is never saved twice.
  for (const p of data.projects) Object.defineProperty(p, 'every', { value: data.every });
  return data;
}

function findProject(word, deps) {
  const { projects } = readProjects(deps);
  const real = (p) => { try { return fs.realpathSync(path.resolve(p)); } catch { return path.resolve(p); } };
  const exact = projects.find((p) => p.id === word) || projects.find((p) => p.path === real(word));
  const named = projects.filter((p) => p.name === word);
  if (!exact && named.length > 1) throw new Error([`${named.length} protected folders are called ${word}. say which one with its full path:`, ...named.map((p) => `    ${p.path}`)].join('\n'));
  return exact || named[0] || null;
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
  // The same folder gets the same id again after a stop, so what was moved away
  // from it and its signed record are found again. The salt stays on this
  // computer, so the id gives no hint of the path.
  data.salt = data.salt || crypto.randomBytes(16).toString('hex');
  const id = crypto.createHmac('sha256', data.salt).update(real).digest('hex').slice(0, 12);
  const project = { id, name: require('./sentinel-folder-text').cleanName(path.basename(real)) || real, path: real, added_at: new Date().toISOString(), fine: {} };
  data.projects.push(project);
  writeJson(projectsPath(deps), data);
  return { project, added: true };
}

const isListed = (id, deps) => readProjects(deps).projects.some((p) => p.id === id);

// Returns how to take it back, with all that was known about the folder.
function removeProject(id, deps) {
  const data = readProjects(deps);
  const had = data.projects.filter((p) => p.id === id);
  const files = [healthPath(id, deps), seenPath(id, deps)].map((f) => { try { return [f, fs.readFileSync(f)]; } catch { return [f]; } });
  data.projects = data.projects.filter((p) => p.id !== id);
  writeJson(projectsPath(deps), data);
  for (const [f] of files) fs.rmSync(f, { force: true });
  return () => {
    const now = readProjects(deps);
    if (now.projects.some((p) => p.id === id)) return;
    now.projects.push(...had);
    writeJson(projectsPath(deps), now);
    for (const [f, was] of files) if (was) fs.writeFileSync(f, was, { mode: 0o600 });
  };
}

// The home folder, or one that holds it. Nobody means all that by one folder.
function isEverything(folder, deps) {
  const real = (p) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };
  const to = path.relative(real(folder), real(homeOf(deps)));
  return !path.isAbsolute(to) && to.split(path.sep)[0] !== '..';
}

// A person looked at a finding and says it is fine. That sticks to the id, and
// the folder check makes the id from what it found in which file. So the
// decision survives a new line above it, and ends when what was found changes.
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

// For a folder that the Mac keeps closed. The check that runs by itself asks in
// the name of node, one that a person starts in the name of the app it came from.
const ALLOW = 'To allow it, open System Settings, Privacy & Security, Files & Folders, and turn it on for node and for the app you start Sentinel from, such as Terminal';

const LEVEL = { critical: 'danger', high: 'danger', medium: 'look', low: 'note', informational: 'note' };
const one = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

// Was there nothing more to see in this file? A photo has no words to read, so
// it counts. A locked zip does not, because something harmful can hide in it.
// A link was never followed.
const hides = (why, kind) => require('./sentinel-folder').hides(why, kind);
const wasRead = (f, kind) => Boolean(f) && (f.read === 'full' || Boolean(f.why && f.why !== 'link' && !hides(f.why, kind)));

async function checkFiles(project, deps, onFile, tell) {
  const folder = require('./sentinel-folder');
  const seen = readNotes(seenPath(project.id, deps), (n) => Boolean(n && n.files), (why) => tell(`Notes from the last check were damaged, so every file was read again (${why})`));
  const r = await folder.checkFolder(project.path, { homeDir: homeOf(deps), onFile, seen });
  // Without these the next check only takes longer, so this one still counts.
  try { if (isListed(project.id, deps)) writeJson(seenPath(project.id, deps), r.seen); } catch (e) { tell(`Notes for the next check could not be saved, so it reads every file again (${reason(e)})`); }
  const left = Object.values(r.unread).reduce((x, y) => x + y, 0);
  const looked = !r.shut && (!r.files || Object.values(r.seen.files).some((f) => wasRead(f, r.kind)));
  let say = r.kind === 'empty' ? 'this folder is empty' : 'there is no file in it to read';
  if (r.shut) say = `${r.unread.asks ? 'your Mac' : 'this computer'} did not let Sentinel open the folder`; else if (r.files) say = `read ${r.read} of ${one(r.files, 'file')}`;
  const area = { id: 'files', name: 'Files', state: looked ? 'checked' : 'unchecked', say, read: r.read, files: r.files, unread: r.unread, left };
  return { kind: r.kind, area, findings: r.findings, strip: strip(r), seen: r.seen, sawIn: (file) => wasRead(r.seen.files[file], r.kind) };
}

// The folder as at most 300 marks in file order, each one the worst of its
// files: 0 read, 1 not read, 2 worth a look, 3 fix now.
function strip(r) {
  const files = Object.entries(r.seen.files);
  const worst = new Map();
  for (const f of r.findings) { const n = { danger: 3, look: 2 }[f.level] || 0; if (n > (worst.get(f.file) || 0)) worst.set(f.file, n); }
  const size = Math.ceil(files.length / 300) || 1;
  const out = [];
  for (let i = 0; i < files.length; i += size) out.push(files.slice(i, i + size).reduce((most, [rel, f]) => Math.max(most, worst.get(rel) || (f.read === 'none' ? 1 : 0)), 0));
  return out;
}

// These settings came with the folder, and text can be built to take forever to
// read. So a program of its own reads them, with an end: a minute is many times
// what the largest project here needs.
const AGENTS_MS = 60000;
async function checkAgents(project, deps) {
  const own = apart();
  let r;
  try { r = await own.ask(require.resolve('./sentinel-agents'), 'runAgentCheck', [project.path, { homeDir: homeOf(deps) }], deps.agentsMs || AGENTS_MS); } finally { own.stop(); }
  const unread = r.unread || [];
  if (!r.files && !unread.length) return null; // no AI helper is set up here
  const mayRead = (file) => { try { fs.accessSync(file, fs.constants.R_OK); return true; } catch { return false; } };
  // Each of these is a file, or a folder with everything in it.
  const shut = unread.map((u) => placeOf(project, u.file, deps));
  const missing = `${one(shut.length, 'place')} with settings could not be read: ${[...new Set(unread.map((u) => u.why))].join(', ')}`;
  return {
    sawIn: (file) => { const at = placeOf(project, file, deps); return mayRead(at) && !shut.some((s) => at === s || at.startsWith(s + path.sep)); },
    area: { id: 'agents', name: 'AI helpers', read: r.files, of: r.files + shut.length, ...(shut.length ? { why: 'unreadable' } : {}), ...(r.files ? { state: 'checked', say: `read ${one(r.files, 'settings file')} that tell${r.files === 1 ? 's' : ''} AI helpers what they may do`, ...(shut.length ? { missing } : {}) } : { state: 'unchecked', say: missing }) },
    findings: r.findings.map((f) => ({ id: `a-${f.fingerprint.slice(0, 12)}`, rule: `agents:${f.rule}`, level: LEVEL[f.severity] || 'note', title: f.title, detail: '', why: 'An AI helper with loose settings can be tricked into leaking or breaking things.', fix: f.fix, todo: 'Ask your AI to fix it', file: f.file, line: f.line || 0 })),
  };
}

async function checkParts(project, deps) {
  const watch = require('./sentinel-watch');
  const r = await watch.runWatch(project.path, { base: deps.osvBase || process.env.ATRIS_OSV_BASE || watch.OSV_BASE, homeDir: homeOf(deps), ...(deps.request ? { request: deps.request } : {}) });
  if (r.empty && !r.incomplete) return null; // built from no outside parts
  const unknown = r.leftOut.filter((p) => p.unknown).length;
  const left = r.leftOut.length - unknown;
  const loose = watch.looseParts(r);
  const other = (r.incomplete && !unknown) || r.warnings.length || loose || r.others.length;
  const missing = [
    r.warnings.length && 'some of the lists of parts, or of what is known about them, could not be read',
    left && `${left === 1 ? '1 outside part from a place of your own was left out, so its name stays' : `${left} outside parts from places of your own were left out, so their names stay`} on this computer`,
    unknown && `nothing shows that ${unknown === 1 ? '1 outside part is public, so it was not compared and its name stays' : `${unknown} outside parts are public, so they were not compared and their names stay`} on this computer`,
    loose && `${loose === 1 ? '1 outside part has' : `${loose} outside parts have`} no exact version in ${r.loose.length === 1 ? 'its list' : 'their lists'}, so nobody can tell if a known hole is in ${loose === 1 ? 'it' : 'them'}`,
    r.others.length && `Sentinel can not read this kind of list yet: ${watch.otherKinds(r).join(', ')}`,
  ].filter(Boolean).join('. ');
  let say = `compared ${one(r.packages, 'outside part')} with the public list of known holes`;
  if (r.offline) say = 'could not reach the public list of known holes, so nothing was compared';
  else if (!r.checked) say = `nothing was compared. ${missing}`;
  const area = { id: 'parts', name: 'Outside parts', state: r.checked ? 'checked' : 'unchecked', say, read: r.checked ? r.packages : 0, of: r.packages + loose + unknown, ...(r.offline || missing ? { why: r.offline ? 'offline' : r.tooBig.length ? 'too_big' : other ? 'unreadable' : unknown ? 'source_unknown' : 'kept_private' } : {}), ...(r.checked && missing ? { missing } : {}) };
  const partId = (a) => `p-${crypto.createHash('sha256').update(`${a.name}@${a.version}`).digest('hex').slice(0, 12)}`;
  const own = new Set(r.leftOut.map(partId));
  const byPart = new Map();
  const lists = {}; // every list of parts that holds it
  for (const a of r.affected) { const k = `${a.name}@${a.version}`; if (!byPart.has(k)) byPart.set(k, a); (lists[k] = lists[k] || []).push(a.lockfile); }
  const read = new Set(r.lockfiles.map((l) => l.file));
  return {
    area,
    sawIn: (file, f) => read.has(file) && !own.has(f.id),
    findings: [...byPart.values()].map((a) => ({
      id: partId(a),
      rule: a.malicious ? 'parts:malicious' : 'parts:known-hole',
      level: a.malicious ? 'danger' : LEVEL[a.severity] || 'look',
      title: a.malicious ? 'An outside part of this app is known to be harmful' : 'An outside part of this app has a known hole',
      detail: `${a.name} ${a.version}`,
      why: a.malicious ? 'It was published to steal from the people who install it.' : 'Attackers know these holes and look for them.',
      fix: a.fixed ? `Ask whoever built it, or your AI, to update ${a.name} to ${a.fixed}.${a.byHand ? '' : ' atris sentinel watch --fix does it on a separate branch.'}` : a.unsure ? `A newer ${a.name} is out, but the public list did not answer when asked if it is safe. Check again later.` : `There is no safe newer version yet. Ask whoever built it, or your AI, if ${a.name} can be replaced.`,
      todo: a.fixed ? `Update ${a.name}` : 'Ask your developer',
      file: a.lockfile,
      files: [...new Set(lists[`${a.name}@${a.version}`])],
      line: 0,
    })),
  };
}

// The id of a finding in the account. Its review, its line and its fix share it.
const findingId = (fingerprint) => (/^f-[0-9a-f]{12}$/.test(fingerprint) ? fingerprint : `f-${crypto.createHash('sha256').update(String(fingerprint)).digest('hex').slice(0, 12)}`);

// The review that read the code. A recheck asks about the problems of an
// earlier one and takes over its numbers, so those are as old as that one.
function readingOf(meta) {
  for (let i = 0; meta.mode === 'recheck'; i += 1) {
    try { meta = i < 1000 && readJson(path.join(String(meta.prior_run), 'run-metadata.json'), null); } catch { meta = null; }
    if (!meta) return {};
  }
  return meta;
}
// Is the code still the version that was read? Without git the system's own
// time of each file says it, and when that is not known either, it is not.
function isSame(root, { source_ref: ref, started_at, finished_at }, seen) {
  if (!ref || !ref.commit) return Boolean(seen) && Object.values(seen.files).every((f) => Number(String(f.stamp).split(':')[2]) < Date.parse(started_at || finished_at));
  const git = (...a) => require('./sentinel-fix').git(root, ['-c', 'core.fsmonitor=false', ...a], { allowFail: true });
  return ref.dirty === false && (git('rev-parse', 'HEAD') || '').trim() === ref.commit && (git('status', '--porcelain', '--untracked-files=all', '--ignore-submodules=none') ?? '?').trim() === '';
}

function codeFinding(r) {
  const at = (r.trace || [])[(r.trace || []).length - 1] || {};
  return { id: `c-${String(r.fingerprint || crypto.createHash('sha256').update(`${r.title}\0${at.file}`).digest('hex')).slice(0, 12)}`, finding: r.fingerprint ? findingId(r.fingerprint) : '', severity: (r.severity || {}).overall, rule: 'code:review', level: LEVEL[(r.severity || {}).overall] || 'look', title: r.title, detail: '', why: r.impact || r.summary || '', fix: 'atris sentinel fix writes a fix and a test on a separate branch for you to look at.', todo: 'Ask your AI to fix it', file: at.file || '', line: at.line || 0 };
}

// How many parts all of the code has, for a review that read some of it.
function allParts(audit, root, meta) {
  try { return audit.mapTarget(root, { profile: meta.profile }).units.length; } catch { return 0; }
}

// What the last AI review of this code found. The review itself is asked for
// by a person, since it uses their AI.
function lastReview(project, kind, seen) {
  if (kind !== 'code') return null;
  const audit = require('./security-audit');
  let last = null;
  try { last = audit.latestReview(project.path); } catch {}
  const area = { id: 'code', name: 'The code itself' };
  if (!last || !last.meta || audit.sourceWarning(last.meta)) return { area: { ...area, state: 'unchecked', say: 'no AI has read it yet. run atris sentinel to have one do it' }, findings: [] };
  const meta = readingOf(last.meta);
  const all = require('./sentinel-open-findings').openFindings(project.path);
  const cov = (last.system ? all.counts(last.dir) : meta.coverage) || {};
  const read = (cov.fresh || 0) + (cov.carried || 0);
  // Parts that a person left out are parts of the code too.
  const limited = Boolean((meta.scope_paths || []).length || cov.out_of_scope);
  const of = limited ? Math.max(read + 1, (cov.in_scope || read) + (cov.out_of_scope || 0), allParts(audit, project.path, meta)) : cov.in_scope || read;
  const whole = !limited && meta.run_status === 'complete' && read >= of;
  // What it confirmed is shown, also when nobody can say how much was read.
  const findings = [...all.open, ...(last.system ? [] : last.records.filter((r) => r.verdict === 'confirmed' && !r.fingerprint))].map(codeFinding);
  // Only what a review looked at again, or whose code is gone, is over. That a review says nothing about it is no answer.
  const over = new Set(all.over.map((r) => codeFinding(r).id));
  const elsewhere = new Set(all.elsewhere.map((r) => codeFinding(r).id));
  if (!read) return { area: { ...area, state: 'unchecked', say: 'the last AI review could not read the code' }, findings, over, elsewhere, sawIn: () => false };
  const day = String(meta.finished_at || '').slice(0, 10);
  return {
    area: { ...area, state: 'checked', say: `an AI read ${read} of ${one(of, 'part')} on ${day}`, checked_at: meta.finished_at, read, of, whole, ...(limited ? { limited } : {}), same: isSame(project.path, meta, seen), ...(whole ? {} : { missing: `an AI read only ${read} of ${one(of, 'part')} on ${day}. run atris sentinel to have it read the rest` }) },
    findings,
    over,
    elsewhere,
    sawIn: () => false,
  };
}

// One part of a check. Whatever goes wrong in it is said in its place, and the
// other parts go on.
async function part(id, name, run) {
  try { return await run(); } catch (e) {
    if (e.stopped) throw e;
    return { area: { id, name, state: 'unchecked', say: `the check did not finish: ${reason(e)}`, broke: true, why: /too long/.test(e.message) ? 'timed_out' : 'error' }, findings: [] };
  }
}

// deps.still: may this folder still be read? A person can pause it meanwhile.
// Then the check ends here, and nothing of it is kept.
const goOn = (deps) => { if (deps.still && !deps.still()) throw Object.assign(new Error('it was paused while it was read'), { stopped: true }); };

// A part of Sentinel that this install may not have.
function optional(name, deps) {
  if (deps.load) return deps.load(name);
  const file = path.join(__dirname, `${name}.js`);
  return fs.existsSync(file) ? require(file) : null;
}

// Where the file of a finding is. The AI helper check writes ~ for the home folder.
const placeOf = (project, file, deps) => (file.startsWith('~/') ? path.join(homeOf(deps), file.slice(2)) : path.resolve(project.path, file));
const notThere = (file) => { try { fs.lstatSync(file); return false; } catch (e) { return e.code === 'ENOENT' || e.code === 'ENOTDIR'; } };
const areaOf = (f) => ({ a: 'agents', p: 'parts', c: 'code', n: 'network', i: 'ai' }[f.id[0]] || 'files');

// The parts of a check, in the order people see them. An AI reads slowly, so
// its part has a turn of its own, after the rules told all they know.
const RULE_PARTS = ['files', 'agents', 'parts', 'code', 'network'];

// Puts the parts looked at now in the place of the old ones and saves. What was
// not looked at this time stays as it was.
function settle(project, before, parts, looked, deps, { now, start = {}, notes = [], there = true }) {
  const at = now.toISOString();
  const health = { ...before, ...start, areas: [], findings: [], events: [...((before && before.events) || []), ...notes.map((say) => ({ at, say }))] };
  for (const id of [...RULE_PARTS, 'ai']) {
    const area = looked.includes(id) ? (parts.get(id) || {}).area : ((before && before.areas) || []).find((x) => x.id === id);
    if (area) health.areas.push(area);
  }
  const old = (before && before.findings) || [];
  const known = new Map(old.map((f) => [f.id, f]));
  for (const p of parts.values()) for (const f of p.findings) health.findings.push({ ...f, first_seen: (known.get(f.id) || {}).first_seen || at });
  const still = new Set(health.findings.map((f) => f.id));
  // Gone means that this check looked and it was not there: its file was read to
  // the end, or does not exist any more. Anything else stays on the list.
  const saw = (f, file) => { const p = parts.get(areaOf(f)); return Boolean(p) && ((p.over && p.over.has(f.id)) || (p.area.state === 'checked' && (p.sawIn ? p.sawIn(file, f) : !p.area.missing))); };
  const isGone = (f) => there && (f.files || [f.file || '']).every((file) => (areaOf(f) !== 'code' && notThere(placeOf(project, file, deps))) || saw(f, file)); // code that moved to another file is not gone
  const gone = [];
  const elsewhere = (parts.get('code') || {}).elsewhere || new Set(); // in another folder, so nothing to tell or to call gone here
  for (const f of old) if (!still.has(f.id) && !elsewhere.has(f.id)) (isGone(f) ? gone : health.findings).push(f);
  // Something that was no trouble before and is now is news too, such as a file
  // with a key that git no longer keeps out. What a person called fine is not.
  const grade = (f) => (f ? ['note', 'look', 'danger'].indexOf(f.level) : 0);
  const fresh = health.findings.filter((f) => grade(f) > grade(known.get(f.id)) && !(project.fine || {})[f.id]);
  const tell = (say, id) => health.events.push({ at, say, ...(id ? { id } : {}) });
  // The files could be read before and can not be any more.
  const filesOf = (h) => h.areas.find((x) => x.id === 'files') || {};
  health.stuck = Boolean(before) && filesOf(before).state === 'checked' && filesOf(health).state !== 'checked' && !filesOf(health).off;
  if (health.stuck) tell(`Could not be checked: ${filesOf(health).say}`);
  if (!before) tell(`First check. ${summary(health, project, now).say.replace(/\.$/, '')}`);
  else {
    for (const f of fresh) tell(`${grade(known.get(f.id)) ? 'More serious now' : 'New'}: ${f.title}`, f.id);
    for (const f of health.findings) if (!grade(f) && grade(known.get(f.id))) tell(`Still there, but nothing to do now: ${f.title}`, f.id);
    for (const f of gone) if (f.level !== 'note') tell(`Gone: ${f.title}`, f.id);
    for (const { area } of parts.values()) if (area.broke && !(before.areas.find((x) => x.id === area.id) || {}).broke) tell(`${area.name}: ${area.say}`);
  }
  health.events = health.events.slice(-60);
  health.fresh = before ? fresh.map((f) => f.id) : [];
  health.gone = gone.map((f) => f.id);
  // What is solved keeps its facts for 30 days, so the dashboard can show how it went.
  health.past = [...((before && before.past) || []).filter((f) => now - new Date(f.gone_at) < 30 * 86400000), ...gone.map((f) => ({ ...f, gone_at: at }))];
  if (isListed(project.id, deps)) writeJson(healthPath(project.id, deps), health);
  return health;
}

// Check one folder now and save the result. Returns the saved health. With
// second: false the AI is left for later, see secondLook.
async function checkProject(project, deps = {}, { onFile = null, now = new Date(), second = true } = {}) {
  const notes = [];
  const before = readHealth(project.id, deps, (why) => notes.push(`The result of the last check was damaged, so this one starts a new list (${why})`));
  const start = { schema: 'atris.sentinel_health.v1', id: project.id, name: project.name, path: project.path, checked_at: now.toISOString(), kind: (before && before.kind) || '', checks: ((before && before.checks) || 0) + 1 };
  const started = Date.now();
  const there = !notThere(project.path);
  const parts = new Map();
  // deps.checks: the checks the person chose. One that is off says so, and what
  // it found before stays on the list.
  const on = (id) => !deps.checks || deps.checks.includes(id);
  const add = async (id, name, run) => { goOn(deps); const p = await part(id, name, run); if (p) parts.set(id, p); };
  const chosen = (id, name, run) => (on(id) ? add(id, name, run) : parts.set(id, { area: { id, name, state: 'unchecked', say: 'you switched this check off in your Atris account', off: true }, findings: [] }));
  if (!there) parts.set('files', { area: { id: 'files', name: 'Files', state: 'unchecked', say: 'the folder is not there any more' }, findings: [] });
  else {
    await chosen('files', 'Files', () => checkFiles(project, deps, onFile, (say) => notes.push(say)));
    const { kind, strip: marks, seen } = parts.get('files');
    if (kind) Object.assign(start, { kind, strip: marks });
    await chosen('agents', 'AI helpers', () => checkAgents(project, deps));
    await chosen('parts', 'Outside parts', () => checkParts(project, deps));
    // Who chose the code says that there is some, whatever the folder looks like.
    await add('code', 'The code itself', () => lastReview(project, deps.checks && on('code') ? 'code' : start.kind, seen));
    if (seen) await add('network', 'Warnings from others', () => { const net = optional('sentinel-net', deps); return net && net.checkWarned(project, seen, [...parts.values()].flatMap((p) => p.findings), deps); });
  }
  goOn(deps);
  // What was looked for, so that nothing found is not taken for not looked.
  start.looked = there ? RULE_PARTS.filter(on) : [];
  start.took_ms = Date.now() - started;
  const health = settle(project, before, parts, RULE_PARTS, deps, { now, start, notes, there });
  return (second && await secondLook(project, deps)) || health;
}

// An AI gets its questions one by one, each with a look at one of these two. So
// this is where a pause stops the next question. One that reads from a drop box
// gets its round at once, so there a pause counts from the next round.
function askedFirst(deps) {
  const send = deps.aiRequest || require('./sentinel-cloud').request;
  return Object.defineProperties({ ...deps }, { aiRequest: { value: async (...a) => { goOn(deps); return send(...a); } }, env: { get() { goOn(deps); return deps.env || process.env; } } });
}

// The AI's own part, which can take most of an hour. It is put into the result
// as that is by then, because other checks may have run meanwhile. Null when
// there is nothing to add.
async function secondLook(project, deps = {}) {
  const seen = readNotes(seenPath(project.id, deps), (n) => Boolean(n && n.files));
  if (!seen || notThere(project.path)) return null;
  const p = await part('ai', 'A second look by an AI', () => { const ai = optional('sentinel-ai', deps); return ai && ai.secondLook(project, seen, askedFirst(deps)); });
  if (deps.still && !deps.still()) return null;
  const before = readHealth(project.id, deps);
  // Someone may have stopped this folder in the meantime. Then nothing is kept.
  if (!before || !isListed(project.id, deps) || (!p && !before.areas.some((x) => x.id === 'ai'))) return null;
  return settle(project, before, new Map(p ? [['ai', p]] : []), ['ai'], deps, { now: new Date() });
}

function readHealth(id, deps, tell) { return readNotes(healthPath(id, deps), (h) => Boolean(h) && Array.isArray(h.areas) && Array.isArray(h.findings), tell); }

// ---------------------------------------------------------------- in one word

const EVERY = { hour: 3600, day: 86400, week: 604800 }; // seconds
const STALE_MS = 8 * 24 * 3600 * 1000; // when no timer is set

// Is this date at most so long ago? No for a date still to come, which a wrong
// clock leaves behind and which would look new for years. A minute ahead is a
// clock being put right.
function within(iso, ms, now = new Date()) {
  const old = now - new Date(iso);
  return old > -60000 && old <= ms;
}

// state: needs (something to fix now), good, part (nothing found, but not all
// of it could be read), unchecked (nothing to say yet).
// With a timer set, a check is out of date once the timer missed two turns.
function summary(health, project = {}, now = new Date()) {
  const fine = (project && project.fine) || {};
  const open = ((health && health.findings) || []).filter((f) => !fine[f.id] && f.level !== 'note');
  const needs = open.filter((f) => f.level === 'danger');
  const looks = open.filter((f) => f.level === 'look');
  const areas = (health && health.areas) || [];
  const files = areas.find((a) => a.id === 'files');
  const later = looks.length ? ` ${one(looks.length, 'thing')} worth a look when you have time.` : '';
  let state = 'good';
  let say = `Nothing to fix now.${later}`;
  if (!health) { state = 'unchecked'; say = 'Not checked yet.'; } else if (needs.length) { state = 'needs'; say = `${one(needs.length, 'thing')} to fix now${looks.length ? `, ${looks.length} more worth a look` : ''}.`; } else if (!files || files.state !== 'checked') { state = 'unchecked'; say = `Not checked: ${files ? files.say : 'no files were read'}.`; } else if (!within(health.checked_at, EVERY[(project || {}).every] * 2000 || STALE_MS, now)) {
    state = 'unchecked';
    const hours = Math.floor((now - new Date(health.checked_at)) / 3600000);
    say = hours >= 0 ? `The last check was ${hours < 48 ? one(hours, 'hour') : one(Math.floor(hours / 24), 'day')} ago, so this may be out of date.` : 'The date of the last check can not be right, so the clock was wrong. Check again.';
  } else if (Object.keys(files.unread || {}).some((why) => hides(why, health.kind)) || areas.some((a) => a.broke)) {
    state = 'part';
    say = `Nothing to fix in ${files.read && files.read < files.files ? `the ${files.read} of ${one(files.files, 'file')} it could read` : 'what it could read'}.${later}`;
  }
  const { UNREAD } = require('./sentinel-folder');
  const missing = areas.filter((a) => (a.state !== 'checked' && !a.left) || a.missing).map((a) => `${a.name}: ${a.state === 'checked' ? a.missing : a.say}`);
  if (files && files.left) missing.push(...Object.entries(files.unread).map(([why, n]) => `${n} ${(UNREAD[why] || [why, why])[n === 1 ? 0 : 1]}${why === 'asks' ? `. ${ALLOW}` : ''}`));
  return { state, say, needs, looks, missing, fine: ((health && health.findings) || []).filter((f) => fine[f.id]) };
}

const STATE_WORDS = { needs: 'Needs you', good: 'Looks good', part: 'Partly checked', unchecked: 'Not checked yet' };

module.exports = { ALLOW, findingId, readProjects, findProject, addProject, isListed, removeProject, isEverything, markFine, checkProject, secondLook, readHealth, summary, within, reason, optional, EVERY, STALE_MS, STATE_WORDS, homeOf, base, readJson, writeJson, one };
