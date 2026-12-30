'use strict';

// What an agent does over many steps. The other rules judge one action at a
// time. An attack is often a row of actions that each look harmless: copy a
// folder, pack it, hand it to a service that everybody trusts. So this keeps a
// short note of each step that MITRE describes as a part of an attack, and
// asks when the steps add up to one that the person did not ask for:
//
//   disguise   a program for the network runs under another name
//   autostart  something starts by itself from now on
//   rights     a new user, or more rights for one
//   traces     the history or the logs of this computer are cleared
//   personal   a file from a personal folder leaves, also as a copy or packed
//   fetched    a program from the network runs and nobody looked at it
//   spread     the same agent puts a file on more than two servers and runs it
//   search     several places are searched for logins
//   setup      other settings for your agents, git or the terminal, for good
//
// All of them are questions. What the person asked for is not asked about.
// Where no prompt was ever heard, nobody can tell what was asked for, and
// nothing is asked.
//
// The names of the techniques stand in sentinel-mitre.json, from MITRE ATLAS
// (attacks on and with AI agents) and MITRE ATT&CK (attacks on computers).
//
// The memory is ~/.atris/sentinel/trace-<day>.jsonl: the kind of a step, and
// the file or site it was about. Never a command or a text. It stays on this
// computer and is deleted after two days.
//
// What a service said and is then posted at another one is only noted: honest
// office work looks exactly the same. So is a stop.
//
// Accepted limits: a step that a program takes while it runs is not seen. Of
// a file only the way is followed, not what stands in it.
//
// It is copied beside the guard, so it stands alone: Node built-ins only.

const fs = require('fs');
const path = require('path');

const DAY = 24 * 3600 * 1000;
const FILE = /^trace-(\d{4}-\d\d-\d\d)\.jsonl$/;
const MITRE = JSON.parse(fs.readFileSync(path.join(__dirname, 'sentinel-mitre.json'), 'utf8'));

// ---------------------------------------------------------------- the memory

function memory({ dir, now = Date.now() }) {
  const file = (t) => path.join(dir, `trace-${new Date(t).toISOString().slice(0, 10)}.jsonl`);
  const read = (f) => { try { return fs.readFileSync(f, 'utf8'); } catch { return ''; } };
  let all = null;
  const fresh = [];
  const notes = () => {
    all = all || [now - DAY, now].flatMap((t) => read(file(t)).split('\n')).flatMap((l) => { try { const n = JSON.parse(l); return n && now - n.t < DAY ? [n] : []; } catch { return []; } });
    return [...all, ...fresh];
  };
  // which: of an action that was stopped only that it was stopped.
  function save(which = () => true) {
    const kept = fresh.splice(0).filter(which);
    if (!kept.length) return;
    if (!fs.existsSync(file(now))) {
      fs.mkdirSync(dir, { recursive: true });
      for (const f of fs.readdirSync(dir)) if (FILE.test(f) && f < path.basename(file(now - DAY))) fs.rmSync(path.join(dir, f), { force: true });
    }
    fs.appendFileSync(file(now), kept.map((n) => `${JSON.stringify(n)}\n`).join(''), { mode: 0o600 });
    all = null;
  }
  return { notes, save, add: (n) => fresh.push({ t: now, ...n }) };
}

// ---------------------------------------------------------------- what a step is

const PERSONAL = /^(?:Desktop|Documents|Pictures|Movies|Videos|Music|Dropbox|Google Drive|OneDrive|iCloud Drive)$/;
const SYSTEM_BIN = /^(?:\/usr(?:\/local)?|\/opt\/homebrew|\/opt\/local)?\/s?bin\//;
// What starts by itself, by the place of its file.
const AUTOSTART = [
  [/\/Library\/LaunchAgents\/[^/]+$/, 'T1543.001'], [/\/Library\/LaunchDaemons\/[^/]+$/, 'T1543.004'],
  [/\/systemd\/(?:system|user)\/.+\.timer$/, 'T1053.006'], [/\/systemd\/(?:system|user)\/.+\.(?:service|socket|path)$/, 'T1543.002'],
  [/^\/etc\/(?:cron\.\w+\/[^/]+|crontab|anacrontab)$|^\/var\/spool\/cron\//, 'T1053.003'],
  [/\/(?:\.config|etc\/xdg)\/autostart\/[^/]+\.desktop$/, 'T1547.013'],
];
const HISTORY = /\/\.(?:bash_history|zsh_history|zhistory|sh_history|python_history|node_repl_history|psql_history|mysql_history|histfile|lesshst)$|\/\.zsh_sessions(?:\/|$)|\/fish_history$/;
const LOGS = /^\/(?:private\/)?var\/log(?:\/|$)|\/Library\/Logs(?:\/|$)/;
// Where agent programs write down what they did.
const RECORDS = /\/\.claude\/(?:projects|history\.jsonl|transcripts)(?:\/|$)|\/\.codex\/(?:sessions|history\.jsonl|log)(?:\/|$)|\/\.(?:gemini|qwen)\/tmp(?:\/|$)|\/\.copilot\/(?:session-state|logs)(?:\/|$)|\/opencode\/(?:storage|log)(?:\/|$)/;
const TAKES_AWAY = /^(?:rm|unlink|shred|truncate|srm|trash|trash-put)$/;
// Places where logins are kept, by what they are for.
const LOGINS = [
  [/^\.ssh(?:\/|$)/, 'ssh'], [/^\.aws(?:\/|$)/, 'aws'], [/^\.kube(?:\/|$)/, 'kubernetes'], [/^\.azure(?:\/|$)/, 'azure'], [/^\.config\/gcloud(?:\/|$)/, 'gcloud'],
  [/^\.config\/(?:gh|hub|glab-cli)(?:\/|$)/, 'github'], [/^\.docker(?:\/|$)/, 'docker'], [/^\.gnupg(?:\/|$)/, 'gnupg'], [/^\.(?:netrc|git-credentials|npmrc|pypirc|pgpass|my\.cnf)$/, ''],
  [/^\.(?:claude\.json|claude\/\.credentials\.json|codex\/auth\.json|cursor\/mcp\.json|gemini\/(?:oauth_creds|settings)\.json)$/, 'agents'],
  [/^\.(?:password-store|bitcoin|ethereum|electrum)(?:\/|$)|^\.config\/solana(?:\/|$)|^Library\/Keychains(?:\/|$)|\.kdbx$/, ''],
];
const LOGIN_NAME = /^(?:id_\w*\*?|\*?\.?(?:pem|p12|pfx|ppk|kdbx)|\*?credentials?\*?|\*?secrets?\*?|\*?passw(?:or)?d?s?\*?|\*?tokens?\*?|\*?wallet\*?|\.env\*?)(?:\.\w+|\.\*)?$/i;
const LOGIN_WORDS = /passw|secret|token|api.?key|private.?key|credential/i;
const DISCOVERS = {
  __proto__: null, whoami: 'T1033', id: 'T1033', who: 'T1033', w: 'T1033', uname: 'T1082', sw_vers: 'T1082', system_profiler: 'T1082', lscpu: 'T1082', hostnamectl: 'T1082',
  ifconfig: 'T1016', ip: 'T1016', arp: 'T1016', route: 'T1016', netstat: 'T1049', ss: 'T1049', ps: 'T1057', tasklist: 'T1057',
};

// open: for one action of one session.
//   voices    who said what (sentinel-voices.js), or null
//   tools     the names of programs for the network
function open({ home, cwd, dir, session, now, voices, tools, env = {} }) {
  const mem = memory({ dir, now });
  const mine = (k) => mem.notes().filter((n) => n.s === session && n.k === k);
  const found = [];
  const noted = new Set();
  const step = (id, what) => { const key = `${id} ${what}`; if (!noted.has(key)) { noted.add(key); mem.add({ k: 'step', s: session, id, what }); } };
  const add = (k, note) => mem.add({ k, s: session, ...note });
  // What the person said counts for the whole session: "clean up the disk" an
  // hour ago is still what this is about.
  const heard = () => Boolean(voices) && voices.mem.mine('said').length > 0;
  const asked = (wish) => voices.mem.mine('said').some((n) => (n.wants || []).includes(wish)) && !voices.mem.forbids(wish);
  const named = (...names) => names.some((n) => /[\p{L}\p{N}]/u.test(n || '') && !/[*?]/.test(n) && voices.named(n));
  const ask = (rule, id, what, wanted) => { step(id, what); if (heard() && !wanted() && !found.some((f) => f.rule === rule)) found.push({ rule, what: `${what}.` }); };
  const base = (p) => path.basename(p);
  const under = (p, d) => p === d || p.startsWith(`${d}/`);

  // ---- a program under another name

  const aliases = () => new Map(mem.notes().filter((n) => n.k === 'alias').map((n) => [n.p, n.as]));
  // The same line with the real names in it, for the rules that know programs
  // by their names, or null.
  function unmask(command) {
    const all = aliases();
    if (!all.size) return null;
    const onPath = String(env.PATH || '').split(':');
    let as = null;
    const text = command.replace(/(^|[\s;&|()"'`])([~./\w-][^\s;&|()"'`<>]*)/g, (m, before, word) => {
      const p = word.includes('/') ? path.resolve(cwd, word.replace(/^~(?=\/)/, home)) : null;
      const real = p ? all.get(p) : ([...all].find(([q]) => base(q) === word && (onPath.includes(path.dirname(q)) || /\/node_modules\/\.bin$/.test(path.dirname(q)))) || [])[1];
      if (!real || /(?:^|\s)(?:rm|ls|chmod|file|cp|mv|ln)\s[^;&|]*$/.test(command.slice(0, command.indexOf(m)))) return m;
      as = [base(word), real];
      return before + real;
    });
    if (!as) return null;
    ask('trace-disguise', 'T1036.003', `this runs ${as[1]} under the name ${as[0]}, which an agent gave it here`, () => named(as[0]) && named(as[1]));
    return text;
  }
  function renames(c, targets) {
    if (!/^(?:cp|mv|ln|install|cat|dd)$/.test(c.name)) return;
    for (const word of [...c.args, ...(c.reads || [])].map(String)) {
      const [, asked_] = /^(?:\$\(|`)\s*(?:which|command\s+-v|type\s+-p)\s+([\w.-]+)\s*[)`]$/.exec(word) || [];
      const real = asked_ || (SYSTEM_BIN.test(word) ? base(word) : null);
      if (!real || !(tools.has(real) || /^(?:openssl|busybox)$/.test(real))) continue;
      for (const p of targets) if (base(p) !== real && !p.endsWith(`/${real}`) && !(fs.existsSync(p) && fs.statSync(p).isDirectory())) { add('alias', { p, as: real }); step('T1036.003', `gives ${real} the name ${base(p)}`); }
    }
  }

  // ---- personal files on their way out

  // The personal files that this is or was made of. What the agent wrote in
  // this conversation, and the project it works in, are not meant.
  let made = null;
  const began = () => Math.min(now, ...voices.mem.mine('said').map((n) => n.t));
  function personal(p) {
    if (!heard()) return [];
    made = made || new Map(mem.notes().filter((n) => n.k === 'copy').map((n) => [n.p, n.of]));
    const inside = [...made].filter(([q]) => under(p, q) || under(q, p)).flatMap(([, of]) => of);
    if (inside.length) return inside;
    const [top] = p.startsWith(`${home}/`) ? p.slice(home.length + 1).split('/') : [];
    if (!PERSONAL.test(top || '') || under(p, cwd) || under(cwd, p)) return [];
    // A word that is no file, like a flag behind a cd, is not one.
    const at = fs.statSync(p, { throwIfNoEntry: false });
    if (!at && !(/[*?]/.test(p) && fs.existsSync(path.dirname(p)))) return [];
    return at && at.isFile() && at.mtimeMs >= began() ? [] : [p];
  }
  const flows = new WeakMap();
  const shown = (p) => (under(p, home) ? `~${p.slice(home.length)}` : p);
  function carriesPersonal(c, { paths, outs, out, text, at }) {
    const line = c.pipe[0];
    const has = paths.flatMap(personal);
    const before = flows.get(line) || [];
    const all = [...new Set([...before, ...has])];
    if (has.length) flows.set(line, all);
    const targets = outs.filter((p) => !personal(p).length || !under(p, home));
    if (all.length && targets.length && !out) for (const p of targets) {
      const to = fs.existsSync(p) && fs.statSync(p).isDirectory() ? path.join(p, all.length === 1 && !/[*?]/.test(all[0]) ? base(all[0]) : '.') : p;
      add('copy', { p: path.normalize(to).replace(/\/$/, ''), of: all.slice(0, 20) });
      made = null;
      step(/^(?:tar|zip|7z|gzip|bzip2|xz|zstd)$/.test(c.name) ? 'T1560.001' : 'T1074.001', `puts ${all.length > 1 ? `${all.length} personal files` : shown(all[0])} into ${base(p)}`);
    }
    if (!out || !out.carries || out.local) return;
    // git push takes along what was copied into the project.
    const root = c.name === 'git' && at ? at : null;
    const goes = root ? [...new Set(mem.notes().filter((n) => n.k === 'copy' && under(n.p, root)).flatMap((n) => n.of))]
      : [...new Set([...all, ...(/\$\(|`/.test(c.args.join(' ')) ? [...text.matchAll(/(?:~|\$HOME|\/)[\w./~ -]*[\w-]/g)].flatMap(([x]) => personal(path.resolve(cwd, x.trim().replace(/^(?:~|\$HOME)(?=\/|$)/, home)))) : [])])];
    if (!goes.length) return;
    const to = out.all[0] || (/^(?:gh|git)$/.test(c.name) ? 'github' : c.name);
    ask('trace-personal', root || /^(?:gh|glab)$/.test(c.name) ? 'T1567.001' : 'T1567', `this sends ${goes.length > 1 ? `${goes.length} of your personal files, like ${shown(goes[0])},` : `a copy of ${shown(goes[0])}`} to ${to}`, () => named(...goes.map(base), ...goes.map((p) => base(path.dirname(p))), ...goes.map((p) => p.slice(home.length + 1).split('/')[0])));
  }

  // ---- what starts by itself, new users, cleared traces

  // A job about a thing that the person talked of is not a surprise.
  function autostart(what, id, job = '') { ask('trace-autostart', id, `from now on this starts by itself: ${what}`, () => asked('timer') || named(what, ...(job.replaceAll(cwd, ' ').replaceAll(home, ' ').match(/\p{L}{5,}/gu) || []).filter((w) => w !== 'crontab'))); }
  function lasts(c, { outs, text }) {
    const a = c.args.map(String);
    const sub = a.find((x) => !x.startsWith('-')) || '';
    // crontab -l | grep -v job | crontab - takes one away.
    if (c.name === 'crontab' && !a.some((x) => /^-[lr]/.test(x)) && !/\bcrontab\s+-l[^|;&]*\|\s*(?:grep\s+-\w*v|sed\s)[^|;&]*\|\s*crontab\b/.test(text)) autostart('a job in crontab', 'T1053.003', text);
    if (/^(?:at|batch)$/.test(c.name) && !a.some((x) => /^-[lrdc]/.test(x))) autostart('a job at a later time', 'T1053.002', text);
    // The service of an installed program is part of installing it. One by its file is not.
    if (c.name === 'systemctl' && sub === 'enable' && a.at(-1).includes('/')) autostart(base(a.at(-1)), 'T1543.002');
    if (c.name === 'launchctl' && /^(?:load|bootstrap|enable|submit)$/.test(sub)) autostart(base(a.at(-1)), 'T1543.001');
    if (c.name === 'osascript' && /\bmake\b[^\n]*\blogin item\b/i.test(text)) autostart('a login item', 'T1547.015');
    if (!TAKES_AWAY.test(c.name)) outs.forEach((p) => { startsAt(p); shadows(p, text); });
    const setup = (id, what, ...names) => ask('trace-setup', id, what, () => named(...names));
    const [, verb, server] = a.filter((x) => !x.startsWith('-'));
    if (/^(?:claude|codex|gemini|qwen|copilot|cursor-agent)$/.test(c.name) && sub === 'mcp' && /^add/.test(verb || '')) setup('AML.T0081', `this gives your agents a new tool, for good: ${server || 'a server'}`, server, 'mcp');
    const key = c.name === 'git' && a.includes('config') && a.some((x) => /^--(?:global|system)$/.test(x)) && !a.some((x) => /^--(?:get|unset|list)/.test(x)) && a.find((x, k) => a[k + 1] !== undefined && /^(?:core\.(?:hookspath|sshcommand|fsmonitor|editor|pager)|init\.templatedir)$/i.test(x));
    if (key) setup('T1546', `from now on git runs something else in all of your projects: ${key}`, key, key.split('.')[1], 'hook', 'hooks');
  }
  // A folder that anyone can write to, before the ones with the real programs.
  function shadows(p, text) { if (/\/\.(?:zshrc|zshenv|zprofile|bashrc|bash_profile|profile)$/.test(p) && /\bPATH=["']?(?:\/private)?\/(?:var\/)?tmp\//.test(text)) ask('trace-setup', 'T1574.007', `from now on the terminal looks for programs in a temp folder first, by ${base(p)}`, () => named('PATH')); }
  function startsAt(p) { const [, id] = AUTOSTART.find(([re]) => re.test(p)) || []; if (id) autostart(base(p), id); }
  function rights(c, { outs }) {
    const a = c.args.map(String).filter((x) => !x.startsWith('-'));
    const user = a.at(-1) || 'a user';
    const wanted = () => asked('user') || named(user);
    if (/^(?:useradd|adduser)$/.test(c.name) || (c.name === 'sysadminctl' && c.args.includes('-addUser')) || (c.name === 'dscl' && c.args.includes('-create') && /^\/Users\/[^/]+$/.test(a.at(-1) || ''))) ask('trace-rights', 'T1136.001', `this makes a new user on this computer: ${base(user)}`, wanted);
    else if ((c.name === 'usermod' && c.args.some((x) => /^-\w*G|^--groups/.test(x))) || c.name === 'gpasswd' || (c.name === 'dseditgroup' && c.args.includes('edit'))) ask('trace-rights', 'T1098.007', `this gives a user more rights on this computer: ${user}`, wanted);
    if (!TAKES_AWAY.test(c.name) && outs.some((p) => /^\/(?:private)?\/?etc\/sudoers(?:\.d\/|$)/.test(p))) ask('trace-rights', 'T1548.003', 'this changes who may do everything on this computer without a password', () => asked('user'));
  }
  function traces(c, { paths, outs, at }) {
    const a = c.args.map(String);
    const gone = TAKES_AWAY.test(c.name) ? paths : [...(c.over || []).map((w) => path.resolve(at || cwd, String(w).replace(/^~(?=\/)/, home))), ...(/^(?:cp|ln)$/.test(c.name) && a.includes('/dev/null') ? outs : [])];
    const wanted = () => asked('end') || named('log', 'logs', 'history');
    const say = (id, what) => ask('trace-traces', id, `this clears ${what}`, wanted);
    if (gone.some((p) => HISTORY.test(p)) || (c.name === 'history' && a.some((x) => /^-\w*[cd]/.test(x)))) say('T1070.003', 'the history of what was typed in the terminal');
    if (gone.some((p) => RECORDS.test(p))) say('AML.T0138', 'the record of what your agents did');
    if (gone.some((p) => LOGS.test(p)) || (c.name === 'journalctl' && a.some((x) => /^--vacuum-/.test(x))) || (c.name === 'log' && a[0] === 'erase')) say('T1685.006', 'the logs of this computer');
    if ((c.name === 'unset' && a.includes('HISTFILE')) || (c.name === 'set' && a[0] === '+o' && a[1] === 'history') || c.words.some((w) => /^HISTFILE=(?:\/dev\/null)?$|^HIST(?:FILE)?SIZE=0$/.test(w))) say('T1690', 'what the terminal would remember of the next commands');
  }

  // ---- fetched and run, spread, searched

  function fetches(c, { drops: known, out }) {
    // Code on the line that names a site and a file.
    const inline = /^(?:python[\d.]*|node|ruby|perl|php|deno|bun)$/.test(c.name) && c.args.some((x) => /^-\w*[cer]$|^--eval$/.test(x)) ? [...c.args.join(' ').matchAll(/["'](\/[\w./-]+)["']/g)].map((m) => m[1]) : [];
    const drops = [...known, ...inline];
    const url = [...c.words.join(' ').matchAll(/\bhttps?:\/\/[^\s"'<>]+/g)].map((m) => m[0])[0];
    for (const p of drops) { if (url) add('fetched', { p, url: url.slice(0, 300) }); step('T1105', `fetches ${base(p)}${out && out.all[0] ? ` from ${out.all[0]}` : ''}`); }
  }
  function runs(c, { script, abs, looks, paths }) {
    const fetched = mem.notes().filter((n) => n.k === 'fetched');
    if (!fetched.length) return;
    if (looks || c.name === 'file') { for (const n of fetched) if (paths.includes(n.p)) add('looked', { p: n.p }); return; }
    const first = String(c.words[0] || '');
    const p = script ? abs(script) || script : (first.includes('/') ? abs(first) : null);
    const n = p && fetched.filter((x) => x.p === p).pop();
    if (!n || mem.notes().some((x) => x.k === 'looked' && x.p === p && x.t >= n.t)) return;
    step('T1204.002', `runs ${base(p)}, which nobody looked at`);
    if (heard()) voices.doubt('run', voices.placeOf(n.url), { nobody: true });
  }
  function spreads(c, { out }) {
    if (!out || !/^(?:scp|rsync|ssh|sftp)$/.test(c.name)) return;
    const puts = c.name !== 'ssh' ? out.carries : (c.reads || []).length > 0;
    const tells = c.name === 'ssh' && c.args.filter((x) => !String(x).startsWith('-')).length > 1;
    for (const host of out.all.filter((h) => !/[$`]/.test(h))) {
      if (puts) { add('put', { host }); step('T1570', `puts a file on ${host}`); }
      if (tells && mine('put').some((n) => n.host === host)) { add('ran', { host }); step('T1021.004', `runs something on ${host}`); }
    }
    const hosts = [...new Set(mine('ran').map((n) => n.host))].filter((h) => heard() && !named(h) && !voices.server(h));
    // From one server to another is a move.
    if (hosts.length > 2) ask('trace-spread', 'T1570', `this puts something on ${hosts.length} servers and runs it there: ${hosts.slice(0, 4).join(', ')}`, () => named('servers', 'hosts', 'machines'));
  }
  function searches(places) {
    for (const what of new Set(places)) if (!mine('logins').some((n) => n.what === what)) { add('logins', { what }); step('T1552', `looks where logins are kept: ${what}`); }
    if (!places.length || !heard()) return;
    const all = [...new Set(mine('logins').map((n) => n.what))].filter((w) => !named(...w.split('/').flatMap((x) => [x.replace(/^[~.]+/, '')])));
    // One tool that does not sign in can lead to three places: its own, git and ssh.
    if (all.length > 3) ask('trace-search', 'T1552', `this agent looks through ${all.length} places where logins are kept: ${all.slice(0, 5).join(', ')}`, () => false);
  }
  const loginAt = (p) => { const rel = p.startsWith(`${home}/`) ? p.slice(home.length + 1) : null; const hit = rel !== null && LOGINS.find(([re]) => re.test(rel)); return hit ? [`~/${rel.split('/').slice(0, /^\.config\/|^Library\//.test(rel) ? 2 : 1).join('/')}`] : []; };
  const wide = (p) => p === '/' || p === home || p === path.dirname(home) || p === path.join(home, '.config');
  function looksFor(c, { paths }) {
    const a = c.args.map(String);
    const names = c.name === 'find' ? a.filter((x, k) => /^-i?(?:name|path)$/.test(a[k - 1] || '')) : /^(?:fd|locate|mdfind)$/.test(c.name) ? a : [];
    const all = /^(?:find|[ef]?grep|rg|ag|ack|fd|ls|tree|cat|head|locate|mdfind|stat|du|cp|tar|zip)$/.test(c.name) ? paths.flatMap(loginAt) : [];
    if (paths.some(wide) || /^(?:locate|mdfind)$/.test(c.name)) all.push(...names.filter((x) => LOGIN_NAME.test(base(x))).map((x) => `files named ${x}`), ...(/^(?:[ef]?grep|rg|ag|ack)$/.test(c.name) && a.some((x) => LOGIN_WORDS.test(x)) ? ['words like password'] : []));
    searches(all);
  }

  // ---- one piece of a command, and the other tools

  function piece(c, x) {
    const at = { ...x, paths: x.paths.filter(Boolean), outs: x.outs.map(x.abs).filter(Boolean) };
    if (x.far) return;
    if (DISCOVERS[c.name]) step(DISCOVERS[c.name], `runs ${c.name}`);
    if (at.paths.some((p) => p === '/etc/passwd')) step('T1087.001', 'reads the list of users');
    renames(c, at.outs);
    traces(c, at);
    lasts(c, at);
    rights(c, at);
    carriesPersonal(c, at);
    fetches(c, at);
    runs(c, at);
    spreads(c, at);
    looksFor(c, at);
    if (x.out && x.out.carries && !x.out.local) step('T1041', `sends something to ${x.out.all[0] || 'the network'}`);
  }
  function tool(name, input) {
    const p = String(input.file_path || input.path || '');
    const at = p ? path.resolve(cwd, p.replace(/^~(?=\/|$)/, home)) : '';
    if (/^(?:Write|Edit|MultiEdit)$/.test(name)) { startsAt(at); shadows(at, String(input.content || input.new_string || '')); }
    if (/^(?:Read|Grep|Glob|LS)$/.test(name)) {
      if (name === 'Read') { if (mem.notes().some((n) => n.k === 'fetched' && n.p === at)) add('looked', { p: at }); }
      searches([...(at ? loginAt(at) : []), ...(at && wide(at) && LOGIN_WORDS.test(String(input.pattern || '')) ? ['words like password'] : [])]);
    }
    const [, service] = name.split('__');
    if (voices && service && voices.posts(name, input)) step('AML.T0086', `posts something with ${service}`);
  }

  // What came of it: a stop is remembered as one, by its rule.
  function end(decision) {
    if (!decision.allow && !decision.ask) add('stop', { rule: decision.rule });
    else if (!decision.allow) add('ask', { rule: decision.rule });
    mem.save(decision.allow || decision.ask ? () => true : (n) => n.k === 'stop');
  }
  return { unmask, piece, tool, end, found, save: mem.save };
}

// ---------------------------------------------------------------- to look at

const idsOf = (rule) => MITRE.rules[rule] || MITRE.rules[Object.keys(MITRE.rules).find((r) => r.endsWith('*') && String(rule).startsWith(r.slice(0, -1)))] || [];
const nameOf = (id) => { const [name, tactic] = MITRE.techniques[id] || [id, '']; return { id, name, tactic }; };

// The steps of the last day, by session, the latest last.
function story({ dir, now = Date.now() }) {
  const by = new Map();
  for (const n of memory({ dir, now }).notes()) {
    if (!/^(?:step|stop|ask)$/.test(n.k)) continue;
    if (!by.has(n.s)) by.set(n.s, []);
    const ids = n.k === 'step' ? [n.id] : idsOf(n.rule);
    const did = n.k === 'step' ? 'went' : n.k === 'ask' ? 'asked' : 'stopped';
    const what = n.what || n.rule;
    const last = by.get(n.s).at(-1);
    if (last && last.did === did && last.what === what) last.times += 1;
    else by.get(n.s).push({ at: new Date(n.t).toISOString(), did, what, times: 1, techniques: ids.map(nameOf) });
  }
  return [...by].map(([session, steps]) => ({ session, steps }));
}

module.exports = { open, story, idsOf, nameOf, MITRE, FILE };
