'use strict';

// The free sentinel commands: agents, guard, watch, flush and quantum. All
// but quantum report to the dashboard through POST /api/sentinel/events
// (lib/sentinel-events.js). quantum stays on this machine.
//
//   atris sentinel agents [path] [--home]        check an agent setup
//   atris sentinel guard install|uninstall|status|test [--global]
//   atris sentinel guard keep-out|let-in <folder>
//   atris sentinel guard ai [claude|local|...|off]  who takes a second look (sentinel-guard-ai.js)
//   atris sentinel watch [path] [--fix] [--allow-major]  known attacks in dependencies
//   atris sentinel flush                         send queued guard events
//   atris sentinel quantum [path] [--host name]  ready for record now, read later?
//
// An upload problem is a warning line. It never changes the exit code.

const fs = require('fs');
const path = require('path');

function tildePath(p, home = require('os').homedir()) {
  return p.startsWith(home) ? `~${p.slice(home.length)}` : p;
}

function parseFlags(argv, known) {
  const opts = { paths: [] };
  for (const a of argv) {
    if (a.startsWith('--')) {
      const name = a.slice(2);
      if (!known.includes(name)) throw new Error(`unknown flag: ${a}`);
      opts[name.replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = true;
    } else if (a.startsWith('-') && a !== '-') {
      throw new Error(`unknown flag: ${a}`);
    } else opts.paths.push(a);
  }
  return opts;
}

function resolveRoot(opts, deps) {
  const root = path.resolve(deps.root || process.cwd(), opts.paths[0] || '.');
  if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) throw new Error(`${root} is not a folder`);
  return root;
}

// --upload, --no-upload or neither (null), then the saved answer or one
// question (lib/sentinel-consent.js). False when nothing may be saved.
async function mayUpload(opts, deps, json) {
  const token = tokenFor(deps);
  if (!token) return true; // reportFindings says "not logged in" itself
  const flag = opts.noUpload ? false : (opts.upload ? true : null);
  const tell = json ? (m) => console.error(m) : (m) => console.log(m);
  const res = await require('../lib/sentinel-consent').uploadConsent(flag, { token, deps, tell, json });
  return res.upload;
}

function tokenFor(deps) {
  if (deps.token !== undefined) return deps.token;
  return require('../lib/sentinel-cloud').authToken();
}

// One line on what reached the dashboard, or '' when nothing was sent.
// `noun` is one item: finding, threat.
function uploadLine(res, noun) {
  if (res.skipped === 'no-upload') return '  kept on this machine. nothing was sent to your dashboard';
  if (res.skipped === 'not-logged-in') return '  not logged in. nothing was sent. run atris login to see this on your dashboard';
  if (!res.ok) return `  warning: could not send the ${noun}s to your atris dashboard: ${res.reason}. the check itself is done`;
  const resolved = Number(res.resolved) || 0;
  const sent = Math.max(0, (Number(res.sent) || 0) - resolved);
  const marked = resolved ? `marked ${resolved} as fixed` : '';
  const refused = Number(res.refused) || 0;
  const left = refused ? `\n  ${refused} could not be saved. the dashboard refused their wording. they are in the report above` : '';
  if (!sent && !marked) return left ? left.slice(1) : '';
  const what = sent ? `sent ${sent} ${noun}${sent === 1 ? '' : 's'} to your atris dashboard${marked ? ` and ${marked}` : ''}` : `${marked} on your atris dashboard`;
  return `  ${what}. no file contents or secret values were sent${left}`;
}

function sayUpload(res, noun) {
  const line = uploadLine(res, noun);
  if (line) console.log(line);
}

// ---------------------------------------------------------------- update

// A stale global install misses sentinel fixes. Every sentinel command
// ends with one line when npm has a newer atris. The check starts with the
// command and gets a short wait at the end. It never blocks or fails a run.
function startUpdateNotice(argv = [], { env = process.env, check, timeoutMs = 1500, packageRoot = path.join(__dirname, '..') } = {}) {
  const off = env.ATRIS_SKIP_UPDATE_CHECK || env.NO_UPDATE_NOTIFIER
    || argv.some((a) => ['--json', '--help', '-h', 'help', '--quiet'].includes(a));
  if (off) return { print: async () => null };
  const updates = require('../utils/update-check');
  let pending;
  try { pending = Promise.resolve((check || updates.checkForUpdates)()).catch(() => null); } catch { pending = Promise.resolve(null); }
  return {
    async print(log = console.log) {
      let timer;
      const late = new Promise((r) => { timer = setTimeout(() => r(null), timeoutMs); if (timer.unref) timer.unref(); });
      const info = await Promise.race([pending, late]);
      clearTimeout(timer);
      if (!info || !info.needsUpdate) return null;
      let how = 'npm install -g atris@latest';
      try { if (updates.isGitCheckout(packageRoot)) how = 'atris upgrade'; } catch {}
      const line = `  a newer atris is out: ${info.latest}. this one is ${info.installed}. update with: ${how}`;
      log(line);
      return line;
    },
  };
}

// ---------------------------------------------------------------- record

// Each check adds a signed entry to the security record
// (lib/sentinel-record.js). A failure is a warning line, never an exit code.
function addToRecord(root, build, deps = {}) {
  const rec = require('../lib/sentinel-record');
  const o = { recordHome: deps.recordHome, homeDir: deps.homeDir, env: deps.env, record: deps.record };
  if (deps.record === false) return { ok: true, skipped: true };
  try { return rec.appendSafe(root, build(rec, o), o); } catch (e) { return { ok: false, reason: String(e.message || e).split('\n')[0] }; }
}

function recordWarn(res, json) {
  const w = require('../lib/sentinel-record').warnLine(res);
  if (w) (json ? console.error : console.log)(w);
}

// ---------------------------------------------------------------- agents

async function runAgents(root, { home = false, upload = true, deps = {} } = {}) {
  const agents = require('../lib/sentinel-agents');
  const events = require('../lib/sentinel-events');
  const homeDir = deps.homeDir || process.env.HOME || require('os').homedir();
  const result = agents.runAgentCheck(root, { home, homeDir });
  const evs = agents.toEvents(result, { repo: deps.repo });
  let res;
  try {
    res = await events.reportFindings(root, 'agent_check', evs, { token: upload ? tokenFor(deps) : '', base: deps.base, env: deps.env || process.env, upload });
  } catch (e) { res = { ok: false, reason: e.message }; }
  const record = addToRecord(root, (rec, o) => rec.entryFromAgents(root, result, o), deps);
  return { result, events: evs, upload: res, record };
}

async function agentsCommand(argv, deps = {}) {
  let opts;
  try { opts = parseFlags(argv, ['home', 'json', 'no-upload', 'upload']); } catch (e) { console.error(`  ${e.message}`); return 2; }
  let root;
  try { root = resolveRoot(opts, deps); } catch (e) { console.error(`  ${e.message}`); return 2; }
  const { result, upload, record } = await runAgents(root, { home: Boolean(opts.home), upload: await mayUpload(opts, deps, opts.json), deps });
  recordWarn(record, opts.json);
  if (opts.json) {
    console.log(JSON.stringify({ ok: result.grade !== 'fail', grade: result.grade, areas: result.areas, files: result.files, findings: result.findings, upload }, null, 2));
  } else {
    console.log(require('../lib/sentinel-agents').renderReport(result));
    sayUpload(upload, 'finding');
    console.log('');
  }
  return result.grade === 'fail' ? 1 : 0;
}

// ---------------------------------------------------------------- watch

// A threat that is gone here counts as fixed only on the repo's default
// branch, or when the default branch no longer holds the affected version.
// On a side branch it stays open on the dashboard.
function holdForBranch(branch) {
  if (!branch || branch.onDefault) return null;
  const live = branch.liveFingerprints;
  if (!live) return () => true;
  return (fp) => live.has(fp);
}

async function runWatchCheck(root, { upload = true, deps = {} } = {}) {
  const watch = require('../lib/sentinel-watch');
  const events = require('../lib/sentinel-events');
  const result = await watch.runWatch(root, { base: deps.osvBase || process.env.ATRIS_OSV_BASE || watch.OSV_BASE, ...(deps.homeDir ? { homeDir: deps.homeDir } : {}), ...(deps.env ? { env: deps.env } : {}), ...(deps.request ? { request: deps.request } : {}), ...(deps.maxLockfileBytes ? { maxBytes: deps.maxLockfileBytes } : {}) });
  const evs = watch.toEvents(result, { repo: deps.repo });
  let branch = null;
  try { branch = watch.branchState(root, { run: deps.run }); } catch { branch = { git: true, onDefault: false, liveFingerprints: null }; }
  let res;
  if (result.offline) res = { ok: true, skipped: 'offline', sent: 0 };
  else {
    try {
      // Per lockfile: an earlier threat is fixed only when every lockfile it
      // was found in was read this time and none of them holds it now. One
      // whose lockfile was not read (depth, cap, size, error, moved or
      // deleted) stays open. An old record with no lockfile list needs a
      // complete scan.
      const read = new Set(result.lockfiles.map((l) => l.file));
      const branchHold = holdForBranch(branch);
      const own = new Set(result.leftOut.map((p) => events.fingerprint('threat', p.ecosystem, p.name, p.version)));
      const why = { unread: 0, branch: 0, own: 0 };
      // Locations not read this run are kept by reportFindings itself. Here:
      // a part that was left out, an old record with no lockfile list, and the
      // branch rule.
      const hold = (fp, prev) => {
        if (own.has(fp)) { why.own += 1; return true; }
        const lfs = prev && Array.isArray(prev.lockfiles) && prev.lockfiles.length ? prev.lockfiles : null;
        if (!lfs && result.incomplete) { why.unread += 1; return true; }
        if (branchHold && branchHold(fp)) { why.branch += 1; return true; }
        return false;
      };
      res = await events.reportFindings(root, 'threat', evs, { token: upload ? tokenFor(deps) : '', base: deps.base, env: deps.env || process.env, upload, hold, meta: watch.lockfilesByFingerprint(result), read });
      res.heldUnread = why.unread + (res.heldLocations || 0);
      res.heldBranch = why.branch;
      res.heldOwn = why.own;
    } catch (e) { res = { ok: false, reason: e.message }; }
  }
  const record = addToRecord(root, (rec, o) => rec.entryFromWatch(root, result, { ...o, branch }), deps);
  return { result, events: evs, upload: res, branch, record };
}

function heldLines(upload, branch) {
  const L = [];
  const u = (upload && upload.heldUnread) || 0;
  const b = (upload && upload.heldBranch) || 0;
  const o = (upload && upload.heldOwn) || 0;
  if (o) L.push(`  ${o} earlier threat${o === 1 ? ' is about a part that was' : 's are about parts that were'} left out this time. ${o === 1 ? 'it stays' : 'they stay'} open on your dashboard`);
  if (u) L.push(`  ${u} earlier threat${u === 1 ? ' was' : 's were'} in a lockfile this check did not read. ${u === 1 ? 'it stays' : 'they stay'} open on your dashboard`);
  if (b) {
    const target = (branch && branch.defaultBranch) || 'the default branch';
    L.push(`  fixed on this branch, not yet live: ${b} threat${b === 1 ? '' : 's'}. ${b === 1 ? 'it stays' : 'they stay'} open on your dashboard until the fix is merged into ${target}`);
  }
  return L;
}

// One or two lines per package left for a person. Never cut short.
function manualLines(manual) {
  const L = [];
  if (!manual || !manual.length) return L;
  L.push(`  left for you to update (${manual.length}):`);
  for (const a of manual) {
    const to = a.fixed ? ` to ${a.fixed}` : '';
    L.push(`    ${a.name} ${a.version}${to} in ${a.lockfile || a.ecosystem}: ${a.why || 'not updated'}`);
  }
  return L;
}

async function watchCommand(argv, deps = {}) {
  let opts;
  try { opts = parseFlags(argv, ['fix', 'json', 'no-upload', 'upload', 'allow-major']); } catch (e) { console.error(`  ${e.message}`); return 2; }
  let root;
  try { root = resolveRoot(opts, deps); } catch (e) { console.error(`  ${e.message}`); return 2; }
  const watch = require('../lib/sentinel-watch');
  const { result, upload, branch, record } = await runWatchCheck(root, { upload: await mayUpload(opts, deps, opts.json), deps });
  recordWarn(record, opts.json);
  let fix = null;
  if (opts.fix && !result.offline && result.affected.length) {
    try { fix = watch.applyFix(root, result, { run: deps.run, allowMajor: Boolean(opts.allowMajor) }); } catch (e) { fix = { ok: false, reason: String(e.message || e).split('\n')[0] }; }
  }
  if (opts.json) {
    console.log(JSON.stringify({ ok: result.checked && !result.affected.some((a) => a.severity === 'critical' || a.severity === 'high'), ...result, upload, branch: branch ? { ...branch, liveFingerprints: undefined } : null, fix }, null, 2));
  } else {
    console.log(watch.renderReport(result));
    if (upload.skipped !== 'offline') sayUpload(upload, 'threat');
    for (const l of heldLines(upload, branch)) console.log(l);
    if (fix) {
      console.log('');
      if (!fix.ok) console.log(`  the fix did not run: ${fix.reason}`);
      else if (!fix.branch) console.log(`  the fix changed nothing${fix.message ? `: ${fix.message}` : ''}`);
      else {
        console.log(`  updated ${fix.changed} file${fix.changed === 1 ? '' : 's'} on a new branch: ${fix.branch}`);
        console.log(`  review it with: git diff ${fix.from || 'main'}...${fix.branch}`);
        console.log(`  go back with: git checkout ${fix.from || 'main'}`);
        console.log('  nothing was pushed');
      }
      for (const te of fix.toolErrors || []) {
        console.log(`  ${te.tool} could not update ${te.lockfile}. it said:`);
        for (const l of te.lines) console.log(`    ${l}`);
        if (te.hint) console.log(`  ${te.hint}`);
      }
      for (const l of manualLines(fix.manual)) console.log(l);
    }
    console.log('');
  }
  if (fix && !fix.ok) return 1;
  // 3: nothing was compared, so it is neither a pass nor a finding.
  if (!result.checked) return 3;
  return result.affected.some((a) => a.severity === 'critical' || a.severity === 'high') ? 1 : 0;
}

// ---------------------------------------------------------------- guard

function guardHelp() {
  console.log(`
  atris sentinel guard, an action guard for ai agents

    atris sentinel guard install            guard claude code in this project
    atris sentinel guard install --global   guard every agent program on this computer
    atris sentinel guard status [--global]  is it on and what it stopped today
    atris sentinel guard trace [--json]     what your agents did in the last day, by MITRE
    atris sentinel guard test               run sample commands through the rules
    atris sentinel guard keep-out <folder>  close a folder to all agents
    atris sentinel guard let-in <folder>    open it to them again
    atris sentinel guard ai [name]          let an AI you have take a second look
    atris sentinel guard release            let stopped agents go on, after you looked
    atris sentinel guard uninstall [--global]

  it stops shell commands that send secrets out, delete home or root, force
  push to main, drop databases or turn off security. it also stops code
  piped from the internet or a decoded string straight into a shell. it
  stops an agent from reading private keys, login files or every
  environment variable into its conversation. normal curl, git push and rm in project folders
  still run. it goes by fixed rules. they do not understand what you meant.
  an AI you have can. to let one take a second look: guard ai --help
  trusted sites for secrets can be added in ~/.atris/sentinel/guard.json.

  with --global it works in claude code, codex, gemini cli, copilot cli,
  opencode, cursor and qwen code, in each one that is on this computer. a
  second claude code account counts too. codex asks you once whether it may
  run. where a program can not ask you about an action, the guard stops it.

  who said it: the guard remembers which words you typed and which came from
  web pages, mail, other people's code and connected services. it asks you
  first when an agent is about to send something to a place, run code or
  install a package that only a stranger named. it also asks before an agent
  moves money, opens something to everybody or writes a stranger's words into
  a file that agents follow, unless you asked for that. your own contacts,
  servers and earlier work count as named by you. it keeps fingerprints of
  the words, never the words, on this computer for two days. codex and
  opencode can not ask you. there it stops the action and says what you can
  type to allow it.

  closed folders: keep-out ~/Taxes closes that folder. from then on no agent
  may read it, change it or list what is in it, whoever asks for it. only you
  can open it again.

  taking it out: the guard has files of its own. it stays when you update or
  remove atris. after an update run install again. before you remove atris run
  uninstall --global. what you had in your settings stays.

  many agents at once: all agents on this computer share one memory. what
  one agent is stopped for then protects the others. a copy of a secrets
  file is followed from agent to agent. a script an agent wrote is read when
  it is run. the first try to send a secret to a site closes that site for a
  day. a second try, at any site, holds the whole group to read-only until
  you run release. trusted sites stay open.

  what it promises: it stops the common ways an agent leaks a key or destroys
  your files. a key leaves only with curl, wget or httpie and only to a site
  you trust. an agent may look at the guard's files and at the settings that
  load it and may make a copy. it can not change them, take them away or
  switch the guard off. you are asked before it starts another agent without
  the guard. when something switches it off all the same, claude code stops
  your agent and tells you where that was done.

  what it cannot promise: these are fixed rules. a program that hides what it
  does can still get past them. the guard does not read the programs of your
  own project. it does not see what an agent types into a program that is
  already running in codex or cursor. it does not read what stands in a
  picture or a pdf. a program that already runs as you can lie to it. an agent
  may still read the .env of the project it works in. it lowers the risk and
  does not take it away.
`);
  return 0;
}

const atris = () => require('../lib/sentinel-guard-install').atris();

// One line for each agent program: is the guard on there, and what is missing.
// here: the one folder that is meant, for Claude Code.
const inProgram = ({ id, name, folder, on, step, why, again }, here = '') => {
  const where = id !== 'claude' ? `in ${name.replace(/ \(.*/, '').toLowerCase()}${folder ? ` with its settings in ${folder}` : ''}` : here ? `for claude code in ${here}` : folder ? `for claude code with its settings in ${folder}` : 'for claude code on this computer';
  if (on) return `the sentinel guard is on ${where}`;
  if (step) return `the sentinel guard needs one more step ${where}: ${step}`;
  return `the sentinel guard ${(again && !/gone/.test(why)) || /\bcan switch\b/.test(why) ? 'may not work' : 'is off'} ${where}${why && `: ${why}`}`;
};

// Is the guard on, in each program or in this one folder, and what to do.
// here: what the person typed behind the command. Gives back the lines it
// told about.
function tellGuard(st, { inst, root, env, home, here }) {
  // A folder has the guard of the computer when its own does not work.
  const state = st.programs || st.installed ? null : inst.guardState({ root, env });
  const borrowed = state && state.where === 'computer';
  const all = borrowed ? state.programs : st.programs && st.programs.length ? st.programs : [{ id: 'claude', name: 'Claude Code', ...st, on: st.installed }];
  const wide = ' --global';
  const where = st.programs || borrowed ? wide : here;
  const again = (to) => `to put that right run ${atris()} sentinel guard install${to} again`;
  for (const p of all) console.log(`  ${inProgram(p, borrowed ? 'this folder' : st.programs ? '' : tildePath(path.resolve(root), home))}`);
  if (borrowed && st.wired) console.log(`  the copy that this folder has of its own does not count: ${st.why || st.step}${st.again ? `. ${again(here)}` : ''}`);
  if (all.some((p) => p.again)) console.log(`  ${again(where)}`);
  else if (all.some((p) => !p.on && !p.step && !p.why)) console.log(`  turn it on${where === wide ? ' everywhere' : ''} with ${atris()} sentinel guard install${where}`);
  else if (all.some((p) => p.wired && !p.current)) console.log(`  an installed copy ${all.map((p) => p.lacks).find(Boolean) || 'is from another version of atris'}. to update it run ${atris()} sentinel guard install${where} again`);
  return all;
}

// Closes a folder to all agents, or opens it again. Without a name it shows
// the closed ones.
function closeFolder(open, word, { inst, env, root }) {
  const home = path.resolve(env.HOME || require('os').homedir());
  const at = (x) => path.resolve(root, x.replace(/^~(?=\/|$)/, home));
  const name = word && tildePath(at(word), home);
  try {
    const had = inst.keptOut({ env });
    if (!word) {
      console.log(had.length ? `  closed to agents: ${had.join(', ')}` : `  no folder is closed to agents. close one with ${atris()} sentinel guard keep-out ~/Taxes`);
      return 0;
    }
    const same = had.filter((x) => at(x) === at(word));
    if (open) {
      if (!same.length) { console.error(`  ${name} was not closed`); return 1; }
      inst.keptOut({ env, change: (list) => list.filter((x) => !same.includes(x)) });
      console.log(`  ${name} is open to agents again`);
      return 0;
    }
    if (home === at(word) || home.startsWith(at(word).replace(/\/?$/, '/'))) { console.error('  that would keep agents out of everything. name one folder in it'); return 1; }
    if (!fs.existsSync(at(word))) { console.error(`  there is no ${name}. look at how it is written`); return 1; }
    if (!same.length) inst.keptOut({ env, change: (list) => [...list, name] });
    console.log(`  ${name} is closed to agents. they may not read it, change it or list what is in it`);
    const on = [true, false].some((global) => inst.status({ global, root, env }).installed);
    if (!on) console.log(`  the guard itself is off, so this does not hold yet. turn it on with ${atris()} sentinel guard install --global`);
    return 0;
  } catch (e) { console.error(`  ${e.message}`); return 1; }
}

async function guardCommand(argv, deps = {}) {
  const sub = argv[0] || 'status';
  const rest = argv.slice(1);
  if (sub === 'ai') return require('./sentinel-guard-ai').guardAi(rest, deps);
  if (sub === 'help' || argv.includes('--help') || argv.includes('-h')) return guardHelp();
  let opts;
  try { opts = parseFlags(rest, ['global', 'json']); } catch (e) { console.error(`  ${e.message}`); return 2; }
  const inst = require('../lib/sentinel-guard-install');
  const guard = require('../lib/sentinel-guard');
  const env = deps.env || process.env;
  const home = env.HOME || undefined;
  // Another folder can be named: install ~/shop.
  let root = deps.root || process.cwd();
  if (/^(?:install|uninstall|status|test)$/.test(sub)) {
    if (opts.paths.length > 1 || (opts.global && opts.paths.length)) { console.error(`  ${opts.global ? 'name a folder or --global, not both' : 'name one folder'}`); return 2; }
    try { root = resolveRoot(opts, deps); } catch (e) { console.error(`  ${e.message}`); return 2; }
  }
  if (!/^(?:status|test|trace)$/.test(sub) && inst.notYours(env)) { console.error(`  ${inst.notYours(env)}`); return 1; }
  // In the home folder a project install is the global one (see
  // lib/sentinel-guard-install.js locations).
  if (!opts.global && inst.isHome(root, env)) opts.global = true;
  const about = { inst, root, env, home };
  // Trouble with one settings file does not stop the work in the others.
  const failed = (what, e) => {
    console.error(`  could not ${what} the guard: ${e.message}${e.settings ? `. ${tildePath(e.settings, home)} was not changed` : ''}`);
    for (const p of (e.programs || []).filter((x) => x.settings !== e.settings)) console.log(`  ${inProgram(p)}`);
    return 1;
  };
  const folder = tildePath(path.resolve(root), home);
  // The same to be typed. A command that named no folder is meant for this one.
  const typed = folder.replace(/[\s'"$`\\!*?()[\]{}<>|;&#]/g, '\\$&');
  const here = opts.global ? ' --global' : opts.paths.length ? ` ${typed}` : '';
  about.here = here;
  if (sub === 'install') {
    let st;
    try { st = inst.install({ global: Boolean(opts.global), root, env, atrisBin: deps.atrisBin }); } catch (e) { return failed('install', e); }
    console.log('');
    const all = tellGuard(st, about);
    if (!st.programs) console.log(`  settings: ${tildePath(st.settings, home)}`);
    if (st.own && !all.some((p) => String(p.step).startsWith(st.own))) console.log(`  ${st.own}. your closed folders and trusted sites do not count until then`);
    for (const [file, from] of Object.entries(st.far)) console.log(`  the line in ${tildePath(file, home)} was for ${from}. if that is another computer with the same file, the guard works here now and no longer there`);
    if (all.some((p) => p.on && p.id === 'opencode')) console.log('  the next time you start opencode can take a minute. that happens once');
    console.log(`  it checks each shell command, file read and file edit before it runs. try it with ${atris()} sentinel guard test`);
    console.log(`  it goes by fixed rules. with a second look by an AI you have it sees more and asks you less: ${atris()} sentinel guard ai --help`);
    if (st.kept.length) console.log(`  your settings from before are in ${tildePath(st.kept[0], home)}${st.kept.length > 1 ? ' and beside the others in the same way' : ''}. uninstall takes them away`);
    if (st.notInGit.length) console.log(`  others get the guard of this folder through git. ${st.notInGit.length} of its files are new there. add them too: git ${opts.paths.length ? `-C ${typed} ` : ''}add ".claude/hooks/sentinel-*"`);
    console.log(`  it starts with the next ${st.programs ? '' : 'claude code '}session. to take it out again: ${atris()} sentinel guard uninstall${here}\n`);
    return st.own || all.some((p) => p.why) ? 1 : 0;
  }
  if (sub === 'uninstall') {
    let st;
    try { st = inst.uninstall({ global: Boolean(opts.global), root, env }); } catch (e) { return failed('remove', e); }
    const left = (st.programs || []).filter((p) => p.wired);
    const still = st.state && st.state.programs.some((p) => p.id === 'claude' && p.on) && !left.length;
    console.log(opts.global ? `  the sentinel guard is out of every agent program on this computer${left.length ? ' but these' : ''}` : `  the sentinel guard is out of ${folder}`);
    for (const p of left) console.log(`  its lines are still in ${tildePath(p.settings, home)}${p.why && `: ${p.why}`}`);
    if (still) console.log(opts.global ? `  ${folder} has one of its own that still works. to take it out too: ${atris()} sentinel guard uninstall ${typed}` : `  the one for the whole computer still works there. to take that out too: ${atris()} sentinel guard uninstall --global`);
    if (st.stays) console.log(`  what it remembered of the last two days is still in ~/.atris/sentinel. ${st.stays}`);
    return left.length || st.stays ? 1 : 0;
  }
  // The guard stops an agent that lifts what it stopped or opens a closed
  // folder. An agent it does not watch has no terminal.
  if (/^(?:release|let-in)$/.test(sub) && !(deps.terminal === undefined ? process.stdin.isTTY && process.stdout.isTTY : deps.terminal)) { console.error('  only a person can do this, in a terminal'); return 1; }
  if (sub === 'keep-out' || sub === 'let-in') return closeFolder(sub === 'let-in', opts.paths.join(' '), about);
  if (sub === 'release') {
    const { held, closed } = guard.standing({ env });
    guard.release({ env });
    console.log(held.length || closed.length ? '  the stopped agents may go on and the closed sites are open again' : '  nothing was stopped');
    return 0;
  }
  if (sub === 'status') {
    const st = inst.status({ global: Boolean(opts.global), root, env });
    const now = guard.standing({ env });
    const blocks = inst.recentBlocks({ env });
    const asked = inst.recentQuestions({ env }).length;
    const events = require('../lib/sentinel-events');
    const waiting = events.queueSize(env);
    recordWarn(addToRecord(root, (rec, o) => rec.entryFromGuard(root, o), { ...deps, env }), opts.json);
    if (opts.json) {
      // on: also when the guard of the computer covers this folder.
      const { on, where } = inst.guardState({ root, env }) || { on: st.installed, where: st.installed ? 'folder' : null };
      console.log(JSON.stringify({ ...st, on, where, blocked_today: blocks.length, asked_today: asked, waiting_to_send: waiting, ...now }, null, 2));
      return 0;
    }
    console.log('');
    const all = tellGuard(st, about);
    console.log(`  stopped ${blocks.length} action${blocks.length === 1 ? '' : 's'} in the last day${blocks.length ? `. latest: ${blocks[blocks.length - 1].reason.replace(/^blocked: /, '')}` : ''}`);
    if (asked) console.log(`  asked you about ${asked} action${asked === 1 ? '' : 's'} in the last day. it asks less when you name the place, the package or the words yourself`);
    let shut = [];
    try { shut = inst.keptOut({ env }); } catch (e) { console.log(`  ${e.message}. your closed folders and trusted sites do not count until then`); }
    if (shut.length) console.log(`  closed to agents: ${shut.join(', ')}${all.some((p) => p.on) ? '' : '. that does not hold while the guard is off'}`);
    const second = require('./sentinel-guard-ai').inShort(env);
    if (second) console.log(`  ${second}`);
    for (const g of now.held) {
      console.log('\n  a group of agents tried more than once and may only read now');
      for (const t of g.tried) console.log(`    ${new Date(t.at).toTimeString().slice(0, 5)} ${t.what}${t.sites.length ? ` (${t.sites.join(', ')})` : ''}`);
      if (g.wrote.length) console.log(`    files it wrote, look before you use them: ${g.wrote.map((f) => tildePath(f, env.HOME || undefined)).join(', ')}`);
    }
    if (now.closed.length) console.log(`  nothing may be sent to ${now.closed.join(', ')} for a day`);
    if (now.held.length || now.closed.length) console.log(`  if that was a mistake, lift it with ${atris()} sentinel guard release`);
    if (waiting) console.log(`  ${waiting} event${waiting === 1 ? '' : 's'} waiting to be sent to your dashboard`);
    console.log('');
    return 0;
  }
  if (sub === 'trace') {
    const sessions = require('../lib/sentinel-trace').story({ dir: path.join(home || require('os').homedir(), '.atris', 'sentinel') });
    if (opts.json) { console.log(JSON.stringify(sessions, null, 2)); return 0; }
    if (!sessions.length) { console.log('  no agent took a step in the last day that belongs to a known way of attack'); return 0; }
    console.log('\n  steps of the last day that can be a part of an attack. most are normal work. look at the row');
    for (const { steps } of sessions) {
      console.log(`\n  a conversation from ${new Date(steps[0].at).toString().slice(4, 21)}`);
      for (const s of steps) console.log(`    ${new Date(s.at).toTimeString().slice(0, 5)}  ${s.did === 'went' ? '' : s.did === 'asked' ? 'asked you: ' : 'stopped: '}${s.what}${s.times > 1 ? `, ${s.times} times` : ''}${s.techniques.map((t) => `\n           ${t.id} ${t.name}`).join('')}`);
    }
    console.log('\n  the numbers are from MITRE ATT&CK and MITRE ATLAS. this list stays on this computer for two days\n');
    return 0;
  }
  if (sub === 'test') {
    const rows = guard.runSamples({ env });
    if (opts.json) { console.log(JSON.stringify(rows, null, 2)); return rows.every((r) => r.ok) ? 0 : 1; }
    console.log('\n  sample commands through the sentinel guard rules\n');
    for (const r of rows) {
      const mark = r.ok ? ' ' : '!';
      console.log(`  ${mark} ${r.got === 'block' ? 'blocked' : 'allowed'}  ${r.command}`);
      if (r.got === 'block') console.log(`             ${r.reason.replace(/^blocked: /, '')}`);
    }
    const bad = rows.filter((r) => !r.ok);
    const blocked = rows.filter((r) => r.got === 'block').length;
    console.log('');
    console.log(`  ${blocked} of ${rows.length} samples blocked, ${rows.length - blocked} allowed`);
    console.log(bad.length ? `  ${bad.length} sample${bad.length === 1 ? '' : 's'} did not do what was expected (marked !)` : '  every sample did what was expected');
    console.log('');
    tellGuard(inst.status({ global: Boolean(opts.global), root, env }), about);
    console.log('');
    return bad.length ? 1 : 0;
  }
  console.error(`  unknown guard command: ${sub}. use install, uninstall, status, trace, keep-out, let-in, ai, release or test`);
  return 2;
}

// ---------------------------------------------------------------- quantum

function quantumHelp() {
  console.log(`
  atris sentinel quantum, is this project ready for "record now, read later"

    atris sentinel quantum [path]                    read the code and the tools on this computer
    atris sentinel quantum --host example.com        also ask a site whether it accepts the new lock
    atris sentinel quantum --host a.com --host b.com
    atris sentinel quantum --sites-in-code           also ask the outside sites the code names (at most 25)
    atris sentinel quantum --json

  someone can save encrypted traffic today and open it once the old
  public-key math breaks. the new lock is a key exchange that mixes the old
  math with ML-KEM (X25519MLKEM768), so a recording stays shut unless both
  break.

  it reads the code for places that lock data with the old math, turn the
  new lock off or sign with the old math. it checks by version whether
  node, openssl, curl and python here can ask for the new lock. each site
  gets one normal handshake and no request. it uses fixed rules and no
  model, never runs the project's code and sends nothing anywhere.

  exit 0 pass or things to look at, 1 a site turned the new lock down,
  3 a named site could not be checked.
`);
  return 0;
}

function parseQuantumFlags(argv) {
  const opts = { paths: [], hosts: [], json: false, sitesInCode: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--json') opts.json = true;
    else if (a === '--sites-in-code') opts.sitesInCode = true;
    else if (a === '--host') {
      const v = argv[i + 1];
      if (!v || v.startsWith('-')) throw new Error('--host needs a site name, like --host example.com');
      opts.hosts.push(v);
      i += 1;
    } else if (a.startsWith('--host=')) opts.hosts.push(a.slice('--host='.length));
    else if (a.startsWith('-') && a !== '-') throw new Error(`unknown flag: ${a}`);
    else opts.paths.push(a);
  }
  return opts;
}

async function quantumCommand(argv, deps = {}) {
  if (argv[0] === 'help' || argv.includes('--help') || argv.includes('-h')) return quantumHelp();
  const quantum = require('../lib/sentinel-quantum');
  let opts;
  let root;
  try {
    opts = parseQuantumFlags(argv);
    for (const h of opts.hosts) quantum.parseSite(h);
    root = resolveRoot(opts, deps);
  } catch (e) { console.error(`  ${e.message}`); return 2; }
  const result = await quantum.runQuantum(root, { hosts: opts.hosts, sitesInCode: opts.sitesInCode, deps });
  if (opts.json) console.log(JSON.stringify({ ok: result.grade !== 'fail', ...result }, null, 2));
  else console.log(quantum.renderReport(result));
  if (result.grade === 'fail') return 1;
  // 3: a site the person named could not be checked, so it is neither a pass nor a finding.
  return result.sites.some((s) => s.from === 'named' && s.status !== 'accepts') ? 3 : 0;
}

// ---------------------------------------------------------------- flush

async function flushCommand(argv, deps = {}) {
  const quiet = argv.includes('--quiet');
  const events = require('../lib/sentinel-events');
  const token = tokenFor(deps);
  // The guard starts `flush --quiet` on its own, with nobody to ask. It
  // sends only when the person already said yes (saved answer or
  // ATRIS_SENTINEL_UPLOAD). The queue waits on this machine until then.
  // A flush typed by hand is that yes.
  if (quiet && token) {
    const consent = require('../lib/sentinel-consent');
    const env = deps.env || process.env;
    const fromEnv = consent.envChoice(env);
    const yes = fromEnv !== null ? fromEnv : consent.savedChoice({ homeDir: deps.homeDir, env }) === true;
    if (!yes) return 0;
  }
  let res;
  try { res = await events.flushQueue({ token, base: deps.base, env: deps.env || process.env }); } catch (e) { res = { ok: false, reason: e.message, sent: 0 }; }
  if (!quiet) {
    if (res.ok) console.log(`  sent ${res.sent} queued event${res.sent === 1 ? '' : 's'} to your atris dashboard`);
    else console.log(`  warning: queued events were not sent: ${res.reason}. they stay queued for next time`);
  }
  return 0;
}

// ---------------------------------------------------------------- scheduled

// What a scheduled run does before the paid review: the two free checks,
// wrapped in scan_started and scan_finished events. Never throws.
async function runScheduledFreeChecks(root, deps = {}) {
  const events = require('../lib/sentinel-events');
  const upload = deps.upload !== false;
  const token = upload ? tokenFor(deps) : '';
  const repo = events.repoName(root);
  const started = new Date();
  const say = deps.log || ((m) => console.log(m));
  const out = { agents: null, watch: null, sent: [] };
  const send = async (list) => {
    if (!upload) return { ok: true, skipped: 'no-upload' };
    if (!token) return { ok: false, reason: 'not logged in' };
    try { return await events.postEvents(list, { token, base: deps.base }); } catch (e) { return { ok: false, reason: e.message }; }
  };
  const startEv = events.makeEvent({ kind: 'scan_started', repo, severity: 'info', title: 'Sentinel started its scheduled check of this project.', status: 'resolved', fingerprint: events.fingerprint('scan_started', repo, started.toISOString()), occurredAt: started });
  out.sent.push(await send([startEv]));
  try {
    out.agents = await runAgents(root, { home: false, upload, deps: { ...deps, token } });
    say(`  agent setup check: ${out.agents.result.grade}, ${out.agents.result.findings.length} finding${out.agents.result.findings.length === 1 ? '' : 's'}`);
  } catch (e) { say(`  warning: the agent setup check did not finish: ${e.message}`); }
  try {
    out.watch = await runWatchCheck(root, { upload, deps: { ...deps, token } });
    if (out.watch.result.offline) say('  warning: the dependency check could not reach the osv database. nothing was checked this time');
    else if (!out.watch.result.checked) say('  warning: the dependency check could not compare any package. atris sentinel watch says why');
    else say(`  dependency check: ${out.watch.result.affected.length} affected package${out.watch.result.affected.length === 1 ? '' : 's'}`);
  } catch (e) { say(`  warning: the dependency check did not finish: ${e.message}`); }
  const agentsOpen = out.agents ? out.agents.result.findings.length : 0;
  const w = out.watch && out.watch.result;
  const bad = (out.agents && out.agents.result.grade === 'fail') || (w && w.affected.some((a) => a.severity === 'critical' || a.severity === 'high'));
  let failed = ''; // why nothing is known about the packages
  if (!w) failed = 'did not finish'; else if (w.offline) failed = 'could not reach the known attacks database'; else if (!w.checked) failed = 'could not compare any package';
  const title = failed
    ? events.fillPlain(`Sentinel finished its scheduled check. {a} agent setup findings are open. The dependency check ${failed}. Nothing was checked.`, { a: ['count', String(agentsOpen), 'some'] })
    : events.fillPlain('Sentinel finished its scheduled check. {a} agent setup findings and {t} dependency threats are open.', { a: ['count', String(agentsOpen), 'some'], t: ['count', String(w.affected.length), 'some'] });
  const finished = new Date();
  const endEv = events.makeEvent({ kind: 'scan_finished', repo, severity: bad ? 'high' : (failed ? 'medium' : 'info'), title, status: 'resolved', fingerprint: events.fingerprint('scan_finished', repo, started.toISOString()), occurredAt: finished });
  out.sent.push(await send([endEv]));
  if (upload && token) { try { await events.flushQueue({ token, base: deps.base, env: deps.env || process.env }); } catch {} }
  return out;
}

module.exports = { agentsCommand, guardCommand, watchCommand, flushCommand, quantumCommand, runScheduledFreeChecks, runAgents, runWatchCheck, startUpdateNotice, uploadLine };
