'use strict';

// Sentinel's folder check: looks through any folder, code or not, for the
// ways an outsider gets in without breaking any code. It works for a folder
// of invoices as well as for an app. No AI, no network, no cost.
//
//   left open     passwords, keys, card numbers and wallet phrases in files
//   disguised     programs dressed as documents, documents and shortcuts
//                 that start a program or fetch one when opened
//   fake links    a link that shows one site and opens another, look-alike
//                 letters in a site name, an email that failed its checks
//   hidden words  text people cannot see, left there for an AI assistant
//
// It judges by what a file is (its bytes, table headers, checksums, link
// targets), so a file name alone rarely decides. Files it could not read are
// counted with the reason and never count as fine. The readers are in
// lib/sentinel-folder-files.js and lib/sentinel-folder-text.js.
//
// A finding never holds the secret itself. Its id is keyed with a random
// value that stays on this computer, so an id does not help anyone guess
// the password behind it.

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const { CODE_EXT } = require('./sentinel-folder-text');
const { checkBytes } = require('./sentinel-folder-files');

// level: danger = act on it now, look = worth a look, note = nothing to do.
// todo is the shortest honest advice, for a table. fix is the full one.
// The order is the order to act in: first what somebody else put there to do
// harm, then what the person left open.
const RULES = {
  'program-in-disguise': { level: 'danger', todo: 'Move it away', title: 'A program is dressed up as a document', why: 'It looks like a normal file, but opening it runs a program on your computer.', fix: 'Do not open it. Delete it, and be careful with whoever sent it.' },
  'runs-a-command': { level: 'danger', todo: 'Move it away', title: 'Opening this file starts a hidden command', why: 'The file is set up to run something on your computer the moment it opens.', fix: 'Do not open it. Delete it, and be careful with whoever sent it.' },
  'fetches-on-open': { level: 'danger', todo: 'Do not open it', title: 'Opening this document loads something from another site', why: 'Attackers use this to bring in a harmful part after the file has passed a virus check.', fix: 'Do not open it unless you know who made it and why it does this.' },
  'fake-login-page': { level: 'danger', todo: 'Move it away', title: 'A saved page asks for a password and sends it away', why: 'Pages like this copy a real sign-in screen to steal passwords.', fix: 'Do not type anything into it. Delete the file.' },
  'fake-sender': { level: 'danger', todo: 'Do not reply or pay', title: 'An email is not from who it says', why: 'Its sender check failed, or the name shows one address and the email came from another.', fix: 'Do not reply, click or pay. Contact the person another way and ask.' },
  'link-goes-elsewhere': { level: 'danger', todo: 'Do not click it', title: 'A link shows one site but opens another', why: 'This is how fake emails and documents lead people to the wrong site.', fix: 'Do not click it. Type the address you know into the browser yourself.' },
  'lookalike-site': { level: 'danger', todo: 'Do not open it', title: 'A web address uses look-alike letters', why: 'Some letters come from another alphabet, so the address looks like a site you know but is a different one.', fix: 'Do not open it. Type the address you know into the browser yourself.' },
  'hidden-orders': { level: 'danger', todo: 'Keep it away from AI', title: 'Hidden text gives orders to an AI assistant', why: 'You cannot see it, but an AI that reads this file can, and may do what it says.', fix: 'Do not give this file to an AI assistant. Delete the hidden text or the file.' },
  'wallet-phrase': { level: 'danger', todo: 'Move the money', title: 'A wallet recovery phrase is saved in a file', why: 'Whoever reads these words can take everything in the wallet, and it cannot be undone.', fix: 'Move the funds to a new wallet. Keep the new phrase on paper, never in a file.' },
  'password-list': { level: 'danger', todo: 'Use a password manager', title: 'A list of passwords is saved in a file', why: 'One lost laptop or shared folder gives away every account on the list.', fix: 'Move the list into a password manager, change the important passwords first, then delete this file.' },
  password: { level: 'danger', todo: 'Change the password', title: 'A password is written in a file', why: 'Anyone who gets this file, a backup of it or a shared link to it can sign in as you.', fix: 'Change the password now. Keep the new one in a password manager and delete it from this file.' },
  'secret-key': { level: 'danger', todo: 'Make a new key', title: 'A secret key is written in a file', why: 'Anyone who sees this file can use the key as if they were you.', fix: 'Turn the key off where it was made and create a new one. Keep the new one in a password manager, not in a file.' },
  'card-numbers': { level: 'danger', todo: 'Delete the numbers', title: 'Full payment card numbers are saved in a file', why: 'A stolen copy of this file can be used to spend money. Card rules forbid keeping full numbers this way.', fix: 'Delete the numbers, or keep only the last four digits.' },
  'id-numbers': { level: 'look', todo: 'Lock it away', title: 'Social security numbers are saved in a file', why: 'These numbers let a thief open accounts in someone else\'s name.', fix: 'Keep this file somewhere locked, or remove the numbers if you no longer need them.' },
  'macro-inside': { level: 'look', todo: 'Keep macros off', title: 'This document has a small program inside', why: 'Office macros can be useful, and they are also a common way to deliver a virus.', fix: 'Keep macros turned off unless you know who wrote this one.' },
  'script-inside': { level: 'look', todo: 'Check who made it', title: 'This file can run a script when opened', why: 'Most documents and pictures have no reason to run a script.', fix: 'Open it only if you know who made it.' },
  'hidden-text': { level: 'look', todo: 'Ask who made it', title: 'This file holds text you cannot see', why: 'Hidden text can carry orders for an AI assistant that reads the file.', fix: 'Ask whoever made the file what the hidden part is for.' },
  'locked-archive': { level: 'look', todo: 'Check who sent it', title: 'A zip file is locked with a password', why: 'Nobody can check what is inside, and attackers lock files for that reason.', fix: 'Open it only if you were expecting it from someone you know.' },
};

// Why a file was not fully read, as [one, many].
const UNREAD = {
  skipped: ['folder of installed parts, caches or trash', 'folders of installed parts, caches or trash'],
  ignored: ['file or folder this project tells git to leave out', 'files and folders this project tells git to leave out'],
  link: ['link to another place', 'links to other places'],
  closed: ['folder this account may not open', 'folders this account may not open'],
  bundle: ['app or photo library', 'apps and photo libraries'],
  denied: ['file this account may not open', 'files this account may not open'],
  huge: ['file over 2 GB', 'files over 2 GB'],
  failed: ['file that could not be opened', 'files that could not be opened'],
  damaged: ['damaged file', 'damaged files'],
  program: ['program', 'programs'],
  media: ['photo, song or video (only the notes saved with it were read)', 'photos, songs and videos (only the notes saved with them were read)'],
  scan: ['scanned document, which is a picture of words', 'scanned documents, which are pictures of words'],
  format: ['file in a format Sentinel does not know', 'files in a format Sentinel does not know'],
  locked: ['file locked with a password', 'files locked with a password'],
  packed: ['7z or rar file', '7z and rar files'],
  zip: ['zip file with parts that could not be read', 'zip files with parts that could not be read'],
  mail: ['email with parts that could not be read', 'emails with parts that could not be read'],
  office: ['old Office file, read only in part', 'old Office files, read only in part'],
  note: ['OneNote file, read only in part', 'OneNote files, read only in part'],
  pdf: ['PDF with some words it could not read', 'PDFs with some words it could not read'],
};

const SKIP_DIRS = new Set(['node_modules', '.git', '__pycache__', '.venv', 'venv', '.trash', '.cache', '.atris', '.next']);
// macOS shows these folders as one item. Their insides are not documents.
const BUNDLE = /\.(?:app|photoslibrary|musiclibrary|tvlibrary|framework|bundle|xcodeproj|xcassets)$/i;
const CODE_MARKS = ['package.json', 'pyproject.toml', 'requirements.txt', 'go.mod', 'Cargo.toml', 'Gemfile', 'pom.xml', 'build.gradle', 'composer.json', 'Package.swift', 'Makefile', 'CMakeLists.txt', 'tsconfig.json'];

// Every file under root, and a count of what was passed by. A git project
// lists what git would share: tracked files and new ones it does not ignore.
function listFiles(root) {
  const left = {};
  const miss = (why, n = 1) => { if (n) left[why] = (left[why] || 0) + n; };
  try {
    const git = (...args) => execFileSync('git', ['ls-files', '-z', '--exclude-standard', ...args, '--', '.'], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 1024 * 1024 * 1024 }).split('\0').filter(Boolean);
    const skipped = new Set();
    const files = [...new Set(git('-c', '-o'))].filter((f) => {
      const parts = f.split('/');
      const at = parts.findIndex((p, i) => i < parts.length - 1 && SKIP_DIRS.has(p.toLowerCase()));
      if (at >= 0) skipped.add(parts.slice(0, at + 1).join('/'));
      return at < 0;
    });
    miss('skipped', skipped.size);
    miss('ignored', git('-o', '-i', '--directory').length);
    return { files, left };
  } catch {}
  const files = [];
  const walk = (dir) => {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { miss('closed'); return; }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (!e.isDirectory()) { if (e.isFile() || e.isSymbolicLink()) files.push(path.relative(root, full)); } else if (BUNDLE.test(e.name)) miss('bundle'); else if (SKIP_DIRS.has(e.name.toLowerCase())) miss('skipped'); else walk(full);
    }
  };
  walk(root);
  return { files, left };
}

function isCode(root, files) {
  return CODE_MARKS.some((m) => files.includes(m)) || files.some((f) => /^[^/]+\.(?:xcodeproj|sln|csproj)(?:\/|$)/.test(f)) || files.filter((f) => CODE_EXT.test(f)).length * 4 > files.length;
}

// A random value, made once, that keys finding ids on this computer.
function idKey(homeDir = process.env.HOME || os.homedir()) {
  const file = path.join(homeDir, '.atris', 'sentinel', 'finding-ids.key');
  try { const k = fs.readFileSync(file); if (k.length === 32) return k; } catch {}
  const k = crypto.randomBytes(32);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  try { fs.writeFileSync(file, k, { mode: 0o600, flag: 'wx' }); return k; } catch { return fs.readFileSync(file); }
}

// Read one file and call add(rule, hit) for each problem in it.
function checkFile(full, name, add, ctx = {}) {
  const st = fs.lstatSync(full);
  if (st.isSymbolicLink() || !st.isFile()) return { read: 'none', why: 'link' };
  let buf;
  try { buf = fs.readFileSync(full); } catch (e) {
    return { read: 'none', why: e.code === 'EACCES' || e.code === 'EPERM' ? 'denied' : e.code === 'ERR_FS_FILE_TOO_LARGE' ? 'huge' : 'failed' };
  }
  const sha = crypto.createHash('sha256').update(buf).digest('hex');
  try { return { sha, ...checkBytes(name, buf, add, ctx) }; } catch { return { sha, read: 'none', why: 'damaged' }; }
}

// The words a person would read in one file, as [{ what: text or mail, text }].
function readPieces(full, name = path.basename(full)) {
  const tap = [];
  checkFile(full, name, () => {}, { tap });
  return tap;
}

// Changes whenever the rules do, so an old answer is never reused.
let rulesHash = '';
function rulesNow() {
  if (!rulesHash) {
    const h = crypto.createHash('sha256').update(process.version);
    for (const f of ['sentinel-folder', 'sentinel-folder-files', 'sentinel-folder-text', 'sentinel-pdf', 'sentinel-agents', 'sentinel-secret-shapes', 'security-scan']) h.update(fs.readFileSync(path.join(__dirname, `${f}.js`)));
    rulesHash = h.digest('hex');
  }
  return rulesHash;
}
// The system writes the change time (ctime), so a file edited and then given
// its old date still counts as changed.
const stamp = (st) => [st.size, st.mtimeMs, st.ctimeMs, st.ino].join(':');

// One password on one line is one problem, whichever two rules saw it. A file
// with the same problem in many places is one problem with a count.
const MANY = 10;
function gather(hits, idFor) {
  const at = new Set();
  const rows = hits.filter((h) => { const k = `${h.rule}|${h.line}|${h.title || ''}`; return !h.line || (!at.has(k) && at.add(k)); });
  const n = {};
  for (const h of rows) n[h.rule] = (n[h.rule] || 0) + 1;
  const told = new Set();
  return rows.filter((h) => n[h.rule] <= MANY || (!told.has(h.rule) && told.add(h.rule))).map((h) => (n[h.rule] > MANY ? { ...h, id: idFor(h.rule), detail: `in ${n[h.rule]} places in this file` } : h));
}

// seen: what an earlier check returned as `seen`. Files that did not change
// since keep their answer.
function checkFolder(root, { homeDir, onFile = null, seen = null } = {}) {
  const abs = path.resolve(root);
  const listed = listFiles(abs);
  const code = isCode(abs, listed.files);
  const key = idKey(homeDir);
  const isTest = require('./security-audit').TEST_PATH;
  const past = seen && seen.rules === rulesNow() && seen.code === code ? seen.files : {};
  const next = {};
  const findings = [];
  const unread = listed.left;
  let read = 0;
  listed.files.forEach((rel, i) => {
    if (onFile) onFile(i + 1, listed.files.length);
    const full = path.join(abs, rel);
    let now = '';
    try { now = stamp(fs.lstatSync(full)); } catch {}
    let known = now && Object.hasOwn(past, rel) && past[rel].stamp === now ? past[rel] : null;
    if (!known) {
      const hits = new Map();
      const add = (rule, h = {}) => {
        const id = `f-${crypto.createHmac('sha256', key).update([rule, rel, h.key || ''].join('\0')).digest('hex').slice(0, 12)}`;
        if (!hits.has(id)) hits.set(id, { id, rule, level: h.level, title: h.title, detail: h.detail, line: h.line, site: h.site });
      };
      let res;
      const sites = new Set();
      try { res = checkFile(full, rel, add, { code, sites }); } catch { res = { read: 'none', why: 'failed' }; }
      known = { stamp: now, read: res.read, why: res.why, sha: res.sha, sites: [...sites], hits: gather([...hits.values()], (rule) => `f-${crypto.createHmac('sha256', key).update([rule, rel, 'many'].join('\0')).digest('hex').slice(0, 12)}`) };
    }
    if (known.stamp) next[rel] = known;
    if (known.read === 'full') read += 1; else unread[known.why] = (unread[known.why] || 0) + 1;
    for (const h of known.hits) {
      const r = RULES[h.rule];
      // Sample data in a project's tests is made up more often than not.
      findings.push({ id: h.id, rule: h.rule, level: code && isTest.test(rel) ? 'note' : h.level || r.level, title: h.title || r.title, detail: h.detail || '', why: r.why, fix: r.fix, todo: r.todo, file: rel, line: h.line || 0, ...(h.site ? { site: h.site } : {}) });
    }
  });
  const order = { danger: 0, look: 1, note: 2 };
  const first = Object.keys(RULES);
  findings.sort((a, b) => order[a.level] - order[b.level] || first.indexOf(a.rule) - first.indexOf(b.rule) || a.file.localeCompare(b.file) || a.line - b.line);
  return { root: abs, kind: !listed.files.length && !unread.closed ? 'empty' : code ? 'code' : 'documents', files: listed.files.length, read, unread, findings, seen: { rules: rulesNow(), code, files: next } };
}

module.exports = { RULES, UNREAD, checkFolder, checkFile, readPieces, listFiles };
