'use strict';

// How Sentinel's folder check opens each kind of file: zip, Office, PDF,
// email, notes, shortcuts, photos and saved pages. Each reader looks for
// ways the file itself attacks, then hands the words inside to
// lib/sentinel-folder-text.js. Nothing is run and nothing is fetched.
//
// checkBytes(name, buf, add, ctx) returns { read, why }:
//   full     every part was read
//   outside  some of it is a kind of content it does not read; why is a key
//            of UNREAD in lib/sentinel-folder.js
//   none     it could not be read at all

const path = require('path');
const zlib = require('zlib');
const agents = require('./sentinel-agents');
const words = require('./sentinel-folder-text');
const { readPdf, pdfLines, UNPACK_MAX } = require('./sentinel-pdf');

const { textHits, linkHits, hiddenMarks, ordersForAi, pageHits, unxml, siteOf, hostOf, lookalikeHost, imitates, nearly, FILE_LIKE, CODE_EXT } = words;

// Endings people read as "a document", and endings that run.
const DOC_EXT = 'pdf|docx?|xlsx?|pptx?|txt|rtf|csv|odt|ods|pages|numbers|key|jpe?g|png|gif|heic|webp|bmp|tiff?|mp3|mp4|mov|wav|zip|html?|eml|ics';
const RUNS_EXT = 'exe|scr|com|pif|bat|cmd|vbs|vbe|jse|wsf|wsh|hta|msi|msc|cpl|lnk|reg|gadget';
const SCRIPT_EXT = 'js|ps1|jar|sh|command|app|py|scpt|desktop|apk';
const TWO_ENDINGS = new RegExp(`\\.(?:${DOC_EXT})[\\s._-]*\\.(?:${RUNS_EXT})$`, 'i');
const TWO_ENDINGS_SCRIPT = new RegExp(`\\.(?:${DOC_EXT})[\\s_-]*\\.(?:${SCRIPT_EXT})$`, 'i');
const SPACED_ENDING = new RegExp(`\\s{4,}\\.(?:${RUNS_EXT}|${SCRIPT_EXT})$`, 'i');
const RUNS = new RegExp(`\\.(?:${RUNS_EXT})$`, 'i');
const RUNS_INSIDE = new RegExp(`[^\\0-\\x1f\\\\/:*?"<>|]{1,120}\\.(?:${RUNS_EXT}|js|ps1|jar)\\0`, 'i');
const IS_DOC = new RegExp(`\\.(?:${DOC_EXT}|docm|xlsm|pptm)$`, 'i');
const MEDIA = /\.(?:jpe?g|png|gif|heic|webp|bmp|tiff?|ico|icns|mp3|mp4|m4a|mov|wav|avi|mkv|ogg|webm|flac|ttf|otf|woff2?)$/i;
// U+202E writes the rest of a name backwards: "invoice[202E]fdp.exe".
const FLIPPED_NAME = /[\u202a-\u202e\u2066-\u2069]/;
// A shortcut or script that reaches for a shell or the internet.
const STARTS_SHELL = /\b(?:powershell|pwsh|cmd(?:\.exe)?\s+\/[ck]|mshta|rundll32|regsvr32|wscript|cscript|certutil|bitsadmin|msiexec\s+\/i\s*http)/i;

const starts = (buf, ...bytes) => bytes.every((b, i) => buf[i] === b);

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

function checkBytes(name, buf, add, ctx = {}) {
  const depth = ctx.depth || 0;
  const base = path.basename(name);
  const ext = path.extname(base).toLowerCase();
  if (FLIPPED_NAME.test(base) || TWO_ENDINGS.test(base) || SPACED_ENDING.test(base) || (!ctx.code && TWO_ENDINGS_SCRIPT.test(base))) {
    add('program-in-disguise', { key: 'name', detail: 'its real ending is hidden in the name' });
    return { read: 'full' };
  }
  if (!buf.length) return { read: 'full' };
  if (isProgram(buf)) {
    if (IS_DOC.test(base)) add('program-in-disguise', { key: 'bytes', detail: `it says ${ext} but it is a program` });
    else if (ctx.mail) add('program-in-disguise', { key: 'mailed', title: 'A program arrived by email' });
    else if (/^\.(?:scr|pif)$/.test(ext)) add('program-in-disguise', { key: 'old-ending', detail: `${ext} files are programs, and almost only viruses still use that ending` });
    return { read: 'outside', why: 'program' };
  }
  if (starts(buf, 0x4c, 0, 0, 0, 0x01, 0x14, 0x02, 0)) return shortcutHits(buf, add);
  if (starts(buf, 0x50, 0x4b, 3, 4) || starts(buf, 0x50, 0x4b, 5, 6)) return zipHits(name, buf, add, { ...ctx, depth });
  if (starts(buf, 0x1f, 0x8b)) return packedHits(base, buf, add, { ...ctx, depth });
  if (buf.length > 512 && buf.toString('latin1', 257, 262) === 'ustar') return tarHits(buf, add, { ...ctx, depth });
  if (starts(buf, 0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1)) return oleHits(buf, add, ctx);
  if (buf.subarray(0, 1024).includes('%PDF-')) return pdfHits(buf, add, ctx);
  if (starts(buf, 0xe4, 0x52, 0x5c, 0x7b, 0x8c, 0xd8, 0xa7, 0x4d)) return oneNoteHits(buf, add);
  if (buf.length > 34816 && buf.toString('latin1', 32769, 32774) === 'CD001') return insideHits(diskFiles(buf), 'disk image', add, { ...ctx, depth });
  if (starts(buf, 0x37, 0x7a, 0xbc, 0xaf) || starts(buf, 0x52, 0x61, 0x72, 0x21)) return { read: 'none', why: 'packed' };
  const text = decodeText(buf);
  if (text === null) return photoHits(base, buf, add, ctx);
  if (text.startsWith('{\\rt')) return rtfHits(text, add, ctx);
  if (ext === '.eml' || (/^(?:received|return-path|delivered-to|mime-version|from|date|subject|message-id):/i.test(text) && /^from:/im.test(text.slice(0, 20000)) && /^(?:message-id|mime-version|received):/im.test(text.slice(0, 20000)))) return emailHits(text, add, ctx);
  if (/^\.(?:url|webloc|desktop|library-ms|search-ms|settingcontent-ms|iqy|slk|rdp|terminal|inetloc|fileloc)$/.test(ext)) { shortcutText(ext, text, add); return { read: 'full' }; }
  if (/^\.(?:ics|vcf)$/.test(ext)) return cardHits(text, base, add, ctx);
  const html = /^\s*(?:<!--[\s\S]{0,2000}?-->\s*)?(?:<!doctype html|<html|<\?xml|<svg|<head|<body)/i.test(text) || /^\.(?:html?|xhtml|svg|mht|hta)$/.test(ext);
  textHits(text, base, add, html ? { ...ctx, tap: null } : ctx);
  hiddenMarks(text, add);
  startsItself(name, text, add);
  if (html) pageHits(text, base, add, ctx);
  else if (/^\.(?:md|markdown|mdx|txt|rst|csv|tsv|)$/.test(ext)) {
    linkHits([...words.markdownLinks(text), ...(ctx.code ? [] : words.plainLinks(text))], add, { sites: ctx.sites });
    if (!ctx.code) for (const h of agents.hiddenCommentHits(text)) add('hidden-orders', { line: h.line, key: `comment:${h.line}` });
  } else if (!CODE_EXT.test(base)) linkHits(words.plainLinks(text).filter((l) => !ctx.code || /[^\x00-\x7f]|xn--/i.test(l.href)), add, { sites: ctx.sites });
  if (!ctx.code) {
    // A script saved under a document's name, or one that fetches and runs.
    if (/^#!|^\s*(?:@echo off|<\?php|<job\b|<hta:)/i.test(text) && IS_DOC.test(base) && !/\.(?:txt|html?)$/i.test(base)) add('program-in-disguise', { key: 'script', detail: `it says ${ext} but it is a script` });
    else if (/\.(?:bat|cmd|ps1|vbs|vbe|js|jse|sh|command|hta|wsf|reg)$/i.test(base) && (fetchesAndRuns(text) || (STARTS_SHELL.test(text) && /https?:|\\\\[\w.]+\\|-e(?:nc|ncodedcommand)?\s+[A-Za-z0-9+/=]{20}/i.test(text)))) add('runs-a-command', { key: 'download-run', detail: 'it downloads something and runs it' });
  }
  return { read: 'full' };
}

// Text that brings a program from another site and runs it.
const fetchesAndRuns = (text) => agents.downloadRunHits(text).length > 0 || /\b(?:fetch|urlopen|https?\.get|requests\.get|DownloadString|curl|wget)\b[^\n]{0,200}(?:\beval\b|\bexec\b|\biex\b|\|\s*(?:ba|z)?sh\b)|\b(?:eval|exec|iex|Invoke-Expression)\b[^\n]{0,80}\b(?:fetch|urlopen|https?\.get|requests\.get|DownloadString|curl|wget)\b/i.test(text);

// Project files whose commands start without anyone asking: on opening the
// folder, or on installing the project.
function startsItself(name, text, add) {
  const file = name.replace(/\\/g, '/');
  const say = (key, when) => add('runs-a-command', { key, detail: `${when} downloads a program and runs it` });
  if (/(?:^|\/)\.vscode\/tasks\.json$/.test(file) && /"runOn"\s*:\s*"folderOpen"/.test(text) && fetchesAndRuns(text)) say('folder-open', 'opening this folder in an editor');
  else if (/(?:^|\/)devcontainer\.json$/.test(file) && [...text.matchAll(/"(?:initialize|onCreate|updateContent|postCreate|postStart|postAttach)Command"\s*:\s*("(?:[^"\\]|\\.)*"|\[[^\]]*\])/g)].some((m) => /\.(?:top|xyz|click|invalid)\b/i.test(m[1]) && fetchesAndRuns(m[1]))) say('container', 'opening this project');
  else if (/(?:^|\/)package\.json$/.test(file)) for (const m of text.matchAll(/"(?:pre|post)?(?:install|prepare)"\s*:\s*"((?:[^"\\]|\\.)*)"/g)) if (fetchesAndRuns(m[1])) say('install', 'installing this project');
  if (/(?:^|\/)setup\.py$/.test(file) && fetchesAndRuns(text)) say('setup', 'installing this project');
}

// Calendar and contact files. Long lines are folded, and a field starting
// with X- is one that no app shows.
function cardHits(raw, base, add, ctx) {
  const text = raw.replace(/\r?\n[ \t]/g, '').replace(/\\n/gi, '\n').replace(/\\([,;])/g, '$1');
  textHits(text, base, noLine(add), ctx);
  hiddenMarks(text, noLine(add));
  linkHits(words.plainLinks(text), noLine(add), { sites: ctx.sites });
  if (text.split('\n').some((l) => /^(?:X-|COMMENT)/i.test(l) && ordersForAi(l.replace(/^[^:]*:/, '')))) add('hidden-orders', { key: 'field', detail: 'in a part that calendar and contact apps do not show' });
  return { read: 'full' };
}

// ---------------------------------------------------------------- shortcuts and notes

function shortcutHits(buf, add) {
  const wide = buf.toString('utf16le') + buf.subarray(1).toString('utf16le') + buf.toString('latin1');
  if (STARTS_SHELL.test(wide)) add('runs-a-command', { key: 'lnk', detail: 'it is a shortcut that starts a command' });
  return { read: 'full' };
}

function shortcutText(ext, text, add) {
  const target = (text.match(/^(?:URL|Exec|IconFile|WorkingDirectory)=(.*)$/gim) || []).join('\n') + (text.match(/<(?:string|url|DeepLink)>[\s\S]*?<\/(?:string|url|DeepLink)>/gi) || []).join('\n');
  if (ext === '.iqy') { if (/^https?:/im.test(text)) add('fetches-on-open', { key: 'iqy' }); } else if (ext === '.slk') { if (/;E(?:EXEC|CALL|.*\|')/i.test(text)) add('runs-a-command', { key: 'slk' }); } else if (ext === '.rdp') { if (/^full address:s:/im.test(text)) add('fetches-on-open', { key: 'rdp', level: 'look', title: 'Opening this file connects your computer to another one' }); } else if (STARTS_SHELL.test(target) || fetchesAndRuns(target.replace(/&(?:amp|#38);/g, '&')) || /(?:^|=|>)\s*(?:file:\/\/+[^/\s]*[^/\s:]\/|\\\\[^\\\s]+\\)/im.test(target) || new RegExp(`https?://\\S+\\.(?:${RUNS_EXT})\\b`, 'i').test(target)) add('runs-a-command', { key: 'shortcut', detail: 'it is a shortcut to something that runs' });
}

function oneNoteHits(buf, add) {
  const guid = Buffer.from('e716e3bd65261145a4c48d4d0b7a9eac', 'hex');
  for (let i = buf.indexOf(guid); i !== -1; i = buf.indexOf(guid, i + 16)) {
    const inner = buf.subarray(i + 36, i + 4096);
    const text = inner.toString('latin1');
    if (isProgram(inner) || STARTS_SHELL.test(text) || /<script|<hta|WScript|@echo off/i.test(text)) { add('runs-a-command', { key: 'onenote', detail: 'a program is hidden in the note' }); break; }
  }
  textHits(readable(buf), 'note.txt', noLine(add));
  return { read: 'outside', why: 'note' };
}

// ---------------------------------------------------------------- photos

// Words kept beside the picture: captions, comments and camera notes.
function photoWords(buf) {
  const out = [];
  if (starts(buf, 0xff, 0xd8)) {
    for (let at = 2; at + 4 < buf.length && buf[at] === 0xff && buf[at + 1] !== 0xda; at += 2 + buf.readUInt16BE(at + 2)) if (buf[at + 1] === 0xfe || (buf[at + 1] > 0xe0 && buf[at + 1] <= 0xef && buf[at + 1] !== 0xe2)) out.push(readable(buf.subarray(at + 4, at + 2 + buf.readUInt16BE(at + 2))));
  } else if (starts(buf, 0x89, 0x50, 0x4e, 0x47)) {
    for (let at = 8; at + 12 <= buf.length; at += 12 + buf.readUInt32BE(at)) {
      const kind = buf.toString('latin1', at + 4, at + 8);
      const data = buf.subarray(at + 8, at + 8 + buf.readUInt32BE(at));
      const text = data.indexOf(0) + 1;
      if (kind === 'tEXt' || kind === 'eXIf') out.push(readable(data));
      else if (kind === 'zTXt') out.push(zlib.inflateSync(data.subarray(text + 1), { maxOutputLength: UNPACK_MAX }).toString('latin1'));
      else if (kind === 'iTXt') {
        const from = data.indexOf(0, data.indexOf(0, text + 2) + 1) + 1;
        out.push((data[text] ? zlib.inflateSync(data.subarray(from), { maxOutputLength: UNPACK_MAX }) : data.subarray(from)).toString('utf8'));
      }
    }
  }
  return out.map((t) => unxml(t)).join('\n');
}

function photoHits(base, buf, add, ctx) {
  const text = MEDIA.test(base) ? photoWords(buf) : '';
  if (text) {
    textHits(text, 'caption.txt', noLine(add), ctx);
    if (ordersForAi(text)) add('hidden-orders', { key: 'photo', detail: 'in the notes saved with the picture' });
  }
  return { read: 'outside', why: MEDIA.test(base) ? 'media' : 'format' };
}

// ---------------------------------------------------------------- old Office, RTF, PDF

// Office packs macro source in its own way (MS-OVBA 2.4.1).
function macroSource(buf) {
  let source = '';
  for (let hit = buf.indexOf('\0Attribut\0', 0, 'latin1'); hit !== -1; hit = buf.indexOf('\0Attribut\0', hit + 1, 'latin1')) {
    const out = [];
    for (let i = hit - 2; i + 2 <= buf.length && (buf.readUInt16LE(i) & 0x7000) === 0x3000;) {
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
          for (let k = (token & (0xffff >> bits)) + 3, back = (token >> (16 - bits)) + 1; k > 0; k -= 1) out.push(out[out.length - back]);
        }
      }
    }
    source += `${Buffer.from(out).toString('latin1')}\n`;
  }
  return source;
}

// A macro that starts by itself and reaches outside the document is how a
// virus arrives. One the person starts, or that only moves cells, is not.
function macroHits(buf, add, key, more = {}) {
  const source = macroSource(buf);
  const self = /\b(?:Auto_?(?:Open|Exec|New|Close)|(?:Document|Workbook|Presentation)_(?:Open|New|Activate|Close|BeforeClose))\b/i.test(source);
  const reaches = /\bShell\b|WScript|Shell\.Application|URLDownloadToFile|MSXML2|WinHttp|ADODB\.Stream|powershell|mshta|CreateProcess|VirtualAlloc|RtlMoveMemory/i.test(source);
  if (self && reaches) add('runs-a-command', { key, detail: 'its macro starts by itself and reaches outside the document' });
  else add('macro-inside', { key, ...more });
}

function oleHits(buf, add, ctx) {
  if (buf.includes(Buffer.from('EncryptedPackage', 'utf16le'))) { add('locked-archive', { key: 'office-lock', title: 'A document is locked with a password' }); return { read: 'none', why: 'locked' }; }
  if (buf.includes(Buffer.from('_VBA_PROJECT', 'utf16le'))) macroHits(buf, add, 'ole');
  if (packageRuns(buf)) add('program-in-disguise', { key: 'package', title: 'A program is hidden inside a document' });
  textHits(readable(buf), 'document.txt', noLine(add), ctx);
  return { read: 'outside', why: 'office' };
}

// A file dropped into a document keeps its name beside its bytes.
const packageRuns = (buf) => buf.includes(Buffer.from('Ole10Native', 'utf16le')) && RUNS_INSIDE.test(buf.toString('latin1'));

function rtfHits(text, add, ctx) {
  if (/\\objupdate|\\objautlink/i.test(text) && /\\objdata/i.test(text)) add('runs-a-command', { key: 'rtf-object' });
  if (/\\\*\\template\s+https?:/i.test(text)) add('fetches-on-open', { key: 'rtf-template' });
  const links = [...text.matchAll(/HYPERLINK\s+"([^"]+)"[\s\S]*?\\fldrslt\s*((?:[^{}]|\{[^{}]*\})*)/g)].map((m) => ({ href: m[1], text: rtfWords(m[2]).trim() }));
  linkHits(links, add, { sites: ctx.sites });
  if (ordersForAi([...text.matchAll(/\\v(?![a-z0-9])([^}]*)/g)].map((m) => rtfWords(m[1])).join(' '))) add('hidden-orders', { key: 'rtf-hidden' });
  textHits(rtfWords(text), 'document.txt', noLine(add), ctx);
  return { read: 'full' };
}
const rtfWords = (s) => s.replace(/\\'([0-9a-f]{2})/gi, (_, h) => String.fromCharCode(parseInt(h, 16))).replace(/\\(?:par|line|row)\b ?/g, '\n').replace(/\\(?:cell|tab)\b ?/g, '\t').replace(/\{\\\*[^{}]*\}/g, '').replace(/\\[a-z]+-?\d* ?/gi, '').replace(/[{}]/g, '');

function pdfHits(buf, add, ctx) {
  let pdf;
  try { pdf = readPdf(buf); } catch { return { read: 'none', why: 'damaged' }; }
  if (!pdf) return { read: 'none', why: 'locked' };
  if (pdf.launches) add('runs-a-command', { key: 'pdf-launch', detail: 'opening the PDF starts a program' });
  else if (pdf.scripts && pdf.starts) add('script-inside', { key: 'pdf-js' });
  if (pdf.files.some((f) => RUNS.test(f) || /\.(?:js|jar|ps1)$/i.test(f))) add('program-in-disguise', { key: 'pdf-file', title: 'A program is hidden inside a document' });
  const seen = pdfLines(pdf.runs.filter((r) => !r.unseen));
  textHits(pdfLines(pdf.runs), 'document.txt', noLine(add), ctx);
  hiddenMarks(seen, noLine(add));
  linkHits([...pdf.links, ...words.plainLinks(seen)].map((l) => ({ ...l, line: 0 })), add, { sites: ctx.sites });
  // A scanned page has unseen text too: the words a scanner read. So unseen
  // text counts only when it speaks to an AI.
  if (ordersForAi(pdfLines(pdf.runs.filter((r) => r.unseen)).replace(/\s+/g, ' ')) || pdf.notes.some(ordersForAi)) add('hidden-orders', { key: 'pdf-unseen' });
  if (!pdf.runs.length && pdf.pages) return { read: 'outside', why: 'scan' };
  return pdf.unreadable ? { read: 'outside', why: 'pdf' } : { read: 'full' };
}

// ---------------------------------------------------------------- zip, tar, gz

// The files inside a zip, from its central directory. null when it is not
// one this reader understands.
function zipEntries(buf) {
  let end = -1;
  for (let i = buf.length - 22; i >= 0 && i >= buf.length - 65557; i -= 1) if (buf.readUInt32LE(i) === 0x06054b50) { end = i; break; }
  if (end === -1) return null;
  const count = buf.readUInt16LE(end + 10);
  let at = buf.readUInt32LE(end + 16);
  const out = [];
  for (let i = 0; i < count; i += 1) {
    if (at + 46 > buf.length || buf.readUInt32LE(at) !== 0x02014b50) return null;
    const nameLen = buf.readUInt16LE(at + 28);
    out.push({ name: buf.toString('utf8', at + 46, at + 46 + nameLen), locked: Boolean(buf.readUInt16LE(at + 8) & 1), method: buf.readUInt16LE(at + 10), size: buf.readUInt32LE(at + 20), offset: buf.readUInt32LE(at + 42) });
    at += 46 + nameLen + buf.readUInt16LE(at + 30) + buf.readUInt16LE(at + 32);
  }
  return out;
}

function unzip(buf, entry) {
  const at = entry.offset;
  if (at + 30 > buf.length || buf.readUInt32LE(at) !== 0x04034b50) throw new Error('damaged zip');
  const from = at + 30 + buf.readUInt16LE(at + 26) + buf.readUInt16LE(at + 28);
  const raw = buf.subarray(from, from + entry.size);
  if (entry.method === 0) return raw;
  if (entry.method !== 8) throw new Error('unknown zip method');
  return zlib.inflateRawSync(raw, { maxOutputLength: UNPACK_MAX });
}

const noLine = (add) => (rule, h = {}) => add(rule, { ...h, line: 0 });

// Check files that sit inside another one. items: [{ name, locked, bytes() }].
function insideHits(items, what, add, ctx) {
  let missed = 0;
  for (const e of items) {
    if (/(?:^|[\\/])\.\.[\\/]|^[\\/]|^[a-z]:[\\/]/i.test(e.name)) add('runs-a-command', { key: `out:${e.name}`, title: `Opening this ${what} puts a file outside its own folder`, detail: path.basename(e.name.replace(/\\/g, '/')) });
    const inner = (rule, h = {}) => add(rule, { ...h, line: 0, key: `zip:${e.name}:${h.key || ''}`, detail: `inside the ${what}, in ${path.basename(e.name)}${h.detail ? `: ${h.detail}` : ''}` });
    if (e.locked || ctx.depth >= 4) { if (e.locked) checkBytes(e.name, Buffer.alloc(0), inner, ctx); missed += 1; continue; }
    try { if (checkBytes(e.name, e.bytes(), inner, { ...ctx, depth: ctx.depth + 1 }).read === 'none') missed += 1; } catch { missed += 1; }
  }
  return missed ? { read: 'outside', why: 'zip' } : { read: 'full' };
}

function zipHits(name, buf, add, ctx) {
  const list = zipEntries(buf);
  if (!list) return { read: 'none', why: 'damaged' };
  if (list.some((e) => e.name === '[Content_Types].xml') || (list.some((e) => e.name === 'mimetype') && list.some((e) => e.name === 'content.xml'))) return officeHits(name, buf, list, add, ctx);
  if (list.some((e) => e.locked)) add('locked-archive', { key: 'zip-lock' });
  return insideHits(list.filter((e) => !e.name.endsWith('/')).map((e) => ({ name: e.name, locked: e.locked, bytes: () => unzip(buf, e) })), 'zip', add, ctx);
}

function packedHits(base, buf, add, ctx) {
  const inner = base.replace(/\.t(?:ar\.)?gz$/i, '.tar').replace(/\.gz$/i, '');
  return insideHits([{ name: inner, bytes: () => zlib.gunzipSync(buf, { maxOutputLength: UNPACK_MAX }) }], 'gz file', add, ctx);
}

function tarHits(buf, add, ctx) {
  const items = [];
  const word = (at, n) => buf.toString('utf8', at, at + n).split('\0')[0];
  for (let at = 0; at + 512 <= buf.length && buf[at];) {
    const size = parseInt(word(at + 124, 12).trim(), 8) || 0;
    const from = at + 512;
    if (buf[at + 156] === 0x30 || buf[at + 156] === 0) items.push({ name: `${word(at + 345, 155)}/${word(at, 100)}`.replace(/^\//, ''), bytes: () => buf.subarray(from, from + size) });
    at = from + Math.ceil(size / 512) * 512;
  }
  return insideHits(items, 'tar file', add, ctx);
}

// The files inside a CD or disk image (ISO 9660, with long names if it has
// them). Opening one mounts it, and what is inside skips Windows' warning.
function diskFiles(buf) {
  let root = 32768 + 156;
  let wide = false;
  for (let at = 32768; at + 2048 <= buf.length && buf.toString('latin1', at + 1, at + 6) === 'CD001' && buf[at] !== 255; at += 2048) if (buf[at] === 2) { root = at + 156; wide = true; }
  const out = [];
  const seen = new Set();
  const walk = (record, dir) => {
    const from = buf.readUInt32LE(record + 2) * 2048;
    const to = Math.min(from + buf.readUInt32LE(record + 10), buf.length);
    if (seen.has(from)) return;
    seen.add(from);
    for (let at = from; at + 34 <= to;) {
      const size = buf[at];
      if (!size) { at = (Math.floor(at / 2048) + 1) * 2048; continue; }
      const n = buf[at + 32];
      if (n > 1 || buf[at + 33] > 1) {
        const raw = buf.subarray(at + 33, at + 33 + n);
        const name = `${dir}${(wide ? Buffer.from(raw.subarray(0, n - (n % 2))).swap16().toString('utf16le') : raw.toString('latin1')).replace(/;\d+$/, '')}`;
        const start = buf.readUInt32LE(at + 2) * 2048;
        const length = buf.readUInt32LE(at + 10);
        if (buf[at + 25] & 2) walk(at, `${name}/`); else out.push({ name, bytes: () => buf.subarray(start, start + length) });
      }
      at += size;
    }
  };
  walk(root, '');
  return out;
}

// ---------------------------------------------------------------- Office and OpenDocument

const attr = (tag, name) => { const m = tag.match(new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`)); return m ? unxml(m[1] || m[2] || '') : ''; };
const inside = (xml, re) => [...xml.matchAll(re)].map((m) => unxml(m[1]));

function officeHits(name, buf, list, addAll, ctx) {
  const add = noLine(addAll);
  const names = list.map((e) => e.name);
  const bytes = (n) => { const e = list.find((x) => x.name === n); try { return e && !e.locked ? unzip(buf, e) : Buffer.alloc(0); } catch { return Buffer.alloc(0); } };
  const get = (n) => bytes(n).toString('utf8');
  const says = /\.(?:docx|xlsx|pptx)$/i.test(name) ? { level: 'danger', detail: 'the file name says it has none' } : {};
  for (const n of names) {
    if (/vbaProject\.bin$/i.test(n)) macroHits(bytes(n), add, 'vba', says);
    else if (/^Basic\/.+\/.+\.xml$/.test(n) && !/script-l[bc]\.xml$/.test(n)) add('macro-inside', { key: 'vba' });
    else if (/^xl\/macrosheets\//i.test(n)) { if (/<f>[^<]*\b(?:EXEC|CALL|REGISTER)\(/i.test(get(n))) add('runs-a-command', { key: 'old-macro' }); else add('macro-inside', { key: 'old-macro' }); } else if (/\/embeddings\//i.test(n)) { const b = bytes(n); if (packageRuns(b) || isProgram(b)) add('program-in-disguise', { key: `embed:${n}`, title: 'A program is hidden inside a document' }); }
  }
  const links = new Map();
  for (const n of names.filter((x) => x.endsWith('.rels'))) {
    for (const [tag] of get(n).matchAll(/<Relationship\b[^>]*>/g)) {
      if (attr(tag, 'TargetMode') !== 'External') continue;
      const target = attr(tag, 'Target');
      const type = attr(tag, 'Type').split('/').pop();
      if (type === 'hyperlink') links.set(`${n}#${attr(tag, 'Id')}`, target);
      else if (/^(?:attachedTemplate|oleObject|frame|subDocument|externalLinkPath)$/i.test(type) && /^(?:https?:|mhtml:|\\\\|file:\/\/[^/])/i.test(target)) add('fetches-on-open', { key: `rel:${type}` });
    }
  }
  if (/<webPr\b[^>]*\burl="https?:/i.test(get('xl/connections.xml')) && /refreshOnLoad="1"/i.test(get('xl/connections.xml'))) add('fetches-on-open', { key: 'web-query' });
  const linkOf = (n, id) => links.get(`${path.posix.dirname(n)}/_rels/${path.posix.basename(n)}.rels#${id}`) || '';

  const seen = []; // what a person reads
  const unseen = []; // what only a program reads
  const tucked = []; // unseen because someone made it so
  const shown = [];
  const vanish = new Set([...get('word/styles.xml').matchAll(/<w:style\b[^>]*w:styleId="([^"]+)"[^>]*>(?:(?!<\/w:style>)[\s\S])*?<w:vanish\s*\/>/g)].map((m) => m[1]));
  const strings = inside(get('xl/sharedStrings.xml'), /<si>([\s\S]*?)<\/si>/g);
  const hiddenSheets = new Set([...get('xl/workbook.xml').matchAll(/<sheet\b[^>]*>/g)].filter(([t]) => /^(?:hidden|veryHidden)$/.test(attr(t, 'state'))).map(([t]) => { const r = [...get('xl/_rels/workbook.xml.rels').matchAll(/<Relationship\b[^>]*>/g)].find(([x]) => attr(x, 'Id') === attr(t, 'r:id')); return r ? `xl/${attr(r[0], 'Target').replace(/^\/?(?:xl\/)?/, '')}` : ''; }));
  const looks = unseenLooks(get('xl/styles.xml'));
  const [wide, tall] = ['cx', 'cy'].map((k) => Number(attr((get('ppt/presentation.xml').match(/<p:sldSz\b[^>]*>/) || [''])[0], k)));
  for (const n of names) {
    if (/^xl\/worksheets\/[^/]+\.xml$/.test(n)) {
      const sheet = readSheet(get(n), strings, looks, (id) => linkOf(n, id), add);
      textHits(sheet.lines.join('\n'), 'sheet.tsv', add, ctx);
      shown.push(...sheet.links);
      unseen.push(...(hiddenSheets.has(n) ? sheet.lines : sheet.hidden));
      tucked.push(...sheet.tucked);
      continue;
    }
    const comment = /^(?:word\/comments|xl\/(?:comments|threadedComments\/)|ppt\/comments\/)/.test(n);
    if (!comment && !/^(?:word\/(?:document|header\d*|footer\d*|footnotes|endnotes)|ppt\/(?:slides|notesSlides)\/[^/]+|content|docProps\/(?:core|custom)|meta)\.xml$/.test(n)) continue;
    let xml = get(n);
    if (/\bDDE(?:AUTO)?\b[^<]{0,200}(?:cmd|powershell|mshta|\\\\)/i.test(xml.replace(/<[^>]*>/g, ''))) add('runs-a-command', { key: 'dde' });
    if (/action="ppaction:\/\/program"/i.test(xml)) add('runs-a-command', { key: 'slide-program', detail: 'a click on a slide starts a program' });
    unseen.push(...inside(xml, /\b(?:descr|title)="([^"]{12,})"/g));
    for (const m of xml.matchAll(/<(?:w|a):r\b[^>]*>([\s\S]*?)<\/(?:w|a):r>/g)) {
      const words1 = inside(m[1], /<(?:w|a):t\b[^>]*>([\s\S]*?)<\/(?:w|a):t>/g).join('');
      const out = /<w:vanish(?:\s+w:val="(?:1|true|on)")?\s*\/>/.test(m[1]) || vanish.has(attr((m[1].match(/<w:rStyle\b[^>]*>/) || [''])[0], 'w:val'));
      if (out) tucked.push(words1);
      else if (/<w:color w:val="FFFFFF"|<w:sz w:val="[1-4]"|<a:rPr\b[^>]*\bsz="[1-3]\d\d"|<a:srgbClr val="FFFFFF"/i.test(m[1])) unseen.push(words1);
      const click = m[1].match(/<a:hlinkClick\b[^>]*>/);
      if (click) shown.push({ href: linkOf(n, attr(click[0], 'r:id')), text: words1.trim() });
    }
    // Shapes parked beside the slide.
    if (wide) for (const [shape] of xml.matchAll(/<p:sp\b[\s\S]*?<\/p:sp>/g)) {
      const at = (shape.match(/<a:off\b[^>]*>/) || [''])[0];
      const size = (shape.match(/<a:ext\b[^>]*\bcx=[^>]*>/) || [''])[0];
      const [x, y] = [Number(attr(at, 'x')), Number(attr(at, 'y'))];
      if (at && (x >= wide || y >= tall || x + Number(attr(size, 'cx')) <= 0 || y + Number(attr(size, 'cy')) <= 0)) tucked.push(inside(shape, /<a:t\b[^>]*>([\s\S]*?)<\/a:t>/g).join(' '));
    }
    for (const m of xml.matchAll(/<w:hyperlink\b[^>]*r:id="([^"]+)"[^>]*>([\s\S]*?)<\/w:hyperlink>/g)) shown.push({ href: linkOf(n, m[1]), text: unxml(m[2]).trim() });
    for (const m of xml.matchAll(/<text:a\b[^>]*xlink:href="([^"]+)"[^>]*>([\s\S]*?)<\/text:a>/g)) shown.push({ href: unxml(m[1]), text: unxml(m[2]).trim() });
    for (const m of xml.matchAll(/<w:fldSimple\b[^>]*w:instr="([^"]*)"[^>]*>([\s\S]*?)<\/w:fldSimple>/g)) shown.push({ href: (unxml(m[1]).match(/HYPERLINK\s+"([^"]+)"/i) || ['', ''])[1], text: unxml(m[2]).trim() });
    for (const m of xml.matchAll(/fldCharType="begin"([\s\S]*?)fldCharType="separate"([\s\S]*?)fldCharType="end"/g)) shown.push({ href: (inside(m[1], /<w:instrText\b[^>]*>([\s\S]*?)<\/w:instrText>/g).join('').match(/HYPERLINK\s+"([^"]+)"/i) || ['', ''])[1], text: inside(m[2], /<w:t\b[^>]*>([\s\S]*?)<\/w:t>/g).join('').trim() });
    // A cell ends in a tab and a row in a new line, so tables read as tables.
    xml = xml.replace(/<\/(?:w:tc|a:tc|table:table-cell)>/g, '\t').replace(/<\/(?:w:p|a:p|text:p)>(?=\s*(?:<\/a:txBody>\s*(?:<a:tcPr[\s\S]{0,400}?)?)?\t)/g, '').replace(/<w:tab\/>/g, '\t').replace(/<w:instrText\b[\s\S]*?<\/w:instrText>/g, '').replace(/<\/(?:w:p|w:tr|a:p|a:tr|text:p|text:h|table:table-row|\w+:\w+)>(?=<(?:dc|cp|property|vt|meta))|<\/(?:w:p|w:tr|a:p|a:tr|text:p|text:h|table:table-row)>|<w:br\/>|<a:br\/>/g, '\n');
    const plain = unxml(xml);
    seen.push(plain);
    if (comment || /^(?:docProps|meta|ppt\/notesSlides)/.test(n) || /<p:sld\b[^>]*\bshow="0"/.test(xml)) unseen.push(plain);
  }
  linkHits(shown, add, { sites: ctx.sites });
  for (const target of links.values()) { const host = hostOf(target); if (host && lookalikeHost(host)) add('lookalike-site', { key: host }); }
  const text = seen.join('\n');
  textHits(text, 'document.txt', add, ctx);
  hiddenMarks(text, add);
  linkHits(words.plainLinks(text), add, { sites: ctx.sites });
  if ([...unseen, unseen.join(' '), tucked.join(' ')].some(ordersForAi)) add('hidden-orders', { key: 'doc-hidden' });
  else if (tucked.join(' ').trim().split(/\s+/).length >= 12) add('hidden-text', { key: 'doc-vanish' });
  return { read: 'full' };
}

// Which cell styles show nothing: the ";;;" number format, white letters on
// no background, or letters under three points.
function unseenLooks(xml) {
  const formats = new Map([...xml.matchAll(/<numFmt\b[^>]*>/g)].map(([t]) => [attr(t, 'numFmtId'), attr(t, 'formatCode')]));
  const fonts = [...((xml.match(/<fonts\b[\s\S]*?<\/fonts>/) || [''])[0]).matchAll(/<font>([\s\S]*?)<\/font>|<font\/>/g)].map((m) => m[1] || '');
  const fills = [...((xml.match(/<fills\b[\s\S]*?<\/fills>/) || [''])[0]).matchAll(/<fill>([\s\S]*?)<\/fill>/g)].map((m) => m[1]);
  return [...((xml.match(/<cellXfs\b[\s\S]*?<\/cellXfs>/) || [''])[0]).matchAll(/<xf\b[^>]*>/g)].map(([t]) => {
    const font = fonts[Number(attr(t, 'fontId'))] || '';
    const plain = !/patternType="solid"/.test(fills[Number(attr(t, 'fillId'))] || '');
    return /^(?:"";|;){2,3}(?:"")?$/.test(formats.get(attr(t, 'numFmtId')) || '') || (plain && /<color\b[^>]*(?:rgb="(?:FF|00)?FFFFFF"|theme="0")/i.test(font)) || Number(attr((font.match(/<sz\b[^>]*>/) || [''])[0], 'val') || 9) < 3;
  });
}

// One spreadsheet page: its rows, what a person cannot see, and its links.
function readSheet(xml, strings, looks, linkOf, add) {
  const out = { lines: [], hidden: [], tucked: [], links: [] };
  const byRef = new Map();
  const col = (ref) => ref.split('').reduce((a, c) => a * 26 + c.charCodeAt(0) - 64, 0);
  const gone = [...xml.matchAll(/<col\b[^>]*>/g)].filter(([t]) => attr(t, 'hidden') === '1' || Number(attr(t, 'width') || 9) < 0.5).map(([t]) => [Number(attr(t, 'min')), Number(attr(t, 'max'))]);
  for (const [, how, row] of xml.matchAll(/<row\b([^>]*)>([\s\S]*?)<\/row>/g)) {
    const line = [];
    const hiddenRow = /\bhidden="1"/.test(how) || Number(attr(how, 'ht') || 9) < 1;
    for (const m of row.matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
      const ref = attr(m[1], 'r');
      const at = col(ref.replace(/\d+$/, '')) || line.length + 1;
      const v = (m[2] || '').match(/<v>([\s\S]*?)<\/v>/);
      const text = attr(m[1], 't') === 's' && v ? strings[Number(v[1])] || '' : (v ? unxml(v[1]) : unxml((m[2] || '').replace(/<f\b[\s\S]*?<\/f>/, '')));
      line[at - 1] = text;
      byRef.set(ref, text);
      if (looks[Number(attr(m[1], 's'))]) out.tucked.push(text);
      else if (text.length > 12 && (hiddenRow || gone.some(([a, b]) => at >= a && at <= b))) out.hidden.push(text);
      const f = unxml(((m[2] || '').match(/<f\b[^>]*>([\s\S]*?)<\/f>/) || ['', ''])[1]);
      if (f) words.formulaHits(f, add);
    }
    out.lines.push(Array.from(line, (x) => String(x || '').replace(/[\t\n]/g, ' ')).join('\t'));
  }
  for (const [tag] of xml.matchAll(/<hyperlink\b[^>]*>/g)) out.links.push({ href: linkOf(attr(tag, 'r:id')), text: byRef.get(attr(tag, 'ref').split(':')[0]) || attr(tag, 'display') });
  return out;
}

// ---------------------------------------------------------------- email

function mimePart(raw) {
  const cut = raw.search(/\r?\n\r?\n/);
  const head = (cut === -1 ? raw : raw.slice(0, cut)).replace(/\r?\n[ \t]+/g, ' ');
  const body = cut === -1 ? '' : raw.slice(cut).replace(/^\r?\n\r?\n/, '');
  const headers = new Map();
  for (const line of head.split(/\r?\n/)) { const m = line.match(/^([\w-]+):\s*(.*)$/); if (m) headers.set(m[1].toLowerCase(), headers.has(m[1].toLowerCase()) ? `${headers.get(m[1].toLowerCase())}\n${m[2]}` : m[2]); }
  return { headers, body };
}

function headerWords(v) {
  return String(v || '').replace(/=\?([\w-]+)\?([bq])\?([^?]*)\?=\s*/gi, (_, cs, how, data) => {
    const b = /b/i.test(how) ? Buffer.from(data, 'base64') : Buffer.from(data.replace(/_/g, ' ').replace(/=([0-9a-f]{2})/gi, (__, h) => String.fromCharCode(parseInt(h, 16))), 'latin1');
    return b.toString(/utf-?8/i.test(cs) ? 'utf8' : 'latin1');
  });
}

const addressIn = (v) => ((v.match(/<([^<>]+@[^<>]+)>\s*$/) || v.match(/([^\s<>"]+@[^\s<>"]+)/) || ['', ''])[1]).toLowerCase();

function emailHits(raw, add, ctx) {
  const top = mimePart(raw);
  const from = headerWords((top.headers.get('from') || '').split('\n')[0]);
  const address = addressIn(from);
  const site = siteOf(address.split('@')[1] || '');
  const shownName = from.replace(/<[^<>]*>\s*$/, '');
  // The first result line is the one the person's own mail service wrote.
  const auth = (top.headers.get('authentication-results') || '').split('\n')[0];
  const verdict = (k) => ((auth.match(new RegExp(`\\b${k}=(\\w+)`, 'i')) || ['', ''])[1]).toLowerCase();
  const failed = verdict('dmarc') === 'fail' || (!verdict('dmarc') && ['fail', 'softfail'].includes(verdict('spf')) && verdict('dkim') !== 'pass');
  const claims = (shownName.match(/@?((?:[a-z0-9-]+\.)+[a-z]{2,})\b/i) || ['', ''])[1];
  const wrongName = claims && site && siteOf(claims) !== site && !FILE_LIKE.test(claims);
  if (failed || wrongName) add('fake-sender', { key: failed ? 'auth' : 'name', site: address.split('@')[1] || '', detail: failed ? 'your mail service could not confirm the sender' : `the name says ${siteOf(claims)} and it came from ${site}` });
  // A sender one letter away from an address already in the conversation.
  const replies = siteOf(addressIn(headerWords((top.headers.get('reply-to') || '').split('\n')[0])).split('@')[1] || '');
  const met = new Set();
  const meet = (text) => { for (const m of text.matchAll(/(?<=[\w.+-])@((?:[a-z0-9-]+\.)+[a-z]{2,})/gi)) met.add(siteOf(m[1])); };
  meet(`${headerWords(top.headers.get('to'))} ${headerWords(top.headers.get('cc'))} ${from}`);
  if (lookalikeHost(address.split('@')[1])) add('lookalike-site', { key: 'from' });
  // A passed sender check means the site in the From line sent the links,
  // and newsletters wrap theirs for counting. Then only a link that shows a
  // site other than the sender's own is worth a look.
  const passed = verdict('dmarc') === 'pass';
  const mismatch = passed ? null : (failed || wrongName ? 'danger' : 'look');
  if (ctx.tap) ctx.tap.push({ what: 'mail', text: ['from', 'reply-to', 'subject'].filter((k) => top.headers.has(k)).map((k) => `${k}: ${headerWords(top.headers.get(k).split('\n')[0])}`).join('\n') });
  let missed = false;
  const walk = (part, depth) => {
    const type = (part.headers.get('content-type') || 'text/plain').trim();
    const edge = type.match(/boundary\s*=\s*(?:"([^"]+)"|([^\s;]+))/i);
    if (/^multipart\//i.test(type) && edge && depth < 12) {
      for (const p of part.body.split(`--${edge[1] || edge[2]}`).slice(1)) if (!p.startsWith('--')) walk(mimePart(p.replace(/^\r?\n/, '')), depth + 1);
      return;
    }
    const how = (part.headers.get('content-transfer-encoding') || '').trim().toLowerCase();
    const data = how === 'base64' ? Buffer.from(part.body, 'base64') : (how === 'quoted-printable' ? Buffer.from(part.body.replace(/=\r?\n/g, '').replace(/=([0-9a-f]{2})/gi, (_, h) => String.fromCharCode(parseInt(h, 16))), 'latin1') : Buffer.from(part.body, 'utf8'));
    const file = headerWords((`${part.headers.get('content-disposition') || ''};${type}`.match(/\b(?:file)?name\*?\s*=\s*(?:"([^"]+)"|([^\s;]+))/i) || []).slice(1).find(Boolean) || '');
    const inner = (rule, h = {}) => add(rule, { ...h, line: 0, key: `mail:${file}:${h.key || ''}`, detail: file ? `in the attachment ${path.basename(file)}${h.detail ? `: ${h.detail}` : ''}` : h.detail });
    const nested = file || (/^text\/html/i.test(type) ? 'message.html' : /^text\//i.test(type) ? 'message.txt' : /^message\/rfc822/i.test(type) ? 'message.eml' : 'part.bin');
    if (!file && /^text\//i.test(type)) meet(data.toString('utf8'));
    if (file && RUNS.test(file)) inner('program-in-disguise', { key: 'attached', title: 'A program arrived by email' });
    else if (checkBytes(nested, data, inner, { ...ctx, mail: true, depth: (ctx.depth || 0) + 1, mismatch: file ? undefined : mismatch, own: passed && !file ? site : '' }).read === 'none') missed = true;
  };
  if ((ctx.depth || 0) < 4) walk(top, 0);
  for (const [k, v] of top.headers) if (/^x-|^comments$/.test(k) && ordersForAi(headerWords(v))) add('hidden-orders', { key: `header:${k}`, detail: 'in a part of the email that mail apps do not show' });
  for (const mine of new Set([site, replies])) for (const other of met) if (mine && (imitates(mine, other) || nearly(mine, other))) add('lookalike-site', { key: `near:${mine}`, title: 'An email comes from a near copy of an address you know', detail: `${mine} is not ${other}`, ...(imitates(mine, other) || replies !== site ? {} : { level: 'look' }) });
  return missed ? { read: 'outside', why: 'mail' } : { read: 'full' };
}

module.exports = { checkBytes, zipEntries, macroSource };
