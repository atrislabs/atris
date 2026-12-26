'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { probeVerifierCanFail, absolutePathIn } = require('../lib/falsifier-probe');

const cliPath = path.join(__dirname, '..', 'bin', 'atris.js');

test('a check that passes with none of the work present is caught', () => {
  for (const cmd of ['true', 'echo done', 'exit 0', 'test 1 -eq 1']) {
    const probe = probeVerifierCanFail({ command: cmd });
    assert.equal(probe.probed, true, cmd);
    assert.equal(probe.canFail, false, cmd);
    assert.match(probe.reason, /passes in an empty directory/);
  }
});

test('a check anchored to the codebase fails without it, which is the point', () => {
  for (const cmd of ['node --test test/falsifier-probe.test.js', 'npm run test:nothing', 'test -f package.json']) {
    const probe = probeVerifierCanFail({ command: cmd });
    assert.equal(probe.probed, true, cmd);
    assert.equal(probe.canFail, true, cmd);
    assert.notEqual(probe.exit, 0, cmd);
  }
});

test('an absolute path is reported as unprobeable instead of getting a false verdict', () => {
  const probe = probeVerifierCanFail({ command: 'cd /Users/someone/repo && npm test' });
  assert.equal(probe.probed, false);
  assert.equal(probe.canFail, null);
  assert.match(probe.reason, /absolute path/);
  assert.equal(absolutePathIn('cd /Users/someone/repo && npm test'), '/Users/someone/repo');
  assert.equal(absolutePathIn('npm test'), '');
});

test('the probe leaves no directory behind, on either verdict', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'probe-parent-'));
  try {
    probeVerifierCanFail({ command: 'true', tmpRoot });
    probeVerifierCanFail({ command: 'exit 3', tmpRoot });
    assert.deepEqual(fs.readdirSync(tmpRoot), []);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('a command that cannot start is reported, not counted as a verdict', () => {
  const probe = probeVerifierCanFail({
    command: 'npm test',
    runner: () => ({ error: new Error('spawn ENOENT') }),
  });
  assert.equal(probe.probed, false);
  assert.equal(probe.canFail, null);
  assert.match(probe.reason, /could not start/);
});

test('task ready refuses a verifier that cannot fail, and takes the same work with a real one', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-falsify-cli-'));
  fs.mkdirSync(path.join(dir, 'atris'), { recursive: true });
  try {
    const env = {
      ...process.env,
      ATRIS_SKIP_UPDATE_CHECK: '1',
      ATRIS_TASKS_DB: path.join(dir, 'tasks.db'),
      ATRIS_AGENT_ID: 'tester',
    };
    const run = (args) => spawnSync(process.execPath, [cliPath, ...args], { cwd: dir, encoding: 'utf8', env });
    spawnSync('git', ['init', '-q'], { cwd: dir });
    fs.writeFileSync(path.join(dir, 'package.json'), '{"name":"probe-fixture","version":"1.0.0"}\n');
    fs.writeFileSync(path.join(dir, 'ok.js'), 'module.exports = 1;\n');

    const added = run(['task', 'add', 'prove the checker refuses a check that cannot fail', '--json']);
    assert.equal(added.status, 0, added.stderr || added.stdout);
    const ref = JSON.parse(added.stdout).task.display_id;
    assert.equal(run(['task', 'claim', ref, '--as', 'tester']).status, 0);

    const landing = 'Someone can trust that a signed-off check would have caught a mistake.';
    const result = 'Someone reviewing finished work can trust the check behind it would have failed if the work were wrong, so the record means something.';

    const fake = run(['task', 'ready', ref, '--verify', 'true', '--landing', landing, '--result', result, '--as', 'tester']);
    assert.equal(fake.status, 1, fake.stdout);
    assert.match(fake.stderr, /this check cannot fail/);

    const handIn = ['task', 'ready', ref, '--verify', 'node --check ok.js', '--landing', landing, '--result', result, '--as', 'tester'];
    const withPr = run([...handIn, '--pr-number', '33']);
    assert.equal(withPr.status, 1);
    assert.match(withPr.stderr, /cannot confirm the checkout/);
    const real = run(handIn);
    assert.equal(real.status, 0, real.stderr || real.stdout);
    const task = JSON.parse(run(['task', 'show', ref, '--json']).stdout);
    assert.equal(task.status, 'review');
    assert.equal(task.metadata.work_commit, undefined);
    assert.equal(require('../lib/auto-accept-certified').openPullRequestRefusal(task, ref)?.reason, 'uncommitted_handoff');

    const weak = run(['task', 'add', 'refuse a bare file-exists verifier', '--json']);
    assert.equal(weak.status, 0, weak.stderr || weak.stdout);
    const weakRef = JSON.parse(weak.stdout).task.display_id;
    assert.equal(run(['task', 'claim', weakRef, '--as', 'tester']).status, 0);
    const fileOnly = run(['task', 'ready', weakRef, '--verify', 'test -f package.json', '--landing', landing, '--result', result, '--as', 'tester']);
    assert.equal(fileOnly.status, 1, fileOnly.stdout);
    assert.match(fileOnly.stderr, /weak verifier|file-exists/i);

    // Same files and no HEAD, but this repository already has history.
    const git = (...args) => assert.equal(spawnSync('git', args, { cwd: dir }).status, 0);
    git('-c', 'user.name=Tester', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false',
      'commit', '-qm', 'first', '--allow-empty');
    git('switch', '--orphan', 'other');
    const orphan = run(handIn.map(value => value === ref ? weakRef : value));
    assert.equal(orphan.status, 1);
    assert.match(orphan.stderr, /cannot confirm the checkout/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('claim never hands back a saved check that ready refuses', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-claim-check-'));
  try {
    fs.mkdirSync(path.join(dir, 'atris'));
    fs.mkdirSync(path.join(dir, 'results'));
    fs.writeFileSync(path.join(dir, 'results', 'a.md'), 'finding: groups win\n');
    const env = { ...process.env, ATRIS_SKIP_UPDATE_CHECK: '1', ATRIS_TASKS_DB: path.join(dir, 'tasks.db'), ATRIS_AGENT_ID: 'tester' };
    const run = (args) => spawnSync(process.execPath, [cliPath, ...args], { cwd: dir, encoding: 'utf8', env });
    spawnSync('git', ['init', '-q'], { cwd: dir });
    const suggested = (check, title) => {
      const added = JSON.parse(run(['task', 'add', title, '--verify', check, '--json']).stdout);
      const claim = run(['task', 'claim', added.task.display_id, '--as', 'tester']);
      assert.equal(claim.status, 0, claim.stderr);
      return { ref: added.task.display_id, warning: added.check_warning, out: claim.stdout, check: claim.stdout.match(/--verify "([^"]+)"/)[1] };
    };
    const ready = (ref, check) => run(['task', 'ready', ref, '--verify', check, '--as', 'tester',
      '--result', 'Someone can compare setup A with the others, so the team can pick one.']);

    const weak = suggested('test -s results/a.md', 'write what setup A found so the team can compare');
    assert.match(weak.warning, /refused at hand-in/);
    assert.match(weak.out, /refused at hand-in/);
    assert.equal(weak.check, "grep -q '<words the finished work must contain>' results/a.md");
    // Copied without filling it in, it proves nothing and does not pass.
    assert.equal(ready(weak.ref, weak.check).status, 1);
    const filled = ready(weak.ref, weak.check.replace(/<.*>/, 'groups win'));
    assert.equal(filled.status, 0, filled.stderr);

    const two = suggested('test -f results/a.md && test -f results/b.md', 'write what setups A and B found so the team can compare');
    assert.doesNotMatch(two.check, /test -f/);

    const good = suggested("grep -q 'groups win' results/a.md", 'write what setup C found so the team can compare');
    assert.equal(good.warning, null);
    assert.equal(good.check, "grep -q 'groups win' results/a.md");
    assert.doesNotMatch(good.out, /refused/);

    // A check that hides its own failure loses the part that hides it.
    for (const [n, saved] of ["grep -q 'groups win' results/a.md || true", "grep -q 'groups win' results/a.md; echo done", 'grep -q groups results/a.md && git diff --exit-code || true'].entries()) {
      const hidden = suggested(saved, `write finding ${n} so the team can compare`);
      assert.match(hidden.warning, /passes even when the work is missing/);
      assert.equal(ready(hidden.ref, saved).status, 1);
      assert.equal(ready(hidden.ref, hidden.check).status, 0);
    }
    for (const check of ['set -e; grep -q win a; echo ok', 'grep -q bad a && exit 1; echo ok', "grep -q '|| true' a", 'grep -q win a # || true', 'set -o errexit; grep -q win a; echo ok']) assert.equal(require('../lib/verifier-quality').strongerCheck(check), null);

    // The printed command is pasted into a shell: quotes and $ in the check arrive as they were saved.
    const check = 'grep -q "groups win" results/a.md && test "$(wc -l < results/a.md)" -eq 1 && echo \'fine\'';
    const ref = JSON.parse(run(['task', 'add', 'write what setup D found so the team can compare', '--verify', check, '--json']).stdout).task.display_id;
    const line = run(['task', 'claim', ref, '--as', 'tester']).stdout.match(/then run: (atris task ready .*)$/m)[1];
    const seen = spawnSync('bash', ['-c', `atris() { printf '%s\\n' "$@"; }; ${line}`], { cwd: dir, encoding: 'utf8' });
    assert.equal(seen.stdout.split('\n')[4], check);

    // Filing the job again keeps the first check, and says so.
    const refile = (title, saved) => JSON.parse(run(['task', 'add', title, '--verify', saved, '--json']).stdout).check_not_saved;
    refile('write it once so the team can compare', check);
    assert.equal(refile('write it once so the team can compare', check), null);
    assert.match(refile('write it once so the team can compare', 'node --test || true'), /was not saved.*its check is still: grep.*hand in with: atris.*--verify "node --test"/);

    const folder = JSON.parse(run(['task', 'add', 'make the results folder so the team can compare', '--verify', 'test -e results', '--json']).stdout).task.display_id;
    const json = JSON.parse(run(['task', 'claim', folder, '--as', 'tester', '--json']).stdout);
    assert.match(json.check_warning, /a check that reads or runs the work/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a signal or missing exit status is inconclusive, not evidence against missing work', () => {
  for (const result of [{status: null, signal: 'SIGTERM'}, {}, {status: 127}, {status: 126}]) {
    const probe = probeVerifierCanFail({command: 'npm test', runner: () => result});
    assert.equal(probe.probed, false);
    assert.equal(probe.canFail, null);
  }
});
