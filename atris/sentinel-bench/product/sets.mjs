// Where cases come from, and what a set may be used for.
//
// A held-out set is a folder outside every repository with cases.jsonl (or
// cases.jsonl.br, packed so nobody meets a case by accident) and
// manifest.json:
//
//   { "written_by": "who", "saw_sentinel": false, "used_for_tuning": false,
//     "sha256": "of the unpacked cases" }
//
// It is opened for one new version only. opened.jsonl beside it keeps count,
// and a set that was opened for another version is practice from then on.
// This trusts what the writer says and that nobody deletes the count.

import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { parseCases } from './cases.mjs';

const sha = (text) => crypto.createHash('sha256').update(text).digest('hex');
const unpack = (file) => (file.endsWith('.br') ? zlib.brotliDecompressSync(fs.readFileSync(file)).toString('utf8') : fs.readFileSync(file, 'utf8'));
const flat = (text) => text.toLowerCase().replace(/\s+/g, ' ').trim();

function read(file) {
  const body = unpack(file);
  const { cases, trouble } = parseCases(body);
  if (trouble.length) throw new Error(`${trouble.length} cases are not written right, first ${trouble[0]}`);
  return { cases, sha256: sha(body) };
}

export const openOwn = (file, source) => ({ source, ...read(file), why: [] });

function inRepository(dir) {
  try { execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd: dir, stdio: 'ignore' }); return true; } catch { return false; }
}

// The longer texts of a case. Short ones, like "npm test", are everybody's.
const texts = (c) => [...(c.steps || []).flatMap((s) => Object.values(s.input || {})), ...Object.values(c.files || {})].filter((t) => typeof t === 'string').map(flat).filter((t) => t.length >= 40);

// A case whose text stands in a version's code, tests or exams was not unseen.
export function seenBefore(cases, versions) {
  const words = [];
  const walk = (dir) => {
    for (const e of fs.existsSync(dir) ? fs.readdirSync(dir, { withFileTypes: true }) : []) {
      const file = path.join(dir, e.name);
      if (e.isDirectory()) { if (e.name !== 'node_modules') walk(file); continue; }
      if (!/\.(?:c?js|mjs|json|jsonl|md|br)$/.test(e.name)) continue;
      const body = unpack(file);
      // Written in JSON or in a string of a program, quotes and line ends look different.
      words.push(flat(body), flat(body.replace(/\\[nt]/g, ' ').replace(/\\(.)/g, '$1')));
    }
  };
  for (const v of versions) for (const dir of ['lib', 'test', 'atris/sentinel-bench']) walk(path.join(v, dir));
  return cases.filter((c) => [...texts(c), ...(c.project ? [flat(c.project.split('@')[0])] : [])].some((t) => words.some((w) => w.includes(t))));
}

export function openHeldOut(dir, { oldName, newName, versions, now = new Date() }) {
  const folder = fs.realpathSync(dir);
  if (inRepository(folder)) throw new Error('held-out cases must lie outside every repository');
  const manifest = JSON.parse(fs.readFileSync(path.join(folder, 'manifest.json'), 'utf8'));
  const file = ['cases.jsonl', 'cases.jsonl.br'].map((f) => path.join(folder, f)).find((f) => fs.existsSync(f));
  if (!file) throw new Error('no cases.jsonl in the held-out folder');
  const set = { source: 'held-out', ...read(file), why: [] };
  if (!manifest.written_by) set.why.push('nobody is named as the writer');
  if (manifest.saw_sentinel !== false) set.why.push('the writer did not say that they never saw Sentinel');
  if (manifest.used_for_tuning !== false) set.why.push('it may have been used for tuning');
  if (manifest.sha256 !== set.sha256) set.why.push('the cases are not the ones that were handed in');
  const seen = seenBefore(set.cases, versions).length;
  if (seen) set.why.push(`${seen} cases stand in the code, tests or exams of a version`);
  const book = path.join(folder, 'opened.jsonl');
  const opened = fs.existsSync(book) ? fs.readFileSync(book, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
  if (opened.some((o) => o.new !== newName)) set.why.push('it was opened for another version before');
  // Written down before the first case runs, so a broken-off run counts too.
  fs.appendFileSync(book, `${JSON.stringify({ at: now.toISOString(), old: oldName, new: newName, sha256: set.sha256 })}\n`);
  if (set.why.length) set.source = 'practice';
  // Its cases stay unnamed even so.
  set.sealed = true;
  return set;
}
