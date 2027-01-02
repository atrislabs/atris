'use strict';

// Sentinel on a real Mac: launchd really runs the check, it reads the Downloads
// folder, and it stops when told. This sets a real timer in a real home folder,
// so it runs only on a throwaway Mac (.github/workflows/macos-sandbox.yml).

const test = require('node:test');
const assert = require('node:assert');
const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const health = require('../lib/sentinel-health');

const skip = process.platform === 'darwin' && process.env.CI ? false : 'needs a throwaway Mac';
const BIN = path.join(__dirname, '..', 'bin', 'atris.js');
const DOMAIN = `gui/${process.getuid ? process.getuid() : 0}`;
const run = (cmd, ...args) => { const r = spawnSync(cmd, args, { encoding: 'utf8', timeout: 120000 }); return { code: r.status, out: `${r.stdout}${r.stderr}` }; };
const sentinel = (...args) => run(process.execPath, BIN, 'sentinel', ...args);

test('launchd checks a protected folder again by itself, until it is told to stop', { skip }, async (t) => {
  const dir = path.join(os.homedir(), 'Downloads', 'sentinel on a mac');
  t.after(() => { sentinel('protect', '--stop', dir); fs.rmSync(dir, { recursive: true, force: true }); });
  fs.mkdirSync(dir, { recursive: true });
  fs.copyFileSync('/bin/echo', path.join(dir, 'Invoice 2231.pdf'));
  fs.writeFileSync(path.join(dir, 'menu.txt'), 'soup\n');

  const first = sentinel('protect', dir, '--json');
  const said = JSON.parse(first.out.slice(first.out.indexOf('{')));
  assert.strictEqual(said.timer, 'day', first.out);
  assert.strictEqual(first.code, 1, 'a program that calls itself a PDF needs the person');
  const label = fs.readdirSync(path.join(os.homedir(), 'Library', 'LaunchAgents')).find((f) => f.startsWith('ai.atris.sentinel-loop.')).replace(/\.plist$/, '');
  const job = () => run('launchctl', 'print', `${DOMAIN}/${label}`);
  const loaded = () => job().code === 0;
  assert.ok(loaded());
  // The first turn comes at once. On a Mac that guards Downloads it makes the Mac ask.
  for (let i = 0; i < 60 && !/runs = 1\n[^]*last exit code = 0/.test(job().out); i += 1) await new Promise((go) => { setTimeout(go, 500); });
  assert.match(job().out, /state = not running/, job().out);

  // As if the last check was two days ago, and something new came in since.
  const project = health.findProject(dir);
  const file = path.join(os.homedir(), '.atris', 'sentinel', 'health', `${project.id}.json`);
  const read = () => JSON.parse(fs.readFileSync(file, 'utf8'));
  const old = new Date(Date.now() - 48 * 3600000).toISOString();
  fs.writeFileSync(file, JSON.stringify({ ...read(), checked_at: old }));
  fs.copyFileSync('/bin/echo', path.join(dir, 'Résumé.docx'));
  assert.strictEqual(run('launchctl', 'kickstart', `${DOMAIN}/${label}`).code, 0);
  // It notes the time first and says what it found at its end.
  const log = () => fs.readFileSync(path.join(os.homedir(), '.atris', 'sentinel', 'loop.log'), 'utf8');
  for (let i = 0; i < 60 && (read().checked_at === old || !log()); i += 1) await new Promise((go) => { setTimeout(go, 1000); });
  assert.match(log(), /checked 1 folder, 1 new problem$/m);
  assert.deepStrictEqual(read().findings.filter((f) => f.level === 'danger').map((f) => f.file).sort(), ['Invoice 2231.pdf', 'Résumé.docx']);

  assert.strictEqual(sentinel('protect', '--stop', dir).code, 0);
  assert.ok(!loaded());
});

// Nobody may press keys on this Mac without being asked, so the window is
// looked at and closed, and its two answers come from the same program.
test('the window for choosing a folder opens, waits for the person and goes with the page', { skip }, async () => {
  const { chooser, choose } = require('../lib/sentinel-dashboard');
  const end = new AbortController();
  let got = 'waiting';
  const done = choose({ signal: end.signal }).then((folder) => { got = `chose ${folder}`; }, (e) => { got = e.message; });
  const windows = () => run('osascript', '-l', 'JavaScript', '-e', 'ObjC.import("CoreGraphics"); JSON.stringify(ObjC.deepUnwrap(ObjC.castRefToObject($.CGWindowListCopyWindowInfo($.kCGWindowListOptionOnScreenOnly, 0))).map((w) => w.kCGWindowOwnerName))').out;
  let seen = '';
  for (let i = 0; i < 20 && !/"osascript"/.test(seen); i += 1) { await new Promise((go) => { setTimeout(go, 1000); }); seen = windows(); }
  assert.match(seen, /"osascript"/, 'the window is on the screen');
  assert.strictEqual(got, 'waiting');
  end.abort();
  await done;
  const says = (line) => choose({ how: { ...chooser(), args: ['-e', line] } });
  assert.strictEqual(await says('error number -128'), '', 'closed by the person');
  assert.ok(fs.statSync(await says('POSIX path of (path to home folder)')).isDirectory());
});
