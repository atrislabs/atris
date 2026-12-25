'use strict';

const fs = require('fs');
const path = require('path');
const { runGit } = require('./git-spawn');

// Member work copies are cut from committed history, so in a brand new repo
// with no commits yet there is nothing for a member's first run to start from.
// Init snapshots what was already dirty, then commits only the paths it touched
// itself. The person's own uncommitted work and anything they had staged stay
// exactly as they were. A repo that already has history is left alone: a
// surprise commit on someone's branch is theirs to make, and members cut from
// the shared mainline would not see it until it lands there anyway.

const FALLBACK_IDENTITY = ['-c', 'user.name=Atris', '-c', 'user.email=299057014+atris-builder[bot]@users.noreply.github.com'];

function repoRootFor(cwd) {
  const result = runGit(['rev-parse', '--show-toplevel'], { cwd, check: false });
  if (result.status !== 0) return null;
  return result.stdout.trim() || null;
}

// Paths git reports as changed or untracked, relative to the repo root.
function dirtyPaths(root) {
  const result = runGit(['status', '--porcelain', '-z', '--untracked-files=all'], { cwd: root, check: false, maxBuffer: 64 * 1024 * 1024 });
  if (result.status !== 0) return null;
  const entries = result.stdout.split('\0');
  const paths = new Set();
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    if (!entry) continue;
    const code = entry.slice(0, 2);
    paths.add(entry.slice(3));
    // Renames and copies carry the old path as the next entry.
    if (code[0] === 'R' || code[0] === 'C') i++;
  }
  return paths;
}

// Machine-local config (for example .devin/config.local.json) never belongs in history.
function isLocalOnly(relPath) {
  return /\.local(\.|$)/.test(path.basename(relPath));
}

function hasCommits(root) {
  return runGit(['rev-parse', '--verify', '-q', 'HEAD'], { cwd: root, check: false }).status === 0;
}

// Init writes this one but git ignores it, so git cannot undo it.
const LOCAL_FILE = '.devin/config.local.json';

// Files a project may already have that init adds its own lines to.
const SHARED_FILES = ['.gitignore', 'CLAUDE.md', 'AGENTS.md', '.claude/settings.json', '.codex/hooks.json', '.agents/hooks.json'];

function lastWrite(file) {
  try { return fs.lstatSync(file).mtimeMs; } catch { return null; }
}

function snapshotBeforeInit(cwd = process.cwd()) {
  const root = repoRootFor(cwd);
  if (!root) return null;
  const before = dirtyPaths(root);
  if (!before) return null;
  const writes = new Map([...before].map((p) => [p, lastWrite(path.join(root, p))]));
  const hadLocal = fs.existsSync(path.join(cwd, LOCAL_FILE));
  return { root, before, writes, hadLocal, fresh: !hasCommits(root) };
}

function commitInitFiles(snapshot, { message = 'Set up Atris' } = {}) {
  if (!snapshot) return { committed: false, reason: 'not_git' };
  if (!snapshot.fresh) return { committed: false, reason: 'has_history' };
  const after = dirtyPaths(snapshot.root);
  if (!after) return { committed: false, reason: 'status_failed' };
  const paths = [...after].filter((p) => !snapshot.before.has(p) && !isLocalOnly(p)).sort();
  if (paths.length === 0) return { committed: false, reason: 'nothing_new', paths };

  const add = runGit(['add', '--', ...paths], { cwd: snapshot.root, check: false });
  if (add.status !== 0) return { committed: false, reason: 'add_failed', detail: (add.stderr || '').trim(), paths };

  const commitArgs = ['commit', '-q', '-m', message, '--only', '--', ...paths];
  // Ask git whether it knows who is committing. Its error text changes with the person's language.
  const known = ['GIT_AUTHOR_IDENT', 'GIT_COMMITTER_IDENT']
    .every((name) => runGit(['var', name], { cwd: snapshot.root, check: false }).status === 0);
  const commit = runGit([...(known ? [] : FALLBACK_IDENTITY), ...commitArgs], { cwd: snapshot.root, check: false });
  if (commit.status !== 0) {
    // Leave the index as we found it so a blocked commit stays easy to redo by hand.
    runGit(['reset', '-q', '--', ...paths], { cwd: snapshot.root, check: false });
    return { committed: false, reason: 'commit_failed', detail: (commit.stderr || commit.stdout || '').trim(), paths };
  }
  return { committed: true, paths };
}

// What init left uncommitted, with commands to keep it or undo it. Both commands
// name only paths init wrote, so the person's own unsaved work is in neither.
function describeInitFiles(snapshot, cwd = process.cwd()) {
  if (!snapshot) return [];
  const { root, before, writes } = snapshot;
  const base = fs.realpathSync(cwd);
  const rel = (p) => path.relative(base, path.join(root, p));
  const tracked = new Set(runGit(['ls-files', '-z', '--full-name'], { cwd: base, check: false, maxBuffer: 64 * 1024 * 1024 }).stdout.split('\0'));
  // The task list in .atris/ is rewritten by every command, so a second init adds nothing there.
  const paths = [...(dirtyPaths(root) || [])]
    .filter((p) => !before.has(p) && !isLocalOnly(p) && !(tracked.has(p) && rel(p).startsWith('.atris')));
  const lines = [];
  if (paths.length) {
    const mine = [...before].map(rel);
    // The highest folder that holds none of the person's unsaved work.
    const shorten = (list) => [...new Set(list.map(rel).map((p) => {
      const parts = p.split(path.sep);
      const depth = parts.findIndex((_, i) => {
        const top = parts.slice(0, i + 1).join(path.sep);
        return !mine.some((m) => m === top || m.startsWith(top + path.sep));
      });
      return parts.slice(0, depth + 1).join('/');
    }))].sort().join(' ');
    const changed = paths.filter((p) => tracked.has(p));
    const added = paths.filter((p) => !tracked.has(p));
    const all = shorten(paths);
    lines.push(`init added ${added.length} files${changed.length ? ` and changed ${changed.map(rel).join(', ')}` : ''}. nothing is committed yet.`);
    lines.push('commit the new atris files so members start with them:');
    lines.push(`  git add ${all} && git commit -qm "Set up Atris" -- ${all}`);
    lines.push('or undo it:');
    lines.push(`  ${[changed.length && `git checkout -- ${changed.map(rel).join(' ')}`, added.length && `git clean -fdq ${shorten(added)}`, !snapshot.hadLocal && fs.existsSync(path.join(base, LOCAL_FILE)) && `rm ${LOCAL_FILE}`].filter(Boolean).join(' && ')}`);
  }
  const touched = [...before].filter((p) => writes.get(p) !== lastWrite(path.join(root, p))).map(rel)
    .filter((p) => SHARED_FILES.includes(p));
  if (touched.length) lines.push(`atris also added lines to ${touched.join(', ')}, next to your own unsaved edits.`);
  return lines;
}

module.exports = { snapshotBeforeInit, commitInitFiles, describeInitFiles, dirtyPaths, isLocalOnly };
