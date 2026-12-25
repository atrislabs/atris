'use strict';

// Sentinel for anyone, in three words.
//
//   atris sentinel protect [folder]     look after this folder from now on
//   atris sentinel dashboard [name]     how every protected folder is doing
//   atris sentinel loop                 check them all, now or on a timer
//
// The checks and their words are in lib/sentinel-health.js, the page in
// lib/sentinel-dashboard.js.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const health = require('../lib/sentinel-health');
const page = require('../lib/sentinel-dashboard');

const BIN = path.join(__dirname, '..', 'bin', 'atris.js');
const BUSY = 3; // another check is running, so this one did not happen
const EVERY = { hour: 3600, day: 86400, week: 604800 };

const HELP = {
  protect: `
  atris sentinel protect [folder]     look after a folder from now on

  works on any folder: papers, invoices, photos, a website, an app.
  it reads the files in it and tells you in plain words what is dangerous
  and what to do. then it checks again every day. it changes nothing and
  needs no AI. your files stay on this computer. for an app, the names of
  its outside parts are looked up in a public list of known holes.

    atris sentinel protect                    the folder you are in
    atris sentinel protect ~/Documents        another one
    atris sentinel protect --no-timer         check now, do not check again by itself
    atris sentinel protect --stop [folder]    stop looking after it
`,
  dashboard: `
  atris sentinel dashboard            open the dashboard in your browser

  shows what needs you, what is worth a look, what was checked and what was
  not. the page runs on this computer only.

    atris sentinel dashboard shop             everything about one folder, here
    atris sentinel dashboard --text           a short list here, no browser
    atris sentinel dashboard --json           the same for a program or an AI
`,
  loop: `
  atris sentinel loop                 check every protected folder now

    atris sentinel loop --every hour          and by itself: hour, day or week
    atris sentinel loop --off                 stop checking by itself
    atris sentinel loop --stay                keep checking while this window is open
`,
};

function parse(argv, flags, values = []) {
  const o = { words: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    const [name, given] = a.replace(/^--/, '').split(/=(.*)/s);
    if (!a.startsWith('-')) o.words.push(a);
    else if (a.startsWith('--') && values.includes(name)) { o[name] = given !== undefined ? given : argv[i += 1]; if (o[name] === undefined) throw new Error(`--${name} needs a value`); } else if (a.startsWith('--') && flags.includes(name) && given === undefined) o[name.replace(/-(\w)/g, (_, c) => c.toUpperCase())] = true;
    else throw new Error(`unknown flag: ${a}`);
  }
  return o;
}

// ---------------------------------------------------------------- the timer

// The timer looks every hour, and a folder is checked once its last check is
// old enough. A computer that slept through the night catches up when it wakes.
function timer(deps) {
  const keep = require('../lib/campaign-keep');
  const home = health.homeOf(deps);
  return { keep, plan: keep.planKeep({ root: home, home: health.base(deps), homeDir: home, atrisBin: BIN, platform: deps.platform, job: { name: 'sentinel-loop', args: ['sentinel', 'loop', '--timer'], every_seconds: 3600, marker: 'ATRIS_SENTINEL_LOOP', log: 'loop.log' } }) };
}

function due(project, every, deps) {
  const h = health.readHealth(project.id, deps);
  return !h || Date.now() - Date.parse(h.checked_at) > (EVERY[every] || EVERY.day) * 1000 - 600000; // ten minutes of slack, so hourly stays hourly
}

function saveEvery(every, deps) {
  const data = health.readProjects(deps);
  if (every) data.every = every; else delete data.every;
  health.writeJson(path.join(health.base(deps), 'projects.json'), data);
}

// Returns '' when the timer is set, else why it is not.
function setTimer(every, deps) {
  if ((deps.platform || process.platform) === 'win32') return 'this version cannot set a timer on Windows. keep a window open with: atris sentinel loop --stay';
  const { keep, plan } = timer(deps);
  const r = keep.installKeep(plan, deps.spawn ? { spawn: deps.spawn } : {});
  if (!r.ok) return 'this computer has no timer Sentinel can use. check when you like with: atris sentinel loop';
  saveEvery(every, deps);
  return '';
}

function stopTimer(deps) {
  const { keep, plan } = timer(deps);
  const r = keep.removeKeep(plan, deps.spawn ? { spawn: deps.spawn } : {});
  if (r.ok) saveEvery('', deps);
  return r;
}

// A note on the screen when a timed check finds something new. The words go
// as arguments, so a file name can never become a command.
function notify(title, text, { platform = process.platform, run = spawnSync } = {}) {
  if (platform === 'darwin') run('osascript', ['-e', 'on run argv', '-e', 'display notification (item 2 of argv) with title (item 1 of argv)', '-e', 'end run', title, text], { timeout: 10000 });
  else if (platform !== 'win32') run('notify-send', ['--', title, text], { timeout: 10000 });
}

// ---------------------------------------------------------------- checking

// Two rounds at once would read everything twice. The first one wins. A lock
// left by a program that is gone, or from before the computer started, is old.
function lock(deps) {
  const file = path.join(health.base(deps), 'loop.lock');
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  for (let i = 0; i < 2; i += 1) {
    try { fs.writeFileSync(file, String(process.pid), { flag: 'wx' }); return () => fs.rmSync(file, { force: true }); } catch {}
    let alive = false;
    try { process.kill(Number(fs.readFileSync(file, 'utf8')), 0); alive = true; } catch (e) { alive = e.code === 'EPERM'; }
    try { if (alive && fs.statSync(file).mtimeMs > Date.now() - os.uptime() * 1000) return null; } catch {}
    fs.rmSync(file, { force: true });
  }
  return null;
}

async function round(projects, deps, { say = () => {}, progress = false } = {}) {
  const results = [];
  for (const p of projects) {
    let shown = 0;
    const onFile = progress && process.stderr.isTTY ? (i, n) => { if (Date.now() - shown > 200 || i === n) { shown = Date.now(); process.stderr.write(`\r  reading ${p.name}: ${i} of ${n} files${i === n ? '\n' : ''}`); } } : null;
    const h = await health.checkProject(p, deps, { onFile });
    addToRecord(p, h, deps);
    results.push({ project: p, health: h, summary: health.summary(h, p) });
    say(results[results.length - 1]);
  }
  page.writePage(deps);
  return results;
}

// The signed record gets one line for each check (lib/sentinel-record.js).
function addToRecord(project, h, deps) {
  if (deps.record === false) return;
  const rec = require('../lib/sentinel-record');
  const o = { recordHome: deps.recordHome, homeDir: deps.homeDir };
  try { const entry = rec.entryFromFolder(project.path, h, o); if (entry) rec.appendSafe(project.path, entry, o); } catch (e) { console.error(`  warning: this check was not added to the signed record: ${e.message}`); }
}

async function protectCommand(argv, deps = {}) {
  const o = parse(argv, ['no-timer', 'stop', 'json']);
  const folder = o.words[0] || deps.root || process.cwd();
  if (o.stop) {
    const p = health.findProject(folder, deps);
    if (!p) { console.error(`  Sentinel is not looking after ${folder}.`); return 2; }
    health.removeProject(p.id, deps);
    if (!health.readProjects(deps).projects.length) stopTimer(deps);
    page.writePage(deps);
    console.log(`  Sentinel no longer looks after ${p.name}. your files were not touched.`);
    return 0;
  }
  const { project, added } = health.addProject(folder, deps);
  const free = lock(deps);
  if (!free) { console.error('  a check is running already. try again when it is done.'); return BUSY; }
  let r;
  try { [r] = await round([project], deps, { progress: !o.json }); } finally { free(); }
  const had = health.readProjects(deps).every;
  const noTimer = o.noTimer || had ? '' : setTimer('day', deps);
  const st = page.state(deps);
  if (o.json) { console.log(JSON.stringify({ added, timer: health.readProjects(deps).every || null, ...st.projects.find((p) => p.id === project.id) }, null, 2)); return r.summary.state === 'needs' ? 1 : 0; }
  console.log(page.renderText({ ...st, projects: st.projects.filter((p) => p.id === project.id) }));
  console.log(added ? `  Sentinel now looks after ${project.name}.` : `  Sentinel was already looking after ${project.name}. it checked it again.`);
  const every = health.readProjects(deps).every;
  if (every) console.log(`  it checks again every ${every}. stop that with: atris sentinel loop --off`);
  if (noTimer) console.log(`  ${noTimer}`);
  if (/[\\/]_npx[\\/]/.test(BIN) && every) console.log('  to keep that working, run this once: npm install -g atris');
  console.log('  see it any time: atris sentinel dashboard\n');
  return r.summary.state === 'needs' ? 1 : 0;
}

async function loopCommand(argv, deps = {}) {
  const o = parse(argv, ['off', 'stay', 'timer', 'json'], ['every', 'only']);
  if (o.off) { const r = stopTimer(deps); console.log(r.ok ? `  Sentinel no longer checks by itself. check when you like with: atris sentinel loop` : `  could not remove the timer: ${r.error}`); return r.ok ? 0 : 1; }
  if (o.every && !EVERY[o.every]) { console.error('  --every takes hour, day or week'); return 2; }
  const { every, projects: all } = health.readProjects(deps);
  let projects = o.timer ? all.filter((p) => due(p, every, deps)) : all;
  if (o.timer && !projects.length) return 0;
  if (o.only) projects = projects.filter((p) => p.id === o.only);
  if (!projects.length) { console.error(o.only ? '  that folder is not on the list' : '  no folder is protected yet. start with: atris sentinel protect <folder>'); return 2; }
  if (o.every) { const no = setTimer(o.every, deps); console.log(no ? `  ${no}` : `  Sentinel now checks every ${o.every}. stop that with: atris sentinel loop --off`); if (no && !o.stay) return 1; }
  const once = async () => {
    const free = lock(deps);
    if (!free) { if (!o.timer) console.error('  a check is running already.'); return null; }
    try { return await round(projects, deps, { progress: !o.timer && !o.json && !o.only }); } finally { free(); }
  };
  for (;;) {
    const results = await once();
    if (!results) return o.timer ? 0 : BUSY;
    const fresh = results.flatMap((r) => r.health.findings.filter((f) => r.health.fresh.includes(f.id) && f.level === 'danger').map((f) => ({ r, f })));
    if (o.timer || o.stay) for (const { r, f } of fresh.slice(0, 3)) (deps.notify || notify)(`Sentinel: ${r.project.name}`, f.title);
    if (o.json) console.log(JSON.stringify(page.state(deps), null, 2));
    else if (o.timer) console.log(`${new Date().toISOString()} checked ${health.one(results.length, 'folder')}, ${health.one(fresh.length, 'new problem')}`);
    else if (!o.only) console.log(page.renderText(page.state(deps)));
    if (!o.stay) return results.some((r) => r.summary.state === 'needs') ? 1 : 0;
    console.log('  checking again in an hour. press ctrl-c to stop.');
    await new Promise((go) => { setTimeout(go, deps.stayMs || 3600000); });
  }
}

// Run a check in its own process, so the page keeps answering meanwhile.
function checkApart(id, deps) {
  return new Promise((resolve, reject) => {
    const c = spawn(process.execPath, [BIN, 'sentinel', 'loop', '--only', id], { stdio: 'ignore', env: { ...process.env, ATRIS_SKIP_UPDATE_CHECK: '1', ...(deps.homeDir ? { HOME: deps.homeDir } : {}) } });
    c.on('error', reject);
    c.on('exit', (code) => (code === 0 || code === 1 ? resolve() : reject(new Error(code === BUSY ? 'Another check is running. Try again in a minute.' : 'The check did not finish.'))));
  });
}

async function dashboardCommand(argv, deps = {}) {
  const o = parse(argv, ['json', 'text', 'no-open']);
  let st = page.state(deps);
  if (o.words[0]) {
    const p = health.findProject(o.words[0], deps);
    if (!p) { console.error(`  no protected folder is called ${o.words[0]}. the list: atris sentinel dashboard --text`); return 2; }
    st = { ...st, projects: st.projects.filter((x) => x.id === p.id) };
  }
  const code = st.projects.some((p) => p.state === 'needs') ? 1 : 0;
  if (o.json) { console.log(JSON.stringify({ headline: page.headline(st), ...st }, null, 2)); return code; }
  if (o.words[0] || o.text || !(deps.tty ?? process.stdout.isTTY)) { console.log(page.renderText(st, { full: Boolean(o.words[0]) })); return code; }
  const s = await page.serve({ deps, check: deps.check || ((id) => checkApart(id, deps)) });
  console.log(`\n  ${page.headline(st)}\n\n  your dashboard: ${s.url}\n  leave this window open while you use it. press ctrl-c to close it.\n`);
  if (!o.noOpen) try { require('../utils/auth').openBrowser(s.url); } catch {}
  await (deps.until || new Promise((done) => { process.once('SIGINT', done); process.once('SIGTERM', done); }));
  await s.close();
  return 0;
}

const COMMANDS = { protect: protectCommand, dashboard: dashboardCommand, loop: loopCommand };

async function homeCommand(word, argv, deps = {}) {
  if (argv.includes('--help') || argv.includes('-h')) { console.log(HELP[word]); return 0; }
  try { return await COMMANDS[word](argv, deps); } catch (e) { console.error(`  ${e.message}`); return 2; }
}

module.exports = { homeCommand, notify };
