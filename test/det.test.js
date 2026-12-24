// test/det.test.js — gate the deterministic task scripts under `node --test`.
// The real suite lives at scripts/det/test.js (self-contained, zero-dep) and is
// the source of truth. This wrapper runs it as a subprocess so the whole det
// library can't silently rot in CI: if any det check fails, this fails too.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { spawnSync } = require('node:child_process');

const repoRoot = path.resolve(__dirname, '..');
const detSuite = path.join(repoRoot, 'scripts', 'det', 'test.js');

test('deterministic task scripts (scripts/det) pass their self-test', () => {
  const res = spawnSync(process.execPath, [detSuite], { encoding: 'utf8' });
  assert.equal(res.status, 0, `det self-test failed:\n${res.stdout}\n${res.stderr}`);
  assert.match(res.stdout, /checks passed/, 'expected the det suite to report passing checks');
});

test('det git scripts count the changes in a renamed file', () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'det-git-'));
  const git = (...args) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd });
  git('init'); fs.writeFileSync(path.join(cwd, 'a.js'), '1\n2\n3\n4\n'); git('add', '.'); git('commit', '-m', 'x');
  git('mv', 'a.js', 'b é.js'); fs.appendFileSync(path.join(cwd, 'b é.js'), '5\n'); git('add', '.');
  assert.match(spawnSync(process.execPath, [path.join(path.dirname(detSuite), 'commit-msg.js')], { cwd, encoding: 'utf8' }).stdout, /- R b é\.js \(\+1\/-0\)/);
  fs.rmSync(cwd, { recursive: true, force: true });
});
