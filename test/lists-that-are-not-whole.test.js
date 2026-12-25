// A file that is missing in the cloud's list counts as deleted there. In these lists a missing file says nothing.
require('./helpers/clean-temp');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const api = require('../utils/api');
const { computeLocalHashes, loadManifest, saveManifest } = require('../lib/manifest');

const THEIRS = 'networks/goa-1a2b3c4d/plan.md';
const FILES = { 'team/MEMBER.md': 'A team member\n', 'notes.md': 'Ours\n', 'CLAUDE.md': 'Instructions\n', [THEIRS]: 'Theirs\n' };
const LEFT_OUT = { left_out: ['networks/goa-1a2b3c4d'] };
let cloud; // the commands take the request function when they load, so it stays the same one
api.apiRequestJson = async (...request) => cloud(...request);

// A workspace that was pulled before, a cloud whose list has only team/MEMBER.md, and one command after the other.
async function start(t, list) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'not-whole-'));
  const { argv, env: { HOME, ATRIS_HOME } } = process;
  const cwd = process.cwd();
  t.after(() => { process.chdir(cwd); process.argv = argv; Object.assign(process.env, { HOME }, ATRIS_HOME && { ATRIS_HOME }); if (!ATRIS_HOME) delete process.env.ATRIS_HOME; });
  Object.assign(process.env, { HOME: root, ATRIS_HOME: root });
  const here = path.join(root, 'acme');
  for (const [name, text] of Object.entries({ ...FILES, '.atris/business.json': '{"slug":"acme"}' })) {
    fs.mkdirSync(path.dirname(path.join(here, name)), { recursive: true });
    fs.writeFileSync(path.join(here, name), text);
  }
  process.chdir(here);
  const hashes = computeLocalHashes(here);
  saveManifest('acme', { last_sync: '2026-12-25T12:00:00Z', workspace_root: here, files: hashes });
  require('../utils/auth').saveCredentials('test-token', null, 'person@example.com', 'person', 'google');
  const said = [], deleted = [];
  for (const how of ['log', 'error']) t.mock.method(console, how, (text = '') => said.push(String(text)));
  t.mock.method(globalThis, 'setTimeout', (go) => setImmediate(go));
  t.mock.method(process, 'exit', (code) => { throw new Error(`exit ${code}: ${said.slice(-9).join('\n')}`); });
  cloud = (url, { method }) => {
    if (method === 'DELETE') deleted.push(url);
    if (url === '/business/') return { ok: true, data: [{ id: 'b1', workspace_id: 'w1', slug: 'acme', name: 'Acme' }] };
    if (url.endsWith('/ai-computer/status')) return { ok: true, data: { status: 'running', endpoint: 'https://unused.example' } };
    if (url.includes('/snapshot?')) return { ok: true, data: { ...list, files: [{ path: '/team/MEMBER.md', content: FILES['team/MEMBER.md'], ...hashes['/team/MEMBER.md'] }] } };
    if (url.endsWith('path=old')) return { ok: false, status: 500 };
    const names = { '/files': ['networks', 'old'], 'path=networks': ['goa-1a2b3c4d'] }[url.match(/\/files$|path=\w+$/)?.[0]];
    return { ok: true, data: { files: names ? names.map((name) => ({ name, type: 'dir' })) : [{ name: 'new.md', type: 'file' }] } };
  };
  return {
    said, deleted,
    run: (command, ...args) => { process.argv = ['node', 'atris', command, 'acme', ...args]; return require(`../commands/${command}`)[`${command}Atris`](); },
    has: () => Object.keys(FILES).filter((name) => fs.existsSync(path.join(here, name))),
    knows: () => Object.keys(FILES).filter((name) => loadManifest('acme').files[`/${name}`]),
  };
}

for (const how of [[], ['--keep-local']]) {
  for (const list of [{ truncated: true }, { truncated: true, source: 'db' }]) {
    test(`a pull ${how} keeps what ${JSON.stringify(list)} could not say, and a push goes on`, async (t) => {
      const at = await start(t, list);
      await at.run('pull', ...how);
      assert.deepEqual([at.has(), at.knows()], [Object.keys(FILES), Object.keys(FILES)]);
      assert.match(at.said.join('\n'), list.source ? /last saved copy.*--auto-wake\n.*3 files here could not be checked/s : /Not everything came along.*--only=FOLDER/s);
      await at.run('push', '--dry-run');
      assert.match(at.said.join('\n'), /already up to date/i);
    });
  }
}

test('a pull keeps what others in a network made, and still removes what is gone', async (t) => {
  const at = await start(t, LEFT_OUT);
  await at.run('pull');
  assert.deepEqual(at.has(), ['team/MEMBER.md', 'CLAUDE.md', THEIRS]);
  assert.match(at.said.join('\n'), /Left on the computer.*--only=networks\/goa-1a2b3c4d\//);
});

test('align touches nothing that others in a network made', async (t) => {
  const at = await start(t, LEFT_OUT);
  await at.run('align', '--fix', '--from', 'cloud');
  assert.deepEqual(at.has(), ['team/MEMBER.md', THEIRS]);
  assert.match(at.said.join('\n'), /Not compared: 1 /);
  fs.rmSync('networks', { recursive: true });
  await at.run('align', '--fix', '--hard');
  assert.deepEqual(at.deleted.map((url) => decodeURIComponent(url).split('path=')[1]), ['/old']);
});

test('align reads a cut list again folder by folder, and leaves alone what it could not read', async (t) => {
  const at = await start(t, { truncated: true });
  fs.mkdirSync('old');
  fs.writeFileSync('old/plan.md', 'Ours too\n');
  await at.run('align', '--fix');
  await at.run('align', '--fix', '--from', 'cloud');
  assert.deepEqual([at.has(), fs.existsSync('old/plan.md'), at.deleted], [[THEIRS], true, []]);
});
