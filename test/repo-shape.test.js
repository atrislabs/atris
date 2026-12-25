const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { detectDefaultVerify, getVerifyCommand } = require('../commands/autopilot');

const packageJson = require('../package.json');
const packageLock = require('../package-lock.json');

function makeTempRepo() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'atris-shape-'));
}

test('detectDefaultVerify returns null for a bare directory', () => {
  const dir = makeTempRepo();
  try {
    assert.equal(detectDefaultVerify(dir), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('npm package includes runtime workspace templates', () => {
  const files = packageJson.files || [];
  assert.ok(files.includes('templates/'), 'package.json files must include templates/ for business init');
  assert.ok(fs.existsSync(path.join(__dirname, '..', 'templates', 'business-starter', 'MAP.md')));
  assert.ok(fs.existsSync(path.join(__dirname, '..', 'templates', 'business-starter', 'team', 'START_HERE.md')));
  assert.ok(fs.existsSync(path.join(__dirname, '..', 'templates', 'research-canonical', 'MAP.md')));
});

test('npm package includes every starter member source', () => {
  const files = packageJson.files || [];
  const requiredMemberFiles = [
    'atris/team/improver/MEMBER.md',
    'atris/team/customer-lead/MEMBER.md',
    'atris/team/customer-lead/SOUL.md',
    'atris/team/customer-lead/START_HERE.md',
    'atris/team/customer-lead/skills/customer-commitments/SKILL.md',
  ];
  requiredMemberFiles.forEach((file) => {
    assert.ok(files.includes(file), `package.json files must include ${file}`);
    assert.ok(fs.existsSync(path.join(__dirname, '..', file)), `${file} must exist`);
  });
});

test('npm package metadata keeps version and lockfile aligned', () => {
  assert.match(packageJson.version, /^\d+\.\d+\.\d+$/);
  assert.equal(packageLock.version, packageJson.version);
  assert.equal(packageLock.packages[''].version, packageJson.version);
});

test('npm package includes launchpad and deck assets', () => {
  const files = packageJson.files || [];
  assert.ok(files.includes('commands/'), 'package.json files must include commands/ for launchpad');
  assert.ok(files.includes('decks/'), 'package.json files must include decks/ for deck artifacts');
  assert.ok(fs.existsSync(path.join(__dirname, '..', 'commands', 'launchpad.js')));
  assert.ok(fs.existsSync(path.join(__dirname, '..', 'decks', 'atris-one-loop-pitch.json')));
});

test('packed files hold what installed commands open and no internal notes', () => {
  const packed = spawnSync('npm', ['pack', '--dry-run', '--ignore-scripts', '--json'], { cwd: path.join(__dirname, '..'), encoding: 'utf8' });
  assert.equal(packed.status, 0, packed.stderr);
  const paths = JSON.parse(packed.stdout)[0].files.map((file) => file.path);
  // atris spaceship and atris experiments open these from the installed copy.
  for (const file of ['scripts/spaceship.sh', 'atris/experiments/validate.py', 'atris/experiments/benchmark_validate.py', 'atris/experiments/_template/pack/loop.py']) {
    assert.ok(paths.includes(file), `${file} must ship`);
  }
  assert.deepEqual(paths.filter((file) => /^atris\/team\/(opus-overnight\/|mission-lead\/MISSION)|company-brain-sync\//.test(file)), []);
});

test('npm package must not ship local workspace wiki', () => {
  const files = packageJson.files || [];
  const wikiEntries = files.filter((entry) => String(entry).startsWith('atris/wiki'));
  assert.deepEqual(wikiEntries, [], 'atris/wiki/ is local-only; users scaffold their own via init/ingest');
});

test('detectDefaultVerify returns npm test for Node package with real test script', () => {
  const dir = makeTempRepo();
  try {
    fs.writeFileSync(
      path.join(dir, 'package.json'),
      JSON.stringify({ scripts: { test: 'node --test' } })
    );
    assert.equal(detectDefaultVerify(dir), 'npm test');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('detectDefaultVerify ignores stub test script from npm init default', () => {
  const dir = makeTempRepo();
  try {
    fs.writeFileSync(
      path.join(dir, 'package.json'),
      JSON.stringify({ scripts: { test: 'echo "Error: no test specified" && exit 1' } })
    );
    assert.equal(detectDefaultVerify(dir), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('detectDefaultVerify returns pytest for pyproject.toml', () => {
  const dir = makeTempRepo();
  try {
    fs.writeFileSync(path.join(dir, 'pyproject.toml'), '[project]\nname = "x"\n');
    assert.equal(detectDefaultVerify(dir), 'pytest');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('detectDefaultVerify returns pytest for setup.py fallback', () => {
  const dir = makeTempRepo();
  try {
    fs.writeFileSync(path.join(dir, 'setup.py'), '# stub\n');
    assert.equal(detectDefaultVerify(dir), 'pytest');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('detectDefaultVerify returns cargo test for Rust', () => {
  const dir = makeTempRepo();
  try {
    fs.writeFileSync(path.join(dir, 'Cargo.toml'), '[package]\nname = "x"\n');
    assert.equal(detectDefaultVerify(dir), 'cargo test');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('detectDefaultVerify returns go test for Go', () => {
  const dir = makeTempRepo();
  try {
    fs.writeFileSync(path.join(dir, 'go.mod'), 'module example\ngo 1.21\n');
    assert.equal(detectDefaultVerify(dir), 'go test ./...');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('detectDefaultVerify prefers Node when both Node and Python files exist', () => {
  const dir = makeTempRepo();
  try {
    fs.writeFileSync(
      path.join(dir, 'package.json'),
      JSON.stringify({ scripts: { test: 'node --test' } })
    );
    fs.writeFileSync(path.join(dir, 'pyproject.toml'), '[project]\nname = "x"\n');
    assert.equal(detectDefaultVerify(dir), 'npm test');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('getVerifyCommand returns explicit Verify when TODO.md has one', () => {
  const dir = makeTempRepo();
  try {
    fs.mkdirSync(path.join(dir, 'atris'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'atris', 'TODO.md'),
      [
        '# TODO.md',
        '',
        '## Backlog',
        '- **T1:** explicit task [execute]',
        '  **Verify:** exit 0',
        '',
        '## In Progress',
        '',
        '## Completed',
        ''
      ].join('\n')
    );
    const r = getVerifyCommand(dir, 'explicit task');
    assert.equal(r.cmd, 'exit 0');
    assert.equal(r.explicit, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('getVerifyCommand falls back to shape default when TODO task has no Verify', () => {
  const dir = makeTempRepo();
  try {
    fs.mkdirSync(path.join(dir, 'atris'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'atris', 'TODO.md'),
      ['# TODO.md', '', '## Backlog', '', '## In Progress', '', '## Completed', ''].join('\n')
    );
    fs.writeFileSync(path.join(dir, 'pyproject.toml'), '[project]\nname = "x"\n');
    const r = getVerifyCommand(dir, 'no-such-task');
    assert.equal(r.cmd, 'pytest');
    assert.equal(r.explicit, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
