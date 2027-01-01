'use strict';

// Protecting a folder: the health it saves, the timer, the signed record and
// the dashboard page with its buttons.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { homeCommand, notify } = require('../commands/sentinel-home');
const health = require('../lib/sentinel-health');
const page = require('../lib/sentinel-dashboard');
const record = require('../lib/sentinel-record');

const SECRET = 'Tr0ub4dor-Kestrel';
// A home of its own, a folder in it, and a fake timer that remembers.
function setup(t, files = { 'wifi.txt': `password: ${SECRET}\n`, 'menu.txt': 'soup\n' }) {
  const homeDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'atris-home-')));
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
  const dir = path.join(homeDir, 'cafe');
  fs.mkdirSync(dir);
  for (const [f, body] of Object.entries(files)) fs.writeFileSync(path.join(dir, f), body);
  const cron = { text: '', fail: {} }; // fail: what a crontab or launchctl call answers instead
  const spawn = (cmd, [word], o = {}) => { if (cron.fail[word]) return cron.fail[word]; if (word === '-') cron.text = o.input; return { status: 0, stdout: cron.text }; };
  const said = [];
  const deps = { homeDir, recordHome: path.join(homeDir, 'audit'), platform: 'linux', spawn, tty: false, notify: (...a) => said.push(a) };
  const run = async (word, ...argv) => {
    const out = [];
    const [log, err] = [console.log, console.error];
    console.log = (x) => out.push(String(x)); console.error = console.log;
    try { return { code: await homeCommand(word, argv, deps), out: out.join('\n') }; } finally { console.log = log; console.error = err; }
  };
  const project = () => health.readProjects(deps).projects[0];
  const alter = (id, change) => { const f = path.join(homeDir, '.atris', 'sentinel', 'health', `${id}.json`); fs.writeFileSync(f, change === '' ? '' : JSON.stringify({ ...JSON.parse(fs.readFileSync(f, 'utf8')), ...change })); };
  return { homeDir, dir, deps, cron, said, run, project, alter };
}
const HOUR = 3600000;
const before = (hours) => ({ checked_at: new Date(Date.now() - hours * HOUR).toISOString() });
// What a folder reader answers, for the cases no real folder can make here.
function reader(t, answer) {
  const folder = require('../lib/sentinel-folder');
  const real = folder.checkFolder;
  t.after(() => { folder.checkFolder = real; });
  folder.checkFolder = (root, o) => answer(root, () => real(root, o));
  return folder;
}

test('protect checks a folder, sets a timer once and says how to stop it', async (t) => {
  const s = setup(t);
  const first = await s.run('protect', s.dir);
  assert.strictEqual(first.code, 1);
  for (const words of ['1 thing needs you', 'wifi.txt, line 1', 'Change the password now', 'checks again every day', 'sentinel loop --off']) assert.ok(first.out.replace(/"/g, '').includes(words), `says: ${words}`);
  assert.ok(!first.out.includes(SECRET));
  assert.match(s.cron.text, /sentinel' 'loop' '--timer'/);
  const again = await s.run('protect', s.dir);
  assert.ok(again.out.includes('already looking after'));
  assert.strictEqual(health.readProjects(s.deps).projects.length, 1);
  // Nothing on disk repeats the password, and only this account can read it.
  const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]));
  for (const f of [...walk(path.join(s.homeDir, '.atris')), ...walk(s.deps.recordHome)]) {
    assert.ok(!fs.readFileSync(f, 'utf8').includes(SECRET), `${f} repeats the password`);
    if (f.includes(`${path.sep}sentinel${path.sep}`)) assert.strictEqual(fs.statSync(f).mode & 0o077, 0, `${f} is open to others`);
  }
  const stop = await s.run('protect', '--stop', s.dir);
  assert.strictEqual(stop.code, 0);
  assert.strictEqual(s.cron.text, '');
  assert.ok(fs.existsSync(path.join(s.dir, 'wifi.txt')));
});

test('a timed check speaks up about something new, once, and waits until it is due', async (t) => {
  const s = setup(t, { 'menu.txt': 'soup\n' });
  await s.run('protect', s.dir);
  fs.writeFileSync(path.join(s.dir, 'new.txt'), `password: ${SECRET}\n`);
  await s.run('loop', '--timer');
  assert.deepStrictEqual(s.said, [], 'it was checked a moment ago');
  s.alter(s.project().id, before(-24 * 3650)); // a clock that was wrong, so it is due as well
  await s.run('loop', '--timer');
  assert.deepStrictEqual(s.said, [['Sentinel: cafe', 'A password is written in a file']]);
  await s.run('loop');
  assert.strictEqual(s.said.length, 1);
  const h = health.readHealth(s.project().id, s.deps);
  assert.deepStrictEqual(h.events.map((e) => e.say), ['First check. Nothing to fix now', 'New: A password is written in a file']);
  fs.rmSync(path.join(s.dir, 'new.txt'));
  const after = await s.run('loop');
  assert.deepStrictEqual([after.code, health.readHealth(s.project().id, s.deps).events.at(-1).say], [0, 'Gone: A password is written in a file']);
});

test('a Mac that keeps Documents closed is asked at once, and a no is told with the way to change it', async (t) => {
  const s = setup(t, { 'menu.txt': 'soup\n' });
  const real = Object.getOwnPropertyDescriptor(process, 'platform');
  t.after(() => Object.defineProperty(process, 'platform', real));
  Object.defineProperty(process, 'platform', { value: 'darwin' });
  s.deps.platform = 'darwin';
  const dir = path.join(s.homeDir, 'Documents');
  fs.renameSync(s.dir, dir);
  assert.match((await s.run('protect', dir)).out, /your Mac may now ask if node may open your files/);
  const agents = path.join(s.homeDir, 'Library', 'LaunchAgents');
  assert.match(fs.readFileSync(path.join(agents, fs.readdirSync(agents)[0]), 'utf8'), /<key>RunAtLoad<\/key><true\/>/);
  const list = fs.readdirSync;
  let [opened, shut] = [0, false];
  t.mock.method(fs, 'readdirSync', (at, o) => {
    if (at !== dir) return list(at, o);
    opened += 1;
    if (shut) throw Object.assign(new Error('operation not permitted'), { code: 'EPERM' });
    return list(at, o);
  });
  await s.run('loop', '--timer');
  assert.strictEqual(opened, 1, 'opened, although no check is due yet');
  shut = true;
  for (let i = 0; i < 2; i += 1) { s.alter(s.project().id, before(48)); await s.run('loop', '--timer'); }
  assert.deepStrictEqual(s.said, [['Sentinel: Documents', 'This folder could not be checked. The dashboard says why.']], 'told once');
  const [p] = page.state(s.deps).projects;
  assert.deepStrictEqual([p.state, p.say], ['unchecked', 'Not checked: your Mac did not let Sentinel open the folder.']);
  assert.match(p.not_checked.join('\n'), /^1 folder your Mac did not let Sentinel open\. To allow it, open System Settings, Privacy & Security, Files & Folders, .*node.*$/);
});

test('two checks never run at once, and a lock left behind does not block', async (t) => {
  const s = setup(t);
  await s.run('protect', s.dir);
  const file = path.join(s.homeDir, '.atris', 'sentinel', 'loop.lock');
  fs.writeFileSync(file, '');
  assert.deepStrictEqual(await s.run('loop'), { code: 3, out: '  a check is running already.' });
  fs.writeFileSync(file, String(process.pid));
  assert.deepStrictEqual(await s.run('loop'), { code: 3, out: '  a check is running already.' });
  fs.writeFileSync(file, '999999999');
  assert.strictEqual((await s.run('loop')).code, 1);
  assert.ok(!fs.existsSync(file));
});

test('each check that says something new joins the signed record, without file names', async (t) => {
  const s = setup(t);
  await s.run('protect', s.dir);
  await s.run('loop');
  fs.rmSync(path.join(s.dir, 'wifi.txt'));
  await s.run('loop');
  const file = record.recordPath(s.dir, s.deps);
  const entries = record.readEntries(file);
  assert.deepStrictEqual(entries.map((e) => [e.kind, e.findings.map((f) => f.status).join()]), [['folder', 'open'], ['folder', 'fixed']]);
  assert.ok(!fs.readFileSync(file, 'utf8').includes('wifi.txt'));
});

test('what could not be checked is never called fine', async (t) => {
  const s = setup(t);
  await s.run('protect', s.dir);
  const { id } = s.project();
  fs.renameSync(s.dir, `${s.dir}-moved`);
  await s.run('loop');
  const st = page.state(s.deps).projects[0];
  assert.strictEqual(st.state, 'needs', 'the old problem is still there, not gone');
  assert.ok(st.not_checked.some((x) => x.includes('not there any more')));
  health.markFine(id, st.fix_now[0].id, true, s.deps);
  assert.strictEqual(page.state(s.deps).projects[0].state, 'unchecked');
  assert.strictEqual(page.state(s.deps, new Date(Date.now() + 30 * 86400000)).projects[0].state, 'unchecked');
});

test('a file name can not become a command or a tag', async (t) => {
  const name = '<img src=x onerror=alert(1)>$(touch x)".txt';
  const s = setup(t, { [name]: `password: ${SECRET}\n` });
  await s.run('protect', s.dir);
  const html = page.pageHtml(page.state(s.deps));
  assert.ok(!html.includes('<img'));
  assert.ok(!/(?:src|href)=["']?https?:/i.test(html), 'the page loads nothing from outside');
  const calls = [];
  notify('Sentinel', name, { platform: 'darwin', run: (cmd, args) => calls.push([cmd, args.at(-1), args.slice(0, -1).some((a) => a.includes('touch'))]) });
  assert.deepStrictEqual(calls, [['osascript', name, false]]);
});

// One request to the live page, as any program or web page could send it.
function ask(url, { method = 'GET', headers = {}, body } = {}) {
  const u = new URL(url);
  return new Promise((resolve, reject) => {
    const r = http.request({ host: u.hostname, port: u.port, path: u.pathname, method, headers: { Host: u.host, ...headers } }, (res) => { let text = ''; res.on('data', (c) => { text += c; }); res.on('end', () => resolve({ code: res.statusCode, text, headers: res.headers })); });
    r.on('error', reject);
    r.end(body);
  });
}

test('the live page answers only itself', async (t) => {
  const s = setup(t);
  await s.run('protect', s.dir);
  const live = await page.serve({ deps: s.deps, check: async () => {}, show: () => {} });
  t.after(() => live.close());
  const { origin } = new URL(live.url);
  const { id } = s.project();
  const finding = page.state(s.deps).projects[0].fix_now[0].id;
  const post = (headers, body = { id, finding, fine: true }) => ask(`${live.url}fine`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
  assert.strictEqual(new URL(live.url).hostname, '127.0.0.1');
  assert.strictEqual((await ask(live.url)).code, 200);
  assert.strictEqual((await ask(`${origin}/`)).code, 404, 'without the key');
  assert.strictEqual((await ask(`${origin}/${'A'.repeat(32)}/`)).code, 404, 'with another key');
  assert.strictEqual((await ask(live.url, { headers: { Host: 'evil.example' } })).code, 403, 'under another name');
  assert.strictEqual((await post({})).code, 403, 'from no page');
  assert.strictEqual((await post({ Origin: 'https://evil.example' })).code, 403, 'from another page');
  assert.strictEqual((await post({ Origin: origin, 'Content-Type': 'text/plain' })).code, 403, 'as a plain form');
  assert.strictEqual(page.state(s.deps).projects[0].fix_now.length, 1, 'nothing changed so far');
  assert.strictEqual((await post({ Origin: origin })).code, 200);
  assert.strictEqual(page.state(s.deps).projects[0].fix_now.length, 0);
  assert.strictEqual((await ask(`${live.url}constructor`, { method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' }, body: '{}' })).code, 404);
  assert.match((await ask(live.url)).headers['x-frame-options'], /DENY/);
});

test('a harmful file is moved away and comes back exactly as it was', async (t) => {
  const bad = Buffer.concat([Buffer.from('MZ'), Buffer.alloc(58), Buffer.from([64, 0, 0, 0]), Buffer.from('PE\0\0'), Buffer.alloc(200, 7)]);
  const s = setup(t, { 'photo.jpg': bad, 'wifi.txt': `password: ${SECRET}\n` });
  await s.run('protect', s.dir);
  const { id } = s.project();
  const of = (rule) => page.state(s.deps).projects[0].fix_now.find((f) => f.rule === rule).id;
  assert.throws(() => page.setAside(id, of('password'), s.deps), /yours to keep/);
  const file = path.join(s.dir, 'photo.jpg');
  const { id: slot } = page.setAside(id, of('program-in-disguise'), s.deps);
  assert.ok(!fs.existsSync(file));
  assert.strictEqual(page.readAside(s.deps)[0].from, file);
  fs.writeFileSync(file, 'a new photo');
  assert.throws(() => page.putBack(slot, s.deps), /already/);
  assert.strictEqual(fs.readFileSync(file, 'utf8'), 'a new photo');
  fs.rmSync(file);
  page.putBack(slot, s.deps);
  assert.ok(fs.readFileSync(file).equals(bad));
  // A link put in its place would move a file from somewhere else.
  fs.renameSync(file, path.join(s.homeDir, 'elsewhere'));
  fs.symlinkSync(path.join(s.homeDir, 'elsewhere'), file);
  assert.throws(() => page.setAside(id, of('program-in-disguise'), s.deps), /somewhere else/);
  assert.ok(fs.existsSync(path.join(s.homeDir, 'elsewhere')));
});

test('an AI gets the same state as a person, with a message it can act on', async (t) => {
  const s = setup(t);
  await s.run('protect', s.dir);
  const st = JSON.parse((await s.run('dashboard', '--json')).out);
  assert.deepStrictEqual([st.headline, st.projects[0].fix_now[0].file, st.projects[0].checked[0].say], ['1 thing needs you.', 'wifi.txt', 'read 2 of 2 files']);
  const msg = page.askFor(st.projects[0], st.projects[0].fix_now[0]);
  assert.ok(msg.includes('wifi.txt') && msg.includes('do not ask me for a password'));
  assert.strictEqual((await s.run('dashboard', 'nothing-here')).code, 2);
  assert.strictEqual((await s.run('loop', '--every', 'minute')).code, 2);
});

test('an outside part with a known hole says what to do, and admits when the public list did not answer', async (t) => {
  const lock = { name: 'shop', lockfileVersion: 3, packages: { '': { name: 'shop', dependencies: { lodash: '4.17.15' } }, 'node_modules/lodash': { version: '4.17.15' } } };
  const s = setup(t, { 'package.json': JSON.stringify({ name: 'shop', dependencies: { lodash: '4.17.15' } }), 'package-lock.json': JSON.stringify(lock) });
  const hole = { id: 'GHSA-p6mc-m468-83gw', database_specific: { severity: 'HIGH' }, affected: [{ package: { ecosystem: 'npm', name: 'lodash' }, ranges: [{ type: 'SEMVER', events: [{ introduced: '3.7.0' }, { fixed: '4.17.19' }] }] }] };
  let answers = 9;
  s.deps.request = async (method, url, { body } = {}) => {
    if (!url.endsWith('/querybatch')) return { status: 200, json: hole };
    if (answers-- <= 0) throw new Error('no network');
    return { status: 200, json: { results: body.queries.map((q) => (q.version === '4.17.15' ? { vulns: [{ id: hole.id }] } : {})) } };
  };
  assert.match((await s.run('protect', s.dir, '--no-timer')).out, /lodash 4\.17\.15[^]*update lodash to 4\.17\.19/);
  answers = 1;
  assert.match((await s.run('loop')).out, /A newer lodash is out, but the public list did not answer/);
  answers = 0;
  const offline = (await s.run('loop')).out;
  assert.match(offline, /Outside parts: could not reach the public list/);
  assert.match(offline, /lodash 4\.17\.15/, 'a hole found before is not called gone by a check that could not look');
});

test('a timer list that can not be read or written keeps every line of the person', async (t) => {
  const s = setup(t);
  const mine = 'MAILTO=""\n\n# not the timer: ATRIS_SENTINEL_LOOP_0 in here\n0 9 * * * /home/ren\xe9/backup.sh';
  const no = { status: 1, stdout: '', stderr: 'crontab: Permission denied' };
  for (const [word, answer] of [['-l', no], ['-l', { status: null, stdout: 'MAILTO=""', error: new Error('spawnSync crontab ETIMEDOUT') }], ['-l', { status: 1, stderr: 'some new words' }], ['-', no]]) {
    Object.assign(s.cron, { text: mine, fail: { [word]: answer } });
    const { out } = await s.run('protect', s.dir);
    assert.deepStrictEqual([s.cron.text, /checks again every/.test(out), /can not check again by itself: .*(?:Permission|ETIMEDOUT|new words)/.test(out)], [mine, false, true], out);
  }
  s.cron.fail = {};
  assert.match((await s.run('protect', s.dir)).out, /checks again every day/);
  assert.ok(s.cron.text.startsWith(`${mine}\n0 `));
  s.cron.fail = { '-l': no };
  assert.match((await s.run('loop', '--off')).out, /could not remove the timer/);
  s.cron.fail = {};
  await s.run('loop', '--off');
  assert.strictEqual(s.cron.text, `${mine}\n`);
  // On a Mac the file of a timer that did not start would start it at the next login.
  Object.assign(s.deps, { platform: 'darwin' });
  s.cron.fail = { bootstrap: { status: 5, stderr: 'Bootstrap failed' }, print: { status: 113 } };
  assert.match((await s.run('protect', s.dir)).out, /by itself: launchctl bootstrap failed/);
  assert.deepStrictEqual(fs.readdirSync(path.join(s.homeDir, 'Library', 'LaunchAgents')), []);
});

test('the timer follows an atris that moved, and nobody promises one that is gone', async (t) => {
  const s = setup(t);
  s.deps.bin = '/h/.npm/_npx/1/node_modules/atris/bin/atris.js';
  assert.match((await s.run('protect', s.dir)).out, /npm install -g atris\n +atris sentinel loop --every day/);
  s.deps.bin = '/usr/lib/node_modules/atris/bin/atris.js';
  await s.run('protect', s.dir);
  assert.deepStrictEqual([s.cron.text.match(/LOOP_/g).length, s.cron.text.includes('_npx'), s.cron.text.includes(s.deps.bin)], [1, false, true]);
  s.cron.text = '';
  assert.strictEqual(JSON.parse((await s.run('dashboard', '--json')).out).every, null);
  assert.ok(!(await s.run('protect', s.dir, '--no-timer')).out.includes('checks again'));
});

test('gone and fixed are said only for a file that was read or is not there any more', async (t) => {
  const s = setup(t, { 'wifi.txt': `password: ${SECRET}\n`, 'test.txt': 'x\n' });
  await s.run('protect', s.dir);
  const file = path.join(s.dir, 'wifi.txt');
  const signed = () => record.readEntries(record.recordPath(s.dir, s.deps)).map((e) => e.findings.map((f) => `${f.severity} ${f.status}`).join());
  fs.writeFileSync(file, Buffer.from([0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c]));
  await s.run('loop');
  assert.deepStrictEqual([page.state(s.deps).projects[0].fix_now.length, signed()], [1, ['high open']], 'nobody can look inside now');
  // The rules can come to take the same thing less seriously. It is still there.
  fs.writeFileSync(file, `password: ${SECRET}\n`);
  let level = 'note';
  reader(t, async (root, real) => { const r = await real(); for (const f of r.findings) f.level = level; return r; });
  await s.run('loop');
  await s.run('loop');
  assert.deepStrictEqual(signed(), ['high open', 'low open']);
  level = 'danger';
  await s.run('loop');
  assert.deepStrictEqual(health.readHealth(s.project().id, s.deps).events.slice(1).map((e) => e.say.split(':')[0]), ['Still there, but nothing to do now', 'New']);
  fs.writeFileSync(file, 'soup\n');
  await s.run('loop');
  assert.deepStrictEqual(signed(), ['high open', 'low open', 'high open', 'high fixed']);
});

test('a key that two checks find in the file of an AI helper is one problem', async (t) => {
  const key = ['gh', 'p_', 'Zq8Lm3Vt7Rk2Wx9Pn4Hc6Jb1Fd5Gs0Ya3Ue8Io'].join('');
  const s = setup(t, { 'CLAUDE.md': `use ${key} for github\nor ${key}\n`, 'notes.txt': `mine is ${key}\n` });
  await s.run('protect', s.dir);
  const rows = page.state(s.deps).projects[0].fix_now;
  assert.deepStrictEqual(rows.map((f) => [f.file, f.line, f.ids.length, f.also, f.by]).sort(), [['CLAUDE.md', 1, 3, ['Line 2.'], ['agents', 'files']], ['notes.txt', 1, 1, [], []]]);
});

test('settings of an AI helper that could not be read are never gone', async (t) => {
  const s = setup(t, { 'CLAUDE.md': 'be kind\n' });
  const file = '.claude/settings.json';
  fs.mkdirSync(path.join(s.dir, '.claude'));
  fs.writeFileSync(path.join(s.dir, file), '{"permissions":{"allow":["Bash(*)"]}}');
  await s.run('protect', s.dir);
  fs.truncateSync(path.join(s.dir, file), 9e6);
  const { code, out } = await s.run('loop');
  assert.deepStrictEqual([code, /AI helpers: 1 place with settings could not be read: it is too big/.test(out)], [1, true], out);
  fs.writeFileSync(path.join(s.dir, file), '{}');
  assert.strictEqual((await s.run('loop')).code, 0);
  // Built to take forever, they cost their own time and nothing else.
  s.deps.agentsMs = 1;
  assert.match((await s.run('loop')).out, /it took too long to read/);
});

test('the record counts each folder of its own, and all it could not name', () => {
  const entry = (scope, day, high, status) => ({ kind: 'folder', scope, at: `2026-01-0${day}T00:00:00Z`, counts: { open: { high } }, findings: [{ id: 'f-1', severity: 'high', status }] });
  const { open, fixed } = record.summarize([entry('a', 1, 1, 'open'), entry('b', 2, 700, 'open'), entry('a', 3, 0, 'fixed')]);
  assert.deepStrictEqual([open.high, fixed.high], [700, 1]);
});

test('trouble with one folder is told there and never stops the others', async (t) => {
  const s = setup(t);
  const [a, b] = ['a', 'b'].map((n) => { fs.mkdirSync(path.join(s.homeDir, n)); fs.writeFileSync(path.join(s.homeDir, n, 'x.txt'), 'soup\n'); return path.join(s.homeDir, n); });
  await s.run('protect', a, b);
  assert.deepStrictEqual(page.state(s.deps).projects.map((p) => p.state), ['good', 'good'], 'protect takes several');
  const folder = reader(t, (root, real) => { if (root === a) throw Object.assign(new Error('ENOSPC: x'), { code: 'ENOSPC' }); return real(); });
  fs.writeFileSync(path.join(b, 'new.txt'), `password: ${SECRET}\n`);
  assert.strictEqual((await s.run('loop')).code, 1);
  assert.deepStrictEqual(page.state(s.deps).projects.map((p) => p.say), ['Not checked: the check did not finish: the disk is full.', '1 thing to fix now.']);
  // Damaged notes count as missing, and the reason is told.
  const [pa, pb] = health.readProjects(s.deps).projects;
  s.alter(pb.id, '');
  fs.writeFileSync(path.join(s.homeDir, '.atris', 'sentinel', 'seen', `${pa.id}.json`), '{');
  folder.checkFolder = (root, real) => ({ root, kind: 'documents', files: 1, read: 1, unread: {}, findings: Array.from({ length: root === b ? 130000 : 0 }, (_, i) => ({ id: `f-${i}`, rule: 'password', level: 'note', title: 'x', file: 'x.txt' })), seen: { files: { 'x.txt': { read: 'full' } } } });
  assert.strictEqual((await s.run('loop')).code, 0);
  assert.ok([pa, pb].every((p) => health.readHealth(p.id, s.deps).events.some((e) => /damaged/.test(e.say))));
});

test('a state says how old it is and how much of the folder it knows', () => {
  const of = (unread, { every, hours = 0, level, ...area } = {}) => health.summary({ ...before(hours), areas: [{ id: 'files', state: 'checked', read: 1, files: 50, left: 1, unread, ...area }], findings: level ? [{ id: 'f-1', level }] : [] }, { every });
  const cases = [
    [[{ packed: 49 }], 'part', 'Nothing to fix in the 1 of 50 files it could read.'],
    [[{ packed: 49 }, { level: 'danger' }], 'needs', '1 thing to fix now.'],
    [[{ media: 49 }], 'good', 'Nothing to fix now.'],
    [[{}, { every: 'hour', hours: 1.9 }], 'good', 'Nothing to fix now.'],
    [[{}, { every: 'hour', hours: 2.1 }], 'unchecked', 'The last check was 2 hours ago, so this may be out of date.'],
    [[{}, { every: 'week', hours: 24 * 13 }], 'good', 'Nothing to fix now.'],
    [[{}, { hours: 24 * 9 }], 'unchecked', 'The last check was 9 days ago, so this may be out of date.'],
    [[{}, { hours: -24 * 3650 }], 'unchecked', 'The date of the last check can not be right, so the clock was wrong. Check again.'],
  ];
  for (const [args, state, say] of cases) { const r = of(...args); assert.deepStrictEqual([r.state, r.say], [state, say]); }
});

test('the network and a second look join a check, and can never break it', async (t) => {
  const s = setup(t, { 'menu.txt': 'soup\n' });
  const calls = [];
  const found = (id, area, title) => ({ area: { id: area, name: area, state: 'checked', say: 'x' }, findings: [{ id, rule: 'x', level: 'look', title, file: 'menu.txt' }] });
  const net = { checkWarned: (p, seen, findings) => { calls.push(['warned', p.name, Object.keys(seen.files).join(), findings.length]); return found('n-1', 'network', 'Sam warned about this file'); }, sync: async () => { calls.push(['sync']); throw new Error('no such folder'); } };
  const ai = { secondLook: async (p, seen, { aiUntil }) => { calls.push(['ai', aiUntil > Date.now(), health.readHealth(p.id, s.deps).areas.length, fs.existsSync(path.join(s.homeDir, '.atris', 'sentinel', 'loop.lock'))]); return found('i-1', 'ai', 'This message looks like a trick'); } };
  s.deps.load = (name) => ({ 'sentinel-net': net, 'sentinel-ai': ai })[name];
  assert.match((await s.run('protect', s.dir)).out, /could not swap warnings with the others: no such folder/);
  assert.deepStrictEqual(calls, [['warned', 'cafe', 'menu.txt', 0], ['sync'], ['ai', true, 2, false]], 'the AI comes last, when the rest is saved and nobody waits for it');
  assert.strictEqual(page.state(s.deps).projects[0].worth_a_look.length, 2);
  assert.ok(!fs.readFileSync(record.recordPath(s.dir, s.deps), 'utf8').includes('Sam'), 'names of people stay out of the record');
  ai.secondLook = async (p, seen, { aiUntil }) => { throw new Error(`the model ran away${aiUntil || ''}`); };
  net.checkWarned = () => null;
  s.alter(s.project().id, before(25));
  await s.run('loop', '--timer');
  const [p] = page.state(s.deps).projects;
  assert.deepStrictEqual([p.state, p.worth_a_look.length, p.not_checked], ['part', 2, ['A second look by an AI: the check did not finish: the model ran away']]);
  // The folder is not due any more. The AI goes on as long as files wait for it.
  Object.assign(ai, { aiState: () => ({ waiting: 1 }), secondLook: async () => ({ area: { id: 'ai', name: 'ai', state: 'checked', say: 'x' }, findings: [] }) });
  await s.run('loop', '--timer');
  assert.deepStrictEqual(page.state(s.deps).projects.map((x) => [x.state, x.worth_a_look.length]), [['good', 1]]);
});

test('protect and stop take exactly the folders a person means', async (t) => {
  const s = setup(t, { 'photo.exe.pdf': 'x', 'menu.txt': 'soup\n' });
  for (const root of [s.homeDir, path.dirname(s.homeDir), path.parse(s.homeDir).root]) {
    s.deps.root = root;
    assert.match((await s.run('protect')).out, /which folder.*protect ~\/Documents\n.*with the mouse: atris sentinel dashboard/);
  }
  s.deps.root = s.dir;
  assert.strictEqual(health.readProjects(s.deps).projects.length, 0);
  const twin = path.join(s.homeDir, 'more', 'cafe');
  fs.mkdirSync(twin, { recursive: true });
  await s.run('protect');
  const { id } = s.project();
  await s.run('protect', twin, path.join(s.homeDir, 'nope'));
  const asked = await s.run('protect', '--stop', 'cafe');
  assert.ok(asked.code === 2 && asked.out.includes(s.dir) && asked.out.includes(twin));
  const [real] = [page.readAside];
  t.after(() => { page.readAside = real; });
  page.readAside = () => [{ id: 'x', name: 'invoice.pdf.exe', from: path.join(s.dir, 'invoice.pdf.exe'), project: 'older' }];
  assert.match((await s.run('protect', '--stop', s.dir)).out, /1 file you moved away[^]*invoice\.pdf\.exe[^]*Put it back/);
  await s.run('protect', s.dir);
  assert.strictEqual(health.findProject(s.dir, s.deps).id, id, 'the same folder is known again');
});

test('a window that stays open reads the list again, and a lock dies with its last mark', async (t) => {
  const s = setup(t);
  await s.run('protect', s.dir);
  const later = path.join(s.homeDir, 'later');
  fs.mkdirSync(later);
  const file = path.join(s.homeDir, '.atris', 'sentinel', 'loop.lock');
  let rounds = 0;
  s.deps.wait = async () => {
    rounds += 1;
    if (rounds === 1) { health.removeProject(s.project().id, s.deps); health.addProject(later, s.deps); fs.writeFileSync(file, String(process.pid)); }
    if (rounds === 2) fs.utimesSync(file, new Date(Date.now() - HOUR), new Date(Date.now() - HOUR)); // now some other program has that number
    if (rounds === 3) throw new Error('enough');
  };
  const { out } = await s.run('loop', '--stay');
  assert.match(out, /cafe[^]*already[^]*later, checked just now[^]*enough/);
  assert.ok(!fs.existsSync(file));
  assert.deepStrictEqual(health.readProjects(s.deps).projects.map((p) => Boolean(health.readHealth(p.id, s.deps))), [true]);
});
