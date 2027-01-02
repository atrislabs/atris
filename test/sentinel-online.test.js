'use strict';

// The switch that shows the protected folders in the person's Atris account:
// what the account hears and when, and what it never hears.

const test = require('node:test');
const assert = require('node:assert');
const { execFile } = require('child_process');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { homeCommand } = require('../commands/sentinel-home');
const agents = require('../lib/sentinel-agents');
const consent = require('../lib/sentinel-consent');
const events = require('../lib/sentinel-events');
const health = require('../lib/sentinel-health');
const page = require('../lib/sentinel-dashboard');
const online = require('../lib/sentinel-online');
const { RULES } = require('../lib/sentinel-folder');
const { serverPlain } = require('../lib/sentinel-server-plain');
const { scrubAgentEnv } = require('./helpers/agent-env');

const PROGRAM = Buffer.concat([Buffer.from('MZ'), Buffer.alloc(58), Buffer.from([64, 0, 0, 0]), Buffer.from('PE\0\0'), Buffer.alloc(200, 7)]);
const PASSWORD = 'A password is written in a file.';
const DRESSED = 'A program is dressed up as a document.';
const GONE = 'This folder is not shown here any more.';
const pass = (sub, exp = 4102444800) => `aGVhZGVy.${Buffer.from(JSON.stringify({ sub, exp })).toString('base64url')}.c2ln`;
const as = (who) => ({ token: pass(who), user_id: who, email: `${who}@example.com` });
const until = async (is) => { for (let i = 0; i < 400 && !is(); i += 1) await new Promise((go) => { setTimeout(go, 5); }); };

// Accounts that take events as the server does: only with a good sign-in, only
// plain sentences, one row for the same thing. And a home with two folders.
async function setup(t) {
  const a = { rows: new Map(), heard: [], down: false, on: null }; // on: what happens to the next call, before the answer
  const server = http.createServer(async (req, res) => {
    let body = '';
    for await (const c of req) body += c;
    const say = (code, data) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(data)); };
    if (req.url === '/sentinel/assets') return say(404, { detail: 'Not Found' }); // a server from before test/sentinel-assets.test.js
    const said = JSON.parse(body);
    if (req.url !== '/auth/refresh') a.heard.push(body);
    const { on } = a;
    a.on = null;
    if (on && await on(res)) return;
    if (a.down) return say(503, { detail: 'later' });
    if (req.url === '/auth/refresh') return say(said.refresh_token === 'r1' ? 200 : 400, { access_token: pass('user-a'), refresh_token: 'r2', user: { id: 'user-a' } });
    const { sub, exp } = JSON.parse(Buffer.from(req.headers.authorization.split('.')[1] || 'e30', 'base64url'));
    if (!sub || exp * 1000 < Date.now()) return say(401, { detail: 'no' });
    if (!said.events.every((e) => e.title !== a.refuse && serverPlain(e.title) && (!e.detail || serverPlain(e.detail)))) return say(422, { detail: 'not plain' });
    for (const e of said.events) a.rows.set(`${sub} ${e.repo} ${e.kind} ${e.fingerprint}`, { ...e, who: sub });
    if (a.mute) return res.destroy();
    return say(201, { saved: said.events.length });
  });
  await new Promise((go) => { server.listen(0, '127.0.0.1', go); });
  a.base = `http://127.0.0.1:${server.address().port}`;
  const rows = (status, who) => [...a.rows.values()].filter((e) => e.status === status && e.who === who);
  a.open = (who = 'user-a') => rows('open', who).map((e) => `${e.repo}: ${e.title}`).sort();
  a.over = (title) => rows('resolved', 'user-a').filter((e) => e.title === title).map((e) => `${e.severity === 'info' ? 'not solved: ' : ''}${e.detail}`);
  const homeDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'atris-online-')));
  t.after(() => { server.closeAllConnections(); server.close(); fs.rmSync(homeDir, { recursive: true, force: true }); });
  const files = { 'My Documents/wifi for guests.txt': 'password: Tr0ub4dor-Kestrel\n', 'My Documents/note.txt': 'milk\n', 'Café/Invoice 2231.pdf': PROGRAM, 'Café/menu.txt': 'soup\n' };
  for (const [f, body] of Object.entries(files)) { fs.mkdirSync(path.join(homeDir, path.dirname(f)), { recursive: true }); fs.writeFileSync(path.join(homeDir, f), body); }
  let cron = '';
  const deps = { homeDir, recordHome: path.join(homeDir, 'audit'), platform: 'linux', spawn: (_, [what], { input }) => { if (what === '-') cron = input; return { status: 0, stdout: cron }; }, tty: false, notify() {}, base: a.base, signIn: as('user-a') };
  const said = [];
  const run = async (word, ...argv) => {
    said.length = 0;
    const [log, err] = [console.log, console.error];
    console.log = console.error = (x) => said.push(String(x));
    try { return { code: await homeCommand(word, argv, deps), out: said.join('\n') }; } finally { console.log = log; console.error = err; }
  };
  const at = (f) => path.join(homeDir, f);
  await run('protect', at('My Documents'), at('Café'));
  return { a, deps, run, said, at, project: (name) => health.readProjects(deps).projects.find((p) => p.name === name) };
}
const BOTH = [`Café: ${DRESSED}`, `My-Documents: ${PASSWORD}`];
const NONE = [`Café: ${GONE}`, `My-Documents: ${GONE}`];

test('off until the person switches it on, then the account hears what they were shown and nothing else', async (t) => {
  const { a, run, at } = await setup(t);
  assert.strictEqual(a.heard.length, 0);
  assert.match((await run('online')).out, /off\. nothing is sent[^]*My-Documents\n {4}Needs you: 1 to fix now\.[^]*A password is written in a file/);
  const { on, events: shown } = JSON.parse((await run('online', '--json')).out);
  assert.deepStrictEqual([on, a.heard.length], [false, 0]);
  assert.match((await run('online', '--on')).out, /on\. the Atris account user-a@example\.com now shows 2 folders/);
  assert.deepStrictEqual([[...a.rows.values()].map(({ who, ...e }) => e), a.open()], [shown, BOTH]);
  await run('loop');
  assert.doesNotMatch(a.heard.join(), new RegExp(['wifi', 'guests', 'note', 'Invoice', 'menu', 'Kestrel', '\\.(txt|pdf)', at('')].join('|'), 'i'));
});

test('what is over is closed with the reason, and what could not be looked at stays open', async (t) => {
  const { a, deps, run, at, project } = await setup(t);
  const live = await page.serve({ deps, check: () => {} });
  t.after(() => live.close());
  const post = async (what, body) => (await fetch(`${live.url}${what}`, { method: 'POST', headers: { Origin: new URL(live.url).origin, 'Content-Type': 'application/json' }, body: JSON.stringify(body) })).json();
  const row = (data) => { const { state, say } = data.protection.find((r) => r.id === 'online'); return `${state}. ${say}`; };
  assert.match(row(await post('online', { on: true })), /^On\. Updated just now\. On your phone, open atris\.ai\/dashboard\/sentinel and sign in as user-a@example\.com$/);
  // The disk with the folder is not there today. That solves nothing.
  fs.renameSync(at('My Documents'), at('away'));
  await run('loop');
  assert.deepStrictEqual(a.open(), BOTH);
  fs.renameSync(at('away'), at('My Documents'));
  // Nor does a saved result that got damaged.
  const saved = path.join(health.base(deps), 'health', `${project('My Documents').id}.json`);
  fs.truncateSync(saved, 300);
  await online.sync(deps);
  assert.ok(a.open().includes(BOTH[1]));
  await run('loop');
  fs.rmSync(at('My Documents/wifi for guests.txt'));
  const gone = new Date().toISOString();
  await run('loop');
  assert.deepStrictEqual([a.open(), a.over(PASSWORD)], [[BOTH[0]], ['The last check did not find it any more.']]);
  assert.ok([...a.rows.values()].find((e) => e.title === PASSWORD).occurred_at >= gone, 'the time it was over, not the time it was found');
  // Nobody can look at it for two days in a row.
  fs.renameSync(at('My Documents'), at('away'));
  for (const days of [2, 1]) {
    await health.checkProject(project('My Documents'), deps, { now: new Date(Date.now() - days * 86400000) });
    await online.sync(deps);
  }
  assert.deepStrictEqual([a.open(), a.over('This folder could not be checked.')], [[BOTH[0], 'My-Documents: This folder could not be checked.'], ['not solved: A newer check took its place.']]);
  assert.deepStrictEqual([...a.rows.values()].filter((e) => e.title === 'This folder could not be checked.').map((e) => Math.round((Date.now() - Date.parse(e.occurred_at)) / 86400000)), [2, 1], 'each check keeps its own time');
  fs.renameSync(at('away'), at('My Documents'));
  await run('loop');
  // It is still there, but by now only worth a note.
  const cafe = project('Café');
  const list = path.join(health.base(deps), 'health', `${cafe.id}.json`);
  const good = fs.readFileSync(list, 'utf8');
  fs.writeFileSync(list, good.replace('"level": "danger"', '"level": "note"'));
  await online.sync(deps);
  assert.deepStrictEqual([a.open(), a.over(DRESSED)], [[], ['not solved: It is still there, but there is nothing to do about it now.']]);
  fs.writeFileSync(at('Café/bank.txt'), 'password: Zu7-Lantern-Okapi\n');
  await run('loop');
  const [found] = page.state(deps).projects.find((p) => p.id === cafe.id).fix_now;
  const mark = async (fine) => { // the page answers first and tells the account after that
    const n = a.open().length;
    await post('fine', { id: cafe.id, finding: found.id, fine });
    await until(() => a.open().length !== n);
  };
  const BANK = `Café: ${PASSWORD}`;
  await mark(true);
  assert.deepStrictEqual([a.open(), a.over(DRESSED)], [[BANK], ['not solved: You marked this as fine.']]);
  await mark(false);
  assert.deepStrictEqual(a.open(), [BANK, BOTH[0]]);
  // Another password above it in the same file is the same line here, so it stays one there.
  fs.writeFileSync(at('Café/bank.txt'), 'password: Heron-91-Copper\npassword: Zu7-Lantern-Okapi\n');
  await run('loop');
  assert.deepStrictEqual([a.open(), a.over(PASSWORD).length], [[BANK, BOTH[0]], 1]);
  await run('protect', '--stop', at('Café'));
  assert.deepStrictEqual([a.open(), a.over(DRESSED)], [[NONE[0]], [`not solved: ${GONE}`]]);
  const last = () => { const e = [...a.rows.values()].find((x) => x.title === GONE); return `${e.detail} ${e.occurred_at}`; };
  const once = last();
  assert.match(once, /^Sentinel does not look after it any more\. What you see about it is from before\./);
  await run('loop');
  assert.strictEqual(last(), once);
  a.down = true;
  assert.match((await post('online', { on: false })).error, /^It is off, but your account was not told yet, so it may go on showing old problems\. Atris had a problem and did not take it\.$/);
  assert.match(row(await (await fetch(`${live.url}state`)).json()), /^Off\. Your account was not told yet that this is off$/);
  assert.match((await post('online', { on: true })).error, /^It is on, but your account does not show it yet\. Atris had a problem and did not take it\.$/);
  await post('online', { on: false });
  a.down = false; // the person comes back to the page later
  assert.strictEqual(row(await (await fetch(`${live.url}state`)).json()), 'Off. The page for your phone is part of Atris Pro');
  assert.deepStrictEqual(a.open(), NONE);
});

test('an account that can not be told changes no check, and every later one tries again', async (t) => {
  const { a, deps, run, said, at } = await setup(t);
  await run('online', '--on');
  // An AI is done when the rest was told already, so the account hears twice.
  let told;
  let missing = 'STRANGER: 9 files still wait';
  const ai = async ({ name }) => {
    await (told ||= until(() => !online.online(deps).problem));
    return { area: { id: 'ai', name: 'A second look by an AI', state: 'checked', say: 'x', missing }, findings: name === 'Café' ? [{ id: 'i-1', rule: 'ai:trick', level: 'look', title: 'STRANGER', file: 'menu.txt' }] : [] };
  };
  deps.load = (name) => (name === 'sentinel-ai' ? { secondLook: ai } : null);
  const left = () => [...a.rows.values()].find((e) => e.kind === 'scan_finished' && e.repo === 'My-Documents').detail;
  await run('loop');
  assert.ok(a.open().includes('Café: An AI took a file here for a trick.'));
  assert.strictEqual(left(), 'Not checked: part of a second look by an AI.');
  [missing, told] = []; // the same problems, and now it read all
  await run('loop');
  assert.strictEqual(left(), 'Nothing that Sentinel can read was left out.');
  const { sent_at: sent } = online.online(deps);
  // Atris is slow. The person sees the result before the account has answered.
  fs.writeFileSync(at('Café/bank.txt'), 'password: Zu7-Lantern-Okapi\n');
  let early;
  a.on = async () => { await until(() => said.length); early = said.join(); };
  a.down = true;
  const { code, out } = await run('loop');
  assert.match(early, /3 things need you/);
  assert.strictEqual(code, 1, 'as without an account: something needs the person');
  assert.deepStrictEqual(out.match(/warning.*/g), ['warning: your Atris account was not updated. Atris had a problem and did not take it (error 503)']);
  assert.match((await run('online')).out, /on, but the Atris account user-a@example\.com is not up to date\. Atris had a problem/);
  assert.strictEqual(online.online(deps).sent_at, sent);
  a.down = false;
  deps.load = undefined;
  const heard = a.heard.length;
  await run('loop', '--timer');
  await run('loop', '--timer');
  assert.deepStrictEqual([a.heard.length - heard, online.online(deps).problem], [1, ''], 'no folder was due, so only the one that had failed');
  // Somebody else signs in on this computer. Their account hears nothing.
  for (const [who, says] of [[as('user-b'), /signed in to another Atris account/], [{}, /not signed in/], [{ token: pass('user-a', 1) }, /not signed in to Atris\. sign in with: atris login/]]) {
    deps.signIn = who;
    assert.match((await run('loop')).out, says);
  }
  assert.deepStrictEqual([a.open('user-b'), a.heard.length - heard], [[], 2]);
  const row = page.pageData(page.state(deps)).protection.find((r) => r.id === 'online');
  assert.deepStrictEqual([row.state, row.copy.text], ['Partly on', 'npx -y atris login']);
  // The person signs in as they were told, and looks.
  deps.signIn = as('user-a');
  assert.match((await run('online')).out, /on\. the Atris account user-a@example\.com was updated just now/);
  // Its own notes are damaged, and then they can not even be written.
  const notes = path.join(health.base(deps), 'online.json');
  for (const odd of ['null', '{"user-a":{"folders":null}}', '{"user-a":{"folders":{},"open":{"x":null}}}']) {
    fs.writeFileSync(notes, odd);
    assert.deepStrictEqual([(await run('loop')).code, online.online(deps).problem], [1, ''], odd);
  }
  fs.rmSync(notes);
  fs.mkdirSync(path.join(notes, 'x'), { recursive: true });
  const last = await run('loop');
  assert.strictEqual(last.code, 1);
  assert.match(last.out, /not updated\. it could not be sent/);
});

test('off counts at once, and the account hears that it knows nothing any more', async (t) => {
  const { a, deps, run, at, project } = await setup(t);
  consent.saveChoice(true, deps); // an answer about something else
  assert.match((await run('online', '--off')).out, /^ {2}it was off already\. nothing is sent\.$/);
  await run('online', '--on');
  // One check is telling the account, slowly, and one waits for its turn while
  // the person switches it off. The first ends, and only a last word follows.
  await health.checkProject(project('Café'), deps);
  const before = a.heard.length;
  let off;
  a.on = () => { off = online.turn(false, deps); return new Promise((go) => { setTimeout(go, 600); }); };
  await Promise.all([online.sync(deps), online.sync(deps)]);
  assert.deepStrictEqual([await off, a.open(), a.over(DRESSED), a.heard.length - before], ['', NONE, [`not solved: ${GONE}`], 2]);
  assert.doesNotMatch(a.heard.at(-1), /Needs you/);
  const again = new Date().toISOString();
  await run('online', '--on');
  assert.deepStrictEqual([a.open(), a.over(GONE)], [BOTH, Array(2).fill('not solved: This folder is shown here again.')]);
  assert.ok([...a.rows.values()].filter((e) => e.title === GONE).every((e) => e.occurred_at >= again), 'news for a page where the folder was hidden meanwhile');
  // Atris saved it, but nobody here heard that. The next try sets it right.
  fs.writeFileSync(at('Café/bank.txt'), 'password: Zu7-Lantern-Okapi\n');
  a.mute = true;
  await run('loop');
  fs.rmSync(at('Café/bank.txt'));
  assert.strictEqual(a.open().length, 3);
  a.mute = false;
  await run('loop');
  assert.deepStrictEqual(a.open(), BOTH);
  a.down = true;
  assert.match((await run('online', '--off')).out, /off\. nothing more is sent\.\n[^]*may go on showing old problems\. [^]*it tries again with the next check/);
  assert.match((await run('online')).out, /off\. your account was not told that yet/);
  a.down = false;
  assert.match((await run('online', '--off')).out, /it was off already[^]*hears nothing from here any more/);
  assert.deepStrictEqual(a.open(), NONE);
  const heard = a.heard.length;
  await run('loop');
  assert.strictEqual(a.heard.length, heard);
  // More than one call can hold, and off comes after the first one.
  const list = path.join(health.base(deps), 'health', `${project('Café').id}.json`);
  const saved = JSON.parse(fs.readFileSync(list));
  fs.writeFileSync(list, JSON.stringify({ ...saved, findings: Array.from({ length: 300 }, (_, i) => ({ ...saved.findings[0], id: `x${i}`, file: `${i}` })) }));
  a.heard.length = 0;
  a.on = () => { off = online.turn(false, deps); };
  await run('online', '--on');
  assert.deepStrictEqual([await off, a.open(), a.heard.join().match(/"status":"open"/g).length], ['', NONE, 198 + 2], 'two of the first 200 lines are about the checks');
  deps.signIn = {};
  assert.match((await run('online', '--on')).out, /not switched on\. this computer is not signed in/);
  assert.strictEqual(online.online(deps).on, false);
  assert.strictEqual(consent.savedChoice(deps), true);
});

test('each account hears the end of its own story, also after the last folder is gone', async (t) => {
  const { a, deps, run, at } = await setup(t);
  await run('online', '--on');
  deps.signIn = as('user-b');
  assert.match((await run('online', '--off')).out, /not told yet[^]*signed in to another Atris account/);
  await run('online', '--on');
  assert.deepStrictEqual([a.open(), a.open('user-b')], [BOTH, BOTH]);
  fs.rmSync(at('My Documents/wifi for guests.txt'));
  await run('loop');
  await run('online', '--off');
  deps.signIn = as('user-a');
  await run('online', '--on');
  assert.deepStrictEqual([a.open(), a.open('user-b')], [[BOTH[0]], NONE]);
  // Atris can not be reached when the last folder goes, so the timer stays until it can.
  a.down = true;
  assert.match((await run('protect', '--stop', at('My Documents'), at('Café'))).out, /not updated[^]*the timer stays until your Atris account knows that/);
  assert.ok(health.readProjects(deps).every);
  a.down = false;
  await run('loop', '--timer');
  assert.deepStrictEqual([a.open(), health.readProjects(deps).every], [NONE, undefined]);
  const why = (who) => [...a.rows.values()].filter((e) => e.who === who && e.title === GONE).map((e) => e.detail.split('.')[0]);
  assert.deepStrictEqual([why('user-a'), why('user-b')], [Array(2).fill('Sentinel does not look after it any more'), Array(2).fill('Seeing it online was switched off on the computer')]);
  // One comes back, the account shows it, nobody here hears that, and it is gone again.
  a.mute = true;
  await run('protect', at('Café'));
  assert.strictEqual(a.open().includes(BOTH[0]), true);
  [a.mute, a.down] = [false, true];
  await run('protect', '--stop', at('Café'));
  a.down = false;
  await run('loop');
  assert.deepStrictEqual(a.open(), NONE);
});

test('an answer that never ends, or that is not from Atris, counts as none', async (t) => {
  const { a, deps, run } = await setup(t);
  const send = (list, o) => events.postEvents(list, { token: deps.signIn.token, base: a.base, ...o });
  a.on = (res) => { const drops = setInterval(() => (res.destroyed ? clearInterval(drops) : res.write(' ')), 10); return true; };
  assert.match((await send(online.preview(deps), { timeoutMs: 60 })).reason, /timed out/);
  for (const [code, page] of [[200, '<html>Sign in to Hotel WiFi</html>'], [200, '{"ok":true}'], [403, '<html>Blocked by the firewall</html>']]) {
    a.on = (res) => { res.writeHead(code); res.end(page); return true; };
    assert.match((await run('online', '--on')).out, /on, but [^]* does not show it yet\. Atris could not be reached\. are you online\? \(the answer did not come from Atris\)/);
  }
  a.on = (res) => { res.writeHead(500); res.end(JSON.stringify({ detail: 'STRANGER' })); return true; };
  assert.doesNotMatch((await run('loop')).out, /STRANGER/);
  a.refuse = DRESSED;
  assert.match((await run('loop')).out, /your account did not take 1 line of it/);
  assert.deepStrictEqual(a.open(), [BOTH[1]]);
  // Things changed while the way to Atris was being opened, so it stays here. Then in the middle of leaving out what Atris refuses.
  a.heard.length = 0;
  assert.deepStrictEqual([(await send(online.preview(deps), { still: () => false })).stopped, a.heard.length], [true, 0]);
  let asked = 0;
  const { ok, stopped, calls } = await send(online.preview(deps), { still: () => (asked += 1) < 3 });
  assert.deepStrictEqual([ok, stopped, calls, a.heard.length], [false, true, 2, 2]);
});

test('who switches it off before the account heard anything leaves nothing behind there', async (t) => {
  const { a, deps, run } = await setup(t);
  const { base } = deps;
  for (const [change, why, heard] of [[{ base: 'http://127.0.0.1:1' }, /Atris could not be reached/, 0], [{ signIn: { token: pass('user-a', 1) } }, /not signed in/, 1]]) {
    Object.assign(deps, change);
    assert.match((await run('online', '--on')).out, why);
    assert.deepStrictEqual(await run('online', '--off'), { code: 0, out: '  off. nothing more is sent.' });
    Object.assign(deps, { base, signIn: as('user-a') });
    await run('loop');
    assert.deepStrictEqual([a.heard.length, a.rows.size], [heard, 0]);
  }
});

test('each folder has a name of its own there, and a check for the page does not wait for the account', async (t) => {
  const { a, deps, run, at, project } = await setup(t);
  const more = ['Документы 1', 'Фото 1', 'disk/Café'].map(at);
  for (const f of [...more, at('later')]) fs.mkdirSync(f, { recursive: true });
  await run('protect', ...more);
  health.addProject(at('later'), deps); // nobody looked at this one yet
  assert.match((await run('online', '--on')).out, /now shows 5 folders/);
  const names = () => [...new Set([...a.rows.values()].map((e) => e.repo))].sort();
  const second = `Café-${health.findProject(at('disk/Café'), deps).id.slice(0, 4)}`;
  const all = ['Café', second, 'My-Documents', 'Документы-1', 'Фото-1'];
  assert.deepStrictEqual(names(), all);
  await run('protect', '--stop', at('Café')); // the other one keeps its name
  assert.deepStrictEqual([names(), a.open()], [all, [NONE[0], BOTH[1]]]);
  // The person takes both lines off the page. What is still there comes back.
  for (const e of a.rows.values()) e.status = 'resolved';
  await run('loop');
  assert.deepStrictEqual(a.open(), [BOTH[1]]);

  const { id } = project('My Documents');
  const live = await page.serve({ deps, check: () => run('loop', '--only', id) });
  t.after(() => live.close());
  fs.rmSync(at('My Documents/wifi for guests.txt'));
  const heard = a.heard.length;
  let answered = false;
  let first;
  a.on = async () => { await until(() => answered); first = answered; };
  await fetch(`${live.url}check`, { method: 'POST', headers: { Origin: new URL(live.url).origin, 'Content-Type': 'application/json' }, body: JSON.stringify({ id }) });
  answered = true;
  await until(() => !a.open().includes(BOTH[1]));
  assert.deepStrictEqual([first, a.open(), a.heard.length - heard], [true, [], 1]);
});

test('a person waits for the account for three seconds at most', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const answer = online.soon(new Promise(() => {}));
  t.mock.timers.tick(3000);
  assert.strictEqual(await answer, undefined);
});

test('a sign-in that ran out while nobody was there is renewed, and off counts meanwhile', async (t) => {
  const { a, deps, run } = await setup(t);
  const saved = (name) => path.join(deps.homeDir, '.atris', name);
  const cli = (env, ...argv) => new Promise((done) => {
    execFile(process.execPath, [path.join(__dirname, '..', 'bin', 'atris.js'), 'sentinel', ...argv], { env: { ...scrubAgentEnv(), HOME: deps.homeDir, USERPROFILE: deps.homeDir, ATRIS_API_URL: a.base, ATRIS_SKIP_UPDATE_CHECK: '1', ...env }, cwd: deps.homeDir }, (e, out, err) => done(out + err));
  });
  const old = () => fs.writeFileSync(saved('credentials.json'), JSON.stringify({ token: pass('user-a', 1), refresh_token: 'r1', user_id: 'user-a', provider: 'google' }));
  await run('online', '--on');
  a.rows.clear();
  old();
  const late = (res) => { res.writeHead(503); res.end('{}'); return true; };
  a.on = (res) => { a.on = late; return late(res); }; // asked once before the check and once after it
  assert.match(await cli({}, 'loop'), /not updated\. your sign-in could not be renewed yet, because Atris did not answer/);
  await cli({}, 'loop');
  assert.deepStrictEqual([a.open(), JSON.parse(fs.readFileSync(saved('credentials.json'))).refresh_token], [BOTH, 'r2']);
  old();
  const heard = a.heard.length;
  a.on = () => { consent.saveSettings({ folders_online: undefined }, deps); };
  await cli({}, 'loop');
  assert.deepStrictEqual([a.open(), a.heard.length - heard], [NONE, 1]);
  // Switched on in a window that uses another login (atris switch). The timer has no window.
  fs.mkdirSync(saved('profiles'), { recursive: true });
  fs.writeFileSync(saved('profiles/work.json'), JSON.stringify(as('user-b')));
  await cli({ ATRIS_PROFILE: 'work' }, 'online', '--on');
  a.rows.clear();
  await cli({}, 'loop');
  assert.deepStrictEqual([a.open(), a.open('user-b')], [[], BOTH]);
});

test('words that a stranger, an AI or a list of parts chose stay here', async (t) => {
  const { deps, project } = await setup(t);
  const file = path.join(health.base(deps), 'health', `${project('Café').id}.json`);
  const saved = JSON.parse(fs.readFileSync(file));
  const [found] = saved.findings;
  const sent = (rules, areas = []) => {
    fs.writeFileSync(file, JSON.stringify({ ...saved, areas: [...saved.areas.filter((a) => a.id !== 'agents'), ...areas], findings: rules.map(([rule, o], i) => ({ ...found, id: `x${i}`, rule, file: `${i}`, title: `STRANGER ${i}`, why: 'STRANGER', fix: 'STRANGER', detail: 'STRANGER', ...o })) }));
    return online.preview(deps).filter((e) => e.repo === 'Café' && e.kind !== 'scan_finished');
  };
  const rules = [...Object.keys(online.OURS), 'new:rule'].map((r) => [r]);
  const all = sent(rules);
  assert.deepStrictEqual([all.length, JSON.stringify(all).includes('STRANGER')], [rules.length, false]);
  // The settings of an AI helper: fine only if all of them were read and nothing is open.
  const helpers = { id: 'agents', name: 'AI helpers', state: 'checked' };
  const loose = ['agents:loose', { level: 'look', title: 'An AI helper may run any command.', fix: 'Ask before each command.', file: 'STRANGER.json', first_seen: '2026-12-01T08:00:00.000Z' }];
  const [open, ...more] = sent([loose], [helpers]);
  assert.deepStrictEqual([open.kind, open.severity, open.title, open.detail, open.occurred_at, more.length], ['agent_check', 'medium', 'An AI helper may run any command.', 'Ask before each command. The dashboard on your computer shows where.', '2026-12-01T08:00:00.000Z', 0]);
  assert.deepStrictEqual(sent([], [helpers]).map((e) => [e.kind, e.status]), [['agent_check', 'resolved']]);
  assert.deepStrictEqual(sent([], [{ ...helpers, missing: 'one could not be read' }]), []);
  // The server refuses a sentence it does not find plain.
  for (const words of [...Object.values(online.OURS), ...Object.values(RULES).map((r) => [`${r.title}.`, r.fix]), ...Object.values(agents.RULES).map((r) => [r.title, r.fix])].flat()) assert.ok(serverPlain(words), words);
});
