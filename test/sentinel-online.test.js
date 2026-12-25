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
const consent = require('../lib/sentinel-consent');
const health = require('../lib/sentinel-health');
const page = require('../lib/sentinel-dashboard');
const online = require('../lib/sentinel-online');
const { RULES } = require('../lib/sentinel-folder');
const { serverPlain } = require('../lib/sentinel-server-plain');
const { scrubAgentEnv } = require('./helpers/agent-env');

const PROGRAM = Buffer.concat([Buffer.from('MZ'), Buffer.alloc(58), Buffer.from([64, 0, 0, 0]), Buffer.from('PE\0\0'), Buffer.alloc(200, 7)]);
const PASSWORD = 'A password is written in a file.';
const DRESSED = 'A program is dressed up as a document.';
const pass = (sub, exp) => `aGVhZGVy.${Buffer.from(JSON.stringify({ sub, exp })).toString('base64url')}.c2ln`;
const GOOD = pass('user-a', 4102444800);

// An account that takes events as the server does: only with a good sign-in,
// only plain sentences, one row for the same thing. And a home with two folders.
async function setup(t) {
  const a = { rows: new Map(), heard: [], down: false, slow: 0 }; // slow: the next answer takes so long
  const server = http.createServer(async (req, res) => {
    let body = '';
    for await (const c of req) body += c;
    const { events, refresh_token: old } = JSON.parse(body);
    const say = (code, data) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(data)); };
    if (req.url === '/auth/refresh') return say(old === 'r1' ? 200 : 400, { access_token: GOOD, refresh_token: 'r2', user: { id: 'user-a' } });
    a.heard.push(body);
    const { slow } = a;
    a.slow = 0;
    await new Promise((go) => { setTimeout(go, slow); });
    if (a.down) return say(503, { detail: 'later' });
    if (req.headers.authorization !== `Bearer ${GOOD}`) return say(401, { detail: 'no' });
    if (!events.every((e) => serverPlain(e.title) && (!e.detail || serverPlain(e.detail)))) return say(422, { detail: 'not plain' });
    for (const e of events) a.rows.set(`${e.repo} ${e.kind} ${e.fingerprint}`, e);
    return say(201, { saved: events.length });
  });
  await new Promise((go) => { server.listen(0, '127.0.0.1', go); });
  a.base = `http://127.0.0.1:${server.address().port}`;
  a.open = () => [...a.rows.values()].filter((e) => e.status === 'open').map((e) => `${e.repo}: ${e.title}`).sort();
  a.over = (title) => [...a.rows.values()].filter((e) => e.status === 'resolved' && e.title === title).map((e) => e.detail);
  const homeDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'atris-online-')));
  t.after(() => { server.closeAllConnections(); server.close(); fs.rmSync(homeDir, { recursive: true, force: true }); });
  const files = { 'My Documents/wifi for guests.txt': 'password: Tr0ub4dor-Kestrel\n', 'My Documents/note.txt': 'milk\n', 'Café/Invoice 2231.pdf': PROGRAM, 'Café/menu.txt': 'soup\n' };
  for (const [f, body] of Object.entries(files)) { fs.mkdirSync(path.join(homeDir, path.dirname(f)), { recursive: true }); fs.writeFileSync(path.join(homeDir, f), body); }
  const deps = { homeDir, recordHome: path.join(homeDir, 'audit'), platform: 'linux', spawn: () => ({ status: 0, stdout: '' }), tty: false, notify() {}, base: a.base, account: { token: GOOD, id: 'user-a' } };
  const run = async (word, ...argv) => {
    const out = [];
    const [log, err] = [console.log, console.error];
    console.log = console.error = (x) => out.push(String(x));
    try { return { code: await homeCommand(word, argv, deps), out: out.join('\n') }; } finally { console.log = log; console.error = err; }
  };
  const at = (f) => path.join(homeDir, f);
  await run('protect', at('My Documents'), at('Café'));
  return { a, deps, run, at, project: (name) => health.readProjects(deps).projects.find((p) => p.name === name) };
}
const until = async (is) => { for (let i = 0; i < 400 && !is(); i += 1) await new Promise((go) => { setTimeout(go, 5); }); };
const BOTH = [`Cafe: ${DRESSED}`, `My-Documents: ${PASSWORD}`];

test('off until the person switches it on, then the account hears what they were shown and nothing else', async (t) => {
  const { a, run, at } = await setup(t);
  assert.strictEqual(a.heard.length, 0);
  assert.match((await run('online')).out, /off\. nothing is sent[^]*My-Documents\n {4}Needs you: 1 to fix now\.[^]*A password is written in a file/);
  const { on, events } = JSON.parse((await run('online', '--json')).out);
  assert.deepStrictEqual([on, a.heard.length], [false, 0]);
  assert.strictEqual((await run('online', '--on')).code, 0);
  assert.deepStrictEqual([[...a.rows.values()], a.open()], [events, BOTH]);
  await run('loop');
  assert.doesNotMatch(a.heard.join(), new RegExp(['wifi', 'guests', 'note', 'Invoice', 'menu', 'Kestrel', '\\.(txt|pdf)', at('')].join('|'), 'i'));
});

test('what is over is closed with the reason, and what could not be looked at stays open', async (t) => {
  const { a, deps, run, at, project } = await setup(t);
  const live = await page.serve({ deps, check: () => {} });
  t.after(() => live.close());
  const post = async (what, body) => (await fetch(`${live.url}${what}`, { method: 'POST', headers: { Origin: new URL(live.url).origin, 'Content-Type': 'application/json' }, body: JSON.stringify(body) })).json();
  const row = (data) => { const { on, say } = data.protection.find((r) => r.id === 'online'); return `${on} ${say}`; };
  assert.match(row(await post('online', { on: true })), /^true Updated just now\. On your phone, open atris\.ai\/dashboard\/sentinel$/);
  // The disk with the folder is not there today. That solves nothing.
  fs.renameSync(at('My Documents'), at('away'));
  await run('loop');
  assert.deepStrictEqual(a.open(), BOTH);
  fs.renameSync(at('away'), at('My Documents'));
  fs.rmSync(at('My Documents/wifi for guests.txt'));
  await run('loop');
  assert.deepStrictEqual([a.open(), a.over(PASSWORD)], [[BOTH[0]], ['The last check did not find it any more.']]);
  const cafe = project('Café');
  const [found] = page.state(deps).projects.find((p) => p.id === cafe.id).fix_now;
  const mark = async (fine) => { // the page answers first and tells the account after that
    const n = a.open().length;
    await post('fine', { id: cafe.id, finding: found.id, fine });
    await until(() => a.open().length !== n);
  };
  await mark(true);
  assert.deepStrictEqual([a.open(), a.over(DRESSED)], [[], ['You marked this as fine.']]);
  await mark(false);
  assert.deepStrictEqual(a.open(), [BOTH[0]]);
  await run('protect', '--stop', at('Café'));
  assert.deepStrictEqual([a.open(), a.over(DRESSED)], [[], ['Sentinel no longer looks after this folder.']]);
});

test('an account that can not be told never changes a check, and the timer tries again', async (t) => {
  const { a, deps, run } = await setup(t);
  await run('online', '--on');
  a.down = true;
  const { code, out } = await run('loop');
  assert.strictEqual(code, 1, 'as without an account: something needs the person');
  assert.match(out, /your Atris account was not updated\. it could not be sent: the server said 503/);
  assert.match((await run('online')).out, /on, but your account is not up to date/);
  a.down = false;
  const heard = a.heard.length;
  await run('loop', '--timer');
  await run('loop', '--timer');
  assert.deepStrictEqual([a.heard.length - heard, online.online(deps).problem], [1, ''], 'no folder was due, so only the one that had failed');
  // Somebody else signs in on this computer. Their account hears nothing.
  for (const [who, says] of [[{ token: GOOD, id: 'user-b' }, /signed in to another Atris account/], [{ token: '', id: '' }, /not signed in/]]) {
    deps.account = who;
    assert.match((await run('loop')).out, says);
  }
  assert.strictEqual(a.heard.length - heard, 1);
  deps.account = { token: 'ran out', id: 'user-a' };
  assert.match((await run('loop')).out, /not signed in to Atris\. sign in with: atris login/);
});

test('off is off at once, and the account hears that it knows nothing any more', async (t) => {
  const { a, deps, run } = await setup(t);
  const last = ['Cafe: This folder is not shown here any more.', 'My-Documents: This folder is not shown here any more.'];
  consent.saveChoice(true, deps); // an answer about something else
  assert.match((await run('online', '--off')).out, /it was off already/);
  await run('online', '--on');
  // One check is still telling the account and one waits for its turn while the
  // person switches it off. The first ends, the second sends nothing any more.
  a.slow = 300;
  const before = a.heard.length;
  const first = online.sync(deps);
  await until(() => a.heard.length > before);
  await Promise.all([first, online.sync(deps), run('online', '--off')]);
  assert.deepStrictEqual([a.open(), a.heard.length - before], [last, 2]);
  await run('online', '--on');
  assert.deepStrictEqual(a.open(), BOTH);
  a.down = true;
  assert.match((await run('online', '--off')).out, /may go on showing old problems\. [^]*to try again/);
  a.down = false;
  const heard = a.heard.length;
  await run('loop');
  await run('loop', '--timer');
  assert.strictEqual(a.heard.length, heard);
  assert.match((await run('online', '--off')).out, /hears nothing from here any more/);
  assert.deepStrictEqual(a.open(), last);
  deps.account = { token: '', id: '' };
  assert.strictEqual((await run('online', '--on')).code, 1);
  assert.strictEqual(online.online(deps).on, false, 'nobody is signed in, so it stays off');
  assert.strictEqual(consent.savedChoice(deps), true);
});

test('a sign-in that ran out while nobody was there is renewed and saved', async (t) => {
  const { a, deps, run } = await setup(t);
  await run('online', '--on');
  a.rows.clear();
  const saved = path.join(deps.homeDir, '.atris', 'credentials.json');
  fs.writeFileSync(saved, JSON.stringify({ token: pass('user-a', 1), refresh_token: 'r1', user_id: 'user-a', provider: 'google' }));
  const env = { ...scrubAgentEnv(), HOME: deps.homeDir, USERPROFILE: deps.homeDir, ATRIS_API_URL: a.base, ATRIS_SKIP_UPDATE_CHECK: '1' };
  await new Promise((done) => { execFile(process.execPath, [path.join(__dirname, '..', 'bin', 'atris.js'), 'sentinel', 'loop'], { env, cwd: deps.homeDir }, done); });
  assert.deepStrictEqual([a.open(), JSON.parse(fs.readFileSync(saved)).refresh_token], [BOTH, 'r2']);
});

test('words that a stranger, an AI or a list of parts chose stay here', async (t) => {
  const { deps, project } = await setup(t);
  const file = path.join(deps.homeDir, '.atris', 'sentinel', 'health', `${project('Café').id}.json`);
  const saved = JSON.parse(fs.readFileSync(file));
  const rules = [...Object.keys(online.OURS), 'new:rule'];
  saved.findings = rules.map((rule, i) => ({ ...saved.findings[0], id: `x${i}`, rule, file: `${i}`, title: `STRANGER ${i}`, why: 'STRANGER', fix: 'STRANGER', detail: 'STRANGER' }));
  fs.writeFileSync(file, JSON.stringify(saved));
  const sent = online.preview(deps).filter((e) => e.repo === 'Cafe' && e.kind === 'threat');
  assert.deepStrictEqual([sent.length, JSON.stringify(sent).includes('STRANGER')], [rules.length, false]);
  // The server refuses a sentence it does not find plain.
  for (const words of [...Object.values(online.OURS).flat(), ...Object.values(RULES).flatMap((r) => [`${r.title}.`, r.fix])]) assert.ok(serverPlain(words), words);
});
