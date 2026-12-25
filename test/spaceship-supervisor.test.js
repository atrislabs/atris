'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');

const SCRIPT = path.join(__dirname, '..', 'scripts', 'spaceship.sh');

test('spaceship runs without email and says where updates go when none is set up', () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'spaceship-backend-'));
  try {
    const result = spawnSync('bash', [SCRIPT, '--repo', repo, '--hours', '0'], {
      encoding: 'utf8',
      env: {
        ...process.env,
        ATRIS_BACKEND_ROOT: '',
        ATRIS_BACKEND_DIR: '',
        SPACESHIP_BACKEND: '',
        SPACESHIP_EMAIL_CMD: '',
      },
    });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /no email is set up, so updates go to .*run\.log/);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('spaceship runs the default email helper from a path with spaces', () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'spaceship-email-'));
  const backend = path.join(repo, 'backend with spaces');
  const python = path.join(backend, 'venv', 'bin', 'python');
  const script = path.join(backend, 'backend', 'scripts', 'spaceship_update.py');
  const calls = path.join(repo, 'email-calls.txt');
  try {
    fs.mkdirSync(path.dirname(python), { recursive: true });
    fs.mkdirSync(path.dirname(script), { recursive: true });
    fs.writeFileSync(python, `#!/bin/sh\nprintf '%s\\n' "$1" >> "${calls}"\ncat >/dev/null\n`);
    fs.chmodSync(python, 0o755);
    fs.writeFileSync(script, '');
    const result = spawnSync('bash', [SCRIPT, '--repo', repo, '--hours', '0'], {
      encoding: 'utf8',
      env: { ...process.env, ATRIS_BACKEND_ROOT: '', SPACESHIP_BACKEND: backend, SPACESHIP_EMAIL_CMD: '' },
    });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /EMAIL sent/);
    assert.deepEqual(fs.readFileSync(calls, 'utf8').trim().split('\n'), [script, script]);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

// The supervisor's whole reason to exist: it must NOT die on a bad tick the way
// the bare `atris autopilot --duration` loop does, and every meaningful state
// change must surface (here, to the log instead of email, via --no-email).
// We drive it with a stub tick that ships once, idles, then halts twice, then
// idles — and assert it survives and classifies each outcome.
test('spaceship supervisor survives halts and classifies outcomes', () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'spaceship-test-'));
  try {
    // a real git repo so SHIPPED (HEAD moved) detection works
    const git = (args) => execFileSync('git', args, { cwd: repo, stdio: 'pipe' });
    git(['init', '-q']);
    git(['config', 'user.email', 't@t.com']);
    git(['config', 'user.name', 't']);
    fs.writeFileSync(path.join(repo, 'seed.txt'), 'seed');
    git(['add', '-A']);
    git(['commit', '-qm', 'seed']);

    const counter = path.join(repo, '.tick_count');
    const stub = path.join(repo, 'stub_tick.sh');
    // ship -> idle -> halt -> halt -> idle...
    fs.writeFileSync(stub, [
      '#!/usr/bin/env bash',
      `C="${counter}"`,
      'n=$(( $(cat "$C" 2>/dev/null || echo 0) + 1 )); echo "$n" > "$C"',
      `cd "${repo}"`,
      'case "$n" in',
      '  1) echo "built and reviewed the task"; echo x > "f$n.txt"; git add -A; git commit -qm "ship feature $n"; exit 0;;',
      '  2) echo "I found no work this tick. clean."; exit 0;;',
      '  3) echo "I halted: judge corruption"; exit 1;;',
      '  4) echo "verify failed"; exit 1;;',
      '  *) echo "nothing to do, clean"; exit 0;;',
      'esac',
    ].join('\n'));
    fs.chmodSync(stub, 0o755);

    // Seven ticks by count, not by clock. A ten second budget fit seven ticks
    // on a quiet machine and six on a busy CI runner (2026-11-15), so the third
    // idle tick never ran and the idle alert never fired.
    const out = execFileSync('bash', [
      SCRIPT,
      '--repo', repo,
      '--hours', '1',
      '--max-ticks', '7',
      '--interval', '0',
      '--tick-timeout', '20',
      '--idle-alert', '3',
      '--halt-alert', '2',
      '--tick-cmd', stub,
      '--no-email',
    ], { encoding: 'utf8', timeout: 60000 });
    assert.match(out, /^RESULT shipped=1 halted=2 idle=4 ticks=7$/m, 'seven ticks: ship, idle, halt, halt, idle, idle, idle');

    // 1. it shipped the one real commit
    assert.match(out, /tick 1 SHIPPED/, 'should detect the committed tick as shipped');

    // 2. it SURVIVED both halts — it does not exit on the first one, so a later
    //    idle tick and the final summary must appear after the halts.
    assert.match(out, /tick 3 HALTED/, 'tick 3 should be classified halted');
    assert.match(out, /tick 4 HALTED/, 'tick 4 should be classified halted');
    assert.match(out, /spaceship done/, 'must reach the final summary despite halts (did not die)');

    // 3. it alerts after the halt streak hits the threshold (2)
    assert.match(out, /ticks halted in a row/, 'should fire the halt-streak alert');

    // 4. it alerts after the idle streak hits the threshold (3) — exactly once
    const idleAlerts = (out.match(/backlog looks empty/g) || []).length;
    assert.ok(idleAlerts >= 1, 'should fire the idle-streak alert at least once');
    assert.ok(idleAlerts <= 1, 'idle-streak alert must not duplicate every idle tick');

    // 5. a run-log was written for durable forensics
    const log = path.join(repo, 'atris', '.spaceship', 'run.log');
    assert.ok(fs.existsSync(log), 'run.log should exist');
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('spaceship stops at the tick cap and refuses a cap that is not a whole number', () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'spaceship-cap-'));
  try {
    execFileSync('git', ['init', '-q'], { cwd: repo, stdio: 'pipe' });
    const run = (cap) => spawnSync('bash', [SCRIPT, '--repo', repo, '--hours', '1', '--max-ticks', cap, '--interval', '0', '--tick-cmd', 'true', '--no-email'], { encoding: 'utf8', timeout: 60000 });
    const capped = run('3');
    assert.equal(capped.status, 0, capped.stderr);
    assert.match(capped.stdout, /tick cap reached after 3 ticks/);
    assert.match(capped.stdout, /^RESULT shipped=0 halted=0 idle=3 ticks=3$/m);
    const bad = run('three');
    assert.equal(bad.status, 2);
    assert.equal(bad.stderr.trim(), '--max-ticks needs a whole number');
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

// Tonight's real failure: the live pulse loop committed inside a linked worktree
// on its own branch, so the checked-out HEAD of the main repo never moved. A
// supervisor that only watches `HEAD` would report that productive night as
// "idle — backlog looks empty," which is the exact lie the spaceship exists to
// prevent. A tick that lands a commit anywhere in the repo's object store (any
// branch / any worktree) must count as SHIPPED, not idle.
test('spaceship counts a commit on another branch/worktree as shipped, not idle', () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'spaceship-wt-'));
  try {
    const git = (args) => execFileSync('git', args, { cwd: repo, stdio: 'pipe' });
    git(['init', '-q']);
    git(['config', 'user.email', 't@t.com']);
    git(['config', 'user.name', 't']);
    fs.writeFileSync(path.join(repo, 'seed.txt'), 'seed');
    git(['add', '-A']);
    git(['commit', '-qm', 'seed']);

    const counter = path.join(repo, '.tick_count');
    const stub = path.join(repo, 'stub_tick.sh');
    // Tick 1 commits on a SIDE branch and returns to the original branch, so the
    // checked-out HEAD is unchanged but a new commit exists in the object store —
    // exactly what a worktree-resident loop looks like from the main repo. Other
    // ticks are clean no-ops.
    fs.writeFileSync(stub, [
      '#!/usr/bin/env bash',
      `C="${counter}"`,
      'n=$(( $(cat "$C" 2>/dev/null || echo 0) + 1 )); echo "$n" > "$C"',
      `cd "${repo}"`,
      'case "$n" in',
      '  1) orig=$(git rev-parse --abbrev-ref HEAD);',
      '     git checkout -q -b sidelane;',
      // add ONLY w.txt — never -A — so the harness files (.tick_count, the stub
      // itself) stay untracked and survive the checkout back to the orig branch.
      '     echo work > w.txt; git add w.txt; git commit -qm "worktree-style ship";',
      '     git checkout -q "$orig";',
      '     echo "committed on a side lane"; exit 0;;',
      '  *) echo "nothing to do, clean"; exit 0;;',
      'esac',
    ].join('\n'));
    fs.chmodSync(stub, 0o755);

    const out = execFileSync('bash', [
      SCRIPT,
      '--repo', repo,
      '--hours', '1',
      '--max-ticks', '2',
      '--interval', '0',
      '--tick-timeout', '20',
      '--idle-alert', '2',
      '--halt-alert', '2',
      '--tick-cmd', stub,
      '--no-email',
    ], { encoding: 'utf8', timeout: 60000 });

    // The fix: a commit anywhere in the object store is SHIPPED.
    assert.match(out, /tick 1 SHIPPED/,
      'a commit on another branch/worktree must be detected as shipped');
    // And it must NOT be miscounted as idle (the lie we are preventing).
    assert.doesNotMatch(out, /tick 1 IDLE/, 'the committing tick must not be classified idle');
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});
