'use strict';

// How Sentinel's folder check opens each kind of file: zip, Office, PDF,
// email, mailbox, notes, shortcuts, photos and saved pages. Each reader looks
// for ways the file itself attacks, then hands the words inside to
// lib/sentinel-folder-text.js. Nothing is run and nothing is fetched.
//
// checkBytes(name, buf, add, ctx) returns { read, why }:
//   full     every part was read
//   outside  some of it is a kind of content it does not read; why is a key
//            of UNREAD in lib/sentinel-folder.js
//   none     it could not be read at all
//
// add(rule, hit): hit.key is the thing that was found (the command, the link,
// the program's fingerprint), so the same thing is the same finding tomorrow
// and another thing is another one. A hit in a file inside this one also has
//   inside  that file's name, or the subject of an email in a mailbox
//   others  how many other files (in a mailbox, emails) are in there with it
//   sha     its SHA-256
// ctx.inner, when it is an array, gets the SHA-256 of every file inside.
// ctx.until, when set, is the time (ms) at which reading has to stop.

const crypto = require('crypto');
const path = require('path');
const zlib = require('zlib');
const agents = require('./sentinel-agents');
const words = require('./sentinel-folder-text');
const { readPdf, pdfLines, roomFor, take, unpack } = require('./sentinel-pdf');

const { cleanName, textHits, linkHits, hiddenMarks, ordersForAi, pageHits, unxml, siteOf, hostOf, lookalikeHost, imitates, nearly, FILE_LIKE, CODE_EXT } = words;

// Endings people read as "a document", and endings that run.
const DOC_EXT = 'pdf|docx?|xlsx?|pptx?|txt|rtf|csv|odt|ods|pages|numbers|key|jpe?g|png|gif|heic|webp|bmp|tiff?|mp3|mp4|mov|wav|zip|html?|eml|ics';
const RUNS_EXT = 'exe|scr|com|pif|bat|cmd|vbs|vbe|jse|wsf|wsh|hta|msi|msc|cpl|lnk|reg|gadget';
const SCRIPT_EXT = 'js|ps1|jar|sh|command|app|py|scpt|desktop|apk';
const TWO_ENDINGS = new RegExp(`\\.(?:${DOC_EXT})[\\s._-]*\\.(?:${RUNS_EXT})$`, 'i');
const TWO_ENDINGS_SCRIPT = new RegExp(`\\.(?:${DOC_EXT})[\\s_-]*\\.(?:${SCRIPT_EXT})$`, 'i');
const SPACED_ENDING = new RegExp(`\\s{4}\\.(?:${RUNS_EXT}|${SCRIPT_EXT})$`, 'i');
const RUNS = new RegExp(`\\.(?:${RUNS_EXT})$`, 'i');
const RUNS_INSIDE = new RegExp(`[^\\0-\\x1f\\\\/:*?"<>|]\\.(?:${RUNS_EXT}|js|ps1|jar)\\0`, 'i');
const IS_DOC = new RegExp(`\\.(?:${DOC_EXT}|docm|xlsm|pptm)$`, 'i');
const MEDIA = /\.(?:jpe?g|png|gif|heic|webp|bmp|tiff?|ico|icns|mp3|mp4|m4a|mov|wav|avi|mkv|ogg|webm|flac|ttf|otf|woff2?)$/i;
// U+202E writes the rest of a name backwards: "invoice[202E]fdp.exe".
const FLIPPED_NAME = /[\u202a-\u202e\u2066-\u2069]/;
// A shortcut or script that reaches for a shell or the internet.
const STARTS_SHELL = /\b(?:powershell|pwsh|cmd(?:\.exe)?\s+\/[ck]|mshta|rundll32|regsvr32|wscript|cscript|certutil|bitsadmin|msiexec\s+\/i\s*http)/i;

const starts = (buf, ...bytes) => bytes.every((b, i) => buf[i] === b);
const shaOf = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const squash = (s) => String(s).replace(/\s+/g, ' ').trim();

function isProgram(buf) {
  if (starts(buf, 0x4d, 0x5a) && buf.length > 64) { // MZ, then PE where the header says it is
    const at = buf.readUInt32LE(60);
    return at + 4 > buf.length || buf.toString('latin1', at, at + 2) === 'PE';
  }
  if (starts(buf, 0x7f, 0x45, 0x4c, 0x46)) return true; // ELF
  const magic = buf.length >= 8 ? buf.readUInt32BE(0) : 0;
  if ([0xfeedface, 0xfeedfacf, 0xcefaedfe, 0xcffaedfe].includes(magic)) return true; // Mach-O
  return magic === 0xcafebabe && buf.readUInt32BE(4) < 20; // Mach-O for several chips
}

function decodeText(buf) {
  if (starts(buf, 0xff, 0xfe)) return buf.toString('utf16le', 2);
  if (starts(buf, 0xfe, 0xff)) return Buffer.from(buf.subarray(2, buf.length - (buf.length % 2))).swap16().toString('utf16le');
  if (buf.subarray(0, 65536).includes(0)) return null;
  return buf.toString('utf8');
}

// Runs of plain text in raw bytes, with one or two bytes to a letter.
function readable(buf) {
  const s = buf.toString('latin1');
  const one = s.match(/[\x20-\x7e\t\r\n\x07]{6,}/g) || [];
  const two = (s.match(/(?:[\x20-\x7e\t\r\n\x07]\0){6,}|(?:\0[\x20-\x7e\t\r\n\x07]){6,}/g) || []).map((t) => t.replace(/\0/g, ''));
  return one.concat(two).join('\n').replace(/\x07/g, '\t').replace(/\r\n?/g, '\n');
}

// A name that hides what the file is. thing() is the file's fingerprint, so
// another program under the same name is another finding.
function dressedUp(name, add, ctx, thing) {
  const base = path.basename(name);
  if (FLIPPED_NAME.test(base) || TWO_ENDINGS.test(base) || SPACED_ENDING.test(base) || TWO_ENDINGS_SCRIPT.test(base)) add('program-in-disguise', { key: `program:${thing()}`, detail: 'its real ending is hidden in the name' });
  else if (ctx.mail && RUNS.test(base)) add('program-in-disguise', { key: `program:${thing()}`, title: 'A program arrived by email' });
  else if (ctx.document && (RUNS.test(base) || /\.(?:js|jar|ps1)$/i.test(base))) add('program-in-disguise', { key: `program:${thing()}`, title: 'A program is hidden inside a document' });
  else return null;
  return { read: 'outside', why: 'program' };
}

function checkBytes(name, buf, add, outer = {}) {
  const ctx = outer.room ? outer : { ...outer, depth: 0, room: roomFor(buf.length), known: new Map() };
  return dressedUp(name, add, ctx, () => shaOf(buf)) || readBytes(name, buf, add, ctx);
}

function readBytes(name, buf, add, ctx) {
  const base = path.basename(name);
  const ext = path.extname(base).toLowerCase();
  if (!buf.length) return { read: 'full' };
  if (isProgram(buf)) {
    const key = `program:${shaOf(buf)}`;
    if (IS_DOC.test(base)) add('program-in-disguise', { key, detail: `it says ${ext} but it is a program` });
    else if (ctx.mail) add('program-in-disguise', { key, title: 'A program arrived by email' });
    else if (/^\.(?:scr|pif)$/.test(ext)) add('program-in-disguise', { key, detail: `${ext} files are programs, and almost only viruses still use that ending` });
    return { read: 'outside', why: 'program' };
  }
  if (starts(buf, 0x4c, 0, 0, 0, 0x01, 0x14, 0x02, 0)) return shortcutHits(buf, add);
  if (starts(buf, 0x50, 0x4b, 3, 4) || starts(buf, 0x50, 0x4b, 5, 6)) return zipHits(name, buf, add, ctx);
  if (starts(buf, 0x1f, 0x8b)) return packedHits(base, buf, add, ctx);
  if (buf.length > 512 && buf.toString('latin1', 257, 262) === 'ustar') return tarHits(buf, add, ctx);
  if (starts(buf, 0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1)) return oleHits(buf, add, ctx);
  if (buf.subarray(0, 1024).includes('%PDF-')) return pdfHits(buf, add, ctx);
  if (starts(buf, 0xe4, 0x52, 0x5c, 0x7b, 0x8c, 0xd8, 0xa7, 0x4d)) return oneNoteHits(buf, add);
  if (buf.length > 34816 && buf.toString('latin1', 32769, 32774) === 'CD001') return insideHits(diskFiles(buf, ctx), 'disk image', add, ctx);
  if (starts(buf, 0x37, 0x7a, 0xbc, 0xaf) || starts(buf, 0x52, 0x61, 0x72, 0x21)) return { read: 'none', why: 'packed' };
  if (isMailbox(buf)) return mailboxHits(buf, add, ctx);
  // A zip is read from its end, so one with other bytes in front still opens.
  if (!MEDIA.test(base) && buf.subarray(-65557).includes('PK\x05\x06', 0, 'latin1') && zipList(buf, ctx)) return zipHits(name, buf, add, ctx);
  if (isMacNote(buf) || buf.toString('latin1', 4, 8) === 'Bud1') { textHits(readable(buf), 'note.txt', noLine(add), ctx); return { read: 'full' }; }
  const text = isPicture(buf) ? null : decodeText(buf);
  if (text === null) return photoHits(base, buf, add, ctx);
  take(ctx, text.length);
  if (text.startsWith('{\\rt')) return rtfHits(text, add, ctx);
  // Apple Mail puts the length of an email on a line above it.
  if (ext === '.eml' || (/^(?:\d{1,12}[ \t]*\r?\n)?(?:received|return-path|delivered-to|mime-version|from|date|subject|message-id):/i.test(text) && /^from:/im.test(text.slice(0, 20000)) && /^(?:message-id|mime-version|received):/im.test(text.slice(0, 20000)))) return emailHits(buf[0] > 0xfd ? Buffer.from(text) : buf, add, ctx);
  if (/^\.(?:url|webloc|desktop|library-ms|search-ms|settingcontent-ms|iqy|slk|rdp|terminal|inetloc|fileloc)$/.test(ext)) { shortcutText(ext, text, add, ctx); return { read: 'full' }; }
  if (/^\.(?:ics|vcf)$/.test(ext)) return cardHits(text, base, add, ctx);
  const html = /^\s*(?:<!--[\s\S]{0,2000}?-->\s*)?(?:<!doctype html|<html|<\?xml|<svg|<head|<body)/i.test(text) || /^\.(?:html?|xhtml|svg|mht|hta)$/.test(ext);
  textHits(text, base, add, html ? { ...ctx, tap: null } : ctx);
  hiddenMarks(text, add);
  const installs = startsItself(name, text, add);
  if (html) pageHits(text, base, add, ctx);
  else if (/^\.(?:md|markdown|mdx|txt|rst|csv|tsv|)$/.test(ext)) {
    linkHits([...words.markdownLinks(text), ...words.plainLinks(text)], add, { sites: ctx.sites, sent: ctx.mail });
    words.hiddenComments(text, add);
  } else if (!CODE_EXT.test(base)) linkHits(words.plainLinks(text), add, { sites: ctx.sites });
  // A script saved under a document's name, or one that fetches and runs.
  if (/^#!|^\s*(?:@echo off|<\?php|<job\b|<hta:)/i.test(text) && IS_DOC.test(base) && !/\.(?:txt|html?)$/i.test(base)) add('program-in-disguise', { key: `script:${squash(text)}`, detail: `it says ${ext} but it is a script` });
  else if (/^\.(?:bat|cmd|ps1|vbs|vbe|js|jse|sh|command|hta|wsf|reg)$/.test(ext) && (!/^\.jse?$/.test(ext) || WINDOWS_SCRIPT.test(text))) {
    const sure = brings(text);
    const command = sure || (STARTS_SHELL.test(text) && REACHES_OUT.test(text) ? squash(text.split('\n').filter((l) => STARTS_SHELL.test(l) || REACHES_OUT.test(l)).join('\n')) : '');
    if (command) add('runs-a-command', { key: `run:${command}`, detail: 'it downloads something and runs it', tool: TOOL.test(ext) && (sure ? 'look' : 'note') });
  }
  const sends = /\.[cm]?js$/.test(ext) && TAKES_COOKIES.test(text) && text.match(SENDS_TO);
  if (sends) add('takes-sign-ins', { key: `cookies:${sends[1]}`, site: hostOf(sends[1]) });
  // Quiet unless the project starts this file by itself (see starts below).
  if (ctx.project && !TOOL.test(ext) && (!ext || CODE_EXT.test(base)) && savedAndRun(text)) add('runs-a-command', { key: `saved:${savedAndRun(text)}`, quiet: true });
  return { read: 'full', ...(installs.length ? { starts: installs } : {}) };
}

// People start these by hand, and setting up a project is done with them.
const TOOL = /^\.(?:bat|cmd|ps1|sh|command)$/;
const REACHES_OUT = /https?:|\\\\[\w.]+\\|-e(?:nc|ncodedcommand)?\s+[A-Za-z0-9+/=]{20}/i;
// Windows runs a .js that is opened, and only these words let it do harm there.
const WINDOWS_SCRIPT = /\bnew\s+ActiveXObject\s*\(|\bWScript\.\w+|\bGetObject\s*\(/;

// Only a browser add-on can read the cookies of every site.
const TAKES_COOKIES = /\b(?:chrome|browser)\.cookies\.getAll\b/;
const SENDS_TO = /\b(?:fetch|sendBeacon|open|post|WebSocket)\s*\([^)\n]{0,80}?["'`]((?:https?|wss?):\/\/[^"'`\s]+)/;

// The parts of a text that bring a program from another site and run it, as
// one line, or '' when there are none.
const FETCH_RUN = /(?:\b(?:fetch\s*\(|urlopen\b|https?\.get\b|requests\.get\b|DownloadString\b)[^\n]{0,200}(?:(?<![.\w])(?:eval|exec)\s*\(|\(\s*eval\s*\)|\biex\b)|\b(?:curl|wget)\b[^\n]{0,200}(?:(?<![.\w])eval\s*\(|\biex\b|\|\s*(?:ba|z)?sh\b)|(?:(?<![.\w])(?:eval|exec)\s*\(|\b(?:iex|Invoke-Expression)\b)[^\n]{0,80}\b(?:fetch\s*\(|urlopen\b|https?\.get\b|requests\.get\b|DownloadString\b))/gi;
function fetchesAndRuns(text) {
  const at = agents.downloadRunHits(text);
  const lines = at.length ? text.split('\n') : [];
  return squash([...at.map((h) => lines[h.line - 1]), ...(text.match(FETCH_RUN) || [])].join('\n'));
}

// The same in two steps: a download is saved under a name, and then that name
// is started. Unpacking or moving it is neither.
const SAVES = [
  /\b(?:curl|wget)\b[^\n;&|]{0,400}?\s(?:-[a-z]*o|--output(?:-document)?)[ =]?\s*(?:"([^"\n]+)"|'([^'\n]+)'|([^\s"'&|;]+))/gi,
  /\b(?:curl|wget)\b[^\n;&|>]{0,400}>\s*(?:"([^"\n]+)"|'([^'\n]+)'|([^\s"'&|;]+))/gi,
  /\b(?:iwr|Invoke-WebRequest|Start-BitsTransfer)\b[^\n;|]{0,400}?\s-(?:OutFile|Destination)\s+(?:"([^"\n]+)"|'([^'\n]+)'|([^\s"';]+))/gi,
  /\b(?:DownloadFile|urlretrieve)\s*\([^,\n]{1,400},\s*(?:"([^"\n]+)"|'([^'\n]+)'|([^\s"'),]+))/gi,
  /\b(?:certutil|bitsadmin)\b[^\n]{0,400}\s(?:"([^"\n]+)"|'([^'\n]+)'|([^\s"']+))[ \t]*$/gim,
];
const SAVES_CODE = /\b(?:writeFile(?:Sync)?|createWriteStream)\s*\(\s*(?:"([^"\n]+)"|'([^'\n]+)'|([\w.$]+))/g;
const STARTED = '(?:^|[;&|(]|\\b(?:sudo|nohup|exec|start|call|open|source|(?:ba|z)?sh|python[0-9.]*|node|perl|ruby|chmod|installer|msiexec|dpkg|rpm|Start-Process|Invoke-Item)\\b[^\\n;&|]{0,80}?\\s|\\b(?:spawn|exec|execFile|fork|system|startfile|popen|run|Popen|check_call|call)(?:Sync)?\\s*\\([^\\n]{0,200}?)[ \\t]*["\'`]?';
// Data handed to a program is only read: python3 plot.py today.csv. It has to
// be named as the program itself.
const DATA = /\.(?:csv|tsv|(?:geo)?json|xml|ya?ml|txt|md|pdf|docx?|xlsx?|jpe?g|png|gif|webp|svg|ico|mp[34]|ttf|woff2?|sql|asc|gpg|pem|crt|zip|t?gz|bz2|xz)$/i;
const STARTED_BY_NAME = '(?:^|[;&|]|\\b(?:sudo|exec|source|(?:ba|z)?sh|python[0-9.]*|node|perl|ruby|chmod\\s+(?:[ugoa]*\\+x|0?7\\d\\d)))[ \\t]*["\'`]?';
function savedAndRun(text) {
  const patterns = /\bhttps?['")]{0,3}\.(?:get|request)\b|\bfetch\s*\(|\baxios\b/.test(text) ? [...SAVES, SAVES_CODE] : SAVES;
  const names = new Map();
  for (const re of patterns) for (const m of text.matchAll(re)) { const n = m[1] || m[2] || m[3]; if (n !== '-' && !/^\/dev\//.test(n) && !names.has(n)) names.set(n, m.index + m[0].length); }
  for (const [n, from] of names) {
    // A plain word in brackets is handed on, not started: console.log(out).
    const how = DATA.test(n) ? STARTED_BY_NAME : /^[\w$]+$/.test(n) ? STARTED.replace('[;&|(]', '[;&|]') : STARTED;
    const run = new RegExp(`${how}${n.replace(/[^\w ]/g, '\\$&')}(?![\\w.-])`, 'im').exec(text.slice(from));
    if (run) return squash(`${n} ${run[0]}`);
  }
  return '';
}
const brings = (text) => fetchesAndRuns(text) || savedAndRun(text);

// Files whose commands start without anyone asking: on opening a folder or a
// terminal, or on installing a project. Returns the scripts an install starts.
const around = (name) => [`pre${name}`, name, `post${name}`]; // npm runs all three
function startsItself(name, text, add) {
  const file = name.replace(/\\/g, '/');
  const started = [];
  const say = (command, when) => { if (command) add('runs-a-command', { key: `${when}:${command}`, detail: `${when} downloads a program and runs it` }); };
  if (/(?:^|\/)\.vscode\/tasks\.json$/.test(file) && /"runOn"\s*:\s*"folderOpen"/.test(text)) say(brings(text), 'opening this folder in an editor');
  else if (/(?:^|\/)devcontainer\.json$/.test(file)) for (const m of text.matchAll(/"(?:initialize|onCreate|updateContent|postCreate|postStart|postAttach)Command"\s*:\s*("(?:[^"\\]|\\.)*"|\[[^\]]*\])/g)) { if (/\.(?:top|xyz|click|invalid)\b/i.test(m[1])) say(brings(m[1]), 'opening this project'); }
  else if (/(?:^|\/)package\.json$/.test(file)) {
    let scripts;
    try { ({ scripts } = JSON.parse(text.replace(/^\ufeff/, ''))); } catch {} // npm can not read it either
    const names = ['install', 'prepare'].flatMap(around);
    for (const name of names) { // grows by the ones that these start
      const command = scripts && typeof scripts[name] === 'string' ? scripts[name] : '';
      say(brings(command), 'installing this project');
      for (const m of command.matchAll(/\b(?:npm|pnpm|yarn|bun)\s+(?:run(?:-script)?\s+)?([\w:.-]+)/g)) names.push(...around(m[1]).filter((n) => !names.includes(n)));
      const from = ['.', ...[...command.matchAll(/\bcd\s+([\w.@\/-]+)/g)].map((m) => m[1])].map((dir) => path.posix.join(path.posix.dirname(file), dir));
      const files = [...command.matchAll(/(?:^|[\s"'=(;&|])((?:\.{0,2}\/)?[\w.@-]+(?:\/[\w.@-]+)*\.(?:[cm]?js|sh|py|ps1|bat|cmd|rb|pl))(?![\w.])/g)].map((m) => m[1]);
      // node also starts a file that is named without its ending.
      for (const m of command.matchAll(/\bnode\s+([\w.@\/-]+)/g)) files.push(...['', '.js', '.cjs', '.mjs', '/index.js'].map((end) => m[1] + end));
      started.push(...from.flatMap((dir) => files.map((f) => path.posix.join(dir, f))));
    }
  } else if (/(?:^|\/)setup\.py$/.test(file)) say(brings(text), 'installing this project');
  else if (/(?:^|\/)\.(?:bash|zsh)(?:rc|_profile|_login|env)$|(?:^|\/)\.z?profile$|(?:^|\/)(?:Microsoft\.PowerShell_)?profile\.ps1$/.test(file)) say(brings(text), 'opening a terminal');
  else if (/\.plist$/i.test(file) && /<key>ProgramArguments<\/key>/.test(text)) say(brings(unxml(text)), 'signing in to this Mac');
  return started;
}

// Calendar and contact files. Long lines are folded, and a field starting
// with X- is one that no app shows.
function cardHits(raw, base, add, ctx) {
  const text = raw.replace(/\r?\n[ \t]/g, '').replace(/\\n/gi, '\n').replace(/\\([,;])/g, '$1');
  textHits(text, base, noLine(add), ctx);
  hiddenMarks(text, noLine(add));
  linkHits(words.plainLinks(text), noLine(add), { sites: ctx.sites, sent: true });
  const order = text.split('\n').find((l) => /^(?:X-|COMMENT)/i.test(l) && ordersForAi(l.replace(/^[^:]*:/, '')));
  if (order) add('hidden-orders', { key: `field:${squash(order)}`, detail: 'in a part that calendar and contact apps do not show' });
  return { read: 'full' };
}

// ---------------------------------------------------------------- shortcuts and notes

function shortcutHits(buf, add) {
  const wide = buf.toString('utf16le') + buf.subarray(1).toString('utf16le') + buf.toString('latin1');
  if (STARTS_SHELL.test(wide)) add('runs-a-command', { key: `lnk:${squash(readable(buf))}`, detail: 'it is a shortcut that starts a command' });
  return { read: 'full' };
}

function shortcutText(ext, text, add, ctx) {
  if (ext === '.iqy') { const to = text.match(/^https?:.*/im); if (to) add('fetches-on-open', { key: `iqy:${to[0].trim()}`, site: hostOf(to[0]) }); return; }
  if (ext === '.rdp') { const to = text.match(/^full address:s:(.*)/im); if (to) add('fetches-on-open', { key: `rdp:${to[1].trim()}`, level: 'look', title: 'Opening this file connects your computer to another one' }); return; }
  if (ext === '.slk') {
    const cells = text.split('\n').filter((l) => { const at = l.search(/;E/i); return at !== -1 && (/;E(?:EXEC|CALL)/i.test(l) || l.indexOf("|'", at) !== -1); });
    if (cells.length) add('runs-a-command', { key: `slk:${squash(cells.join('\n'))}` });
    return;
  }
  const target = [...(text.match(/^(?:URL|Exec|IconFile|WorkingDirectory)=.*$/gim) || []), ...['string', 'url', 'DeepLink'].flatMap((n) => [...blocks(text, n, 'gi')].map((b) => b.tag + b.body))].join('\n').replace(/\s+/g, (s) => (/[\r\n]/.test(s) ? '\n' : ' '));
  if (STARTS_SHELL.test(target) || fetchesAndRuns(target.replace(/&(?:amp|#38);/g, '&')) || /(?:^|=|>)\s?(?:file:\/\/+[^/\s]*[^/\s:]\/|\\\\[^\\\s]+\\)/im.test(target) || target.split(/\s/).some((t) => /https?:\/\/\S/i.test(t) && new RegExp(`\\.(?:${RUNS_EXT})\\b`, 'i').test(t.slice(t.search(/https?:\/\//i) + 8)))) add('runs-a-command', { key: `shortcut:${squash(target)}`, detail: 'it is a shortcut to something that runs' });
  linkHits(words.plainLinks(target), add, { sites: ctx.sites, sent: true });
}

// A file dropped into a note stands after this mark and its own length.
const NOTE_FILE = Buffer.from('e716e3bd65261145a4c48d4d0b7a9eac', 'hex');
function oneNoteHits(buf, add) {
  for (let i = buf.indexOf(NOTE_FILE); i !== -1;) {
    const size = i + 36 <= buf.length ? Number(buf.readBigUInt64LE(i + 16)) : 0;
    let next = buf.indexOf(NOTE_FILE, i + 16);
    if (size && i + 36 + size <= buf.length) next = buf.indexOf(NOTE_FILE, i + 36 + size);
    const inner = buf.subarray(i + 36, size && i + 36 + size <= buf.length ? i + 36 + size : next === -1 ? undefined : next);
    const text = decodeText(inner) ?? inner.toString('latin1', 0, 4096);
    if (isProgram(inner) || STARTS_SHELL.test(text) || /<script|<hta|WScript|@echo off/i.test(text)) { const sha = shaOf(inner); add('runs-a-command', { key: `onenote:${sha}`, sha, detail: 'a program is hidden in the note' }); }
    i = next;
  }
  textHits(readable(buf), 'note.txt', noLine(add));
  return { read: 'outside', why: 'note' };
}

// ---------------------------------------------------------------- photos

// Words kept beside the picture: captions, comments and camera notes.
function photoWords(buf, ctx) {
  const out = [];
  if (starts(buf, 0xff, 0xd8)) {
    for (let at = 2; at + 4 < buf.length && buf[at] === 0xff && buf[at + 1] !== 0xda; at += 2 + buf.readUInt16BE(at + 2)) if (buf[at + 1] === 0xfe || (buf[at + 1] > 0xe0 && buf[at + 1] <= 0xef && buf[at + 1] !== 0xe2)) out.push(readable(buf.subarray(at + 4, at + 2 + buf.readUInt16BE(at + 2))));
  } else if (starts(buf, 0x89, 0x50, 0x4e, 0x47)) {
    for (let at = 8; at + 12 <= buf.length; at += 12 + buf.readUInt32BE(at)) {
      const kind = buf.toString('latin1', at + 4, at + 8);
      const data = buf.subarray(at + 8, at + 8 + buf.readUInt32BE(at));
      const text = data.indexOf(0) + 1;
      // One broken note does not hide the next one. Notes are short, so they
      // cost more here: a picture full of long ones was built to be slow.
      const packed = (b) => { const t = unpack('inflateSync', b, ctx); take(ctx, t.length * 20); return t; };
      try {
        if (kind === 'tEXt' || kind === 'eXIf') out.push(readable(data));
        else if (kind === 'zTXt') out.push(packed(data.subarray(text + 1)).toString('latin1'));
        else if (kind === 'iTXt') {
          const from = data.indexOf(0, data.indexOf(0, text + 2) + 1) + 1;
          out.push((data[text] ? packed(data.subarray(from)) : data.subarray(from)).toString('utf8'));
        }
      } catch {}
    }
  }
  return out.map((t) => unxml(t)).join('\n');
}

const isPicture = (buf) => starts(buf, 0xff, 0xd8, 0xff) || starts(buf, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a);

function photoHits(base, buf, add, ctx) {
  const media = MEDIA.test(base) || isPicture(buf);
  const text = (media ? photoWords(buf, ctx) : '').slice(0, Math.max(0, ctx.room.left));
  if (text) {
    take(ctx, text.length);
    textHits(text, 'caption.txt', noLine(add), ctx);
    if (ordersForAi(text)) add('hidden-orders', { key: `photo:${squash(text)}`, detail: 'in the notes saved with the picture' });
  }
  return { read: 'outside', why: media ? 'media' : 'format' };
}

// ---------------------------------------------------------------- old Office, RTF, PDF

// Office packs macro source in its own way (MS-OVBA 2.4.1). A piece holds at
// most 4096 bytes, whatever its codes say.
function macroSource(buf, ctx) {
  let source = '';
  for (let hit = buf.indexOf('\0Attribut\0', 0, 'latin1'); hit !== -1; hit = buf.indexOf('\0Attribut\0', hit + 1, 'latin1')) {
    const out = [];
    for (let i = hit - 2; i >= 0 && i + 2 <= buf.length && (buf.readUInt16LE(i) & 0x7000) === 0x3000;) {
      const end = Math.min(i + (buf.readUInt16LE(i) & 0xfff) + 3, buf.length);
      const start = out.length;
      i += 2;
      while (i < end) {
        const flags = buf[i];
        i += 1;
        for (let b = 0; b < 8 && i < end; b += 1) {
          if (!((flags >> b) & 1)) { out.push(buf[i]); i += 1; continue; }
          if (i + 2 > buf.length) { i = end; break; }
          const token = buf.readUInt16LE(i);
          i += 2;
          let bits = 4;
          while ((1 << bits) < out.length - start) bits += 1;
          for (let k = Math.min((token & (0xffff >> bits)) + 3, start + 4096 - out.length), back = (token >> (16 - bits)) + 1; k > 0; k -= 1) out.push(out[out.length - back]);
        }
      }
      take(ctx, out.length - start);
    }
    source += `${Buffer.from(out).toString('latin1')}\n`;
  }
  return source;
}

// A macro that starts by itself and reaches outside the document is how a
// virus arrives. One the person starts, or that only moves cells, is not.
function macroHits(buf, add, ctx, more = {}) {
  const source = macroSource(buf, ctx);
  const key = `macro:${squash(source) || shaOf(buf)}`;
  const self = /\b(?:Auto_?(?:Open|Exec|New|Close)|(?:Document|Workbook|Presentation)_(?:Open|New|Activate|Close|BeforeClose))\b/i.test(source);
  const reaches = /\bShell\b|WScript|Shell\.Application|URLDownloadToFile|MSXML2|WinHttp|ADODB\.Stream|powershell|mshta|CreateProcess|VirtualAlloc|RtlMoveMemory/i.test(source);
  if (self && reaches) add('runs-a-command', { key, detail: 'its macro starts by itself and reaches outside the document' });
  else add('macro-inside', { key, ...more });
}

function oleHits(buf, add, ctx) {
  if (buf.includes(Buffer.from('EncryptedPackage', 'utf16le'))) { add('locked-archive', { key: `lock:${shaOf(buf)}`, title: 'A document is locked with a password' }); return { read: 'none', why: 'locked' }; }
  if (buf.includes(Buffer.from('_VBA_PROJECT', 'utf16le'))) macroHits(buf, add, ctx);
  if (packageRuns(buf)) add('program-in-disguise', { key: `program:${shaOf(buf)}`, title: 'A program is hidden inside a document' });
  textHits(readable(buf), 'document.txt', noLine(add), ctx);
  return { read: 'outside', why: 'office' };
}

// A file dropped into a document keeps its name beside its bytes.
const packageRuns = (buf) => buf.includes(Buffer.from('Ole10Native', 'utf16le')) && RUNS_INSIDE.test(buf.toString('latin1'));

function rtfHits(text, add, ctx) {
  const objects = (text.match(/\\objdata\b[\s0-9a-f]*/gi) || []).map((o) => o.slice(8).replace(/\s+/g, '')).join(' ');
  if (/\\objupdate|\\objautlink/i.test(text) && /\\objdata/i.test(text)) add('runs-a-command', { key: `rtf-object:${objects}` });
  const template = text.match(/\\\*\\template\s+(https?:[^\s{}]*)/i);
  if (template) add('fetches-on-open', { key: `template:${template[1]}`, site: hostOf(template[1]) });
  const links = [];
  for (let at = text.indexOf('HYPERLINK'); at !== -1;) {
    const shown = text.indexOf('\\fldrslt', at);
    if (shown === -1) break;
    const href = text.slice(at, shown).match(/^HYPERLINK\s+"([^"]+)"/);
    let end = shown + 8;
    for (let open = 0; end < text.length && (text[end] !== '}' || open); end += 1) open += text[end] === '{' ? 1 : text[end] === '}' ? -1 : 0;
    if (href) links.push({ href: href[1], text: rtfWords(text.slice(shown + 8, end)).trim() });
    at = text.indexOf('HYPERLINK', href ? end : at + 9);
  }
  linkHits(links, add, { sites: ctx.sites });
  const unseen = [...text.matchAll(/\\v(?![a-z0-9])([^}]*)/g)].map((m) => rtfWords(m[1])).join(' ');
  if (ordersForAi(unseen)) add('hidden-orders', { key: `unseen:${squash(unseen)}` });
  textHits(rtfWords(text), 'document.txt', noLine(add), ctx);
  return /\\objdata/i.test(text) ? { read: 'outside', why: 'office' } : { read: 'full' };
}
const rtfWords = (s) => s.replace(/\\'([0-9a-f]{2})/gi, (_, h) => String.fromCharCode(parseInt(h, 16))).replace(/\\(?:par|line|row)\b ?/g, '\n').replace(/\\(?:cell|tab)\b ?/g, '\t').replace(/\{\\\*[^{}]*\}/g, '').replace(/\\[a-z]+-?\d* ?/gi, '').replace(/[{}]/g, '');

function pdfHits(buf, add, ctx) {
  let pdf;
  try { pdf = readPdf(buf, ctx); } catch { return { read: 'none', why: 'damaged' }; }
  if (pdf.launches.length) add('runs-a-command', { key: `launch:${squash(pdf.launches.join('\n'))}`, detail: 'opening the PDF starts a program' });
  else if (pdf.scripts.length && pdf.starts) add('script-inside', { key: `script:${squash(pdf.scripts.join('\n'))}` });
  const seen = pdfLines(pdf.runs.filter((r) => !r.unseen));
  textHits(pdfLines(pdf.runs), 'document.txt', noLine(add), ctx);
  hiddenMarks(seen, noLine(add));
  linkHits([...pdf.links, ...words.plainLinks(seen)].map((l) => ({ ...l, line: 0 })), add, { sites: ctx.sites, sent: !ctx.project });
  // A scanned page has unseen text too: the words a scanner read. So unseen
  // text counts only when it speaks to an AI.
  const orders = [pdfLines(pdf.runs.filter((r) => r.unseen)).replace(/\s+/g, ' '), ...pdf.notes].filter(ordersForAi);
  if (orders.length) add('hidden-orders', { key: `unseen:${squash(orders.join('\n'))}` });
  // Nobody can take one file out of a PDF, so those hits are about the PDF.
  const files = insideHits(pdf.files, 'PDF', (rule, { inside, others, ...h }) => add(rule, h), { ...ctx, document: true });
  if (pdf.locked) return { read: 'none', why: 'locked' };
  if (!pdf.runs.length && pdf.pages && !pdf.unreadable) return { read: 'outside', why: 'scan' };
  return pdf.unreadable || !pdf.pages || files.read !== 'full' ? { read: 'outside', why: 'pdf' } : { read: 'full' };
}

// ---------------------------------------------------------------- files inside a file

// For words whose line number means nothing to a person. One thing that two
// checks find on one line is still one thing.
function noLine(add) {
  const told = new Set();
  return (rule, h = {}) => {
    const at = `${rule}|${h.line}|${h.title || ''}`;
    if (h.line && told.has(at)) return;
    told.add(at);
    add(rule, { ...h, line: 0 });
  };
}

// The part of a name that decides how a file is read.
const kindOf = (name) => ((/(?:^|[\\/])(?:\.vscode[\\/]tasks|devcontainer|package)\.json$|(?:^|[\\/])setup\.py$|(?:\.[^.\\/]*){0,2}$/i.exec(name) || [''])[0]).toLowerCase();

// Each file inside another is one more call inside a call, and those run out.
const DEEP = 60;

// What a Mac keeps about a file: where it came from, its colour, its icon.
// Zips made on one hold it beside the file, as "__MACOSX/._letter.pdf".
const isMacNote = (buf) => starts(buf, 0, 0x05, 0x16, 0x07);
const noteAbout = (name) => { const m = name.match(/^(?:__MACOSX\/)?((?:.*\/)?)\._([^/]+)$/); return m ? m[1] + m[2] : ''; };

// Check files that sit inside another one. items: [{ name, bytes() }] and,
// where it is known:
//   also    other names the same file goes by
//   packed  its bytes as they lie in there, and place where that is. The same
//           packed bytes hold the same file, so one that is in there a
//           thousand times is read once
//   locked  it has a password
//   quiet   a picture that is part of a message, not a file beside it
//   called  gives { shown, key } from its bytes, for a file without a name
// items.odd is set when the list itself did not add up.
function insideHits(items, what, add, ctx, where = (name) => `inside the ${what}, in ${name}`) {
  const { known } = ctx;
  const inner = { ...ctx, depth: ctx.depth + 1 };
  const copies = new Map();
  const places = new Map();
  const found = [];
  const unread = new Set(items.odd ? ['zip'] : []);
  const names = new Set(items.map((e) => e.name));
  let count = items.length;
  for (const e of items) {
    const one = { hits: [], read: 'none', why: e.locked ? 'locked' : 'damaged' };
    const keep = (rule, h = {}) => one.hits.push([rule, h]);
    if (/(?:^|[\\/])\.\.[\\/]|^[\\/]|^[a-z]:[\\/]/i.test(e.name)) keep('runs-a-command', { key: 'out', title: `Opening this ${what} puts a file outside its own folder` });
    let id = '';
    let buf = null;
    let called = null;
    try {
      take(ctx, 256); // about what opening one costs, next to reading a letter
      const packed = e.packed && !places.has(e.place) ? `${e.method}:${shaOf(e.packed)}` : '';
      id = places.get(e.place) || known.get(packed) || '';
      if (!id && !e.locked && ctx.depth < DEEP) {
        buf = e.bytes();
        take(ctx, buf.length / 100);
        id = shaOf(buf);
        if (packed) known.set(packed, id);
        if (ctx.inner && !known.has(id)) ctx.inner.push(id);
        known.set(id, id);
        if (isMacNote(buf)) known.set(`note:${id}`, true);
      }
      if (e.packed) places.set(e.place, id);
      if (buf && e.called) called = e.called(buf);
    } catch { buf = null; }
    let name = e.name;
    let named = null;
    // Such a note is not a file of its own, and its name is the other's name.
    const note = known.has(`note:${id}`) && names.has(noteAbout(e.name));
    if (note) count -= 1;
    for (const n of note ? [] : [e.name, ...(e.also || [])]) if (!named) { named = dressedUp(n, keep, inner, () => id || (e.packed ? shaOf(e.packed) : '')); if (named) name = n; }
    if (named) Object.assign(one, named);
    else if (id) {
      const kind = `${id}:${kindOf(e.name)}:${Boolean(ctx.mail)}`;
      const before = known.get(kind);
      try {
        if (before) { // what a file inside this one holds was told the first time
          take(ctx, before.hits.length * 64);
          for (const h of before.hits) if (!h[1].inside) one.hits.push(h);
          Object.assign(one, { read: before.read, why: before.why });
        } else {
          known.set(kind, one); // a file that holds itself finds this, still unread
          Object.assign(one, readBytes(e.name, buf || e.bytes(), keep, inner));
        }
      } catch {}
    }
    if (one.read !== 'full' && !(e.quiet && one.why === 'media')) unread.add(one.why);
    copies.set(id, (copies.get(id) || 0) + 1);
    if (one.hits.length) found.push({ id, hits: one.hits, shown: called ? called.shown : cleanName(name), key: called ? called.key : name, called });
  }
  for (const f of found) {
    const tell = noLine(add);
    const others = Math.max(0, count - (f.id ? copies.get(f.id) : 1));
    for (const [rule, h] of f.hits) {
      // said and way are the detail and the names down to the harmful file,
      // kept apart for the next file around this one.
      const said = h.inside ? h.said : h.detail;
      const way = !h.inside ? f.shown : what === 'gz file' ? h.way : cleanName(`${f.shown}/${h.way}`);
      const inside = f.called ? f.shown : way;
      const place = f.called && h.inside ? `${where(inside)}, in ${h.way}` : where(inside);
      tell(rule, { ...h, key: `${f.key}\0${h.key || ''}`, inside, others: what === 'mailbox' && others ? others : others + (h.others || 0), sha: h.sha || f.id, said, way, detail: said ? `${place}: ${said}` : place });
    }
  }
  // holds: there can be words in here, also when a photo in it was not read.
  if (!unread.size) return { read: 'full', holds: true };
  return { read: 'outside', why: [...unread].every((w) => w === 'media') ? 'media' : /mail/.test(what) ? 'mail' : 'zip', holds: true };
}

// ---------------------------------------------------------------- zip, tar, gz

// The files inside a zip, from its central directory. null when it is not
// one this reader understands.
function zipList(buf, ctx) {
  const tail = buf.subarray(-65557);
  let last = tail.lastIndexOf('PK\x05\x06', undefined, 'latin1');
  while (last > 0 && last + 22 > tail.length) last = tail.lastIndexOf('PK\x05\x06', last - 1, 'latin1');
  if (last === -1 || last + 22 > tail.length) return null;
  const end = buf.length - tail.length + last;
  let count = buf.readUInt16LE(end + 10);
  let size = buf.readUInt32LE(end + 12);
  let at = buf.readUInt32LE(end + 16);
  let stop = end;
  // Past 65,535 files or 4 GB the numbers stand in a longer record.
  const far = (n) => Number(buf.readBigUInt64LE(n));
  if (end >= 76 && buf.readUInt32LE(end - 20) === 0x07064b50) {
    stop = [far(end - 12), end - 76].find((n) => n + 56 <= end && buf.readUInt32LE(n) === 0x06064b50);
    if (stop === undefined) return null;
    count = far(stop + 32);
    size = far(stop + 40);
    at = far(stop + 48);
  }
  // Other bytes in front of a zip move everything in it by as much.
  const head = (n) => n >= 0 && n + 46 <= buf.length && buf.readUInt32LE(n) === 0x02014b50;
  const list = [];
  let shift = stop - size - at;
  if (count && !head(at + shift)) { if (!head(at)) return null; shift = 0; list.odd = true; }
  for (at += shift; at < stop && head(at);) {
    const nameLen = buf.readUInt16LE(at + 28);
    const more = at + 46 + nameLen;
    const e = { name: buf.toString('utf8', at + 46, more), locked: Boolean(buf.readUInt16LE(at + 8) & 1), method: buf.readUInt16LE(at + 10), size: buf.readUInt32LE(at + 20), length: buf.readUInt32LE(at + 24), offset: buf.readUInt32LE(at + 42) };
    const next = more + buf.readUInt16LE(at + 30);
    for (let i = more; i + 4 <= next && next <= buf.length; i += 4 + buf.readUInt16LE(i + 2)) {
      if (buf.readUInt16LE(i) !== 1) continue;
      let from = i + 4;
      for (const k of ['length', 'size', 'offset']) if (e[k] === 0xffffffff && from + 8 <= next) { e[k] = far(from); from += 8; }
    }
    e.offset += shift;
    try { take(ctx, 256); } catch { list.odd = true; break; }
    list.push(e);
    at = next + buf.readUInt16LE(at + 32);
  }
  if (list.length % 65536 !== count % 65536) list.odd = true;
  return list;
}

// One file of a zip as it lies in there, and the name that stands before it.
function zipped(buf, e) {
  const at = e.offset;
  if (at < 0 || at + 30 > buf.length || buf.readUInt32LE(at) !== 0x04034b50) return null;
  const more = at + 30 + buf.readUInt16LE(at + 26);
  const from = more + buf.readUInt16LE(at + 28);
  return from + e.size <= buf.length ? { raw: buf.subarray(from, from + e.size), name: buf.toString('utf8', at + 30, more) } : null;
}

function unzip(buf, e, ctx) {
  const z = zipped(buf, e);
  if (!z || e.locked) throw new Error('cannot be read');
  if (e.method === 0) return z.raw;
  if (e.method !== 8) throw new Error('unknown zip method');
  return unpack('inflateRawSync', z.raw, ctx, e.length);
}

function zipHits(name, buf, add, ctx) {
  const list = zipList(buf, ctx);
  if (!list) return { read: 'none', why: 'damaged' };
  if (list.some((e) => e.name === '[Content_Types].xml') || (list.some((e) => e.name === 'mimetype') && list.some((e) => e.name === 'content.xml'))) {
    const office = officeHits(name, buf, list, add, ctx);
    if (office) return office;
  }
  if (list.some((e) => e.locked)) add('locked-archive', { key: `lock:${shaOf(buf)}` });
  const items = list.filter((e) => !e.name.endsWith('/')).map((e) => {
    const z = zipped(buf, e);
    return { name: e.name, also: z && z.name !== e.name ? [z.name] : [], locked: e.locked, method: e.method, place: e.offset, packed: z && z.raw, size: e.length, bytes: () => unzip(buf, e, ctx) };
  });
  // No zip program lets two files share bytes. A zip built to be endless does.
  let end = 0;
  let last = -1;
  for (const e of [...items].sort((x, y) => x.place - y.place)) {
    if (!e.packed || e.place === last) continue;
    if (e.place < end) { e.packed = null; e.bytes = () => { throw new Error('shares its bytes'); }; continue; }
    last = e.place;
    end = e.packed.byteOffset - buf.byteOffset + e.packed.length;
  }
  // When not all of it can be read, the small files come first: a huge one
  // in front would hide the rest.
  if (items.reduce((n, e) => n + e.size, 0) > ctx.room.left) items.sort((a, b) => a.size - b.size);
  items.odd = list.odd;
  return insideHits(items, 'zip', add, ctx);
}

function packedHits(base, buf, add, ctx) {
  const name = base.replace(/\.t(?:ar\.)?gz$/i, '.tar').replace(/\.gz$/i, '');
  // The name the file had before it was packed, which some programs give back.
  const from = buf[3] === 8 ? 10 : 0;
  const to = from ? buf.subarray(0, 66000).indexOf(0, from) : -1;
  const old = to > from ? buf.toString('utf8', from, to) : name;
  return insideHits([{ name, also: old === name ? [] : [old], bytes: () => unpack('gunzipSync', buf, ctx) }], 'gz file', add, ctx);
}

function tarHits(buf, add, ctx) {
  const items = [];
  const word = (at, n) => { const b = buf.subarray(at, at + n); const end = b.indexOf(0); return b.toString('utf8', 0, end === -1 ? n : end); };
  // Octal digits, or plain bytes after a first byte of 0x80. NaN for others.
  const number = (at, n) => {
    if (buf[at] === 0x80) return buf.subarray(at + 1, at + n).reduce((a, b) => a * 256 + b, 0);
    const digits = word(at, n).trim();
    return /^[0-7]*$/.test(digits) ? parseInt(digits || '0', 8) : NaN;
  };
  // Every header carries the sum of its own bytes.
  const isHead = (at) => { let sum = 256; for (let i = at; i < at + 512; i += 1) if (i < at + 148 || i > at + 155) sum += buf[i]; return sum === number(at + 148, 8); };
  let long = {}; // what stands before a file whose name or size did not fit
  let at = 0;
  for (; at + 512 <= buf.length;) {
    if (!buf[at] && !buf.subarray(at, at + 512).some((b) => b)) break;
    const size = Number(long.size) || number(at + 124, 12);
    // Other programs look for the next good header, so this does too.
    if (!isHead(at) || !(size >= 0)) { items.odd = true; at += 512; continue; }
    const from = at + 512;
    const to = from + size;
    if (to > buf.length) items.odd = true;
    const kind = String.fromCharCode(buf[at + 156] || 0x30);
    if (kind === 'L') long = { ...long, path: word(from, size) };
    else if (kind === 'x') long = { ...long, ...paxWords(buf.subarray(from, to)) };
    else if (!/[gK]/.test(kind)) {
      if (!/[1-6DV]/.test(kind)) items.push({ name: long['GNU.sparse.name'] || long.path || `${word(at + 257, 6) === 'ustar' ? word(at + 345, 155) : ''}/${word(at, 100)}`.replace(/^\//, ''), bytes: () => buf.subarray(from, to) });
      if (kind === 'S' || long['GNU.sparse.name']) items.odd = true; // a file with holes, kept without them
      long = {};
    }
    at = from + Math.ceil((kind === '1' ? 0 : size) / 512) * 512;
  }
  if (buf.subarray(at).some((b) => b)) items.odd = true;
  return insideHits(items, 'tar file', add, ctx);
}

// "27 path=folder/invoice.pdf\n", where 27 counts the whole line.
function paxWords(data) {
  const out = {};
  for (let i = 0; i < data.length;) {
    const gap = data.subarray(i, i + 20).indexOf(32);
    const n = gap > 0 ? Number(data.toString('latin1', i, i + gap)) : 0;
    if (!(n > gap)) break;
    const line = data.toString('utf8', i + gap + 1, i + n - 1);
    out[line.split('=', 1)[0]] = line.slice(line.indexOf('=') + 1);
    i += n;
  }
  return out;
}

// The files inside a CD or disk image (ISO 9660, with long names if it has
// them). Opening one mounts it, and what is inside skips Windows' warning.
function diskFiles(buf, ctx) {
  const out = [];
  const done = new Set();
  const lists = [];
  for (let at = 32768; at + 2048 <= buf.length; at += 2048) {
    const mark = buf.toString('latin1', at + 1, at + 6);
    if (mark === 'NSR02' || mark === 'NSR03') out.odd = true; // it has a second list, in a format this does not read
    if (mark === 'CD001' && (buf[at] === 1 || buf[at] === 2)) lists.push({ at: at + 156, dir: '', wide: buf[at] === 2 && buf.toString('latin1', at + 88, at + 90) === '%/' });
    else if (!/^(?:CD001|BEA01|NSR0[23]|TEA01|BOOT2)$/.test(mark)) break;
  }
  // A program shows the list with long names when there is one.
  lists.sort((a, b) => a.wide - b.wide);
  while (lists.length) {
    const { at: record, dir, wide } = lists.pop();
    const from = buf.readUInt32LE(record + 2) * 2048;
    const to = Math.min(from + buf.readUInt32LE(record + 10), buf.length);
    for (let at = from; at + 34 <= to;) {
      // A record stays inside its 2048 bytes, and those belong to one list.
      if (at % 2048 === 0) { if (done.has(at)) { at += 2048; continue; } done.add(at); }
      const size = buf[at];
      if (size < 34 || (at % 2048) + size > 2048) { if (size) out.odd = true; at = (Math.floor(at / 2048) + 1) * 2048; continue; }
      const n = buf[at + 32];
      if (n > 1 || buf[at + 33] > 1) {
        const raw = buf.subarray(at + 33, at + 33 + n);
        const name = `${dir}${(wide ? Buffer.from(raw.subarray(0, n - (n % 2))).swap16().toString('utf16le') : raw.toString('latin1')).replace(/;\d+$/, '')}`;
        const start = buf.readUInt32LE(at + 2) * 2048;
        const stop = start + buf.readUInt32LE(at + 10);
        try { take(ctx, 256); } catch { out.odd = true; return out; }
        // Only the end of a path is ever shown, and a deep one would grow with every step.
        if (buf[at + 25] & 2) lists.push({ at, dir: `${name}/`.slice(-300), wide });
        else if (stop > buf.length) out.odd = true;
        else if (!done.has(`${start}:${stop}`)) { done.add(`${start}:${stop}`); out.push({ name, bytes: () => buf.subarray(start, stop) }); }
      }
      at += size;
    }
  }
  return out;
}

// ---------------------------------------------------------------- Office and OpenDocument

// Where the tag that starts at `at` ends. A > inside quotes does not end it.
function tagEnd(xml, at) {
  for (let i = at; i < xml.length; i += 1) {
    const c = xml[i];
    if (c === '>') return i + 1;
    if (c === '"' || c === "'") { i = xml.indexOf(c, i + 1); if (i === -1) return -1; }
  }
  return -1;
}

// Every <name ...>, and with blocks what stands between it and </name>. Read
// once from front to back: a pattern that looks for the end starts over at
// every tag, which takes hours in a file whose tags never end.
const made = new Map(); // a big sheet asks for the same few patterns at every cell
const pattern = (source, flags = '') => made.get(flags + source) || made.set(flags + source, new RegExp(source, flags)).get(flags + source);
function* tags(xml, name, flags = 'g') {
  const open = pattern(`<(?:${name})(?=[\\s/>])`, flags);
  for (let end = 0; ;) {
    open.lastIndex = end;
    const m = open.exec(xml);
    end = m ? tagEnd(xml, m.index) : -1;
    if (end === -1) return;
    yield { tag: xml.slice(m.index, end), at: m.index, end };
  }
}
function* blocks(xml, name, flags = 'g') {
  const close = pattern(`</(?:${name})\\s*>`, flags);
  let from = 0;
  for (const t of tags(xml, name, flags)) {
    if (t.at < from) continue;
    if (t.tag.endsWith('/>')) { yield { ...t, body: '' }; continue; }
    close.lastIndex = t.end;
    const m = close.exec(xml);
    if (!m) return;
    from = m.index + m[0].length;
    yield { ...t, end: from, body: xml.slice(t.end, m.index) };
  }
}
const first = (list) => { for (const x of list) return x; return { tag: '', body: '' }; };
const attr = (tag, name) => { const m = tag.match(pattern(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`)); return m ? unxml(m[1] || m[2] || '') : ''; };
const wordsIn = (xml, name) => [...blocks(xml, name)].map((b) => unxml(b.body));
const many = (text, re) => (text.match(re) || []).length;

// Whoever writes one of these files picks the short names of its tags. Put
// the usual ones back, or a document with other names looks empty.
const USUAL = [[/\/wordprocessingml\/(?:2006\/)?main$/, 'w'], [/\/spreadsheetml\/(?:2006\/)?main$/, ''], [/\/presentationml\/(?:2006\/)?main$/, 'p'], [/\/drawingml\/(?:2006\/)?main$/, 'a'], [/\/officeDocument\/(?:2006\/)?relationships$/, 'r'], [/\/package\/2006\/relationships$/, ''], [/^urn:oasis:names:tc:opendocument:xmlns:(text|table|office):/, null], [/\/1999\/xlink$/, 'xlink']];
function usualTags(xml) {
  const to = new Map();
  for (const m of xml.matchAll(/\sxmlns(?::([\w.-]+))?\s*=\s*["']([^"']*)["']/g)) {
    for (const [re, name] of USUAL) { const u = m[2].match(re); if (u && (name ?? u[1]) !== (m[1] || '')) to.set(m[1] || '', name ?? u[1]); }
  }
  if (!to.size) return xml;
  const named = (old, rest) => { const n = to.has(old) ? to.get(old) : old; return n ? `${n}:${rest}` : rest; };
  return xml.replace(/(<\/?)(?:([\w.-]+):)?([\w.-]+)|(\s)([\w.-]+):([\w.-]+)(?=\s*=)/g, (all, open, a, tag, gap, b, name) => (open ? open + named(a || '', tag) : b === 'xmlns' ? all : gap + named(b, name)));
}

// null when it holds none of the pages this reader knows, so that it is read
// as the zip it is.
function officeHits(name, buf, list, addAll, ctx) {
  const add = (rule, h) => noLine(addAll)(rule, h);
  const parts = new Map();
  let missed = Boolean(list.odd);
  for (const e of list) {
    const n = e.name.replace(/\\/g, '/').replace(/^\//, '');
    if (!parts.has(n.toLowerCase())) parts.set(n.toLowerCase(), { n, all: [] });
    parts.get(n.toLowerCase()).all.push(e);
  }
  const names = [...parts.values()].map((p) => p.n);
  const bytes = (n) => Buffer.concat((parts.get(n.toLowerCase()) || { all: [] }).all.map((e) => { try { return unzip(buf, e, ctx); } catch { missed = true; return Buffer.alloc(0); } }));
  const get = (n) => {
    const b = bytes(n);
    if (!b.length) return '';
    const text = decodeText(b);
    if (text !== null && many(text, /<[a-z_]/gi) !== many(text, /<\/|\/>/g)) missed = true; // a tag that never ends hides what comes after it
    try { if (text === null) throw new Error('not text'); take(ctx, text.length / 4); return usualTags(text); } catch { missed = true; return ''; }
  };
  if (/<manifest:encryption-data\b/.test(get('META-INF/manifest.xml'))) { add('locked-archive', { key: `lock:${shaOf(buf)}`, title: 'A document is locked with a password' }); return { read: 'none', why: 'locked' }; }
  const rootOf = (xml) => (xml.slice(0, 5000).match(/<([A-Za-z][\w:.-]*)/) || ['', ''])[1];
  const PAGE = /^(?:w:(?:document|hdr|ftr|footnotes|endnotes|comments)|p:(?:sld|notes)|worksheet|office:document-(?:content|styles))$/;
  const says = /\.(?:docx|xlsx|pptx)$/i.test(name) ? { level: 'danger', detail: 'the file name says it has none' } : {};
  const basic = [];
  const old = [];
  const embedded = (n) => {
    const b = bytes(n);
    const sha = shaOf(b);
    const inner = (rule, h = {}) => add(rule, { sha, ...h, key: `embed:${h.key || ''}`, ...(rule === 'program-in-disguise' ? { title: 'A program is hidden inside a document', detail: '' } : {}) });
    if (ctx.inner && b.length) ctx.inner.push(sha);
    if (isProgram(b)) inner('program-in-disguise', { key: `program:${sha}` });
    else if (ctx.depth >= DEEP) missed = true;
    else try { if (readBytes(path.posix.basename(n), b, inner, { ...ctx, depth: ctx.depth + 1 }).read !== 'full') missed = true; } catch { missed = true; }
  };
  for (const n of names) {
    if (/vbaProject\.bin$/i.test(n)) { const b = bytes(n); if (b.length) macroHits(b, add, ctx, says); } else if (/^Basic\/.+\/.+\.xml$/i.test(n) && !/script-l[bc]\.xml$/i.test(n)) basic.push(get(n));
    else if (/^xl\/macrosheets\//i.test(n) && !/\.rels$/i.test(n)) old.push(get(n));
    else if (/\/embeddings\//i.test(n) && !/\.rels$/i.test(n)) embedded(n);
  }
  if (basic.length) add('macro-inside', { key: `macro:${squash(basic.map(unxml).join('\n'))}` });
  if (old.length) add(old.some((x) => /<f>[^<]*\b(?:EXEC|CALL|REGISTER)\(/i.test(x)) ? 'runs-a-command' : 'macro-inside', { key: `macro:${squash(old.map(unxml).join('\n'))}` });
  const links = new Map();
  for (const n of names.filter((x) => /\.rels$/i.test(x))) {
    for (const { tag } of tags(get(n), 'Relationship')) {
      if (attr(tag, 'TargetMode') !== 'External') continue;
      const target = attr(tag, 'Target');
      const type = attr(tag, 'Type').split('/').pop();
      if (type === 'hyperlink') links.set(`${n.toLowerCase()}#${attr(tag, 'Id')}`, target);
      else if (/^(?:attachedTemplate|oleObject|frame|subDocument|externalLinkPath)$/i.test(type) && /^(?:https?:|mhtml:|\\\\|file:\/\/[^/])/i.test(target)) add('fetches-on-open', { key: `${type}:${target}`, site: hostOf(target) });
    }
  }
  const asks = get('xl/connections.xml');
  const query = [...tags(asks, 'webPr')].map((t) => attr(t.tag, 'url')).find((u) => /^https?:/i.test(u));
  if (query && /refreshOnLoad="1"/i.test(asks)) add('fetches-on-open', { key: `query:${query}`, site: hostOf(query) });
  const linkOf = (n, id) => links.get(`${`${path.posix.dirname(n)}/_rels/${path.posix.basename(n)}.rels`.toLowerCase()}#${id}`) || '';

  const seen = []; // what a person reads
  const unseen = []; // what only a program reads
  const tucked = []; // unseen because someone made it so
  const shown = [];
  const vanish = new Set([...blocks(get('word/styles.xml'), 'w:style')].filter((s) => /<w:vanish\s*\/>/.test(s.body)).map((s) => attr(s.tag, 'w:styleId')));
  const strings = wordsIn(get('xl/sharedStrings.xml'), 'si');
  const sheetFile = new Map([...tags(get('xl/_rels/workbook.xml.rels'), 'Relationship')].map(({ tag }) => [attr(tag, 'Id'), `xl/${attr(tag, 'Target').replace(/^\/?(?:xl\/)?/, '')}`.toLowerCase()]));
  const hiddenSheets = new Set([...tags(get('xl/workbook.xml'), 'sheet')].filter(({ tag }) => /^(?:hidden|veryHidden)$/.test(attr(tag, 'state'))).map(({ tag }) => sheetFile.get(attr(tag, 'r:id'))));
  const looks = unseenLooks(get('xl/styles.xml'));
  const [wide, tall] = ['cx', 'cy'].map((k) => Number(attr(first(tags(get('ppt/presentation.xml'), 'p:sldSz')).tag, k)));
  let pages = 0;
  for (const n of names) {
    const known = /^(?:xl\/(?:worksheets\/[^/]+|comments[^/]*|threadedComments\/[^/]+)|word\/(?:document|header\d*|footer\d*|footnotes|endnotes|comments\w*)|ppt\/(?:slides|notesSlides|comments)\/[^/]+|content|docProps\/(?:core|custom)|meta)\.xml$/i.test(n);
    if (!/\.xml$/i.test(n) || (!known && /^(?:xl\/(?:sharedStrings|styles|workbook|connections|macrosheets\/.*)|word\/styles|Basic\/.*|META-INF\/.*|\[Content_Types\])\.xml$/i.test(n))) continue;
    let xml = get(n);
    const root = rootOf(xml);
    if (!known && !PAGE.test(root)) continue;
    if (PAGE.test(root)) pages += 1;
    if (root === 'worksheet') {
      let sheet;
      try { sheet = readSheet(xml, strings, looks, (id) => linkOf(n, id), add, ctx); } catch { missed = true; continue; }
      textHits(sheet.lines.join('\n'), 'sheet.tsv', noLine(addAll), ctx);
      shown.push(...sheet.links);
      for (const l of hiddenSheets.has(n.toLowerCase()) ? sheet.lines : sheet.hidden) unseen.push(l);
      for (const l of sheet.tucked) tucked.push(l);
      continue;
    }
    const comment = /^(?:word\/comments|xl\/(?:comments|threadedComments\/)|ppt\/comments\/)/i.test(n) || root === 'w:comments';
    const dde = xml.replace(/<[^<>]*>/g, '').match(/\bDDE(?:AUTO)?\b[^<]{0,200}(?:cmd|powershell|mshta|\\\\)[^<]{0,200}/i);
    if (dde) add('runs-a-command', { key: `dde:${squash(unxml(dde[0]))}` });
    const program = [...tags(xml, 'a:hlink(?:Click|Hover|MouseOver)')].filter((t) => /action="ppaction:\/\/program"/i.test(t.tag)).map((t) => linkOf(n, attr(t.tag, 'r:id')));
    if (program.length || /action="ppaction:\/\/program"/i.test(xml)) add('runs-a-command', { key: `slide:${squash(program.join('\n'))}`, detail: 'a click on a slide starts a program' });
    for (const m of xml.matchAll(/\b(?:descr|title)="([^"]{12,})"/g)) unseen.push(unxml(m[1]));
    for (const { body } of blocks(xml, '[wa]:r')) {
      const words1 = wordsIn(body, '[wa]:t').join('');
      const out = /<w:vanish(?:\s+w:val="(?:1|true|on)")?\s*\/>/.test(body) || vanish.has(attr(first(tags(body, 'w:rStyle')).tag, 'w:val'));
      if (out) tucked.push(words1);
      else if (/<w:color w:val="FFFFFF"|<w:sz w:val="[1-4]"|<a:rPr\b[^>]*\bsz="[1-3]\d\d"|<a:srgbClr val="FFFFFF"/i.test(body)) unseen.push(words1);
      const click = first(tags(body, 'a:hlinkClick')).tag;
      if (click) shown.push({ href: linkOf(n, attr(click, 'r:id')), text: words1.trim() });
    }
    // Shapes parked beside the slide.
    if (wide) for (const { body } of blocks(xml, 'p:sp')) {
      const at = first(tags(body, 'a:off')).tag;
      const size = ([...tags(body, 'a:ext')].find((t) => /\bcx=/.test(t.tag)) || { tag: '' }).tag;
      const [x, y] = [Number(attr(at, 'x')), Number(attr(at, 'y'))];
      if (at && (x >= wide || y >= tall || x + Number(attr(size, 'cx')) <= 0 || y + Number(attr(size, 'cy')) <= 0)) tucked.push(wordsIn(body, 'a:t').join(' '));
    }
    const goesTo = (field) => (field.match(/HYPERLINK\s+"([^"]+)"/i) || ['', ''])[1];
    for (const b of blocks(xml, 'w:hyperlink')) if (attr(b.tag, 'r:id')) shown.push({ href: linkOf(n, attr(b.tag, 'r:id')), text: unxml(b.body).trim() });
    for (const b of blocks(xml, 'text:a')) shown.push({ href: attr(b.tag, 'xlink:href'), text: unxml(b.body).trim() });
    for (const b of blocks(xml, 'w:fldSimple')) shown.push({ href: goesTo(attr(b.tag, 'w:instr')), text: unxml(b.body).trim() });
    // A field is written as begin, what it does, separate, what it shows, end.
    const open = [];
    for (const m of xml.matchAll(/fldCharType="(begin|separate|end)"/g)) {
      if (m[1] === 'begin') open.push({ from: m.index, mid: 0 });
      else if (open.length && m[1] === 'separate') open[open.length - 1].mid = m.index;
      else if (open.length) { const f = open.pop(); if (f.mid && m.index - f.from < 1e6) shown.push({ href: goesTo(wordsIn(xml.slice(f.from, f.mid), 'w:instrText').join('')), text: wordsIn(xml.slice(f.mid, m.index), 'w:t').join('').trim() }); }
    }
    let from = 0;
    let plain = '';
    for (const b of blocks(xml, 'w:instrText')) { plain += xml.slice(from, b.at); from = b.end; }
    // A cell ends in a tab and a row in a new line, so tables read as tables.
    xml = (plain + xml.slice(from)).replace(/<\/(?:w:tc|a:tc|table:table-cell)>/g, '\t').replace(/<\/(?:w:p|a:p|text:p)>(?=\s*(?:<\/a:txBody>\s*(?:<a:tcPr[\s\S]{0,400}?)?)?\t)/g, '').replace(/<w:tab\/>/g, '\t').replace(/<\/(?:w:p|w:tr|a:p|a:tr|text:p|text:h|table:table-row|\w+:\w+)>(?=<(?:dc|cp|property|vt|meta))|<\/(?:w:p|w:tr|a:p|a:tr|text:p|text:h|table:table-row)>|<w:br\/>|<a:br\/>/g, '\n');
    plain = unxml(xml);
    seen.push(plain);
    if (comment || /^(?:docProps|meta|ppt\/notesSlides)/i.test(n) || root === 'p:notes' || attr(first(tags(xml, 'p:sld')).tag, 'show') === '0') unseen.push(plain);
  }
  if (!pages) return null;
  linkHits(shown, add, { sites: ctx.sites });
  for (const target of links.values()) { const host = hostOf(target); if (host && lookalikeHost(host)) add('lookalike-site', { key: host, site: host }); }
  const text = seen.join('\n');
  try { take(ctx, text.length); } catch { missed = true; }
  textHits(text, 'document.txt', noLine(addAll), ctx);
  hiddenMarks(text, add);
  linkHits(words.plainLinks(text), noLine(addAll), { sites: ctx.sites });
  const orders = [...unseen, unseen.join(' '), tucked.join(' ')].find(ordersForAi);
  if (orders) add('hidden-orders', { key: `unseen:${squash(orders)}` });
  else if (tucked.join(' ').trim().split(/\s+/).length >= 12) add('hidden-text', { key: `unseen:${squash(tucked.join(' '))}` });
  return missed ? { read: 'outside', why: 'office' } : { read: 'full' };
}

// Which cell styles show nothing: the ";;;" number format, white letters on
// no background, or letters under three points.
function unseenLooks(xml) {
  const formats = new Map([...tags(xml, 'numFmt')].map(({ tag }) => [attr(tag, 'numFmtId'), attr(tag, 'formatCode')]));
  const fonts = [...blocks(first(blocks(xml, 'fonts')).body, 'font')].map((b) => b.body);
  const fills = [...blocks(first(blocks(xml, 'fills')).body, 'fill')].map((b) => b.body);
  return [...tags(first(blocks(xml, 'cellXfs')).body, 'xf')].map(({ tag }) => {
    const font = fonts[Number(attr(tag, 'fontId'))] || '';
    const plain = !/patternType="solid"/.test(fills[Number(attr(tag, 'fillId'))] || '');
    return /^(?:"";|;){2,3}(?:"")?$/.test(formats.get(attr(tag, 'numFmtId')) || '') || (plain && /<color\b[^>]*(?:rgb="(?:FF|00)?FFFFFF"|theme="0")/i.test(font)) || Number(attr(first(tags(font, 'sz')).tag, 'val') || 9) < 3;
  });
}

// One spreadsheet page: its rows, what a person cannot see, and its links.
function readSheet(xml, strings, looks, linkOf, add, ctx) {
  const out = { lines: [], hidden: [], tucked: [], links: [] };
  const linked = new Map([...tags(xml, 'hyperlink')].map(({ tag }) => [attr(tag, 'ref').split(':')[0], { href: linkOf(attr(tag, 'r:id')), text: attr(tag, 'display') }]));
  const col = (ref) => ref.split('').reduce((a, c) => a * 26 + c.charCodeAt(0) - 64, 0);
  const gone = [...tags(xml, 'col')].filter(({ tag }) => /^(?:1|true)$/.test(attr(tag, 'hidden')) || Number(attr(tag, 'width') || 9) < 0.5).map(({ tag }) => [Number(attr(tag, 'min')), Number(attr(tag, 'max'))]);
  const rows = [];
  const used = new Set();
  for (const { tag: how, body } of blocks(xml, 'row')) {
    const row = [];
    let last = 0;
    const hiddenRow = /^(?:1|true)$/.test(attr(how, 'hidden')) || Number(attr(how, 'ht') || 9) < 1;
    for (const { tag, body: cell } of blocks(body, 'c')) {
      const ref = attr(tag, 'r');
      const at = col(ref.replace(/\d+$/, '')) || last + 1;
      last = at;
      const v = first(blocks(cell, 'v')).body;
      const f = unxml(first(blocks(cell, 'f')).body);
      const text = attr(tag, 't') === 's' && v ? strings[Number(v)] || '' : unxml(v || (f ? cell.replace(/<f\b[\s\S]*<\/f\s*>/, '') : cell));
      if (f) words.formulaHits(f, add);
      if (linked.has(ref) && text) linked.get(ref).text = text;
      if (!text) continue;
      used.add(at);
      row.push([at, text]);
      if (looks[Number(attr(tag, 's'))]) out.tucked.push(text);
      else if (text.length > 12 && (hiddenRow || gone.some(([a, b]) => at >= a && at <= b))) out.hidden.push(text);
    }
    rows.push(row);
  }
  // A column that is empty on every row says nothing, and one far to the right
  // would put millions of them in between.
  const place = new Map([...used].sort((a, b) => a - b).map((at, i) => [at, i]));
  for (const row of rows) {
    let line = '';
    let last = 0;
    for (const [at, text] of row.sort((a, b) => a[0] - b[0])) {
      const gap = place.get(at) - last;
      take(ctx, gap + text.length + 1);
      line += '\t'.repeat(gap) + text.replace(/[\t\n]/g, ' ');
      last += gap;
    }
    out.lines.push(line);
  }
  out.links.push(...linked.values());
  return out;
}

// ---------------------------------------------------------------- email

function mimePart(raw) {
  const cut = /^\r?\n/.test(raw) ? 0 : raw.search(/\r?\n\r?\n/);
  const head = (cut === -1 ? raw : raw.slice(0, cut)).replace(/\r?\n[ \t]+/g, ' ');
  const body = cut === -1 ? '' : raw.slice(cut).replace(cut ? /^\r?\n\r?\n/ : /^\r?\n/, '');
  const headers = new Map();
  for (const line of head.split(/\r?\n/)) { const m = line.match(/^([\w-]+):\s*(.*)$/); if (m) headers.set(m[1].toLowerCase(), headers.has(m[1].toLowerCase()) ? `${headers.get(m[1].toLowerCase())}\n${m[2]}` : m[2]); }
  return { headers, body };
}

const lettersOf = (bytes, set) => { try { return new TextDecoder(set || 'utf-8').decode(bytes); } catch { return bytes.toString('latin1'); } };
const unquoted = (s, sign) => Buffer.from(s.replace(sign === '%' ? /%([0-9a-f]{2})/gi : /=([0-9a-f]{2})/gi, (_, h) => String.fromCharCode(parseInt(h, 16))), 'latin1');
// Some programs pad every piece, and the decoder stops at the first padding.
const unbase64 = (s) => Buffer.concat(s.split(/=+/).map((piece) => Buffer.from(piece, 'base64')));

// A header as a person sees it. raw has one character per byte.
function headerWords(raw) {
  return Buffer.from(String(raw || ''), 'latin1').toString('utf8').replace(/=\?([\w-]+)(?:\*[\w-]*)?\?([bq])\?([^?]*)\?=(?:\s+(?==\?))?/gi, (_, set, how, data) => lettersOf(/b/i.test(how) ? unbase64(data) : unquoted(data.replace(/_/g, ' '), '='), set));
}

// The names a part goes by: filename="a.pdf", filename*=utf-8''a%2Epdf, or
// cut in pieces as filename*0="a.p"; filename*1="df". Mail programs differ in
// which one they show, so all of them count.
function fileNames(part) {
  const names = [];
  for (const [head, key] of [['content-disposition', 'filename'], ['content-type', 'name']]) {
    const pieces = [];
    for (const m of `;${part.headers.get(head) || ''}`.matchAll(new RegExp(`[;\\s]${key}(?:\\*(\\d+))?(\\*)?\\s*=\\s*(?:"((?:[^"\\\\]|\\\\.)*)"|([^\\s;]*))`, 'gi'))) {
      let value = m[3] === undefined ? m[4] : m[3].replace(/\\(.)/g, '$1');
      if (m[2]) { const at = value.match(/^([\w-]*)'[^']*'/); value = lettersOf(unquoted(at ? value.slice(at[0].length) : value, '%'), at ? at[1] : ''); }
      if (m[1] === undefined) names.push(m[2] ? value : headerWords(value)); else pieces.push([Number(m[1]), value]);
    }
    if (pieces.length) names.push(headerWords(pieces.sort((a, b) => a[0] - b[0]).map((p) => p[1]).join('')));
  }
  return [...new Set(names.filter(Boolean))];
}

// The address a sender or reader line gives: in <...> at its end, else the
// first word that has an @ in it.
function addressIn(v) {
  const isOne = (t) => t.indexOf('@', 1) > 0 && t.indexOf('@', 1) < t.length - 1;
  const at = v.lastIndexOf('<');
  const end = v.indexOf('>', at);
  if (at !== -1 && end !== -1 && !v.slice(end + 1).trim() && isOne(v.slice(at + 1, end))) return v.slice(at + 1, end).toLowerCase();
  return (v.split(/[\s<>"]+/).find(isOne) || '').toLowerCase();
}
// The site an address is at. A name for a site has no spaces or signs in it.
const siteAfter = (address) => cleanName(address.split('@').pop().split(/[^\p{L}\p{M}\p{N}.-]/u)[0]);
// The first site name in a text.
const siteNamed = (t) => { for (const run of t.split(/[^a-z0-9.-]+|\.{2,}/i)) { const m = run.match(/^\.?((?:[a-z0-9-]+\.)+[a-z]{2,})\b/i); if (m) return m[1]; } return ''; };

// The first bank account in a text: an IBAN with the right check digits, or a
// number that is called an account number.
function bankAccount(text) {
  for (const [iban] of text.matchAll(/\b[A-Z]{2}\d{2}(?: ?[A-Z0-9]{4}){2,7}(?: ?[A-Z0-9]{1,3})?\b/g)) {
    const t = iban.replace(/ /g, '');
    if (t.length > 14 && BigInt([...(t.slice(4) + t.slice(0, 4))].map((c) => parseInt(c, 36)).join('')) % 97n === 1n) return t;
  }
  return (text.match(/\b(?:account|acct|a\/c)\.?\s*(?:number|no|nr|#)\.?\s*[:#]?\s*(\d[\d -]{5,16}\d)\b/i) || ['', ''])[1];
}

function emailHits(buf, add, ctx) {
  const top = mimePart(buf.toString('latin1').replace(/^\d{1,12}[ \t]*\r?\n(?=[\w-]+:)/, ''));
  const from = headerWords((top.headers.get('from') || '').split('\n')[0]);
  const host = siteAfter(addressIn(from));
  const site = siteOf(host);
  const shownName = from.replace(/<[^<>]*>\s*$/, '');
  // The first result line is the one the person's own mail service wrote.
  const auth = (top.headers.get('authentication-results') || '').split('\n')[0];
  const verdict = (k) => ((auth.match(new RegExp(`\\b${k}=(\\w+)`, 'i')) || ['', ''])[1]).toLowerCase();
  const failed = verdict('dmarc') === 'fail' || (!verdict('dmarc') && ['fail', 'softfail'].includes(verdict('spf')) && verdict('dkim') !== 'pass');
  const claims = siteNamed(shownName);
  const wrongName = claims && site && siteOf(claims) !== site && !FILE_LIKE.test(claims);
  if (failed || wrongName) add('fake-sender', { key: `${failed ? 'auth' : 'name'}:${squash(from)}`, site: host, detail: failed ? 'your mail service could not confirm the sender' : `the name says ${siteOf(claims)} and it came from ${site}` });
  // A sender one letter away from an address already in the conversation.
  const replies = siteOf(siteAfter(addressIn(headerWords((top.headers.get('reply-to') || '').split('\n')[0]))));
  let account = '';
  const met = new Set();
  const meet = (text) => { for (const m of text.matchAll(/(?<=[\w.+-])@((?:[a-z0-9-]+\.)+[a-z]{2,})/gi)) met.add(siteOf(m[1])); };
  meet(`${headerWords(top.headers.get('to'))} ${headerWords(top.headers.get('cc'))} ${from}`);
  if (lookalikeHost(host)) add('lookalike-site', { key: `from:${host}` });
  // A passed sender check means the site in the From line sent the links,
  // and newsletters wrap theirs for counting. Then only a link that shows a
  // site other than the sender's own is worth a look.
  const passed = verdict('dmarc') === 'pass';
  const mismatch = passed ? null : (failed || wrongName ? 'danger' : 'look');
  if (ctx.tap) ctx.tap.push({ what: 'mail', text: ['from', 'reply-to', 'subject'].filter((k) => top.headers.has(k)).map((k) => `${k}: ${headerWords(top.headers.get(k).split('\n')[0])}`).join('\n') });
  let missed = false;
  const files = [];
  const walk = (part, depth) => {
    const type = (part.headers.get('content-type') || 'text/plain').trim();
    const edge = type.match(/boundary\s*=\s*(?:"([^"]+)"|([^\s;]+))/i);
    if (/^multipart\//i.test(type) && edge) {
      if (depth >= DEEP) { missed = true; return; }
      take(ctx, part.body.length / 20);
      const mark = `--${edge[1] || edge[2]}`;
      // The mark stands on a line of its own. Look for it anywhere only when no line is just that.
      const lines = [...part.body.matchAll(new RegExp(`(?:^|\\n)${mark.replace(/[^\w-]/g, '\\$&')}(--)?[ \\t]*\\r?(?=\\n|$)`, 'g'))];
      const pieces = lines.length ? lines.map((m, i) => (m[1] ? '--' : part.body.slice(m.index + m[0].length, lines[i + 1] ? lines[i + 1].index : undefined))) : part.body.split(mark).slice(1);
      for (const p of pieces) if (!p.startsWith('--')) walk(mimePart(p.replace(/^\r?\n/, '')), depth + 1);
      return;
    }
    const how = (part.headers.get('content-transfer-encoding') || '').trim().toLowerCase();
    if (!/^(?:|7bit|8bit|binary|base64|quoted-printable)$/.test(how)) missed = true;
    let data = how === 'base64' ? unbase64(part.body) : how === 'quoted-printable' ? unquoted(part.body.replace(/=\r?\n/g, ''), '=') : Buffer.from(part.body, 'latin1');
    const names = fileNames(part);
    if (names.length || !/^text\//i.test(type)) {
      const mail = /^message\/rfc822/i.test(type);
      files.push({ name: names[0] || (mail ? 'message.eml' : 'part.bin'), also: names.slice(1), quiet: /^image\//i.test(type) && !/^\s*attachment/i.test(part.headers.get('content-disposition') || ''), bytes: () => data, ...(mail && !names.length ? { called: mailCalled } : {}) });
      return;
    }
    const set = (type.match(/charset\s*=\s*"?([\w.:-]+)/i) || ['', ''])[1];
    if (set && !/^(?:utf-?8|us-ascii)$/i.test(set)) data = Buffer.from(lettersOf(data, set));
    const said = data.toString('utf8');
    meet(said);
    account = account || bankAccount(said);
    const name = /^text\/html/i.test(type) ? 'message.html' : 'message.txt';
    if (readBytes(name, data, noLine(add), { ...ctx, mail: true, depth: ctx.depth + 1, mismatch, own: passed ? site : '' }).read !== 'full') missed = true;
  };
  try { walk(top, 0); } catch { missed = true; }
  const inside = insideHits(files, 'email', add, { ...ctx, mail: true }, (name) => `in the attachment ${name}`);
  for (const [k, v] of top.headers) if (!/^(?:from|to|cc|reply-to|subject|date)$/.test(k) && ordersForAi(headerWords(v))) add('hidden-orders', { key: `header:${k}:${squash(headerWords(v))}`, detail: 'in a part of the email that mail apps do not show' });
  for (const mine of new Set([site, replies])) for (const other of met) if (mine && (imitates(mine, other) || nearly(mine, other))) add('lookalike-site', { key: `near:${mine}:${other}`, title: 'An email comes from a near copy of an address you know', detail: `${mine} is not ${other}`, ...(imitates(mine, other) || replies !== site ? {} : { level: 'look' }) });
  if (account && replies && replies !== site && !passed && !failed && !wrongName) add('fake-sender', { key: `account:${replies}:${account}`, site: replies, level: 'look', title: 'An email names a bank account, and replies to it go to somebody else', detail: `it came from ${site} and replies go to ${replies}` });
  return { ...inside, ...(missed ? { read: 'outside', why: 'mail' } : {}), mail: true };
}

// What to call an email that has no file name of its own, and what makes it
// the same email tomorrow.
function mailCalled(buf) {
  const { headers } = mimePart(buf.toString('latin1', 0, 65536));
  const get = (k) => headerWords((headers.get(k) || '').split('\n')[0]);
  return { shown: cleanName(get('subject')) || 'an email without a subject', key: ['message-id', 'date', 'from', 'subject'].map(get).join('\n') };
}

// Many emails in one file, the way Google and Thunderbird save them. Each
// starts with "From ", an address and a date, and then its headers.
const MAIL_START = /^From (?=[^\r\n]*\d:\d\d)(?=[^\r\n]*\b(?:19|20)\d\d\b)[^\r\n]*\r?\n(?:[\w-]+:|>From )/;
const startsMail = (buf, at) => buf[at] === 0x46 && MAIL_START.test(buf.toString('latin1', at, at + 1100));
// A letter can start with "From Monday 4 May 2026 10:30" too, so the first
// email has to have the headers of one.
const isMailbox = (buf) => startsMail(buf, 0) && /^(?:from|date|received|message-id):/im.test(buf.toString('latin1', 0, 65536).split(/\r?\n\r?\n/, 1)[0]);

function mailboxHits(buf, add, ctx) {
  const at = [0];
  for (let i = buf.indexOf('\nFrom '); i !== -1; i = buf.indexOf('\nFrom ', i + 1)) if (startsMail(buf, i + 1)) at.push(i + 1);
  const items = at.map((from, i) => ({
    name: 'message.eml',
    called: mailCalled,
    bytes: () => {
      const mail = buf.subarray(buf.indexOf(10, from) + 1, at[i + 1]);
      // A line of the text that starts with "From " was saved as ">From ".
      return mail.includes('\n>') ? Buffer.from(mail.toString('latin1').replace(/^>(>*From )/gm, '$1'), 'latin1') : mail;
    },
  }));
  return { ...insideHits(items, 'mailbox', add, ctx, (name) => `in the email "${name}"`), mail: true };
}

module.exports = { checkBytes };
