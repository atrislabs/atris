'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const auth = require('../utils/auth');
const api = require('../utils/api');
const { linkProduct } = require('../lib/app-link');

const id = 'ab2a00f6-df67-4ea8-8583-6f638a107954';
const owner = '57476197-001d-4f63-8272-e01c05210864';
const other = '35107796-48ed-4878-a1a9-eb08b98f06a0';
const cloud = 'encore-music';
const app = { id, owner_id: owner, share_token: cloud, config: { private: 'unrelated data' } };

function setup(t, slug = 'encore') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'app-link-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, slug);
  fs.mkdirSync(dir);
  const file = path.join(dir, 'atris.product.json');
  const read = () => JSON.parse(fs.readFileSync(file, 'utf8'));
  const write = plan => fs.writeFileSync(file, JSON.stringify(plan));
  write({ slug, name: 'Encore', mission: 'Remember a show', metrics: [], app_id: null,
    extension: { custom: [false, 'kept'] } });
  const fake = { identity: owner, app };
  const calls = [];
  t.mock.method(auth, 'readActiveCredentials', () => fake.signedOut ? null : { token: 'fake-test-session', user_id: owner });
  t.mock.method(api, 'apiRequestJson', async (route, options) => {
    assert.equal(options.method, 'GET');
    assert.equal(options.headers.Authorization, 'Bearer fake-test-session');
    assert.equal(options.body, undefined);
    calls.push(route);
    if (fake.status) return { ok: false, status: fake.status, error: 'unrelated data' };
    if (route === '/identity/me') return { ok: true, data: { id: fake.identity } };
    assert.equal(route, '/apps/' + id);
    if (fake.replace) write(fake.replace);
    return { ok: true, data: fake.app };
  });
  const link = alias => linkProduct(dir, slug, id, alias);
  return { dir, file, read, write, link, fake, calls };
}

test('two authenticated reads link one app, preserve local settings and verify again on repeat', async t => {
  const { file, read, link, calls, fake } = setup(t);
  const plan = read();
  const fields = { app_id: id, owner_id: owner, cloud_slug: cloud };
  assert.deepEqual(await link(cloud), { slug: 'encore', ...fields, changed: true });
  assert.deepEqual(read(), { ...plan, ...fields });
  const before = fs.statSync(file).ino;
  assert.equal((await link()).changed, false);
  assert.equal(fs.statSync(file).ino, before);
  assert.deepEqual(calls, ['/identity/me', '/apps/' + id, '/identity/me', '/apps/' + id]);
  assert.equal(fs.existsSync(file + '.lock'), false);
  await assert.rejects(link('new-address'), /saved cloud slug/);
  fake.app = { ...app, share_token: 'new-address' };
  await assert.rejects(link(), /slug does not match/);
  fake.identity = other;
  fake.app = { ...app, owner_id: other };
  await assert.rejects(link(), /saved owner/);
  assert.deepEqual(read(), { ...plan, ...fields });
});

test('a matching local slug needs no alias', async t => {
  const { link, read } = setup(t, cloud);
  await link();
  assert.equal(read().cloud_slug, cloud);
});

test('identity, app ID, owner and cloud slug all have to be verified', async t => {
  const { file, link, read, fake } = setup(t);
  const initial = read();
  for (const input of [
    { signedOut: true }, { status: 401 }, { status: 403 }, { identity: null },
    { identity: other }, { app: null }, { app: { ...app, owner_id: null } },
    { app: { ...app, owner_id: other } }, { app: { ...app, id: other } },
    { app: { ...app, share_token: null } }, { app: { ...app, share_token: 'mismatch' } },
  ]) {
    Object.assign(fake, { identity: owner, app, signedOut: false, status: 0 }, input);
    await assert.rejects(link(cloud), /sign in|could not verify|must own|slug does not match/);
    assert.deepEqual(read(), initial);
    assert.equal(fs.existsSync(file + '.lock'), false);
  }
});

test('invalid inputs and conflicting links fail before any requests', async t => {
  const { dir, link, file, calls, read, write } = setup(t);
  await assert.rejects(linkProduct(dir, 'encore', '../other', cloud), /uuid/);
  for (const alias of [undefined, 'short', '../outside']) await assert.rejects(link(alias), /cloud-slug/);
  const plan = read();
  for (const fields of [{ app_id: other }, { app_id: id }, { app_id: id, owner_id: owner },
    { cloud_slug: 'invalid' }, { slug: 'elsewhere' }]) {
    write({ ...plan, ...fields });
    await assert.rejects(link(cloud), /already linked|previous owner|previous cloud slug|cloud-slug|app folder/);
    assert.deepEqual(read(), { ...plan, ...fields });
  }
  fs.renameSync(file, file + '.old');
  fs.symlinkSync(file + '.old', file);
  await assert.rejects(link(cloud), /regular file/);
  assert.deepEqual(calls, []);
});

test('a change during verification survives without reassignment', async t => {
  const { file, read, link, fake } = setup(t);
  fake.replace = { ...read(), app_id: other, owner_id: owner };
  await assert.rejects(link(cloud), /plan changed/);
  assert.deepEqual(read(), fake.replace);
  assert.equal(fs.existsSync(file + '.lock'), false);
});
