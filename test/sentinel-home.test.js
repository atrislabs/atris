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
  const cron = { text: '' };
  const spawn = (cmd, args, o = {}) => { if (args[0] === '-') cron.text = o.input; return { status: 0, stdout: cron.text }; };
  const said = [];
  const deps = { homeDir, recordHome: path.join(homeDir, 'audit'), platform: 'linux', spawn, tty: false, notify: (...a) => said.push(a) };
  const run = async (word, ...argv) => {
    const out = [];
    const [log, err] = [console.log, console.error];
    console.log = (x) => out.push(String(x)); console.error = console.log;
    try { return { code: await homeCommand(word, argv, deps), out: out.join('\n') }; } finally { console.log = log; console.error = err; }
  };
  const project = () => health.readProjects(deps).projects[0];
  return { homeDir, dir, deps, cron, said, run, project };
}

test('protect checks a folder, sets a timer once and says how to stop it', async (t) => {
  const s = setup(t);
  const first = await s.run('protect', s.dir);
  assert.strictEqual(first.code, 1);
  for (const words of ['1 thing needs you', 'wifi.txt, line 1', 'Change the password now', 'checks again every day', 'sentinel loop --off']) assert.ok(first.out.includes(words), `says: ${words}`);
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
  const file = path.join(s.homeDir, '.atris', 'sentinel', 'health', `${s.project().id}.json`);
  const old = JSON.parse(fs.readFileSync(file, 'utf8'));
  fs.writeFileSync(file, JSON.stringify({ ...old, checked_at: new Date(Date.now() - 25 * 3600 * 1000).toISOString() }));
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

test('two checks never run at once, and a lock left behind does not block', async (t) => {
  const s = setup(t);
  await s.run('protect', s.dir);
  const file = path.join(s.homeDir, '.atris', 'sentinel', 'loop.lock');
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
  const msg = page.askAi(st.projects[0], st.projects[0].fix_now[0]);
  assert.ok(msg.includes('wifi.txt') && msg.includes('Do not ask me to type or paste any password'));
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
