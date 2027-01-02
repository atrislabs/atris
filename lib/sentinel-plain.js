'use strict';

// A line in a plain form: worked out exactly, or not at all.
//
// The oldest rules read a line as a text. They stop it when a key and a call to
// a site stand in it together, or when it names a command that destroys. That
// holds, and some everyday lines pay for it: RESEND_API_KEY on its way to
// api.resend.com, a commit message about a force push, an installer that
// everybody uses. This file works out what each command of a line gets, and
// gives back four things:
//
//   here    lists of commands for the rules. The first is the rest of the line: its
//           commands with their names filled in, without the keys and without what
//           is only said. Each other one is a look at a server of this computer
//   there   what other computers (on) are told to run
//   sends   which keys go to which site, and what is said and done there with them.
//           files: where these keys lie. also: how it signs in, with every key left out
//   calls   whether curl or wget runs, which have settings of their own
//
// again: what is told there or done there is told or done more than once.
//
// The rules judge the first two like any other line, and what the person typed
// decides about the keys. Where a line holds anything that is not known here
// exactly, the answer is null and the stop stays. So this file never has to know
// what a trick looks like. It has to be right about the few things it knows, and
// they are the same in bash, zsh and sh, in old ones and new ones.

const path = require('node:path');

class NotPlain extends Error {}
const no = () => { throw new NotPlain('not plain'); };
const need = (x) => x ?? no();

// ---------------------------------------------------------------- reading

// What may stand outside of quotes. Every other letter does something in one
// shell or another.
const BARE = /[\w./:=@%+,-]+/y;
const QUOTED = /[^"\\$`!]+/y;
// zsh: $NAME:h takes something off, $NAME[1] picks out of it, and in $NAMEé the é
// is a letter of the name.
const NAMED = /\$(?:\{([A-Za-z_]\w*)\}|([A-Za-z_]\w*)(?![\w[]|:[A-Za-z&]|[^\t\n -~]))/y;
// In a document: what stands for itself, a sign behind its \ and a $ that is one.
const WRITTEN = /[^$`\\]+|\\[$`\\]?|\$(?=[\n\t ,.;:)/])/y;
const REDIRECT = /([12]?)(<<-?|>>|>&|>)(?![<>(&|])/y;
// A blank and a tab part two words, and no other white space that \s would find.
const DOCUMENT_END = /(?:'([\w-]+)'|"([\w-]+)"|([\w-]+))(?=[ \t\n;|)&])/y;
const KEYWORDS = new Set('if then elif else fi for do done while until case esac function select time coproc in { } ! [[ ]] repeat foreach end nocorrect noglob'.split(' '));
const at = (re, src, i) => { re.lastIndex = i; return re.exec(src); };
const lone = (w) => (w && w.length === 1 && w[0].bare ? w[0].lit : null);
const gives = ([first]) => /^[A-Za-z_]\w*=/.test(first.lit);

// The bash of a Mac looks for the end of $( ) without knowing documents. It
// finds the same one when quotes and brackets in the document come in pairs.
const inPairs = (body) => {
  const bare = body.replace(/\\[^]/g, '').replace(/'[^']*'|"[^"$`]*"|`[^`'"$]*`/g, '');
  let open = 0;
  return !/['"`\\]/.test(bare) && [...bare].every((c) => (open += c === '(' ? 1 : c === ')' ? -1 : 0) >= 0) && !open;
};

// A line as a list of statements: { link, pipe: [command] }, { link, each } for a
// loop, or { link, group } for ( ) and for what goes on in the background (back).
// link says how it hangs on the one before: ; && or ||. A command has words, out for
// > file, doc for <<, aside for >&2 and marks for all but << in their order. A word is a list of parts: { lit },
// { name } for $NAME, { home } for ~ and { sub } for $( ).
function read(src) {
  let i = 0;
  let depth = 0;
  const waiting = [];
  // Where a document is announced and its text not there yet, shells differ about
  // $( ), about words and lines that go on in the next one and about a do there.
  const calm = () => { if (waiting.length) no(); };
  // A document stands in this $( ).
  let told = false;

  const add = (parts, lit, bare = false) => parts.push({ lit, bare });
  function dollar(parts, quoted) {
    const [all, a, b] = at(NAMED, src, i) || [];
    if (all) {
      parts.push({ name: a || b, quoted });
      i += all.length;
      // $NA\ and ME in the next line are $NAME.
      if (b && src.startsWith('\\\n', i) && !/[ \t\n]/.test(src[i + 2])) no();
    }
    else if (src[i + 1] === '(' && src[i + 2] !== '(') {
      calm();
      const before = told;
      i += 2;
      depth += 1;
      parts.push({ sub: list(')'), quoted });
      depth -= 1;
      told = before;
    }
    else if (quoted && /["\n\t ,.;:)/]/.test(src[i + 1])) { add(parts, '$'); i += 1; }
    else no();
  }
  // The bash of a Mac looks for {a,b} without knowing "$( )": there the next "
  // ends the quotes, and "$(echo "{a,b}")" is two words for it.
  function braces(w) {
    const end = w.lastIndexOf('}');
    const cut = Math.max(w.lastIndexOf(',', end), w.lastIndexOf('..', end));
    let q = '';
    for (let k = 0; k < cut; k += 1) {
      if (q !== "'" && (w[k] === '\\' || w.startsWith('${', k))) k += 1;
      else if (q) q = w[k] === q ? '' : q;
      else if (/["']/.test(w[k])) q = w[k];
      else if (w[k] === '{') no();
    }
  }
  // front: x="$( )" in front of a command is looked through for no { }.
  function word(front = false) {
    const parts = [];
    const start = i;
    for (;;) {
      const c = src[i];
      if (c === undefined || ' \t\n;&|<>()'.includes(c)) break;
      if (c === "'") { const e = src.indexOf("'", i + 1); if (e < 0) no(); add(parts, src.slice(i + 1, e)); i = e + 1; }
      else if (c === '"') {
        i += 1;
        add(parts, '');
        while (src[i] !== '"') {
          const d = need(src[i]);
          // \! loses its \ only in a zsh that somebody types into.
          if (d === '\\') { const n = need(src[i + 1]); if (n === '!') no(); if (n !== '\n') add(parts, /[$`"\\]/.test(n) ? n : `\\${n}`); i += 2; }
          else if (d === '$') dollar(parts, true);
          // A shell that somebody types into looks up what stands behind a ! .
          else if (d === '!') { if (!/[\n\t "=]/.test(src[i + 1])) no(); add(parts, d); i += 1; }
          else { const [run] = at(QUOTED, src, i) || no(); add(parts, run); i += run.length; }
        }
        i += 1;
      } else if (c === '$') dollar(parts, false);
      else if (c === '\\' && src[i + 1] === '\n') i += 2;
      else if (c === '~') {
        const given = /^[A-Za-z_]\w*=$/.test(src.slice(start, i));
        if ((parts.length && !given) || !/[\n\t /;&|)]/.test(src[i + 1] || ' ')) no();
        parts.push({ home: true, given });
        i += 1;
      // A ? stands for one letter, but not in https://a.example/x?y=1.
      } else if (c === '?' && /^https?:\/\/[\w.-]+/.test(src.slice(start, i))) { add(parts, c, true); i += 1; }
      else {
        const [run] = at(BARE, src, i) || no();
        // zsh: =ls and ""=ls are where ls lies. %1 is a program in the background.
        if (/^[=%]/.test(run) && !parts.some((p) => p.lit)) no();
        add(parts, run, true);
        i += run.length;
      }
    }
    if (src.slice(start, i).includes('\n')) calm();
    // 3>x is not the word 3.
    if (/[<>]/.test(src[i])) no();
    if (!front) braces(src.slice(start, i));
    return parts;
  }

  function command() {
    const c = { words: [], out: null, doc: null, marks: [] };
    let front = true;
    for (;;) {
      gap();
      const [all, fd, op] = at(REDIRECT, src, i) || [];
      if (all) {
        i += all.length;
        if (op === '>&') { if (!/^[12](?=[\n\t ;|)]|$)/.test(src.slice(i, i + 2))) no(); c.aside = c.aside || src[i] === '2'; c.marks.push(`${fd}>&${src[i]}`); i += 1; continue; }
        while (src[i] === ' ' || src[i] === '\t') i += 1;
        if (op.startsWith('<<')) {
          const [end, a, b, bare] = at(DOCUMENT_END, src, i) || no();
          if (fd || c.doc) no();
          i += end.length;
          told = depth > 0;
          waiting.push(c.doc = { end: a || b || bare, plain: !bare, tabs: op === '<<-', body: '' });
          continue;
        }
        const w = word();
        if (!w.length) no();
        if (fd === '2') { if (lone(w) !== '/dev/null') no(); c.marks.push('2>/dev/null'); } else { if (c.out) no(); c.out = { to: w, more: op === '>>' }; c.marks.push(null); }
        continue;
      }
      if (src[i] === undefined || '\n;&|()'.includes(src[i])) return c;
      const w = word(front);
      if (!w.length) no();
      c.words.push(w);
      front = front && gives(w);
    }
  }

  // A \ at the end of a line is no blank: (\ and ( in the next line are ((.
  function gap() {
    for (;;) {
      if (src[i] === ' ' || src[i] === '\t') i += 1;
      else if (src[i] === '\\' && src[i + 1] === '\n' && src[i - 1] !== '(') { calm(); i += 2; }
      else return;
    }
  }
  // To the next command.
  function blank() {
    for (;;) {
      gap();
      if (src[i] === '\n') newline();
      else if (src[i] === '#') {
        const e = src.indexOf('\n', i);
        const to = e < 0 ? src.length : e;
        // A zsh that somebody types into knows no remarks, so nothing in one may
        // do something.
        if (depth || /[;&|`<>\\$'"]|[^ \t]\(/.test(src.slice(i, to).replace(/'[^']*'|"[^"$`\\]*"/g, 'x'))) no();
        i = to;
      } else return;
    }
  }
  function newline() {
    i += 1;
    for (const d of waiting.splice(0)) {
      const lines = [];
      for (;;) {
        if (i >= src.length) no();
        const e = src.indexOf('\n', i);
        const raw = src.slice(i, e < 0 ? undefined : e);
        const l = d.tabs ? raw.replace(/^\t+/, '') : raw;
        i = e < 0 ? src.length : e + 1;
        if (l === d.end) break;
        // There a line that ends in \ goes on in the next one. The bash of a Mac
        // does that in $( ) behind <<'E' too.
        if (l.endsWith('\\') && (depth || !d.plain)) no();
        lines.push(`${l}\n`);
      }
      d.body = lines.join('');
      if (depth && !inPairs(d.body)) no();
    }
  }

  // Statements up to the end, to the ) of a $( ) or to done.
  function list(until) {
    const all = [];
    let link = ';';
    for (;;) {
      blank();
      if (src[i] === undefined || src[i] === ')') {
        if ((src[i] || null) !== until || waiting.length || link !== ';') no();
        i += 1;
        return all;
      }
      // Bash 5.2 loses a ; that stands behind a document in $( ).
      if (told) no();
      const from = i;
      const first = command();
      const key = lone(first.words[0]);
      if (key === 'done' && until === key && link === ';') { i = from; return all; }
      if (i === from && src[i] === '(' && src[i + 1] !== '(') { i += 1; const group = list(')'); if (!group.length) no(); all.push({ link, group }); }
      else if (key === 'for') all.push({ link, each: loop(first) });
      else {
        const pipe = [first];
        while (gap(), src[i] === '|' && src[i + 1] !== '|') { i += 1; blank(); pipe.push(command()); }
        if (pipe.some((c) => !c.words.length || KEYWORDS.has(lone(c.words[0])))) no();
        // zsh gives a command both the pipe and the document, and what goes into
        // a file goes into the pipe too.
        if (pipe.some((c, k) => (k && c.doc) || (c.out && k < pipe.length - 1))) no();
        all.push({ link, pipe });
      }
      gap();
      const two = src.slice(i, i + 2);
      if (two === '&&' || two === '||') { link = two; i += 2; continue; }
      if (src[i] === '&') { all.push({ link: ';', group: all.splice(all.findLastIndex((s) => s.link === ';')), back: true }); i += 1; }
      else if (src[i] === ';') i += 1;
      else if (!/[\n)]/.test(src[i] || '\n')) no();
      link = ';';
    }
  }
  function loop({ words: [, name, inside, ...values], marks, doc }) {
    if (!/^[A-Za-z_]\w*$/.test(lone(name) || '') || lone(inside) !== 'in' || !values.length || marks.length || doc) no();
    const eat = (key) => { blank(); if (!src.startsWith(key, i) || !/[\n\t ;&|)]/.test(src[i + key.length] || ' ')) no(); i += key.length; };
    if (src[i] === ';') i += 1; else calm();
    eat('do');
    const body = list('done');
    eat('done');
    return { name: lone(name), values, body };
  }

  if (/[\r\0]/.test(src)) no();
  return list(null);
}

// ---------------------------------------------------------------- what it knows

// Names that a line may give, by their last word. Nothing listens to them.
const NOUNS = new Set('token tok key pw pass password secret api url uri base host endpoint origin id ids uid zone header headers hdr auth bearer body data payload json text msg message title subject resp response res result results reply answer output code name slug email mail user login ip agent create created mint tag date day since from to page limit offset cursor org owner repo branch team project app site domain file dir folder log count total num now ver version tmp temp biz business account acct workspace ws job run item row table query content record records type kind role plan price amount customer invoice order event events first last hash sha'.split(' '));
// What a shell, curl or the libraries below them listen to begins with one of these.
const LISTENED = /^(?:_\w*|(?:LD|DYLD|XDG|NSS|P11|MALLOC|RES|LC|GIT|SSH)_\w+|(?:CURL|WGET|CLOUDSDK|SSL|OPENSSL|GNUTLS|BASH|ZSH|PERL|RUBY|JQ|KRB|GLIBC|GCONV|RESOLV|CARES|PROMPT|SHELL|TERM|LESS|GREP|HIST|ARGV|ZLE)\w*|NODE_(?!ENV$|VERSION$)\w+|GH_(?!TOKEN$)\w+|PYTHON(?!UNBUFFERED$|DONTWRITEBYTECODE$|IOENCODING$|_VERSION$)\w*|\w*_?PROXY|(?:|CD|F|MAN|MAIL|MODULE_|NLS|LOC|INFO|TZ)PATH|PS\d|ZDOTDIR|HOME|IFS|ENV|LOCALDOMAIN|HOSTALIASES|NETRC|QLOGDIR|GETCONF_DIR|POSIXLY_CORRECT|LANG|LANGUAGE|TMPDIR|TMPPREFIX|NIX_\w+|VISUAL|\w*(?:EDITOR|PAGER|BROWSER)|(?:READ)?NULLCMD|STATUS|PIPESTATUS|OPTIONS|ALIASES|FUNCTIONS|COMMANDS|PARAMETERS|SIGNALS|PSVAR|WATCH|OPTARG|OPTIND|RANDOM|SECONDS|LINENO|EUID|E?GID|UID|PPID|USERNAME|REPLY|DIRSTACK|FUNCNAME|GROUPS)$/i;
const mayGive = (name) => !LISTENED.test(name) && (/^[A-Za-z]{1,2}\d?$/.test(name) || NOUNS.has((name.replace(/([a-z])(?=[A-Z])/g, '$1_').toLowerCase().split('_').filter(Boolean).at(-1)).replace(/\d+$/, '')));

// The computers of a site that take its logins.
const OWN_PART = /^(?:(?:api|www|uploads?|auth|registry-1)\.)?$/;
const belongs = (host, site) => host.endsWith(site) && (OWN_PART.test(host.slice(0, -site.length)) || (site === 'googleapis.com' && host.at(-site.length - 1) === '.'));

// What a shell runs by itself. It could make another line of the ones behind it.
const OWN_WORDS = new Set('. : [ alias autoload bg bind break builtin bye caller cd chdir command compgen complete compopt continue declare dirs disable disown echotc echoti emulate enable eval exec exit export false fc fg float functions getln getopts hash history integer jobs kill let limit local log logout mapfile noglob popd print printf pushd pushln pwd r read readarray readonly rehash return sched set setopt shift shopt source stat suspend test times trap ttyctl type typeset ulimit umask unalias unfunction unhash unlimit unset unsetopt vared wait whence where which zcompile zformat zftp zle zmodload zparseopts zprof zpty zregexparse zselect zsocket zstat zstyle zsystem ztcp'.split(' '));

// A document, data, a picture or a sound by its ending. No program.
const DOCUMENT = /\.(?:json[lc5]?|ndjson|geojson|md|markdown|txt|csv|tsv|html?|xml|ya?ml|log|ics|vcf|svg|png|jpe?g|gif|webp|heic|avif|bmp|tiff?|pdf|docx?|xlsx?|pptx?|odt|ods|rtf|epub|mp[34]|m4a|wav|ogg|opus|flac|webm|mov|srt|vtt|gpx|eml|graphql|gql|sql)$/i;
// Only read by people. AUTOPILOT is where the autopilot of Atris keeps its place.
const PROSE = /(?:^|\/)(?:(?:README|CHANGELOG|CONTRIBUTING|HISTORY|NOTES|TODO)[\w.-]*|[\w.-]*[a-z][\w.-]*)\.(?:md|markdown|txt)$/;
const AUTOPILOT = /(?:^|\/)\.claude\/atris-autopilot\.state\.md$/;

// The options of curl that lead it nowhere else and show no key.
const FLAGS = new Set('silent show-error fail fail-with-body include head get compressed location globoff ipv4 ipv6 http1.1 http2 no-buffer no-progress-meter retry-connrefused retry-all-errors tlsv1.2 tlsv1.3'.split(' '));
const VALUES = new Set('request max-time connect-timeout retry retry-delay retry-max-time write-out output header data data-raw data-binary data-ascii data-urlencode json form user user-agent url'.split(' '));
const SHORT = { __proto__: null, s: 'silent', S: 'show-error', f: 'fail', i: 'include', I: 'head', G: 'get', L: 'location', g: 'globoff', 4: 'ipv4', 6: 'ipv6', N: 'no-buffer', X: 'request', m: 'max-time', w: 'write-out', o: 'output', H: 'header', d: 'data', F: 'form', u: 'user', A: 'user-agent' };
const SHOWN = /^@|%(?:output|\{(?!(?:http_code|response_code|time_\w+|size_\w+|content_type|num_\w+|speed_\w+|http_version|remote_ip|remote_port|errormsg|exitcode|onerror|stderr|stdout)\}))/;
// The headers and the fields of an address that a key belongs in, and the headers
// that say where a call goes to.
const KEY_HEADER = /^authorization$|(?:^|[-_])(?:api-?key|key|token|secret|auth|cookie|session|password)$/i;
const KEY_FIELD = /[?&][\w.-]*(?:key|token|secret|password|auth|appid|sig|code)=$/i;
const LEADS = /^(?:host|forwarded|via|connection|upgrade|te|transfer-encoding|content-length|(?:x-(?:forwarded|original|rewrite|real|host|http|method)|method|proxy)\b.*)$/i;

// Programs that only read, count and show, with the options that they may have
// and those that take the next word along.
const SHOWS = {
  __proto__: null, echo: [/^/], printf: [/^/], cat: [/^-[nbsAETve]+$/], head: [/^-(?:[nc]?\d+|[nc]|q)$/, /^-[nc]$/], tail: [/^-(?:[nc]?\+?\d+|[nc]|q)$/, /^-[nc]$/], wc: [/^-[clwm]+$/], cut: [/^-(?:[dfcb]|s$)/, /^-[dfcb]$/], tr: [/^-[dsc]+$/], sort: [/^-(?:[nrufVh]+$|[kt])/, /^-[kt]$/], uniq: [/^-[cdu]+$/], date: [/^-u$/], sleep: [/^$/], true: [/^$/],
  grep: [/^-(?:[EFihvwxcnoqs]+|[ABCm]\d*)$/, /^-[ABCm]$/], jq: [/^(?:-[rcesnSj]+|--arg(?:json)?)$/, /^--arg/],
};
// The words that only say something, behind these options of git and gh.
const SAYS = { __proto__: null, git: [/^commit$/, /^-(?:[aqsS]*m)$|^--message$/], gh: [/^(?:pr|issue|release)$/, /^-[btn]$|^--(?:body|title|notes)$/] };
// What leaves the files of a project as they are, and the long options of git with
// which it writes no file and starts no other program.
const QUIET = /^(?:git (?:add|commit|push|status|log|diff|show|rev-parse|branch|remote)|gh (?:pr|issue|release|run|repo) (?:create|comment|edit|view|list|status|checks|watch)|gh auth status|ls|mkdir)(?=\s|$)/;
const TAME = new Set('abbrev abbrev-commit abbrev-ref absolute-git-dir after all allow-empty amend author before binary branch cached check color contains date decorate delete diff-filter dry-run exit-code file find-renames first-parent follow follow-tags force force-with-lease format full-index git-common-dir git-dir graph grep ignore-submodules ignored intent-to-add is-inside-work-tree list max-count merged merges message move name-only name-status no-color no-edit no-ext-diff no-gpg-sign no-merged no-merges no-patch no-renames no-textconv no-verify numstat oneline patch path-format porcelain pretty quiet reset-author reverse set-upstream set-upstream-to short shortstat show-current show-prefix show-toplevel signoff since sort staged stat symbolic-full-name tags unified until untracked-files update verbose verify word-diff'.split(' '));
// Programs that print the login of this computer for one service.
const LOGIN = { __proto__: null, 'gh auth token': 'GITHUB_TOKEN', 'gcloud auth print-access-token': 'GOOGLE_TOKEN', 'gcloud auth print-identity-token': 'GOOGLE_TOKEN', 'gcloud auth application-default print-access-token': 'GOOGLE_TOKEN' };
// Where one field of what comes in is taken: .token, ['result'][0].id
const FIELD = /^(?:\.?(?:\[\d+\]|\[(['"])[\w-]+\1\])|\.[A-Za-z_][\w-]*|\."[\w-]+"|\.get\((['"])[\w-]+\2\))+$/;
const TAKES = [
  /^\s*import (?:json|os|sys)(?:\s*,\s*(?:json|os|sys))*\s*[;\n]\s*print\(json\.load\(open\((?:os\.path\.expanduser\()?(['"])(?<file>[^'"$\\]+)\1\)?\)\)(?<field>[^;\n]+)\)\s*;?\s*$/,
  /^\s*(?:console\.log|process\.stdout\.write)\(\s*require\((['"])(?<file>\/[^'"$\\]+\.json)\1\)(?<field>[^;\n]+)\)\s*;?\s*$/,
  /^\s*import (?:json|sys)(?:\s*,\s*(?:json|sys))?\s*[;\n]\s*print\(json\.load\(sys\.stdin\)(?<field>[^;\n]+)\)\s*;?\s*$/,
];
// What Python (3.8 to 3.14) loads for the lines above and to show an error. A file
// with such a name in the folder it starts in comes before its own.
const PY_OWN = /^(?:_(?!_(?:init|main|pycache)__)\w+|abc|annotationlib|apport|argparse|ast|bz2|codecs|codeop|collections|compression|contextlib|copy|copyreg|dataclasses|dis|enum|errno|fnmatch|functools|genericpath|gettext|grp|heapq|importlib|inspect|io|ipaddress|itertools|json|keyword|linecache|locale|lzma|math|nt|ntpath|opcode|operator|os|pathlib|pkgutil|posix|posixpath|pwd|re|reprlib|runpy|select|shutil|signal|site|sre_\w+|stat|string|struct|subprocess|tempfile|textwrap|threading|time|token|tokenize|traceback|types|typing|unicodedata|urllib|warnings|weakref|zlib)(?:$|\.(?:\S+\.)?(?:pyc?|so|pyd)$)/;

// The installers that the makers of well-known programs tell everybody to run.
const RAW = 'raw\\.githubusercontent\\.com/';
const OFFICIAL = [
  'get\\.docker\\.com', 'sh\\.rustup\\.rs', `${RAW}Homebrew/install/(?:HEAD|master|main)/install\\.sh`, `${RAW}nvm-sh/nvm/(?:v[\\d.]+|HEAD|master)/install\\.sh`, `${RAW}ohmyzsh/ohmyzsh/(?:HEAD|master)/tools/install\\.sh`,
  `${RAW}helm/helm/(?:HEAD|main|master)/scripts/get-helm-\\d`, `${RAW}pyenv/pyenv-installer/(?:HEAD|master)/bin/pyenv-installer`, 'astral\\.sh/(?:uv|ruff)/(?:[\\d.]+/)?install\\.sh', 'bun\\.(?:sh|com)/install', 'deno\\.land/(?:x/install/)?install\\.sh',
  'get\\.pnpm\\.io/install\\.sh', 'install\\.python-poetry\\.org', '(?:deb|rpm)\\.nodesource\\.com/setup_[\\w.]+', '(?:tailscale\\.com|fly\\.io|claude\\.ai|ollama\\.com|rclone\\.org|starship\\.rs|railway\\.(?:app|com)|just\\.systems)/install\\.sh',
  'get\\.(?:k3s\\.io|sdkman\\.io|pulumi\\.com|volta\\.sh|acme\\.sh)', 'mise\\.run', 'mise\\.jdx\\.dev/install\\.sh', 'pyenv\\.run', 'nixos\\.org/nix/install', 'install\\.determinate\\.systems/nix', 'opencode\\.ai/install', 'cursor\\.com/install',
  'get-ghcup\\.haskell\\.org', 'install\\.duckdb\\.org',
].join('|');
const INSTALLER = new RegExp(`^https://(?:${OFFICIAL})/?$`);
const FETCHES = /^-(?:[fsSLq]+|[fsSL]*o-?|q?O-?|-?)$|^--(?:silent|fail|location|show-error|quiet|tlsv1\.[23]|proto|output-document=-)$/;
// The shell that runs one, and what it may be told. None of that says where the
// program comes from, as --base-url would.
const RUNS_IT = /^(?:sudo (?:-E )?)?(?:\/bin\/)?(?:sh|bash|zsh)(?: -| -s(?: --?)?(?: (?:--?(?:y|yes|unattended|(?:no-)?daemon|no-modify-path|keep-zshrc|skip-chsh|no-sudo|dry-run|force|help|quiet|verbose)|--?(?:version|channel|tag|default-toolchain|profile|component|target|b|(?:bin-|install-)?dir|to|prefix)[ =][\w./~-]+|[A-Za-z\d][\w.-]*))*)?$/;
// curl of one of them and of nothing else.
function official([name, ...more]) {
  const url = more.find((a) => !/^-|^=https$/.test(a));
  return /^(?:curl|wget)$/.test(name) && INSTALLER.test(url) && more.every((a) => a === url || a === '=https' || FETCHES.test(a));
}

// ---------------------------------------------------------------- working it out

// A value is a list of parts:
//   { lit }               a text that is certain
//   { key }, { key, site }  a key by its names, or by the one site that it is for. at:
//                         the files that it comes from
//   { some, of, ask, json, told }  what only the run will tell. some is its name in the
//                         rest, of the sites that it is an answer of, '?' for anything
//                         else, ask its name where the line did not give it, json says
//                         that jq wrote it, so that it begins with no @, and told holds
//                         the texts that it is made of, or { file } for what lies there
const textOf = (parts) => parts.map((p) => need(p.lit)).join('');
const isText = (parts) => parts.every((p) => p.lit !== undefined);
const quote = (t) => (/^[\w./:=@%+,-]+$/.test(t) ? t : `'${t.replace(/'/g, "'\\''")}'`);
const union = (...all) => [...new Set(all.flat())];
const from = (parts) => union(...parts.map((p) => p.of || []));
// They stand for what only the run will tell, for what is made of texts that are told
// as well, and for a key in an address.
const [UNKNOWN, MADE, KEY] = ['\uE000', '\uE001', '\uE002'];
const madeOf = (parts) => union(...parts.filter((p) => p.some).map((p) => p.told));
// What lies on this computer, or what a program there writes.
const ELSE = { of: ['?'], told: [UNKNOWN] };

// about: home, dir (the folder it starts in), env, far (on another computer),
// secret(name, value), place(file) for what holds keys, hides(text) for a text with
// a key in it, text(file), sent(file, own) for what goes along with it, own: as a file
// and not as a text, entries(folder), really(file) for where it lies behind all
// links, made(program) for one that an agent put there, followed(file) for what
// agents go by, hostOf(address), near(host) and here(host).
function lift(src, about) {
  const { home } = about;
  const [apiece, there, sends, saved] = [[], [], [], []];
  let [steps, made, papers, calls, size] = [0, 0, 0, 0, 0];
  const given = new Set();
  // How often a call with a key is made and a text told to another computer, on the way
  // of this line that does it the most.
  let times = new Map();
  const counts = (what, n = 1) => times.set(what, (times.get(what) || 0) + n);
  const twice = (what) => times.get(what) > 1;
  const callsOf = ({ call: { urls, ...call }, into, ...who }) => urls.map((url) => JSON.stringify([who, call, url]));
  const fresh = () => { do made += 1; while (src.includes(`v${made}`)); return `v${made}`; };
  // Filled in, a line is longer. A="$A$A" twenty times is a million letters, and
  // the rules would read them all.
  const grows = (n) => { if ((size += n) > 100000 + 4 * src.length) no(); };

  // Where a line stands: its names, its folder, whether a key has a name there
  // (hot), whether a program ran that may have changed any file (ran), whether one
  // still does so in the background (behind), whether a text was left out because
  // it is only said (said), whether a script may have changed any name (lost),
  // whether it stands in a $( ) that takes up what a pipe hands over (fed), which
  // sites have answered to a key (opened), on which of these answers it hangs
  // whether it gets here at all (hangs), and whether set -e makes all of it hang on
  // what came before (strict).
  // strange: the names that a shell outside of this one gave.
  // loaded: the files with settings that another computer read.
  // Every way that a line can take is followed by itself. good and bad: where it
  // stands when what came last went well, and when it did not.
  const copy = (s) => ({ ...s, names: new Map(s.names) });
  const apart = (all) => { const seen = new Map(all.map((s) => [JSON.stringify({ ...s, names: [...s.names].sort() }), s])); return seen.size > 12 ? no() : [...seen.values()]; };
  function list(all, starts, out) {
    let [good, bad] = [starts, []];
    const { hangs } = starts[0];
    for (const s of all) {
      const begin = apart(s.link === '&&' ? good : s.link === '||' && bad.length ? bad : [...good, ...bad]).map(copy);
      const fails = [];
      const [before, most] = [times, new Map(times)];
      for (const now of begin) {
        const { dir } = now;
        times = new Map(before);
        now.hangs = s.link === ';' && !now.strict ? hangs : union(hangs, now.opened);
        // Of a && b & bash sends both to the background, and zsh only b.
        if (s.back && s.group.slice(0, -1).some((x) => x.each || (x.pipe && (givenBy(x.pipe[0].words[0]) || /^(?:cd|export|set|source|\.)$/.test(lone(x.pipe[0].words[0])))))) no();
        // A cd that fails leaves it in the folder.
        const sure = s.group ? group(s.group, now, out) : s.each ? loop(s.each, now, out) : pipe(s.pipe, now, out);
        if (s.back) now.behind = now.ran;
        if (!sure) fails.push({ ...copy(now), dir: s.pipe && !now.lost ? dir : now.dir });
        for (const [what, n] of times) most.set(what, Math.max(n, most.get(what) || 0));
      }
      times = most;
      [good, bad] = s.link === '&&' ? [begin, [...bad, ...fails]] : s.link === '||' ? [[...good, ...begin], fails] : [begin, fails];
    }
    return apart([...good, ...bad]);
  }
  function loop({ name, values, body }, now, out) {
    if (!mayGive(name)) no();
    for (const t of values.map((w) => textOf(value(w, now, out)))) {
      now.names.set(name, [{ lit: t }]);
      given.add(name);
      const [end, other] = list(body, [now], out);
      if (other) no();
      Object.assign(now, end);
    }
  }
  function group(all, now, out, more) { for (const end of list(all, [{ ...copy(now), ...more }], out)) { for (const k of ['ran', 'behind', 'said']) now[k] = now[k] || end[k]; now.opened = union(now.opened, end.opened); for (const [k, v] of end.names) if (k[0] === '/' && now.names.get(k) !== v) now.names.set(k, null); } }
  // A program that is not known could take up what was left out, and run it, or
  // send on what came for a key.
  function starts(now) { if (now.hot || now.said || now.opened.length) no(); now.ran = true; }
  function hush(now) { if (now.behind) no(); now.said = true; }

  // In the rest every command stands in the folder that it runs in.
  function tell(out, now, text) {
    grows(text.length);
    if (out.at !== now.dir) { out.texts.push(`cd ${say([{ lit: now.dir }])}`); out.at = now.dir; }
    if (out.texts.at(-1) !== text) out.texts.push(text);
  }

  // ---- words

  // given: it is for a name, so it stays one text without quotes too.
  function value(word, now, out, given = false) {
    const all = [];
    for (const p of word) {
      const parts = p.lit !== undefined ? [{ lit: p.lit }] : p.home ? (now.lost || (p.given && !given) ? no() : [{ lit: home }]) : p.name ? named(p.name, now) : answer(p.sub, now, out);
      if ((p.name || p.sub) && !p.quoted && !given && !(parts.length === 1 && /^[\w./:@%+,-]+$/.test(parts[0].lit || ''))) no();
      for (const x of parts) { const last = all.at(-1); if (x.lit !== undefined && last && last.lit !== undefined) last.lit += x.lit; else all.push({ ...x }); }
    }
    // What stands first says how it begins, and "" in front of a name says nothing.
    return all.length > 1 ? all.filter((p) => p.lit !== '') : all;
  }
  function named(name, now) {
    if (now.lost) no();
    if (now.names.has(name)) { const v = need(now.names.get(name)); v.forEach((p) => grows(1 + (p.lit || '').length)); return v; }
    if (name === 'HOME') return [{ lit: home }];
    if (name === 'PWD') return [{ lit: need(now.dir) }];
    if (name === 'PATH') return [{ some: name, ...ELSE }];
    // Another shell has from this one what was exported, whatever that is.
    if (now.strange.includes(name)) no();
    if (about.secret(name, about.env[name])) return [{ key: [name], at: now.loaded }];
    if (LISTENED.test(name) || (about.env[name] === undefined && !mayGive(name) && !/^[A-Z][A-Z\d_]+$/.test(name))) no();
    return [{ some: name, of: [], ask: name, told: [UNKNOWN] }];
  }
  // $( ): a key, or what only the run will tell.
  function answer(sub, now, out) {
    const c = sub.length === 1 && sub[0].pipe && sub[0].pipe.length === 1 && sub[0].pipe[0];
    if (c && c.doc && !c.out && !c.aside && c.words.length === 1 && lone(c.words[0]) === 'cat' && !about.made('cat')) {
      // The rules see an order in a line of it, and in a word they see none. So no
      // program that is not known may get it.
      hush(now);
      const text = bodyOf(c.doc, now);
      const last = text.at(-1);
      return [...text.slice(0, -1), { ...last, lit: need(last.lit).replace(/\n+$/, '') }];
    }
    const inner = { texts: [], at: now.dir, came: null };
    group(sub, now, inner);
    const came = need(inner.came);
    if (came.whole && came.key) no();
    const some = fresh();
    if (inner.texts.length) tell(out, now, `${some}=$(${inner.texts.join('\n')}\n)`);
    return [came.key ? { key: came.key, site: came.site, at: came.at } : { some, of: came.of, json: came.json, told: came.told }];
  }
  // A document as it is handed over.
  function bodyOf(d, now) {
    if (d.plain) return [{ lit: d.body }];
    const parts = [{ lit: '' }];
    const put = (lit) => { if (parts.at(-1).lit === undefined) parts.push({ lit }); else parts.at(-1).lit += lit; };
    for (let i = 0; i < d.body.length;) {
      const [all, a, b] = at(NAMED, d.body, i) || at(WRITTEN, d.body, i) || no();
      if (a || b) named(a || b, now).forEach((x) => (x.lit !== undefined ? put(x.lit) : parts.push({ ...x })));
      else put(/^\\[^]/.test(all) ? all[1] : all);
      i += all.length;
    }
    return parts;
  }

  // ---- what stands in the rest

  // A value as a site will get it. What a name holds that this line did not give only
  // the shell knows that runs it.
  const asSaid = (parts) => parts.map((p) => p.lit ?? (p.key ? KEY : p.told.includes(UNKNOWN) ? UNKNOWN : MADE)).join('');
  const inner = (parts) => parts.map((p) => (p.lit !== undefined ? p.lit.replace(/[$`"\\]/g, '\\$&') : p.key ? 'x' : `\${${p.some}}`)).join('');
  function say(parts) {
    if (!isText(parts)) return `"${inner(parts)}"`;
    const t = textOf(parts);
    return t.startsWith(`${home}/`) ? `~/${quote(t.slice(home.length + 1))}` : quote(t);
  }
  function paper(parts) {
    const plain = isText(parts);
    const body = plain ? textOf(parts) : inner(parts).replace(/\\"/g, '"');
    let end;
    do end = `E${papers += 1}`; while (body.split('\n').includes(end));
    return [` <<${plain ? `'${end}'` : end}`, `\n${body}${end}`];
  }

  // How a word begins, where that is certain.
  const begin = (v) => need(v[0].lit);

  // ---- files

  const fileOf = (parts, now) => {
    const t = textOf(parts);
    if (!t || /[*?[\]{}#\n]/.test(t)) no();
    // - is what comes in, and that may be a key.
    return t === '-' ? no() : path.isAbsolute(t) ? t : `${need(now.dir)}/${t}`;
  };
  // What a line writes into a file is kept by its path, among the names. The rest
  // lies there already.
  const keyOf = (p) => about.really(path.normalize(p)).normalize('NFC').toLowerCase();
  const lies = (p, now) => (now.names.has(keyOf(p)) ? now.names.get(keyOf(p)) || [UNKNOWN] : [{ file: p }]);
  const NAME_VALUE = /^[ \t]*(?:export[ \t]+)?([A-Za-z_]\w*)[ \t]*=[ \t]*(["']?)(.*)\2[ \t\r]*$/;
  // What comes out of a file: a key, lines of names with keys, or a text that
  // goes to no site.
  function outOf(parts, now) {
    const p = fileOf(parts, now);
    const place = about.place(p);
    if (!place) return { ...ELSE, told: lies(p, now) };
    if (place.kind === 'token') return { ...ELSE, key: [place.name] };
    const all = { ...ELSE, whole: true, at: [p] };
    if (place.kind !== 'env') return { ...all, key: ['?'], site: place.site };
    return picked({ ...all, lines: (about.text(p) || '').split('\n') }, null);
  }
  // grep NAME .env leaves the lines with that name. A line that is not read, as a
  // remark with an old key in it, may hold any key.
  function picked(f, find) {
    if (!f.lines) return f;
    const lines = find ? f.lines.filter((l) => find.test(l)) : f.lines;
    const keys = lines.map((l) => NAME_VALUE.exec(l) || []).filter(([, name, , v]) => name && about.secret(name, v));
    const key = union(keys.map(([, name]) => name), about.far || lines.some((l) => !NAME_VALUE.test(l) && /[^\s#]/.test(l)) ? ['?'] : []);
    return { ...f, lines, key: key.length ? key : undefined };
  }
  const both = (a, b) => (!a ? b : { of: union(a.of, b.of), told: union(a.told, b.told), whole: a.whole || b.whole, ...(a.key || b.key ? { key: union(a.key || ['?'], b.key || ['?']), site: a.site === b.site ? a.site : null, at: union(a.at || [], b.at || []) } : {}) });

  // NAME=value and nothing else.
  const SETTING = /[ \t]*(?:#[^\n]*|(?:export[ \t]+)?([A-Za-z_]\w*)=(?:'([^']*)'|"([^"$`\\!]*)"|(?!=)((?:[\w./@%+,=?#-]|:(?!=))*))[ \t]*(?:(?<=[ \t])#[^\n]*)?)?(?:\n|$)/y;
  function load(parts, now) {
    const t = textOf(parts);
    const p = fileOf(parts, now);
    // sh looks for a name without a / where the programs lie, first.
    if (!t.includes('/') && (about.env.PATH || '').split(':').some((d) => d && about.text(path.join(d, t)) !== null)) no();
    const place = about.place(p);
    const set = now.ran || DOCUMENT.test(p) ? null : settings(p);
    // Another computer's settings: every name may have what it holds from there.
    if (about.far && place && place.kind === 'env' && !now.ran) { now.names.clear(); now.loaded = union(now.loaded || [], [p]); }
    // A name with several lines goes nowhere.
    else if (set) for (const [name, v] of set) { now.names.set(name, /[\0-\x1f\x7f]/.test(v) ? null : about.secret(name, v) ? [{ key: [name], at: [p] }] : [{ lit: v }]); given.add(name); }
    // A script of its own: afterwards nothing is certain about any name.
    else { if (place || now.fed) no(); starts(now); now.lost = true; return { text: `. ${say([{ lit: p }])}` }; }
    now.hot = true;
    return {};
  }
  function settings(p) {
    const text = about.text(p);
    if (text === null || /[\r\0]/.test(text)) return null;
    const all = [];
    for (SETTING.lastIndex = 0; SETTING.lastIndex < text.length;) {
      const m = SETTING.exec(text);
      if (!m || LISTENED.test(m[1])) return null;
      if (m[1]) all.push([m[1], m[2] ?? m[3] ?? m[4]]);
    }
    return all;
  }

  // ---- commands

  // The answer: whether it can't fail.
  function pipe(all, now, out) {
    if ((steps += all.length) > 2000) no();
    if (all.some((c) => about.made(lone(c.words[0])))) no();
    // It goes by names too: BASE_URL and REPO say where it takes the program from.
    if (installs(all)) { if (now.fed || given.size) no(); calls += 1; starts(now); tell(out, now, 'true'); out.came = both(out.came, ELSE); return false; }
    const got = [];
    const { ran, fed } = now;
    const [had, before] = [sends.length, saved.length];
    for (const c of all) { got.push(run(c, (got.at(-1) || {}).came, now, out, all.length === 1)); now.fed = true; }
    now.fed = fed;
    // Where the answers go that come out of this pipe.
    for (const x of sends.slice(had)) x.into = union(x.into, saved.slice(before));
    // All in a pipe run at the same time.
    if (all.length > 1 && !ran && now.ran && now.said) no();
    const r = got.at(-1);
    const came = r.came || { of: [], told: [] };
    const text = got.map((g) => g.text).filter(Boolean).join(' | ') + got.map((g) => g.doc).join('');
    // A look at this computer's own server is judged by itself. What takes a key
    // out of a file for a name is no part of the rest, so nothing else may run there.
    if (came.key && out !== rest && !got.every((g) => g.shows)) no();
    if (out === rest && got[0].looks && got.every((g, k) => !k || g.shows)) apiece.push(text);
    else if (text && (out === rest || !came.key)) tell(out, now, text);
    if (now.lost) now.dir = out.at = null;
    out.came = both(out.came, came);
    return Boolean(r.sure && all.length === 1);
  }
  const givenBy = (word) => { const [first, ...more] = word; const m = first.bare && /^([A-Za-z_]\w*)=([^]*)$/.exec(first.lit); return m && [m[1], [{ lit: m[2], bare: true }, ...more]]; };
  function give([name, word], now, out, said = '') {
    // The sh of older systems parts what stands behind export at its blanks.
    const parted = said && word.some((p) => (p.name || p.sub) && !p.quoted);
    // zsh: A==ls and A=x:=ls hold where ls lies.
    if (/(?:^|:)=/.test(word.map((p) => (p.bare ? p.lit : p.lit ? 'x' : '')).join(''))) no();
    const v = value(word, now, out, true);
    // Another place for programs: no key is used behind that.
    if (name === 'PATH') { if (v.length !== 2 || !/:$/.test(v[0].lit) || v[1].some !== 'PATH') no(); given.add(name); starts(now); tell(out, now, `${said}PATH=${say(v)}`); return; }
    if (!mayGive(name)) no();
    if (parted && v.some((p) => !p.key && !/^[\w./:@%+,-]*$/.test(p.lit ?? ' '))) no();
    if (v.some((p) => p.key)) now.hot = true;
    else if (isText(v)) tell(out, now, `${said}${name}=${say(v)}`);
    now.names.set(name, v);
    given.add(name);
  }

  // One command. came: what the one before it hands over. alone: it stands in no
  // pipe. The answer: its text for the rest and what comes out of it.
  function run(c, came, now, out, alone) {
    const only = alone && !c.out && !c.doc && !c.aside;
    if (givenBy(c.words[0])) {
      if (!only) no();
      for (const w of c.words) give(givenBy(w) || no(), now, out);
      return { sure: !c.words.some((w) => w.some((p) => p.sub)) };
    }
    const name = need(lone(c.words[0]));
    const args = name === 'export' ? [] : c.words.slice(1).map((w) => value(w, now, out));
    // zsh: - cd x is cd x.
    if (!/^[\w./][\w./+-]*$/.test(name)) no();
    if (name === 'export') {
      if (!only || c.words.length < 2) no();
      for (const w of c.words.slice(1)) { if (givenBy(w)) give(givenBy(w), now, out, 'export '); else { const known = textOf(value(w, now, out)); if (!/^\w+$/.test(known) || !mayGive(known)) no(); } }
      return { sure: true };
    }
    if (name === 'set') {
      if (!only || !args.length || !args.every((v) => /^(?:[-+][aeu]+o?|[-+]o|allexport|errexit|nounset|pipefail)$/.test(textOf(v)))) no();
      now.strict = now.strict || args.some((v) => /^-\w*e|^errexit$/.test(textOf(v)));
      return { sure: true };
    }
    if (name === 'source' || name === '.') return only && args.length === 1 ? load(args[0], now) : no();
    if (name === 'cd') {
      if (!only || args.length !== 1 || about.env.CDPATH || /^-/.test(textOf(args[0]))) no();
      now.dir = path.normalize(fileOf(args[0], now)).replace(/(.)\/$/, '$1');
      return { sure: !now.ran && about.entries(now.dir) !== null };
    }
    // bash -lc 'text' is a line of its own. What its names hold is not known.
    if (only && args.length === 2 && /^(?:ba|z)?sh -l?c$/.test(`${name} ${isText(args[0]) && textOf(args[0])}`) && isText(args[1])) { group(read(textOf(args[1])), now, out, { names: new Map([...now.names].filter(([k]) => k[0] === '/')), strange: [...given] }); return {}; }
    const doc = c.doc && bodyOf(c.doc, now);
    // A key goes into the header of a call, and through what only shows it.
    if ([...(name === 'curl' ? [] : args.flat()), ...(doc || [])].some((p) => p.key)) no();
    if (doc) came = { of: from(doc), told: [asSaid(doc), ...madeOf(doc)] };
    const to = c.out && value(c.out.to, now, out);
    const nowhere = to && isText(to) && textOf(to) === '/dev/null';
    const r = name === 'curl' ? call(args, came, now) : name === 'ssh' ? server(args, doc, came, now) : takes(name, args, came, now) || shows(name, args, came, now) || other(name, args, doc, to, came || !now.fed ? now : no());
    if (came && came.key && !r.shows) no();
    if (((to && !nowhere) || c.aside) && r.came.key) no();
    if (to && !nowhere && !r.other) { document(to, now); saved.push(fileOf(to, now)); now.names.set(keyOf(fileOf(to, now)), c.out.more ? null : r.came.told); }
    const p = to && isText(to) ? textOf(to) : '';
    const writes = name === 'cat' && !args.length;
    // What stands in a text for people is only said, so it stays out.
    if (writes && doc && PROSE.test(p) && !AUTOPILOT.test(p) && isText(doc) && !about.hides(textOf(doc))) hush(now);
    else if (doc && !r.told) {
      // set( is no command in these languages.
      const [sign, body] = paper(c.doc.plain && /^(?:python3?|node)$/.test(name) ? [{ lit: doc[0].lit.replace(/\bset\(/g, 'list(') }] : doc);
      r.text += sign;
      r.doc = body;
    }
    r.text += c.marks.map((m) => ` ${m || `${c.out.more ? '>>' : '>'} ${AUTOPILOT.test(p) ? 'state.md' : say(to)}`}`).join('');
    if (to && !nowhere) { r.came = { of: [], told: [] }; r.looks = false; }
    return r;
  }
  // Only documents, data and pictures, and nothing that hides. A link in a project
  // can lead anywhere.
  const document = (to, now) => { const p = fileOf(to, now); if ([p, about.really(p)].some((q) => !AUTOPILOT.test(q) && (!DOCUMENT.test(q) || about.followed(q) || /\/\.[\w-]/.test(`/${path.relative(home, q)}`)))) no(); };

  // Whether the values that come out stand like that in what goes in.
  const sameWords = (name, find, flags) => (name === 'jq' ? /^(?:[\s{}[\]:,.\w$-]|"[^"\\]*")*$/.test(find) : /^(?:cat|grep|head|sort|tail|uniq)$/.test(name) && !flags.some((t) => /^-\w*c/.test(t)));

  function shows(name, args, came, now) {
    const text = [name, ...args.map(say)].join(' ');
    const of = from(args.flat());
    const told = union(args.map(asSaid), madeOf(args.flat()));
    if (!SHOWS[name]) return null;
    if (name === 'echo' || name === 'printf') {
      // How printf writes stands in its first word, and %n gives a name a value.
      const how = name === 'printf' && need(args[0]);
      if (how && (!/^[^-]/.test(begin(how)) || (args.length > 1 && /%[^%A-Za-z]*[hjlLtz]*n/.test(textOf(how))))) no();
      if (how ? /[%\\](?!s(?:\\n)?$|n$)/.test(asSaid(how)) : told.some((t) => /\\[0-7xc]/.test(t))) told.push(UNKNOWN);
      return { text, came: { of, told }, sure: true, shows: true };
    }
    const [may, takes_] = SHOWS[name];
    const files = [];
    const flags = [];
    for (let k = 0; k < args.length; k += 1) {
      const first = args[k][0].lit;
      // tail +1 and sort +1 are old ways to write an option.
      if (/^\+/.test(first) && /^(?:tail|sort|uniq)$/.test(name)) no();
      if (!/^-./.test(first)) { files.push(args[k]); continue; }
      const t = textOf(args[k]);
      if (!may.test(t)) no();
      flags.push(t);
      if (takes_ && takes_.test(t)) k += name === 'jq' ? 2 : 1;
    }
    if (name === 'date') { if (files.some((v) => !/^\+/.test(textOf(v)))) no(); return { text, came: { of, told: [text] }, shows: true }; }
    if (name === 'sleep' || name === 'true') return { text, came: { of: [], told: [] }, sure: name === 'true', shows: true };
    // The first word of grep, jq and tr says what is looked for.
    const find = /^(?:grep|jq)$/.test(name) ? textOf(need(files.shift())) : null;
    if (name === 'tr') files.length = 0;
    if (name === 'jq' && /\benv\b|\$ENV|\b(?:import|include|input_filename|get_search_list)/.test(find)) no();
    if (name === 'uniq' && files.length > 1) no();
    let f = files.map((v) => outOf(v, now)).reduce(both, null) || came || (name === 'jq' && flags.some((t) => /^-\w*n/.test(t)) ? { of: [], told: [] } : no());
    f = { ...f, of: union(f.of, of), told: union(f.told, told, sameWords(name, find, flags) ? [] : [UNKNOWN]) };
    if (name === 'grep' && !flags.some((t) => /^-\w*[vABC]/.test(t)) && /^\^?\w{3,}=?$/.test(find)) f = { ...picked(f, new RegExp(find, flags.some((t) => /i/.test(t)) ? 'i' : '')), whole: false };
    f.json = name === 'jq' && !flags.some((t) => /^-\w*[rj]/.test(t));
    // debug and stderr would show it.
    if (name === 'jq') { if (f.key && !FIELD.test(find)) no(); f.whole = false; }
    // Behind cut, tr, cat -n or head -c these are other lines.
    if (!/^(?:cat|grep|head|sort|tail|uniq)$/.test(name) || flags.some((t) => !/^-(?:[iEFsh]+|[nq]?\+?\d+|n)$/.test(t)) || (name === 'cat' && flags.length)) f.lines = null;
    return { text, came: f, shows: true };
  }

  // python3 -c and node -e that take one field out of a login or an answer, and
  // the login that a program prints.
  function takes(name, args, came, now) {
    const said = args.every(isText) ? args.map(textOf) : [];
    const text = [name, ...args.map(say)].join(' ');
    const own = LOGIN[[name, ...said].join(' ')];
    if (own) return came ? no() : { text, came: { ...ELSE, key: [own] }, shows: true };
    if (!/^(?:python3?|node)$/.test(name) || said.length !== 2 || said[0] !== (name === 'node' ? '-e' : said[1] === 'json.tool' ? '-m' : '-c')) return null;
    // A folder without a file named __init__ comes after its own.
    const loads = (f) => PY_OWN.test(f) && (/\./.test(f) || (about.entries(`${now.dir}/${f}`) || []).some((x) => /^__init__\./.test(x)));
    const lies = () => name !== 'node' && (now.ran || need(about.entries(need(now.dir))).some(loads));
    if (said[0] === '-m') { if (!came) no(); return lies() ? null : { text, came }; }
    for (const shape of TAKES) {
      const m = shape.exec(said[1]);
      if (!m || !FIELD.test(m.groups.field) || (name === 'node') !== /require/.test(said[1]) || lies()) continue;
      const f = m.groups.file ? outOf([{ lit: m.groups.file.replace(/^~(?=\/)/, home) }], now) : need(came);
      return { text, came: { ...f, whole: false }, shows: true };
    }
    return null;
  }

  // Whether git or gh changes no file and starts nothing. git push to a folder runs
  // what lies in there, and so does an added remote.
  function quiet(name, args, said, now) {
    if (!QUIET.test([name, ...said].join(' '))) return false;
    if (name === 'gh') return !said.some((t) => /^--(?:web|editor|clone|recover)\b|^-[a-z]*[ew]/.test(t));
    if (name !== 'git') return true;
    const [which, ...more] = said;
    if (which === 'remote') return /^(?:-v ?)?(?:(?:get-url|show)(?: [\w./-]+)*)?$/.test(more.join(' '));
    // What only the run will tell may be an option too.
    const fine = (t, k) => {
      const [first] = args[k + 1];
      if (first.some && !first.ask) return /^(?:-[a-z]*m|--message)$/.test(more[k - 1]);
      if (!/^-/.test(first.lit)) return true;
      const [, long, name] = /^-(-?)([^=]*)/.exec(isText(args[k + 1]) || first.lit.includes('=') ? first.lit : '--?');
      return !long || !name || TAME.has(name);
    };
    if (!more.every(fine)) return false;
    if (which !== 'push') return true;
    const to = more.find((t) => !/^-/.test(t));
    const folder = (dir) => (about.entries(dir) || []).some((f) => f === to || f === `${to}.git`) || (dir !== path.dirname(dir) && folder(path.dirname(dir)));
    return more.every((t) => !/^-[^-]/.test(t) || /^-[dfnquv46]+$/.test(t)) && (to === undefined || (/^[\w-]+$/.test(to) && Boolean(now.dir) && !about.far && !folder(now.dir)));
  }

  // Any other program. It may change every file, so no key is used behind it, and
  // it starts before a key has a name.
  function other(name, args, doc, to, now) {
    if (OWN_WORDS.has(name)) no();
    const said = args.map((v) => (isText(v) ? textOf(v) : ''));
    const line = [name, ...said].join(' ');
    if (to || !quiet(name, args, said, now) || (now.opened.length && /^(?:gh|git push)\b/.test(line))) starts(now);
    const [which, option] = SAYS[name] || [];
    const says = which && which.test(said[0]);
    const told = says && doc && isText(doc) && !about.hides(textOf(doc)) && /^(?:-F|--file|--body-file|--notes-file)$/.test(said.at(-2)) && said.at(-1) === '-';
    const only = (v, k) => says && isText(v) && option.test(said[k - 1]) && !about.hides(said[k]);
    if (told || args.some(only)) hush(now);
    // A new folder changes nothing, unless it takes the place of a file or lets others write in it.
    const folders = name === 'mkdir' && said.every((t) => /^(?:-p|(?!-)(?:.*\/)?\.?[\w-]+\/?)$/.test(t));
    return { text: folders ? 'true' : [name, ...args.map((v, k) => (only(v, k) ? 'x' : say(v)))].join(' '), came: ELSE, other: true, told };
  }

  // curl of an official installer, and a shell that runs what comes.
  function installs(all) {
    const said = (c) => (!c.out && !c.doc && c.words.every((w) => w.every((p) => p.lit !== undefined)) ? c.words.map((w) => w.map((p) => p.lit).join('')) : []);
    const fetches = (c) => official(said(c)) && !about.made(said(c)[0]);
    if (all.length === 2) return fetches(all[0]) && RUNS_IT.test(said(all[1]).join(' '));
    const [{ words, out, doc }] = all;
    if (words.length < 3 || out || doc) return false;
    const [{ sub, quoted } = {}, ...more] = words[2].filter((p) => p.lit !== '');
    return Boolean(sub && quoted && !more.length && /^(?:\/bin\/)?(?:sh|bash|zsh) -c$/.test(`${lone(words[0])} ${lone(words[1])}`) && words.slice(3).every((w) => /^(?:|--|--unattended)$/.test(w.map((p) => p.lit).join('')))
      && sub.length === 1 && sub[0].pipe && sub[0].pipe.length === 1 && fetches(sub[0].pipe[0]));
  }

  // ssh host 'text': what is typed there runs there. Nothing of here goes along.
  function server(args, doc, came, now) {
    const said = args.map(textOf);
    let k = 0;
    for (; /^-/.test(said[k]); k += 1) {
      if (/^-[Ttq46]+$/.test(said[k])) continue;
      const [, option, joined] = /^-([poil])(.*)$/.exec(said[k]) || no();
      const v = joined || need(said[k += 1]);
      if (option === 'o' && !/^(?:ConnectTimeout=\d+|BatchMode=yes|StrictHostKeyChecking=(?:accept-new|yes)|ServerAlive\w+=\d+|IdentitiesOnly=yes)$/.test(v)) no();
    }
    // It goes on with reading options behind the host.
    if (!/^(?:[\w.-]+@)?[A-Za-z\d][\w.-]*$/.test(said[k] || '') || /^-/.test(said[k + 1]) || (now.fed && !doc)) no();
    const told = [said.slice(k + 1).join(' '), doc ? textOf(doc) : ''].filter((x) => x.trim());
    if (!told.length || told.some(about.hides) || now.hangs.length) no();
    const on = args.slice(0, k + 1).map(say).join(' ');
    for (const text of told) { there.push({ text, on }); counts(text); }
    return { text: `ssh ${on} true`, came: ELSE, told: true };
  }

  // curl: which addresses it goes to, what it takes along and what it signs in with.
  function call(args, came, now) {
    calls += 1;
    const [kept, to, keys, signs, also, along] = [['curl'], [], [], [], [], []];
    const outputs = [];
    let asks = '';
    // What is said there: the name of a field, null for what a text is made of, and
    // the text.
    const [urls, told, data] = [[], [], new Set()];
    const tells = (name, v) => told.push([name, asSaid(v)], ...madeOf(v).map((t) => [null, t]));
    let [follows, input, files, way, query, asIs, parts, tries] = [about.set(/^[ \t]*(?:-{0,2}location|-\w*L)/m), false, 0, '', false, false, false, about.set(/^[ \t]*-{0,2}retry/m)];
    const plainly = (v) => { if (v.some((p) => p.key)) no(); along.push(...from(v)); };
    const sign = (how, v) => { signs.push(how); keys.push(...v.filter((p) => p.lit === undefined)); };
    const asSigned = (v) => v.map((p) => p.lit ?? KEY).join('').trim();
    const file = (v) => { if (textOf(v) === '-') { input = true; return null; } files += 1; if (about.place(fileOf(v, now))) no(); document(v, now); return fileOf(v, now); };
    // A new line in an address or a header begins another header.
    const upright = (v) => { if (v.some((p) => /[\0-\x1f\x7f]/.test(p.lit))) no(); };
    const certain = (v) => { upright(v); if (v.some((p) => p.some && !p.ask)) no(); plainly(v); };
    const behind = (v, n) => [{ ...v[0], lit: v[0].lit.slice(n) }, ...v.slice(1)].filter((p) => p.lit !== '');
    const options = {
      __proto__: null,
      header(v) {
        if (isText(v) && !textOf(v)) return;
        const [all, name] = /^([\w-]+)[ \t]*:/.exec(begin(v)) || no();
        if (LEADS.test(name)) no();
        upright(v);
        if (KEY_HEADER.test(name)) { sign(name.toLowerCase(), behind(v, all.length)); also.push([`${name}:`, asSigned(behind(v, all.length))]); } else { certain(v); told.push([`${name}:`, asSaid(behind(v, all.length)).trim()]); kept.push('-H', say(v)); }
      },
      // Without a : it asks for a password and shows what it has.
      user(v) { if (!v.some((p) => /:/.test(p.lit))) no(); sign('authorization', v); also.push(['user:', asSigned(v)]); },
      output(v) { outputs.push(v); kept.push('-o', say(v)); },
      'write-out': (v) => { if (SHOWN.test(textOf(v))) no(); kept.push('-w', say(v)); },
      url: (v) => address(v),
      form(v) {
        // name=( opens a part with parts of its own.
        const [all, name, mark] = /^([\w.[\]-]+)=(?!\()([@<]?)/.exec(begin(v)) || no();
        // ;headers=@file sends a file along, and so does @one,two.
        const [, what, more] = /^([^;]*)((?:;(?:type|filename)=[\w./+-]+)*)$/.exec(textOf(v).slice(all.length)) || no();
        const p = mark ? file(!/[,"\\]/.test(what) ? [{ lit: what }] : no()) : null;
        way = 'POST';
        const own = mark === '@';
        told.push(...[`${mark}${p || what}${more}`, ...(p ? lies(p, now).map((t) => (t.file ? { ...t, own } : t)) : [])].map((t) => [name, t]));
        kept.push('-F', say(v));
      },
    };
    // @file and name@file stand for what is in a file.
    const body = (name, v) => {
      const front = name === 'data-raw' || v[0].json || v[0].ask ? '' : begin(v);
      const m = name === 'data-urlencode' ? /^[\w.-]*@/.exec(front) || (front.includes('=') ? null : no()) : /^@/.exec(front);
      way = way || 'POST';
      const before = told.length;
      if (m) { const p = file(behind(v, m[0].length)); if (p) told.push(...lies(p, now).map((t) => [m[0].slice(0, -1), t])); } else {
        plainly(v);
        const [all, field] = (name === 'data-urlencode' && /^([\w.[\]-]*)=/.exec(front)) || ['', ''];
        tells(field, all ? behind(v, all.length) : v);
      }
      for (const x of told.slice(before)) data.add(x);
      kept.push(`--${name}`, say(v));
    };
    // https://host/ has to be certain. What comes behind it may be a key.
    const address = (v) => {
      upright(v);
      const [all, scheme = '', host] = /^(https?:\/\/)?([\w.-]+(?::\d+)?|\[[\da-f:.]+\](?::\d+)?)(?=[/?]|$)/i.exec(begin(v)) || no();
      if (all.startsWith('-') || (all === v[0].lit && v.length > 1)) no();
      const h = need(about.hostOf(scheme + host));
      to.push({ host: h, safe: /^https:/i.test(scheme) || about.near(h) });
      // curl shows an address that it can't read.
      if (v.some((p) => p.key)) sign('address', v.some((p) => /[{}[\]\s]/.test(p.lit)) ? no() : v.filter((p) => p.key));
      // text=$KEY is for everybody who can read the text there.
      v.reduce((t, p) => (p.key && t.includes('?') && !KEY_FIELD.test(t) ? no() : t + p.lit), '');
      along.push(...from(v.filter((p) => !p.key)));
      urls.push(asSaid(v));
      // curl makes a call of each part of {a,b} and [1-9].
      parts = parts || [asSaid(behind(v, all.length)), ...madeOf(v)].some((t) => /[[{]/.test(t));
      told.push(...madeOf(v).map((t) => [null, t]));
      kept.push(say(v));
    };
    for (let k = 0; k < args.length; k += 1) {
      const v = args[k];
      const t = v[0].lit;
      if (!/^-./.test(t)) { address(v); continue; }
      let name;
      let has = null;
      if (t.startsWith('--')) name = need(v.length === 1 && t.slice(2));
      else {
        for (let j = 1; j < t.length; j += 1) {
          name = need(SHORT[t[j]]);
          if (!FLAGS.has(name)) { if (j < t.length - 1 || v.length > 1) has = behind(v, j + 1); break; }
          flag(name);
        }
        if (FLAGS.has(name)) { if (v.length > 1) no(); continue; }
      }
      if (FLAGS.has(name)) { flag(name); continue; }
      if (!VALUES.has(name)) no();
      has = has || need(args[k += 1]);
      if (options[name]) options[name](has);
      else if (/^(?:data|json)/.test(name)) body(name, has);
      else if (name === 'user-agent') { certain(has); told.push(['User-Agent:', asSaid(has)]); kept.push('-A', say(has)); }
      else { if (!/^[\w.-]+$/.test(textOf(has))) no(); if (name === 'request') asks = textOf(has); tries = tries || name === 'retry'; kept.push(`--${name}`, say(has)); }
    }
    function flag(name) { follows = follows || name === 'location'; query = query || name === 'get'; asIs = asIs || name === 'globoff'; if (name === 'head' || name === 'get') way = name === 'get' ? 'GET' : 'HEAD'; kept.push(`--${name}`); }
    if (!to.length) no();
    if (input) { if (!came) no(); along.push(...came.of); told.push(...came.told.map((t) => ['', t])); }
    const sites = union(to.map((d) => d.host));
    // What one site answers to a key goes to no other one. A file may hold it.
    if (files) along.push(...now.opened);
    if (along.some((s) => sites.some((h) => h !== s))) no();
    // Neither does whether something stands in it: grep -q a && curl …/a. A key is
    // for its own service, and a question says where it goes.
    if (!signs.length && to.some((d) => !about.near(d.host) && now.hangs.some((s) => s !== d.host))) no();
    if (signs.length) {
      // Every address of a call gets all that it signs in with.
      if (sites.length > 1 || now.ran || to.some((d) => !d.safe)) no();
      now.opened = union(now.opened, sites);
      // A site may send curl on to another one. Only these stay behind then.
      // The settings of curl may tell the next site the address of the one before.
      if (follows && signs.some((s) => s !== 'authorization' && (s !== 'address' || about.set(/;auto/)))) no();
      // An answer may have several lines, and the second begins another header. So it
      // goes along with no other key.
      if (keys.some((p) => p.some && !p.ask) && (keys.length > 1 || signs.length > 1)) no();
      const [names, lie] = [[], []];
      for (const p of keys) {
        // What a site gave goes back to it, and a login to where it belongs.
        const mine = p.some && !p.ask ? (p.of.length === 1 ? p.of[0] : no()) : p.site;
        const own = p.key && p.site === undefined;
        lie.push(...(own ? p.key : ['']).flatMap((n) => (p.at || []).map((f) => [n, f])));
        if (own) names.push(...p.key);
        else if (p.ask) names.push(p.ask);
        else if (!sites.every((h) => h === mine || (p.key && belongs(h, mine)))) no();
      }
      if (names.includes('?')) no();
      // The file of a body is read for whoever judges it. A long one stays unread.
      const words = told.map(([name, t]) => [name, t.file ? about.sent(t.file, t.own) ?? UNKNOWN : t]);
      if (words.some(([, t]) => t.length > 1e6)) no();
      // With -G the data stands in the address. A file there is no look at anything.
      if (query && told.some(([, t]) => t.file)) no();
      const asked = words.filter(([name], k) => query && name !== null && data.has(told[k]));
      const goesTo = urls.map((url) => asked.reduce((u, [name, t]) => `${u}${u.includes('?') ? '&' : '?'}${name && `${name}=`}${t}`, url));
      sends.push({ names: union(names), files: lie, site: sites[0], typed: !keys.length, follows, into: [], call: { way: (asks || way || 'GET').toUpperCase(), urls: goesTo, told: words.filter((x) => !asked.includes(x)), also } });
      for (const x of callsOf(sends.at(-1))) counts(x, (parts && !asIs) || tries ? 2 : 1);
    }
    const saves = outputs.filter((v) => textOf(v) !== '/dev/null');
    for (const v of saves) { document(v, now); saved.push(fileOf(v, now)); now.names.set(keyOf(fileOf(v, now)), null); }
    const looks = sites.every(about.here) && !signs.length && !along.length && !files && !input && !saves.length;
    return { text: kept.join(' '), came: { of: signs.length ? sites : union(along), told: [UNKNOWN] }, looks };
  }

  const rest = { texts: [], at: about.dir, came: null };
  try {
    list(read(src), [{ names: new Map(), dir: about.dir, hot: false, ran: false, behind: false, said: false, lost: false, opened: [], hangs: [], strict: false, strange: [], loaded: null }], rest);
  } catch (e) {
    if (e instanceof NotPlain || e instanceof RangeError) return null;
    throw e;
  }
  const once = (all) => [...new Map(all.map((x) => [JSON.stringify(x), x])).values()];
  return { here: [rest.texts, ...once(apiece).map((t) => [t])].filter((x) => x.length), there: once(there).map((x) => ({ ...x, again: twice(x.text) })), sends: once(sends).map((x) => ({ ...x, call: { ...x.call, again: callsOf(x).some(twice) } })), calls: calls > 0 };
}

module.exports = { lift, read, official, NotPlain };
