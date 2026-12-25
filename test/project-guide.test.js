'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { createHash } = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { updateSelf } = require('../commands/update');
const { syncGuide, refreshInstalledGuide } = require('../lib/project-guide');
const pkg = path.resolve(__dirname, '..');
const shipped = fs.readFileSync(path.join(pkg, 'atris.md'), 'utf8');
const next = '# atris\n\nNew version.\n';

function fixture(t, content = shipped) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-guide-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const pkgRoot = path.join(root, 'package');
  fs.mkdirSync(pkgRoot);
  fs.mkdirSync(path.join(root, 'atris'));
  const file = path.join(root, 'atris', 'atris.md');
  fs.writeFileSync(file, content);
  const template = path.join(pkgRoot, 'atris.md');
  fs.writeFileSync(template, next);
  return { root, pkgRoot, file, template, read: () => fs.readFileSync(file, 'utf8') };
}

test('the next release will recognize this guide, including in an npm package without git', () => {
  const text = shipped.replace(/\r\n/g, '\n').trimEnd();
  const fingerprint = [text.length, createHash('sha256').update(text).digest('hex')];
  assert.ok(require('../lib/guide-history.json').some(([length, hash]) =>
    length === fingerprint[0] && hash === fingerprint[1]),
  'add ' + JSON.stringify(fingerprint) + ' to lib/guide-history.json and keep the older versions');
});

test('self update reads the new package after npm succeeds and retains local notes exactly once', t => {
  const notes = '\n## My project\nKeep this.\n';
  const f = fixture(t, shipped + notes);
  fs.writeFileSync(f.template, shipped);
  const messages = [];
  const options = {
    packageRoot: f.pkgRoot, cwd: f.root, log: line => messages.push(line), errorLog: () => {},
    spawnSync: () => { fs.writeFileSync(f.template, next); return { status: 0 }; },
  };
  assert.equal(updateSelf({ ...options, dryRun: true }).ok, true);
  assert.equal(fs.readFileSync(f.template, 'utf8'), shipped);
  assert.equal(updateSelf({ ...options, spawnSync: () => ({ status: 1 }) }).ok, false);
  assert.equal(f.read(), shipped + notes);
  assert.equal(updateSelf(options).ok, true);
  assert.equal(updateSelf(options).ok, true);
  assert.equal(f.read(), next + notes);
  assert.equal(messages.filter(line => line === 'updated atris/atris.md').length, 1);
});

test('matching headings never authorize replacing interior edits or a linked file', t => {
  const edited = shipped.replace('## operating rules', '## Our own rules');
  const f = fixture(t, edited);
  assert.equal(syncGuide(f.root, f), 'custom');
  assert.equal(f.read(), edited);
  fs.unlinkSync(f.file);
  fs.symlinkSync(f.template, f.file);
  assert.equal(syncGuide(f.root, f), 'custom');
  assert.equal(fs.readFileSync(f.template, 'utf8'), next);
});

test('automatic refresh skips business projects, linked worktrees, CI and opt-outs', t => {
  const f = fixture(t);
  const boot = env => refreshInstalledGuide(f.root, { pkgRoot: f.pkgRoot, automatic: true, env });
  boot({ CI: '1' });
  boot({ ATRIS_AUTO_UPDATE: 'off' });
  fs.writeFileSync(path.join(f.root, '.git'), 'gitdir: elsewhere');
  boot({});
  fs.unlinkSync(path.join(f.root, '.git'));
  fs.mkdirSync(path.join(f.root, '.atris'));
  fs.writeFileSync(path.join(f.root, '.atris/business.json'), '{}');
  boot({});
  assert.equal(f.read(), shipped);
  fs.unlinkSync(path.join(f.root, '.atris/business.json'));
  boot({});
  assert.equal(f.read(), next);
});

test('preview and repeat updates keep CRLF notes and do not rewrite an up-to-date file', t => {
  const f = fixture(t, (shipped + '\nLocal text\n').replace(/\r?\n/g, '\r\n'));
  assert.equal(syncGuide(f.root, { ...f, dryRun: true }), 'updated');
  assert.match(f.read(), /## operating rules/);
  assert.equal(syncGuide(f.root, f), 'updated');
  assert.equal(f.read(), '# atris\r\n\r\nNew version.\r\n\r\nLocal text\r\n');
  assert.equal(syncGuide(f.root, f), 'unchanged');
});

test('public upgrade previews never invoke npm or edit the project', t => {
  const f = fixture(t);
  for (const args of [['update', '--self'], ['upgrade']]) {
    const result = spawnSync(process.execPath, [path.join(pkg, 'bin/atris.js'), ...args, '--dry-run'], {
      cwd: f.root, encoding: 'utf8', timeout: 10000, env: { ...process.env, HOME: f.root, PATH: f.root },
    });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /would .*guide/i);
    assert.equal(f.read(), shipped);
  }
});

test('an editor saving just before or during replacement keeps its text', t => {
  const f = fixture(t);
  const rename = fs.renameSync;
  const changed = 'a concurrent save\n';
  t.mock.method(fs, 'renameSync', (from, to) => {
    fs.writeFileSync(f.file, changed);
    return rename(from, to);
  });
  assert.equal(syncGuide(f.root, f), 'custom');
  assert.equal(f.read(), changed);
  fs.writeFileSync(f.file, shipped);
  fs.renameSync.mock.mockImplementation((from, to) => {
    rename(from, to);
    fs.writeFileSync(f.file, changed);
  });
  assert.throws(() => syncGuide(f.root, f), /previous guide saved/);
  assert.equal(f.read(), changed);
  const folder = path.dirname(f.file);
  const backup = fs.readdirSync(folder).find(name => name.endsWith('.previous'));
  assert.equal(fs.readFileSync(path.join(folder, backup), 'utf8'), shipped);
});

test('a filesystem without hard links can still install the guide exclusively', t => {
  const f = fixture(t);
  t.mock.method(fs, 'linkSync', () => { throw Object.assign(new Error('unsupported'), { code: 'ENOTSUP' }); });
  assert.equal(syncGuide(f.root, f), 'updated');
  assert.equal(f.read(), next);
  assert.deepEqual(fs.readdirSync(path.dirname(f.file)), ['atris.md']);
});

test('an upgrade that cannot reach npm fails instead of passing as up to date', async t => {
  t.mock.method(require('node:https'), 'request', () => { throw new Error('offline'); });
  await assert.rejects(require('../utils/update-check').checkForUpdates(true), /offline/);
});
