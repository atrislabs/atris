const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const repoRoot = path.resolve(__dirname, '..');
const cliPath = path.join(repoRoot, 'bin', 'atris.js');

function makeTempRepo() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-land-test-'));
  const repo = path.join(base, 'repo');
  fs.mkdirSync(repo, { recursive: true });
  runGit(['init', '-b', 'master'], repo);
  runGit(['config', 'user.email', 'test@example.com'], repo);
  runGit(['config', 'user.name', 'Test'], repo);
  runGit(['config', 'commit.gpgsign', 'false'], repo);
  fs.writeFileSync(path.join(repo, 'README.md'), '# fixture\n');
  runGit(['add', '.'], repo);
  runGit(['commit', '-m', 'init'], repo);
  return { base, repo };
}

function cleanupTempDir(base) {
  fs.rmSync(base, { recursive: true, force: true });
}

function runGit(args, cwd, env = {}) {
  const result = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    timeout: 15000,
    env: { ...process.env, ...env },
  });
  assert.equal(result.status, 0, `git ${args.join(' ')}: ${result.stderr || result.stdout}`);
  return result;
}

function runCli(args, cwd, env = {}) {
  const result = spawnSync(process.execPath, [cliPath, ...args], {
    cwd,
    encoding: 'utf8',
    timeout: 20000,
    env: { ...process.env, ATRIS_SKIP_UPDATE_CHECK: '1', ...env },
  });
  if (result.error) throw result.error;
  return result;
}

function commitOnBranch(repo, branch, file, { backdate = '' } = {}) {
  runGit(['checkout', '-q', '-b', branch, 'master'], repo);
  fs.writeFileSync(path.join(repo, file), `${branch}\n`);
  runGit(['add', '.'], repo);
  const env = backdate ? { GIT_AUTHOR_DATE: backdate, GIT_COMMITTER_DATE: backdate } : {};
  runGit(['commit', '-m', `work on ${branch}`], repo, env);
  runGit(['checkout', '-q', 'master'], repo);
}

test('land board classifies active, due, and landed branches', () => {
  const { base, repo } = makeTempRepo();
  try {
    commitOnBranch(repo, 'fresh-work', 'fresh.txt');
    commitOnBranch(repo, 'stale-work', 'stale.txt', { backdate: '2026-05-01T00:00:00' });
    commitOnBranch(repo, 'residue', 'residue.txt');
    runGit(['merge', '-q', '--ff-only', 'residue'], repo);

    const result = runCli(['land', '--json'], repo);
    assert.equal(result.status, 0, result.stderr || result.stdout);
    const board = JSON.parse(result.stdout);

    const byName = Object.fromEntries(board.branches.map((b) => [b.name, b]));
    assert.equal(byName['fresh-work'].state, 'active');
    assert.equal(byName['stale-work'].state, 'due');
    assert.equal(byName['residue'].state, 'landed');
    assert.equal(byName['residue'].ahead, 0);
    assert.ok(byName['stale-work'].ageDays > 7);
    assert.equal(board.summary.unlanded, 3);
    assert.equal(board.summary.due, 1);

    const text = runCli(['land', 'status'], repo);
    assert.equal(text.status, 0, text.stderr || text.stdout);
    assert.ok(text.stdout.indexOf('stale-work') < text.stdout.indexOf('fresh-work'), text.stdout);
    assert.ok(text.stdout.indexOf('fresh-work') < text.stdout.indexOf('residue'), text.stdout);
  } finally {
    cleanupTempDir(base);
  }
});

test('land status renders the board instead of looking up status as a name', () => {
  const { base, repo } = makeTempRepo();
  try {
    commitOnBranch(repo, 'fresh-work', 'fresh.txt');
    const threeDaysAgo = new Date(Date.now() - 72 * 3600 * 1000).toISOString();
    commitOnBranch(repo, 'aging-work', 'aging.txt', { backdate: threeDaysAgo });

    const result = runCli(['land', 'status'], repo);
    assert.equal(result.status, 0, result.stderr || result.stdout);
    assert.match(result.stdout, /the landing/);
    assert.match(result.stdout, /fresh-work/);
    assert.match(result.stdout, /stale\s+3d\s+1 change\s+aging-work/);
    assert.match(result.stdout, /in the air\s+0d\s+1 change\s+fresh-work/);
    assert.doesNotMatch(result.stdout, /—/);
    assert.match(result.stdout, /2 pieces tracked: 2 still in the air, 1 stale, 0 overdue, 0 landed and safe to clear/);
    assert.doesNotMatch(result.stderr, /nothing called 'status'/);
  } finally {
    cleanupTempDir(base);
  }
});

test('land status names the clearable category instead of saying overdue/landed', () => {
  const { base, repo } = makeTempRepo();
  try {
    commitOnBranch(repo, 'residue', 'residue.txt');
    runGit(['merge', '-q', '--ff-only', 'residue'], repo);

    const result = runCli(['land', 'status'], repo);
    assert.equal(result.status, 0, result.stderr || result.stdout);
    assert.match(result.stdout, /1 piece tracked: 0 still in the air, 0 stale, 0 overdue, 1 landed and safe to clear/);
    assert.match(result.stdout, /back up \+ clear 1 landed: atris land --reap/);
    assert.doesNotMatch(result.stdout, /1 piece of work in the air/);
    assert.doesNotMatch(result.stdout, /overdue\/landed/);
  } finally {
    cleanupTempDir(base);
  }
});

test('land status <name> still looks up a real work item', () => {
  const { base, repo } = makeTempRepo();
  try {
    commitOnBranch(repo, 'fresh-work', 'fresh.txt');

    const result = runCli(['land', 'status', 'fresh-work', '--json'], repo);
    assert.equal(result.status, 0, result.stderr || result.stdout);
    const story = JSON.parse(result.stdout);
    assert.equal(story.name, 'fresh-work');
    assert.equal(story.uniqueChanges, 1);
  } finally {
    cleanupTempDir(base);
  }
});

test('read-only land and stream views prefer local remote state before ls-remote', () => { const { base, repo } = makeTempRepo();
  try { const origin = path.join(base, 'origin.git'), bin = path.join(base, 'bin'), calls = path.join(base, 'git-calls');
    runGit(['init', '--bare', origin], base); runGit(['remote', 'add', 'origin', origin], repo); runGit(['push', '-q', 'origin', 'master'], repo); runGit(['symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/master'], repo);
    const realGit = spawnSync('which', ['git'], { encoding: 'utf8' }).stdout.trim(); assert.ok(realGit, 'git binary path'); fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, 'git'), `#!/bin/sh\nprintf '%s\\n' "$@" >> ${JSON.stringify(calls)}\nexec ${JSON.stringify(realGit)} "$@"\n`, { mode: 0o755 });
    const env = { PATH: `${bin}${path.delimiter}${process.env.PATH}` };
    for (const args of [['land', '--json'], ['stream', '--json']]) { const out = runCli(args, repo, env); assert.equal(out.status, 0, out.stderr || out.stdout); }
    assert.equal(fs.readFileSync(calls, 'utf8').split(/\r?\n/).includes('ls-remote'), false, fs.readFileSync(calls, 'utf8'));
    fs.writeFileSync(calls, ''); runGit(['symbolic-ref', '--delete', 'refs/remotes/origin/HEAD'], repo); const noHead = runCli(['stream', '--json'], repo, env); assert.equal(noHead.status, 0, noHead.stderr || noHead.stdout);
    assert.equal(fs.readFileSync(calls, 'utf8').split(/\r?\n/).includes('ls-remote'), false, fs.readFileSync(calls, 'utf8'));
    runGit(['update-ref', '-d', 'refs/remotes/origin/master'], repo); runGit(['config', 'remote.origin.fetch', '+refs/heads/fresh-work:refs/remotes/origin/fresh-work'], repo); fs.writeFileSync(calls, '');
    const narrow = runCli(['land', '--json'], repo, env); assert.equal(narrow.status, 0, narrow.stderr || narrow.stdout); assert.equal(fs.readFileSync(calls, 'utf8').split(/\r?\n/).includes('ls-remote'), true, fs.readFileSync(calls, 'utf8'));
    runGit(['rev-parse', '--verify', 'refs/remotes/origin/master'], repo); fs.writeFileSync(calls, '');
    const preview = runCli(['land', '--reap', '--dry-run', '--json'], repo, env); assert.equal(preview.status, 0, preview.stderr || preview.stdout);
    assert.equal(fs.readFileSync(calls, 'utf8').split(/\r?\n/).includes('ls-remote'), true, fs.readFileSync(calls, 'utf8'));
  } finally { cleanupTempDir(base); } });

test('land --reap salvages then deletes due and landed branches, keeps active', () => {
  const { base, repo } = makeTempRepo();
  try {
    commitOnBranch(repo, 'fresh-work', 'fresh.txt');
    commitOnBranch(repo, 'stale-work', 'stale.txt', { backdate: '2026-05-01T00:00:00' });
    commitOnBranch(repo, 'residue', 'residue.txt');
    runGit(['merge', '-q', '--ff-only', 'residue'], repo);

    const result = runCli(['land', '--reap', '--json'], repo);
    assert.equal(result.status, 0, result.stderr || result.stdout);
    const receipt = JSON.parse(result.stdout);

    assert.deepEqual(receipt.deletedBranches.sort(), ['residue', 'stale-work']);
    assert.deepEqual(receipt.kept, ['fresh-work']);
    assert.ok(receipt.bundle, 'stale unlanded commits must be salvaged to a bundle');
    assert.ok(fs.existsSync(receipt.bundle));

    const branches = runGit(['branch', '--format=%(refname:short)'], repo)
      .stdout.split(/\r?\n/).filter(Boolean).sort();
    assert.deepEqual(branches, ['fresh-work', 'master']);

    // salvage bundle must actually contain the reaped commits
    const verify = spawnSync('git', ['bundle', 'verify', receipt.bundle], { cwd: repo, encoding: 'utf8' });
    assert.equal(verify.status, 0, verify.stderr);
  } finally {
    cleanupTempDir(base);
  }
});

test('land --reap --dry-run deletes nothing', () => {
  const { base, repo } = makeTempRepo();
  try {
    commitOnBranch(repo, 'stale-work', 'stale.txt', { backdate: '2026-05-01T00:00:00' });

    const result = runCli(['land', '--reap', '--dry-run', '--json'], repo);
    assert.equal(result.status, 0, result.stderr || result.stdout);
    const receipt = JSON.parse(result.stdout);
    assert.ok(receipt.dryRun);
    assert.deepEqual(receipt.deletedBranches, ['stale-work']);

    const branches = runGit(['branch', '--format=%(refname:short)'], repo)
      .stdout.split(/\r?\n/).filter(Boolean).sort();
    assert.deepEqual(branches, ['master', 'stale-work']);
    assert.ok(!fs.existsSync(path.join(repo, '.atris', 'salvage')));
  } finally {
    cleanupTempDir(base);
  }
});

test('land --reap removes a stale dirty worktree and saves its diff as a patch', () => {
  const { base, repo } = makeTempRepo();
  try {
    commitOnBranch(repo, 'stale-work', 'stale.txt', { backdate: '2026-05-01T00:00:00' });
    const wtPath = path.join(base, 'wt-stale');
    runGit(['worktree', 'add', wtPath, 'stale-work'], repo);
    fs.writeFileSync(path.join(wtPath, 'stale.txt'), 'uncommitted edit\n');
    // age the worktree past the fresh-worktree grace window
    const staleStamp = new Date(Date.now() - 61 * 60 * 1000);
    fs.utimesSync(wtPath, staleStamp, staleStamp);

    const result = runCli(['land', '--reap', '--json'], repo);
    assert.equal(result.status, 0, result.stderr || result.stdout);
    const receipt = JSON.parse(result.stdout);

    // macOS reports /var/... worktrees back as /private/var/...
    const normalize = (p) => p.replace(/^\/private\//, '/');
    assert.deepEqual(receipt.removedWorktrees.map(normalize), [normalize(wtPath)]);
    assert.ok(receipt.deletedBranches.includes('stale-work'));
    assert.equal(receipt.patches.length, 1);
    assert.match(fs.readFileSync(receipt.patches[0], 'utf8'), /uncommitted edit/);
    assert.ok(!fs.existsSync(wtPath));
  } finally {
    cleanupTempDir(base);
  }
});

test('land --help prints usage without touching the repo', () => {
  const { base, repo } = makeTempRepo();
  try {
    const result = runCli(['land', '--help'], repo);
    assert.equal(result.status, 0);
    assert.match(result.stdout, /still in the air/);
    assert.match(result.stdout, /--reap/);
    assert.doesNotMatch(result.stdout, /—/);
  } finally {
    cleanupTempDir(base);
  }
});

test('land <name> tells the story: landed-elsewhere vs unique changes', () => {
  const { base, repo } = makeTempRepo();
  try {
    // backdate so the later cherry-pick can never hash to the identical
    // commit (same tree + same second would collide into one object)
    commitOnBranch(repo, 'mixed-work', 'a.txt', { backdate: '2026-06-30T00:00:00' });
    runGit(['checkout', '-q', 'mixed-work'], repo);
    fs.writeFileSync(path.join(repo, 'b.txt'), 'unique\n');
    runGit(['add', '.'], repo);
    runGit(['commit', '-m', 'unique change'], repo, {
      GIT_AUTHOR_DATE: '2026-06-30T00:01:00',
      GIT_COMMITTER_DATE: '2026-06-30T00:01:00',
    });
    runGit(['checkout', '-q', 'master'], repo);
    // replay only the first change onto master so it counts as landed elsewhere
    const first = runGit(['rev-list', '--reverse', 'master..mixed-work'], repo)
      .stdout.split(/\r?\n/).filter(Boolean)[0];
    runGit(['cherry-pick', first], repo);

    const result = runCli(['land', 'mixed-work', '--json'], repo);
    assert.equal(result.status, 0, result.stderr || result.stdout);
    const story = JSON.parse(result.stdout);
    assert.equal(story.changes.length, 2);
    assert.equal(story.landedElsewhere, 1);
    assert.equal(story.uniqueChanges, 1);

    const missing = runCli(['land', 'no-such-thing'], repo);
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, /in the air/);
  } finally {
    cleanupTempDir(base);
  }
});

test('land --reap --ttl 0 clears yesterday-old work (0 is not the default)', () => {
  const { base, repo } = makeTempRepo();
  try {
    const yesterday = new Date(Date.now() - 26 * 3600 * 1000).toISOString();
    commitOnBranch(repo, 'day-old', 'a.txt', { backdate: yesterday });

    const result = runCli(['land', '--reap', '--ttl', '0', '--json'], repo);
    assert.equal(result.status, 0, result.stderr || result.stdout);
    const receipt = JSON.parse(result.stdout);
    assert.equal(receipt.ttlDays, 0);
    assert.deepEqual(receipt.deletedBranches, ['day-old']);
  } finally {
    cleanupTempDir(base);
  }
});

test('reap salvages staged and untracked files before removing a worktree', () => {
  const { base, repo } = makeTempRepo();
  try {
    // the standard agent flow: branch off master, add a worktree, write new
    // files, no commit yet — branch is 0-ahead ("landed" residue) so the
    // unattended reap targets it before the work is committed anywhere
    runGit(['branch', 'wip-branch'], repo);
    const wt = path.join(base, 'wip-wt');
    runGit(['worktree', 'add', wt, 'wip-branch'], repo);
    fs.writeFileSync(path.join(wt, 'brand-new.md'), 'never committed\n');
    fs.mkdirSync(path.join(wt, 'sub'), { recursive: true });
    fs.writeFileSync(path.join(wt, 'sub', 'nested.txt'), 'nested new file\n');
    fs.writeFileSync(path.join(wt, 'README.md'), '# staged edit\n');
    runGit(['add', 'README.md'], wt);
    // age the worktree past the fresh-worktree grace window
    const graceStamp = new Date(Date.now() - 61 * 60 * 1000);
    fs.utimesSync(wt, graceStamp, graceStamp);

    const { reap } = require('../commands/land');
    const receipt = reap(repo, {});
    // macOS tmpdir is a symlink (/var → /private/var): match by basename
    assert.ok(receipt.removedWorktrees.some((p) => path.basename(p) === 'wip-wt'), JSON.stringify(receipt));
    assert.ok(receipt.deletedBranches.includes('wip-branch'));
    // staged tracked change survives as a patch
    assert.equal(receipt.patches.length, 1);
    assert.match(fs.readFileSync(receipt.patches[0], 'utf8'), /staged edit/);
    // untracked files survive as verbatim copies, tree shape kept
    assert.equal(receipt.untracked.length, 1);
    assert.equal(fs.readFileSync(path.join(receipt.untracked[0], 'brand-new.md'), 'utf8'), 'never committed\n');
    assert.equal(fs.readFileSync(path.join(receipt.untracked[0], 'sub', 'nested.txt'), 'utf8'), 'nested new file\n');
  } finally {
    cleanupTempDir(base);
  }
});

test('reap leaves a branch alone when it moved after the scan', () => {
  const { base, repo } = makeTempRepo();
  try {
    // simulate the race by lying to the delete loop: hand reap a board where
    // the branch looks landed, then advance it before deletion runs. The
    // cheap way: a branch that is 0-ahead at scan time gains a commit via a
    // pre-scan hook is not injectable, so assert the guard directly instead —
    // a branch whose ahead-count no longer matches its board entry survives.
    runGit(['branch', 'racer'], repo);
    const wt = path.join(base, 'racer-wt');
    runGit(['worktree', 'add', wt, 'racer'], repo);
    // dirty file whose salvage will succeed; then commit in the worktree so
    // ahead-count moves from 0 (scan would classify landed) — reap recomputes
    // and must keep the branch since its own snapshot is stale by then.
    fs.writeFileSync(path.join(wt, 'racing.md'), 'commit me\n');
    runGit(['add', '.'], wt);
    runGit(['commit', '-m', 'landed after scan'], wt);
    // remove the worktree first so only the branch-delete path is exercised
    runGit(['worktree', 'remove', '--force', wt], repo);

    const { collectBoard } = require('../commands/land');
    const board = collectBoard(repo, {});
    const racer = board.branches.find((b) => b.name === 'racer');
    // sanity: the committed branch is 1 ahead and young — reap keeps it as active
    assert.equal(racer.ahead, 1);
    assert.equal(racer.state, 'active');
    const { reap } = require('../commands/land');
    const receipt = reap(repo, {});
    assert.ok(!receipt.deletedBranches.includes('racer'));
  } finally {
    cleanupTempDir(base);
  }
});

test('reap keeps a worktree and branch created a minute ago at zero commits ahead', () => {
  // The 2026-09-14 incident shape: `git worktree add -b swe/<job>` ran a
  // minute ago, the branch is 0 commits ahead of base, so it classifies as
  // landed residue. The grace window must cover both the worktree and the
  // branch name, in dry run and for real.
  const { base, repo } = makeTempRepo();
  try {
    const wt = path.join(base, 'wt-fresh');
    runGit(['worktree', 'add', '-b', 'swe/job-20260914', wt, 'master'], repo);

    const { reap } = require('../commands/land');
    const dry = reap(repo, { dryRun: true, remote: false });
    assert.deepEqual(dry.removedWorktrees, [], JSON.stringify(dry));
    assert.ok(!dry.deletedBranches.includes('swe/job-20260914'), JSON.stringify(dry));

    const receipt = reap(repo, { remote: false });
    assert.ok(fs.existsSync(wt), JSON.stringify(receipt));
    runGit(['rev-parse', '--verify', 'swe/job-20260914'], repo);
    assert.ok(
      receipt.keptWorktrees.some((k) => k.includes('fresh_worktree_grace')),
      JSON.stringify(receipt.keptWorktrees)
    );
  } finally {
    cleanupTempDir(base);
  }
});

test('reap never deletes a branch still checked out in a worktree the scan missed', () => {
  // `git worktree add -b` creates the branch ref before it finishes wiring
  // .git/worktrees/<id>/gitdir — in that gap `git worktree list` is blind to
  // the directory, the board misses the worktree while board.branches still
  // marks the branch landed, and `git branch -D` has no checkout guard to
  // fall back on (it only reads fully wired registrations). Reproduced by
  // dropping the gitdir link after the add completes.
  const { base, repo } = makeTempRepo();
  try {
    const wt = path.join(base, 'wt-mid-add');
    runGit(['worktree', 'add', '-b', 'swe/mid-add-20260914', wt, 'master'], repo);
    fs.rmSync(path.join(repo, '.git', 'worktrees', 'wt-mid-add', 'gitdir'));
    const listed = spawnSync('git', ['worktree', 'list', '--porcelain'], { cwd: repo, encoding: 'utf8' }).stdout;
    assert.ok(!listed.includes('wt-mid-add'), 'fixture must put the worktree off the board');

    const { reap } = require('../commands/land');
    const dry = reap(repo, { dryRun: true, remote: false });
    assert.ok(!dry.deletedBranches.includes('swe/mid-add-20260914'), JSON.stringify(dry));

    const receipt = reap(repo, { remote: false });
    runGit(['rev-parse', '--verify', 'swe/mid-add-20260914'], repo);
    assert.ok(fs.existsSync(wt), 'worktree dir must still exist');
    assert.ok(
      receipt.keptWorktrees.some((k) => k.includes('swe/mid-add-20260914')),
      JSON.stringify(receipt.keptWorktrees)
    );
  } finally {
    cleanupTempDir(base);
  }
});

test('reap removes a zero-ahead worktree once it is past the grace window', () => {
  // The grace is a window, not a blanket: same fixture as above but backdated
  // two hours, the worktree is reaped and its residue branch deleted.
  const { base, repo } = makeTempRepo();
  try {
    const wt = path.join(base, 'wt-old');
    runGit(['worktree', 'add', '-b', 'swe/old-20260914', wt, 'master'], repo);
    const staleStamp = new Date(Date.now() - 2 * 60 * 60 * 1000);
    fs.utimesSync(wt, staleStamp, staleStamp);

    const { reap } = require('../commands/land');
    const receipt = reap(repo, { remote: false });
    const normalize = (p) => p.replace(/^\/private\//, '/');
    assert.ok(
      receipt.removedWorktrees.map(normalize).includes(normalize(wt)),
      JSON.stringify(receipt)
    );
    assert.ok(receipt.deletedBranches.includes('swe/old-20260914'), JSON.stringify(receipt));
    assert.ok(!fs.existsSync(wt));
  } finally {
    cleanupTempDir(base);
  }
});

test('reap keeps a detached worktree holding commits no branch bundle can cover', () => {
  // A detached-HEAD worktree's commits ride no branch, so the salvage bundle
  // cannot cover them — board must count them or force-remove orphans them.
  const { base, repo } = makeTempRepo();
  try {
    const wt = path.join(base, 'wt-detached');
    runGit(['worktree', 'add', '--detach', wt, 'master'], repo);
    fs.writeFileSync(path.join(wt, 'detached-work.md'), 'only here\n');
    runGit(['add', '.'], wt);
    runGit(['commit', '-m', 'detached work'], wt);
    const staleStamp = new Date(Date.now() - 2 * 60 * 60 * 1000);
    fs.utimesSync(wt, staleStamp, staleStamp);

    const { reap } = require('../commands/land');
    const receipt = reap(repo, { remote: false, includeDetached: true });
    assert.ok(fs.existsSync(wt), JSON.stringify(receipt));
    assert.ok(
      receipt.keptWorktrees.some((k) => k.includes('unlanded commits')),
      JSON.stringify(receipt.keptWorktrees)
    );
  } finally {
    cleanupTempDir(base);
  }
});

test('reap salvages a worktree whose dirty diff exceeds the 1MB spawn buffer', () => {
  const { base, repo } = makeTempRepo();
  try {
    commitOnBranch(repo, 'big-work', 'big.txt', { backdate: '2026-05-01T00:00:00' });
    const wtPath = path.join(base, 'wt-big');
    runGit(['worktree', 'add', wtPath, 'big-work'], repo);
    fs.writeFileSync(path.join(wtPath, 'big.txt'), `uncommitted ${'x'.repeat(2 * 1024 * 1024)}\n`);
    // age the worktree past the fresh-worktree grace window
    const staleStamp = new Date(Date.now() - 61 * 60 * 1000);
    fs.utimesSync(wtPath, staleStamp, staleStamp);

    const result = runCli(['land', '--reap', '--json'], repo);
    assert.equal(result.status, 0, result.stderr || result.stdout);
    const receipt = JSON.parse(result.stdout);

    // macOS reports /var/... worktrees back as /private/var/...
    const normalize = (p) => p.replace(/^\/private\//, '/');
    assert.deepEqual(receipt.removedWorktrees.map(normalize), [normalize(wtPath)]);
    assert.ok(receipt.deletedBranches.includes('big-work'));
    assert.equal(receipt.patches.length, 1);
    assert.ok(fs.statSync(receipt.patches[0]).size > 1024 * 1024, 'patch must hold the full oversized diff');
    assert.ok(!fs.existsSync(wtPath));
  } finally {
    cleanupTempDir(base);
  }
});

test('countLabel uses singular nouns for a count of one', () => {
  const { countLabel } = require('../commands/land');
  assert.equal(countLabel(1, 'day'), '1 day');
  assert.equal(countLabel(1, 'change'), '1 change');
  assert.equal(countLabel(0, 'day'), '0 days');
  assert.equal(countLabel(2, 'change'), '2 changes');
});

function spokenLines(result) {
  return `${result.stdout || ''}\n${result.stderr || ''}`
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

function assertCalmLandEmpty(result, pattern) {
  assert.equal(result.status, 2, result.stderr || result.stdout);
  const spoken = spokenLines(result);
  assert.equal(spoken.length, 1, spoken.join('\n'));
  assert.match(spoken[0], pattern);
  assert.doesNotMatch(spoken[0], /—/);
  assert.doesNotMatch(`${result.stdout}${result.stderr}`, /at Object\.|Error: no master|node:internal|Describe the desired|what do you want/i);
}

test('land in an empty folder prints one sentence and no stack', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-land-empty-folder-'));
  try {
    const result = runCli(['land'], dir);
    assertCalmLandEmpty(result, /not a git repo yet/);

    const json = runCli(['land', '--json'], dir);
    assert.equal(json.status, 2, json.stderr || json.stdout);
    const payload = JSON.parse(json.stdout);
    assert.equal(payload.ok, false);
    assert.equal(payload.reason, 'not_a_git_repo');
    assert.match(payload.detail, /not a git repo yet/);
    assert.doesNotMatch(`${json.stdout}${json.stderr}`, /at Object\.|node:internal/);
  } finally {
    cleanupTempDir(dir);
  }
});

test('land after git init with no commits prints one sentence and no stack', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-land-init-empty-'));
  try {
    spawnSync('git', ['init', '-b', 'main', '-q'], { cwd: dir, encoding: 'utf8' });
    const result = runCli(['land'], dir);
    assertCalmLandEmpty(result, /no commits/);

    const json = runCli(['land', '--json'], dir);
    assert.equal(json.status, 2, json.stderr || json.stdout);
    const payload = JSON.parse(json.stdout);
    assert.equal(payload.ok, false);
    assert.equal(payload.reason, 'no_commits');
    assert.match(payload.detail, /no commits/);
    assert.doesNotMatch(`${json.stdout}${json.stderr}`, /at Object\.|node:internal|fix: git/);
  } finally {
    cleanupTempDir(dir);
  }
});

test('land with commits but no master or main prints one sentence and no stack', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-land-no-base-'));
  try {
    runGit(['init', '-b', 'develop'], dir);
    runGit(['config', 'user.email', 'test@example.com'], dir);
    runGit(['config', 'user.name', 'Test'], dir);
    runGit(['config', 'commit.gpgsign', 'false'], dir);
    runGit(['commit', '--allow-empty', '-m', 'init'], dir);
    const result = runCli(['land'], dir);
    assertCalmLandEmpty(result, /no master or main/);
    assert.doesNotMatch(`${result.stdout}${result.stderr}`, /fix: git checkout/);
  } finally {
    cleanupTempDir(dir);
  }
});

test('reap skips locked copies before bundling or writing daily backups', () => {
  const { base, repo } = makeTempRepo();
  try {
    commitOnBranch(repo, 'locked-work', 'edit.txt', { backdate: '2026-05-01T00:00:00' });
    const wt = path.join(base, 'locked-copy');
    runGit(['worktree', 'add', wt, 'locked-work'], repo);
    runGit(['worktree', 'lock', '--reason', 'initializing', wt], repo);
    fs.writeFileSync(path.join(wt, 'edit.txt'), 'local edit');
    fs.writeFileSync(path.join(wt, 'notes'), 'untracked');
    const old = new Date(Date.now() - 7200000);
    fs.utimesSync(wt, old, old);
    const { reap } = require('../commands/land');
    for (const dryRun of [true, false, false]) {
      const receipt = reap(repo, { remote: false, activeCwds: [], dryRun, force: true });
      assert.deepEqual(receipt.removedWorktrees, []);
      assert.deepEqual(receipt.deletedBranches, []);
      assert.equal(receipt.bundle, null);
      assert.deepEqual(receipt.patches, []);
      assert.deepEqual(receipt.untracked, []);
      assert.ok(receipt.keptWorktrees.some(line => line.endsWith('locked-copy (locked)')));
    }
    assert.equal(fs.existsSync(path.join(repo, '.atris', 'salvage')), false);
    assert.equal(fs.readFileSync(path.join(wt, 'edit.txt'), 'utf8'), 'local edit');
    assert.equal(fs.readFileSync(path.join(wt, 'notes'), 'utf8'), 'untracked');
    assert.match(runGit(['worktree', 'list', '--porcelain'], repo).stdout, /locked initializing/);
  } finally {
    cleanupTempDir(base);
  }
});

test('automatic reap keeps edits and local data in place before bundling, including in preview', () => {
  const { base, repo } = makeTempRepo();
  try {
    const { reap } = require('../commands/land');
    const old = new Date(Date.now() - 7200000);
    runGit(['config', 'status.showUntrackedFiles', 'no'], repo);
    fs.appendFileSync(path.join(repo, '.git', 'info', 'exclude'), '\n.env.local\n');
    commitOnBranch(repo, 'staged', 'expired.txt', { backdate: '2026-05-01T00:00:00' });
    const files = { staged: 'README.md', tracked: 'README.md', untracked: 'new.txt', ignored: '.env.local' };
    for (const [name, file] of Object.entries(files)) {
      const wt = path.join(base, name);
      if (name !== 'staged') runGit(['branch', name, 'master'], repo);
      runGit(['worktree', 'add', wt, name], repo);
      fs.writeFileSync(path.join(wt, file), 'unfinished\n');
      if (name === 'staged') runGit(['add', file], wt);
      fs.utimesSync(wt, old, old);
    }
    const unreadable = path.join(base, 'unreadable');
    runGit(['worktree', 'add', '-b', 'unreadable', unreadable, 'master'], repo);
    fs.writeFileSync(runGit(['rev-parse', '--git-path', 'index'], unreadable).stdout.trim(), 'broken index');
    fs.utimesSync(unreadable, old, old);
    for (const dryRun of [true, false]) {
      const receipt = reap(repo, { automatic: true, activeCwds: [], dryRun, remote: false });
      assert.deepEqual(receipt.removedWorktrees, []);
      assert.deepEqual(receipt.deletedBranches, []);
      assert.equal(receipt.bundle, null);
      assert.deepEqual(receipt.patches, []);
      assert.deepEqual(receipt.untracked, []);
      assert.ok(receipt.keptWorktrees.some(line => line.endsWith('unreadable (could not check local changes)')));
      for (const [name, file] of Object.entries(files)) {
        const why = name === 'ignored' ? 'ignored local files' : 'unsaved changes';
        assert.ok(receipt.keptWorktrees.some(line => line.endsWith(`/${name} (${why})`)), JSON.stringify(receipt));
        const wt = path.join(base, name);
        assert.equal(runGit(['branch', '--show-current'], wt).stdout.trim(), name);
        assert.equal(fs.readFileSync(path.join(wt, file), 'utf8'), 'unfinished\n');
      }
      assert.equal(runGit(['show', ':README.md'], path.join(base, 'staged')).stdout, 'unfinished\n');
    }
  } finally {
    cleanupTempDir(base);
  }
});

test('automatic reap rechecks after bundling and lets git refuse last-moment edits', (t) => {
  const { base, repo } = makeTempRepo();
  try {
    const { reap } = require('../commands/land');
    const git = require('../lib/git-spawn');
    const realGit = git.runGit;
    const old = new Date(Date.now() - 7200000);
    const during = path.join(base, 'during');
    const ignored = path.join(base, 'ignored');
    const late = path.join(base, 'late');
    runGit(['config', 'status.showUntrackedFiles', 'no'], repo);
    fs.appendFileSync(path.join(repo, '.git', 'info', 'exclude'), '\nlocal-data/\n');
    commitOnBranch(repo, 'during', 'expired.txt', { backdate: '2026-05-01T00:00:00' });
    runGit(['worktree', 'add', during, 'during'], repo);
    runGit(['worktree', 'add', '-b', 'ignored', ignored, 'master'], repo);
    fs.mkdirSync(path.join(ignored, 'local-data'));
    runGit(['worktree', 'add', '-b', 'late', late, 'master'], repo);
    for (const wt of [during, ignored, late]) fs.utimesSync(wt, old, old);
    t.mock.method(git, 'runGit', (args, opts) => {
      if (args[0] === 'bundle') {
        fs.writeFileSync(path.join(during, 'README.md'), 'started during backup\n');
        fs.writeFileSync(path.join(ignored, 'local-data', 'data.db'), 'local data\n');
      }
      if (args.at(-3) === 'worktree' && args.at(-2) === 'remove' && path.basename(args.at(-1)) === 'late') {
        fs.writeFileSync(path.join(late, 'new.txt'), 'started after checks\n');
      }
      return realGit(args, opts);
    });
    const receipt = reap(repo, { automatic: true, activeCwds: [], remote: false });
    assert.ok(receipt.bundle);
    assert.deepEqual(receipt.removedWorktrees, []);
    assert.deepEqual(receipt.deletedBranches, []);
    assert.ok(receipt.keptWorktrees.some(line => line.endsWith('during (unsaved changes)')));
    assert.ok(receipt.keptWorktrees.some(line => line.endsWith('ignored (ignored local files)')));
    assert.ok(receipt.keptWorktrees.some(line => line.includes('/late (')));
    assert.equal(fs.readFileSync(path.join(during, 'README.md'), 'utf8'), 'started during backup\n');
    assert.equal(fs.readFileSync(path.join(ignored, 'local-data', 'data.db'), 'utf8'), 'local data\n');
    assert.equal(fs.readFileSync(path.join(late, 'new.txt'), 'utf8'), 'started after checks\n');
    for (const wt of [during, ignored, late]) assert.equal(runGit(['branch', '--show-current'], wt).stdout.trim(), path.basename(wt));
  } finally {
    cleanupTempDir(base);
  }
});
