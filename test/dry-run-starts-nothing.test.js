'use strict';

// --dry-run on the two heartbeats used to be ignored: they ran missions and wrote receipts.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { scrubAgentEnv } = require('./helpers/agent-env');

const cli = path.join(__dirname, '..', 'bin', 'atris.js');

function workspace(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-dry-run-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const root = path.join(base, 'repo');
  const member = path.join(root, 'atris', 'team', 'demo');
  fs.mkdirSync(member, { recursive: true });
  fs.writeFileSync(path.join(member, 'MEMBER.md'), '---\nname: demo\nrole: Tester\n---\n# demo\n');
  const run = (args) => spawnSync(process.execPath, [cli, ...args], {
    cwd: root,
    encoding: 'utf8',
    timeout: 60000,
    env: { ...scrubAgentEnv(process.env), HOME: path.join(base, 'home'), ATRIS_CAMPAIGN_DB: path.join(base, 'campaign.db'), ATRIS_SKIP_UPDATE_CHECK: '1' },
  });
  const files = () => fs.readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => path.join(entry.parentPath, entry.name))
    .map((file) => `${path.relative(root, file)} ${fs.readFileSync(file, 'utf8')}`)
    .sort();
  return { run, files };
}

test('pulse tick and pulse run --dry-run name the due mission and change no file', (t) => {
  const { run, files } = workspace(t);
  const started = run(['mission', 'start', 'tidy the shelf', '--owner', 'demo', '--verify', 'test -f shelf.txt', '--json']);
  assert.equal(started.status, 0, started.stderr);
  const before = files();
  for (const sub of ['tick', 'run']) {
    const result = run(['pulse', sub, '--dry-run']);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /would run mission .*tidy the shelf.*Nothing was started or saved/);
  }
  assert.deepEqual(files(), before);
});

test('member alive --dry-run previews even with --execute and changes no file', (t) => {
  const { run, files } = workspace(t);
  const before = files();
  const result = run(['member', 'alive', 'demo', '--execute', '--confirm-autonomy-policy', '--dry-run', '--json']);
  assert.equal(result.status, 0, result.stderr);
  const preview = JSON.parse(result.stdout);
  assert.equal(preview.dry_run, true);
  assert.equal(preview.mode, 'execute');
  assert.deepEqual(files(), before);
});
