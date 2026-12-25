const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const repoRoot = path.resolve(__dirname, '..');
const cliPath = path.join(repoRoot, 'bin', 'atris.js');

// Spawn the CLI from a temp dir, never the repo root: a repo-root cwd makes
// the CLI mutate the checkout's own .atris/state during the suite (CLI-1241).
const scratchCwd = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-help-test-'));
test.after(() => fs.rmSync(scratchCwd, { recursive: true, force: true }));

function runCli(args) {
  const result = spawnSync(process.execPath, [cliPath, ...args], {
    cwd: scratchCwd,
    encoding: 'utf8',
    timeout: 20000,
    env: { ...process.env, ATRIS_SKIP_UPDATE_CHECK: '1' },
  });
  if (result.error) throw result.error;
  return result;
}

test('main help is short; help --all opens first-minute then the catalog', () => {
  const mainHelp = runCli(['help']);
  assert.equal(mainHelp.status, 0, mainHelp.stderr);
  const shortLines = mainHelp.stdout.split(/\r?\n/).filter((line) => line.trim()).length;
  assert.ok(shortLines <= 16, `default help should fit one screen, got ${shortLines} non-empty lines`);
  assert.match(mainHelp.stdout, /atris: say what you want\. see what is already done\. get one next step\./);
  assert.match(mainHelp.stdout, /atris later "/);
  assert.match(mainHelp.stdout, /atris do\b/);
  assert.match(mainHelp.stdout, /plan .*work/);
  assert.match(mainHelp.stdout, /atris spaceship/);
  assert.match(mainHelp.stdout, /atris autopilot/);
  assert.match(mainHelp.stdout, /atris mission/);
  assert.match(mainHelp.stdout, /the current goal/);
  assert.match(mainHelp.stdout, /^ {2}atris gm +run your team like a sports front office$/m);
  assert.match(runCli(['help', 'all']).stdout, /^ {2}atris gm +run your team like a sports front office$/m);
  assert.match(mainHelp.stdout, /help --all/);
  assert.doesNotMatch(mainHelp.stdout, /Golden path:/);
  assert.doesNotMatch(mainHelp.stdout, /task claim|task ready|--proof|MAP, tasks, journal/);
  assert.doesNotMatch(mainHelp.stdout, /\u2014/);
  assert.doesNotMatch(mainHelp.stdout, /atris task delegate "fix the login bug"/);
  assert.doesNotMatch(mainHelp.stdout, /atris ask |atris stop |atris ready /);

  const dashHelp = runCli(['--help']);
  assert.equal(dashHelp.status, 0, dashHelp.stderr);
  assert.equal(dashHelp.stdout, mainHelp.stdout);

  const allHelp = runCli(['help', '--all']);
  assert.equal(allHelp.status, 0, allHelp.stderr);
  assert.match(allHelp.stdout, /^atris: say what you want\. see what is already done\. get one next step\./);
  assert.match(allHelp.stdout, /atris later "/);
  assert.match(allHelp.stdout, /atris do\b/);
  assert.match(allHelp.stdout, /atris spaceship/);
  assert.match(allHelp.stdout, /atris autopilot/);
  assert.match(allHelp.stdout, /atris mission/);
  assert.match(allHelp.stdout, /atris recap/);
  assert.match(allHelp.stdout, /^ {2}gm {9}- Play your team as a front office: ratings, stuck jobs, league, replay, phone, walk$/m);
  assert.match(allHelp.stdout, /atris review/);
  assert.match(allHelp.stdout, /atris stop\b/);
  assert.match(allHelp.stdout, /plan .*work/);
  assert.doesNotMatch(allHelp.stdout, /━/);
  assert.doesNotMatch(allHelp.stdout, /shows you proof/);
  assert.doesNotMatch(allHelp.stdout, /Quick start:/);
  assert.doesNotMatch(allHelp.stdout, /load context \(MAP, tasks, journal\)/);
  const allTop = allHelp.stdout.split(/\r?\n/).slice(0, 12).join('\n');
  assert.doesNotMatch(allTop, /task claim|task ready|--proof|Golden path:/);
  assert.match(allHelp.stdout, /golden path \(one tick, by cron or by hand\):/);
  assert.match(allHelp.stdout, /atris task delegate "fix the login bug" --to <member>/);
  assert.match(allHelp.stdout, /atris autoland tick   # second check runs, task lands/);
  assert.doesNotMatch(allHelp.stdout, /atris ask "what you want"/);
  assert.doesNotMatch(allHelp.stdout, /atris stop\s+Stop the current mission/);
  assert.doesNotMatch(allHelp.stdout, /atris ready --json\s+Show which mission features are ready/);
  assert.ok(allHelp.stdout.split(/\r?\n/).length > mainHelp.stdout.split(/\r?\n/).length);

  const taskHelp = runCli(['task', 'help']);
  assert.equal(taskHelp.status, 0, taskHelp.stderr);
  assert.match(taskHelp.stdout, /golden path \(one tick, by cron or by hand\):/);
  assert.match(taskHelp.stdout, /atris task ready <id> --verify/);
  assert.match(taskHelp.stdout, /atris autoland tick   # second check runs, task lands/);
});

test('asking for help on any command shows its page and changes nothing', () => {
  for (const args of [['app', 'init', '--help'], ['wish', 'grant', '--help'], ['help', 'card'], ['card', '-h'], ['help', 'app', 'init'], ['boot', '-h'], ['mcp', '--help']]) {
    const result = runCli(args);
    assert.equal(result.status, 0, `${args.join(' ')}: ${result.stderr}`);
    assert.match(result.stdout, new RegExp(`atris ${args[0] === 'help' ? args[1] : args[0]}`), args.join(' '));
    assert.deepEqual(fs.readdirSync(scratchCwd), [], args.join(' '));
  }
  const typo = runCli(['help', 'staus']);
  assert.equal(typo.status, 2);
  assert.match(typo.stdout, /Did you mean "atris status"/);
});
