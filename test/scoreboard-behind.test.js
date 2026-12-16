'use strict';
require('./helpers/clean-temp');

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const { repoCommits, behindLine } = require('../commands/scoreboard');

const OLD = new Date(Date.now() - 3 * 86400000).toISOString();

function git(cwd, args, env = {}) {
  return execFileSync('git', args, {
    cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
    env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t', ...env },
  });
}

test('an old branch checked out names the branch holding most of today\'s commits', (t) => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-scoreboard-behind-'));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  git(repo, ['init', '-q', '-b', 'main']);
  git(repo, ['commit', '-q', '--allow-empty', '-m', 'old'], { GIT_AUTHOR_DATE: OLD, GIT_COMMITTER_DATE: OLD });
  git(repo, ['branch', 'stale']);
  git(repo, ['commit', '-q', '--allow-empty', '-m', 'today one']);
  git(repo, ['commit', '-q', '--allow-empty', '-m', 'today two']);
  git(repo, ['checkout', '-q', '-b', 'side', 'stale']);
  git(repo, ['commit', '-q', '--allow-empty', '-m', 'today side']);
  git(repo, ['checkout', '-q', 'stale']);

  const commits = repoCommits(repo);
  assert.strictEqual(commits.total, 3);
  assert.strictEqual(commits.here, 0);
  assert.deepStrictEqual(commits.busiest, { branch: 'main', count: 2 });
  assert.strictEqual(behindLine(commits), 'this checkout is missing 3 of them, most are on main (2)');
});

test('a checkout that already has all of today\'s commits adds no line', (t) => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-scoreboard-current-'));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  git(repo, ['init', '-q', '-b', 'main']);
  git(repo, ['commit', '-q', '--allow-empty', '-m', 'today']);

  const commits = repoCommits(repo);
  assert.deepStrictEqual(commits, { total: 1, you: 1, members: 0 });
  assert.strictEqual(behindLine(commits), null);
  assert.strictEqual(behindLine(null), null);
});
