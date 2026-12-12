'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { depsCacheEntry, lockHash, seedNodeModules } = require('../lib/worktree-space');

function fixture(t) {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-node-resolve-'));
  t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));
  const source = path.join(workspace, 'primary');
  const target = path.join(workspace, 'copy');
  const modules = path.join(source, 'node_modules');
  const packages = {};
  for (const name of ['react', 'qrcode.react']) {
    const dir = path.join(modules, name);
    fs.mkdirSync(dir, { recursive: true });
    packages['node_modules/' + name] = { version: '1.0.0' };
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name, version: '1.0.0', exports: './index.js' }));
    fs.writeFileSync(path.join(dir, 'index.js'), 'module.exports = {};\n');
  }
  const lock = JSON.stringify({ lockfileVersion: 3, packages });
  fs.mkdirSync(target);
  for (const dir of [source, target]) fs.writeFileSync(path.join(dir, 'package-lock.json'), lock);
  fs.writeFileSync(path.join(modules, '.package-lock.json'), lock);
  fs.symlinkSync('react', path.join(modules, 'linked-react'), 'dir');
  const nested = path.join(modules, 'qrcode.react', 'node_modules');
  fs.mkdirSync(nested);
  fs.writeFileSync(path.join(nested, 'local.js'), 'local');
  const cache = path.join(depsCacheEntry(workspace, 'app', lockHash(path.join(target, 'package-lock.json'))), 'node_modules');
  const clone = (src, dst) => {
    fs.cpSync(src, dst, { recursive: true, verbatimSymlinks: true });
    return { ok: true, method: 'copy' };
  };
  const seed = (copy = clone) => seedNodeModules({ workspace, repoName: 'app', sources: [source], target, clone: copy });
  return { seed, clone, modules, cache, target, copy: path.join(target, 'node_modules') };
}

for (const existing of [false, true]) {
  test('a seeded QR consumer resolves the same React as the app with a ' + (existing ? 'preexisting' : 'new') + ' cache', t => {
    const { seed, clone, modules, cache, target, copy } = fixture(t);
    const link = path.join(modules, 'node_modules');
    fs.symlinkSync(modules, link, 'dir');
    if (existing) clone(modules, cache);
    const seeded = seed();
    assert.equal(seeded.status, 'cloned', seeded.reason);
    const result = spawnSync(process.execPath, ['--experimental-import-meta-resolve', '--input-type=module', '-e', `
      console.log(import.meta.resolve('react'));
      console.log(import.meta.resolve('react', import.meta.resolve('qrcode.react')));
    `], { cwd: target, encoding: 'utf8', timeout: 10000 });
    assert.equal(result.status, 0, result.stderr);
    const [app, qr] = result.stdout.trim().split(/\r?\n/);
    assert.match(app, /\/copy\/node_modules\/react\/index\.js$/);
    assert.equal(qr, app);
    assert.equal(fs.lstatSync(path.join(copy, 'node_modules'), { throwIfNoEntry: false }), undefined);
    assert.equal(fs.readlinkSync(link), modules);
    if (existing) assert.equal(fs.readlinkSync(path.join(cache, 'node_modules')), modules);
    else assert.equal(fs.lstatSync(path.join(cache, 'node_modules'), { throwIfNoEntry: false }), undefined);
    assert.equal(fs.readlinkSync(path.join(copy, 'linked-react')), 'react');
    assert.equal(fs.readFileSync(path.join(copy, 'qrcode.react', 'node_modules', 'local.js'), 'utf8'), 'local');
  });
}

test('seeding leaves an existing target and its nested link alone', t => {
  const { seed, modules, copy } = fixture(t);
  fs.mkdirSync(copy);
  fs.symlinkSync(modules, path.join(copy, 'node_modules'), 'dir');
  assert.equal(seed().reason, 'node_modules already present');
  assert.equal(fs.readlinkSync(path.join(copy, 'node_modules')), modules);
});

test('a top-level alias cannot redirect clone cleanup into the source', t => {
  const { seed, modules } = fixture(t);
  fs.symlinkSync(modules, path.join(modules, 'node_modules'), 'dir');
  const result = seed((src, dst) => {
    fs.symlinkSync(src, dst, 'dir');
    return { ok: true, method: 'alias' };
  });
  assert.equal(result.status, 'skipped');
  assert.equal(fs.readlinkSync(path.join(modules, 'node_modules')), modules);
});

test('a real nested directory survives in the source, new cache and worktree', t => {
  const { seed, modules, cache, copy } = fixture(t);
  fs.mkdirSync(path.join(modules, 'node_modules'));
  fs.writeFileSync(path.join(modules, 'node_modules', 'keep.js'), 'keep');
  assert.equal(seed().status, 'cloned');
  for (const dir of [modules, cache, copy]) {
    assert.equal(fs.readFileSync(path.join(dir, 'node_modules', 'keep.js'), 'utf8'), 'keep');
  }
});
