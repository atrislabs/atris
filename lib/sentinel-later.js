'use strict';

// What runs later. Some files are obeyed without anybody typing them again: a
// script, what a shell reads when it opens, the jobs of a server that builds a
// project, the hooks and tasks in somebody's settings, a timer. The guard
// judges the commands in them as if they were typed.
//
//   commandsIn(file, text, steps)   the commands, or null for any other file.
//                                   steps() takes a text for a shell apart
//
// It is copied beside the guard, so it stands alone.

const SHELL = /\.(?:sh|bash|zsh|command|mk)$|(?:^|\/)(?:[Mm]akefile|GNUmakefile|Rakefile|[Jj]ustfile|Procfile|\.(?:bashrc|bash_(?:profile|login|logout|aliases)|profile|z(?:shrc|profile|shenv|login|logout)|kshrc|envrc|xprofile|xinitrc)|config\.fish)$|\/(?:\.git\/hooks|\.husky)\/|^\/etc\/(?:profile(?:\.d\/.*)?|bash\.bashrc|rc\.local)$/;
const OPENING = /(?:^|\/)\.(?:bashrc|bash_(?:profile|login)|profile|z(?:shrc|profile|shenv|login)|kshrc|envrc|xprofile)$/;
// Names for everything that is started later, and the file that Gemini and
// Qwen read them from.
const NAMES = /^\/etc\/environment$|\/environment\.d\/[^/]+\.conf$|(?:^|\/)\.pam_environment$/;
const DOTENV = /(?:^|\/)\.env$/;
const TELLS = /^(?:HOME|XDG_CONFIG_HOME|(?:CLAUDE|CODEX|GEMINI|COPILOT|OPENCODE|QWEN)_\w+)$/;
// They take from it only what is not set yet, and a home folder always is.
const TELLS_DOTENV = /^(?:GEMINI|QWEN)_\w+$/;
const CODE = /\.(?:py|js|mjs|cjs|ts|rb|pl|php|ps1)$/i;
const JOBS = /\/\.github\/(?:workflows|actions)\/.*\.ya?ml$|\/\.circleci\/.*\.ya?ml$|(?:^|\/)(?:\.gitlab-ci|\.travis|\.drone|azure-pipelines|bitbucket-pipelines|cloudbuild|buildspec|action|Taskfile|\.pre-commit-config|(?:docker-)?compose[\w.-]*)\.ya?ml$/;
const IMAGE = /(?:^|\/)(?:(?:Docker|Container)file(?:\.[\w.-]+)?|[\w.-]+\.[Dd]ockerfile)$/;
const SETTINGS = /\/\.(?:claude|gemini|qwen|cursor|copilot|codex|vscode|devcontainer|zed)\/[\w.-]+\.(?:jsonc?|toml)$|(?:^|\/)(?:\.?mcp|\.?devcontainer|opencode|package|composer|claude_desktop_config|nodemon|lefthook)\.jsonc?$/;
const TIMER = /^\/etc\/cron\.d\/|^\/etc\/crontab$|^\/var\/spool\/cron\/|(?:^|\/)crontab(?:\.txt)?$/;
const SERVICE = /\.(?:service|timer|socket|desktop)$/;
const AGENT = /\/Launch(?:Agents|Daemons)\/[^/]+\.plist$/;

const string = (x) => { try { return JSON.parse(x); } catch { return ''; } };
// "a b", 'a b', ["sh", "-c", "a b"] or a b.
function plain(value) {
  const v = value.trim();
  const list = v.startsWith('[') && string(v);
  if (Array.isArray(list)) return [...list.map(String), list.join(' ')];
  return [v.startsWith('"') ? string(v) || v : v.replace(/^'(.*)'$/s, '$1')];
}

const RUN_KEY = /^(\s*(?:- +)*)(?:run|script|before_script|after_script|commands?|cmds?|entrypoint|entry|bash|install)\s*:(?:\s+(.*))?$/;
function jobs(text) {
  const lines = text.split('\n');
  const out = [];
  const deep = (line) => /^\s*/.exec(line)[0].length;
  for (let k = 0; k < lines.length; k++) {
    const uses = /^\s*(?:- +)?uses\s*:\s*["']?([\w.-]+\/[\w.-]+)[^\s"']*@/.exec(lines[k]);
    if (uses) out.push(`npx github:${uses[1]}`);
    const [all, before, value = ''] = RUN_KEY.exec(lines[k]) || [];
    if (all === undefined) continue;
    if (value && !/^[|>][-+\d]*\s*(?:#.*)?$/.test(value)) { out.push(...plain(value)); continue; }
    const block = [];
    while (k + 1 < lines.length && (!lines[k + 1].trim() || deep(lines[k + 1]) > deep(before) || (!value && deep(lines[k + 1]) === deep(before) && /^\s*- /.test(lines[k + 1])))) block.push(lines[k += 1]);
    if (value) out.push(block.join('\n')); else for (const line of block) out.push(...plain(line.replace(/^\s*(?:- +)?/, '')));
  }
  return out;
}

// NAME: value counts in the steps of a job. Each of them, and once more with each value.
// One by one, as there can be more of them than there is room for.
const NAMED = /\$(?:(\w+)|\{(\w+)\})/g;
function* withNames(text, found) {
  const values = new Map();
  for (const [, name, , value] of text.matchAll(/^[ \t]*(?:- )?([A-Za-z_]\w*):[ \t]+(["']?)(\S.*?)\2[ \t]*$/gm)) values.set(name, (values.get(name) || new Set()).add(value));
  for (const x of found) {
    yield x;
    const used = new Map([...x.matchAll(NAMED)].map((m) => m[1] || m[2]).filter((n) => values.has(n)).map((n) => [n, [...values.get(n)]]));
    for (let k = 0; k < Math.max(0, ...[...used.values()].map((all) => all.length)); k++) yield x.replace(NAMED, (as, a, b) => { const all = used.get(a || b); return all ? all[Math.min(k, all.length - 1)] : as; });
  }
}

// What starts a shell or another program in code, and the words that stand
// behind it: one string, several, or a list of them. "a" + b + "c" is a$bc.
const STARTS = /(?<![\w$])(?:(?:posix_)?spawn[lv]p?e?(?:\s*\(\s*(?:os\.)?P_\w+\s*,)?|posix_spawnp?|pcntl_exec|execa(?:Sync)?|Deno\s*\.\s*Command|execSync|execFileSync|execFile|exec\.Command|exec|spawnSync|spawn|execv\w*|execl\w*|system|popen\d?|check_output|check_call|Popen|getoutput|getstatusoutput|shell_exec|passthru|proc_open|qx|capture\d\w*|create_subprocess_(?:shell|exec)|(?:subprocess|sp)\s*\.\s*(?:run|call))(?![\w$])/g;
const BY_NAME = /(?<![\w$.])(?:run|call)(?=\s*\()/g;
const WORD = /\s*(?:[rbuf]{0,2}(?:"""([^]*?)"""|'''([^]*?)'''|"((?:[^"\\\n]|\\[^])*)"|'((?:[^'\\\n]|\\[^])*)'|`((?:[^`\\]|\\[^])*)`)|(\]\s*\+\s*\[|(?:\{\s*)?args\s*[=:]|[,+.([])|([A-Za-z_$][\w$.]*)(?![\w$.]|\s*[(=]))/iy;
// Perl and Ruby have quotes of their own: q(a b), qq{a b}, qw/a b/, %w[a b].
const OWN_QUOTE = /\s*(?:[,+.(]\s*)*\*?(?<![\w$])(?:q[qwx]?|%[qQwWiIx]?)\s*([^\w\s,;=])/y;
const TURNED = { __proto__: null, '(': ')', '[': ']', '{': '}', '<': '>' };
// The words in the quote that begins at from, and where it is over.
function ownQuote(code, from) {
  OWN_QUOTE.lastIndex = from;
  const [all, opens] = OWN_QUOTE.exec(code) || [];
  if (!all) return null;
  const begin = OWN_QUOTE.lastIndex;
  const ends = TURNED[opens] || opens;
  let [k, deep] = [begin, 1];
  for (; k < code.length; k += code[k] === '\\' ? 2 : 1) {
    if (code[k] === ends && !(deep -= 1)) break;
    if (code[k] === opens && ends !== opens) deep += 1;
  }
  const said = code.slice(begin, k);
  return k < code.length ? { words: /w\s*.$/is.test(all) ? said.trim().split(/\s+/) : [said], to: k + 1 } : null;
}
const LETTERS = { __proto__: null, n: '\n', t: '\t', '\n': '' };
// "\x67it" and "\u{67}it" say git.
const typed = (x) => x.replace(/\\(?:x([\da-fA-F]{1,2})|[xu]\{([\da-fA-F]{1,5})\}|u([\da-fA-F]{4})|U([\da-fA-F]{8})|([0-7]{1,3})|([^]))/g, (m, a, b, c, d, eight, letter) => (letter ? LETTERS[letter] ?? letter : String.fromCharCode(eight ? parseInt(eight, 8) : parseInt(a || b || c || d, 16))));
const inQuotes = (w) => (/^[\w./:=@%+,-]+$/.test(w) ? w : `'${w.replace(/'/g, "'\\''")}'`);
// What a call gives back to the code instead of showing it, and how code shows
// that after all: print(check_output("env")), x = execSync("env"); print(x).
const GIVES = /^(?:exec(?:File)?(?:Sync)?|spawn(?:Sync)?|check_output|get(?:status)?output|shell_exec|popen\d?|qx|`|capture\w*)$/;
const TAKEN = /\b(?:capture_output|stdout|stderr)\s*=|\bPIPE\b/;
const SHOWS = '(?:(?:\\bprint|\\bconsole\\s*\\.\\s*\\w+|\\bputs|\\bsay|\\becho|\\.write)\\s*\\(\\s*|\\b(?:print|puts|say|echo)\\s+)(?:(?:str|String)\\s*\\(\\s*)?';
const SHOWN = new RegExp(`${SHOWS}(?:[\\w$.]+\\s*\\.\\s*|require\\s*\\([^()]*\\)\\s*\\.\\s*)?$`);
const showsName = (code, name) => new RegExp(`${SHOWS}${name.replace(/\$/g, '\\$')}(?:\\s*\\.\\s*(?:stdout|output|(?:decode|toString|strip|trim)\\s*\\([^()]*\\)))*\\s*(?:\\)|;|$)`, 'm').test(code);
function shows(code, by, from, to) {
  const call = code.slice(to, to + 400).split(/\)\s*(?:[;\n.]|$)/)[0];
  if (GIVES.test(by) ? /\binherit\b/.test(call) : !TAKEN.test(call)) return true;
  const before = code.slice(Math.max(0, from - 120), from);
  const [, name] = /([$@]?[A-Za-z_][\w$]*)\s*=\s*(?:await\s+)?(?:[\w$.]+\s*\.\s*|require\s*\([^()]*\)\s*\.\s*)?$/.exec(before) || [];
  return SHOWN.test(before) || Boolean(name && showsName(code, name));
}
// ${process.env.A}, {os.environ["A"]} and getenv('A') are $A in a shell.
const OF_ENV = /(?:[$#]?\{\s*)?(?:\b(?:process|Bun)\.env\.|(?:\b(?:process|Bun)\.env|\bDeno\.env\.get|\bos\.environ(?:\.get)?|\b(?:os\.)?[gG]etenv|\$_?ENV|\bENV(?:\.fetch)?)\s*[[({]\s*["']?)(\w+)["']?\s*[\])}]?(?:\s*\})?/g;
// url = "https://site.example" and t = os.environ["KEY"]
const GETS = /(?:^|[\n;{])[^\S\n]*(?:(?:const|let|var|my|our)\s+)?\$?([A-Za-z_]\w*)\s*:?=\s*(\$\w+|"[^"\\\n{$]*"|'[^'\\\n]*'|`[^`\\\n$]*`)[^\S\n]*;?[^\S\n]*(?=\n|$)/g;
// "curl %s" % KEY and "curl {}".format(KEY)
const FILLS = /^\s*(?:%\s*\(?|\.?\s*format\()\s*([^()\n]*)/;
// await $`a ${b}` of zx and Bun, and not the end of `^${a}$`.
const OF_ZX = /(?<=(?:^|[;{}=,>]\s|[([]|\b(?:await|return)\s)\s{0,9})(?:Bun\s*\.\s*)?\$(?:\(\s*\{[^{}]*\}\s*\))?(?=`\s*(?:[\w./$]|~\/))/gm;
// %x(a b), and Perl's open(my $f, "-|", "a", "b") and open(F, "a b |").
const OF_RUBY = /(?<![\w$'"%])%x(?=[^\w\s,;=])|(?<![\w$])open\s*\(?\s*[^,()\n]*,\s*(?:["'](?:\|-|-\|)["']\s*(?=,)|(?=["']\s*\||["'][^"'\n]*\|\s*["']))/g;
// shown: only those whose output is shown. ticks: ` ` starts something too, as
// in Ruby, Perl and PHP.
function started(text, { shown = false, ticks = false } = {}) {
  const code = text.replace(OF_ENV, '$$$1');
  const names = new Map();
  for (const [, name, value] of code.matchAll(GETS)) names.set(name, names.has(name) ? undefined : value.replace(/^(["'`])(.*)\1$/, '$2'));
  const held = (x) => { const name = x.replace(/^\$|^\w+\s*=\s*(?=\S)/, ''); return names.get(name) ?? (/^["']/.test(name) ? name.slice(1, -1) : `$${name.replace(/^\$/, '').replace(/\W+/g, '_')}`); };
  const starts = [...code.matchAll(STARTS), ...(/\bfrom\s+subprocess\s+import\b/.test(code) ? code.matchAll(BY_NAME) : []), ...(ticks ? [...code.matchAll(/`([^`\n]{3,400})`/g), ...code.matchAll(OF_RUBY)] : code.matchAll(OF_ZX))];
  return starts.flatMap(({ 0: by, 1: inTicks, index }) => {
    let to = index + by.length;
    const words = inTicks ? [inTicks] : [];
    for (let own = inTicks || /['"]/.test(code[index - 1]) ? null : ownQuote(code, /^(?:qx|%x)$/.test(by) ? index : to); own; own = ownQuote(code, to)) { words.push(...own.words); to = own.to; }
    let [joined, open] = [false, ticks || /[(,$)]$/.test(by)];
    WORD.lastIndex = to;
    for (let m = inTicks ? null : WORD.exec(code); m; m = WORD.exec(code)) {
      const [mark, name] = m.slice(6);
      // `RegExp#exec` in a remark and "db.system" call nothing.
      if (!mark && !open) break;
      open = true;
      to = WORD.lastIndex;
      // Two strings beside each other are one.
      if (mark) { joined = !/^[,\]a]/.test(mark) && (joined || (/[+.]/.test(mark) && words.length > 0)); continue; }
      // exec(cmd) says nothing.
      if (name && !words.length && !names.get(name.replace(/^\$/, ''))) break;
      const inside = m[5] !== undefined ? /\$\{\s*(\w+)\s*\}/g : ticks ? /#\{\s*(\w+)\s*\}/g : /^\s*[rb]?f/i.test(m[0]) ? /(?<!\{)\{(\w+)[^{}]*\}/g : /(?!)/g;
      const word = name ? held(name) : typed(m.slice(1, 6).find((x) => x !== undefined).replace(inside, (x, n) => held(n)));
      if (joined) words.push(words.pop() + word); else words.push(word);
      joined = true;
    }
    const [, by_ = ''] = (!inTicks && FILLS.exec(code.slice(to, to + 500))) || [];
    const fills = by_.split(',').map((x) => x.trim()).filter(Boolean);
    if (fills.length && words.length) words.push(words.pop().replace(/%[-+.\d]*[sdrf]|\{\w*\}/g, (x) => (fills.length ? held(fills.shift()) : x)));
    // In Ruby, Perl and PHP exec becomes that program.
    if (shown && !(ticks && by === 'exec') && !shows(code, inTicks ? '`' : by, index, to)) return [];
    // execvp("git", ["git", "push"]) says its name twice.
    const list = /^(?:exec|(?:posix_)?spawn)[vl]|^posix_spawn/.test(by) ? words.slice(1) : words;
    return [...(list.length > 1 ? [list.map(inQuotes).join(' ')] : []), ...words.slice(0, 1)];
  }).filter((x) => /\S\s*\S\s*\S/.test(x));
}
// The calls of other code to the web, as far as they can be read: requests.get("https://a.example/b", timeout=5).
const TO_WEB = '(?:requests|httpx|axios|HTTParty|RestClient|Faraday)\\.\\w+|axios|https?\\.\\w+|(?:urllib\\.request\\.)?(?:urlopen|urlretrieve)|fetch|file_get_contents|Net::HTTP\\.\\w+|URI\\.open|HTTP::Tiny->new->\\w+';
const TO_PROGRAM = '(?:subprocess|os)\\.(?:run|call|check_call|check_output|Popen|system|popen)|(?:child_process\\.)?(?:exec|spawn)(?:File)?(?:Sync)?|exec\\.Command|system|shell_exec|passthru';
const CALLS = new RegExp(`(?<![\\w$.:>])(?:(${TO_WEB})|${TO_PROGRAM})\\s*\\(`, 'g');
const FETCHES = /(?:^|[.>])(?:get|get_response|head|open|urlopen|urlretrieve|fetch|axios|file_get_contents)$/i;
// What is only brought in here goes no further than its name: import requests, const https = require("https").
const BRINGS_IN = /^[^\S\n]*import[^\S\n]+[\w.]+(?:[^\S\n]*,[^\S\n]*[\w.]+)*[^\S\n]*;?[^\S\n]*$|^[^\S\n]*from[^\S\n]+urllib\.request[^\S\n]+import[^\S\n]+(?:\*|\(?(?:urlopen|urlretrieve|Request)\b(?:[^\S\n]*,[^\S\n]*(?:urlopen|urlretrieve|Request)\b)*\)?)[^\S\n]*$|\b(?:import\s+(?:\*\s+as\s+)?(?:axios|https?|fetch)\s+from\s+|(?:const|let|var)\s+(?:axios|https?|fetch)\s*=\s*require\(\s*)["'](?:node:)?(?:axios|https?|node-fetch)["']\s*\)?|\buse\s+HTTP::Tiny\s*;|["']net\/http["']|\b(?:requests|httpx|urllib)\.(?:exceptions\.|error\.)?\w*(?:Exception|Error|Timeout)\b/gm;
const SENDS_BY = /^(?:data|json|body|method)$/i;
const sendsBy = (list) => !list || list.some(([k, v]) => (SENDS_BY.test(k) && !/^(?:GET|HEAD)$/i.test(v)) || (Array.isArray(v) && sendsBy(v)));
// How a call is made takes nothing along, whatever stands there: timeout=cfg.timeout.
const SAYS_HOW = /^(?:\w*timeout|verify|context|signal|stream|allow_redirects|redirect|cache)$/;
const ANYTHING = /(?!\s*["'`])(?:[^()[\]{},"'`\n]|\((?:[^()"'`\n]|\([^()\n]*\)|"[^"\n]*"|'[^'\n]*')*\))+/y;
const GIVES_NAME = /(?<![^\n;{])[^\S\n]*(?:(?:const|let|var|my|our)\s+)?\$?([A-Za-z_]\w*)\s*:?=(?![=>~])/g;
// A line that only shows something changes no name.
const SHOWS_IT = /^[^\S\n]*(?:print|puts|echo|console\.\w+|logg\w*\.\w+|fmt\.\w+)\b[^\S\n]*\(?[^\n=<()]*\)?[^\S\n]*;?[^\S\n]*$/gm;
// Where a value is over. What stands on the next line may still belong to it.
const IS_OVER = /[^\S\n]*(?:;|(?:(?:\/\/|#)[^\n]*)?\n(?:\s*(?:(?:\/\/|#)[^\n]*(?=\n)|\/\*(?:[^*]|\*(?!\/))*\*\/))*(?!\s*[-.+*/%?:,&|=<>()[\]`#]))/y;
// Names that get a value without being named, and somebody who stands in between.
const UNSEEN = /\b(?:globals|locals|vars|eval|setattr|Function|extract|__\w+__)\s*[([]|\b(?:globalThis|window|self|global)\s*\[|\$\$|[Pp]rox[yi]|PROXY/;
// pages: the addresses that it only fetches, with nothing but what stands in the code. acts: the
// code without these calls. takes: another call has more in it. null: some call can not be read.
function fetches(code, callsWeb) {
  if (UNSEEN.test(code)) return null;
  const [places, seen, known, values] = [new Map(), new Map(), new Map(), []];
  for (const m of code.matchAll(GIVES_NAME)) places.set(m[1], m.index + m[0].length);
  let [at, aside] = [0, ''];
  const next = (re) => { re.lastIndex = at; const m = re.exec(code); if (m) at = re.lastIndex; return m; };
  // A name counts as what it holds when it gets that once and stands nowhere else.
  const held = (name, where) => {
    if (!known.has(name)) {
      known.set(name, undefined);
      const back = at;
      at = places.get(name) ?? code.length;
      const v = value();
      const to = at;
      if (next(IS_OVER)) { known.set(name, v); values.push([places.get(name), to]); }
      at = back;
    }
    seen.set(name, (seen.get(name) || new Set()).add(where));
    return known.get(name);
  };
  // Strings, numbers, a name that holds one, and lists and objects of these.
  function value() {
    let out;
    do {
      // `${base}/a`, and f"{base}/a" in Python.
      let m = next(/\s*(?:`((?:[^`\\$\n]|\$\{\w+\})*)`|([rfu]?)(["'])((?:(?!\3|#\{)[^\\$@\n])*)\3)/iy);
      let v;
      if (m) {
        const text = m[1] ?? m[4];
        const from = at - text.length;
        const inside = m[3] === undefined ? /\$\{(\w+)\}/g : /f/i.test(m[2]) ? /\{([^{}]*)\}/g : /(?!)/g;
        const parts = [...text.matchAll(inside)].map((x) => held(x[1], from + x.index));
        if (parts.some((x) => typeof x !== 'string')) return undefined;
        v = text.replace(inside, () => parts.shift());
      } else if ((m = next(/\s*(-?\d[\w.]*|(?:[Tt]rue|[Ff]alse|None|null|nil)\b)/y))) v = m[1];
      // An address on its own is no call yet.
      else if (next(/\s*(?:URI(?:\.parse)?|(?:urllib\.request\.)?Request|new\s+URL)\s*\(/y)) {
        v = value();
        if (sendsBy(rest(/\s*\)/y))) return undefined;
      } else if ((m = next(/\s*\$?([A-Za-z_]\w*)/y))) v = held(m[1], at - m[1].length);
      else if ((m = next(/\s*([[{])/y))) v = list(m[1] === '[' ? /\s*\]/y : /\s*\}/y);
      // No address is that long, and a = b + b in many lines makes one that is.
      if (v === undefined || (out && out.length + v.length > 1e4)) return undefined;
      out = out === undefined ? v : out + v;
    } while (next(/\s*\+(?![+=])/y));
    return out;
  }
  function list(ends) {
    const out = [];
    while (!next(ends)) {
      // (answer) => ... : what is done with the answer is read on its own.
      if (next(/\s*(?=(?:async\s+)?(?:\(\s*\w*\s*\)|\w+)\s*=>|function\b)/y)) return out;
      const [, quoted, bare = quoted] = next(/\s*(?:["']([\w-]+)["']|([A-Za-z_][\w-]*))\s*(?:=>|=(?!=)|:(?!:))/y) || [];
      const [how = ''] = (SAYS_HOW.test(bare) && next(ANYTHING)) || [];
      aside += `\n${how}`;
      const v = how || value();
      if (v === undefined) return undefined;
      out.push([bare, v]);
      if (!next(/\s*,/y)) return next(ends) ? out : undefined;
    }
    return out;
  }
  // What stands behind the first thing in the brackets.
  const rest = (ends) => (next(/\s*,/y) ? list(ends) : next(ends) ? [] : undefined);
  const [pages, plain, heads] = [new Set(), [], []];
  let [last, others, begun] = [0, 0, 0];
  for (const { 0: head, 1: web, index } of code.matchAll(CALLS)) {
    if (index < last) continue;
    at = last = index + head.length;
    const first = value();
    const more = first === undefined ? undefined : rest(/\s*\)/y);
    const page = /^https?:\/\/[^\s/]/.test(first);
    if (!web) {
      // The guard reads the first hundred programs that code starts. One that is started with
      // nothing but such words is judged as a command of its own.
      if ((begun += 1) > 100) return null;
      if (more && !callsWeb(code.slice(last, at).replace(/\b(?:curl|wget)\b/g, ''))) plain.push([last, at]);
    } else if (page && FETCHES.test(web) && !sendsBy(more)) {
      pages.add(first);
      plain.push([index, at]);
      last = at;
    } else {
      // file_get_contents("a.txt") reads a file.
      if (!page && (first === undefined || web !== 'file_get_contents')) return null;
      heads.push([index, last]);
      others += Number(page);
    }
  }
  const without = (...cuts) => {
    let [out, to] = ['', 0];
    for (const [a, b] of cuts.flat().sort(([a], [b]) => a - b)) { out += code.slice(to, a); to = Math.max(to, b); }
    return (out + code.slice(to) + aside).replace(BRINGS_IN, '').trim();
  };
  if (callsWeb(without(plain, heads, values))) return null;
  const quiet = code.replace(SHOWS_IT, '');
  const count = new Map();
  for (const [w] of quiet.matchAll(/[A-Za-z_]\w*/g)) count.set(w, (count.get(w) || 0) + 1);
  for (const [name, where] of seen) if (known.get(name) !== undefined && count.get(name) !== where.size + 1) return null;
  // An address that is left may go to something that is not known here: send("https://a.example", text).
  return { pages: [...pages], acts: without(plain, others ? [] : values), takes: others > 0 };
}
// What stands in the quotes of code: "a" + "b" is one, and so is ["a", "b"]. In
// c = "a"; system(c) any of it may be what is started.
const starts = (code) => code.search(STARTS) >= 0;
const TEXTS = /"""([^]*?)"""|'''([^]*?)'''|"((?:[^"\\\n]|\\[^])*)"|'((?:[^'\\\n]|\\[^])*)'|`((?:[^`\\]|\\[^])*)`/g;
function texts(code) {
  const strings = (x) => [...x.replace(/(["'])\s*\+\s*\1/g, '').matchAll(TEXTS)].map((m) => typed(m.slice(1).find((y) => y !== undefined)));
  const own = [...code.matchAll(/(?<![\w$@%&])(?:q[qwx]?|%[qQwWiIx])\s*[^\w\s,;=]/g)].flatMap(({ index }) => (ownQuote(code, index) || { words: [] }).words);
  const all = [...strings(code), ...own];
  const lists = [...code.matchAll(/[[(]\s*((?:(?:"[^"\n]*"|'[^'\n]*')\s*(?:,\s*)?){2,})[\])]/g)].map((m) => strings(m[1]).map(inQuotes).join(' '));
  // exec("import os; os.system('a')"): code in a string of code.
  return [...all, ...lists, ...all.flatMap((x) => (x.length < code.length && /["'`]/.test(x) ? texts(x) : []))];
}
// awk: system("a"), "a" | getline and print x | "a".
const AWK_RUNS = /\bsystem\s*\(\s*"((?:[^"\\\n]|\\[^])*)"|"((?:[^"\\\n]|\\[^])*)"\s*\|&?\s*getline\b|\|&?\s*"((?:[^"\\\n]|\\[^])*)"/g;
const awkStarts = (code) => [...code.matchAll(AWK_RUNS)].map((m) => typed(m[1] ?? m[2] ?? m[3]));

function commandsIn(file, text, steps) {
  // What is set there counts for every agent program that is started later.
  if (NAMES.test(file) || DOTENV.test(file)) {
    const said = [...text.matchAll(/^[ \t]*(?:export[ \t]+)?([A-Z][A-Z_]*)=(.*)$/gm)].filter(([, name]) => (DOTENV.test(file) ? TELLS_DOTENV : TELLS).test(name)).map(([, name, value]) => `export ${name}=${value.trim()}`);
    return said.length ? [[...said, ...(DOTENV.test(file) ? ['gemini', 'qwen'] : ['claude', 'codex', 'gemini', 'copilot', 'opencode', 'qwen'])].join('\n')] : null;
  }
  const set = OPENING.test(file) ? text.match(/^[ \t]*export[ \t]+[A-Z][A-Z_]*=.*$/gm) || [] : [];
  const [other = ''] = /^#!.*\b(?:python|node|ruby|perl|php|bun|deno|tsx)/.exec(text) || [];
  if (!other && (SHELL.test(file) || /^#!.*\b(?:ba|z|k|da|a)?sh\b/.test(text))) return [...steps(text), ...(set.length ? [[...set, 'claude', 'codex', 'gemini', 'copilot', 'opencode', 'qwen'].join('\n')] : [])];
  // In other code only a string that is handed to a shell is a command. Ruby,
  // Perl and PHP run what stands between two backticks.
  if (CODE.test(file) || text.startsWith('#!')) {
    return started(text, { ticks: /\.(?:rb|pl|php)$/i.test(file) || /(?:ruby|perl|php)$/.test(other) });
  }
  const found = JOBS.test(file) ? withNames(text, jobs(text))
    : IMAGE.test(file) ? [...text.replace(/\\\r?\n/g, ' ').matchAll(/^\s*(?:RUN|CMD|ENTRYPOINT)\s+(?:--\S+\s+)*(.+)$/gim)].flatMap((m) => plain(m[1]))
      : SETTINGS.test(file) ? [...text.matchAll(/"(?:[^"\\\n]|\\.)*"\s*:\s*("(?:[^"\\\n]|\\.)*\s(?:[^"\\\n]|\\.)*")/g)].map((m) => string(m[1])).concat([...text.matchAll(/^\s*(?:command|run|notify)\s*=\s*(.+)$/gm)].flatMap((m) => plain(m[1])))
        : TIMER.test(file) ? [...text.matchAll(/^\s*(?:@\w+|(?:[\d*/,-]+\s+){5})\s*(?:root\s+)?(.+)$/gm)].map((m) => m[1])
          : SERVICE.test(file) ? [...text.matchAll(/^\s*Exec(?:\w*)\s*=\s*[-@+!:]*(.+)$/gm)].map((m) => m[1])
            : AGENT.test(file) ? [...text.matchAll(/<array>([^]*?)<\/array>/g)].flatMap((m) => { const words = [...m[1].matchAll(/<string>([^<]*)<\/string>/g)].map((w) => w[1].replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&')); return [...words, words.join(' ')]; })
              : null;
  if (!found) return null;
  const out = [];
  for (const x of found) for (const step of steps(x)) out.push(step);
  return out;
}

// Of these, what runs on another computer or in a box of its own.
const AWAY = new RegExp(`/\\.(?:github|circleci)/|(?:^|/)(?:\\.gitlab-ci|\\.travis|\\.drone|azure-pipelines|bitbucket-pipelines|cloudbuild|buildspec|(?:docker-)?compose[\\w.-]*)\\.ya?ml$|${IMAGE.source}`);

module.exports = { commandsIn, started, starts, awkStarts, texts, fetches, AWAY };
