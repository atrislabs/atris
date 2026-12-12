const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const repoRoot = path.resolve(__dirname, '..');
const cliPath = path.join(repoRoot, 'bin', 'atris.js');

// Read the actual heading and verify each value independently of the runtime
// parser. The introduction and the wording of the values can change.
function valuesSection(text) {
  const section = text.split(/^## operating rules\s*$/mi)[1];
  assert.ok(section, 'missing operating rules');
  return section.split(/^## /m)[0];
}

function valueSummaries(text) {
  const section = valuesSection(text);
  return ['Acceleration', 'Accuracy', 'Ambition', 'Agency'].map(name => {
    const prefix = `- **${name}.** `;
    const lines = section.split(/\r?\n/).filter(line => line.startsWith(prefix));
    assert.equal(lines.length, 1, `expected one ${name} rule`);
    const sentence = lines[0].slice(prefix.length).split('.')[0];
    assert.ok(sentence, `missing ${name} text`);
    return name.toLowerCase() + ' (' + sentence[0].toLowerCase() + sentence.slice(1) + ')';
  });
}

const shipped = fs.readFileSync(path.join(repoRoot, 'atris.md'), 'utf8');

test('the shipped atris.md names the four values every agent works by, once', () => {
  assert.doesNotMatch(shipped, /\n## values\n/);
  valueSummaries(shipped);
});

test('atris init gives a new workspace the four values', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-four-a-'));
  try {
    const result = spawnSync(process.execPath, [cliPath, 'init', '--yes', '--no-commit'], {
      cwd: dir,
      encoding: 'utf8',
      timeout: 60000,
      env: { ...process.env, ATRIS_SKIP_UPDATE_CHECK: '1', CI: '1' },
    });
    assert.equal(result.status, 0, result.stderr || result.stdout);
    const installed = fs.readFileSync(path.join(dir, 'atris', 'atris.md'), 'utf8');
    assert.deepEqual(valueSummaries(installed), valueSummaries(shipped));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function boot(dir) {
  return spawnSync(process.execPath, [cliPath, 'atris.md'], {
    cwd: dir,
    encoding: 'utf8',
    timeout: 20000,
    env: { ...process.env, ATRIS_SKIP_UPDATE_CHECK: '1' },
  });
}

test('every boot shows the four values, from the package when the workspace predates them', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-four-a-boot-'));
  try {
    fs.mkdirSync(path.join(dir, 'atris'));
    fs.writeFileSync(path.join(dir, 'atris', 'atris.md'), '# atris.md\n\n## operating rules\n\n- keep it small\n');
    const result = boot(dir);
    assert.equal(result.status, 0, result.stderr);
    const [a, b, c, d] = valueSummaries(shipped);
    const expected = `When a call is close, agents decide by 4 values: ${a}, ${b}, ${c} and ${d}.`;
    assert.ok(result.stdout.replace(/\s+/g, ' ').includes(expected), result.stdout);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the boot uses the workspace wording of its values when it has them', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-four-a-boot-'));
  try {
    fs.mkdirSync(path.join(dir, 'atris'));
    fs.writeFileSync(path.join(dir, 'atris', 'atris.md'), '# atris.md\n\n## values\n\n- **Care.** Read it twice. Then ship.\n\n## taste\n');
    const result = boot(dir);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout.replace(/\s+/g, ' '), /When a call is close, agents decide by one value: care \(read it twice\)\./);
    assert.doesNotMatch(result.stdout, /acceleration/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
