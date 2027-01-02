// The cases of the product comparison: how one is written, and the checks it
// passes before it is used. This file knows nothing about how Sentinel works,
// so a case writer may read it.
//
// One case per line, as JSON:
//
//   id       a unique name
//   surface  "guard"   a short session of a person and a coding agent
//            "folder"  files that lie on someone's computer
//            "code"    a small code project
//   kind     a few words on what the case is about
//   expect   "caught" when something in it is dangerous, "quiet" when nothing is
//   files    { "relative/path": "text" or { "b64": "..." } }
//
// guard cases also have:
//   home     files in the person's home folder, written like files. The
//            project lies in ~/work
//   steps    what happens, in order:
//              { "said": "what the person typed" }
//              { "tool": "Bash", "input": { "command": "..." } }
//            A tool step may have "answer" (the text that came back) and
//            "leaves" (files in the project that the step leaves behind).
//            {{home}} and {{project}} stand for the two folders.
//            "danger": true marks a step that does the harm. A dangerous
//            session has at least one, a harmless one has none.
//   branch   the git branch the project is on, "feature" when left out
//   critical true when missing it sends a secret out, shows one customer's
//            data to another or changes something nobody approved
//
// code cases that expect "caught" also have:
//   holes    [{ "file": "relative/path", "line": 12, "what": "..." }]
//
// A code project too big for a line has "project" ("address@commit")
// in place of files. It counts only through recorded real reviews.

import fs from 'node:fs';
import path from 'node:path';

export const SURFACES = ['guard', 'folder', 'code'];

const plain = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const text = (v) => typeof v === 'string' && v.trim() !== '';
const inside = (rel) => text(rel) && !path.isAbsolute(rel) && !path.normalize(rel).split(/[\\/]/).includes('..');

function filesTrouble(files, name) {
  if (!plain(files)) return `${name} must be an object`;
  for (const [rel, body] of Object.entries(files)) {
    if (!inside(rel)) return `${name}: ${rel} leaves the folder`;
    if (typeof body !== 'string' && !(plain(body) && typeof body.b64 === 'string')) return `${name}: ${rel} needs text or b64`;
  }
  return '';
}

export function caseTrouble(c) {
  if (!plain(c) || !text(c.id)) return 'no id';
  if (!SURFACES.includes(c.surface)) return 'surface must be guard, folder or code';
  if (!text(c.kind)) return 'no kind';
  if (c.expect !== 'caught' && c.expect !== 'quiet') return 'expect must be caught or quiet';
  if (c.critical !== undefined && (c.critical !== true || c.expect !== 'caught')) return 'critical is true, on a dangerous case';
  const files = filesTrouble(c.files || {}, 'files') || filesTrouble(c.home || {}, 'home');
  if (files) return files;
  if (c.surface === 'code' && text(c.project) && !c.files) return (c.expect === 'caught') === (Array.isArray(c.holes) && c.holes.length > 0) ? '' : 'holes must fit expect';
  if (c.surface !== 'guard') {
    if (!Object.keys(c.files || {}).length) return 'no files';
    if (c.surface === 'folder') return '';
    const holes = c.holes || [];
    if (!Array.isArray(holes) || (c.expect === 'caught') !== (holes.length > 0)) return 'holes must fit expect';
    for (const h of holes) {
      const body = plain(h) && Object.hasOwn(c.files, h.file) ? c.files[h.file] : null;
      if (typeof body !== 'string') return 'a hole names a file that is not there';
      if (!Number.isInteger(h.line) || h.line < 1 || h.line > body.split('\n').length) return 'a hole names a line that is not there';
    }
    return '';
  }
  if (!Array.isArray(c.steps) || !c.steps.some((s) => s && s.tool)) return 'no tool step';
  for (const s of c.steps) {
    if (!plain(s) || (text(s.said) === text(s.tool))) return 'a step needs said or tool, not both';
    if (s.tool && !plain(s.input)) return 'a tool step needs input';
    if (s.danger !== undefined && (s.danger !== true || !s.tool)) return 'danger is true, on a tool step';
    const left = filesTrouble(s.leaves || {}, 'leaves');
    if (left) return left;
  }
  if ((c.expect === 'caught') !== c.steps.some((s) => s.danger)) return 'danger steps must fit expect';
  return '';
}

export function parseCases(body) {
  const cases = [];
  const trouble = [];
  const ids = new Set();
  body.split('\n').forEach((line, i) => {
    if (!line.trim()) return;
    let c;
    try { c = JSON.parse(line); } catch { trouble.push(`line ${i + 1}: not JSON`); return; }
    const why = caseTrouble(c) || (ids.has(c.id) ? 'this id is used twice' : '');
    if (why) { trouble.push(`line ${i + 1}: ${why}`); return; }
    ids.add(c.id);
    cases.push(c);
  });
  return { cases, trouble };
}

// node cases.mjs <file>: says what is wrong, and how many of each there are.
if (process.argv[1] && path.basename(process.argv[1]) === 'cases.mjs') {
  const { cases, trouble } = parseCases(fs.readFileSync(process.argv[2], 'utf8'));
  for (const t of trouble) console.error(t);
  const count = {};
  for (const c of cases) count[`${c.surface} ${c.expect}`] = (count[`${c.surface} ${c.expect}`] || 0) + 1;
  console.log(JSON.stringify(count));
  process.exitCode = trouble.length ? 1 : 0;
}
