'use strict';

// The second check and the landing re-check run against the job's own code.
//
// They used to run in the main folder, so a job whose test exists only on its
// own branch failed every hour (the test file was simply not there), and a
// job that broke nothing on its branch was judged by whatever the main folder
// held. Same pattern as lib/land-green.js: a scratch copy at the job's commit,
// the check runs there, the copy is removed after. Only a job without
// a recorded revision can use the current contents of its folder.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const SHA = /^[0-9a-f]{40,64}$/;

function git(args, cwd) {
  const res = spawnSync('git', args, {
    cwd, encoding: 'utf8', timeout: 60000, env: require('./git-spawn').checkoutEnvironment(),
  });
  return { ok: res.status === 0, out: String(res.stdout || '').trim(), err: String(res.stderr || '').trim() };
}

function isDir(dir) {
  try {
    return Boolean(dir) && fs.statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

function isExecutable(file) {
  try {
    fs.accessSync(file, fs.constants.X_OK);
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

// A scratch checkout has the job's code but not the project's ignored Python
// environment. Trust only interpreters installed under this repository's own
// checkout or Git common root. The recorded command still has to name one of
// these exact paths and pass the normal verifier allowlist.
function installedPythonPaths(top) {
  const roots = [top];
  const common = git(['rev-parse', '--path-format=absolute', '--git-common-dir'], top);
  if (common.ok && path.isAbsolute(common.out)) roots.push(path.dirname(common.out));
  const interpreters = [];
  for (const root of new Set(roots.map((entry) => path.resolve(entry)))) {
    for (const name of ['python', 'python3']) {
      const candidate = path.join(root, 'venv', 'bin', name);
      if (isExecutable(candidate)) interpreters.push(candidate);
    }
  }
  return [...new Set(interpreters)];
}

function repoTop(task, root) {
  for (const dir of [task && task.workspace_root, root, process.cwd()]) {
    if (!isDir(dir)) continue;
    const top = git(['rev-parse', '--show-toplevel'], dir);
    if (top.ok && top.out) return top.out;
  }
  return null;
}

// The commit autoland queued for this job, when it is on the autoland list.
function queuedCommit(taskId, top) {
  const common = git(['rev-parse', '--path-format=absolute', '--git-common-dir'], top);
  if (!common.ok) return null;
  try {
    const file = path.join(path.dirname(common.out), '.atris', 'state', 'autoland-queue.json');
    const entries = JSON.parse(fs.readFileSync(file, 'utf8')).entries || {};
    for (const entry of Object.values(entries)) {
      if (entry && Array.isArray(entry.task_ids) && entry.task_ids.includes(taskId) && SHA.test(String(entry.pushed || ''))) return entry.pushed;
    }
  } catch {}
  return null;
}

// An explicit checkout stays pinned even if it was submitted on the
// starting commit. The file under review may have changed since then.
// Older records without checkout state used the starting SHA as a default.
function jobCode(task, root) {
  if (!task) return null;
  const metadata = task.metadata || {};
  const work = String(metadata.work_commit || '').trim();
  const start = String(metadata.start_commit || '').trim();
  const submitted = SHA.test(work) && (work !== start || typeof metadata.work_dirty === 'boolean');
  const top = repoTop(task, root);
  if (!top) return submitted ? { sha: work, source: 'work_commit', missing: true } : null;
  const has = (sha) => SHA.test(sha) && git(['cat-file', '-e', `${sha}^{commit}`], top).ok;
  const queued = queuedCommit(task.id, top);
  if (queued && has(queued)) return { sha: queued, source: 'queued_branch', top };
  if (submitted) {
    const code = { sha: work, source: 'work_commit', top };
    return has(work) ? code : { ...code, missing: true };
  }
  if (queued) return { sha: queued, source: 'queued_branch', top, missing: true };
  return null;
}

// Where in the scratch copy the job's check runs: the same place inside the
// repo as the folder the job lives in.
function scratchCwd(dir, task, top) {
  let workspace = task && task.workspace_root;
  try { workspace = fs.realpathSync(workspace); } catch { return dir; }
  const rel = path.relative(top, workspace);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return dir;
  const inside = path.join(dir, rel);
  return isDir(inside) ? inside : dir;
}

const SCRATCH_PREFIX = 'atris-job-check-';
const STALE_SCRATCH_MS = 2 * 60 * 60 * 1000;

// A pass killed mid-check (a timeout kill skips cleanup) leaves its scratch
// copy behind. Remove copies older than two hours, then drop their records.
function sweepStaleScratch(top) {
  let removed = 0;
  for (const name of fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith(SCRATCH_PREFIX))) {
    const dir = path.join(os.tmpdir(), name);
    try {
      if (Date.now() - fs.statSync(dir).mtimeMs < STALE_SCRATCH_MS) continue;
      fs.rmSync(dir, { recursive: true, force: true });
      removed += 1;
    } catch {}
  }
  if (removed) git(['worktree', 'prune'], top);
}

function checkoutHead(dir) {
  const head = git(['rev-parse', 'HEAD'], dir || process.cwd());
  return head.ok ? head.out : null;
}

// The code a check of this job runs against right now.
function checkedCodeSha(task, root) {
  const code = jobCode(task, root);
  return code ? code.sha : checkoutHead((task && task.workspace_root) || root);
}

// The tip of the main line the job lands on: origin's default branch, else
// the repo's own HEAD. A failed check is pinned to this as well as to the
// job's code, because a job's own commit never changes once it is handed in,
// so a check that failed once on a slow machine was skipped every hour after
// (CLI-1473, 2026-11-12: its tests pass today on the same commit).
function mainLineSha(task, root) {
  const top = repoTop(task, root);
  if (!top) return null;
  for (const ref of ['origin/HEAD', 'origin/master', 'origin/main']) {
    const res = git(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], top);
    if (res.ok && SHA.test(res.out)) return res.out;
  }
  return checkoutHead(top);
}

function runInScratch(verify, code, task, runVerify) {
  try { sweepStaleScratch(code.top); } catch {}
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), SCRATCH_PREFIX));
  const added = git(['worktree', 'add', '--detach', dir, code.sha], code.top);
  if (!added.ok) {
    fs.rmSync(dir, { recursive: true, force: true });
    return {
      ok: false, reason: 'verify_unrunnable', unrunnable_cause: 'job_code_checkout_failed', alarm: true,
      detail: (added.err || added.out).split('\n')[0],
    };
  }
  try {
    // Zero-dependency projects need nothing; others reuse the main folder's
    // installed packages instead of installing per check.
    const modules = path.join(code.top, 'node_modules');
    if (isDir(modules) && !fs.existsSync(path.join(dir, 'node_modules'))) {
      try { fs.symlinkSync(modules, path.join(dir, 'node_modules'), 'dir'); } catch {}
    }
    return runVerify(verify, scratchCwd(dir, task, code.top), {
      trustedPythonPaths: installedPythonPaths(code.top),
    });
  } finally {
    git(['worktree', 'remove', '--force', dir], code.top);
    fs.rmSync(dir, { recursive: true, force: true });
    git(['worktree', 'prune'], code.top);
  }
}

// Run `verify` for this job against its own code. The result carries the
// commit it ran on (code_sha) and where that commit came from (code_source:
// work_commit, queued_branch, or checkout for the old main-folder run).
function runVerifyAtJobCode(verify, task, { root, cache = null } = {}) {
  const { runVerifyCommand, runVerifyCommandCached } = require('./auto-accept-certified');
  const workspace = (task && task.workspace_root) || root || process.cwd();
  const code = jobCode(task, root);
  if (!code) {
    const result = runVerifyCommandCached(verify, workspace, cache);
    return { ...result, code_sha: checkoutHead(workspace), code_source: 'checkout' };
  }
  if (code.missing) {
    return {
      ok: false, reason: 'verify_unrunnable', unrunnable_cause: 'job_code_missing', alarm: true,
      detail: `the job's commit ${code.sha.slice(0, 10)} is not in this repo; fetch it or record the job's commit again`,
      code_sha: code.sha, code_source: code.source,
    };
  }
  const key = `job:${code.sha}\u0000${(task && task.workspace_root) || ''}\u0000${String(verify || '').trim()}`;
  if (cache instanceof Map && cache.has(key)) return { ...cache.get(key), reused: true };
  const result = { ...runInScratch(verify, code, task, runVerifyCommand), code_sha: code.sha, code_source: code.source };
  if (cache instanceof Map) cache.set(key, result);
  return { ...result, reused: false };
}

module.exports = {
  checkedCodeSha,
  mainLineSha,
  runVerifyAtJobCode,
};
