const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { createTaskHelpFixture } = require('./helpers/task-help-fixture');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { logsDigest } = require('../commands/log');

const cliPath = path.resolve(__dirname, '..', 'bin', 'atris.js');

const { makeTempDir: makeFixtureDir } = createTaskHelpFixture('atris-logs-digest-test-');
const makeTempDir = () => makeFixtureDir();

function captureOutput(fn) {
  const originalLog = console.log;
  const output = [];
  console.log = (...args) => output.push(args.join(' '));
  try {
    fn();
    return output.join('\n');
  } finally {
    console.log = originalLog;
  }
}

test('logs digest prints the workspace journal and existing team logs', () => {
  const dir = makeTempDir();
  try {
    const date = '2026-07-12';
    const workspaceLog = path.join(dir, 'atris', 'logs', '2026', `${date}.md`);
    const teamLog = path.join(dir, 'atris', 'team', 'builder', 'logs', `${date}.md`);
    fs.mkdirSync(path.dirname(workspaceLog), { recursive: true });
    fs.mkdirSync(path.dirname(teamLog), { recursive: true });
    fs.writeFileSync(workspaceLog, '# Workspace\nshipped the digest\n', 'utf8');
    fs.writeFileSync(teamLog, '# Builder\nverified the route\n', 'utf8');

    const output = captureOutput(() => logsDigest(['today', '--date', date], { cwd: dir }));
    assert.match(output, /=== Workspace journal ===/);
    assert.match(output, /shipped the digest/);
    assert.match(output, /=== Team: builder ===/);
    assert.match(output, /verified the route/);

    fs.mkdirSync(path.join(dir, 'atris', 'logs', 'archive'));
    fs.renameSync(path.join(dir, 'atris', 'logs', '2026'), path.join(dir, 'atris', 'logs', 'archive', '2026'));
    assert.match(captureOutput(() => logsDigest(['--date', date], { cwd: dir })), /shipped the digest/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('logs digest groups a templated journal into one scannable view', () => {
  const dir = makeTempDir();
  try {
    const date = '2026-08-03';
    const workspaceLog = path.join(dir, 'atris', 'logs', '2026', `${date}.md`);
    fs.mkdirSync(path.dirname(workspaceLog), { recursive: true });
    fs.writeFileSync(workspaceLog, [
      `# Log — ${date}`,
      '',
      '## Completed ✅',
      '',
      '- **C1:** shipped the digest view',
      '- **C2:** fixed the verifier hint',
      '',
      '---',
      '',
      '## Inbox',
      '',
      '- **I1:** look at deploy output',
      '',
    ].join('\n'), 'utf8');

    const output = captureOutput(() => logsDigest(['--date', date], { cwd: dir }));
    assert.match(output, /2026-08-03: 1 log, 2 completed, 1 inbox/);
    assert.match(output, /completed ✅ \(2\)/);
    assert.match(output, /\*\*C1:\*\* shipped the digest view/);
    assert.match(output, /inbox \(1\)/);
    assert.match(output, /\*\*I1:\*\* look at deploy output/);
    assert.doesNotMatch(output, /^---$/m);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('logs digest prints the empty message for a missing day', () => {
  const dir = makeTempDir();
  try {
    const output = captureOutput(() => logsDigest(['--date', '2026-07-11'], { cwd: dir }));
    assert.equal(output, 'No logs for 2026-07-11 yet.');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('logs digest JSON caps team logs and marks truncation', () => {
  const dir = makeTempDir();
  try {
    const date = '2026-07-12';
    const teamLog = path.join(dir, 'atris', 'team', 'builder', 'logs', `${date}.md`);
    fs.mkdirSync(path.dirname(teamLog), { recursive: true });
    fs.writeFileSync(teamLog, Array.from({ length: 81 }, (_, index) => `line ${index + 1}`).join('\n'), 'utf8');

    const output = captureOutput(() => logsDigest(['--date', date, '--json'], { cwd: dir }));
    const payload = JSON.parse(output);
    assert.equal(payload.date, date);
    assert.equal(payload.sections[0].lines.length, 81);
    assert.equal(payload.sections[0].lines[80], 'truncated after 80 lines');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('top-level logs route prints the digest instead of navigator output', () => {
  const dir = makeTempDir();
  try {
    const date = '2026-07-12';
    const workspaceLog = path.join(dir, 'atris', 'logs', '2026', `${date}.md`);
    fs.mkdirSync(path.dirname(workspaceLog), { recursive: true });
    fs.writeFileSync(workspaceLog, 'route reached\n', 'utf8');

    const result = spawnSync(process.execPath, [cliPath, 'logs', 'today', '--date', date], {
      cwd: dir,
      encoding: 'utf8',
      env: { ...process.env, ATRIS_SKIP_UPDATE_CHECK: '1' },
    });
    assert.equal(result.status, 0, result.stderr || result.stdout);
    assert.match(result.stdout, /route reached/);
    assert.doesNotMatch(result.stdout, /navigator|PLAN PROMPT|Unknown command/i);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

for (const flag of ['--help', '-h']) {
  test(`logs ${flag} prints usage and does not dump the journal`, () => {
    const dir = makeTempDir();
    try {
      // A journal that would show up if the help flag were ignored.
      const date = '2026-07-12';
      const workspaceLog = path.join(dir, 'atris', 'logs', '2026', `${date}.md`);
      fs.mkdirSync(path.dirname(workspaceLog), { recursive: true });
      fs.writeFileSync(workspaceLog, 'SECRET-JOURNAL-LINE\n', 'utf8');

      const result = spawnSync(process.execPath, [cliPath, 'logs', flag], {
        cwd: dir,
        encoding: 'utf8',
        env: { ...process.env, ATRIS_SKIP_UPDATE_CHECK: '1' },
      });
      assert.equal(result.status, 0, result.stderr || result.stdout);
      assert.match(result.stdout, /Usage: atris logs/);
      assert.doesNotMatch(result.stdout, /SECRET-JOURNAL-LINE/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
}
