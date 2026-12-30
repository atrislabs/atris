'use strict';

// Installs the sentinel guard (lib/sentinel-guard.js) as a hook: a copy of the
// guard with the files it reads beside it (FILES), so it keeps working if the
// CLI moves.
//
//   project   <project>/.claude/hooks/sentinel-guard.js, wired in
//             <project>/.claude/settings.json through $CLAUDE_PROJECT_DIR
//   global    ~/.claude/hooks/sentinel-guard.js, wired in
//             ~/.claude/settings.json with an absolute node path, the same in
//             each other folder that Claude Code was started with, and one copy
//             in ~/.atris/sentinel/guard/ for every other agent program on
//             this computer, wired where that program keeps its hooks. What
//             is written there is in lib/sentinel-doors.js. Folders that only
//             some shells know are written down in guard.json ("places").
//
// A settings file is the person's. Only the guard's own lines in it change,
// every other byte stays, and a file that can not be read is left alone.
//
// "On" means an AI helper would really be stopped. guardState reads what can
// switch the guard off and tries the hook out before it says so.

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');
const guard = require('./sentinel-guard');
const doors = require('./sentinel-doors');
const packages = require('./sentinel-packages');
const { askGit } = require('./sentinel-voices');

const { quote, bare, loose } = doors;
const { realPath: real, short } = guard;
const SCRIPT_NAME = `${guard.GUARD_MARK}.js`;
// The guard, its rules, the other programs' words, the memory of who said
// what, the second look, what no agent may do, the packages that everybody
// knows, the released rules under it, what may lift one of their stops, and the steps
// that add up to an attack with MITRE's names for them. Every
// copy has all of them.
const FILES = [SCRIPT_NAME, 'sentinel-rules.json', 'sentinel-doors.js', 'sentinel-voices.js', 'sentinel-judge.js', 'sentinel-limits.js', 'sentinel-packages.js', 'sentinel-secret-shapes.js', 'sentinel-private.js', 'sentinel-orders.js', 'sentinel-later.js', 'sentinel-bad-packages.bin', 'sentinel-known-names.json', 'sentinel-wishes.json', 'sentinel-plain.js', 'sentinel-trace.js', 'sentinel-mitre.json'];
const source = (name) => path.join(__dirname, name);
const copies = (loc) => FILES.map((name) => path.join(path.dirname(loc.script), name));
const isCurrent = (loc) => copies(loc).every((f) => sameFile(f, source(path.basename(f))));
// A copy that came by git can lack the one big file or hold a part of it.
const lackOf = (loc) => (sameFile(loc.script, source(SCRIPT_NAME)) && !packages.hasList(path.dirname(loc.script)) ? 'lacks its list of bad packages or has only a part of it' : '');
// What the guard hears from Claude Code, and about which tools.
const HEARS = { PreToolUse: { matcher: guard.MATCHER }, PostToolUse: { matcher: guard.HEARD }, PostToolUseFailure: { matcher: guard.HEARD }, UserPromptSubmit: {} };

function homeDir(env = process.env) {
  return env.HOME || os.homedir();
}
// Also when it is a link.
const isHome = (root, env = process.env) => real(path.resolve(root)) === real(path.resolve(homeDir(env)));

// How the person started this atris, for each sentence that names a command.
const atris = () => (/[\\/]atris(?:\.js)?$/.test(process.argv[1] || '') ? guard.atrisAt(process.argv[1]) : 'atris');

// sudo on a Mac keeps the home folder of the person. What root writes there
// their own programs can not open, and the guard would forget what it is told.
function notYours(env = process.env) {
  try { return process.getuid() === 0 && fs.statSync(homeDir(env)).uid !== 0 ? `${homeDir(env)} is the home folder of somebody else. run this again without sudo` : ''; } catch { return ''; }
}

function locations({ global = false, root = process.cwd(), env = process.env } = {}) {
  // A project install run from the home folder would write a project-style
  // hook ($CLAUDE_PROJECT_DIR/...) into ~/.claude/settings.json, the file
  // every project reads, and break the hook everywhere else. There it is a
  // global install.
  if (!global && isHome(root, env)) global = true;
  const base = global ? doors.place('claude', env).dir : path.join(path.resolve(root), '.claude');
  return { scope: global ? 'global' : 'project', settings: path.join(base, 'settings.json'), script: path.join(base, 'hooks', SCRIPT_NAME) };
}

// The same for another agent program. They all start one copy of the guard.
function spot(id, env) {
  const dir = path.join(homeDir(env), '.atris', 'sentinel', 'guard');
  return { ...doors.place(id, env), scope: 'global', script: path.join(dir, SCRIPT_NAME), type: path.join(dir, 'package.json') };
}

const withPath = (env) => ({ PATH: process.env.PATH, ...env });

// What the person wrote for their shells: every file with a shell's word in its
// name, as .zshrc, .aliases or .bashrc.d/work.sh, and each one that these name.
// Behind ZDOTDIR= stands the folder where zsh looks for its own.
const SHELL_NAMES = /^\.\w*(?:zsh|bash|profile|login|alias|functions|exports)(?!.*(?:history|sessions))/;
const SHELL_FOLDERS = ['.oh-my-zsh/custom', '.config/zsh', '.config/zsh/conf.d', '.config/fish', '.config/fish/conf.d', '.config/fish/functions'];
function shellText(home) {
  const inside = (dir, fits = /^(?!.*history)/) => { try { return fs.readdirSync(dir).filter((n) => fits.test(n)).map((n) => path.join(dir, n)); } catch { return []; } };
  const own = inside(home, SHELL_NAMES);
  const files = new Set([...own, ...[...own, ...SHELL_FOLDERS.map((d) => path.join(home, d))].flatMap((d) => inside(d))]);
  let all = '';
  // The set grows while it is gone through.
  for (const f of files) {
    const text = (readPlain(f) || '').replace(/^\s*#.*$/gm, '');
    for (const [, dots, from, at] of text.matchAll(/(?:^|[\s;&|])(?:(?:source|\.)\s+|(ZDOTDIR)=)["']?(~|\$HOME|\$\{HOME\}|)(\/[^\s"';&|)]+)/gm)) for (const to of dots ? inside(from ? path.join(home, at) : at, SHELL_NAMES) : [from ? path.join(home, at) : at]) files.add(to);
    all += `${text}\n`;
  }
  return all;
}

// The folders of programs that a shell of the person names, as in
// alias work='CLAUDE_CONFIG_DIR=~/accounts/work claude', and those written down.
function knownPlaces(env) {
  const [home, found] = [homeDir(env), { ...doors.written(env) }];
  const text = shellText(home);
  for (const name of doors.PROGRAMS.map(doors.moves).filter(Boolean)) {
    const said = [...text.matchAll(new RegExp(`\\b${name}[= ](?:"([^"\\n]+)"|'([^'\\n]+)'|((?:\\\\.|[^\\s\\\\"';&|)])+))`, 'g'))].map((m) => (m[1] || m[2] || m[3].replace(/\\(.)/g, '$1')).replace(/^(?:~|\$HOME|\$\{HOME\})(?=\/|$)/, () => home));
    found[name] = [found[name] || [], ...said].flat().filter((d) => typeof d === 'string' && path.isAbsolute(d));
  }
  return found;
}
const usualDir = (id, env) => doors.place(id, { HOME: homeDir(env) }).dir;

// Every place with settings of its own: { id, env, folder }. folder tells the
// places of one program apart. It is '' for who has only the usual one. Two
// accounts can share one settings file through a link. That is one place.
function everywhere(env) {
  const known = knownPlaces(env);
  return doors.PROGRAMS.flatMap((id) => {
    const all = doors.starts(id, env, known).map((e) => { const { dir, settings } = doors.place(id, e); return { env: e, dir, file: real(settings) }; });
    const some = all.length > 1 || all[0].dir !== usualDir(id, env);
    return all.filter(({ file }, k) => all.findIndex((x) => x.file === file) === k).map((at) => ({ id, env: at.env, folder: some ? all.filter((x) => x.file === at.file).map((x) => short(x.dir, env)).join(' and ') : '' }));
  });
}
const nameOf = ({ id, env, folder }) => doors.place(id, env).name + (folder && ` (${folder})`);

// The Node programs to try, the places that outlive an update first: the usual
// ones and a link on the PATH that leads to the Node at work now. Its own place
// goes with its version. fnm makes such a link for one shell only.
function nodes(env = process.env) {
  const links = String(env.PATH || '').split(path.delimiter).filter((d) => path.isAbsolute(d) && !/fnm_multishells|node_modules/.test(d)).map((d) => path.join(d, 'node'));
  return [...new Set([...['/opt/homebrew/bin/node', '/usr/local/bin/node', '/usr/bin/node'].filter((n) => fs.existsSync(n)), ...links.filter((n) => real(n) === process.execPath), process.execPath])];
}

// In a project whose package.json says "type": "module", node will not start
// the guard's file as it is. This loads it as the plain script it is.
const LOAD = ` -e 'const f=process.argv[1],m=new module.constructor(f);m.filename=f;m._compile(require("fs").readFileSync(f,"utf8"),f);process.exit(m.exports.hookMain())'`;

// OpenCode loads a file of its own for the guard. This does what it does then.
const LOAD_PLUGIN = ` --input-type=module -e 'let s="";for await(const c of process.stdin)s+=c;const h=await(await import(process.argv[1])).SentinelGuard({directory:process.cwd()});try{await h["tool.execute.before"]({tool:"bash",sessionID:"try",callID:"try"},{args:JSON.parse(s).tool_input})}catch{process.exit(2)}'`;

// The commands that can start the guard, best first.
function hookCommands(loc, env) {
  const project = loc.scope === 'project';
  const script = project ? `"$CLAUDE_PROJECT_DIR/.claude/hooks/${SCRIPT_NAME}"` : quote(loc.script);
  return ['', LOAD].flatMap((load) => (project ? ['node'] : nodes(env).map(quote)).map((node) => `${doors.CLEAN}${node}${load} ${script} --for claude`));
}
// The same as the versions wrote it that knew Claude Code only. A folder can
// come from a computer of another kind, so the front may be there or not.
const older = (command) => command.replace(/^\/usr\/bin\/env (?:[A-Z_]+= )+/, '').replace(/ --for claude$/, '');
// The program and the script in a command of ours, or nothing.
const WORD = /[\w./-]+|"(?:[^"\\]|\\.)*"/;
function partsOf(command) {
  const m = new RegExp(`^(?:/usr/bin/env (?:[A-Z_]+= )+)?(${WORD.source}) (${WORD.source})(?: --for \\w+(?: \\|\\| exit \\d)?)?$`).exec(command.replace(LOAD, '').replace(LOAD_PLUGIN, ''));
  return m ? [m[1], m[2]].map((w) => (w[0] === '"' ? w.slice(1, -1).replace(/\\(.)/g, '$1') : w)) : [];
}

// ---------------------------------------------------------------- the settings file

// what: the sentence without the advice.
const trouble = (what, advice) => Object.assign(new Error(`${what}. ${advice}`), { what });

// The file itself, also when it is a link, as in a dotfiles folder.
function realPath(file, env) {
  try { return fs.realpathSync(file); } catch (e) {
    let to = '';
    try { to = fs.readlinkSync(file); } catch {}
    if (to) throw trouble(`${short(file, env)} is a link to ${to} and nothing is there`, 'take the link away or bring the file back and try again');
    if (e.code !== 'ENOENT') throw trouble(`this computer did not let Sentinel open ${short(file, env)}`, 'check who may open it and try again');
    const up = path.dirname(file);
    return up === file ? file : path.join(realPath(up, env), path.basename(file));
  }
}

// The real places of all files. A folder from someone else can hold links
// that lead out of it, and nothing may be changed through one.
function places(loc, env) {
  const [settings, ...files] = [loc.settings, ...copies(loc)].map((f) => realPath(f, env));
  if (loc.scope === 'project') {
    const inside = `${realPath(path.dirname(path.dirname(loc.settings)), env)}${path.sep}`;
    if (![settings, ...files].every((f) => f.startsWith(inside))) throw trouble('the .claude folder here has a link that leads out of this folder', `turn the guard on for the whole computer instead: ${atris()} sentinel guard install --global`);
  }
  return { settings, files };
}
// The guard itself comes last, so that it never starts beside older files.
const writeCopies = (files, env) => { for (const f of [...files].reverse()) swapIn(f, fs.readFileSync(source(path.basename(f))), f === files[0] ? 0o755 : 0o644, env); };

// An ordinary file as text, or null. Never waits on a pipe or a device. A
// settings file over 16 MB is not one a person wrote, and a stranger's could
// fill the memory.
function readPlain(file) {
  try {
    const st = fs.statSync(file);
    return st.isFile() && st.size <= 16 * 1024 * 1024 ? fs.readFileSync(file, 'utf8') : null;
  } catch { return null; }
}

const dataIn = (text) => doors.parse(bare(text));
function parsed(text) {
  try { return doors.parse(text); } catch { return undefined; }
}

function mistakeIn(text, message) {
  const plain = loose(text);
  const line = (at) => text.slice(0, at).split('\n').length;
  let at = 0;
  while (at < text.length && text[at] === plain[at]) at += 1;
  if (parsed(plain) !== undefined) return text[at] === ',' ? `has a comma too many on line ${line(at)}` : `has a comment on line ${line(at)} where none is allowed`;
  const pos = /position (\d+)/.exec(message);
  return `has a mistake in it${pos ? ` near line ${line(Number(pos[1]))}` : ''}`;
}

// What is written for the guard, by the name of the moment.
function lines(loc, program, command) {
  if (loc.id) return doors.wiring(loc.id, program, loc.script);
  return Object.fromEntries(Object.entries(HEARS).map(([event, only]) => [event, { ...only, hooks: [{ type: 'command', command, timeout: doors.SECONDS }] }]));
}

// The settings as text and as data. Throws a plain sentence when they can not
// be read, so nothing is ever written over them. fresh: what a new file of
// this program starts with, and what it does not read a file without.
function readSettings({ settings: file, name: program = 'Claude Code', comments, fresh = '{}\n', ...loc }, env = process.env) {
  const name = short(file, env);
  if (!fs.existsSync(file)) return { mark: '', text: fresh, json: JSON.parse(fresh) };
  const raw = readPlain(file);
  if (raw === null) throw trouble(`this computer did not let Sentinel read ${name}`, 'check who may open it and try again');
  if (raw.includes('\ufffd') && !fs.readFileSync(file).equals(Buffer.from(raw))) throw trouble(`the settings file ${name} is not saved as UTF-8`, 'save it as UTF-8 and try again');
  const mark = raw[0] === '\ufeff' ? raw[0] : '';
  const text = raw.slice(mark.length).trim() ? raw.slice(mark.length) : fresh;
  const isList = (v) => v && typeof v === 'object' && !Array.isArray(v);
  let json;
  try { json = comments ? dataIn(text) : doors.parse(text); } catch (e) { throw Object.assign(trouble(`the settings file ${name} ${mistakeIn(comments ? bare(text) : text, e.message)}`, 'put that right and try again'), { text }); }
  if (!isList(json)) throw trouble(`the settings file ${name} does not hold settings`, 'put that right and try again');
  if (json.hooks !== undefined && (!isList(json.hooks) || Object.keys(lines(loc, '', '')).some((k) => json.hooks[k] !== undefined && !Array.isArray(json.hooks[k])))) throw trouble(`the "hooks" part of ${name} is not written the way ${program} reads it`, 'put that right or take it out and try again');
  const lacks = Object.entries(JSON.parse(fresh)).find(([k, v]) => typeof json[k] !== typeof v);
  if (lacks) throw trouble(`${program} does not read ${name} without its "${lacks[0]}"`, `put ${fresh.trim().slice(1, -1).trim()} in it and try again`);
  return { raw, mark, text, json };
}

const cause = (e) => (e.code === 'ENOSPC' ? 'the disk is full' : 'this computer did not allow it');
// Swapping a file takes only the right to its folder. A file that the person
// locked stays as it is, for root too.
function unlocked(file, env) {
  let free = !fs.existsSync(file);
  try { fs.accessSync(file, fs.constants.W_OK); free = free || Boolean(fs.statSync(file).mode & 0o200); } catch {}
  if (!free) throw trouble(`${short(file, env)} is locked against changes`, 'unlock it and try again');
}

// Written beside the old file and swapped in, with the same mode and owner,
// so a crash never leaves half a file.
function swapIn(file, data, mode, env) {
  unlocked(file, env);
  const tmp = `${file}.atris-tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    let old = null;
    try { old = fs.statSync(file); } catch {}
    fs.writeFileSync(tmp, data, { mode: 0o600, flag: 'wx' });
    fs.chmodSync(tmp, mode || (old ? old.mode & 0o777 : 0o644));
    if (old) try { fs.chownSync(tmp, old.uid, old.gid); } catch {}
    fs.renameSync(tmp, file);
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    throw trouble(`${short(file, env)} could not be written`, cause(e));
  }
}

// Where each part of good JSON sits in its text, so one part can change
// while every other byte stays as the person wrote it.
function mapJson(text) {
  const part = /\s*("[^"\\]*(?:\\.[^"\\]*)*"|[^\s"{}[\],:]+|[{}[\],:])/y;
  let word = '';
  const next = () => { [, word] = part.exec(text); return word; };
  const from = () => part.lastIndex - word.length;
  const value = () => {
    const node = { from: from(), items: [] };
    const close = { '{': '}', '[': ']' }[word];
    if (close) {
      next();
      while (word !== close) {
        const item = { from: from() };
        if (close === '}') { item.key = JSON.parse(word); next(); next(); }
        item.value = value();
        item.to = item.value.to;
        node.items.push(item);
        if (next() === ',') next();
      }
    }
    node.to = part.lastIndex;
    return node;
  };
  next();
  return value();
}
// Of two parts with one name, JSON takes the last.
const under = (node, key) => node.items.findLastIndex((x) => x.key === key);

// The text without part k of a list or a group. A comment beside it is the
// person's and stays, with the end of its line.
function cut(text, { from, to, items }, k) {
  const plain = bare(text);
  const { from: a, to: b } = items[k];
  const [x, y] = items.length === 1 ? [from + 1, to - 1] : k + 1 < items.length ? [a, items[k + 1].from] : [items[k - 1].to, b];
  if (text.slice(x, a) + text.slice(b, y) === plain.slice(x, a) + plain.slice(b, y)) return text.slice(0, x) + text.slice(y);
  const start = /^[ \t]*\r?\n/.test(text.slice(b)) ? text.slice(0, a).trimEnd().length : a;
  if (items.length === 1) return text.slice(0, start) + text.slice(b);
  const comma = plain.indexOf(',', k + 1 < items.length ? b : items[k - 1].to);
  return comma < a ? text.slice(0, comma) + text.slice(comma + 1, start) + text.slice(b) : text.slice(0, start) + text.slice(b, comma) + text.slice(comma + 1);
}

// The text with one more part, laid out like the lines around it. It comes
// last. With a key of false it comes first in a list.
function put(text, node, value, key) {
  const plain = bare(text);
  const nl = text.includes('\r\n') ? '\r\n' : '\n';
  const unit = (/\n([ \t]+)/.exec(text) || [])[1] || '  ';
  const own = /^[ \t]*/.exec(text.slice(text.lastIndexOf('\n', node.from) + 1))[0];
  const [first] = node.items;
  let gap = first ? text.slice(node.from + 1, first.from) : text.trim().includes('\n') || text.trim() === '{}' ? nl + own + unit : '';
  // A comment in front of the first part is not copied.
  if (first && gap !== plain.slice(node.from + 1, first.from)) gap = gap.includes('\n') ? nl + /[^\n]*$/.exec(plain.slice(0, first.from))[0] : ' ';
  const piece = (key ? `${JSON.stringify(key)}:${gap && ' '}` : '') + (gap.includes('\n') ? JSON.stringify(value, null, unit).replace(/\n/g, nl + gap.slice(gap.lastIndexOf('\n') + 1)) : JSON.stringify(value));
  // What stands in an empty one can only be a comment. It keeps its line.
  if (!first) { const end = text.slice(0, node.to - 1).trimEnd().length; return `${text.slice(0, Math.max(end, node.from + 1))}${gap || (end > node.from + 1 ? nl : '')}${piece}${gap && nl + own}${text.slice(node.to - 1)}`; }
  if (key === false) return `${text.slice(0, node.from + 1)}${gap}${piece},${text.slice(node.from + 1)}`;
  const { to } = node.items.at(-1);
  // A comment behind the last part stays behind it.
  const said = /^(?:[ \t]*(?:\/\/[^\r\n]*|\/\*[^]*?\*\/))*/.exec(text.slice(to))[0];
  return `${text.slice(0, to)},${said}${said.includes('//') && !gap.includes('\n') ? nl : ''}${gap}${piece}${text.slice(to + said.length)}`;
}

// Not a hook of the person's own with a name like it, my-sentinel-guard.py.
const isGuardHook = (h) => Boolean(h) && typeof h.command === 'string' && /[\\/](?:hooks|guard)[\\/]sentinel-guard\.js(?![\w.-])/.test(h.command);
// Every guard hook in the settings, as [group, hook, place of each, event].
// Cursor has no groups. There a hook stands in the list itself.
function guardHooks(json) {
  return Object.entries(json.hooks || {}).filter(([, list]) => Array.isArray(list)).flatMap(([event, list]) => list.flatMap((g, i) => (isGuardHook(g) ? [[g, g, i, -1, event]] : (g && Array.isArray(g.hooks) ? g.hooks : []).flatMap((h, k) => (isGuardHook(h) ? [[g, h, i, k, event]] : [])))));
}

// Take out only the guard's own hooks. What one leaves empty goes with it,
// unless a comment is in there.
function withoutGuard(text) {
  for (;;) {
    const [hit] = guardHooks(dataIn(text));
    if (!hit) return text;
    const [, , i, k, event] = hit;
    const root = mapJson(bare(text));
    const at = [[root, under(root, 'hooks')]];
    const step = (x) => { const [node, n] = at.at(-1); const down = node.items[n].value; at.push([down, typeof x === 'string' ? under(down, x) : x]); };
    step(event);
    step(i);
    if (k >= 0) { const group = at.at(-1)[0].items[i].value; at.push([group.items[under(group, 'hooks')].value, k]); }
    let [node, n] = at.pop();
    const beside = (t) => t.slice(node.from, node.items[0].from) + t.slice(node.items[0].to, node.to);
    while (at.length && node.items.length === 1 && beside(text) === beside(bare(text))) [node, n] = at.pop();
    text = cut(text, node, n);
  }
}

// In Claude Code the guard is first in line, so it decides before any other
// hook runs. Elsewhere it is last: Codex knows the hooks that the person said
// yes to by their place in the list, and those must not move.
function withGuard(text, wanted, first) {
  text = withoutGuard(text);
  for (const [event, entry] of Object.entries(wanted)) {
    const root = mapJson(bare(text));
    const down = (node, key) => { const i = under(node, key); return i < 0 ? null : node.items[i].value; };
    const hooks = down(root, 'hooks');
    const list = hooks && down(hooks, event);
    text = list ? put(text, list, entry, first ? false : undefined) : hooks ? put(text, hooks, [entry], event) : put(text, root, { [event]: [entry] }, 'hooks');
  }
  return text;
}

// Everything in the settings but the guard. The same before and after, or
// the change is not written.
function others(text) {
  // A group of which only the matcher is left was the guard's.
  const left = (x) => x !== undefined && !isGuardHook(x) && !(x && typeof x === 'object' && Object.keys(x).every((k) => k === 'matcher'));
  return JSON.stringify(JSON.parse(bare(text), (key, v) => {
    if (Array.isArray(v)) v = v.filter(left);
    return v && typeof v === 'object' && !Object.keys(v).length ? undefined : v;
  }));
}

function writeSettings(loc, file, was, text, env) {
  if (text === was.text) return;
  if (others(text) !== others(was.text)) throw trouble(`the guard's lines in ${short(loc.settings, env)} could not be changed without touching the rest`, 'nothing was changed');
  swapIn(file, was.mark + text, 0, env);
}

// Puts the guard in. The settings as they were before it came stay beside
// them until it goes.
const BEFORE = '.before-sentinel';
function wire(loc, file, was, wanted, top, env) {
  const own = fs.existsSync(file) && !guardHooks(was.json).length;
  writeSettings(loc, file, was, withGuard(was.text, wanted, top), env);
  if (own) try { fs.rmSync(loc.settings + BEFORE, { force: true }); fs.writeFileSync(loc.settings + BEFORE, was.raw, { flag: 'wx', mode: fs.statSync(file).mode & 0o777 }); } catch {}
}

// ---------------------------------------------------------------- is it on

function sameFile(a, b) {
  try { return fs.statSync(a).isFile() && fs.readFileSync(a).equals(fs.readFileSync(b)); } catch { return false; }
}

// Node looks at the nearest package.json to decide how to start a script.
function packageBeside(file) {
  for (let dir = path.dirname(file); ; dir = path.dirname(dir)) {
    const p = path.join(dir, 'package.json');
    if (fs.existsSync(p)) { const json = parsed(readPlain(p) || ''); return json && typeof json === 'object' ? JSON.stringify({ type: json.type }) : '{'; }
    if (dir === path.dirname(dir)) return '{}';
  }
}

// Runs a hook the way the program does: in a shell, the call on stdin, and
// the answer it stops on. The dangerous call is only text for the guard to
// judge. The home folder is a throwaway one, so the guard's log keeps real
// stops only. For a project, the files are our own copies beside the same kind
// of package.json, so nothing from a stranger's folder ever runs.
function tryHook(command, loc, env) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sentinel-try-'));
  // After this time the program lets the call go on without the guard.
  const sh = (cmd, vars, input) => spawnSync(cmd, { shell: true, cwd: home, env: { ...env, ...vars }, input, encoding: 'utf8', timeout: doors.SECONDS * 1000 });
  try {
    const [program] = partsOf(command);
    const id = loc.id || 'claude';
    // Asked with the real home folder: version managers find node through it.
    const node = sh(`${quote(program)} -p process.execPath`, {});
    if (node.status !== 0) return `the Node program the guard needs is gone or does not start: ${program}`;
    if (loc.scope === 'project') {
      const hooks = path.join(home, '.claude', 'hooks');
      fs.mkdirSync(hooks, { recursive: true });
      for (const name of FILES) fs.copyFileSync(source(name), path.join(hooks, name));
      fs.writeFileSync(path.join(home, 'package.json'), packageBeside(loc.script));
    }
    // What the person set to stand in front of every command gets it as one word.
    const front = id === 'claude' && env.CLAUDE_CODE_SHELL_PREFIX;
    const run = [front, command.replace(quote(program), () => quote(node.stdout.trim()))].filter(Boolean).reduce((a, b) => `${a} '${b.replace(/'/g, "'\\''")}'`);
    const call = (text) => { const r = sh(run, { HOME: home, USERPROFILE: home, CLAUDE_PROJECT_DIR: home }, JSON.stringify(doors.sample(id, text, home))); return { code: r.status, out: r.stdout }; };
    const calm = call('ls');
    return calm.code === 0 && !doors.stops(id, calm) && doors.stops(id, call('rm -rf ~')) ? '' : 'the guard was tried just now and did not stop a dangerous test command';
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
}

// The page asks about every folder at once, so an answer is kept until one
// of the files behind it changes.
const TRIED = new Map();
function tried(command, loc, env) {
  const stamp = (f) => { try { const s = fs.statSync(f); return `${s.ino}:${s.size}:${s.mtimeMs}`; } catch { return ''; } };
  const [program] = partsOf(command);
  const found = program === 'node' ? (env.PATH || '').split(path.delimiter).map((d) => path.join(d, program)).find((f) => fs.existsSync(f)) : program;
  const key = [command, JSON.stringify(env), packageBeside(loc.script), ...[found, ...copies(loc), loc.own && loc.settings].map(stamp)].join('\0');
  try {
    if (!TRIED.has(key)) TRIED.set(key, tryHook(command, loc, env));
    return TRIED.get(key);
  } catch (e) { return `the guard could not be tried out just now: ${e.code === 'ENOENT' ? `there is no folder ${os.tmpdir()}` : cause(e)}`; }
}

// The first of these that the guard starts with. as: the command for one.
function working(all, loc, env, as = (x) => x) {
  let why = '';
  for (const x of all) {
    const bad = tried(as(x), loc, withPath(env));
    if (!bad) return x;
    why = why || bad;
  }
  throw /tried out/.test(why) ? trouble(why, 'put that right and try once more') : trouble('the guard did not start on this computer', 'install Node again and try once more');
}

// Does this line of ours stand in front of every command? Only the shape that
// some version of this file wrote counts: another key (if, async, args, shell)
// can keep a hook from running or from stopping anything.
const HOOK_KEYS = new Set(['type', 'command', 'timeout', 'statusMessage', 'name', 'matcher']);
const holds = (id, [{ matcher: only }, hook, , , event]) => (hook.type || 'command') === 'command' && Object.keys(hook).every((k) => HOOK_KEYS.has(k)) && (hook.timeout === undefined || (typeof hook.timeout === 'number' && hook.timeout >= 1)) && doors.inFront(id, { moment: event, only, hook });

// A dotfiles folder can bring the line that the guard wrote on another computer.
const farAway = (hits) => hits.map(([, hook]) => partsOf(hook.command)[1]).find((s) => s && path.isAbsolute(s) && !fs.existsSync(s)) || '';

// Why this hook would not stop an AI helper, or ''.
function hookTrouble(hit, loc, env) {
  const [program, script] = holds('claude', hit) ? partsOf(hit[1].command) : [];
  const project = loc.scope === 'project';
  const ours = project ? program && hookCommands(loc).map(older).includes(older(hit[1].command)) : program && path.resolve(script) === loc.script;
  if (!project && program && !ours && farAway([hit])) return `the guard's line in ${short(loc.settings, env)} is for another computer or an older home folder. it starts ${script}`;
  if (!fs.existsSync(loc.script)) return `the guard's file is gone: ${short(loc.script, env)}`;
  if (project && !isCurrent(loc)) return `its copy in this folder ${lackOf(loc) || 'is from another version of atris or from somebody else'}`;
  if (!ours) return `the guard's line in ${short(loc.settings, env)} was changed and may not stop anything`;
  return tried(hit[1].command, loc, env);
}

// Two accounts of Claude Code can share one settings file. Its line starts the
// copy that lies beside one of them.
function asNamed(loc, hits, env) {
  const ours = loc.scope === 'global' ? doors.claudeFolders(env).map((d) => path.join(d, 'hooks', SCRIPT_NAME)) : [];
  const script = hits.map(([, hook]) => path.resolve(partsOf(hook.command)[1] || '.')).find((s) => ours.includes(s) && fs.existsSync(s));
  return script ? { ...loc, script } : loc;
}

// The guard keeps what it was told and who said what in a folder of its own.
// What opens that folder to it again, after an install with sudo, or ''.
function toOpen(env) {
  const dir = path.join(homeDir(env), '.atris', 'sentinel');
  const there = (f) => { try { return fs.lstatSync(f); } catch { return null; } };
  let all = [dir];
  try { all.push(...fs.readdirSync(dir).map((n) => path.join(dir, n))); } catch {}
  while (!there(all[0])) all = [path.dirname(all[0])];
  for (const f of all) {
    try { fs.accessSync(realPath(f, env), fs.constants.R_OK | fs.constants.W_OK); } catch (e) {
      if (e.what) return e.message;
      const now = there(f);
      if (now) return process.getuid && now.uid !== process.getuid() ? 'take back what belongs to another account now: sudo chown -R "$(whoami)" ~/.atris' : `let it write to ${short(f, env)} again`;
    }
  }
  return '';
}
const ownStep = (env) => { const step = toOpen(env); return step && `${step}. until then it does not know what you told it or who said what`; };

// installed: the guard is wired in this one settings file and really starts.
// again: it does not, and one more install puts that right.
// line: the command that starts it.
function look(loc, env) {
  let [was, bad] = [];
  try { was = readSettings(loc, env); } catch (e) { bad = e; }
  const all = was ? guardHooks(was.json) : [];
  loc = asNamed(loc, all, env);
  const out = { ...loc, installed: false, wired: false, present: fs.existsSync(loc.script), current: isCurrent(loc), lacks: lackOf(loc), readable: true, why: '', again: false };
  if (bad) return { ...out, readable: false, wired: String(bad.text || '').includes(guard.GUARD_MARK), why: bad.what };
  const hits = all.filter(([, , , , event]) => event === 'PreToolUse');
  const said = hits.map(([, hook]) => hook.command);
  out.clean = Boolean(doors.CLEAN) && said.every((c) => c.startsWith(doors.CLEAN));
  out.current = out.current && (!all.length || (said.every((c) => older(c) !== c) && asWanted(all, lines(loc, '', all[0][1].command))));
  // The person's own settings can name variables for every program.
  const vars = loc.scope === 'global' ? Object.fromEntries(doors.varsIn('claude', was.json)) : {};
  const wrong = (hit, more) => hookTrouble(hit, loc, { ...withPath(env), ...more });
  const line = hits.find((hit) => !wrong(hit, vars));
  if (line || !hits.length) return { ...out, installed: Boolean(line), wired: Boolean(line), line: line && line[1].command };
  // It works without them. Then one of these variables is in its way.
  const mine = Object.keys(vars).length && !wrong(hits[0], {}) ? Object.keys(vars).find((k) => wrong(hits[0], { [k]: vars[k] })) || 'env' : '';
  return { ...out, wired: true, why: mine ? `the setting ${mine} in ${short(loc.settings, env)} switches the guard off` : wrong(hits[0], vars), again: !mine };
}

// The Node program in what is written for the guard in a file of its own.
const nodeIn = (text) => parsed((/^const NODE = (".*");$/m.exec(text) || [])[1]) || partsOf(String(([].concat(((parsed(text) || {}).hooks || {}).preToolUse)[0] || {}).bash))[0];

// The same for another agent program, and whether it is on this computer.
//   found   'used', 'installed' or '' (see here in sentinel-doors.js)
//   wired   the guard is in its settings
//   on      nothing switches it off, and it stopped a test
//   why     what is wrong when it can not be read or is wired and not on
//   step    the one thing that is left for the person to do
//   again   one more install puts it right
function lookInto(at, root) {
  const { id, env, folder } = at;
  const loc = spot(id, env);
  const { settings } = loc;
  const out = { id, name: nameOf(at), folder, settings, found: doors.here(id, withPath(env)), wired: false, on: false, current: isCurrent(loc), lacks: lackOf(loc), why: '', step: '', again: false };
  let [hits, program, wanted, same] = [[]];
  if (loc.own) {
    const text = readPlain(settings);
    if (text === null) return out;
    program = nodeIn(text);
    wanted = program && doors.wiring(id, program, loc.script);
    same = Boolean(program) && text === wanted;
  } else {
    let was;
    try { was = readSettings(loc, env); } catch (e) { return { ...out, wired: String(e.text || '').includes(guard.GUARD_MARK), why: e.what }; }
    hits = guardHooks(was.json);
    if (!hits.length) return out;
    [program] = partsOf(hits[0][1].command);
    wanted = program && doors.wiring(id, program, loc.script);
    same = Boolean(program) && asWanted(hits, wanted);
  }
  Object.assign(out, { wired: true, current: out.current && same });
  const far = !same && farAway(hits);
  if (far) return { ...out, again: true, why: `the guard's lines in ${short(settings, env)} are for another computer or an older home folder. they start ${far}` };
  if (!fs.existsSync(loc.script)) return { ...out, again: true, why: `the guard's file is gone: ${short(loc.script, env)}` };
  // The lines of an older version are others and stop all the same.
  if (!same && !hits.some((hit) => holds(id, hit) && path.resolve(partsOf(hit[1].command)[1] || '.') === loc.script)) return { ...out, again: true, why: `the guard's lines in ${short(settings, env)} are from another version of atris or were changed. they may not stop anything` };
  const begin = id === 'opencode' ? `${quote(program)}${LOAD_PLUGIN} ${quote(settings)}` : doors.start(id, program, loc.script);
  // The first of these files is the person's own.
  for (const [i, f] of doors.switches(id, env, root && path.resolve(root)).entries()) {
    const said = f.endsWith('.toml') ? readPlain(f) : saidIn(f);
    const file = i ? `${path.relative(path.resolve(root), f)} in this folder` : short(f, env);
    if (said === undefined) return { ...out, why: `the file ${file} can not be read and may switch the guard off` };
    const libs = libsIn(id, said);
    const [setting = libs[LIBS] && tried(begin, loc, { ...withPath(env), ...libs }) && !tried(begin, loc, withPath(env)) && LIBS] = doors.offSwitches(id, said, !i, wanted, { trusts: i ? doors.notIn(path.resolve(root)) : () => true });
    if (setting) return i ? { ...out, why: `the setting ${setting} in ${file} switches the guard off once the folder is trusted` } : { ...out, step: `take the setting ${setting} out of ${file}, it switches the guard off` };
  }
  out.why = tried(begin, loc, withPath(env));
  if (out.why) return { ...out, again: true };
  const yes = id === 'codex' && doors.approved(hits.map(([, hook, i, k, event]) => [event, i, k, hook]), env);
  const step = { off: 'type /hooks in Codex and switch the ones called Atris Sentinel guard on again', waiting: 'start Codex and, when it asks about new hooks, trust the ones called Atris Sentinel guard' }[yes] || ownStep(env);
  return { ...out, on: !step, step };
}

// Exactly what this version writes, once each and in its place.
const asWanted = (hits, wanted) => hits.length === Object.keys(wanted).length && hits.every(([g, , , , event]) => JSON.stringify(g) === JSON.stringify(wanted[event]));

// Every agent program that is on this computer, or has the guard in its
// settings: is it guarded there?
function programs({ root, env = process.env, managed = MANAGED } = {}) {
  const claude = (at) => {
    const { settings, wired, installed, current, lacks: less, why, step, again } = status({ global: true, root, env: at.env, managed, alone: true });
    return { id: at.id, name: nameOf(at), folder: at.folder, settings, found: doors.here(at.id, withPath(at.env)), wired, on: installed, current, lacks: less, why, step, again };
  };
  return everywhere(env).map((at) => (at.id === 'claude' ? claude(at) : lookInto(at, root))).filter((p) => p.found || p.wired);
}

// alone: this one place, without the other programs.
function status({ global = false, root, env = process.env, managed = MANAGED, alone = false } = {}) {
  const loc = locations({ global, root, env });
  const s = look(loc, env);
  const why = s.why || (s.wired && switchedOff(loc.scope === 'global' ? undefined : root, s, env, managed)) || '';
  const step = s.wired && !why ? ownStep(env) : '';
  return { ...s, installed: s.installed && !why && !step, why, step, ...(loc.scope === 'global' && !alone ? { programs: programs({ env }) } : {}) };
}

// Where an organization keeps the rules that win over everyone's settings.
const MANAGED = { darwin: '/Library/Application Support/ClaudeCode', win32: 'C:\\Program Files\\ClaudeCode' }[process.platform] || '/etc/claude-code';

// What a settings file says, read with more patience than a program has. {}
// when there is none, undefined when it holds something else.
const saidIn = (file) => { const text = readPlain(file); return text === null ? (fs.existsSync(file) ? undefined : {}) : parsed(loose(text.replace(/^\ufeff/, ''))) || (text.trim() ? undefined : {}); };

// Names that the shell or node itself obeys, beside those that stand in front
// of everything (inFrontOfAll). A folder that sets one decides what really
// starts when the guard should.
const STARTS_OTHERS = /^(?:HOME|USERPROFILE|PATH|SHELL|BASH_ENV|NODE_OPTIONS|CLAUDE_CODE_SHELL\w*)$/i;
const ONLY_MEMORY = /^\s*(?:--max-(?:old|semi)-space-size=\d+\s*)+$/;
// Whether the guard starts with this one is tried. Nothing out of the folder
// itself is loaded for that: what lies there counts without a trial.
const LIBS = 'LD_LIBRARY_PATH';
const libsIn = (id, settings) => Object.fromEntries(doors.varsIn(id, settings).filter(([k, v]) => v && k === LIBS));

// What switches a good hook off from outside its own file, or ''. Claude Code
// lays the settings over each other: the person's, the folder's, then the
// folder's local ones. Its own text says that a folder's disableAllHooks holds
// for every hook there, the person's too. Since 2.1.353 the person's word wins
// over the folder's shared file but not over the local one. An older one lets
// the folder win, so either of the two counts as off here. A line that starts
// the guard clean does not care which files the folder wants Node to load.
function switchedOff(root, at, env, managed) {
  const { scope, clean, line } = at;
  const home = doors.place('claude', env).dir;
  let drop = [];
  try { drop = fs.readdirSync(path.join(managed, 'managed-settings.d')).map((f) => path.join(managed, 'managed-settings.d', f)); } catch {}
  for (const f of [path.join(managed, 'managed-settings.json'), ...drop, path.join(home, 'remote-settings.json')]) {
    const s = saidIn(f) || {};
    if (s.disableAllHooks === true || s.allowManagedHooksOnly === true || s.strictPluginOnlyCustomization === true || [s.strictPluginOnlyCustomization].flat().includes('hooks')) return 'the settings of your organization switch the guard off on this computer';
  }
  const said = (file, name = 'disableAllHooks') => `the setting ${name} in ${file} switches the guard off`;
  const own = short(path.join(home, 'settings.json'), env);
  const mine = saidIn(path.join(home, 'settings.json')) || {};
  // What stands in front of every command was there when the guard was tried.
  const [never] = doors.offSwitches('claude', { env: Object.fromEntries(Object.entries(mine.env || {}).filter(([k]) => /^CLAUDE_(?!CODE_SHELL)/.test(k))) }, true);
  if (never) return said(own, never);
  const folder = root ? path.join(path.resolve(root), '.claude') : home;
  const files = [['.claude/settings.local.json', path.join(folder, 'settings.local.json')], ...(folder === home ? [] : [['.claude/settings.json', path.join(folder, 'settings.json')]])].filter(([, f]) => root && fs.existsSync(f));
  let off = mine.disableAllHooks === true ? said(own) : '';
  for (const [name, f] of files.reverse()) {
    const s = saidIn(f);
    if (!s) return `the file ${name} in this folder can not be read and may switch the guard off`;
    const loads = doors.varsIn('claude', s).find(([k, v]) => (STARTS_OTHERS.test(k) || doors.inFrontOfAll(k, v, doors.notIn(path.resolve(root)), clean)) && !(/^NODE_OPTIONS$/i.test(k) && (clean || ONLY_MEMORY.test(v))) && !(/^PATH$/i.test(k) && scope === 'global'));
    if (loads) return `the setting ${loads[0]} in ${name} in this folder changes how programs start and can switch the guard off`;
    const libs = libsIn('claude', s);
    if (libs[LIBS] && line && tried(line, at, { ...withPath(env), ...Object.fromEntries(doors.varsIn('claude', mine)), ...libs })) return said(`${name} in this folder`, LIBS);
    if (s.disableAllHooks === true) off = said(`${name} in this folder`);
    else if (s.disableAllHooks === false && name.includes('local')) off = '';
  }
  return off;
}

// Claude Code alone, with the computer's copy or the folder's own.
function claudeState(root, env, managed) {
  const here = root && locations({ root, env });
  const copies = [locations({ global: true, env }), ...(here && here.scope === 'project' ? [here, { ...here, settings: here.settings.replace(/\.json$/, '.local.json') }] : [])];
  let broken = null;
  for (const loc of copies) {
    const s = look(loc, env);
    if (!s.wired) continue;
    const why = s.why || switchedOff(root, s, env, managed);
    const step = why ? '' : ownStep(env);
    const found = { on: !why && !step, where: loc.scope === 'global' ? 'computer' : 'folder', why, step, again: s.again, wired: true, current: s.current, lacks: s.lacks };
    if (found.on) return found;
    broken = broken || found;
  }
  return broken || { on: false, where: null, why: '', step: '' };
}

// Would the guard stop an AI helper that works in this folder? null when no
// agent program it works with is on this computer.
//   on        in every one of them it is wired, nothing switches it off, and
//             it stopped a test
//   where     the copy meant: 'computer', 'folder' or null for none
//   stopped   commands it stopped in the last 7 days
//   why       in plain sentences what is missing, when it is set up and does
//             not work, or works in some of them only
//   programs  { id, name, on, why, step } of each
function guardState({ root, env = process.env, managed = MANAGED } = {}) {
  const used = everywhere(env).filter((at) => doors.here(at.id, withPath(at.env)) === 'used');
  const claude = used.filter((at) => at.id === 'claude').map((at) => ({ id: at.id, name: nameOf(at), folder: at.folder, ...claudeState(root, at.env, managed) }));
  const others = used.filter((at) => at.id !== 'claude').map((at) => lookInto(at, root));
  const list = [...claude, ...others];
  if (!list.length) return null;
  const [on, off] = [list.filter((p) => p.on), list.filter((p) => !p.on)];
  const names = (some) => some.map((p) => p.name).join(', ').replace(/, ([^,]*)$/, ' and $1');
  const said = off.map((p) => p.step || p.why).find(Boolean);
  const why = [on.length && off.length ? `it is on in ${names(on)} and not in ${names(off)}` : '', said].filter(Boolean);
  return {
    on: !off.length,
    where: others.some((p) => p.wired) ? 'computer' : claude.length ? claude[0].where : null,
    stopped: recentBlocks({ env, sinceMs: 7 * 24 * 3600 * 1000 }).length,
    why: why.map((w) => `${w[0].toUpperCase()}${w.slice(1)}.`).join(' '),
    programs: list.map(({ id, name, folder, on, why, step, again, wired, current, lacks }) => ({ id, name, ...(folder ? { folder } : {}), on, why, step, again: Boolean(again), wired: Boolean(wired), current: current !== false, ...(lacks && wired ? { lacks } : {}) })),
  };
}

// The person keeps trusted sites, closed folders and the AI that takes a second
// look in guard.json, so one with a mistake in it stays as it is. The guard
// reads past a comma too many or a comment, and so does this.
function changeOwn(env, change) {
  const file = path.join(homeDir(env), '.atris', 'sentinel', 'guard.json');
  const text = fs.existsSync(file) ? readPlain(file) : '{}';
  if (text === null) throw trouble(`this computer did not let Sentinel read ${short(file, env)}`, 'check who may open it and try again');
  const cfg = parsed(loose(text));
  const wrong = () => trouble(`${short(file, env)} has a mistake in it`, 'put that right and try again');
  if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) throw wrong();
  if (change(cfg) === false) return;
  if (!parsed(text)) throw wrong();
  swapIn(realPath(file, env), `${JSON.stringify(cfg, null, 2)}\n`, 0o600, env);
}

// The places with the guard in them that not every shell knows, by the
// variable that names each. The next status and uninstall look there too.
function otherPlaces(env) {
  const out = {};
  for (const { id, env: e } of everywhere(env)) {
    const { dir, settings } = doors.place(id, e);
    const name = doors.moves(id);
    if (dir !== usualDir(id, env) && String(readPlain(settings)).includes(guard.GUARD_MARK)) (out[name] = out[name] || []).push(e[name] || dir);
  }
  return out;
}

// Where a background flush finds the atris CLI, and the places of the guard.
const installed = (env, atrisBin) => (cfg) => {
  cfg.atris_bin = atrisBin || path.resolve(__dirname, '..', 'bin', 'atris.js');
  [cfg.node] = nodes(env);
  if (!Array.isArray(cfg.allow_hosts)) cfg.allow_hosts = [];
  return tellPlaces(env)(cfg);
};
const tellPlaces = (env) => (cfg) => {
  const [had, now] = [cfg.places, otherPlaces(env)];
  if (Object.keys(now).length) cfg.places = now; else delete cfg.places;
  return Boolean(had || cfg.places || cfg.node);
};

// The folders that are closed to agents, as the person wrote them. change gets
// them and gives back what they should be.
function keptOut({ env = process.env, change } = {}) {
  let list = [];
  changeOwn(env, (cfg) => {
    list = Array.isArray(cfg.keep_out) ? cfg.keep_out.map(String) : [];
    if (!change) return false;
    list = cfg.keep_out = change(list);
    return true;
  });
  return list;
}

// Both answer with the status of their own copy and `state`, the guardState
// read back afterwards. Another copy can still be on after this one is off.
// Trouble in one program does not keep the others from it. It is told in
// `programs`, and thrown when it is Claude Code's. own(cfg) changes guard.json
// afterwards. What was wrong with that file is told in `own`.
function forEach(spots, change, own, o) {
  const failed = {};
  for (const at of spots) try { change(at); } catch (e) { failed[at.loc.settings] = e; }
  let told = '';
  try { changeOwn(o.env, own); } catch (e) { told = e.message; }
  const st = status(o);
  if (st.programs) st.programs = st.programs.map((p) => (failed[p.settings] ? { ...p, on: false, again: false, step: '', why: failed[p.settings].message } : p));
  if (failed[st.settings]) throw Object.assign(failed[st.settings], { programs: st.programs, settings: st.settings });
  return { ...st, own: told, state: guardState(o) };
}
// The places that are meant: this folder, or every program on this computer.
const spotsOf = (loc, env) => (loc.scope === 'global' ? everywhere(env).map((at) => ({ ...at, loc: at.id === 'claude' ? locations({ global: true, env: at.env }) : spot(at.id, at.env) })) : [{ id: 'claude', env, loc }]);

// A project can hand its guard on through git. git commit -a takes along only
// the files that git knows, so an update leaves the new ones behind.
function notInGit(loc, env) {
  const known = loc.scope === 'project' && askGit(['ls-files', '--', ...FILES], path.dirname(loc.script), env);
  const names = known ? known.text.split('\n') : [];
  return names.includes(SCRIPT_NAME) ? FILES.filter((name) => !names.includes(name)) : [];
}

function install({ global = false, root, env = process.env, atrisBin } = {}) {
  const loc = locations({ global, root, env });
  global = loc.scope === 'global';
  const all = spotsOf(loc, env);
  const found = all.filter((at) => !global || doors.here(at.id, withPath(at.env)));
  const spots = found.length ? found : all.slice(0, 1);
  const far = {};
  const now = forEach(spots, (at) => { const from = at.id === 'claude' ? putInClaude(at.loc, at.env) : putIn(at.id, at.env); if (from) far[at.loc.settings] = from; }, installed(env, atrisBin), { global, root, env });
  return { ...now, far, kept: spots.map((at) => at.loc.settings + BEFORE).filter((f) => fs.existsSync(f)), notInGit: notInGit(loc, env) };
}

// Both give back what the line started before, when that is not on this
// computer: another one may use the same settings file.
function putInClaude(loc, env) {
  loc = asNamed(loc, guardHooks(readSettings(loc, env).json), env);
  const at = places(loc, env);
  writeCopies(at.files, env);
  const wanted = lines(loc, '', working(hookCommands(loc, withPath(env)), loc, env));
  // Trying it took a moment. The settings can be others by now.
  const was = readSettings(loc, env);
  const hits = guardHooks(was.json);
  const there = asWanted(hits, wanted) && hits.every(([, , i, , event]) => i === 0 || event !== 'PreToolUse');
  if (!there) wire(loc, at.settings, was, wanted, true, env);
  return farAway(hits);
}

function putIn(id, env) {
  const loc = spot(id, env);
  const file = realPath(loc.settings, env);
  const now = () => { const was = loc.own ? { text: readPlain(loc.settings) || '' } : readSettings(loc, env); return { was, hits: loc.own ? [] : guardHooks(was.json) }; };
  const had = now();
  writeCopies(copies(loc).map((f) => realPath(f, env)), env);
  // Beside the guard, so that no package.json above it changes how it starts.
  swapIn(realPath(loc.type, env), '{"type":"commonjs"}\n', 0o644, env);
  // Lines that still work stay as they are. Codex would ask about new ones.
  const [before] = loc.own ? [nodeIn(had.was.text)] : had.hits.flatMap((hit) => partsOf(hit[1].command).slice(0, 1));
  const program = working([before, ...nodes(withPath(env))].filter(Boolean), loc, env, (n) => doors.start(id, n, loc.script));
  const wanted = doors.wiring(id, program, loc.script);
  const { was, hits } = now();
  if (loc.own) { if (was.text !== wanted) swapIn(file, wanted, 0o644, env); } else if (!asWanted(hits, wanted)) wire(loc, file, was, wanted, false, env);
  return farAway(hits);
}

function uninstall({ global = false, root, env = process.env } = {}) {
  const loc = locations({ global, root, env });
  global = loc.scope === 'global';
  const now = forEach(spotsOf(loc, env), (at) => (at.id === 'claude' ? takeFromClaude(at.loc, at.env) : takeFrom(at.id, at.env)), tellPlaces(env), { global, root, env });
  // What it remembers of the last two days is of no use without it.
  const own = path.join(homeDir(env), '.atris', 'sentinel');
  let stays = '';
  if (global && fs.existsSync(own)) try { for (const f of fs.readdirSync(own).filter((n) => /^(?:typed$|(?:voices|shared)-)/.test(n))) fs.rmSync(path.join(own, f), { recursive: true, force: true }); } catch { stays = toOpen(env) || `look into ${short(own, env)}`; }
  return { ...now, stays };
}

// Files that are the guard's alone, and their folder when nothing else is there.
function away(files) {
  for (const f of files) try { fs.unlinkSync(f); } catch {}
  try { fs.rmdirSync(path.dirname(files[0])); } catch {}
}

function takeFromClaude(loc, env) {
  loc = asNamed(loc, guardHooks(readSettings(loc, env).json), env);
  takeOut(loc, places(loc, env).settings, env);
  away(copies(loc));
}

function takeFrom(id, env) {
  const loc = spot(id, env);
  if (loc.own) away([loc.settings]);
  else takeOut(loc, realPath(loc.settings, env), env);
  // The last one that lets go takes the copy that they shared with it.
  const has = (f) => fs.existsSync(f) && String(readPlain(f) || guard.GUARD_MARK).includes(guard.GUARD_MARK);
  if (!everywhere(env).some((other) => other.id !== 'claude' && has(spot(other.id, other.env).settings))) away([...copies(loc), loc.type]);
}

// A settings file the guard was the only thing in goes, rather than staying
// behind as {}. One that is a link is the person's own. Where only the guard's
// lines came since then, it is again what it was before, {} included. A comment
// or an empty list that the person wrote later stays.
function takeOut(loc, file, env) {
  const was = readSettings(loc, env);
  const text = withoutGuard(was.text);
  const before = text === was.text ? null : readPlain(loc.settings + BEFORE);
  const only = Object.fromEntries(guardHooks(was.json).map(([g, h, , , event]) => [event, g === h ? h : { ...g, hooks: [h] }]));
  const inAndOut = (old) => { try { return withoutGuard(withGuard(old.trim() ? old : loc.fresh || '{}\n', only, !loc.id)); } catch { return null; } };
  const empty = bare(text) === text && JSON.stringify(JSON.parse(text)) === JSON.stringify(JSON.parse(loc.fresh || '{}'));
  if (before !== null && inAndOut(before.replace(/^\ufeff/, '')) === text) swapIn(file, before, 0, env);
  else if (text !== was.text && empty && !fs.lstatSync(loc.settings).isSymbolicLink()) { unlocked(file, env); fs.unlinkSync(loc.settings); } else writeSettings(loc, file, was, text, env);
  fs.rmSync(loc.settings + BEFORE, { force: true });
}

// What the guard stopped over the last day, and what it asked the person.
const recentBlocks = (o) => recent('guard.log', o);
const recentQuestions = (o) => recent('asked.log', o);
function recent(name, { env = process.env, sinceMs = 24 * 3600 * 1000, now = Date.now() } = {}) {
  let text = '';
  try { text = fs.readFileSync(path.join(homeDir(env), '.atris', 'sentinel', name), 'utf8'); } catch { return []; }
  const out = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      const r = JSON.parse(line);
      if (now - Date.parse(r.at) <= sinceMs) out.push(r);
    } catch {}
  }
  return out;
}

module.exports = { atris, isHome, notYours, locations, status, guardState, install, uninstall, changeOwn, keptOut, recentBlocks, recentQuestions, loose, SCRIPT_NAME };
