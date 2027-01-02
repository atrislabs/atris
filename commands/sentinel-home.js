'use strict';

// Sentinel for anyone, in four words.
//
//   atris sentinel protect <folder>     look after this folder from now on
//   atris sentinel dashboard [name]     how every protected folder is doing
//   atris sentinel loop                 check them all, now or on a timer
//   atris sentinel online               see the folders in the Atris account
//
// The checks and their words are in lib/sentinel-health.js, the page in
// lib/sentinel-dashboard.js, what the account gets in lib/sentinel-online.js.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const health = require('../lib/sentinel-health');
const page = require('../lib/sentinel-dashboard');
const account = require('../lib/sentinel-online');
const assets = require('../lib/sentinel-assets');
const { cleanName } = require('../lib/sentinel-folder-text');
const { pidAlive } = require('../lib/process-alive');

const BIN = path.join(__dirname, '..', 'bin', 'atris.js');
const BUSY = 3; // another check is running, so this one did not happen
const HELD = 4; // this folder is paused or not active, so it was not read
const { EVERY } = health;

const HELP = {
  protect: `
  atris sentinel protect <folder>     look after a folder from now on

  works on any folder: papers, invoices, photos, a website, an app.
  it reads the files in it and tells you in plain words what is dangerous
  and what to do. then it checks again every day. it changes nothing and
  needs no AI. your files stay on this computer. for an app, the names of
  its outside parts are looked up in a public list of known holes. parts of
  your own, from a private registry, git or a folder, are left out.

    atris sentinel protect ~/Documents        this folder, or name several
    atris sentinel protect                    the folder you are in
    atris sentinel protect --no-timer         check now, do not check again by itself
    atris sentinel protect --pause [folder]   read nothing in it until --resume
    atris sentinel protect --stop [folder]    stop looking after it
    atris sentinel protect <folder> --as "name"   the name it has in your account

  pause, resume and stop count at once, also without the internet.
  these are checks from your computer: they run only while it is on.
`,
  dashboard: `
  atris sentinel dashboard            open the dashboard in your browser

  add a folder there with a click. it shows what needs you, what is worth a
  look, what was checked and what was not. the page runs on this computer only.

    atris sentinel dashboard shop             everything about one folder, here
    atris sentinel dashboard --text           a short list here, no browser
    atris sentinel dashboard --json           the same for a program or an AI
`,
  loop: `
  atris sentinel loop                 check every protected folder now

    atris sentinel loop --every hour          and by itself: hour, day or week
    atris sentinel loop --off                 stop checking by itself
    atris sentinel loop --stay                keep checking while this window is open

  this runs on your computer, not in the cloud. a check that came due while it
  was off runs within an hour after it is on again. days in between stay unchecked.
  a fix that was said yes to online is listed here with the command to merge it.
  nothing is ever merged for you.
`,
  online: `
  atris sentinel online               see your folders in your Atris account

  off until you switch it on. then your account shows how your folders are
  doing, so you can look from your phone or ask your AI. the page for that is
  part of Atris Pro. your account gets the names of the folders, what kind of
  problems they have and what could not be checked. never a file, its name or
  what is in it. one exception: a fix you made with atris sentinel fix goes along
  with the lines it changes, so that you can read it there before you say yes.
  a change that shows a password or key always stays here.

  while it is on, only folders that are active in your account are checked. you
  add them there under the name they have here, and say that you may protect them.

    atris sentinel online                     is it on, and exactly what is sent
    atris sentinel online --on                switch it on (sign in first: atris login)
    atris sentinel online --on --no-fixes     the same, without the lines of a fix
    atris sentinel online --off               stop. what your account heard before stays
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
  return { keep, how: deps.spawn ? { spawn: deps.spawn } : {}, plan: keep.planKeep({ root: home, home: health.base(deps), homeDir: home, atrisBin: deps.bin || BIN, platform: deps.platform, job: { name: 'sentinel-loop', args: ['sentinel', 'loop', '--timer'], every_seconds: 3600, at_once: true, marker: 'ATRIS_SENTINEL_LOOP', log: 'loop.log' } }) };
}

function due(project, every, deps) {
  const h = health.readHealth(project.id, deps);
  const hours = assets.hoursOf(project.id, deps); // what the account asks for, when it is more often
  return !h || assets.isNew(project.id, deps) || !health.within(h.checked_at, Math.min(EVERY[every] || EVERY.day, hours * 3600 || Infinity) * 1000 - 600000); // ten minutes of slack, so hourly stays hourly
}

function saveEvery(every, deps) {
  const data = health.readProjects(deps);
  if (every) data.every = every; else delete data.every;
  health.writeJson(path.join(health.base(deps), 'projects.json'), data);
}

// Sets the timer and reads it back. Returns '' when it is really there, else
// why not. An old timer of ours is replaced, so one that still points at an
// atris that moved is repaired by the next protect.
function setTimer(every, deps) {
  if ((deps.platform || process.platform) === 'win32') return 'this version cannot set a timer on Windows. keep a window open with: atris sentinel loop --stay';
  const { keep, plan, how } = timer(deps);
  let is = keep.readKeep(plan, how);
  let error = is.error;
  if (!error && !is.same) {
    error = keep.installKeep(plan, how).error;
    is = keep.readKeep(plan, how);
  }
  if (is.same) { saveEvery(every, deps); return ''; }
  if (is.on === false) saveEvery('', deps);
  return `it can not check again by itself: ${error || is.error || 'the timer did not stay'}. check when you like with: atris sentinel loop`;
}

function stopTimer(deps) {
  const { keep, plan, how } = timer(deps);
  const r = keep.removeKeep(plan, how);
  if (r.ok) saveEvery('', deps);
  return r;
}

// How often it checks by itself, asked from the timer and not from our notes.
// '' when there is no timer. When someone took it out, the notes follow.
function timerNow(deps) {
  const { every } = health.readProjects(deps);
  if (!every) return '';
  const { keep, plan, how } = timer(deps);
  const is = keep.readKeep(plan, how);
  if (is.on) return every;
  if (is.on === false) saveEvery('', deps);
  return '';
}

// A Mac asks before a program that runs by itself may open Documents and the like.
const macAsks = (p, deps) => require('../lib/sentinel-folder').macAsks(p.path, health.homeOf(deps), deps.platform);

// A note on the screen when a timed check finds something new. The words go
// as arguments, so a file name can never become a command.
function notify(title, text, { platform = process.platform, run = spawnSync } = {}) {
  if (platform === 'darwin') run('osascript', ['-e', 'on run argv', '-e', 'display notification (item 2 of argv) with title (item 1 of argv)', '-e', 'end run', title, text], { timeout: 10000 });
  else if (platform !== 'win32') run('notify-send', ['--', title, text], { timeout: 10000 });
}

// ---------------------------------------------------------------- checking

// Two rounds at once would read everything twice, so the first one wins. While
// it runs it marks its lock every few seconds. A lock without a mark for ten
// minutes was left behind, whoever has its number now.
const QUIET_MS = 600000;
function lock(name, deps) {
  const file = path.join(health.base(deps), name);
  const mine = `${process.pid} ${crypto.randomBytes(8).toString('hex')}`;
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  for (let i = 0; i < 2; i += 1) {
    try {
      fs.writeFileSync(file, mine, { flag: 'wx', mode: 0o600 });
      const mark = () => { try { fs.utimesSync(file, new Date(), new Date()); } catch {} };
      const beat = setInterval(mark, 5000).unref();
      return { mark, free: () => { clearInterval(beat); try { if (fs.readFileSync(file, 'utf8') === mine) fs.rmSync(file); } catch {} } };
    } catch (e) { if (e.code !== 'EEXIST') throw e; }
    try {
      const quiet = Math.abs(Date.now() - fs.statSync(file).mtimeMs);
      const owner = fs.readFileSync(file, 'utf8');
      // wx can expose the new file before its owner record lands.
      if (quiet < QUIET_MS && (owner.trim() === '' || pidAlive(parseInt(owner, 10) || 0))) return null;
    } catch (e) { if (e.code !== 'ENOENT') throw e; }
    fs.rmSync(file, { force: true });
  }
  return null;
}

// Checks these folders. Null when another round is running. onNew is called
// with a folder's result as soon as it is saved. waited: a person is waiting for
// the answer, so an AI gets a minute now and reads the rest on the timer.
// reads: the folders an AI goes on with, when these are more than the checked.
// tell: tells the person's Atris account, see tellAccount.
// A folder that is paused, or not active in the account, is left out. That is
// asked before each one and while it is read, so a pause counts for the next file
// and for the next question to an AI.
async function round(projects, deps, { progress = false, waited = true, reads = projects, onNew = () => {}, tell = () => tellAccount(deps) } = {}) {
  const mayRead = (p) => !assets.held(p.id, deps);
  const note = (work) => { try { return work(); } catch (e) { console.error(`  warning: your Atris account may not hear of a check, because it could not be noted: ${health.reason(e)}`); return null; } };
  const held = lock('loop.lock', deps);
  if (!held) return null;
  const results = [];
  const keep = (r, h) => { r.health = h; r.summary = health.summary(h, r.project); if (h) { addToRecord(r.project, h, deps); onNew(r.project, h); } };
  try {
    note(() => assets.cutOff(deps));
    // The folder checked longest ago goes last. If reading it ends this program
    // every time, the others still get their turn.
    const last = new Map(projects.map((p) => [p, Date.parse((health.readHealth(p.id, deps) || {}).checked_at) || 0]));
    for (const p of [...projects].sort((a, b) => last.get(b) - last.get(a))) {
      if (!mayRead(p)) continue;
      let shown = 0;
      const onFile = (i, n) => {
        if (Date.now() - shown < 200 && i !== n) return true;
        shown = Date.now();
        held.mark();
        if (progress && process.stderr.isTTY) process.stderr.write(`\r  reading ${p.name}: ${i} of ${n} files${i === n ? '\n' : ''}`);
        return mayRead(p); // false ends the reading before the next file
      };
      const r = { project: p };
      results.push(r);
      const report = note(() => assets.begin(p.id, deps));
      let [done, stopped] = [null, false];
      try { done = await health.checkProject(p, { ...deps, checks: assets.checksOf(p.id, deps), still: () => mayRead(p) }, { onFile, second: false }); keep(r, done); } catch (e) {
        stopped = Boolean(e.stopped);
        if (stopped) { results.pop(); console.error(`  the check of ${cleanName(p.name)} was stopped: ${assets.held(p.id, deps) || e.message}`); } else { keep(r, null); console.error(`  the check of ${p.name} could not be saved: ${health.reason(e)}`); }
      }
      if (report) note(() => report(done, stopped));
    }
    // Swap warnings with the people this computer is in touch with, if any.
    try {
      const net = health.optional('sentinel-net', deps);
      const st = net && await net.sync(deps);
      for (const p of (st && st.problems) || []) console.error(`  your network: ${p}`);
    } catch (e) { console.error(`  warning: could not swap warnings with the others: ${health.reason(e)}`); }
  } finally { held.free(); }
  tell();
  // One AI round at a time, and it never keeps the rules of another one waiting.
  const reading = lock('ai.lock', deps);
  let more = false;
  if (reading) try {
    if (progress && process.stderr.isTTY && aiNow(deps)) process.stderr.write('  now an AI takes a second look, for a minute at most\n');
    for (const p of reads) {
      if (!mayRead(p)) continue;
      try { const h = await health.secondLook(p, waited ? { aiUntil: Date.now() + 60000 / reads.length, ...deps, still: () => mayRead(p) } : { ...deps, still: () => mayRead(p) }); if (h) { more = true; keep(results.find((r) => r.project.id === p.id) || { project: p }, h); } } catch (e) { console.error(`  warning: the second look at ${p.name} could not be saved: ${health.reason(e)}`); }
    }
  } finally { reading.free(); }
  if (more) tell();
  return results;
}

// The person's Atris account shows the same, if they switched that on. This
// goes on beside the rest, so a slow answer keeps nobody waiting for a result,
// and never changes how a check ends. homeCommand waits for the last one.
let told = Promise.resolve('');
function tellAccount(deps) {
  told = told.then(async (before) => {
    const no = await account.sync(deps);
    if (no && no !== before) console.error(`  warning: your Atris account was not updated. ${no}`);
    return no;
  });
  return told;
}

// Asks the account which folders are active. Its last answer stands when it
// can not be reached.
async function askAccount(deps) {
  const no = await assets.tell(deps, { ask: true });
  if (no) console.error(`  warning: ${no}. what your Atris account said last still counts.`);
}

// The folders that are not read now, each with the reason.
const resting = (projects, deps) => projects.flatMap((p) => { const why = assets.held(p.id, deps); return why ? [{ id: p.id, line: `  ${cleanName(p.name)} is not checked: ${why}` }] : []; });
const sayResting = (list) => { if (list.length) console.log([...list.map((x) => x.line), ''].join('\n')); };

// How long nobody looked, when the timer should have. It runs only while the
// computer is on, and the days in between are never filled in.
function gapOf(p, every, deps) {
  const h = every && health.readHealth(p.id, deps);
  const since = h && Math.max(Date.parse(h.checked_at), Date.parse(p.resumed_at) || 0); // a pause is no gap
  const hours = h ? Math.floor((Date.now() - since) / 3600000) : 0;
  return hours * 3600 > 2 * EVERY[every] ? `  ${cleanName(p.name)} had no check for ${hours < 48 ? health.one(hours, 'hour') : health.one(Math.floor(hours / 24), 'day')}. this computer was off or asleep, or the timer did not run.` : '';
}

// What became of the fixes, once the account was told and asked.
async function sayFixes(deps) {
  await told;
  const list = require('../lib/sentinel-proposals').lines(deps);
  if (list.length) console.log([...list, ''].join('\n'));
}

// Null when no AI is set up, else what it says about itself.
function aiNow(deps) { try { return health.optional('sentinel-ai', deps).aiState(deps); } catch { return null; } }

// 1 when something needs the person, 2 when not everything could be checked.
const codeOf = (states) => (states.includes('needs') ? 1 : states.every((s) => s === 'good') ? 0 : 2);

// The signed record gets one line for each check (lib/sentinel-record.js).
function addToRecord(project, h, deps) {
  if (deps.record === false) return;
  const rec = require('../lib/sentinel-record');
  const o = { recordHome: deps.recordHome, homeDir: deps.homeDir };
  try { const entry = rec.entryFromFolder(project.path, h, o); const warn = entry && rec.warnLine(rec.appendSafe(project.path, entry, o)); if (warn) console.error(warn); } catch (e) { console.error(`  warning: this check was not added to the signed record: ${e.message}`); }
}

// Where protect starts when no folder was named. Nobody means a whole home
// folder or a whole disk by that.
function folderHere(deps) {
  const at = path.resolve(deps.root || process.cwd());
  if (at === path.parse(at).root || health.isEverything(at, deps)) throw new Error('which folder should Sentinel look after? here it would be everything you have. for example: atris sentinel protect ~/Documents\n  or choose one with the mouse: atris sentinel dashboard');
  return at;
}

async function stopLooking(folders, deps) {
  let code = 0;
  for (const f of folders) {
    const p = health.findProject(f, deps);
    if (!p) { console.error(`  Sentinel is not looking after ${f}.`); code = 2; continue; }
    let held = [];
    try { held = page.readAside(deps).filter((x) => x.project === p.id || path.dirname(x.from) === p.path || x.from.startsWith(`${p.path}${path.sep}`)); } catch (e) { console.error(`  the list of files you moved away could not be read: ${health.reason(e)}`); code = 1; }
    const link = assets.linkOf(p.id, deps);
    health.removeProject(p.id, deps);
    console.log(`  Sentinel no longer looks after ${p.name}.${held.length ? '' : ' your files were not touched.'}`);
    if (held.length) console.log([`  ${health.one(held.length, 'file')} you moved away from it ${held.length === 1 ? 'is' : 'are'} still kept by Sentinel:`, ...held.map((x) => `    ${x.name}`), `  to get ${held.length === 1 ? 'it' : 'them'} back: atris sentinel dashboard, then History, then Put it back`].join('\n'));
    if (link) console.log(`  your Atris account still has "${link.name}". only you can remove it there: ${assets.pageUrl()}`);
  }
  await tellAccount(deps);
  if (health.readProjects(deps).projects.length) return code;
  if (inUse(deps)) { if (timerNow(deps)) console.log('  the timer stays until your Atris account knows that.'); return code; }
  const r = stopTimer(deps);
  if (!r.ok) console.error(`  the timer is still set: ${r.error}`);
  return r.ok ? code : 1;
}

// The timer goes when no folder is left and the account knows it.
const inUse = (deps) => health.readProjects(deps).projects.length > 0 || account.owes(deps);

// Counts here at once, and the account hears of it. What is switched on there, only the person changes on the website.
async function pauseFolders(folders, paused, deps) {
  let code = 0;
  for (const f of folders) {
    const p = health.findProject(f, deps);
    if (!p) { console.error(`  Sentinel is not looking after ${f}.`); code = 2; continue; }
    if (paused ? !p.paused : p.paused || p.there) assets.pause(p.id, paused, deps);
    const why = !paused && assets.held(p.id, deps);
    console.log(paused ? `  ${cleanName(p.name)} is paused. nothing in it is read until: atris sentinel protect --resume ${assets.quote(p.path)}` : why ? `  ${cleanName(p.name)} is not paused here any more, but it is not checked yet: ${why}` : `  ${cleanName(p.name)} is checked again, with the next round. to check it now: atris sentinel loop`);
  }
  const no = await assets.tell(deps);
  if (no) console.error(`  warning: your Atris account does not know that yet. ${no}`);
  return code;
}

// For a program or an AI: why this folder is not read now, or nothing.
const notRead = (p, deps) => { const why = assets.held(p.id, deps); return why ? { not_read_now: why } : {}; };

async function protectCommand(argv, deps = {}) {
  const o = parse(argv, ['no-timer', 'stop', 'pause', 'resume', 'json'], ['as']);
  if ([o.stop, o.pause, o.resume].filter(Boolean).length > 1) throw new Error('say one of --pause, --resume and --stop');
  if (o.pause || o.resume) return pauseFolders(o.words.length ? o.words : [deps.root || process.cwd()], Boolean(o.pause), deps);
  if (o.stop) return stopLooking(o.words.length ? o.words : [deps.root || process.cwd()], deps);
  const picked = new Map();
  let missed = 0;
  for (const f of o.words.length ? o.words : [folderHere(deps)]) {
    try { const { project, added } = health.addProject(f, deps); if (!picked.has(project.id)) picked.set(project.id, { project, added }); } catch (e) { missed += 1; console.error(`  ${e.message}`); }
  }
  if (!picked.size) return 2;
  if (o.as && picked.size > 1) throw new Error('--as names one folder');
  if (o.as) assets.nameIt([...picked.keys()][0], o.as, deps);
  await askAccount(deps);
  const results = await round([...picked.values()].map((x) => x.project), deps, { progress: !o.json });
  if (!results) { console.error('  a check is running already. try again when it is done.'); return BUSY; }
  const no = o.noTimer ? '' : setTimer(health.readProjects(deps).every || 'day', deps);
  const every = no ? '' : timerNow(deps);
  const st = page.state(deps);
  const mine = st.projects.filter((p) => picked.has(p.id)).map((p) => ({ added: picked.get(p.id).added, ...p }));
  const rest = resting([...picked.values()].map((x) => x.project), deps);
  const code = codeOf(results.map((r) => r.summary.state)) || (missed || rest.length ? 2 : 0);
  if (o.json) {
    for (const p of mine) Object.assign(p, notRead(p, deps));
    const timed = { timer: every || null, ...(no ? { timer_problem: no } : {}) };
    console.log(JSON.stringify(mine.length === 1 ? { ...timed, ...mine[0] } : { ...timed, projects: mine }, null, 2));
    return code;
  }
  console.log(page.renderText({ ...st, projects: mine }));
  sayResting(rest);
  for (const p of mine) console.log(p.added ? `  Sentinel now looks after ${p.name}.` : `  Sentinel was already looking after ${p.name}.`);
  if (every) console.log(`  it checks again every ${every}, while this computer is on. stop that with: atris sentinel loop --off`);
  if (every && mine.some((p) => p.added && macAsks(p, deps))) console.log('  your Mac may now ask if node may open your files. node is the program that does these checks, so allow it.');
  if (no) console.log(`  ${no}`);
  // npx keeps its own copy of atris, and the timer would stop with it. A timer
  // set from an installed atris takes the place of this one.
  if (every && /[\\/]_npx[\\/]/.test(deps.bin || BIN)) console.log(`  that uses a copy of atris that goes away when npm cleans up. to make it last, run these two:\n    npm install -g atris\n    atris sentinel loop --every ${every}`);
  console.log('  see it any time: atris sentinel dashboard\n');
  return code;
}

async function loopCommand(argv, deps = {}) {
  const o = parse(argv, ['off', 'stay', 'timer', 'json'], ['every', 'only']);
  if (o.off) { const r = stopTimer(deps); console.log(r.ok ? `  Sentinel no longer checks by itself. check when you like with: atris sentinel loop` : `  could not remove the timer: ${r.error}`); return r.ok ? 0 : 1; }
  if (o.every && !EVERY[o.every]) { console.error('  --every takes hour, day or week'); return 2; }
  await askAccount(deps);
  const pick = () => { const { every, projects } = health.readProjects(deps); return projects.filter((p) => (!o.only || p.id === o.only) && (!o.timer || due(p, every, deps))); };
  let projects = pick();
  // The first turn comes right after the timer was set, with nothing due yet. So
  // the Mac asks now, while the person is there, and not at the next check.
  if (o.timer) for (const p of health.readProjects(deps).projects) if (!assets.held(p.id, deps) && macAsks(p, deps)) try { fs.readdirSync(p.path); } catch {}
  // An AI with files still to read goes on every hour, also when no folder is due.
  const reads = o.timer && (aiNow(deps) || {}).waiting ? health.readProjects(deps).projects : undefined;
  // The page and the AI that ask for one folder wait for the end of this
  // program. They tell the account themselves, after they have the result.
  const tell = o.only ? () => {} : () => tellAccount(deps);
  if (!projects.length && !reads) {
    await tell();
    if (!o.timer) { console.error(o.only ? '  that folder is not on the list' : '  no folder is protected yet. start with: atris sentinel protect <folder>'); return 2; }
    if (!inUse(deps)) stopTimer(deps);
    return 0;
  }
  if (o.only && projects.length && assets.held(projects[0].id, deps)) { sayHeldOnly(projects[0], deps); return HELD; }
  if (o.every) { const no = setTimer(o.every, deps); console.log(no ? `  ${no}` : `  Sentinel now checks every ${o.every}. stop that with: atris sentinel loop --off`); if (no && !o.stay) return 1; }
  const alone = o.timer || o.stay;
  for (;; projects = pick()) { // someone may have added or stopped a folder in the meantime
    let fresh = 0;
    const onNew = (p, h) => {
      if (alone && h.stuck) (deps.notify || notify)(`Sentinel: ${p.name}`, 'This folder could not be checked. The dashboard says why.');
      const ids = new Set(h.fresh);
      for (const f of h.findings) if (ids.has(f.id) && f.level === 'danger') { fresh += 1; if (alone && fresh <= 3) (deps.notify || notify)(`Sentinel: ${p.name}`, f.title); }
    };
    const { every } = health.readProjects(deps);
    const gaps = projects.filter((p) => !assets.held(p.id, deps)).map((p) => gapOf(p, every, deps)).filter(Boolean);
    const results = await round(projects, deps, { progress: !o.timer && !o.json && !o.only, waited: !alone, reads, onNew, tell });
    if (!results) {
      console.error('  a check is running already.');
      if (!o.stay) return BUSY;
    } else {
      const rest = resting(projects, deps);
      if (gaps.length && !o.json) console.log(gaps.join('\n'));
      if (o.json) console.log(JSON.stringify(withResting(page.state(deps), deps), null, 2));
      else if (o.timer) console.log(`${new Date().toISOString()} checked ${health.one(results.length, 'folder')}, ${health.one(fresh, 'new problem')}${results.map((r) => (r.summary.state === 'unchecked' ? `. ${r.project.name}: ${r.summary.say}` : '')).join('')}`);
      else if (!o.only) { console.log(page.renderText(page.state(deps))); sayResting(rest); await sayFixes(deps); }
      // Whoever asks for one folder by its id wants to know if the check took place.
      if (o.only) return !results.length ? HELD : results.every((r) => r.health && r.health.areas.some((x) => x.id === 'files' && x.state === 'checked')) ? 0 : 2;
      if (!o.stay) return codeOf(results.map((r) => r.summary.state)) || (rest.length ? 2 : 0);
    }
    console.log('  checking again in an hour. press ctrl-c to stop.');
    await (deps.wait ? deps.wait() : new Promise((go) => { setTimeout(go, 3600000); }));
    await askAccount(deps);
  }
}

const sayHeldOnly = (p, deps) => console.error(`  ${cleanName(p.name)} was not read: ${assets.held(p.id, deps)}`);
const withResting = (st, deps) => ({ ...st, projects: st.projects.map((p) => ({ ...p, ...notRead(p, deps) })) });

// Run a check in its own process, so the page keeps answering meanwhile.
function checkApart(id, deps, signal) {
  return new Promise((resolve, reject) => {
    const c = spawn(process.execPath, [BIN, 'sentinel', 'loop', '--only', id], { stdio: 'ignore', signal, env: { ...process.env, ATRIS_SKIP_UPDATE_CHECK: '1', ...(deps.homeDir ? { HOME: deps.homeDir } : {}) } });
    c.on('error', reject);
    c.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(code === BUSY ? 'Another check is running. Try again in a minute.' : code === HELD ? 'This folder is paused, or it is not active in your Atris account, so nothing in it was read.' : 'The check did not finish.'))));
  });
}

async function dashboardCommand(argv, deps = {}) {
  const o = parse(argv, ['json', 'text', 'no-open']);
  timerNow(deps); // so that no page promises a timer that is gone
  let st = withResting(page.state(deps), deps);
  if (o.words[0]) {
    const p = health.findProject(o.words[0], deps);
    if (!p) { console.error(`  no protected folder is called ${o.words[0]}. the list: atris sentinel dashboard --text`); return 2; }
    st = { ...st, projects: st.projects.filter((x) => x.id === p.id) };
  }
  const code = codeOf(st.projects.map((p) => p.state));
  if (o.json) { console.log(JSON.stringify({ headline: page.headline(st), ...st }, null, 2)); return code; }
  if (o.words[0] || o.text || !(deps.tty ?? process.stdout.isTTY)) { console.log(page.renderText(st, { full: Boolean(o.words[0]) })); sayResting(resting(health.readProjects(deps).projects.filter((p) => st.projects.some((x) => x.id === p.id)), deps)); return code; }
  const setOrStop = (every) => { if (every) return setTimer(every, deps); const r = stopTimer(deps); return r.ok ? '' : r.error; };
  const s = await page.serve({ deps, check: deps.check || ((id, end) => checkApart(id, deps, end)), timer: setOrStop });
  console.log(`\n  ${page.headline(st)}\n\n  your dashboard: ${s.url}\n  leave this window open while you use it. press ctrl-c to close it.\n`);
  // Other accounts can read the command that starts the browser, so it gets a
  // private file that leads to the page and not the secret address.
  if (!o.noOpen) try { require('../utils/auth').openBrowser(s.open || s.url); } catch {}
  await (deps.until || new Promise((done) => { process.once('SIGINT', done); process.once('SIGTERM', done); }));
  await s.close();
  return 0;
}

async function onlineCommand(argv, deps = {}) {
  const o = parse(argv, ['on', 'off', 'no-fixes', 'json']);
  const was = account.online(deps).on;
  if (o.off) {
    const turned = account.turn(false, deps); // off counts from here, however long the account takes
    if (!account.online(deps).on) console.log(was ? '  off. nothing more is sent.' : '  it was off already. nothing is sent.');
    const no = await turned;
    if (no) console.log(`  your account was not told yet, so it may go on showing old problems. ${no}\n  it tries again with the next check, or now with: atris sentinel online --off`);
    else if (no === '') console.log('  your account now says that it hears nothing from here any more. what it heard before stays in it.');
    return no ? 1 : 0;
  }
  const no = o.on && await account.turn(true, deps, { fixes: !o.noFixes });
  if (!o.on) await account.soon(told = account.sync(deps)); // the person may have signed in just now
  const is = account.online(deps);
  const whose = is.email ? `the Atris account ${is.email}` : 'your Atris account';
  const sent = account.preview(deps);
  const by = Object.entries(Object.groupBy(sent, (e) => e.repo));
  if (o.on) {
    if (!is.on) console.error(`  not switched on. ${no}`);
    else console.log(no ? `  on, but ${whose} does not show it yet. ${no}\n  it tries again with the next check` : `  on. ${whose} now shows ${health.one(by.length, 'folder')} and follows each check: ${require('../utils/api').getAppBaseUrl()}/dashboard/sentinel\n  that page is part of Atris Pro.\n  ${is.fixes ? 'a fix you make with atris sentinel fix goes along with the lines it changes, to read before you say yes. without them: atris sentinel online --on --no-fixes' : 'the lines of a fix stay on this computer.'}\n  to stop: atris sentinel online --off`);
    if (is.on) sayResting(resting(health.readProjects(deps).projects, deps));
    return no ? 1 : 0;
  }
  if (o.json) { console.log(JSON.stringify({ ...is, events: sent }, null, 2)); return 0; }
  const how = is.on ? (is.problem ? `on, but ${whose} is not up to date. ${is.problem}` : is.sent_at ? `on. ${whose} was updated ${page.ago(is.sent_at)}.` : `on. ${whose} hears from here after the first check.`) : is.problem ? `off. your account was not told that yet, so it may go on showing old problems. ${is.problem}` : 'off. nothing is sent.';
  console.log(['', `  ${how}`, '',
    `  ${is.on ? 'after each check your account gets this' : 'switched on, your account would get this after each check'}, and nothing else:`,
    ...(by.length ? by : [['nothing yet. protect a folder first', []]]).flatMap(([name, list]) => ['', `  ${name}`, ...list.flatMap((e) => [`    ${e.title}`, ...(e.detail ? [`      ${e.detail}`] : [])])]), '',
    `  with the time of each, and the reason when one is over. your files, their names and what is in them stay here.${is.fixes ? '' : ' so do the lines of a fix.'}`,
    ...(is.fixes ? ['  a fix you make with atris sentinel fix goes along with the lines it changes, unless they show a password or key. without them: atris sentinel online --on --no-fixes'] : []),
    ...(is.on ? resting(health.readProjects(deps).projects, deps).map((x) => x.line) : []),
    `  ${is.on ? 'to stop: atris sentinel online --off' : 'to switch it on: atris sentinel online --on. the page for your phone is part of Atris Pro.'}`, ''].join('\n'));
  return 0;
}

const COMMANDS = { protect: protectCommand, dashboard: dashboardCommand, loop: loopCommand, online: onlineCommand };

async function homeCommand(word, argv, deps = {}) {
  if (argv.includes('--help') || argv.includes('-h')) { console.log(HELP[word]); return 0; }
  told = Promise.resolve('');
  try { return await COMMANDS[word](argv, deps); } catch (e) { console.error(`  ${e.message}`); return 2; } finally { await told; }
}

module.exports = { homeCommand, notify };
