'use strict';

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

// One synchronous git runner for commands that shell out to git.
// check: true throws on a non-zero exit; check: false hands back the raw result.
// input, when given, is written to git's stdin (for --stdin batch reads).
function runGit(args, { cwd = process.cwd(), check = true, maxBuffer, input, env } = {}) {
  const result = spawnSync('git', args, {
    cwd, env, encoding: 'utf8', ...(maxBuffer ? { maxBuffer } : {}), ...(input !== undefined ? { input } : {}),
  });
  if (check && result.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${(result.stderr || result.stdout || '').trim()}`);
  }
  return result;
}

// The first entry in a multi-valued git config answer. Git 2.46 gave an empty remote
// url its reset meaning; before that it was only another entry, so the first configured
// url still won.
function firstUrlValue(output, { emptyReset = true } = {}) {
  const lines = String(output || '').split('\n');
  if (lines[lines.length - 1] === '') lines.pop();
  if (!emptyReset) return lines[0] || '';
  let first = 0;
  for (let index = 0; index < lines.length; index += 1) {
    if (lines[index] === '') first = index + 1;
  }
  return lines[first] || '';
}

function hasEmptyUrlValue(output) {
  const lines = String(output || '').split('\n');
  if (lines[lines.length - 1] === '') lines.pop();
  return lines.includes('');
}

// Whether this git gives an empty remote url the reset meaning introduced in 2.46.
// Ask git itself with a remote that exists only for this command: `ls-remote --get-url`
// prints the fetch URL without touching the network. Before 2.46 the empty entry did
// not clear `old`, so it is still the fetch URL. Null means git could not answer.
function gitResetsEmptyUrls(run = spawnSync, options = {}) {
  const oldMark = 'reset-old-9d4e3c';
  const newMark = 'reset-new-9d4e3c';
  const remote = `atris-reset-probe-${process.pid}-${Math.random().toString(36).slice(2)}`;
  const result = run('git', [
    '-c', `remote.${remote}.url=probe-${oldMark}`,
    '-c', `remote.${remote}.url=`,
    '-c', `remote.${remote}.url=probe-${newMark}`,
    'ls-remote', '--get-url', remote,
  ], { encoding: 'utf8', timeout: 10000, ...options }) || {};
  if (result.error || result.status !== 0) return null;
  const url = String(result.stdout || '').split('\n')[0];
  if (url.endsWith(newMark)) return true;
  if (url.endsWith(oldMark)) return false;
  return null;
}

function gitStarts(bin, env) {
  const result = spawnSync(bin, ['--version'], { encoding: 'utf8', env, timeout: 10000 });
  if (result.status === 0) return { ok: true };
  const said = String(result.stderr || result.stdout || (result.error && result.error.message) || '').trim().split(/\r?\n/)[0];
  return { ok: false, detail: said || `git exited with code ${result.status}` };
}

// Cron starts with PATH=/usr/bin:/bin. On a Mac /usr/bin/git is a stub that
// starts the git inside Xcode, and the desktop app's background sandbox will
// not let it, so every git call failed and the lander read that as "no
// master/main branch" (2026-11-15). When the first git on PATH will not
// start, put the folder of one that does (ATRIS_TOOL_DIRS, then the usual
// package folders) first on PATH, so every git this process starts finds it.
// Checked once per process; a PATH whose git works is left alone.
let checked = null;
function ensureWorkingGit(env = process.env) {
  if (checked && env === process.env) return checked;
  const first = gitStarts('git', env);
  let outcome = { ok: true };
  if (!first.ok) {
    const named = String(env.ATRIS_TOOL_DIRS || '').split(path.delimiter).filter(Boolean);
    const dirs = [...named, '/opt/homebrew/bin', '/usr/local/bin'].filter((dir, i, all) => all.indexOf(dir) === i);
    outcome = { ok: false, detail: first.detail };
    for (const dir of dirs) {
      const bin = path.join(dir, 'git');
      if (!fs.existsSync(bin) || !gitStarts(bin, env).ok) continue;
      env.PATH = [dir, ...String(env.PATH || '').split(path.delimiter).filter((d) => d && d !== dir)].join(path.delimiter);
      outcome = { ok: true, moved: dir, detail: first.detail };
      break;
    }
  }
  if (env === process.env) checked = outcome;
  return outcome;
}

// Handoff checks belong to the named checkout, even from inside another
// repository's hook. Clear Git's repository-local environment and inspect
// actual ancestry rather than allowing local replacement objects.
const checkoutKeys = new Set(['GIT_DIR', 'GIT_COMMON_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_IMPLICIT_WORK_TREE',
    'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_PREFIX', 'GIT_GRAFT_FILE', 'GIT_SHALLOW_FILE',
    'GIT_CONFIG', 'GIT_CONFIG_PARAMETERS', 'GIT_CONFIG_COUNT', 'GIT_REPLACE_REF_BASE', 'GIT_NO_REPLACE_OBJECTS']);
function overridesCheckout(key) {
  return checkoutKeys.has(key);
}
function checkoutEnvironment() {
  const env = { ...process.env };
  for (const key of checkoutKeys) delete env[key];
  env.GIT_NO_REPLACE_OBJECTS = '1';
  return env;
}

module.exports = { runGit, checkoutEnvironment, overridesCheckout, ensureWorkingGit, firstUrlValue, hasEmptyUrlValue, gitResetsEmptyUrls };
