'use strict';

// Member runs drop receipts and status files under atris/runs/ and
// atris/status/. A project that never ignores them stays dirty forever and
// member self-merge never fires, so init and update pin these entries in the
// project .gitignore. Git repos only: a plain folder gets no new file.

const fs = require('fs');
const path = require('path');

const RUN_IGNORE_COMMENT = '# atris run output';
// The usage and boot logs change on every command, and the Devin file is for one machine only.
const RUN_IGNORE_ENTRIES = ['atris/runs/', 'atris/status/', '.atris/state/usage.jsonl', '.atris/boot-receipts.jsonl', '.devin/config.local.json'];

// .git can be a directory or a worktree pointer file; either counts. A package
// inside a bigger repo has it in a parent folder.
function isGitRepo(root, { forWorktree = false } = {}) {
  let dir = path.resolve(root);
  for (;;) {
    const marker = path.join(dir, '.git');
    if (fs.existsSync(marker)) {
      // An empty placeholder cannot supply a checkout. Keep looking for an
      // outer repo. Leave pointers and damaged metadata to Git, and retain
      // the original marker-only check for .gitignore planning.
      if (!forWorktree || fs.existsSync(path.join(marker, 'HEAD'))
          || !fs.lstatSync(marker).isDirectory() || fs.readdirSync(marker).length) return true;
    }
    const parent = path.dirname(dir);
    if (parent === dir) return false;
    dir = parent;
  }
}

// An entry is there already when the line is, or when a folder above it is ignored.
function isListed(lines, entry) {
  return lines.includes(entry)
    || lines.some((line) => /^\/?[\w.-]+(?:\/[\w.-]+)*\/?$/.test(line) && entry.startsWith(`${line.replace(/^\/|\/$/g, '')}/`));
}

// What the project .gitignore still needs, or null when it needs nothing
// (not a git repo, or every entry already present). Pure read; callers decide
// whether to write (update's plan-only mode prints the change instead).
function planRunIgnore(root, entries = RUN_IGNORE_ENTRIES, comment = RUN_IGNORE_COMMENT) {
  if (!isGitRepo(root)) return null;
  const file = path.join(root, '.gitignore');
  const exists = fs.existsSync(file);
  const content = exists ? fs.readFileSync(file, 'utf8') : '';
  const lines = content.split(/\r?\n/).map((line) => line.trim());
  const missing = entries.filter((entry) => !isListed(lines, entry));
  if (missing.length === 0) return null;
  const additions = lines.includes(comment) ? missing : [comment, ...missing];
  const gap = content === '' ? '' : content.endsWith('\n') ? '\n' : '\n\n';
  return { file, created: !exists, missing, block: `${gap}${additions.join('\n')}\n` };
}

// Append-only write: existing lines, their order, and the rest of the file
// are never touched. Best-effort: an unreadable or unwritable .gitignore must
// not fail init or update, it just reports nothing changed.
function ensureRunIgnore(root, { dryRun = false, entries = RUN_IGNORE_ENTRIES, comment = RUN_IGNORE_COMMENT } = {}) {
  let plan = null;
  try {
    plan = planRunIgnore(root, entries, comment);
  } catch {
    return { changed: false };
  }
  if (!plan) return { changed: false };
  if (!dryRun) {
    try {
      fs.appendFileSync(plan.file, plan.block);
    } catch {
      return { changed: false };
    }
  }
  return { changed: true, ...plan };
}

function ensurePerfIgnore(root) {
  return ensureRunIgnore(root, {
    entries: ['atris/perf/runs.jsonl', 'atris/perf/report.html', 'atris/perf/routes.jsonl'],
    comment: '# atris performance output',
  });
}

module.exports = { ensureRunIgnore, ensurePerfIgnore, isGitRepo };
