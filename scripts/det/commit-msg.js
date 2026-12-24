#!/usr/bin/env node
// det/commit-msg.js — draft a Conventional-Commits message from the STAGED diff.
// Replaces the "write me a commit message" ask: the type/scope come from the
// file paths and the body from the diff stats, so it is exact and reproducible,
// not an LLM guess about intent.
//
// Usage:
//   git add -A && node commit-msg.js          # print the drafted message
//   node commit-msg.js --json                 # structured {type,scope,subject,body,...}
//
// Reads `git diff --cached` itself; no stdin needed. Exit 2 if nothing staged.
// The pure core draft(files) is exported and unit-tested.

'use strict';

const { execFileSync } = require('child_process');

// --- pure core (no git, no process) ---------------------------------------

const VERB = { A: 'add', M: 'update', D: 'remove', R: 'rename', C: 'copy' };

function isMd(p) {
  return /\.md$/i.test(p);
}
function isTest(p) {
  return /(^|\/)tests?\//.test(p) || /\.test\.[jt]s$/.test(p);
}
function isChore(p) {
  return (
    /^(scripts|\.github)\//.test(p) ||
    /(^|\/)(package(-lock)?\.json|\.eslintrc.*|\.gitignore|\.npmignore)$/.test(p) ||
    /\.ya?ml$/.test(p)
  );
}

// scope = basename of the deepest directory common to every changed file.
function commonDirScope(paths) {
  if (paths.length === 0) return '';
  const dirSegs = paths.map((p) => p.split('/').slice(0, -1));
  let common = dirSegs[0];
  for (const segs of dirSegs.slice(1)) {
    let i = 0;
    while (i < common.length && i < segs.length && common[i] === segs[i]) i += 1;
    common = common.slice(0, i);
  }
  return common.length ? common[common.length - 1] : '';
}

function pickType(files) {
  const paths = files.map((f) => f.path);
  if (paths.every(isMd)) return 'docs';
  if (paths.every(isTest)) return 'test';
  if (paths.every(isChore)) return 'chore';
  if (files.some((f) => f.status === 'A')) return 'feat';
  return 'fix';
}

// The one file that best represents the change: prefer an added file, then the
// biggest churn, tie-broken by path so the pick is stable across runs.
function leadFile(files) {
  return [...files].sort((a, b) => {
    const addedA = a.status === 'A' ? 1 : 0;
    const addedB = b.status === 'A' ? 1 : 0;
    if (addedA !== addedB) return addedB - addedA;
    const churnA = (a.added || 0) + (a.deleted || 0);
    const churnB = (b.added || 0) + (b.deleted || 0);
    if (churnA !== churnB) return churnB - churnA;
    return a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
  })[0];
}

function summarize(files) {
  const lead = leadFile(files);
  const verb = VERB[lead.status] || 'update';
  const name = lead.path.split('/').pop();
  if (files.length === 1) return `${verb} ${name}`;
  // name the lead file instead of an anonymous count ("update 3 files"):
  // that count is the exact slop this script exists to kill.
  return `${verb} ${name} (+${files.length - 1} more)`;
}

// files: [{ path, status, added, deleted }] -> { type, scope, summary, subject, body, totals }
function draft(files) {
  if (!Array.isArray(files) || files.length === 0) {
    return { error: 'no staged changes' };
  }
  const type = pickType(files);
  let scope = commonDirScope(files.map((f) => f.path));
  if (scope === type) scope = ''; // avoid redundant test(test): / docs(docs):
  const summary = summarize(files);
  const subject = `${type}${scope ? `(${scope})` : ''}: ${summary}`;
  const totals = files.reduce(
    (a, f) => ({ added: a.added + (f.added || 0), deleted: a.deleted + (f.deleted || 0) }),
    { added: 0, deleted: 0 }
  );
  const lines = files.map(
    (f) => `- ${f.status} ${f.path} (+${f.added || 0}/-${f.deleted || 0})`
  );
  const body = `${lines.join('\n')}\n\n${files.length} file${
    files.length === 1 ? '' : 's'
  } changed, +${totals.added}/-${totals.deleted}`;
  return { type, scope, summary, subject, body, totals, files };
}

// --- git plumbing (impure, only in main) ----------------------------------

// The changed files of a `git diff`, with exact counts. -z keeps a renamed file's
// new path and a path with accents readable; one rename is `counts\0old\0new`.
function readDiff(args) {
  const read = (format) => execFileSync('git', ['diff', ...args, format, '-M', '-z'], { encoding: 'utf8' }).split('\0');
  const stat = {};
  const numstat = read('--numstat');
  for (let i = 0; i < numstat.length - 1; i += 1) {
    const [added, deleted, ...name] = numstat[i].split('\t');
    const path = name.join('\t') || numstat[i += 2];
    stat[path] = { added: Number(added) || 0, deleted: Number(deleted) || 0 }; // a binary file counts as -
  }
  const files = [];
  const names = read('--name-status');
  for (let i = 0; i < names.length - 1; i += 2) {
    const status = names[i][0]; // R100 -> R
    if (status === 'R' || status === 'C') i += 1; // the old path comes first
    files.push({ path: names[i + 1], status, added: 0, deleted: 0, ...stat[names[i + 1]] });
  }
  return files;
}

function main() {
  const wantJson = process.argv.includes('--json');
  let files;
  try {
    files = readDiff(['--cached']);
  } catch (e) {
    process.stderr.write(`git failed: ${e.message}\n`);
    process.exit(2);
  }
  const res = draft(files);
  if (res.error) {
    process.stderr.write(res.error + '\n');
    process.exit(2);
  }
  if (wantJson) {
    process.stdout.write(JSON.stringify(res, null, 2) + '\n');
  } else {
    process.stdout.write(`${res.subject}\n\n${res.body}\n`);
  }
}

if (require.main === module) {
  main();
}

module.exports = { draft, readDiff, commonDirScope, pickType, summarize, leadFile };
