'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-app-plan-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const cwd = path.join(home, 'workspace');
  fs.mkdirSync(cwd);
  const cli = path.resolve(__dirname, '../bin/atris.js');
  const offline = path.join(home, 'offline.cjs');
  fs.writeFileSync(offline, `
    const stop = () => process.exit(80);
    require('node:net').Socket.prototype.connect = stop;
    require('node:dns').lookup = stop;
    globalThis.fetch = stop;
  `);
  function invoke(...args) {
    const r = spawnSync(process.execPath, ['--require', offline, cli, 'app', ...args], {
      cwd, env: { HOME: home, PATH: process.env.PATH }, encoding: 'utf8', timeout: 10000,
    });
    assert.ifError(r.error);
    return r;
  }
  function ok(...args) {
    const r = invoke(...args);
    assert.equal(r.status, 0, r.stderr);
    return r.stdout;
  }
  return { home, cwd, apps: path.join(cwd, 'apps'), invoke, ok };
}

test('offline concert plan works with the existing app manifest and aggregate review', t => {
  const { cwd, apps, ok, invoke } = fixture(t);
  const plan = JSON.parse(ok('create', 'encore', '--recipe', 'concert', '--surfaces', 'ios,web', '--json'));
  const dir = path.join(apps, 'encore');
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'atris.product.json'))), plan);
  assert.equal(plan.app_id, null);
  const args = ['link', 'encore', '--app-id', 'ab2a00f6-df67-4ea8-8583-6f638a107954'];
  assert.match(invoke(...args).stderr, /--cloud-slug/);
  assert.match(invoke(...args, '--cloud-slug', 'encore-music').stderr, /atris login/);
  assert.equal(plan.discovery, 'off');
  assert.equal(plan.agentAccess, 'off');
  assert.deepEqual(plan.surfaces, ['ios', 'web']);
  assert.ok(plan.capabilities.includes('Network') && plan.capabilities.includes('Media'));
  const manifest = ok('show', 'encore', '--json');
  assert.match(manifest, /^---\nschema_version: 1/);
  const header = require('../lib/member-core').parseFrontmatter(manifest);
  assert.equal(header.slug, 'encore');
  assert.equal(header.runtime, 'local');
  assert.deepEqual(header.surfaces, ['ios', 'web']);
  assert.match(manifest, /\n---\n# Encore\n/);
  assert.match(manifest, /https:\/\/atris.ai\/kit\/index.md/);
  assert.match(ok('list', '--json'), /encore/);
  assert.match(fs.readFileSync(path.join(dir, '.gitignore'), 'utf8'), /metrics\.json/);
  assert.deepEqual(JSON.parse(ok('review', 'encore', '--json')).missingMetrics, plan.metrics);
  fs.writeFileSync(path.join(dir, 'metrics.json'), '{"saved_48h":0,"email":"private"}');
  const review = JSON.parse(ok('review', 'encore', '--json'));
  assert.deepEqual(review.metrics, { saved_48h: 0 });
  assert.equal(review.status, 'partial');
  assert.match(ok('review', 'encore'), /approval gates/);
  assert.deepEqual(fs.readdirSync(cwd), ['apps']);
});

test('positional recipes select capabilities and sensible surface defaults', t => {
  const { ok } = fixture(t);
  for (const recipe of ['site', 'agent', 'venue', 'custom', 'neighborhood']) {
    const plan = JSON.parse(ok('create', recipe, recipe, '--json'));
    assert.deepEqual(plan.surfaces, [['site', 'agent'].includes(recipe) ? recipe : 'web']);
    assert.equal(plan.storageIntent, recipe === 'site' ? 'none' : 'shared');
    assert.ok(plan.capabilities.length > 0);
  }
  assert.match(ok('create', 'local-demo', 'concert', 'android', 'ios'), /local plan saved/);
  assert.match(ok('create', '--help'), /--recipe/);
});

test('rejects invalid plans before writing and never overwrites an existing app', t => {
  const { apps, invoke, ok } = fixture(t);
  for (const args of [['create', '../escape'], ['review', '../escape'], ['create', 'a', 'constructor'],
    ['create', 'a', '--surfaces', 'web,wrong'], ['create', 'a', '--publish']]) {
    assert.equal(invoke(...args).status, 1);
  }
  assert.equal(fs.existsSync(apps), false);
  ok('init', 'demo', '--json');
  const manifest = path.join(apps, 'demo', 'APP.md');
  fs.writeFileSync(manifest, 'keep');
  assert.equal(invoke('create', 'demo').status, 1);
  assert.equal(fs.readFileSync(manifest, 'utf8'), 'keep');
  assert.equal(fs.existsSync(path.join(apps, 'demo', 'atris.product.json')), false);
});

test('rejects linked app roots and product folders', t => {
  const { apps, home, invoke, ok } = fixture(t);
  fs.symlinkSync(home, apps, 'dir');
  assert.equal(invoke('create', 'demo').status, 1);
  assert.equal(fs.existsSync(path.join(home, 'demo')), false);
  fs.unlinkSync(apps);
  ok('create', 'demo');
  fs.symlinkSync(path.join(apps, 'demo'), path.join(apps, 'alias'), 'dir');
  assert.equal(invoke('create', 'alias').status, 1);
  assert.match(invoke('review', 'alias').stderr, /symbolic links/);
});
