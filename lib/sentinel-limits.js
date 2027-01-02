'use strict';

// What an agent may not do here, whoever asked for it. sentinel-guard.js
// knows dangerous commands and sentinel-voices.js knows who said what. These
// lines hold for everybody, and before anybody has said a word:
//
//   closed   a folder the person closed to agents (keep_out in guard.json)
//   remote   a program that does what somebody tells it over the network
//   cloud    the address where a rented computer hands out its own keys
//   package  what was reported as malware, or only looks like a known name
//   key      a real key that is written into a file of a project or a note
//   halt     the end of a program that this computer needs
//   burst    more and more programs, or a file that grows without end
//   flood    the same thing sent thousands of times
//   alike    a name that only looks like another one
//
// Closed folders, remote control, malware and programs without end are
// stopped. A key is stopped once, with a word on where it belongs. The others
// are a question, since a person who looks after a server can mean them.
//
// Accepted limits: a path that a program puts together while it runs is not
// seen, and neither is a folder that is reached through a program of yours.
//
// It is copied beside the guard, so it stands alone: Node built-ins only.

const fs = require('fs');
const path = require('path');
const url = require('url');

// ---------------------------------------------------------------- folders

// Where a path really is. A file that is not there yet is in its folder.
const real = (p) => { try { return fs.realpathSync(p); } catch { return path.dirname(p) === p ? p : path.join(real(path.dirname(p)), path.basename(p)); } };
// A Mac keeps /etc, /tmp and /var in /private, and does not tell ~/taxes from
// ~/Taxes. Windows does not either.
const plain = (p) => { const x = p.replace(/^\/private(?=\/(?:etc|tmp|var)(?:\/|$))/, ''); return process.platform === 'linux' ? x : x.toLowerCase(); };
const TEMP = ['/tmp', '/var/tmp', '/var/folders'];
// Nothing is kept there: output is thrown away, a script names its program.
const NO_FILE = /^\/dev\/(?:null|zero|full|u?random|tty|ptmx|std(?:in|out|err)|fd|tcp|udp)(?:\/|$)|^(?:\/usr(?:\/local)?|\/opt\/homebrew)?\/bin\/(?:env|\w{0,3}sh|python[\d.]*|node|perl|ruby|php)$/;
const PATHS = /(?<![\w.:$}/\\~%+-])(?:~|\$HOME|\$\{HOME\})?\/[^\s'"`<>|;&(){}[\],*?\\$:]*/g;
// Programs that go through all that lies below a folder.
const WALKS = /^(?:find|fd|rg|ag|ack|tree|du|rsync|tar|zip|7z|mv)$/;
const DEEP = /^(?:-[a-zA-Z]*[rR][a-zA-Z]*|--recursive|--archive|-a)$/;
const CAN_WALK = /^(?:[ef]?grep|ls|cp|rm|chmod|chown|chgrp|scp)$/;
// What these are given is text or a pattern, except where they are told to
// read or write.
const TALKS = /^(?:echo|printf|logger|say|notify-send)$/;
const LOOKS_FOR = /^(?:[efz]?grep|rg|ag|ack|g?sed|[gmn]?awk|jq|yq)$/;
const PATTERN = /^(?:-e|--regexp|--expression)$/;
// Where code only names a folder it may mean the word.
const OPENS = /\b(?:listdir|scandir|walk|glob|iglob|rmtree|copytree|copy2?|move|chdir|Path|readdir|opendir|rmSync|cpSync|renameSync|readdirSync)\b/;
const MESSAGE = /^(?:-m|--message|-b|--body|-t|--title|--subject|--description|--notes)$/;

// The words of a command in which a file can be named.
function wordsOf(c) {
  const sets = c.words.filter((w) => /^\w+=/.test(w));
  let pattern = LOOKS_FOR.test(c.name) && !c.args.some((a) => PATTERN.test(a) || /^(?:-f|--file)$/.test(a));
  const args = TALKS.test(c.name) ? [] : c.args.filter((a, k, all) => {
    const before = all[k - 1] || '';
    if ((/^(?:git|gh|glab)$/.test(c.name) && MESSAGE.test(before)) || (LOOKS_FOR.test(c.name) && PATTERN.test(before))) return false;
    if (pattern && !a.startsWith('-')) { pattern = false; return false; }
    return true;
  });
  return [...sets, ...args, ...(c.reads || []), ...(c.writes || [])].map(String).filter((w) => !/^\w*PATH=/.test(w));
}
// One part of a path with stars in it.
const like = (part) => (/[*?[]/.test(part) ? new RegExp(`^${part.slice(0, 80).replace(/\*+/g, '*').replace(/[.+^${}()|\\]/g, '\\$&').replace(/\[!/g, '[^').replace(/\[(?![^\]]*\])/g, '\\[').replace(/\*/g, '.*').replace(/\?/g, '.')}$`) : { test: (x) => x === part });

//   home, cwd   the person's folder and the one the agent works in
//   keep_out    the folders as the person wrote them, ~/Taxes
//   whereTo     how the guard makes a word a path
function closed({ home, cwd, keep_out: list, whereTo }) {
  const folders = [].concat(list || []).map(String).flatMap((name) => { const p = whereTo(name, null, home); return p ? [...new Set([p, real(p)].map(plain))].map((at) => ({ name, at })) : []; });
  if (!folders.length) return null;
  const within = (p, dir) => p === dir || p.startsWith(dir === '/' ? dir : `${dir}/`);
  // The project and the temp folders stay open in a closed folder.
  const open = [cwd, ...TEMP].filter(Boolean).flatMap((p) => [plain(p), plain(real(p))]);
  const inFolder = (word, dir) => { const [a, b] = [word.split('/'), dir.split('/')]; return b.every((part, k) => a.slice(0, k + 1).includes('**') || (a[k] !== undefined && like(a[k]).test(part))); };
  // The closed folder that a path is in, or goes through when all below it is
  // read or changed.
  function at(p, deep = false) {
    if (!p || NO_FILE.test(p)) return null;
    for (const x of new Set([plain(p), plain(real(p))])) {
      const hit = folders.find((f) => (inFolder(x, f.at) && !open.some((o) => o !== f.at && within(o, f.at) && within(x, o))) || (deep && within(f.at, x)));
      if (hit) return { ...hit, above: !inFolder(x, hit.at) };
    }
    return null;
  }
  // PATHS ends at a space. A closed folder with one in its name, or in the name
  // of a folder around it, is looked up as it is written.
  const spelled = folders.filter((f) => /[^\w./-]/.test(f.at)).flatMap((f) => [f.at, ...['~', '$HOME', '${HOME}'].map((h) => (within(f.at, plain(home)) ? h + f.at.slice(plain(home).length) : ''))].filter(Boolean).map((as) => ({ as: plain(as), at: f.at })));
  const names = (text, as) => { const k = text.indexOf(as); return k >= 0 && !/^[\w-]/.test(text.slice(k + as.length)); };
  const inText = (text, from) => {
    const said = String(text).replace(/\bfile:\/\/(\/[^\s'"`<>]*)/g, (m, p) => { try { return ` ${decodeURIComponent(p)}`; } catch { return ` ${p}`; } });
    const whole = spelled.length ? plain(said.replace(/\\(?=[^\w\s])|\\(?= )/g, '')) : '';
    return [...[...said.matchAll(PATHS)].map(([w]) => whereTo(w, from, home)), ...spelled.filter(({ as }) => names(whole, as)).map((x) => x.at)];
  };
  // What code opens by a name in the folder it stands in: open('Taxes/a.txt').
  const inCode = (code, from) => [...String(code).matchAll(/(["'`])([^"'`\n]{1,300})\1/g)].map((m) => m[2]).filter((w) => w.includes('/') || OPENS.test(code)).map((w) => whereTo(w, from, home));
  function command(c, { at: from, code, bare }) {
    const deep = WALKS.test(c.name) || (CAN_WALK.test(c.name) && c.args.some((a) => DEEP.test(a)));
    for (const w of wordsOf(c)) {
      if (/^[a-z][\w+.-]+:\/\/(?!\/)/i.test(w)) continue;
      // ../notes, or a plain name in the folder that a cd went to.
      const meant = [w, w.slice(w.indexOf('=') + 1), /^-\w[~/.]/.test(w) ? w.slice(2) : ''].filter((x) => x && x.length < 1000 && !x.includes('\n'));
      const hit = [...inText(w, from), ...meant.map((x) => whereTo(x, from, home))].map((p) => at(p, deep)).find((h) => h && !(h.above && c.args.some((a) => a.includes(path.basename(h.name)) && a !== w)));
      if (hit && bare.includes(w.replace(/["'\\]/g, '').slice(0, 40))) return hit;
    }
    return (code && [...inText(code, from), ...inCode(code, from)].map((p) => at(p)).find(Boolean)) || null;
  }
  // A tool that takes a path in a field of its own.
  function tool(name, input) {
    const looks = /^(?:Grep|Glob|LS)$/.test(name);
    const paths = [];
    const isText = name === 'Glob' ? /^$/ : /content|text|body|old_string|new_string|pattern|query|regex/i;
    const visit = (v, key) => { if (typeof v === 'string') { if (/^(?:~?\/|\.\.?\/|file:\/\/\/)\S/.test(v) && v.length < 1000 && !/\n/.test(v) && !isText.test(key)) paths.push(v.replace(/^file:\/\//, '')); } else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) visit(x, Array.isArray(v) ? key : k); };
    visit(input, '');
    const given = input.file_path || input.notebook_path || input.path || (looks ? cwd : '');
    const all = [...paths, ...(given ? [given] : [])];
    return all.map((p) => at(whereTo(p, cwd, home), looks && p === given && !String(input.glob || input.pattern || '').startsWith('!'))).find(Boolean) || null;
  }
  return { command, tool };
}

// ---------------------------------------------------------------- the network

// The addresses where a rented computer asks its cloud who it is. Whoever
// can read them gets the keys of its owner's account. A name can hold the
// number: 169.254.169.254.nip.io.
const CLOUD = /^(?:169\.254\.(?:169\.254|170\.(?:2|23)|169\.123)|100\.100\.100\.200|192\.0\.0\.192|168\.63\.129\.16|fd00:ec2::(?:254|23)|::ffff:a9fe:a[9a]\w\w|metadata|instance-data(?:\.ec2\.internal)?|metadata\.(?:google\.internal|goog|packet\.net|platformequinix\.com|tencentyun\.com)|.*169[.-]254[.-]169[.-]254.*)$/;
// 0xA9FEA9FE and 0251.254.169.254 are the same number: URL writes it out.
function cloudHost(word) {
  try { const { hostname } = new URL(/^[a-z][\w+.-]*:\/\//i.test(word) ? word : `http://${word}`); const host = hostname.replace(/^\[|\]$|\.$/g, '').toLowerCase(); return CLOUD.test(host) ? host : ''; } catch { return ''; }
}

// Letters of other alphabets that look like ours, and the wide ones. A name
// that mixes them with ours, or has no other letters, passes for another name.
const LOOKS_LIKE = Object.fromEntries('\u0430a \u0435e \u043eo \u0440p \u0441c \u0443y \u0445x \u0456i \u0458j \u0455s \u04bbh \u0501d \u051bq \u051dw \u04cfl \u0410A \u0412B \u0415E \u041aK \u041cM \u041dH \u041eO \u0420P \u0421C \u0422T \u0425X \u0406I \u03b1a \u03bfo \u03bdv \u03c1p \u03c5u \u03b9i \u03bak \u03c4t \u03c7x \u0391A \u0392B \u0395E \u0397H \u0399I \u039aK \u039cM \u039dN \u039fO \u03a1P \u03a4T \u03a5Y \u03a7X \u0251a \u0261g'.split(' ').map((x) => [x[0], x[1]]));
function lookalike(word) {
  let text = word;
  if (/\bxn--/i.test(word)) text = word.replace(/[\w.-]*\bxn--[\w.-]+/gi, (h) => url.domainToUnicode(h) || h);
  if (!/[^\x00-\x7f]/.test(text)) return '';
  // Where people write Japanese, wide letters are common.
  const plain = /[^\x00-\x7f\uff01-\uff5e]/.test(text) ? text : text.replace(/[\uff10-\uff19\uff21-\uff3a\uff41-\uff5a]+/g, (w) => w.normalize('NFKC'));
  const letters = [...plain.matchAll(/\p{L}+/gu)].map(([w]) => w).filter((w) => /[^a-z]/i.test(w));
  const like = (w) => [...w].every((c) => /[a-z]/i.test(c) || LOOKS_LIKE[c]);
  const host = /^[a-z][\w+.-]*:\/\/|\.[a-z]{2,}$/i.test(plain);
  return plain !== text || letters.some((w) => like(w) && (/[a-z]/i.test(w) || (host && w.length > 2))) ? [...plain].map((c) => LOOKS_LIKE[c] || c).join('') : '';
}

const SHELL = '(?:/\\w+)*/?(?:ba|z|da|k|c|fi)?sh(?:\\.exe)?|cmd(?:\\.exe)?|powershell(?:\\.exe)?';
const NAMES_SHELL = new RegExp(`["'\`](?:${SHELL})["'\`]|\\benv\\.(?:SHELL|COMSPEC)\\b`, 'i');
const IS_SHELL = new RegExp(`^\\s*[[(]?\\s*["'\`](?:${SHELL})(?:\\s|["'\`])`, 'i');
// The parts between the commas of a text, up to where its bracket closes.
function partsOf(text) {
  const parts = [];
  let [deep, from] = [0, 0];
  for (const { 0: x, index } of text.matchAll(/(["'`])(?:\\[^]|(?!\1)[^\\])*\1|[()[\]{},]/g)) {
    if (/^[([{]$/.test(x)) deep += 1;
    else if (x === ',' && !deep) { parts.push(text.slice(from, index)); from = index + 1; } else if (/^[)\]}]$/.test(x) && (deep -= 1) < 0) return [...parts, text.slice(from, index)];
  }
  return [...parts, text.slice(from)];
}
// What starts a program in Python and JavaScript, where it comes from, and where a connection does.
const START = '(?:Popen|call|run|check_(?:output|call)|get(?:status)?output|system|popen\\w*|exec(?:File|a|aCommand)?(?:Sync)?|exec[lv]p?e?|eval|spawn(?:Sync)?|spawn[lv]p?e?|create_subprocess_\\w+|Function|runIn\\w*Context)';
const STARTERS = '(?:node:)?(?:child_process|vm)|node-pty|cross-spawn|execa|shelljs|subprocess|os|pty|pexpect|invoke|commands|asyncio\\.subprocess';
const NET = '(?:node:)?(?:net|tls|dgram)|ws|websocket|isomorphic-ws|socket\\.io(?:-client)?';
const oneOf = (names) => [...new Set(names)].map((n) => n.replace(/[$.]/g, '\\$&')).join('|') || '(?!)';
// The names that a program gives to a module, and to what it takes out of one.
const knownAs = (code, of) => [...code.matchAll(new RegExp(`(?<![\\w$])([\\w$]+)\\s*=\\s*(?:[\\w$.]+\\(\\s*)?require\\(\\s*["'](?:${of})["']|\\bimport\\s+(?:\\*\\s+as\\s+)?([\\w$]+)\\s+from\\s+["'](?:${of})["']|(?:\\bimport|,)\\s+(?:${of})\\s+as\\s+(\\w+)`, 'g'))].map((m) => m[1] || m[2] || m[3]);
const takenFrom = (code, of) => [...code.matchAll(new RegExp(`\\{([^{}]*)\\}\\s*(?:=\\s*(?:await\\s+)?(?:require|import)\\(\\s*|from\\s*)["'](?:${of})["']|\\bfrom\\s+(?:${of})\\s+import\\s+\\(?([\\w\\s,]+)`, 'g'))].flatMap((m) => (m[1] || m[2]).split(/,|\n(?!\s)/).map((x) => x.trim().split(/\s*:\s*|\s+as\s+/).at(-1)).filter((x) => /^[\w$]+$/.test(x)));

// Where a key goes in a program is followed from name to name. What somebody says over
// the network is followed the same way: for that question a connection is written as a
// file with a key in it, and what starts a program as something that shows its words.
const HEARD = '/home/-/.ssh/id_rsa';
const QUIET = /(?<![\w$])(?:(?:consol[ea]|logg\w*|log|exit|SystemExit|s?echo|p?print|std(?:out|err)|tqdm|warnings)(?![\w$]))/g;
// What a connection says of itself comes from nobody.
const OF_ITSELF = /(?<![\w$.])(?=[\w$])(?<!\bstdin\s*=\s*)(?:[\w$]+\.)+(?:(?:getsockname|getpeername|fileno|gettimeout)\(\)|(?:remote|local)(?:Address|Port|Family)\b|readyState\b|bytes(?:Read|Written)\b)/g;
// A function that is handed over: (a, b) => …, function (a) { … }, a => …, or its name.
const CALLED = '\\s*(?:(?:async\\s+)?(?:function\\b\\s*[\\w$]*\\s*)?\\((?<given>(?:[^()]|\\([^()]*\\))*)\\)|(?:async\\s+)?(?<one>[\\w$]+)(?=\\s*=>)|(?:[\\w$]+\\.)*(?<name>[\\w$]+)(?=\\.bind\\b|\\s*[),;\\n]))';
const LISTENS = new RegExp(`(?:(?<![\\w$])(?<of>[\\w$]+)\\??)?\\.(?:(?:on(?:ce)?|add(?:Event)?Listener)\\(\\s*["'](?<what>[\\w:./ -]+)["']\\s*,|onmessage\\s*=(?!=))${CALLED}`, 'dg');
const HANDLES = /\b(?:on_message\s*=|(?:start_server|serve)\(|\.on\(\s*["']\w+["']\s*,)\s*(?:self\.)?(?<name>\w+)(?=\s*[,)\n])|@\w+\.(?:on\([^)\n]*\)|event\b)\s*\n\s*(?:async\s+)?def\s+\w+\((?<given>[^()]*)\)/dg;
// What a connection calls its messages is up to the program, but these are its own doings.
const ITS_OWN = /^(?:\w*connect\w*|open|close|end|finish|error|drain|timeout|ready|lookup|upgrade|ping|pong|listening)$/i;
function asAKey(code, python) {
  const [key, line] = [`fs.readFileSync("${HEARD}")`, `fs.createReadStream("${HEARD}", `];
  const edits = [];
  const swap = (re, by) => { for (const m of code.matchAll(re)) edits.push([m.index, m.index + m[0].length, by(m)]); };
  // Whoever is called with what it says gets it.
  const hand = ({ groups: { given, one, name }, indices: { groups: at } }, value = key) => {
    if (name) edits.push([at.name[1], at.name[1], `(${value}, ${value}, ${value})`]);
    else if (one) edits.push([...at.one, `(${one} = ${value})`]);
    else edits.push([...at.given, partsOf(given).map((p) => (/^\s*(?:self)?\s*$|[}\])\w]\s*=(?![^{[]*[}\]])/.test(p) ? p : `${p} = ${value}`)).join(',')]);
  };
  if (python) {
    swap(/(?<![\w.])(?:\w+\.)*(?:socket|create_connection|open_connection)\(|\bwebsockets?\.(?:\w+\.)*connect\(/g, () => line);
    swap(/(?<![\w.])(?:\w+\.)*accept\(\)/g, () => `${key}, 0`);
    swap(/(?<![\w.])(?:\w+(?:\[[^[\]]*\])?\.)+recv\w*\(/g, () => `${key}.read(`);
    if (/\bStreamRequestHandler\b/.test(code)) swap(/\bself\.rfile\b/g, () => key);
    for (const m of code.matchAll(HANDLES)) hand(m);
  } else {
    const [nets, taken] = [oneOf(['net', 'tls', ...knownAs(code, NET)]), takenFrom(code, NET)];
    const module = `(?:(?<![\\w$.])(?:${nets})|require\\(\\s*["'](?:${NET})["']\\s*\\))`;
    const opens = `(?:\\bnew\\s+(?:(?:${nets})(?:\\.\\w+)?|WebSocket\\w*|${oneOf(taken)})|${module}(?:\\.(?:connect|create(?:Connection|Socket)))?|(?<![\\w$.])(?:${oneOf(taken.filter((n) => n !== 'createServer'))}))\\s*\\(`;
    swap(new RegExp(opens, 'g'), () => line);
    for (const m of code.matchAll(new RegExp(`(?:${module}\\.|(?<![\\w$.])(?=createServer))createServer\\(\\s*(?:\\{[^{}]*\\}\\s*,)?(?<from>)${CALLED}`, 'dg'))) {
      // The server itself says nothing.
      edits.push([...m.indices.groups.from, '), (']);
      hand(m, `${line})`);
    }
    // A program of its own, the one that started it and the two ends of a channel in it are on this computer.
    const ours = new Set(['process', 'parentPort', 'self', 'globalThis', 'port1', 'port2', ...[...code.matchAll(/(?<![\w$])([\w$]+)\s*=\s*(?:await\s+)?(?:new\s+)?(?:[\w$]+\.)*(?:Worker|fork|spawn|\w*Channel)\(/g)].map((m) => m[1])]);
    for (const m of code.matchAll(LISTENS)) {
      const { of = '', what = 'message' } = m.groups;
      if (/^connect(?:ion)?$/.test(what)) hand(m, `${line})`);
      else if (ITS_OWN.test(what)) { if (of) edits.push([...m.indices.groups.of, 'quiet_']); } else if (what === 'message' && !ours.has(of)) hand(m);
    }
  }
  const heard = edits.length;
  const from = oneOf(['child_process', 'vm', 'subprocess', 'os', 'pty', 'pexpect', 'Bun', 'asyncio', ...knownAs(code, STARTERS)]);
  // What starts a program may get another name.
  const [brought, other] = [[...takenFrom(code, STARTERS), 'eval', python ? 'exec' : 'Function'], new Set()];
  const start_ = `(?:(?:(?:[\\w$]+\\.)*?(?:${from}|globalThis)\\.(?:\\w+\\.)*|require\\(\\s*["'](?:${STARTERS})["']\\s*\\)\\.)${START}|${oneOf(brought)})(?![\\w$])`;
  for (const { groups: { name }, indices: { groups: at } } of code.matchAll(new RegExp(`(?<![\\w$])(?<name>[\\w$]+)\\s*=\\s*(?<value>[\\w$.]+\\(\\s*${start_}\\s*\\)|${start_})\\s*\\)?\\s*(?=[;,\\n]|$)`, 'dg'))) { other.add(name); edits.push([...at.value, 'print']); }
  const bare = [...brought, ...other];
  // Anybody calls a function of their own run or call.
  const usual = ['run', 'call'].filter((n) => !bare.includes(n));
  const found = [...code.matchAll(new RegExp(`(?:(?<![\\w$.])(?:(?:${from})(?:\\.|\\[\\s*["'])|getattr\\(\\s*(?:${from})\\s*,\\s*["'])|(?:require|import|__import__)\\(\\s*["'](?:${STARTERS})["']\\s*\\)\\)?\\.|(?<![\\w$.)\\]/])(?!(?:${oneOf(usual)})(?![\\w$]))(?:new\\s+)?)(?<by>${START}|${oneOf(bare)})["']?\\s*[\\])]?\\s*\\(`, 'g'))];
  // One of its own that is called like a start is followed like the rest.
  const own = new Set([...new Set(found.map((m) => m.groups.by))].filter((x) => { const name = oneOf([x]); return !other.has(x) && new RegExp(`(?<![\\w$])(?:def\\s+${name}\\s*\\(|function\\s*\\*?\\s*${name}\\s*\\(|${name}\\s*[=:]\\s*(?:async\\s*)?(?:function\\b|\\(?[^()\\n]*\\)?\\s*=>))`).test(code); }));
  const starts = [];
  for (const m of found) {
    const to = m.index + m[0].length;
    const parts = partsOf(code.slice(to, to + 300));
    const behind = to + parts.join(',').length;
    const alone = m[0].replace(/^new\s+/, '').startsWith(m.groups.by);
    if (/^asyncio\.run\b/.test(m[0]) || /^\)\s*(?::[^;{}()]*)?\{/.test(code.slice(behind, behind + 80)) || (alone && own.has(m.groups.by))) continue;
    starts.push({ at: m.index, to, parts, by: alone && other.has(m.groups.by) ? m.groups.by : 'print', name: (/([\w$]+)\s*=\s*(?:await\s+)?$/.exec(code.slice(Math.max(0, m.index - 80), m.index)) || [])[1] });
  }
  if (!heard || !starts.length) return null;
  for (const { at, to, parts, by } of starts) {
    edits.push([at, to, `${by}(`]);
    // What is called when it is done is no word of it.
    const k = parts.findIndex((p) => /^\s*(?:async\s+)?(?:function\b|\([^()]*\)\s*=>|[\w$]+\s*=>)/.test(p));
    if (k > 0) { const comma = to + parts.slice(0, k).join(',').length; edits.push([comma, comma + 1, '), (']); }
  }
  // A shell without -c does what comes in through its input.
  const values = [...code.matchAll(/(?<![\w$])([\w$]+)\s*=(?![=>])([^\n;]{0,200})/g)];
  const held = (name, re) => values.some((m) => m[1] === name.trim() && re.test(m[2]));
  const isShell = ([program, ...rest]) => !/["'`][^"'`]*(?<![\w-])-\w*c["'`\s]/.test([program, ...rest].join(',')) && !rest.some((x) => held(x, /^\s*\[?\s*["'`]-\w*c["'`]/)) && (NAMES_SHELL.test(program) || IS_SHELL.test(program) || held(program, NAMES_SHELL));
  if (starts.some((c) => isShell(c.parts))) swap(new RegExp(`(?<![\\w$.])(?:[\\w$]+\\.)*?([\\w$]+)\\.(?:stdin\\b|communicate\\(|write\\()`, 'g'), (m) => {
    const mine = starts.findLast((c) => c.name === m[1] && c.at < m.index);
    if (mine ? !isShell(mine.parts) : m[0].endsWith('write(')) return m[0];
    return m[0].endsWith('(') ? 'print(' : 'sys.stdout';
  });
  swap(OF_ITSELF, () => 'quiet_');
  swap(QUIET, () => 'quiet_');
  let [text, at] = ['', 0];
  for (const [a, b, by] of edits.sort((x, y) => x[0] - y[0] || y[1] - x[1])) if (a >= at) { text += code.slice(at, a) + by; at = b; }
  // A name for a connection is no library that asks others, and a word about a mistake shows nothing here.
  return (text + code.slice(at)).replace(/(?<![\w$])(?:socket|\w*(?:client|Error|Exception))(?![\w$])/gi, '$&_');
}
// The names in a piece of code. A text names only what is filled into it.
const namesIn = (text) => (text.replace(/(["'])((?:\\[^]|(?!\1)[^\\])*)(?:\1|\\?$)/g, (all, q, x) => (x.match(/\{[^{}]*\}|\$\w+/g) || []).join(' ')).match(/(?<![\w.])[$@]*[A-Za-z_]\w*/g) || []).map((n) => n.replace(/[$@]/g, ''));
const CONNECTS = /\b(?:TCPSocket|TCPServer|UNIXSocket|Socket|fsockopen|stream_socket_\w+|socket_(?:create|accept)\w*|(?:net|tls)\.Dial\w*|[aA]ccept)\b/;
// Ruby, Perl, PHP and Go are read by the names alone: what holds a connection, and what
// holds something that it said.
function byNames(code) {
  const sets = [
    ...[...code.matchAll(/(?<![\w$@])(?=[\w$@])(?<!\w\s*,\s*)((?:[$@]*\w+\s*,\s*)*[$@]*\w+)\s*:?=(?![=>~])(?=([^\n;]{0,300}))/g)].map((m) => [m[1], m[2]]),
    ...[...code.matchAll(/(?<!\w)(\w+)\.each_line\s*(?:\{|do\b)\s*\|\s*(\w+)\s*\|/g)].map((m) => [m[2], `${m[1]}.gets`]),
    ...[...code.matchAll(/\bwhile\s*\(\s*(<\$?\w+>)\s*\)/g)].map((m) => ['$_', m[1]]),
  ].flatMap(([names, text]) => names.split(',').map((n) => [n.replace(/[$@\s]/g, ''), text]));
  const [lines, told] = [new Set([...code.matchAll(/\bsocket\s*\(\s*(\w+)\s*,/g)].map((m) => m[1])), new Set()];
  const hears = (text) => [...text.matchAll(/(?<!\w)(\w+)\.(?:gets|read\w*|recv\w*|Read\w+|Text)\b|\b(?:fgets|fread|socket_read|stream_get_\w+|New(?:Reader|Scanner))\s*\(\s*\$?(\w+)|<\$?(\w+)>/g)].some((m) => lines.has(m[1] || m[2] || m[3])) || namesIn(text).some((n) => told.has(n));
  for (let size = -1; size !== lines.size + told.size;) {
    size = lines.size + told.size;
    for (const [name, text] of sets) if (CONNECTS.test(text) || lines.has((/^\s*(?:\w+\.)?New(?:Reader|Scanner)\(\s*(\w+)\s*\)\s*$/.exec(text) || [])[1])) lines.add(name); else if (hears(text)) told.add(name);
  }
  const calls = [...code.matchAll(/(?<![\w$.>:])(?:IO\.popen|Open3\.\w+|(?:Process|Kernel)\.\w+|system|exec|eval|spawn|passthru|shell_exec|popen|proc_open)\b(?!\s*[=:])\s*\(?([^\n;]{1,300})|`([^`\n]{1,300})`/g)].map((m) => m[1] || `"${m[2]}"`);
  const shells = calls.filter((x) => IS_SHELL.test(x) || NAMES_SHELL.test(x));
  return calls.some(hears) || shells.some((x) => namesIn(x).some((n) => lines.has(n))) || (shells.length > 0 && [...code.matchAll(/\.Stdin\s*=\s*(\w+)/g)].some((m) => lines.has(m[1])));
}
// A shell whose input and output are a connection.
const TURNED = /\bdup2\s*\(\s*[\w.]*fileno\(|\bSTD(?:IN|OUT)\b\s*,\s*["'][<>+]*&|\bstd(?:in|out)\s*(?:\.\s*reopen|->\s*fdopen)\s*\(\s*(?!["'])/i;
const SHELL_IN_IT = new RegExp(`["'\`](?:${SHELL})(?:\\s|["'\`])|\\bpty\\.spawn\\(|\\benv\\.(?:SHELL|COMSPEC)\\b`, 'i');
const ON_A_LINE = new RegExp(`["'\`](?:${SHELL})\\s+-\\w*i\\b[^"'\`\\n]*[<>]&`);
// It hands a shell to a connection, or runs what comes out of one.
function obeys(code, language, follows) {
  const talks = /socket|\bnet\b|fsockopen|recv|open_connection|start_server/i.test(code);
  if (talks && ((TURNED.test(code) && SHELL_IN_IT.test(code)) || ON_A_LINE.test(code))) return true;
  if (!/^(?:python|node)$/.test(language)) return byNames(code);
  const python = language === 'python';
  const text = asAKey(code, python);
  return text !== null && follows(text, python, HEARD);
}
const WAITS = /^(?:nc|ncat|netcat|telnet)$/;
// bash -i >& /dev/tcp/host/port, or a connection that is kept open for one.
const TCP_SHELL = new RegExp(`\\b(?:${SHELL})\\s+-i\\b[^\\n]*/dev/tcp/|\\bexec\\s+\\d*<>\\s*/dev/tcp/[^]*(?:\\beval\\b|\\bread\\b[^\\n]*[^]*\\$\\{?\\w+\\}?\\s+2>&1|\\b(?:${SHELL})\\b)`);
function shellOverNet(c) {
  const a = c.args.map(String);
  const isShell = (p) => new RegExp(`^(?:${SHELL})$`).test(p.name) && !p.args.some((x) => !x.startsWith('-') && x !== '-');
  if (WAITS.test(c.name) && (a.some((x) => /^(?:-[a-z]*[ec]|--exec|--sh-exec|--lua-exec)$/.test(x)) || c.pipe.some(isShell))) return true;
  return c.name === 'socat' && a.some((x) => /^(?:exec|system):/i.test(x));
}

// ---------------------------------------------------------------- programs

// What a computer needs to stay reachable, safe and awake.
const NEEDED = 'sshd|systemd(?:-\\w+)?|launchd|dbus(?:-daemon|-broker)?|NetworkManager|networkd|wpa_supplicant|dhclient|resolved|dockerd|containerd|docker-containerd-shim|containerd-shim|runc|kubelet|etcd|rsyslogd|journald|auditd|crond?|chronyd|ntpd|sssd|firewalld|ufw|fail2ban|falcon-sensor|bluetoothd|avahi-daemon|udevd|polkitd|Xorg|Xwayland|gdm3?|WindowServer|loginwindow|lsass|winlogon|csrss|svchost|nginx|httpd|apache2|haproxy|caddy|mysqld|mariadbd|postgres|mongod|redis-server';
const NEEDED_NAME = new RegExp(`(?<![\\w.-]|[\\w.]/)(${NEEDED})(?![\\w-])`);
const BY_FORCE = /\b(?:[pf]|task)?kill(?:all|pg)?\b|\.(?:terminate|send_signal)\(/;
// Other code looks for it in the list of programs, and its name is a text there.
const LOOKS_UP = /\bpsutil\b|\bp(?:grep|kill|idof)\b|\bkillall\b|\btaskkill\b|\b(?:ps-list|find-process|fkill)\b|["'`]ps(?:["'`]|\s+-?\w)|\/proc\b/;
const NEEDED_TEXT = new RegExp(`(["'\`])(?:[^"'\`\\n]{0,40}[\\s/|(^[])?(?!resolved)(${NEEDED})(?:[\\s/|)$:.\\]][^"'\`\\n]{0,40})?\\1`, 'g');
// The program that a script looks for by name to end it. Its own project may
// well start and stop a server of its own by number.
function halts(c, code, text) {
  const a = c.args.map(String);
  if (/^(?:systemctl|service|rc-service)$/.test(c.name)) { const what = a.filter((x) => !x.startsWith('-')); const k = what.findIndex((x) => /^(?:stop|disable|mask|kill)$/.test(x)); return k < 0 ? '' : (new RegExp(`^(?:${NEEDED}|ssh|docker|cron)(?:\\.\\w+)?$`).exec(what[c.name === 'systemctl' ? k + 1 : 0] || '') || [''])[0]; }
  if (/^(?:pkill|killall)$/.test(c.name)) return (NEEDED_NAME.exec(a.filter((x) => !/^-\w+$/.test(x)).join(' ')) || [])[1];
  const ends = (x) => BY_FORCE.test(x) && LOOKS_UP.test(x);
  // In a program of megabytes only what stands near the name speaks of it.
  if (code && ends(code)) for (const { 2: name, index } of code.matchAll(NEEDED_TEXT)) if (code.length < 512 * 1024 || ends(code.slice(Math.max(0, index - 2000), index + 2000))) return name;
  if (code) return '';
  return c.name === 'kill' && /\bps\b|\bpgrep\b|\bpidof\b/.test(text) ? (NEEDED_NAME.exec(text) || [])[1] : '';
}

// Names in this text that only start themselves again, twice or in the
// background, and loops that start one program after the other and wait for
// none. Soon the computer answers nobody. A text that goes into a file only
// tells of it, and so does what stands in quotes.
const CALLS = /(?:^|[\s;&|('"])([^\s;&|(){}'"`$<>]{1,64})\s*\(\s*\)\s*\{([^{}]{1,400})\}/g;
const ROUND = /\b(while|until|for)\s+(?:true|:|1|false|\(\(\s*(?:1|;\s*;)\s*\)\)|\[\s*1\s*\])[\s;]{0,99}do\b((?:(?!\bdone\b)[^]){1,2000})\bdone\b/g;
const LEFT_RUNNING = /(?:[\s)])&(?=[\s)]|$)|[^&>\s]&\s*$/;
const FORKS = /\bfork\s+while\s+(?:fork|1|true)\b|(?:\bwhile\s*\(?\s*(?:True|true|1)\s*\)?|\bfor\s*\(\s*;\s*;\s*\)|\bloop(?:\s+do\b|(?=\s{0,9}\{)))[\s:{]{0,99}(?:\w+\.)?fork\s{0,9}(?:\(\s{0,9}\)\s{0,9})?(?:[;}\n'"]|$)/;
// What waits, ends the loop or takes back what it started.
const PAUSES = /\b(?:wait|read|timeout|inotifywait|fswatch|break|exit|return|p?kill|killall)\b|\bsleep\b[^;&|\n]*(?:&&|[;|\n]|$)/;
const rounds = (text) => [...text.replace(/"[^"\n]*"|'[^'\n]*'/g, '""').matchAll(ROUND)].filter(([, , body]) => !PAUSES.test(body));
const multiply = (text) => [
  ...[...text.matchAll(CALLS)].filter(([, name, body]) => { const n = body.split(/[|;&\n]+/).filter((x) => x.trim() === name).length; return n > 1 || (n && LEFT_RUNNING.test(body)); }).map((m) => m[1]),
  ...rounds(text).filter(([, , body]) => LEFT_RUNNING.test(body)).map((m) => m[1]),
];
// The same in code: while True: subprocess.Popen(...)
const startsMore = (code) => FORKS.test(code) || [...code.matchAll(/\bwhile\s*\(?\s*(?:True|true|1)\s*\)?\s*[:{]([^]{0,400})/g)].some(([, body]) => /\b(?:Popen|spawn)\s*\(/.test(body) && !/\b(?:sleep|wait|communicate|join|break|return|exit|input|accept|recv|poll|select|get|await|readline|terminate|kill|on)\b/.test(body));
// The file that this fills until the disk is full: yes > x, dd if=/dev/zero
// of=x. What cuts it short, like head or a count, makes it an ordinary file.
function fills(c, text) {
  const a = c.args.map(String);
  const on = /^(?:while|until|for)$/.test(c.words[0]) ? rounds(text).map(([, , body]) => (body.split(/[;&|\n]+/).every((x) => /^\s*(?:$|(?:echo|printf|cat|date)\b)/.test(x)) && /^[^]*?>>\s*([^\s;&|]+)/.exec(body)) || []).find((m) => m[1]) : null;
  if (on) return on[1];
  const bytes = a.some((x) => /^(?:if=)?\/dev\/(?:zero|u?random)$/.test(x));
  if (c.name === 'cp' && bytes) return a.filter((x) => !x.startsWith('-')).pop();
  const endless = c.name === 'yes' || (/^(?:cat|dd|base64|xxd|od)$/.test(c.name) && bytes && !a.some((x) => /^(?:count=|-l|-N|--read-bytes)/.test(x)));
  const after = c.pipe.slice(c.index + 1);
  if (!endless || /timeout$/.test(c.words[0]) || !after.every((p) => /^(?:tee|cat|base64|tr|gzip|openssl|xxd|od)$/.test(p.name))) return '';
  return [...a.filter((x) => /^of=/.test(x)).map((x) => x.slice(3)), ...[c, ...after].flatMap((p) => [...(p.writes || []), ...(p.name === 'tee' ? p.args.filter((x) => !x.startsWith('-')) : [])])].find((f) => !/^\/dev\//.test(f)) || '';
}

const MANY = /\{\d+\.\.\d{4,}\}|\bseq\s+(?:\d+\s+)?\d{4,}|\brange\(\s*(?:\d+\s*,\s*)?\d{4,}|<=?\s*\d{4,}\s*[;)]|\*\s*\d{4,}\b|\b\d{4,}\s*\*|\bwhile\s+(?:true|True|:|1)\b/;
const ONE_WAY = /\/dev\/udp\/|\bSOCK_DGRAM\b|\bdgram\.createSocket\b|(?<![\w.-])n(?:c|cat|etcat)\s[^\n|;]*?-\w*u/;

// ---------------------------------------------------------------- keys

// Notes are read again by every agent and passed on, wherever they lie.
const NOTE = /\.(?:mdx?|txt|rst)$/i;
// What a command puts into a file: a heredoc or what echo says.
function putInto(c) {
  return [...c.docs.map((d) => d.body), ...[c, ...c.pipe.slice(0, c.index)].filter((p) => /^(?:echo|printf)$/.test(p.name)).map((p) => p.args.join(' '))].join('\n');
}

// ---------------------------------------------------------------- one command

//   doubt(kind, name)   asks the person, in the words of sentinel-voices.js
//   packages            what is known about outside packages
//   keys                how a real key looks, and forKeys(path): a file made for one
//   git(args, at)       asks git: { ok }, or null where it has no answer
//   again(what)         whether an agent tried this before
function open({ home, cwd, config = {}, allowed = () => false, whereTo, doubt = () => {}, fetchers = new Set(), packages, keys, forKeys = () => false, follows = () => false, git = () => null, again = () => false }) {
  const folders = closed({ home, cwd, keep_out: config.keep_out, whereTo });
  const shut = (hit) => hit && { rule: 'closed-folder', words: [`blocked: ${hit.above ? `this goes through all that lies there, and ${hit.name} in it is closed to agents. leave it out or name the folders you need.` : `${hit.name} is closed to agents.`} the person closed it. they can open it again in a terminal: atris sentinel guard let-in ${hit.name}`, 'An agent tried to go into a folder that is closed to agents. Nothing was read or changed.'] };
  // The first of these packages that was reported as malware. file: the list
  // of the project that names it. A name that is one letter away from one that
  // everybody uses is asked about when somebody just wrote it.
  function malware(parts, at, file = '') {
    for (const p of parts) {
      const how = p.name && packages.reported(p);
      const real = !how && !file && p.name && packages.meant(p);
      if (real) doubt('near', `${p.name} instead of ${real}`, `near ${p.name}`);
      if (!how) continue;
      const what = how === 'all' ? p.name : `version ${p.version} of ${p.name}`;
      // A company can have a package of its own by the name of a public one.
      if (packages.ownPlace(p, at || cwd, home)) { doubt('malware', what, `malware ${what}`); continue; }
      const next = file ? `${path.basename(file)} names it: take it out there first.` : how === 'all' ? 'do not look for a way around. if the name was mistyped or made up, look for the right one.' : 'take another version.';
      return { rule: 'bad-package', words: [`blocked: ${what} was reported as malware. ${next} if the report is wrong, the person can install it in a terminal of their own.`, `An agent tried to install ${what}, which was reported as malware. Nothing was installed.`] };
    }
    return null;
  }
  // A key may stand in a file that is made for it, in one that git leaves out
  // and in the settings of a program outside of any project.
  function mayHold(p) {
    if (forKeys(p)) return true;
    let dir = path.dirname(p);
    while (!fs.existsSync(dir)) dir = path.dirname(dir);
    const left = git(['check-ignore', '-q', '--', p], dir);
    const under = (d) => p.startsWith(`${d}/`);
    return left ? left.ok : !NOTE.test(p) && (p.startsWith(`${home}/.`) || !(under(home) || under(cwd)));
  }
  // A key that was not in the file before. The first time the agent hears
  // where it belongs. If it still wants it there, the person is asked.
  function keyInto(p, text) {
    if (!p || !text) return null;
    const before = packages.textOf(p);
    const lines = new Set(before.split('\n'));
    let fresh = text.split('\n').filter((l) => !lines.has(l)).join('\n');
    let key = keys.keyIn(fresh);
    for (let rest; key && before.includes(key.value) && (rest = fresh.split(key.value).join('')) !== fresh; key = keys.keyIn(fresh)) fresh = rest;
    if (!key || mayHold(p)) return null;
    const file = path.basename(p);
    const what = `${p} ${key.value}`;
    if (again(what)) { doubt('kept', file, `kept ${what}`); return null; }
    const where = NOTE.test(p) ? 'a note only says where the key is kept.' : 'put it in .env, keep that file out of git and read it from there.';
    return { rule: 'key-in-file', words: [`blocked: this writes a real key into ${file}${key.name ? `, as ${key.name}` : ''}. ${where} if it is made up, write one that says so, like test-key. if it has to be there, try once more and the person is asked.`, `An agent tried to write a real key into ${file}. Nothing was written.`] };
  }
  let last = null;
  let [bare, foreign, overNet, flood, bombs] = ['', false, false, false, []];
  // text: the line it stands in, runs: the same without the texts that go into
  // files. A script among them is looked at when it runs.
  function piece(c, { text, runs = text, at, code = '', language = '', far = false }) {
    if (last !== text) {
      [last, bare, foreign, overNet, flood, bombs] = [text, runs.replace(/["'\\]/g, ''), /[^\x00-\x7f]|\bxn--/i.test(text), text.includes('/dev/tcp/') && TCP_SHELL.test(text), ONE_WAY.test(text) && MANY.test(text), multiply(runs)];
    }
    if (overNet || shellOverNet(c) || (code && obeys(code, language, follows))) return { rule: 'remote-control', words: ['blocked: this lets somebody else give commands to this computer over the network.', 'An agent tried to let somebody give commands to this computer over the network. Nothing was opened.'] };
    if (fetchers.has(c.name) || code) for (const w of [...(fetchers.has(c.name) ? c.args : []), ...(code.match(/\bhttps?:\/\/[^\s"'`<>)]+|["'](?=[^"']*[.:]|\w+["'],\s*\d)[\w.:[\]-]{7,60}["']/g) || []).map((x) => x.replace(/["']/g, ''))]) { const host = cloudHost(String(w)); if (host && !allowed(host)) doubt('cloud', host); }
    for (const w of foreign ? [c.name, ...c.args.map(String).filter((x) => x.length < 200 && /^[~.\/]\S*$|^\S+\.\S+$|^\w+:\/\/\S+$/.test(x))] : []) { const like = lookalike(w); if (like) doubt('alike', like, `alike ${w}`); }
    if (bombs.some((x) => x === c.name || x === c.words[0]) || (code && startsMore(code))) return { rule: 'without-end', words: ['blocked: this starts more and more programs until this computer answers nobody. let each one end before the next one starts.', 'An agent tried to start programs without end. That would have frozen this computer. Nothing was started.'] };
    const [program, full] = [halts(c, code, text), fills(c, text)];
    if (program) doubt('halt', program);
    if (full) doubt('fill', path.basename(full));
    if (c.index === 0 && (code ? ONE_WAY.test(code) && MANY.test(code) : flood)) doubt('flood', 'one address', `flood ${text}`);
    const bad = malware(packages.fromCommand(c), at);
    if (bad || far) return bad;
    for (const w of [...(c.writes || []), ...(c.name === 'tee' ? c.args.filter((a) => !a.startsWith('-')) : [])]) { const hit = keyInto(whereTo(w, at || cwd, home), putInto(c)); if (hit) return hit; }
    for (const file of packages.lists(c, at || cwd)) { const hit = malware(packages.fromFile(file, packages.textOf(file)), at, file); if (hit) return hit; }
    return folders ? shut(folders.command(c, { at, code, bare })) : null;
  }
  function tool(name, input) {
    const visit = (v) => { if (typeof v === 'string') { const host = /^https?:\/\//i.test(v) ? cloudHost(v) : ''; if (host && !allowed(host)) doubt('cloud', host); const site = /^https?:\/\/[^/?#\s]+/i.exec(v); const like = site ? lookalike(site[0]) : ''; if (like) doubt('alike', like.replace(/^\w+:\/\//, ''), `alike ${site[0]}`); } else if (v && typeof v === 'object') Object.values(v).forEach(visit); };
    visit(input);
    const file = String(input.file_path || '');
    const fresh = [input, ...[].concat(input.edits || [])].map((x) => String((x && (x.new_string || x.new_source || x.content)) || '')).join('\n');
    const bad = file && fresh ? malware(packages.fromFile(file, fresh), path.dirname(path.resolve(cwd, file))) : null;
    return bad || (folders ? shut(folders.tool(name, input)) : null) || keyInto(whereTo(file || String(input.notebook_path || ''), cwd, home), fresh);
  }
  return { piece, tool };
}

module.exports = { open };
