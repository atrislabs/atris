'use strict';

// What is open in the code after all AI reviews of a folder. A review that read
// only a part of the code, or ran out of budget, puts the problems it did not
// look at aside. A review of several folders together knows nothing of what a
// review of this folder alone found, and the other way round. None of that ends
// a problem. It is over when a review looked at it again and found it fixed, or
// read all of the code later and its code was not there.
// A problem belongs to the folder that its place is in. A person agrees folder by
// folder, so nothing of another folder is told here.

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const health = require('./sentinel-health');
const audit = require('./security-audit');

const readList = (dir, name) => { try { const l = health.readJson(path.join(dir, name), []); return Array.isArray(l) ? l : []; } catch { return []; } };
const readMeta = (dir) => { try { return health.readJson(path.join(dir, 'run-metadata.json'), null); } catch { return null; } };
const MOST_UNITS = 10000; // a review keeps no more, and then something may be missing from its list
const MOST_PATHS = 8; // a quick review names no more files of a group than this
const real = (p) => { try { return fs.realpathSync(p); } catch { return path.resolve(String(p)); } };
const urlOf = (u) => String(u || '').trim().replace(/^[a-z][a-z0-9+.-]*:\/\//i, '').replace(/^[^@/]*@/, '').replace(/^([^/:]+):(?!\d+\/)/, '$1/').replace(/\/+$/, '').replace(/\.git$/i, '').toLowerCase();

// The finished reviews in one history, newest first. `part` is what
// every path of this folder starts with in a review of several.
function runsOf(folder, partIn = () => null) {
  let names = [];
  try { names = fs.readdirSync(folder); } catch { return []; }
  const runs = [];
  for (const num of names.map((n) => (n.match(/^run-(\d+)$/) || [])[1]).filter(Boolean).map(Number).sort((a, b) => b - a)) {
    const dir = path.join(folder, `run-${num}`);
    const meta = readMeta(dir);
    if (!meta || !['complete', 'incomplete'].includes(meta.run_status) || !meta.finished_at || meta.incomplete_reason === 'plan_only' || !fs.existsSync(path.join(dir, 'findings.json'))) continue;
    const part = partIn(meta);
    if (part === undefined) return []; // not a history of this folder
    const local = (s) => (part === null ? String(s) : String(s).startsWith(`${part}/`) ? String(s).slice(part.length + 1) : `\0${folder}\0${s}`);
    const some = (name) => readList(dir, name).filter((r) => r && r.fingerprint && ['confirmed', 'fixed'].includes(r.verdict));
    runs.push({ dir, num, folder, meta, shared: part !== null, local, records: some('findings.json'), aside: some('carried-pending.json') });
  }
  return runs;
}

// Every history that this folder is in: its own, and one for each set of folders
// that it was reviewed with.
function historiesOf(root) {
  const home = audit.auditHome();
  const own = audit.historyFolder(path.resolve(root));
  const git = (...a) => { try { return execFileSync('git', a, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch { return ''; } };
  const top = git('rev-parse', '--show-toplevel');
  const origin = urlOf(git('remote', 'get-url', 'origin'));
  const here = new Set([real(root), ...(top ? [real(top)] : [])]);
  const below = top ? path.relative(real(top), real(root)).split(path.sep).join('/') : ''; // a folder inside a repository
  const partIn = (meta) => {
    const parts = Array.isArray(meta.parts) && meta.parts.length > 1 ? meta.parts : [];
    const p = parts.find((x) => x && (x.source === 'git' ? origin && urlOf(x.url) === origin : here.has(x.path)));
    return p ? [p.name, p.source !== 'git' && p.path === real(root) ? '' : below].filter(Boolean).join('/') : undefined;
  };
  let names = [];
  try { names = fs.readdirSync(home); } catch {}
  return [runsOf(path.join(home, own)), ...names.filter((n) => n !== own).map((n) => runsOf(path.join(home, n), partIn))].filter((runs) => runs.length);
}

// The list of what a review read, when it read all there is to read.
function wholeLedger(run) {
  if (run.ledger === undefined) {
    const l = run.meta.mode === 'recheck' || run.meta.run_status !== 'complete' || (run.meta.scope_paths || []).length || audit.sourceWarning(run.meta) ? [] : readList(run.dir, 'coverage-ledger.json');
    run.ledger = l.length && l.length < MOST_UNITS && l.every((u) => u && ['covered', 'candidate', 'not_applicable'].includes(u.status)) ? l : null;
  }
  return run.ledger;
}

const placeIn = (rec) => ((Array.isArray(rec.trace) ? rec.trace : []).slice(-1)[0] || {}).file;

// Is this problem over? The newest review that says something about it decides.
function isOver(key, rec, from, runs) {
  const at = placeIn(rec);
  const file = at && from.local(at);
  const ids = new Set(rec.coverage_ids || []);
  let there = false;
  for (const run of runs) {
    const said = run.records.find((r) => run.local(r.fingerprint) === key);
    if (said) return said.verdict === 'fixed';
    const same = run.folder === from.folder;
    const ledger = file && (same || !file.startsWith('\0')) ? wholeLedger(run) : null;
    if (!ledger || there) continue;
    there = ledger.some((u) => (u.starting_paths || []).some((f) => run.local(f) === file) || (same ? ids.has(u.coverage_id) : (u.starting_paths || []).length >= MOST_PATHS));
    if (!there) return true;
  }
  return false;
}

// Is the place of this problem in this folder? A review of several says it with the path.
const isHere = ({ rec, run }) => !run.shared || Boolean(placeIn(rec) && !run.local(placeIn(rec)).startsWith('\0'));

// Open and over, over all histories. One problem that two kinds of review found
// is told once, with the name that it had first.
function sortOut(histories) {
  const when = (run) => String(run.meta.finished_at);
  const runs = histories.flat().sort((a, b) => (a.folder === b.folder ? b.num - a.num : when(a) < when(b) ? 1 : -1));
  const all = new Map();
  for (const run of runs) for (const rec of [...run.records, ...run.aside]) {
    const key = run.local(rec.fingerprint);
    const names = all.get(key) || all.set(key, new Map()).get(key);
    const had = names.get(run.folder);
    if (had) had.first = when(run); else names.set(run.folder, { rec, run, first: when(run) });
  }
  const latest = new Set(histories.map((h) => h[0]));
  const out = { open: [], over: [], elsewhere: [] };
  for (const [key, names] of all) {
    const list = [];
    for (const x of [...names.values()].sort((a, b) => (a.first < b.first ? -1 : 1))) (isHere(x) ? list : out.elsewhere).push(isHere(x) ? x : x.rec);
    if (!list.length) continue;
    const open = list.filter((x) => latest.has(x.run) && x.rec.verdict === 'confirmed' && !isOver(key, x.rec, x.run, runs));
    if (open.length) out.open.push({ ...open[0].rec, trace: (open[0].rec.trace || []).map((t) => (t && t.file && !open[0].run.local(t.file).startsWith('\0') ? { ...t, file: open[0].run.local(t.file) } : t)) });
    else if (list.every((x) => isOver(key, x.rec, x.run, runs))) out.over.push(...list.map((x) => x.rec));
  }
  return out;
}

function openFindings(root) {
  const histories = historiesOf(root);
  // How much of this folder a review of several read. The other folders don't count.
  const counts = (dir) => {
    const run = histories.flat().find((r) => r.dir === dir);
    const mine = run ? readList(dir, 'coverage-ledger.json').filter((u) => u && (u.starting_paths || []).some((f) => !run.local(f).startsWith('\0'))) : [];
    const of = (...s) => mine.filter((u) => s.includes(u.status)).length;
    return { in_scope: mine.length - of('out_of_scope'), out_of_scope: of('out_of_scope'), carried: 0, fresh: of('covered', 'candidate') };
  };
  return { ...sortOut(histories), counts };
}

// The records of one review with what it put aside and is still open.
function recordsOf(last) {
  const records = (last && last.records) || [];
  if (!last || !last.dir) return records;
  const here = new Set(records.map((r) => r && r.fingerprint));
  const runs = runsOf(path.dirname(last.dir));
  const from = runs.findIndex((r) => r.dir === last.dir);
  return from < 0 ? records : [...records, ...sortOut([runs.slice(from)]).open.filter((r) => !here.has(r.fingerprint))];
}

module.exports = { openFindings, recordsOf };
