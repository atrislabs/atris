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
// The folder may come from somebody who means harm, so nothing in it decides
// what is read: no program from it runs, no list in it leaves files out, and
// a file built to be slow costs only itself.
//
// A finding never holds the secret itself. Its id is keyed with a random
// value that stays on this computer, so an id does not help anyone guess
// the password behind it.

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { fork, spawnSync } = require('child_process');
const { CODE_EXT, cleanName } = require('./sentinel-folder-text');
const { checkBytes } = require('./sentinel-folder-files');

// level: danger = act on it now, look = worth a look, note = nothing to do.
// todo is the shortest honest advice, for a table. fix is the full one.
// The order is the order to act in: first what somebody else put there to do
// harm, then what the person left open (open: true).
const RULES = {
  'program-in-disguise': { level: 'danger', todo: 'Move it away', title: 'A program is dressed up as a document', why: 'It looks like a normal file, but opening it runs a program on your computer.', fix: 'Do not open it. Move it away or delete it. Be careful with whoever sent it.' },
  'runs-a-command': { level: 'danger', todo: 'Move it away', title: 'Opening this file starts a hidden command', why: 'The file is set up to run something on your computer the moment it opens.', fix: 'Do not open it. Move it away or delete it. Be careful with whoever sent it.' },
  'fetches-on-open': { level: 'danger', todo: 'Do not open it', title: 'Opening this document loads something from another site', why: 'Attackers use this to bring in a harmful part after the file has passed a virus check.', fix: 'Do not open it unless you know who made it and why it does this.' },
  'fake-login-page': { level: 'danger', todo: 'Move it away', title: 'A saved page asks for a password and sends it away', why: 'Pages like this copy a real sign-in screen to steal passwords.', fix: 'Do not type anything into it. Move it away or delete it.' },
  'takes-sign-ins': { level: 'danger', todo: 'Remove the add-on', title: 'A browser add-on sends your sign-ins to another site', why: 'It copies what keeps you signed in, so somebody else can open your accounts.', fix: 'Remove it from your browser and sign out of your accounts on all devices. Then delete this folder.' },
  'fake-sender': { level: 'danger', todo: 'Do not reply or pay', title: 'An email is not from who it says', why: 'Its sender check failed, or the name shows one address and the email came from another.', fix: 'Do not reply, click or pay. Contact the person another way and ask.' },
  'link-goes-elsewhere': { level: 'danger', todo: 'Do not click it', title: 'A link shows one site but opens another', why: 'This is how fake emails and documents lead people to the wrong site.', fix: 'Do not click it. Type the address you know into the browser yourself.' },
  'lookalike-site': { level: 'danger', todo: 'Do not open it', title: 'A web address uses look-alike letters', why: 'Some letters come from another alphabet, so the address looks like a site you know but is a different one.', fix: 'Do not open it. Type the address you know into the browser yourself.' },
  'hidden-orders': { level: 'danger', todo: 'Keep it away from AI', title: 'Hidden text gives orders to an AI assistant', why: 'You cannot see it, but an AI that reads this file can, and may do what it says.', fix: 'Do not give this file to an AI assistant. Delete the hidden text or the file.' },
  'wallet-phrase': { open: true, level: 'danger', todo: 'Move the money', title: 'A wallet recovery phrase is saved in a file', why: 'Whoever reads these words can take everything in the wallet, and it cannot be undone.', fix: 'Move the funds to a new wallet. Keep the new phrase on paper, never in a file.' },
  'password-list': { open: true, level: 'danger', todo: 'Use a password manager', title: 'A list of passwords is saved in a file', why: 'One lost laptop or shared folder gives away every account on the list.', fix: 'Move the list into a password manager. Change the passwords, the important ones first. Then delete the list.' },
  password: { open: true, level: 'danger', todo: 'Change the password', title: 'A password is written in a file', why: 'Anyone who gets this file, a backup of it or a shared link to it can sign in as you.', fix: 'Change the password now. Keep the new one in a password manager and delete it from this file.' },
  'secret-key': { open: true, level: 'danger', todo: 'Make a new key', title: 'A secret key is written in a file', why: 'Anyone who sees this file can use the key as if they were you.', fix: 'Turn the key off where it was made and create a new one. Keep the new one in a password manager, not in a file.' },
  'signed-in': { open: true, level: 'danger', todo: 'Sign out everywhere', title: 'Saved sign-ins from a browser are in a file', why: 'Anyone who gets this file can open these accounts without a password.', fix: 'Sign out of these sites on all devices, which makes the file useless. Then delete it.' },
  'card-numbers': { open: true, level: 'danger', todo: 'Delete the numbers', title: 'Full payment card numbers are saved in a file', why: 'A stolen copy of this file can be used to spend money. Card rules forbid keeping full numbers this way.', fix: 'Delete the numbers, or keep only the last four digits.' },
  'account-list': { open: true, level: 'look', todo: 'Lock it away', title: 'Accounts with their scrambled passwords are saved in a file', why: 'A thief can work out the weak passwords from a copy like this and try them on other sites.', fix: 'Keep this file somewhere locked, or delete it if you no longer need it.' },
  'id-numbers': { open: true, level: 'look', todo: 'Lock it away', title: 'Social security numbers are saved in a file', why: 'These numbers let a thief open accounts in someone else\'s name.', fix: 'Keep this file somewhere locked, or remove the numbers if you no longer need them.' },
  'downloads-and-runs': { level: 'look', todo: 'Check the site', title: 'A script downloads a program and runs it', why: 'Whoever controls that site decides what runs on your computer.', fix: 'Look at which site it downloads from. If you know it, mark this as fine.' },
  'number-site': { level: 'look', todo: 'Check who sent it', title: 'A link opens a number instead of a named site', why: 'A company sends you to its own name. A bare number hides whose computer it is.', fix: 'Do not open it unless you know who made it. Type the address you know into the browser yourself.' },
  'macro-inside': { level: 'look', todo: 'Keep macros off', title: 'This document has a small program inside', why: 'Office macros can be useful, and they are also a common way to deliver a virus.', fix: 'Keep macros turned off unless you know who wrote this one.' },
  'script-inside': { level: 'look', todo: 'Check who made it', title: 'This file can run a script when opened', why: 'Most documents and pictures have no reason to run a script.', fix: 'Open it only if you know who made it.' },
  'hidden-text': { level: 'look', todo: 'Ask who made it', title: 'This file holds text you cannot see', why: 'Hidden text can carry orders for an AI assistant that reads the file.', fix: 'Ask whoever made the file what the hidden part is for.' },
  'locked-archive': { level: 'look', todo: 'Check who sent it', title: 'A zip file is locked with a password', why: 'Nobody can check what is inside, and attackers lock files for that reason.', fix: 'Open it only if you were expecting it from someone you know.' },
};

// Why a file was not fully read, as [one, many].
const UNREAD = {
  skipped: ['folder of installed parts', 'folders of installed parts'],
  hidden: ['hidden folder of caches, trash or old versions', 'hidden folders of caches, trash or old versions'],
  link: ['link to another place', 'links to other places'],
  closed: ['folder this account may not open', 'folders this account may not open'],
  asks: ['folder your Mac did not let Sentinel open', 'folders your Mac did not let Sentinel open'],
  bundle: ['photo, music or project library', 'photo, music and project libraries'],
  denied: ['file this account may not open', 'files this account may not open'],
  huge: ['file too big to read', 'files too big to read'],
  big: ['very long file, read only in part', 'very long files, read only in part'],
  slow: ['file that took too long to read', 'files that took too long to read'],
  failed: ['file that could not be read', 'files that could not be read'],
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
// The ones where something harmful can hide. The rest are looked at for every
// way this check knows of doing harm, or, like a photo, can do none.
const BLIND = new Set(['closed', 'asks', 'denied', 'huge', 'big', 'slow', 'failed', 'damaged', 'program', 'locked', 'packed', 'zip', 'mail']);
// Tools put these in a project. Anywhere else a person opens them like any
// other folder, and whoever sent the folder chose the name. Windows also shows
// the ones that start with a dot.
const hides = (why, kind) => BLIND.has(why) || (kind !== 'code' && (why === 'skipped' || why === 'bundle' || (why === 'hidden' && process.platform === 'win32')));

const SKIP_DIRS = new Set(['node_modules', '.git', '__pycache__', '.venv', 'venv', '.trash', '.cache', '.atris', '.next']);
// macOS shows these folders as one item. Their insides are not documents.
const BUNDLE = /.\.(?:app|photoslibrary|musiclibrary|tvlibrary|framework|bundle|xcodeproj|xcassets)$/i;
const CODE_MARKS = new Set(['package.json', 'pyproject.toml', 'requirements.txt', 'go.mod', 'Cargo.toml', 'Gemfile', 'pom.xml', 'build.gradle', 'composer.json', 'Package.swift', 'Makefile', 'CMakeLists.txt', 'tsconfig.json']);
const PAPER = /\.(?:pdf|docx?|xlsx?|pptx?|od[tsp]|rtf|pages|numbers|key|txt|eml|msg|html?|jpe?g|png|heic)$/i;

// A Mac asks once before a program may open one of these, and a no stays until
// the person changes it in System Settings.
const ASKS = ['Desktop', 'Documents', 'Downloads', 'Library/Mobile Documents', 'Library/CloudStorage'];
function macAsks(folder, homeDir, platform = process.platform) {
  const at = (p) => `${path.resolve(p).toLowerCase()}/`;
  return platform === 'darwin' && ['/Volumes', ...ASKS.map((a) => path.join(homeDir, a))].some((a) => at(folder).startsWith(at(a)));
}

// Every file under root, and a count of what was passed by. The folder is
// walked and git is not asked: git runs programs that the folder's own
// settings name, and leaves out whatever the folder tells it to. shut: the
// folder itself could not be opened.
function listFiles(root, homeDir) {
  const files = [];
  const left = {};
  let shut = false;
  const miss = (why) => { left[why] = (left[why] || 0) + 1; };
  const walk = (dir) => {
    let entries;
    try { entries = fs.readdirSync(path.join(root, dir), { withFileTypes: true }); } catch (e) { miss(e.code === 'EPERM' && macAsks(path.join(root, dir), homeDir) ? 'asks' : 'closed'); shut = shut || !dir; return; }
    for (const e of entries) {
      const rel = path.join(dir, e.name);
      if (!e.isDirectory()) { if (e.isFile() || e.isSymbolicLink()) files.push(rel); } else if (BUNDLE.test(e.name)) files.push(rel); else if (SKIP_DIRS.has(e.name.toLowerCase())) miss(e.name[0] === '.' ? 'hidden' : 'skipped'); else walk(rel);
    }
  };
  walk('');
  return { files, left, shut };
}

// A project file in the top folder counts beside code, or where there are no
// papers: one stray Makefile does not turn papers into code. Neither do the
// scripts that a browser saves along with a page, in a folder named after it.
function isCode(files) {
  const code = files.filter((f) => CODE_EXT.test(f) && !/_files[\\/]/.test(f)).length;
  if (code * 4 > files.length) return true;
  const marked = files.some((f) => CODE_MARKS.has(f) || /^[^\\/]+\.(?:xcodeproj|sln|csproj)$/.test(f));
  return marked && (code > 0 || !files.some((f) => PAPER.test(f) && !CODE_MARKS.has(f)));
}

// A random value, made once, that keys finding ids on this computer.
function idKey(homeDir) {
  const file = path.join(homeDir, '.atris', 'sentinel', 'finding-ids.key');
  try { const k = fs.readFileSync(file); if (k.length === 32) return k; } catch {}
  const k = crypto.randomBytes(32);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  try { fs.writeFileSync(file, k, { mode: 0o600, flag: 'wx' }); return k; } catch { return fs.readFileSync(file); }
}

// ---------------------------------------------------------------- one file

// The first bytes tell what kind of file it is. A video, a program and a kind
// nobody here can open need no more than PART, however long they are. A text
// is read up to PART, because its words take several times their size in
// memory. Everything else has to be in memory whole, up to MOST.
const HEAD = 64 * 1024;
const PART = 64 * 1024 * 1024;
const MOST = 2 ** 31 - 1;
const BY_HEAD = new Set(['media', 'format', 'program', 'packed']);

// { buf, sha, part }: the bytes to look at, the fingerprint of all of them,
// and whether words were left out. No buf when the file is too big.
function readBytes(full, name, size) {
  const fd = fs.openSync(full, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  try {
    const hash = crypto.createHash('sha256');
    const fill = (buf) => {
      let at = 0;
      for (let n = 1; n && at < buf.length; at += n) n = fs.readSync(fd, buf, at, buf.length - at, null);
      hash.update(buf.subarray(0, at));
      return buf.subarray(0, at);
    };
    const buf = fill(Buffer.allocUnsafe(Math.min(size, PART)));
    if (size <= PART) return { buf, sha: hash.digest('hex') };
    const head = buf.subarray(0, HEAD);
    const part = /^(?:\xff\xfe|\xfe\xff)/.test(head.toString('latin1', 0, 2)) || (!head.includes(0) && !head.subarray(0, 1024).includes('%PDF-'));
    let kind = '';
    if (!part) try { kind = checkBytes(name, head, () => {}).why; } catch {}
    const enough = part || BY_HEAD.has(kind);
    if (size > MOST) return enough ? { buf, part } : {};
    if (!enough) {
      const all = Buffer.allocUnsafe(size);
      buf.copy(all);
      const rest = fill(all.subarray(buf.length));
      return { buf: all.subarray(0, buf.length + rest.length), sha: hash.digest('hex') };
    }
    for (const more = Buffer.allocUnsafe(1024 * 1024); fill(more).length;);
    return { buf, part, sha: hash.digest('hex') };
  } finally { fs.closeSync(fd); }
}

// What an error says about the file. Only bytes that make no sense are
// damage: a healthy file can be too big, and a reader can have a fault.
function whyNot(e) {
  const code = String(e.code);
  if (code === 'EACCES' || code === 'EPERM') return 'denied';
  if (/TOO_LONG|TOO_LARGE|ALLOCATION_FAILED/.test(code) || /^Invalid \w+ (?:\w+ )?length/.test(e.message)) return 'huge';
  return /^(?:Z_|ERR_OUT_OF_RANGE|ERR_BUFFER_OUT_OF_BOUNDS)/.test(code) ? 'damaged' : 'failed';
}

// Read one file and call add(rule, hit) for each problem in it.
function checkFile(full, name, add, ctx = {}) {
  const st = fs.lstatSync(full);
  if (st.isDirectory()) { // a Mac app, whose name can lie like any other
    checkBytes(name, Buffer.alloc(0), add, ctx);
    return { read: 'none', why: /\.app$/i.test(name) ? 'program' : 'bundle' };
  }
  if (!st.isFile()) return { read: 'none', why: 'link' };
  let sha;
  try {
    const got = readBytes(full, name, st.size);
    if (!got.buf) return { read: 'none', why: 'huge' };
    sha = got.sha;
    const res = checkBytes(name, got.buf, add, ctx);
    return { sha, ...res, ...(got.part ? { read: 'outside', why: 'big' } : {}) };
  } catch (e) { return { sha, read: 'none', why: whyNot(e) }; }
}

// The words a person would read in one file, as [{ what: text, mail or data,
// text }], and whether the file is an email or a box of them.
function readPieces(full, name = path.basename(full)) {
  const pieces = [];
  const { mail } = checkFile(full, name, () => {}, { tap: pieces });
  return { mail: Boolean(mail), pieces };
}

// One password on one line is one problem, whichever two rules saw it. A file
// with the same problem in many places is one problem with a count. Either
// way its id stands for all of them, so a new one among them is news.
const MANY = 10;
function gather(hits, idFor) {
  const group = (list, by) => {
    const all = new Map();
    for (const h of list) { const k = by(h); if (all.has(k)) all.get(k).push(h); else all.set(k, [h]); }
    return [...all.values()];
  };
  const joined = (list) => (list.length > 1 ? { ...list[0], id: idFor(list[0].rule, ...list.map((h) => h.id).sort()) } : list[0]);
  const rows = group(hits, (h) => (h.line ? `${h.rule}|${h.line}|${h.title || ''}` : h.id)).map(joined);
  return group(rows, (h) => h.rule).flatMap((list) => (list.length > MANY ? [{ ...joined(list), inside: undefined, detail: `in ${list.length} places in this file` }] : list));
}

const idOf = (key, ...parts) => `f-${crypto.createHmac('sha256', key).update(parts.join('\0')).digest('hex').slice(0, 12)}`;

// Everything found in one file, ready to keep.
function answer(root, rel, { code, key }) {
  const idFor = (...parts) => idOf(key, rel, ...parts);
  const raw = [];
  const sites = new Set();
  const inner = [];
  let res;
  try { res = checkFile(path.join(root, rel), rel, (rule, h = {}) => raw.push({ ...h, rule }), { project: code, sites, inner }); } catch (e) { res = { read: 'none', why: whyNot(e) }; }
  const hits = new Map();
  for (const h of raw) {
    // A key that ends in a plain word names the kind of harm and not the
    // thing found. Then the bytes stand for the thing.
    const bytes = !RULES[h.rule].open && /(?:^|:)[a-z-]*$/.test(h.key || '') ? h.sha || res.sha || '' : '';
    const id = idFor(h.rule, h.key || '', bytes);
    if (!hits.has(id)) hits.set(id, { id, rule: h.rule, level: h.level, title: h.title && cleanName(h.title, 200), detail: h.detail && cleanName(h.detail, 200), line: h.line, site: h.site, inside: h.inside && cleanName(h.inside), others: h.others, sha: h.sha, quiet: h.quiet, tool: h.tool });
  }
  return { read: res.read, why: res.why, sha: res.sha, sites: [...sites], inner: [...new Set(inner)], starts: res.starts, ...(res.mail ? { mail: true } : {}), ...(res.holds ? { holds: true } : {}), hits: gather([...hits.values()], idFor) };
}

// ---------------------------------------------------------------- all files

// Files are read by a program of its own, so one that never ends or fills the
// memory costs itself, and the rest go on in a fresh one. A worker thread
// would not do: a 240 KB gz that unfolds to 250 million empty lines ends the
// whole program with it. Reading runs at 10 to 30 MB a second, so the time
// leaves room for an old or busy computer, and the memory holds the words of
// the longest text there is (PART) several times over.
const LIMIT = { ms: 30000, msPerMb: 1000, heapMb: 1024 };
let resting = null;

if (require.main === module && process.send) {
  require('./sentinel-apart').endWithParent();
  process.on('message', async ({ root, files, code, key }) => {
    for (const rel of files) await new Promise((sent) => { process.send(answer(root, rel, { code, key: Buffer.from(key, 'hex') }), sent); });
  });
  process.send('ready');
}

// Calls got(file, answer) for each of files, [{ rel, size }], in order. Each
// one that takes too long halves the time for the next, down to a second, so a
// folder full of them does not keep this computer busy for a day.
async function readAll(root, files, how, limit, got) {
  let slow = 0;
  for (let at = 0; at < files.length;) {
    at = await new Promise((resolve, reject) => {
      let ready = Boolean(resting) && limit === LIMIT;
      const reader = ready ? resting : fork(__filename, { execArgv: [`--max-old-space-size=${limit.heapMb}`], stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
      if (ready) resting = null;
      reader.ref();
      reader.channel.ref();
      let i = at;
      let spent = 0;
      const done = () => { clearInterval(clock); for (const e of ['message', 'error', 'exit']) reader.removeAllListeners(e); };
      const stop = () => {
        done();
        reader.on('error', () => {}).kill('SIGKILL');
        if (!ready) { reject(new Error('the program that reads the files did not start')); return; }
        slow += 1;
        if (got(files[i], { read: 'none', why: 'slow', sites: [], inner: [], hits: [] })) resolve(i + 1); else reject(ended());
      };
      // Ticks are counted, not the clock, so a computer that sleeps for a
      // night in the middle of a file does not count the night.
      const tick = Math.min(1000, limit.ms / 4);
      const clock = setInterval(() => { spent += tick; if (spent > (ready ? Math.max(limit.ms / 2 ** slow, Math.min(1000, limit.ms)) : limit.ms) + (files[i].size / 1e6) * limit.msPerMb) stop(); }, tick);
      reader.on('error', stop);
      reader.on('exit', stop);
      reader.on('message', (known) => {
        spent = 0;
        if (known === 'ready') { ready = true; return; }
        if (!got(files[i], known)) { done(); reader.on('error', () => {}).kill('SIGKILL'); reject(ended()); return; }
        i += 1;
        if (i < files.length) return;
        done();
        rest(reader, limit);
        resolve(i);
      });
      reader.send({ root, files: files.slice(at).map((f) => f.rel), ...how });
    });
  }
}

// Starting one takes a moment, so the next folder may use this one.
function rest(reader, limit) {
  if (limit !== LIMIT || resting) { reader.kill(); return; }
  resting = reader;
  reader.unref();
  reader.channel.unref();
  setTimeout(() => { if (resting === reader) { resting = null; reader.kill(); } }, 2000).unref();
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

// A settings file such as .env is where a key belongs, as long as the project
// keeps it out of git. This is the only question git is asked, without the
// one program a project can name for it to run (core.fsmonitor).
const SETTINGS = /^(?:\.env(?:rc|\..+)?|.+\.env|\.dev\.vars)$/i;
function gitAbove(dir) {
  for (let d = path.resolve(dir); ; d = path.dirname(d)) {
    if (fs.existsSync(path.join(d, '.git'))) return d;
    if (d === path.dirname(d)) return '';
  }
}
function keptOut(file) {
  const cwd = path.dirname(file);
  const top = gitAbove(cwd);
  if (!top) return false;
  // On a Mac without developer tools, git only opens an install window.
  if (process.platform === 'darwin' && spawnSync('xcode-select', ['-p']).status !== 0) return false;
  // A pipe in the place of one of its files never ends, so there is a limit.
  if (spawnSync('git', ['-c', 'core.fsmonitor=false', 'check-ignore', '--no-index', '-q', '--', path.basename(file)], { cwd, stdio: 'ignore', timeout: 10000, killSignal: 'SIGKILL' }).status !== 0) return false;
  // A file that was added before it was ignored is in git all the same. The
  // list of added files says so, and version 4 of it shortens the names.
  try {
    const at = path.join(top, '.git');
    const dir = fs.statSync(at).isFile() ? path.resolve(top, fs.readFileSync(at, 'utf8').replace(/^gitdir:\s*|\s+$/g, '')) : at;
    if (!fs.lstatSync(path.join(dir, 'index')).isFile()) return false;
    const index = fs.readFileSync(path.join(dir, 'index'));
    return index.readUInt32BE(4) !== 4 && !index.includes(`${path.relative(top, file).split(path.sep).join('/')}\0`);
  } catch (e) { return e.code === 'ENOENT'; }
}

// onFile hears of each file. When it says false, the reading ends there.
const ended = () => Object.assign(new Error('it was stopped while it was read'), { stopped: true });

// seen: what an earlier check returned as `seen`. Files that did not change
// since keep their answer. A file that could not be opened is tried again.
async function checkFolder(root, { homeDir = process.env.HOME || os.homedir(), onFile = null, seen = null, limit = LIMIT } = {}) {
  const abs = path.resolve(root);
  const { files, left: unread, shut } = listFiles(abs, homeDir);
  const code = isCode(files);
  const past = seen && seen.rules === rulesNow() && seen.code === code ? seen.files : {};
  const known = new Map();
  const todo = [];
  const keep = (rel, k) => { known.set(rel, k); return !onFile || onFile(known.size, files.length) !== false; };
  for (const rel of files) {
    let st = null;
    try { st = fs.lstatSync(path.join(abs, rel)); } catch {}
    const old = st && Object.hasOwn(past, rel) ? past[rel] : null;
    if (old && old.stamp === stamp(st) && old.why !== 'failed' && old.why !== 'denied') { if (!keep(rel, old)) throw ended(); }
    else todo.push({ rel, size: st ? st.size : 0, stamp: st ? stamp(st) : '' });
  }
  const key = idKey(homeDir);
  await readAll(abs, todo, { code, key: key.toString('hex') }, limit, (f, k) => keep(f.rel, { stamp: f.stamp, ...k }));
  const started = new Set(files.flatMap((rel) => known.get(rel).starts || []).map(path.normalize));
  const next = {};
  const findings = [];
  let read = 0;
  for (const rel of files) {
    const k = known.get(rel);
    if (k.stamp) next[rel] = k;
    if (k.read === 'full') read += 1; else unread[k.why] = (unread[k.why] || 0) + 1;
    if (!k.hits.length) continue;
    const mild = code && require('./security-audit').TEST_PATH.test(rel);
    const own = SETTINGS.test(path.basename(rel)) && k.hits.some((h) => RULES[h.rule].open) && keptOut(path.join(abs, rel));
    for (const h of k.hits) {
      // In a project a script is a tool that people start by hand, until an
      // install starts it by itself. One that only has a shell and an address
      // somewhere in it is a note there. The id stays, so a folder that turns
      // into a project does not make a problem look solved.
      const itself = started.has(rel) && (h.quiet || h.tool);
      if (h.quiet && !itself) continue;
      const tool = code && !itself && h.tool;
      const rule = tool ? 'downloads-and-runs' : h.rule;
      const r = RULES[rule];
      let level = itself ? r.level : tool || h.level || r.level;
      // Sample data in a project's tests is made up more often than not.
      if (r.open && (mild || own)) level = 'note';
      // To a programmer, source code is a text to read. Nothing else that
      // came to do harm is milder for the folder it lies in.
      if (!r.open && !itself && level === 'danger' && code && CODE_EXT.test(rel)) level = 'look';
      const spare = !r.open && h.others > 0;
      findings.push({ id: itself ? idOf(key, h.id, 'started') : h.id, rule, level, title: itself ? 'Installing this project downloads a program and runs it' : h.title || r.title, detail: (rule === h.rule && !itself && h.detail) || '', why: r.why, fix: spare ? 'Do not open that one file. The others in there may be fine, so keep them.' : r.fix, todo: spare ? 'Do not open that one' : r.todo, file: rel, name: cleanName(rel), line: h.line || 0, sha: h.sha || k.sha, ...(h.inside ? { inside: h.inside } : {}), ...(h.site ? { site: h.site } : {}) });
    }
  }
  const order = { danger: 0, look: 1, note: 2 };
  const first = Object.keys(RULES);
  findings.sort((a, b) => order[a.level] - order[b.level] || first.indexOf(a.rule) - first.indexOf(b.rule) || a.file.localeCompare(b.file) || a.line - b.line);
  return { root: abs, kind: !files.length && !Object.keys(unread).length ? 'empty' : code ? 'code' : 'documents', shut, files: files.length, read, unread, findings, seen: { rules: rulesNow(), code, files: next } };
}

module.exports = { RULES, UNREAD, hides, macAsks, checkFolder, readPieces, gitAbove };
