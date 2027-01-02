'use strict';

// Which folders the daily check reads, what the account hears of each check,
// and what becomes of a fix. Against a stand-in for Atris and made-up folders.

const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { homeCommand } = require('../commands/sentinel-home');
const { fixCommand } = require('../commands/sentinel-fix');
const assets = require('../lib/sentinel-assets');
const audit = require('../lib/security-audit');
const health = require('../lib/sentinel-health');
const page = require('../lib/sentinel-dashboard');
const { serverPlain } = require('../lib/sentinel-server-plain');

const TOKEN = `aGVhZGVy.${Buffer.from(JSON.stringify({ sub: 'user-a', exp: 4102444800 })).toString('base64url')}.c2ln`;
const DAY = 86400000;
const sha = (s) => crypto.createHash('sha256').update(s, 'utf8').digest('hex');

// Atris as the agreement of 2027-01-02 has it: assets, checks, proposals.
async function setup(t, folders = { Papers: { 'note.txt': 'milk\n' }, Photos: { 'list.txt': 'sea\n' } }) {
  const a = { assets: [], checks: [], proposals: [], verified: [], events: [], down: false, refuse: null };
  a.add = (name, o) => { const x = { id: `as-${a.assets.length + 1}`, name, repo: name.replace(/[^\p{L}\p{N}._-]+/gu, '-'), kind: 'folder', authority: 'owner', runs_on: 'computer', status: 'active', check_every_hours: 24, checks: ['files', 'agents', 'parts'], last_check: null, ...o }; a.assets.push(x); return x; };
  a.decide = (i, status) => Object.assign(a.proposals[i], { status, reviewer: 'Kalyan', note: '' }); // the person, on the website
  const answer = (method, url, b) => {
    if (a.down) return [503, { detail: 'later' }];
    if (a.uninvited && !url.endsWith('/events')) return [404, { detail: 'Not Found' }];
    const [, what, id, act] = url.replace('/sentinel', '').split('/');
    const asset = a.assets.find((x) => x.id === id);
    if (what === 'events') { a.events.push(...b.events); return [201, { saved: b.events.length }]; }
    if (method === 'GET' && what === 'assets') return [200, { assets: a.assets.filter((x) => x.status !== 'removed') }];
    if (method === 'GET' && what === 'proposals') return [200, { proposals: a.proposals }];
    if (['status', 'settings', 'decision'].includes(act) || (what === 'assets' && !id)) return [403, { detail: 'Only you can do this, signed in on atris.ai.' }];
    if (act === 'checks') {
      if (asset.status !== 'active') return [409, { detail: 'not active' }];
      const fits = (x) => ['files', 'agents', 'parts', 'code'].includes(x.id) && ['done', 'partial', 'failed'].includes(x.outcome) && x.covered <= x.total && x.unit && (x.reason === 'kept_private' || (x.outcome === 'done') === !x.reason) && (!x.reason || ['offline', 'timed_out', 'too_big', 'unreadable', 'no_recent_review', 'no_ai_tool', 'stopped', 'error', 'kept_private', 'source_unknown'].includes(x.reason)) && Object.keys(x).every((k) => ['id', 'outcome', 'covered', 'total', 'unit', 'reason'].includes(k));
      const known = ['check_id', 'started_at', 'finished_at', 'outcome', 'covered', 'total', 'results', 'cost', 'events'];
      if (a.odd || !(b.results || []).length || !b.results.every(fits) || Object.keys(b).some((k) => !known.includes(k)) || !/^[\w-]{36}$/.test(b.check_id) || !(b.finished_at >= b.started_at) || b.covered > b.total || b.events.some((e) => e.repo || !serverPlain(e.title) || (['threat', 'agent_check'].includes(e.kind) && !e.found_by))) return [422, { detail: 'odd' }];
      if (!a.checks.some((c) => c.check_id === b.check_id)) a.checks.push({ name: asset.name, ...b });
      asset.last_check = { outcome: b.outcome, finished_at: b.finished_at };
      return a.mute ? null : [200, { saved: b.events.length }];
    }
    if (act === 'linked') { if (asset.status !== 'active') return [409, { detail: 'not active' }]; asset.linked_at = asset.linked_at || 'now'; asset.paused_there = b.paused; return [200, asset]; }
    if (act === 'merged') { const p = a.proposals.find((x) => x.id === id); if (p.status !== 'approved') return [409, { detail: 'no' }]; p.merged_at = 'now'; return [200, p]; }
    if (act === 'verification') {
      const check = a.checks.find((c) => c.check_id === b.check_id);
      if (Object.keys(b).join() !== 'outcome,commit,check_id,reviewed_at' || !check || b.reviewed_at > check.finished_at || !a.proposals.find((x) => x.id === id).merged_at) return [409, { detail: 'no' }];
      a.verified.push(b);
      return [200, {}];
    }
    if (what === 'proposals') {
      if (a.refuse || ['title', 'evidence', 'impact', 'why'].some((k) => !serverPlain(b[k])) || !/^[0-9a-f]{40}$/.test(b.base_commit) || !['critical', 'high', 'medium', 'low'].includes(b.severity) || b.found_by !== 'code') return [a.refuse || 422, { detail: 'no' }];
      a.proposals = a.proposals.filter((p) => p.status !== 'waiting' || p.fingerprint !== b.fingerprint);
      a.proposals.push({ id: `p-${Date.now()}-${a.proposals.length}`, status: 'waiting', ...b, diff_sha256: sha(b.diff) });
      return [201, a.proposals.at(-1)];
    }
    return [404, { detail: 'Not Found' }];
  };
  a.calls = [];
  const server = http.createServer(async (req, res) => {
    let body = '';
    for await (const c of req) body += c;
    a.calls.push(`${req.method} ${req.url}`);
    const said = answer(req.method, req.url, body ? JSON.parse(body) : null);
    if (!said) { res.destroy(); return; }
    res.writeHead(said[0], { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(said[1]));
  });
  await new Promise((go) => { server.listen(0, '127.0.0.1', go); });
  const homeDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'atris-assets-')));
  const was = process.env.ATRIS_SECURITY_AUDIT_HOME;
  process.env.ATRIS_SECURITY_AUDIT_HOME = path.join(homeDir, 'audit');
  t.after(() => { server.closeAllConnections(); server.close(); fs.rmSync(homeDir, { recursive: true, force: true }); if (was === undefined) delete process.env.ATRIS_SECURITY_AUDIT_HOME; else process.env.ATRIS_SECURITY_AUDIT_HOME = was; });
  const at = (...f) => path.join(homeDir, ...f);
  for (const [dir, files] of Object.entries(folders)) for (const [f, text] of Object.entries(files)) { fs.mkdirSync(path.dirname(at(dir, f)), { recursive: true }); fs.writeFileSync(at(dir, f), text); }
  let cron = '';
  const deps = { homeDir, recordHome: at('audit'), platform: 'linux', spawn: (_, [what], { input }) => { if (what === '-') cron = input; return { status: 0, stdout: cron }; }, tty: false, notify() {}, base: `http://127.0.0.1:${server.address().port}`, signIn: { token: TOKEN, user_id: 'user-a', email: 'a@example.com' } };
  const run = async (word, ...argv) => {
    const out = [];
    const [log, err] = [console.log, console.error];
    console.log = console.error = (x) => out.push(String(x));
    try { return { code: await homeCommand(word, argv, deps), out: out.join('\n') }; } finally { console.log = log; console.error = err; }
  };
  // Every folder that anything here opens or lists, by its name.
  const opened = new Set();
  for (const how of ['readdirSync', 'openSync', 'readFileSync', 'opendirSync']) { const real = fs[how]; t.mock.method(fs, how, (f, ...o) => { const dir = typeof f === 'string' && f.startsWith(homeDir + path.sep) && f.slice(homeDir.length + 1).split(path.sep)[0]; if (dir && folders[dir]) opened.add(dir); return real(f, ...o); }); }
  const read = async (...argv) => { opened.clear(); const r = await run(...argv); return { ...r, read: [...opened].sort() }; };
  const project = (name) => health.readProjects(deps).projects.find((p) => p.name === name);
  const age = (name, days) => { const f = path.join(health.base(deps), 'health', `${project(name).id}.json`); const h = JSON.parse(fs.readFileSync(f)); const then = new Date(Date.now() - days * DAY).toISOString(); fs.writeFileSync(f, JSON.stringify({ ...h, checked_at: then })); const all = health.readProjects(deps); for (const p of all.projects) p.resumed_at = then; health.writeJson(path.join(health.base(deps), 'projects.json'), all); };
  return { a, deps, run, read, at, project, age };
}

test('only a folder that was added here and is active in the account is read', async (t) => {
  const s = await setup(t, { Papers: { 'note.txt': 'milk\n' }, Photos: { 'list.txt': 'sea\n' }, Private: { 'diary.txt': 'hush\n' } });
  const { a } = s;
  a.add('Papers');
  a.add('Private'); // in the account alone, which scans nothing
  await s.run('protect', s.at('Papers'), s.at('Photos'));
  assert.strictEqual(a.calls.length, 0, 'online is off');
  const on = await s.read('online', '--on');
  assert.match(on.out, /Photos is not checked: it is not in your Atris account yet\. add "Photos" at /);
  assert.deepStrictEqual(a.checks.map((c) => [c.name, c.outcome, c.covered, c.total, c.cost.model_calls]), [['Papers', 'done', 1, 1, 0]], 'the check from before is the first result');
  const loop = await s.read('loop');
  assert.deepStrictEqual([loop.read, loop.code, a.checks.length], [['Papers'], 2, 2]);
  assert.ok(!a.calls.some((c) => c === 'POST /sentinel/assets'), 'who may protect a folder is never said from here');
  a.add('Photos');
  assert.deepStrictEqual((await s.read('loop')).read, ['Papers', 'Photos']);
});

test('pause and stop count at once without the internet, and a change on the website counts here', async (t) => {
  const s = await setup(t);
  const { a } = s;
  const [papers, photos] = [a.add('Papers'), a.add('Photos')];
  await s.run('protect', s.at('Papers'), s.at('Photos'));
  await s.run('online', '--on');
  a.down = true;
  assert.match((await s.run('protect', '--pause', s.at('Papers'))).out, /Papers is paused\. nothing in it is read until[^]*your Atris account does not know that yet/);
  assert.match((await s.run('protect', '--stop', s.at('Photos'))).out, /still has "Photos"\. only you can remove it there: /);
  const off = await s.read('loop');
  assert.deepStrictEqual(off.read, []);
  assert.match(off.out, /what your Atris account said last still counts/);
  s.age('Papers', 3);
  assert.deepStrictEqual((await s.read('loop', '--timer')).read, []);
  const only = await s.read('loop', '--only', s.project('Papers').id, '--json');
  assert.deepStrictEqual([only.read, only.code], [[], 4]);
  a.down = false;
  assert.deepStrictEqual((await s.read('loop')).read, [], 'active there does not undo a pause made here');
  assert.deepStrictEqual([papers.linked_at, papers.paused_there], ['now', true], 'the page can say that it was paused on the computer');
  assert.ok(!a.calls.some((c) => /status|settings|decision/.test(c)), 'this login never tries to change what the person set there');
  const back = await s.run('protect', '--resume', s.at('Papers'));
  assert.match(back.out, /Papers is checked again/);
  assert.strictEqual(papers.paused_there, false);
  const again = await s.read('loop');
  assert.deepStrictEqual(again.read, ['Papers']);
  assert.doesNotMatch(again.out, /had no check for/, 'a pause is no gap');
  papers.status = 'paused'; // on the website
  assert.deepStrictEqual((await s.read('loop')).read, []);
  assert.match((await s.run('protect', '--resume', s.at('Papers'))).out, /not checked yet: it is paused in your Atris account\. only you can change that there/);
  assert.deepStrictEqual((await s.read('loop')).read, []);
  papers.status = 'active';
  assert.deepStrictEqual((await s.read('loop')).read, ['Papers']);
  // Paused in both places, in either order: switched on there, it still waits for the person here.
  for (const first of ['here', 'there']) {
    if (first === 'here') await s.run('protect', '--pause', s.at('Papers'));
    papers.status = 'paused';
    await s.run('loop');
    if (first === 'there') { papers.status = 'active'; await s.run('protect', '--pause', s.at('Papers')); }
    papers.status = 'active';
    assert.deepStrictEqual([(await s.read('loop')).read, (await s.read('loop')).read], [[], []], `paused ${first} first`);
    await s.run('protect', '--resume', s.at('Papers'));
    assert.deepStrictEqual((await s.read('loop')).read, ['Papers']);
  }
  // Stopped and added again: still the same folder, not another computer.
  await s.run('protect', s.at('Photos'));
  assert.deepStrictEqual((await s.read('loop')).read, ['Papers', 'Photos']);
  // Paused from another window while a round is on its way.
  const folder = require('../lib/sentinel-folder');
  const real = folder.checkFolder;
  const seen = [];
  t.mock.method(folder, 'checkFolder', (root, o) => { seen.push(path.basename(root)); for (const p of health.readProjects(s.deps).projects) assets.pause(p.id, 'here', s.deps); return real(root, o); });
  await s.run('loop');
  assert.strictEqual(seen.length, 1);
  folder.checkFolder.mock.restore();
  for (const n of ['Papers', 'Photos']) await s.run('protect', '--resume', s.at(n));
  // Removed on the website while its check runs. Nothing of it is saved there, and it stays that way once online is off.
  const n = a.checks.length;
  t.mock.method(folder, 'checkFolder', (root, o) => { papers.status = 'removed'; return real(root, o); });
  await s.run('loop');
  folder.checkFolder.mock.restore();
  assert.deepStrictEqual(a.checks.slice(n).map((c) => c.name), ['Photos']);
  const told = a.events.length;
  assert.match((await s.read('loop')).out, /Papers is not checked: it was removed in your Atris account/);
  assert.deepStrictEqual(a.events.slice(told).filter((e) => e.repo === 'Papers'), [], 'what was removed there is not told again');
  await s.run('online', '--off');
  assert.deepStrictEqual((await s.read('loop')).read, ['Photos']);
  assert.ok(fs.existsSync(s.at('Papers/note.txt')));
});

test('each check is told once and as it went: failed, cut off, in part, and late', async (t) => {
  const s = await setup(t);
  const { a } = s;
  a.add('Papers');
  await s.run('online', '--on');
  a.down = true;
  const first = await s.read('protect', s.at('Papers'));
  assert.deepStrictEqual(first.read, [], 'nobody knows yet if it is active');
  assert.match(first.out, /could not be asked yet/);
  a.down = false;
  await s.run('loop');
  fs.renameSync(s.at('Papers'), s.at('away'));
  a.mute = true; // it arrives, and the answer does not
  await s.run('loop');
  [a.mute, a.down] = [false, true];
  await s.run('loop');
  a.down = false;
  await s.run('loop', '--timer');
  assert.deepStrictEqual(a.checks.map((c) => [c.outcome, c.covered]), [['done', 1], ['failed', 0], ['failed', 0]]);
  fs.renameSync(s.at('away'), s.at('Papers'));
  // The program is ended in the middle of a check.
  const report = assets.begin(s.project('Papers').id, s.deps);
  assert.strictEqual(typeof report, 'function');
  fs.writeFileSync(s.at('Papers/locked.zip'), Buffer.concat([Buffer.from('PK\x03\x04\x14\0\x01\0', 'latin1'), Buffer.alloc(60, 9)]));
  await s.run('loop');
  assert.deepStrictEqual(a.checks.slice(3).map((c) => [c.outcome, c.events.length > 0]), [['failed', false], ['partial', true]]);
  assert.ok(a.checks.at(-1).covered < a.checks.at(-1).total);
  // The computer was off for five days. One check runs, with its own time.
  s.age('Papers', 5);
  const late = await s.run('loop', '--timer');
  assert.match(late.out, /Papers had no check for 5 days\. this computer was off or asleep/);
  assert.strictEqual(a.checks.length, 6);
  assert.ok(Date.now() - Date.parse(a.checks[5].started_at) < 60000);
  await s.run('loop', '--timer');
  assert.strictEqual(a.checks.length, 6, 'not due again');
});

test('only the chosen checks run, and what is off is never called fine or gone', async (t) => {
  const s = await setup(t, { Papers: { 'note.txt': 'milk\n', 'wifi.txt': 'password: Tr0ub4dor-Kestrel\n' } });
  const papers = s.a.add('Papers');
  await s.run('online', '--on');
  await s.run('protect', s.at('Papers'));
  Object.assign(papers, { checks: ['agents'] });
  fs.rmSync(s.at('Papers/note.txt'));
  const ran = await s.run('loop');
  assert.match(ran.out, /1\. A password is written in a file[^]*you switched this check off/);
  const h = health.readHealth(s.project('Papers').id, s.deps);
  assert.deepStrictEqual([h.areas.find((x) => x.id === 'files').off, h.stuck], [true, false]);
  const code = (state, days, whole) => { const r = assets.outcomeOf({ kind: 'code', checked_at: new Date().toISOString(), areas: [{ id: 'files', state: 'checked', files: 2, unread: {} }, { id: 'code', state, read: 3, of: 4, whole, same: true, checked_at: new Date(Date.now() - days * DAY).toISOString() }] }, { checks: ['files', 'code'] }); return [r.outcome, r.results[1].reason]; };
  assert.deepStrictEqual([code('unchecked', 0), code('checked', 9, true), code('checked', 0, false), code('checked', 0, true)], [['partial', 'no_recent_review'], ['partial', 'no_recent_review'], ['partial', 'stopped'], ['done', undefined]], 'an old or unfinished AI review is not the check of today');
  // Code alone, where no AI ever read it.
  await s.run('protect', '--stop', s.at('Papers'));
  Object.assign(papers, { checks: ['code'] });
  await s.run('protect', s.at('Papers'));
  assert.deepStrictEqual([s.a.checks.at(-1).outcome, s.a.checks.at(-1).results[0].reason], ['partial', 'no_recent_review']);
});

test('a list of packages is compared in any folder, and what was not looked for is never done', async (t) => {
  const s = await setup(t, { Papers: { 'note.txt': 'milk\n', 'odd.qqq': Buffer.from([0, 1, 2, 0, 255, 0]), 'web/app/package-lock.json': JSON.stringify({ name: 'x', lockfileVersion: 3, packages: { '': { name: 'x' }, 'node_modules/left-pad': { version: '1.3.0', resolved: 'https://registry.npmjs.org/left-pad/-/left-pad-1.3.0.tgz' } } }) } });
  s.a.add('Papers');
  let [up, hole] = [false, false];
  s.deps.request = async (method, url, { body } = {}) => { if (!up) throw new Error('no answer'); return { status: 200, json: /querybatch/.test(url) ? { results: body.queries.map((q) => (hole && q.package.name === 'left-pad' ? { vulns: [{ id: 'GHSA-aaaa-bbbb-cccc' }] } : {})) } : { id: 'GHSA-aaaa-bbbb-cccc', summary: 'made up', database_specific: { severity: 'HIGH' }, affected: [{ package: { name: 'left-pad', ecosystem: 'npm' }, versions: ['1.3.0'] }] } }; };
  await s.run('online', '--on');
  const parts = () => { const c = s.a.checks.at(-1); return [c.outcome, ...['outcome', 'covered', 'total', 'reason'].map((k) => c.results.find((x) => x.id === 'parts')[k])]; };
  await s.run('protect', s.at('Papers'));
  assert.deepStrictEqual(parts(), ['partial', 'failed', 0, 1, 'offline']);
  up = true;
  await s.run('loop');
  assert.deepStrictEqual(parts(), ['done', 'done', 1, 1, undefined]);
  // One of their own stays here on purpose, which is no gap.
  const list = s.at('Papers/web/app/package-lock.json');
  const both = JSON.parse(fs.readFileSync(list));
  both.packages['node_modules/@shop/own'] = { version: '1.0.0', resolved: 'https://npm.shop.example/own-1.0.0.tgz' };
  fs.writeFileSync(list, JSON.stringify(both));
  await s.run('loop');
  assert.deepStrictEqual(parts(), ['done', 'done', 1, 1, 'kept_private']);
  // Nobody knows where this one is from, so it is not one of their own.
  both.packages['node_modules/who-knows'] = { version: '1.0.0' };
  fs.writeFileSync(list, JSON.stringify(both));
  await s.run('loop');
  assert.deepStrictEqual(parts(), ['partial', 'partial', 1, 2, 'source_unknown']);
  // One that was compared and had a hole is over once it is replaced, whatever else is unknown.
  const events = () => s.a.checks.at(-1).events.filter((e) => e.found_by === 'parts').map((e) => e.status);
  hole = true;
  await s.run('loop');
  assert.deepStrictEqual(events(), ['open']);
  both.packages['node_modules/left-pad'].version = '1.3.1';
  fs.writeFileSync(list, JSON.stringify(both));
  hole = false;
  await s.run('loop');
  assert.deepStrictEqual([parts()[4], ...events()], ['source_unknown', 'resolved']);
  await s.run('loop');
  assert.deepStrictEqual(events(), [], 'it was heard');
  // The person says that such names are their own.
  const file = s.at('.atris/sentinel/settings.json');
  const before = fs.readFileSync(file);
  fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(before), unnamed: 'private' }));
  await s.run('loop');
  assert.deepStrictEqual(parts(), ['done', 'done', 1, 1, 'kept_private']);
  fs.writeFileSync(file, before);
  delete both.packages['node_modules/who-knows'];
  delete both.packages['node_modules/left-pad'];
  fs.writeFileSync(list, JSON.stringify(both));
  await s.run('loop');
  assert.deepStrictEqual(parts(), ['partial', 'partial', 0, 0, 'kept_private'], 'nothing was compared');
  const h = health.readHealth(s.project('Papers').id, s.deps);
  assert.strictEqual(s.a.checks.at(-1).covered, h.areas.find((x) => x.id === 'files').read, 'only what was read is counted');
  const old = assets.outcomeOf({ ...h, looked: undefined, areas: h.areas.filter((x) => x.id !== 'parts') });
  assert.deepStrictEqual(old.results.find((x) => x.id === 'parts').outcome, 'failed');
});

test('a recheck does not make old code look read, and neither does a change after the review', async (t) => {
  const s = await repo(t);
  s.a.assets[0].checks = ['files', 'code'];
  const code = async () => { await s.run('loop'); return s.a.checks.at(-1).results.find((x) => x.id === 'code'); };
  assert.deepStrictEqual([(await code()).outcome, (await code()).covered], ['done', 2]);
  const dir = path.join(audit.auditHome(), audit.historyFolder(s.root));
  s.review(FOUND, { finished_at: new Date(Date.now() - 40 * DAY).toISOString() });
  s.review(FOUND, { mode: 'recheck', prior_run: path.join(dir, 'run-2') });
  assert.deepStrictEqual([(await code()).outcome, (await code()).reason], ['partial', 'no_recent_review']);
  s.review(FOUND);
  assert.strictEqual((await code()).outcome, 'done');
  fs.writeFileSync(path.join(s.root, 'lib/new.js'), 'module.exports = 1;\n');
  assert.strictEqual((await code()).reason, 'no_recent_review');
  s.git('config', 'status.showUntrackedFiles', 'no');
  assert.strictEqual((await code()).reason, 'no_recent_review');
  fs.rmSync(path.join(s.root, 'lib/new.js'));
  // The run a recheck was made for is gone. Its open problem is not.
  s.review(FOUND, { mode: 'recheck', prior_run: path.join(dir, 'run-99') });
  assert.match((await s.run('loop')).out, /Shell command built from the branch name/);
  assert.strictEqual((await code()).outcome, 'partial');
  s.review({ ...FOUND, verdict: 'fixed' }, { mode: 'recheck', prior_run: path.join(dir, 'run-99') });
  assert.doesNotMatch((await s.run('loop')).out, /Shell command built from the branch name/);
  assert.deepStrictEqual(s.a.checks.at(-1).events.filter((e) => e.found_by === 'code' && e.status === 'open'), []);
  // Without git, a file that changed after the review was read by nobody.
  const ref = { source_ref: { commit: null, dirty: null } };
  s.review(FOUND, { ...ref, started_at: new Date().toISOString() });
  assert.strictEqual((await code()).outcome, 'done');
  fs.appendFileSync(path.join(s.root, 'lib/run.js'), '\n');
  assert.strictEqual((await code()).outcome, 'partial');
  s.git('checkout', '-q', '.');
  // A copy has the same problem. Solved in one, it is over in that one alone.
  fs.cpSync(s.root, s.at('shop2'), { recursive: true });
  s.a.add('shop2', { checks: ['files', 'code'] });
  for (const d of [s.root, s.at('shop2')]) s.review(FOUND, {}, d);
  await s.run('protect', s.at('shop2'));
  await s.run('loop');
  s.review({ ...FOUND, verdict: 'fixed' });
  const from = s.a.checks.length;
  await s.run('loop');
  await s.run('loop');
  assert.deepStrictEqual(s.a.checks.slice(from).flatMap((c) => c.events.filter((e) => e.status === 'resolved' && e.found_by === 'code').map(() => c.name)), ['shop']);
});

test('what is gone is told by the check that did not find it, and waits for one that arrives', async (t) => {
  const s = await setup(t, { Papers: { 'note.txt': 'milk\n', 'wifi.txt': 'password: Tr0ub4dor-Kestrel\n' } });
  s.a.add('Papers');
  await s.run('online', '--on');
  await s.run('protect', s.at('Papers'));
  const lines = (status) => s.a.checks.at(-1).events.filter((e) => e.kind === 'threat' && e.status === status).map((e) => e.found_by);
  assert.deepStrictEqual([lines('open'), lines('resolved')], [['files'], []]);
  fs.rmSync(s.at('Papers/wifi.txt'));
  s.a.odd = true; // the events arrive on their own way, the report does not
  await s.run('loop');
  fs.writeFileSync(s.at('Papers/locked.zip'), Buffer.concat([Buffer.from('PK\x03\x04\x14\0\x01\0', 'latin1'), Buffer.alloc(60, 9)]));
  s.a.odd = false;
  await s.run('loop'); // in part, which proves nothing
  fs.rmSync(s.at('Papers/locked.zip'));
  await s.run('loop');
  assert.deepStrictEqual([s.a.checks.at(-1).outcome, lines('open'), lines('resolved')], ['done', [], ['files']]);
  await s.run('loop');
  assert.deepStrictEqual(lines('resolved'), [], 'once');
  // More than one report can hold: what is over goes first, and the rest with the next one.
  for (let i = 0; i < 210; i += 1) fs.writeFileSync(s.at(`Papers/w${i}.txt`), `password: Tr0ub4dor-Kestrel${i}\n`);
  await s.run('loop');
  for (let i = 0; i < 205; i += 1) fs.rmSync(s.at(`Papers/w${i}.txt`));
  const from = s.a.checks.length;
  await s.run('loop');
  await s.run('loop');
  const over = s.a.checks.slice(from).flatMap((c) => c.events.filter((e) => e.status === 'resolved' && e.kind === 'threat').map((e) => e.fingerprint));
  assert.deepStrictEqual([over.length, new Set(over).size], [205, 205]);
});

test('a name that is taken by another computer or by two folders here is not guessed', async (t) => {
  const s = await setup(t, { Papers: { 'a.txt': 'x\n' }, 'old/Papers': { 'b.txt': 'y\n' }, Photos: { 'c.txt': 'z\n' } });
  s.a.add('Papers');
  s.a.add('Photos', { last_check: { outcome: 'done' } });
  await s.run('online', '--on');
  const r = await s.run('protect', s.at('Papers'), s.at('old/Papers'), s.at('Photos'));
  assert.match(r.out, /more than one folder here is called "Papers"/);
  assert.match(r.out, /another computer already reports as "Photos"/);
  assert.strictEqual(s.a.checks.length, 0);
  s.a.add('Laptop Photos');
  await s.run('protect', s.at('Photos'), '--as', 'Laptop Photos');
  assert.deepStrictEqual(s.a.checks.map((c) => c.name), ['Laptop Photos']);
  assert.ok(s.a.events.filter((e) => e.kind === 'scan_finished').some((e) => e.repo === 'Laptop-Photos'));
});

const OLD = "'use strict';\nconst safeName = (name) => typeof name === 'string';\nmodule.exports = { safeName };\n";
const NEW = "'use strict';\nconst safeName = (name) => typeof name === 'string' && /^[a-z0-9-]+$/.test(name);\nmodule.exports = { safeName };\n";
const probe = (name, is) => `const assert = require('node:assert');\nrequire('node:test')('${is}', () => { assert.strictEqual(require('../lib/run').safeName('${name}'), ${is}); });\n`;
const FOUND = { verdict: 'confirmed', fingerprint: 'command-injection/lib/run.js/safeName', title: 'Shell command built from the branch name', attack_class: 'command-injection', description: 'The name of a branch reaches a shell.', root_cause: 'no check', intended_behavior: 'only plain names pass', attacker: 'someone who names a branch', impact: 'runs commands as the user', trace: [{ kind: 'sink', file: 'lib/run.js', line: 2, description: 'accepts any string', code: 'const safeName' }], conditions: [], severity: { overall: 'high' }, remediation: { strategy: 'allow only [a-z0-9-]', summary: 'Allow only plain characters', regression_test: 'a semicolon is refused' } };

// A made-up repository with one confirmed finding and a fix from `atris sentinel fix`.
async function repo(t) {
  const s = await setup(t, { shop: { 'package.json': '{"name":"shop","version":"1.0.0","scripts":{"test":"node --test test/*.test.js"}}', 'lib/run.js': OLD, 'test/base.test.js': probe('ok-1', true) } });
  const root = s.at('shop');
  const git = (...argv) => execFileSync('git', argv, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git('init', '-q', '-b', 'main');
  for (const [k, v] of [['user.email', 'test@example.com'], ['user.name', 'Test'], ['commit.gpgsign', 'false']]) git('config', k, v);
  const commit = (msg) => { git('add', '-A'); git('commit', '-q', '-m', msg); return git('rev-parse', 'HEAD'); };
  commit('init');
  let n = 0;
  const review = (rec, o = {}, of = root) => { const dir = path.join(audit.auditHome(), audit.historyFolder(of), `run-${n += 1}`); fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(path.join(dir, 'run-metadata.json'), JSON.stringify({ profile: 'quick', run_status: 'complete', coverage: { in_scope: 2, fresh: 2, carried: 0 }, finished_at: new Date().toISOString(), source_ref: { commit: git('rev-parse', 'HEAD'), dirty: false }, ...o })); fs.writeFileSync(path.join(dir, 'findings.json'), JSON.stringify([rec])); };
  review(FOUND);
  const makeFix = async (files = { 'lib/run.js': NEW, 'test/fix.test.js': probe('x;y', false) }) => {
    const [log, err] = [console.log, console.error];
    console.log = console.error = () => {};
    try { return await fixCommand(['--all-open'], { ...s.deps, root, token: '', env: { ...process.env, HOME: s.at() }, available: () => true, log() {}, runBuilder: async ({ root: wt }) => { for (const [f, text] of Object.entries(files)) fs.writeFileSync(path.join(wt, f), text); return { ok: true, stdout: '{"summary":"ok","test_files":["test/fix.test.js"]}' }; }, runChecker: async () => ({ ok: true, stdout: '{"verdict":"fixed","reason":"closed"}' }) }); } finally { console.log = log; console.error = err; }
  };
  s.a.add('shop', { kind: 'repository' });
  await s.run('protect', root);
  await s.run('online', '--on');
  const branch = () => git('for-each-ref', '--format=%(refname:short)', 'refs/heads/sentinel/');
  return { ...s, root, git, commit, review, makeFix, branch };
}

test('a fix waits for a yes, nothing is merged before or after it, and only a new review calls it closed', async (t) => {
  const s = await repo(t);
  const { a, git } = s;
  assert.strictEqual(await s.makeFix(), 0);
  const main = git('rev-parse', 'main');
  const whole = () => [git('rev-parse', 'main'), git('status', '--porcelain'), git('branch', '--show-current')];
  const before = whole();
  const wait = await s.run('loop');
  assert.match(wait.out, /the fix for "Shell command built from the branch name" in shop waits for your answer: /);
  assert.strictEqual(a.proposals.length, 1);
  const [p] = a.proposals;
  assert.deepStrictEqual([p.tests, p.base_commit, p.commit, p.why], ['passed', main, git('rev-parse', s.branch()), 'Allow only plain characters.']);
  assert.match(p.diff, /\+const safeName = [^]*test\/fix\.test\.js/);
  assert.deepStrictEqual(a.checks.at(-1).events.filter((e) => e.found_by === 'code').map((e) => [e.fingerprint, e.severity, e.status]), [[p.fingerprint, 'high', 'open']], 'the problem and its fix are one thing there');
  await s.run('loop');
  assert.strictEqual(a.proposals.length, 1, 'sent once');
  a.decide(0, 'approved');
  const yes = await s.run('loop');
  assert.ok(yes.out.includes(`Kalyan said yes to the fix for "Shell command built from the branch name" in shop. nothing was merged. to take it:\n    git -C ${s.root} merge --ff-only ${p.commit}`), yes.out);
  git('reflog', 'expire', '--expire=now', '--all'); // git forgets by itself after a while
  await s.run('loop', '--timer');
  assert.deepStrictEqual([a.proposals.length, a.proposals[0].status], [1, 'approved'], 'the yes stays');
  assert.deepStrictEqual(whole(), before);
  assert.ok(!a.calls.some((c) => c.includes('decision')), 'the computer never answers for a person');
  // A branch put on the fix, or the fix branch itself, is not the code.
  git('branch', 'mine', p.commit);
  git('switch', '-q', s.branch());
  s.review({ ...FOUND, verdict: 'fixed' });
  const away = await s.run('loop');
  assert.match(away.out, /said yes to the fix[^]*to take it, go to main first:/);
  assert.deepStrictEqual([a.proposals.length, a.proposals[0].merged_at, a.verified], [1, undefined, []]);
  git('switch', '-q', 'main');
  s.review(FOUND);
  git('merge', '-q', '--ff-only', p.commit); // what the person was told to run
  const merged = await s.run('loop');
  assert.match(merged.out, /is in your code \(main\)\. nobody checked yet if that closed it\. this does, with your own AI: atris sentinel recheck/);
  assert.strictEqual(a.proposals[0].merged_at, 'now');
  s.review(FOUND); // it only carried the finding along
  await s.run('loop');
  assert.deepStrictEqual(a.verified, []);
  s.review({ ...FOUND, verified_by: [{ engine: 'claude', agent_id: 'a-01' }] });
  assert.match((await s.run('loop')).out, /the last review still found the problem/);
  s.review({ ...FOUND, verdict: 'fixed' }, { mode: 'recheck', prior_run: '/nowhere' }); // it read this one problem and no other code
  a.odd = true;
  assert.match((await s.run('loop')).out, /the last review calls it closed\. your Atris account says so after the next check/);
  a.odd = false;
  assert.match((await s.run('loop')).out, /a review after that found the problem closed/);
  assert.deepStrictEqual(a.verified.map((v) => [v.outcome, v.commit]), [['still_open', p.commit], ['closed', p.commit]]);
});

test('a review that did not look at the place of a fix never closes it, and the problem stays open in the account', async (t) => {
  const { RUNS, standIn } = require('./helpers/review-stand-in');
  const s = await repo(t);
  const { a, git, root } = s;
  for (const dir of ['app', 'web']) fs.mkdirSync(path.join(root, dir));
  for (const file of ['app/run', 'web/pay', 'web/login']) fs.writeFileSync(path.join(root, `${file}.js`), RUNS(path.basename(file)));
  s.commit('web');
  a.assets[0].checks = ['files', 'code'];
  fs.rmSync(path.join(audit.auditHome(), audit.historyFolder(root)), { recursive: true });
  // Real reviews of a real repository. Only the AI is a stand-in.
  const review = ({ hole, ...o } = {}) => audit.runAudit({ root, hunter: 'codex', verifier: 'claude', runJobs: standIn({ hole }), ...o });
  const recheck = (says) => audit.runRecheck({ root, verifier: 'claude', runJobs: standIn({ says }) });
  const CLOSED = "  return execFileSync('echo', [t.title]).toString();";
  const now = () => { const c = a.checks.at(-1); const r = c.results.find((x) => x.id === 'code'); return [c.events.filter((e) => e.fingerprint === a.proposals[0].fingerprint).map((e) => e.status), a.verified.map((v) => v.outcome), r.outcome]; };
  await review({ hole: 'web/pay.js' });
  assert.strictEqual(await s.makeFix({
    'web/pay.js': `const { execFileSync } = require('child_process');\nfunction pay(t) {\n${CLOSED}\n}\nmodule.exports = { pay };\n`,
    'test/fix.test.js': "const { pay } = require('../web/pay');\nrequire('node:test')('a title is only text', () => require('node:assert').strictEqual(String(pay({ title: 'a; echo b' })).trim(), 'a; echo b'));\n",
  }), 0);
  await s.run('loop');
  assert.deepStrictEqual(now(), [['open'], [], 'done']);
  a.decide(0, 'approved');
  await review({ scope: ['app'] });
  assert.match((await s.run('loop')).out, / merge --ff-only /, 'what to do with the yes is still said');
  assert.deepStrictEqual(now(), [['open'], [], 'partial']);
  git('merge', '-q', '--ff-only', a.proposals[0].commit);
  for (const o of [{ scope: ['app'] }, { budget: 2 }, { scope: ['app'] }]) {
    await review(o);
    assert.match((await s.run('loop')).out, /nobody checked yet if that closed it/);
    assert.deepStrictEqual(now(), [['open'], [], 'partial'], JSON.stringify(o));
  }
  await recheck(); // no clear answer
  await s.run('loop');
  assert.deepStrictEqual(now(), [['open'], [], 'partial']);
  await recheck({ status: 'fixed', reason: 'no shell reads the title', closing_line: { file: 'web/pay.js', line: 3, code: CLOSED } });
  await s.run('loop');
  assert.deepStrictEqual([a.verified.map((v) => v.outcome), now()[0].filter((x) => x === 'open')], [['closed'], []]);
  await review({ scope: ['app'] });
  await s.run('loop');
  assert.deepStrictEqual([a.verified.length, now()[0].filter((x) => x === 'open')], [1, []], 'and it stays closed');
});

test('a yes counts for exactly the change and the code it was given for', async (t) => {
  const s = await repo(t);
  const { a, git } = s;
  await s.makeFix();
  await s.run('loop');
  a.decide(0, 'approved');
  a.proposals[0].diff_sha256 = sha('something else');
  const odd = await s.run('loop');
  assert.match(odd.out, /the yes in your account is for another change, so it does not count/);
  assert.doesNotMatch(odd.out, / merge /);
  // Somebody changes the branch after its tests ran.
  git('switch', '-q', s.branch());
  fs.appendFileSync(path.join(s.root, 'lib/run.js'), '// more\n');
  s.commit('more');
  git('switch', '-q', 'main');
  const more = await s.run('loop');
  assert.match(more.out, /its branch holds more than the one change Sentinel made/);
  assert.strictEqual(a.proposals.length, 1, 'a page would show the last change only');
  // The same commit with other lines, dated back to before its tests.
  git('branch', '-D', s.branch());
  await s.makeFix();
  const when = git('show', '-s', '--format=%cI', s.branch());
  git('switch', '-q', s.branch());
  fs.appendFileSync(path.join(s.root, 'lib/run.js'), '// other\n');
  execFileSync('git', ['commit', '-qa', '--amend', '--no-edit'], { cwd: s.root, env: { ...process.env, GIT_COMMITTER_DATE: when } });
  git('switch', '-q', 'main');
  assert.match((await s.run('loop')).out, /was changed after its tests ran, so nobody can say yes to it/);
  assert.strictEqual(a.proposals.at(-1).tests, 'not_run');
  // A new fix, a real yes, and then the code moves on.
  git('branch', '-D', s.branch());
  await s.makeFix();
  await s.run('loop');
  a.decide(a.proposals.length - 1, 'approved');
  assert.match((await s.run('loop')).out, / merge --ff-only /);
  fs.writeFileSync(path.join(s.root, 'readme.txt'), 'hello\n');
  s.commit('main moves on');
  const old = await s.run('loop');
  assert.match(old.out, /was made for an older version of your code, so nothing should be merged/);
  assert.doesNotMatch(old.out, / merge /);
  assert.strictEqual(a.proposals.at(-1).status, 'waiting');
  // Turned down: not asked again for the same change.
  a.decide(a.proposals.length - 1, 'rejected');
  const count = a.proposals.length;
  await s.run('loop');
  assert.match((await s.run('loop')).out, /was turned down by Kalyan/);
  assert.strictEqual(a.proposals.length, count);
});

test('the lines of a fix stay here without a yes to that, with a key in them, and while the folder is paused', async (t) => {
  const s = await repo(t);
  const { a, git } = s;
  await s.makeFix();
  const live = await page.serve({ deps: s.deps, check: () => {} }); // its button promises that no file ever goes along
  t.after(() => live.close());
  await fetch(`${live.url}online`, { method: 'POST', headers: { Origin: new URL(live.url).origin, 'Content-Type': 'application/json' }, body: '{"on":true}' });
  assert.match((await s.run('loop')).out, /was not sent, because you did not switch that on/);
  await s.run('online', '--on', '--no-fixes');
  await s.run('loop');
  await s.run('protect', '--pause', s.root);
  await s.run('online', '--on');
  assert.doesNotMatch((await s.read('loop')).out, /the fix for/);
  assert.strictEqual(a.proposals.length, 0);
  await s.run('protect', '--resume', s.root);
  await s.run('loop');
  assert.strictEqual(a.proposals.length, 1);
  const PEM = 'MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7VJTUt9Us8cKj\n';
  for (const [text, why] of [['// password: "Tr0ub4dor-Kestrel-91"\n', 'looks like a password'], ['DB_PASSWORD=Tr0ub4dor-Kestrel-91\n', 'looks like a password'], [PEM, 'looks like a password'], ['a\u200bb\n', 'not be shown as text'], ['// safe\rhidden\n', 'not be shown as text'], ['// \x1b[2K\n', 'not be shown as text']]) {
    git('branch', '-D', s.branch());
    await s.makeFix({ 'lib/run.js': NEW, 'notes.txt': text, 'test/fix.test.js': probe('x;y', false) });
    assert.match((await s.run('loop')).out, new RegExp(`stays on this computer, because [^.]*${why.replace('not be', 'can not be')}`), JSON.stringify(text));
    assert.strictEqual(a.proposals.length, 1, JSON.stringify(text));
  }
  // Lines that end as on Windows can be read well.
  git('branch', '-D', s.branch());
  await s.makeFix({ 'lib/run.js': NEW.replaceAll('\n', '\r\n'), 'test/fix.test.js': probe('x;y', false) });
  await s.run('loop');
  assert.ok(a.proposals.at(-1).diff.includes('\r\n'));
  // Removed there and added again: all of it is new there, and so is the fix.
  Object.assign(a.assets[0], { status: 'removed' });
  a.proposals.length = 0;
  await s.run('loop');
  a.add('shop', { kind: 'repository' });
  await s.run('loop');
  assert.deepStrictEqual(a.proposals.map((p) => p.asset_id), ['as-2']);
  git('branch', '-D', s.branch());
  await s.makeFix();
  a.refuse = 422;
  assert.match((await s.run('loop')).out, /stays on this computer, because Atris did not take it/);
  const n = a.calls.length;
  await s.run('loop');
  assert.ok(!a.calls.slice(n).includes('POST /sentinel/proposals'), 'not tried every hour');
});

test('a pause ends the reading before the next file and the next question to an AI', async (t) => {
  const many = Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`m${i}.txt`, `letter ${i}\n`]));
  const s = await setup(t, { Papers: many });
  s.a.add('Papers');
  await s.run('online', '--on');
  const folder = require('../lib/sentinel-folder');
  const real = folder.checkFolder;
  let read = 0;
  t.mock.method(folder, 'checkFolder', (root, o) => real(root, { ...o, onFile: async2(o.onFile) }));
  const async2 = (onFile) => (i, n) => { read = i; if (i === 5) assets.pause(s.project('Papers').id, 'here', s.deps); return i < 5 || onFile(n, n); }; // each file counts as a while
  const r = await s.run('protect', s.at('Papers'));
  folder.checkFolder.mock.restore();
  assert.deepStrictEqual([read, health.readHealth(s.project('Papers').id, s.deps)], [5, null], 'nothing of it is kept');
  assert.match(r.out, /the check of Papers was stopped: paused/);
  assert.deepStrictEqual(s.a.checks.map((c) => [c.outcome, c.results.map((x) => x.reason)]), [['failed', ['stopped', 'stopped', 'stopped']]]);
  // The same while an AI is asked about one letter after the other.
  await s.run('protect', '--resume', s.at('Papers'));
  await s.run('loop');
  let asked = 0;
  for (const how of ['server', 'program']) {
    asked = 0;
    assets.pause(s.project('Papers').id, '', s.deps);
    s.deps.aiRequest = async () => { asked += 1; return { status: 200, json: {} }; };
    s.deps.env = { KEY: 'x' };
    s.deps.load = (name) => (name === 'sentinel-ai' ? { aiState: () => null, secondLook: async (p, seen, deps) => { for (let i = 0; i < 9; i += 1) { if (i === 3) assets.pause(p.id, 'here', s.deps); if (how === 'server') await deps.aiRequest(); else { assert.ok(deps.env.KEY); asked += 1; } } } } : null);
    await s.run('loop');
    assert.strictEqual(asked, 3, how);
    assert.ok(!health.readHealth(s.project('Papers').id, s.deps).areas.some((x) => x.id === 'ai'));
  }
});

test('a report that Atris refuses stays here, and damaged or locked notes stop no check', async (t) => {
  const s = await setup(t);
  const { a } = s;
  a.add('Papers');
  a.add('Photos');
  await s.run('online', '--on');
  a.odd = true;
  const r = await s.run('protect', s.at('Papers'));
  assert.match(r.out, /Atris could not read the result of 1 check, so the page does not show it\. it is kept on this computer/);
  const reports = path.join(health.base(s.deps), 'reports');
  assert.strictEqual(fs.readdirSync(reports).length, 1);
  a.odd = false;
  const n = a.calls.length;
  await s.run('protect', s.at('Photos'));
  assert.strictEqual(a.calls.slice(n).filter((c) => c.endsWith('/checks')).length, 1, 'the same version does not try it every hour');
  for (const f of fs.readdirSync(reports)) { const x = JSON.parse(fs.readFileSync(path.join(reports, f))); fs.writeFileSync(path.join(reports, f), JSON.stringify({ ...x, refused: '0.0.1' })); }
  await s.run('loop');
  assert.deepStrictEqual([fs.readdirSync(reports).length, a.checks.filter((c) => c.name === 'Papers').length], [0, 2], 'a newer one does');
  a.uninvited = true; // a 404 is no removal
  const off = await s.read('loop');
  assert.match(off.out, /this Atris account does not have Sentinel online\. results are kept on this computer/);
  assert.deepStrictEqual([off.read, fs.readdirSync(reports).length], [['Papers', 'Photos'], 2]);
  a.uninvited = false;
  await s.run('loop');
  assert.strictEqual(fs.readdirSync(reports).length, 0);
  fs.writeFileSync(path.join(health.base(s.deps), 'assets.json'), '{"us');
  assert.deepStrictEqual((await s.read('loop')).read, ['Papers', 'Photos'], 'it knows its folders again');
  fs.rmSync(reports, { recursive: true });
  fs.writeFileSync(reports, 'not a folder');
  const shut = await s.read('loop');
  assert.deepStrictEqual(shut.read, ['Papers', 'Photos']);
  assert.match(shut.out, /your Atris account may not hear of a check, because it could not be noted/);
});
