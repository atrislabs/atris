'use strict';

// A network of Sentinels that warn each other: a family, a shop with three
// laptops, a team. When one finds something harmful, the others look for the
// same thing on their own computer at their next check.
//
// It travels in a folder they already share (Drive, Dropbox, a git repo, a
// stick). There is no server. In that folder, under atris-sentinel/:
//
//   members/<id>.json     who a member is: name and public keys, signed
//   records/<id>.jsonl    all that member ever said, one statement per line
//   records/<id>.note     a signed checkpoint: how many lines and their root
//   witness/<id>.json     the checkpoints of the others this member saw, each
//                         signed again by it with the time
//
// Everything in there is untrusted, also this computer's own files. The same
// layout under ~/.atris/sentinel/network holds the true copy of its own files
// and the last good copy of what the others said, so nothing that was heard
// once can be taken back by changing the shared folder.
//
// A statement is one of three kinds: card (how many folders are in what
// state), warning (a fingerprint or a site, and the rule that found it) and
// withdraw (takes back one of its own warnings, which stays readable). None
// of them holds a file name, a folder name or anything else from inside a
// file.
//
// Of a member nobody here confirmed only the name and the keys are read. It
// could be anyone, with as much to say as they like.
//
// The signatures are in lib/sentinel-sign.js. They prove who said something
// and that it was not changed. They do not prove that it is right.

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const health = require('./sentinel-health');
const sign = require('./sentinel-sign');
const { RULES } = require('./sentinel-folder');
const { canonical } = require('./sentinel-record');
const { cleanName, siteOf, imitates } = require('./sentinel-folder-text');

const { one } = health;
const HOUSE = 'atris-sentinel';
const CARD = 'atris-sentinel-card';
const NEWER = 'Node 24.6 or newer';
const EVERY = { hour: 3600e3, day: 86400e3, week: 604800e3 };
const STATES = ['needs', 'good', 'part', 'unchecked'];
const MANY = 10; // rows about copies of one file before they become one
// Only what somebody else put there to do harm. What the person left open
// stays home: the fingerprint of a private file could be guessed.
const HARM = ['program-in-disguise', 'runs-a-command', 'fetches-on-open', 'fake-login-page', 'takes-sign-ins', 'lookalike-site', 'link-goes-elsewhere'];
// Here the site is what does harm, and the file can be a letter of the person.
// So only the site is told, up to the part one owner controls: the rest of it
// can hold a name.
const BY_SITE = ['fetches-on-open', 'lookalike-site', 'link-goes-elsewhere'];

const clock = (deps) => (deps.now ? new Date(deps.now) : new Date());
const local = (deps, ...p) => path.join(health.base(deps), 'network', ...p);
const filesOf = (id) => ({ member: `members/${id}.json`, record: `records/${id}.jsonl`, note: `records/${id}.note`, witness: `witness/${id}.json` });
const sha = (data) => crypto.createHash('sha256').update(data).digest('hex');
const isDir = (p) => { try { return fs.statSync(p).isDirectory(); } catch { return false; } };
const list = (names) => (names.length < 3 ? names.join(' and ') : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`);
const readState = (deps) => health.readJson(local(deps, 'state.json'), null);
const saveState = (deps, st) => health.writeJson(local(deps, 'state.json'), st);

// ---------------------------------------------------------------- files

// The biggest file there is a reason for: a statement every hour for thirty
// years. A bigger one could fill the memory of every computer that reads it.
const MOST = 64 * 1024 * 1024;
const MOST_LINES = 30 * 366 * 24;
const SMALL = 1024 * 1024; // a member card or a checkpoint has a few thousand bytes

// One file a stranger may have put there, or null when there is none. A link
// could point at anything on this computer, so it is not followed.
function take(file, most = MOST) {
  let fd;
  try {
    if (fs.lstatSync(file).isSymbolicLink()) throw Object.assign(new Error(), { code: 'ELOOP' });
    const { O_RDONLY, O_NOFOLLOW = 0, O_NONBLOCK = 0 } = fs.constants;
    fd = fs.openSync(file, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw new Error(e.code === 'ELOOP' ? 'is a link to another place' : 'could not be opened');
  }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) throw new Error('is not a normal file');
    if (st.size > most) throw new Error('is far too big');
    return fs.readFileSync(fd);
  } finally { fs.closeSync(fd); }
}

// Written beside the old file and swapped in, so nobody ever reads half.
function put(file, text, mode) {
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
  try { fs.writeFileSync(tmp, text, { flag: 'wx', mode }); fs.renameSync(tmp, file); } catch (e) { fs.rmSync(tmp, { force: true }); throw e; }
}
function keep(deps, rel, text) {
  fs.mkdirSync(path.dirname(local(deps, rel)), { recursive: true, mode: 0o700 });
  put(local(deps, rel), text, 0o600);
}

// The rooms in the shared folder. Throws a whole sentence.
function reach(folder) {
  if (!isDir(folder)) throw new Error(`The shared folder is not there: ${folder}. Open the program that shares it, or plug in the stick. Nothing was sent or read this time.`);
  for (const room of ['', 'members', 'records', 'witness']) {
    const full = path.join(folder, HOUSE, room);
    let st = null;
    try { st = fs.lstatSync(full); } catch {}
    if (st && !st.isDirectory()) throw new Error(`"${room || HOUSE}" in the shared folder is a link or a file where a folder must be. Nothing was sent or read this time.`);
    // As open as the folder itself, so members with another account on this
    // computer can write theirs.
    if (!st) try { fs.mkdirSync(full); fs.chmodSync(full, fs.statSync(folder).mode & 0o777); } catch { throw new Error(`This computer may not write in the shared folder: ${folder}. Nothing was sent or read this time.`); }
  }
  // Git on Windows changes the ends of lines, and then no signature fits.
  const bytes = path.join(folder, HOUSE, '.gitattributes');
  if (!fs.existsSync(bytes)) try { put(bytes, '* -text\n'); } catch {}
  return path.join(folder, HOUSE);
}

// Two rounds at once could sign two different records of the same length, and
// the others would rightly call that two stories. A lock left by a program
// that is gone, or from before the computer started, is old.
async function hold(deps) {
  const file = local(deps, 'lock');
  for (const until = Date.now() + 10000; ;) {
    try { fs.writeFileSync(file, String(process.pid), { flag: 'wx', mode: 0o600 }); return () => fs.rmSync(file, { force: true }); } catch (e) { if (e.code !== 'EEXIST') throw e; }
    let alive = false;
    try { process.kill(Number(fs.readFileSync(file, 'utf8')), 0); alive = true; } catch (e) { alive = e.code === 'EPERM'; }
    try { alive = alive && fs.statSync(file).mtimeMs > Date.now() - os.uptime() * 1000; } catch {}
    if (!alive) { fs.rmSync(file, { force: true }); continue; }
    // A round takes well under a second, so ten mean the other one is stuck.
    if (Date.now() > until) throw new Error('Another Sentinel command is using the network right now. Try again in a minute.');
    await new Promise((go) => { setTimeout(go, 50); });
  }
}

// ---------------------------------------------------------------- records

function linesOf(buf, most = MOST_LINES) {
  const lines = [];
  for (let from = 0, to; buf && lines.length < most && (to = buf.indexOf(10, from)) !== -1; from = to + 1) lines.push(buf.subarray(from, to));
  return lines;
}
const inLines = (lines) => Buffer.concat(lines.flatMap((l) => [l, Buffer.from('\n')]));
// A record as lines, with the root over any first part of it.
function bookOf(lines) {
  const leaves = lines.map(sign.leafOf);
  const known = new Map();
  return { lines, leaves, rootAt(n) { if (!known.has(n)) known.set(n, sign.rootOf(leaves, 0, n).toString('base64')); return known.get(n); } };
}
// The last good copy of what a member said, kept on this computer.
const kept = (deps, id) => linesOf(take(local(deps, filesOf(id).record)));

const count = (v) => (Number.isSafeInteger(v) && v >= 0 ? v : 0);
const date = (v) => (typeof v === 'string' && Number.isFinite(Date.parse(v)) ? new Date(v).toISOString() : null);
function cardOf(s) {
  const folders = Object.fromEntries(STATES.map((k) => [k, count(s.folders && s.folders[k])]));
  return { at: date(s.at), every: Object.hasOwn(EVERY, s.every) ? s.every : null, folders, fix_now: count(s.fix_now), worth_a_look: count(s.worth_a_look), checked_at: date(s.checked_at) };
}

// What a record says: its newest card, its warnings, and how many lines this
// version has no use for. Nothing in it is taken over without its shape.
function heard(lines) {
  const out = { card: null, cardAt: -1, warnings: new Map(), odd: 0 };
  lines.forEach((line, i) => {
    let s = null;
    try { s = JSON.parse(line); } catch {}
    const at = s && date(s.at);
    if (at && s.kind === 'card') { out.card = cardOf(s); out.cardAt = i; return; }
    if (at && s.kind === 'withdraw' && out.warnings.has(s.of)) { out.warnings.get(s.of).withdrawn = at; return; }
    const print = s && typeof s.sha256 === 'string' && /^[0-9a-f]{64}$/.test(s.sha256) ? s.sha256 : '';
    const site = s && typeof s.site === 'string' && s.site.length < 254 && /^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(s.site) ? s.site : '';
    if (at && s.kind === 'warning' && HARM.includes(s.rule) && (print || site)) out.warnings.set(i, { at, rule: s.rule, ...(print ? { sha256: print } : {}), ...(site ? { site } : {}) });
    else out.odd += 1;
  });
  return out;
}

// What this Sentinel has to say that its record does not say yet. It reads the
// last check of each folder, never the files.
function news(deps, lines, now) {
  const at = now.toISOString();
  const { projects, every } = health.readProjects(deps);
  const said = heard(lines);
  const card = { every: every || null, folders: {}, fix_now: 0, worth_a_look: 0 };
  const [bad, fine] = [new Map(), new Set()];
  let checked = null;
  for (const p of projects) {
    const h = health.readHealth(p.id, deps);
    const s = health.summary(h, p, now);
    card.folders[s.state] = (card.folders[s.state] || 0) + 1;
    card.fix_now += s.needs.length;
    card.worth_a_look += s.looks.length;
    if (h && (!checked || h.checked_at < checked)) checked = h.checked_at;
    for (const f of (h && h.findings) || []) {
      const [sha256, site] = BY_SITE.includes(f.rule) ? ['', f.site && siteOf(f.site)] : [f.sha, f.site];
      if (!HARM.includes(f.rule) || f.level !== 'danger' || !(sha256 || site)) continue;
      const w = { kind: 'warning', at, rule: f.rule, title: RULES[f.rule].title, ...(sha256 ? { sha256 } : {}), ...(site ? { site } : {}) };
      const id = [w.rule, w.sha256, w.site].join();
      if ((p.fine || {})[f.id]) fine.add(id); else bad.set(id, w);
    }
  }
  const out = [];
  const standing = new Map([...said.warnings].filter(([, w]) => !w.withdrawn).map(([i, w]) => [[w.rule, w.sha256, w.site].join(), i]));
  for (const [id, w] of bad) if (!standing.has(id)) out.push(w);
  // Gone is not a reason to take a warning back. A person who says it is fine is.
  for (const [id, i] of standing) if (fine.has(id) && !bad.has(id)) out.push({ kind: 'withdraw', at, of: i });
  // The same card again only once a day, so a record stays small.
  const { at: then, checked_at: was, ...old } = said.card || {};
  const same = said.card && canonical(cardOf(card)) === canonical({ ...old, at: null, checked_at: null });
  if (!same || (checked && checked !== was && Math.abs(now - new Date(then)) > 20 * 3600e3)) out.push({ kind: 'card', at, ...card, checked_at: checked });
  return out;
}

// One member's record as it lies in a folder, checked against its keys. Null
// when there is none yet. Throws words that follow "what Sam said".
function openRecord(house, id, keys) {
  const f = filesOf(id);
  const [text, buf] = [take(path.join(house, f.note), SMALL), take(path.join(house, f.record))];
  if (!text && !buf) return null;
  if (!text || !buf) throw new Error('is not all in the shared folder, because it is still copying or somebody took a part out');
  const note = sign.readNote(text);
  const r = note.id === id ? sign.checkNote('log', note, id, keys) : { why: 'is signed as somebody else' };
  if (!r.ok) throw new Error(r.why);
  if (note.size > MOST_LINES) throw new Error('is far too big');
  // Lines after the signed ones are not signed, so they were not said.
  const lines = linesOf(buf, note.size);
  const short = note.size - lines.length;
  if (short > 0) throw new Error(`is not complete: ${one(short, 'signed line')} of ${note.size} ${short === 1 ? 'is' : 'are'} missing, because it is still copying or somebody took ${short === 1 ? 'it' : 'them'} out`);
  const book = bookOf(lines);
  if (book.rootAt(note.size) !== note.root) throw new Error('was changed after it was signed');
  return { size: note.size, note: r.text, second: r.second, book };
}

// ---------------------------------------------------------------- names

// Letters of other alphabets that look like ours.
const TWINS = new Map([...'АAВBЕEКKМMНHОOРPСCТTУYХXЅSІIЈJаaеeоoрpсcуyхxіiјjѕsһhԁdԛqԝwӏlɡgΑAΒBΕEΗHΙIΚKΜMΝNΟOΡPΤTΥYΧXΖZοoαaνvρpυuκkτtιiχx'].reduce((a, c, i, all) => (i % 2 ? a : [...a, [c, all[i + 1]]]), []));
const plainLook = (name) => [...name.normalize('NFKD')].map((c) => TWINS.get(c) || c).join('').replace(/\p{M}|[^\p{L}\p{N}]/gu, '').toLowerCase() || name;
// imitates() was made for sites and skips very short ones. Dad is a short one.
const looksLike = (a, b) => { const [x, y] = [plainLook(a), plainLook(b)]; return x === y || imitates(`name-${x}`, `name-${y}`) || imitates(`name-${y}`, `name-${x}`); };
const shown = (name) => cleanName(name, 40) || 'a member without a name';
// The name the person confirmed stays, whatever the member calls itself later.
const nameOf = (st, id) => (id === st.me.id ? st.me.name : st.trusted[id] ? st.trusted[id].name : st.peers[id] ? shown(st.peers[id].card.name) : 'a member');

// ---------------------------------------------------------------- one round

function openKeys(deps, st, tell, now) {
  const file = local(deps, 'key.json');
  let secret = null;
  try {
    if (process.platform !== 'win32' && fs.statSync(file).mode & 0o077) { fs.chmodSync(file, 0o600); st.lost = `The file with the key this Sentinel signs with was open to other people who use this computer. It was closed on ${now.toISOString().slice(0, 10)}, but somebody may have a copy.`; }
    ({ secret } = health.readJson(file, {}));
    if (!secret || Object.keys(st.me.keys).some((k) => !secret[k])) throw new Error();
  } catch { secret = null; tell('The key this Sentinel signs with is missing or damaged, so it can not say anything. It still hears the others. To get a new key: atris sentinel network leave, then join again.'); }
  if (secret && st.me.keys[sign.SECOND] && !sign.canSecond()) { secret = null; tell(`This Sentinel signs with two keys, and the Node that runs it now (${process.version}) can use only one of them. Nothing was sent. Run it with ${NEWER}.`); }
  if (st.lost) tell(`${st.lost} To be safe, make a new key: atris sentinel network leave, then join again.`);
  return secret;
}

// Were this Sentinel's own files in the shared folder touched since it wrote
// them? Returns the book to go on from.
function ownFiles(house, st, book, tell) {
  const { id, keys } = st.me;
  const now = (rel) => { try { return take(path.join(house, rel)); } catch { return ''; } };
  if (Object.entries(st.published).every(([rel, was]) => { const text = now(rel); return text !== null && sha(text) === was; })) return book;
  let there = null;
  try { there = openRecord(house, id, keys); } catch {}
  const [mine, theirs] = [book.lines.length, there ? there.size : 0];
  if (there && book.rootAt(Math.min(mine, theirs)) !== there.book.rootAt(Math.min(mine, theirs))) st.lost = 'Somebody else signs with the key of this Sentinel: the shared folder held a record with its signature that it never wrote. Somebody has a copy of the key, or two computers use the same one.';
  else if (theirs > mine) { tell('This computer had an older copy of its own record than the shared folder, as after a backup was put back. It went on from the newer one.'); return there.book; }
  tell('What this Sentinel wrote in the shared folder was changed, removed or replaced by an old copy. It was put back as it was.');
  return book;
}

// Two stories, both signed with the same key. That never happens by accident
// of copying, so it stays until the person has talked to the member.
function twoStories(st, id, by, notes, now) {
  if (id === st.me.id) st.lost = `Somebody else signs with the key of this Sentinel: ${by ? nameOf(st, by) : 'the shared folder'} saw a record with its signature that it never wrote. Somebody has a copy of the key, or two computers use the same one.`;
  else if (!st.peers[id].fork) st.peers[id].fork = { at: now.toISOString(), by, notes };
}
// A name is never part of a line for the terminal, because whoever joins chose
// it. The first signs of the key are.
const trustLine = (id) => `atris sentinel network trust ${id.slice(0, 12)}`;
const forkSay = (st, id) => {
  const [name, { by }] = [nameOf(st, id), st.peers[id].fork];
  return `${name} told two different stories, both signed with the key of ${name}: ${by ? `one to ${nameOf(st, by)} and another one here` : 'what is in the shared folder now is not what it said before'}. Call ${name}. If that computer was replaced or put back from a backup, compare the number again: ${trustLine(id)}`;
};

function readPeerCard(house, id) {
  let raw;
  try { raw = JSON.parse(take(path.join(house, filesOf(id).member), SMALL)); } catch (e) { throw new Error(e instanceof SyntaxError ? 'can not be read' : e.message); }
  if (raw && raw.id !== id && typeof raw.id === 'string') throw new Error('has the name of one member and the id of another');
  return { ...sign.readCard(raw), sigs: raw.sigs };
}

// True when the record in the shared folder was right and as new as the last.
function readPeer(deps, house, st, id, books, tell, now) {
  const had = st.peers[id];
  let card;
  // The keys of a member never change, so a card that was good once will do.
  try { card = readPeerCard(house, id); } catch (e) {
    tell(`${had ? `The member card of ${nameOf(st, id)}` : 'A member card'} in the shared folder (members/${id.slice(0, 12)}...json) ${e.message}. It was not used.`);
    if (!had) return;
    card = { ...had.card, second: had.second };
  }
  const { second, ...clean } = card;
  st.peers[id] = { size: 0, note: '', at: '', seen_at: '', arrived: {}, ...had, card: clean, second, safety: (had && had.safety) || sign.safetyNumber(st.me.id, id) };
  const p = st.peers[id];
  const name = nameOf(st, id);
  if (shown(card.name) !== card.name) tell(`The name of a member holds signs that do not show, or is very long. It is shown as "${shown(card.name)}".`);
  if (!st.trusted[id]) return;
  const last = () => bookOf(kept(deps, id));
  const still = p.size ? ` What ${name} said before still counts.` : '';
  let there = null;
  try { there = openRecord(house, id, clean.keys); if (!there && p.size) throw new Error('is gone from the shared folder'); } catch (e) {
    tell(`What ${name} said ${e.message}. It was not used.${still}`);
  }
  if (!there) { if (p.size) books.set(id, last()); return; }
  const before = p.size ? last() : there.book;
  const n = Math.min(p.size, there.size);
  if (before.rootAt(n) !== there.book.rootAt(n)) { twoStories(st, id, null, [p.note, there.note], now); books.set(id, before); return; }
  if (there.size < p.size) { tell(`An old copy of what ${name} said is in the shared folder: ${one(there.size, 'line')}, and this Sentinel already saw ${p.size}. Somebody put it back, or took the newest out.${still}`); books.set(id, before); return; }
  books.set(id, there.book);
  for (const [i] of heard(there.book.lines).warnings) if (i >= p.size) p.arrived[i] = now.toISOString();
  if (there.size > p.size) keep(deps, filesOf(id).record, inLines(there.book.lines));
  Object.assign(p, { size: there.size, note: there.note, second: p.second === 'unchecked' ? 'unchecked' : there.second });
  alive(p, heardLast(there.book.lines), now);
  return true;
}
const heardLast = (lines) => { try { return date(JSON.parse(lines[lines.length - 1]).at); } catch { return null; } };
// The last sign of life. One from a clock that runs ahead counts from when
// this computer first saw it, so it neither keeps a member alive nor hides the
// next one.
function alive(p, at, now) {
  if (!at || at === p.at || at <= p.seen_at) return;
  p.at = at;
  p.seen_at = at < now.toISOString() ? at : now.toISOString();
}

// Compare what each member saw of the others with what is here. Gives how much
// of its own record it had written by then.
function readWitness(house, st, by, books, seen, tell, now) {
  const buf = take(path.join(house, filesOf(by).witness));
  if (!buf) throw new Error('is not in the shared folder, because it is still copying or somebody took it out');
  let own = 0;
  let saw;
  try { ({ saw } = JSON.parse(buf)); } catch { throw new Error('can not be read'); }
  if (!Array.isArray(saw)) throw new Error('can not be read');
  const done = new Set();
  for (const text of saw) {
    const note = sign.readNote(text);
    const me = note.id === st.me.id;
    const who = me ? st.me : st.peers[note.id] && st.peers[note.id].card;
    if (!who || done.has(note.id)) continue;
    done.add(note.id);
    const w = sign.checkNote('witness', note, by, st.peers[by].card.keys);
    if (!w.ok) throw new Error(w.why);
    alive(st.peers[by], w.at, now);
    if (note.id === by) own = note.size;
    const r = sign.checkNote('log', note, note.id, who.keys);
    if (!r.ok) throw new Error(`names a record that ${nameOf(st, note.id)} never signed`);
    if (me) st.peers[by].saw_me = `${r.text}${w.text.slice(note.body.length + 1)}`;
    const book = books.get(note.id);
    const [size, key] = [book ? book.lines.length : 0, `${note.id} ${note.size}`];
    // Seen before the two talked about it and this person confirmed it again.
    if (!me && w.at < (st.peers[note.id].settled || '')) continue;
    const root = note.size <= size ? book.rootAt(note.size) : seen.get(key) || note.root;
    seen.set(key, root);
    if (root !== note.root) twoStories(st, note.id, by, [r.text, me ? '' : st.peers[note.id].note], now);
    else if (note.size > size) tell(`${nameOf(st, by)} saw ${one(note.size - size, 'line')} more from ${me ? 'this Sentinel' : nameOf(st, note.id)} than there ${note.size - size === 1 ? 'is' : 'are'} here. The shared folder may still be copying, or somebody took something out.`);
  }
  return own;
}

// How many members at once can wait to be confirmed. That is done by phone, one
// by one, and each new one costs a tenth of a second.
const MOST_NEW = 30;

function round(deps, st) {
  const now = clock(deps);
  // Said first: if a file in there ends this program, the next one knows it.
  saveState(deps, { ...st, began: now.toISOString() });
  delete st.began;
  const problems = [];
  const tell = (say) => { if (!problems.includes(say)) problems.push(say); };
  const { id } = st.me;
  const f = filesOf(id);
  fs.chmodSync(local(deps), 0o700);
  const secret = openKeys(deps, st, tell, now);
  let house = null;
  try { house = reach(st.folder); st.reached_at = now.toISOString(); } catch (e) { tell(e.message); }
  st.missed = !house;

  let book = bookOf(kept(deps, id));
  if (house) book = ownFiles(house, st, book, tell);
  let note = String(take(local(deps, f.note)) || '');
  if (secret) {
    try {
      const add = news(deps, book.lines, now).map((s) => Buffer.from(canonical(s)));
      if (add.length) book = bookOf([...book.lines, ...add]);
    } catch (e) { tell(`This Sentinel could not read its own last checks, so it said nothing new: ${e.message}`); }
    // The true copy is written first. The other way round, a crash in between
    // would make this Sentinel sign two different records of one length.
    keep(deps, f.record, inLines(book.lines));
    let old = null;
    try { old = sign.readNote(note); } catch {}
    if (!old || old.size !== book.lines.length || old.root !== book.rootAt(old.size)) note = sign.makeNote({ ...st.me, secret }, book.leaves);
    keep(deps, f.note, note);
  }

  const books = new Map([[id, book]]);
  if (house) {
    const names = fs.readdirSync(path.join(house, 'members')).map((n) => (n.match(/^([0-9a-f]{64})\.json$/) || [])[1]).filter((x) => x && x !== id).sort();
    const there = new Set(names);
    for (const other of Object.keys(st.peers)) {
      if (there.has(other)) continue;
      if (st.trusted[other]) { const name = nameOf(st, other); books.set(other, bookOf(kept(deps, other))); tell(`The files of ${name} are gone from the shared folder. Somebody took them out, or ${name} left. What ${name} said before still counts. If ${name} left, say so with: ${trustLine(other)} --stop`); } else { delete st.peers[other]; fs.rmSync(local(deps, filesOf(other).record), { force: true }); }
    }
    const fresh = names.filter((x) => !st.peers[x]);
    const room = Math.max(0, MOST_NEW - Object.keys(st.peers).filter((x) => !st.trusted[x]).length);
    if (fresh.length > room) tell(`Not every member card was read: the shared folder has ${fresh.length - room} more, and ${MOST_NEW} members wait to be confirmed already. Somebody may be filling it. Empty the folder "members" in ${house}: whoever belongs there puts the card back at the next check.`);
    const right = new Set([...names.filter((x) => st.peers[x]), ...fresh.slice(0, room)].filter((x) => readPeer(deps, house, st, x, books, tell, now)));
    const seen = new Map();
    for (const other of names) if (st.trusted[other]) try {
      const own = readWitness(house, st, other, books, seen, tell, now);
      if (right.has(other) && own < st.peers[other].size) throw new Error('is older than what it said itself, because it is still copying or somebody put an old one back');
    } catch (e) { tell(`What ${nameOf(st, other)} saw of the others ${e.message}. Until that is right, somebody who tells two different stories can go unnoticed.`); }
  }
  // Only names that are like one this person knows can fool this person.
  const all = [id, ...Object.keys(st.peers)];
  const known = all.filter((x) => x === id || st.trusted[x]);
  for (const a of known) {
    const like = all.filter((b) => b !== a && !known.slice(0, known.indexOf(a)).includes(b) && looksLike(nameOf(st, a), nameOf(st, b)));
    if (like.length) tell(`${like.length === 1 ? 'Two' : like.length + 1} members have names that look the same: ${list([a, ...like].map((x) => `"${nameOf(st, x)}"`))}. One may be pretending to be another. Compare the number by phone before you trust any of them.`);
  }
  for (const other of known.slice(1)) {
    if (st.peers[other].fork) tell(forkSay(st, other));
    const { odd } = heard((books.get(other) || { lines: [] }).lines);
    if (odd) tell(`${one(odd, 'line')} from ${nameOf(st, other)} ${odd === 1 ? 'means' : 'mean'} nothing to this version, so ${odd === 1 ? 'it was' : 'they were'} left out. A newer Atris may know ${odd === 1 ? 'it' : 'them'}.`);
  }
  if (st.lost) tell(`${st.lost} To be safe, make a new key: atris sentinel network leave, then join again.`);

  if (secret) {
    // The line about itself is the sign of life. The story of a member who told
    // two keeps the time it was last good.
    const saw = (text) => text + sign.noteLines('witness', { ...st.me, secret }, sign.readNote(text).body, now);
    const others = known.slice(1).map((x) => st.peers[x]).filter((p) => p.note);
    for (const p of others) if (!p.fork) p.saw = saw(p.note);
    const mine = { [f.member]: `${JSON.stringify(st.me, null, 1)}\n`, [f.record]: inLines(book.lines), [f.note]: note, [f.witness]: `${JSON.stringify({ saw: [saw(note), ...others.map((p) => p.saw).filter(Boolean)] }, null, 1)}\n` };
    for (const [rel, text] of Object.entries(mine)) {
      if (rel !== f.record && rel !== f.note) keep(deps, rel, text);
      if (!house) continue;
      try {
        let there = null;
        try { there = take(path.join(house, rel)); } catch {}
        if (!there || !there.equals(Buffer.from(text))) put(path.join(house, rel), text);
        st.published[rel] = sha(text);
      } catch { tell(`This computer may not write in the shared folder: ${st.folder}. Not everything was sent.`); }
    }
  }
  st.problems = problems;
  st.synced_at = now.toISOString();
  saveState(deps, st);
}

// Say what is new, hear the others, witness them. Trouble is told in words.
async function sync(deps = {}) {
  let st;
  try { st = readState(deps); } catch { return netState(deps); }
  if (!st) return null;
  let free = null;
  try {
    free = await hold(deps);
    round(deps, readState(deps));
    return netState(deps);
  } catch (e) {
    const was = netState(deps);
    return { ...was, problems: [free ? `The network could not be checked this time: ${e.message}` : e.message, ...was.problems] };
  } finally { if (free) free(); }
}

// A round takes seconds. One that began a minute ago and is not over was cut off.
const unfinished = (st, now) => Boolean(st.began) && now - new Date(st.began) > 60e3;

// ---------------------------------------------------------------- how everyone is doing

// "today at 07:10", "yesterday", "Monday" or "3 December", on this computer's clock.
function when(iso, now) {
  const d = new Date(iso);
  const days = Math.round((new Date(now).setHours(0, 0, 0, 0) - new Date(d).setHours(0, 0, 0, 0)) / EVERY.day);
  if (days <= 0) return `today at ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  if (days === 1) return 'yesterday';
  return d.toLocaleDateString('en-GB', days < 7 ? { weekday: 'long' } : { day: 'numeric', month: 'long', ...(d.getFullYear() === new Date(now).getFullYear() ? {} : { year: 'numeric' }) });
}

function cardSay(c) {
  const all = c ? STATES.reduce((n, k) => n + c.folders[k], 0) : 0;
  if (!all) return { state: 'unchecked', say: c ? 'It does not look after any folder yet.' : 'It has not said anything yet.' };
  if (c.folders.needs) return { state: 'needs', say: `${one(c.fix_now, 'thing')} to fix now, in ${c.folders.needs} of ${one(all, 'folder')}.` };
  const left = c.folders.part + c.folders.unchecked;
  if (c.folders.unchecked === all) return { state: 'unchecked', say: `Nothing is checked yet in ${one(all, 'folder')}.` };
  return { state: left ? 'part' : 'good', say: `Nothing to fix now in ${left ? 'what was checked' : one(all, 'folder')}.${left ? ` ${left} of ${one(all, 'folder')} ${left === 1 ? 'was' : 'were'} checked only in part, or not at all.` : ''}${c.worth_a_look ? ` ${one(c.worth_a_look, 'thing')} worth a look.` : ''}` };
}

function memberOf(deps, st, id, now) {
  const p = st.peers[id];
  const name = nameOf(st, id);
  const confirmed = Boolean(st.trusted[id]);
  if (!confirmed) return { id, name, confirmed, safety: p.safety, seen_at: null, state: 'unconfirmed', say: 'You have not confirmed who this is, so nothing it says is used.', second: p.second };
  const { card } = heard(kept(deps, id));
  let { state, say } = cardSay(card);
  // One missed check may be a closed laptop. Two are worth a word.
  if (card && now - new Date(p.seen_at) > (card.every ? 2 * EVERY[card.every] : health.STALE_MS)) [state, say] = ['silent', `Not heard from since ${when(p.seen_at, now)}.`];
  if (p.fork) [state, say] = ['broken', `${name} told two different stories. Call ${name}.`];
  return { id, name, confirmed, safety: p.safety, seen_at: p.seen_at || null, state, say, second: p.second };
}

// Every warning of the others, newest first. here: null when this computer has
// not looked for it yet, else the places where it was found. part: some files
// could not be compared, so it may be in one of them.
function warningsOf(deps, st, now) {
  let projects = [];
  try {
    projects = health.readProjects(deps).projects.map((p) => {
      const h = health.readHealth(p.id, deps);
      const places = {};
      for (const f of (h && h.findings) || []) if (/^network:/.test(f.rule)) (places[f.sha || f.site] = places[f.sha || f.site] || []).push({ project: p.name, file: f.file });
      const area = ((h && h.areas) || []).find((a) => a.id === 'network');
      return { places, at: area ? h.checked_at : '', part: Boolean(area && area.missing) };
    });
  } catch {}
  return Object.keys(st.trusted).filter((id) => st.peers[id]).flatMap((id) => [...heard(kept(deps, id)).warnings].map(([i, w]) => {
    const looked = projects.filter((p) => p.at && p.at >= (st.peers[id].arrived[i] || '') && p.at >= st.trusted[id].at);
    const found = looked.flatMap((p) => [...(p.places[w.sha256] || []), ...(p.places[w.site] || [])]);
    const what = `${RULES[w.rule].title}${w.site ? `: ${w.site}` : ''}.`;
    const say = w.withdrawn ? `${what} ${nameOf(st, id)} took this back: ${when(w.withdrawn, now)}.` : what;
    return { from: nameOf(st, id), at: w.at, say, here: w.withdrawn ? null : found.length || (looked.length && looked.length === projects.length) ? found : null, part: looked.some((p) => p.part), member: id, ...w };
  })).sort((a, b) => (a.at < b.at ? 1 : -1));
}

function netState(deps = {}) {
  let st;
  let why = 'is damaged';
  try {
    st = readState(deps);
    if (!st) return null;
    why = 'could not be read';
    const now = clock(deps);
    return { folder: st.folder, me: { id: st.me.id, name: st.me.name, two_signatures: Boolean(st.me.keys[sign.SECOND]), warned: [...heard(kept(deps, st.me.id)).warnings.values()].filter((w) => !w.withdrawn).length }, members: Object.keys(st.peers).map((id) => memberOf(deps, st, id, now)), warnings: warningsOf(deps, st, now), problems: [...(unfinished(st, now) ? [`This Sentinel began to read the shared folder ${when(st.began, now)} and did not finish, so newer warnings may be missing. Try again with: atris sentinel network`] : []), ...st.problems] };
  } catch (e) {
    return { folder: (st && st.folder) || '', me: { id: '', name: '', two_signatures: false, warned: 0 }, members: [], warnings: [], problems: [`What this Sentinel remembers about the network ${why}${st ? ` (${e.message})` : `: ${local(deps, 'state.json')}`}. Start again: atris sentinel network leave, then join.`] };
  }
}

// ---------------------------------------------------------------- looking for what others warned about

const bare = (host) => host.replace(/^www\./, '');
// A site and the ones above it up to the part one owner controls, so a warning
// about a site covers what is under it and never a whole ending such as co.uk.
function above(host) {
  const out = [bare(host)];
  while (out[0] !== siteOf(host) && out[0].includes('.')) out.unshift(out[0].slice(out[0].indexOf('.') + 1));
  return out;
}

function checkWarned(project, seen, findings = [], deps = {}) {
  let st;
  try { st = readState(deps); if (!st || !Object.keys(st.peers).length) return null; } catch { return { area: { id: 'network', name: 'Warnings from others', state: 'unchecked', say: 'what this Sentinel remembers about the network is damaged, so nothing was compared' }, findings: [] }; }
  const area = { id: 'network', name: 'Warnings from others', state: 'checked', say: '' };
  const at = (seen && seen.files) || {};
  const files = Object.entries(at);
  const trusted = Object.keys(st.trusted).filter((id) => st.peers[id]);
  // Nobody confirmed any more also ends what was said before, so nothing stays.
  if (!trusted.length) return { area: { ...area, state: 'unchecked', say: 'nobody is confirmed yet, so nothing was compared. start with: atris sentinel network' }, findings: [], sawIn: () => true };

  const [prints, sites] = [new Map(), new Map()];
  const from = new Set();
  let n = 0;
  for (const id of trusted) for (const w of heard(kept(deps, id)).warnings.values()) {
    if (w.withdrawn) continue;
    n += 1;
    from.add(nameOf(st, id));
    for (const [map, key] of [[prints, w.sha256], [sites, w.site && bare(w.site)]]) if (key) map.set(key, { rule: w.rule, by: new Set([...(map.get(key) || { by: [] }).by, id]) });
  }
  // The salt stays on this computer, so an id does not help guess a file name.
  const idFor = (...what) => `n-${crypto.createHmac('sha256', st.salt).update(what.join('\0')).digest('hex').slice(0, 12)}`;
  const fine = (project && project.fine) || {};
  // By the harmful thing itself: a zip can hold one that the rules here saw and
  // another one that only the others know.
  const flagged = new Map(findings.filter((f) => HARM.includes(f.rule) && f.level === 'danger' && !fine[f.id]).map((f) => [`${f.file}\0${f.sha || (at[f.file] || {}).sha}`, f]));
  const out = [];
  const linked = new Map();
  const up = new Map();
  let unprinted = 0;
  for (const [rel, f] of files) {
    if (!f.sha) unprinted += 1;
    for (const host of (sites.size && f.sites) || []) {
      if (!up.has(host)) up.set(host, above(host).filter((x) => sites.has(x)));
      for (const site of up.get(host)) linked.set(site, (linked.get(site) || new Set()).add(rel));
    }
    for (const print of new Set([f.sha, ...(f.inner || [])])) {
      const w = prints.get(print);
      if (!w) continue;
      // Somebody with a new key is still one person, and so is one who joins
      // under almost the same name.
      const names = [...new Set([...w.by].map((id) => nameOf(st, id)))];
      const who = list(names);
      const [two, own] = [names.some((x) => !looksLike(x, names[0])), flagged.get(`${rel}\0${print}`)];
      const r = RULES[w.rule];
      const inside = print === f.sha ? '' : 'inside it: ';
      // A zip may be somebody's only backup, so never advise to delete all of it.
      const [fix, todo] = inside ? [own ? `Do not open ${own.inside || 'that file'} in it. Delete only that file and keep the rest.` : `Do not open anything in it before you have asked ${who} what was found. The rest may be fine, so do not delete all of it.`, 'Do not open it']
        : two || own ? [r.fix, r.todo] : [`Do not open it. Ask ${who} what was found, then delete it or mark it as fine.`, 'Do not open it'];
      out.push({
        id: idFor('file', print, rel), rule: 'network:file', level: two || own ? 'danger' : 'look',
        title: `${who} warned about ${inside ? 'a file inside this one' : 'this file'}`,
        detail: `${inside}${r.title[0].toLowerCase()}${r.title.slice(1)}`,
        why: `It is the same file, byte for byte. ${own ? 'The rules on this computer say it is harmful too.' : two ? 'Two members you confirmed say it is harmful.' : 'The rules on this computer do not call it harmful, so ask before you decide.'}`,
        fix, todo, file: rel, line: 0, sha: print, ...(inside ? { inside: (own && own.inside) || 'a file in it' } : {}),
      });
    }
  }
  // Many copies of one file are one row with a count, as in the folder check.
  const same = Map.groupBy(out.splice(0), (f) => `${f.level} ${f.sha}${f.inside ? ' inside' : ''}`);
  for (const [key, rows] of same) out.push(...(rows.length > MANY ? [{ ...rows[0], id: idFor('files', key), detail: `${rows[0].detail}, in ${rows.length} files` }] : rows));
  // One row for a site, however many files link to it. Good sites are misused
  // too, and nobody may frighten everyone about one, so it is never more than
  // worth a look.
  for (const [site, rels] of linked) {
    const hits = [...rels];
    const who = list([...new Set([...sites.get(site).by].map((id) => nameOf(st, id)))]);
    out.push({ id: idFor('site', site), rule: 'network:site', level: 'look', title: `${who} warned about a site that ${hits.length === 1 ? 'a file here links' : 'files here link'} to`, detail: `${site}, in ${one(hits.length, 'file')}`, why: 'A harmful file sent people there. Good sites are misused this way too, so it may be nothing.', fix: `Do not type a password or pay there before you have asked ${who}.`, todo: 'Ask before you click', file: hits[0], line: 0, site });
  }
  area.say = n ? `compared ${one(files.length - unprinted, 'file')} with ${one(n, 'warning')} from ${list([...from])}` : `${list(trusted.map((id) => nameOf(st, id)))} warned about nothing so far`;
  const missing = [];
  if (n && unprinted) missing.push(`${one(unprinted, 'file')} could not be opened, so ${unprinted === 1 ? 'it was' : 'they were'} not compared`);
  if (st.missed) missing.push('the shared folder was not there, so newer warnings may be missing');
  if (unfinished(st, clock(deps))) missing.push('the shared folder could not be read to the end, so newer warnings may be missing');
  if (missing.length) area.missing = missing.join('. ');
  // An older match that is not in here is gone only where the file was compared.
  return { area, findings: out, sawIn: (rel) => Boolean(at[rel] && at[rel].sha) };
}

// ---------------------------------------------------------------- joining, trusting, leaving

function join(folder, { name = '', start = false } = {}, deps = {}) {
  const old = readState(deps);
  if (old) throw new Error(`this Sentinel is in a network already, in ${old.folder}. to change that: atris sentinel network leave`);
  if (!isDir(folder)) throw new Error(`there is no folder at ${path.resolve(folder)}`);
  const real = fs.realpathSync(folder);
  const has = isDir(path.join(real, HOUSE, 'members'));
  if (!has && !start) throw new Error(`there is no network in this folder yet. wait until it has finished copying, or start one with: atris sentinel network start ${folder}`);
  const calls = cleanName(name || os.hostname().replace(/\.local$/, ''), 40);
  if (!calls) throw new Error('give this computer a name, for example --name Sam');
  fs.rmSync(local(deps), { recursive: true, force: true });
  const { keys, secret } = sign.makeKeys();
  const me = sign.makeCard(calls, keys, secret, clock(deps).toISOString());
  health.writeJson(local(deps, 'key.json'), { id: me.id, secret });
  saveState(deps, { v: 1, folder: real, me, salt: crypto.randomBytes(32).toString('hex'), trusted: {}, peers: {}, published: {}, problems: [] });
  return { joined: has };
}

// The members a word can mean: a name, or the start of an id.
function find(word, deps) {
  const st = readState(deps);
  if (!st) throw new Error('this Sentinel is not in a network. start one with: atris sentinel network start <shared folder>');
  const all = Object.keys(st.peers).map((id) => ({ id, name: nameOf(st, id), safety: st.peers[id].safety, confirmed: Boolean(st.trusted[id]) }));
  const by = (ok) => all.filter(ok);
  // The key first: anyone can choose the first signs of it as a name.
  const key = /^[0-9a-f]{8,64}$/.test(word) ? by((m) => m.id.startsWith(word)) : [];
  const exact = key.length ? key : by((m) => m.name.toLowerCase() === word.toLowerCase());
  return { exact, near: by((m) => !exact.includes(m) && looksLike(m.name, word)) };
}

const digits = (s) => String(s || '').replace(/\D/g, '');
// Compares what the other person read out. True when it is the same number.
async function trust(id, number, deps = {}) {
  const free = await hold(deps);
  try {
    const st = readState(deps);
    const p = st.peers[id];
    if (digits(number) !== digits(p.safety)) return false;
    st.trusted[id] = { name: shown(p.card.name), at: clock(deps).toISOString() };
    // They talked, so a second story starts a new record from what is there now.
    if (p.fork) { Object.assign(p, { size: 0, note: '', saw: '', arrived: {}, settled: st.trusted[id].at }); delete p.fork; fs.rmSync(local(deps, filesOf(id).record), { force: true }); }
    saveState(deps, st);
    return true;
  } finally { free(); }
}
async function distrust(id, deps = {}) {
  const free = await hold(deps);
  try { const st = readState(deps); delete st.trusted[id]; saveState(deps, st); } finally { free(); }
}

// Takes this member's own files out of the shared folder and forgets the key,
// the numbers and what the others said. Says which files it could not remove,
// or null when it does not know any more where they are.
async function leave(deps = {}) {
  let st = null;
  try { st = readState(deps); } catch {}
  const left = st ? [] : null;
  if (st) for (const rel of Object.values(filesOf(st.me.id))) {
    const full = path.join(st.folder, HOUSE, rel);
    try { reach(st.folder); fs.rmSync(full, { force: true }); } catch { left.push(full); }
  }
  fs.rmSync(local(deps), { recursive: true, force: true });
  return { left };
}

// ---------------------------------------------------------------- a card anyone can check

const HOW = 'Check it with: atris sentinel verify <this file>. By hand: the id is the SHA-256 of "atris.ai/sentinel/id/v1", a line end and the keys as sorted JSON. The hash of the statement (SHA-256 over a zero byte and the statement) leads through the proof to the root in the checkpoint (RFC 9162, 2.1.3.2). The checkpoint is a signed note (c2sp.org/signed-note) and the lines of the witnesses are cosignatures (c2sp.org/tlog-cosignature). If the member has an ml-dsa-65 key, both signatures must be right.';

// The newest card of this Sentinel with all that is needed to check it
// without the shared folder. Only witnesses this person confirmed are in it:
// anyone can make up ten others.
function makeCard(deps = {}) {
  const st = readState(deps);
  const { lines, leaves } = bookOf(kept(deps, st.me.id));
  const { cardAt: i } = heard(lines);
  if (i < 0) throw new Error('this Sentinel has not said anything yet. look after a folder first: atris sentinel protect <folder>');
  const proof = (size) => sign.pathOf(leaves, i, 0, size).map((h) => h.toString('base64'));
  const witnesses = Object.keys(st.trusted).filter((id) => st.peers[id] && st.peers[id].saw_me).map((id) => {
    const { size } = sign.readNote(st.peers[id].saw_me);
    return { member: st.peers[id].card, checkpoint: st.peers[id].saw_me, proof: size > i && size <= leaves.length ? proof(size) : null };
  });
  return { format: CARD, how: HOW, member: st.me, statement: String(lines[i]), index: i, proof: proof(leaves.length), checkpoint: String(take(local(deps, filesOf(st.me.id).note))), witnesses };
}

const group = (id) => id.slice(0, 32).match(/.{4}/g).join(' ');
const utc = (iso) => `${new Date(iso).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' })} at ${iso.slice(11, 16)} UTC`;

// Is this card what its member signed? Every part of it must be right.
function verifyFile(file, deps = {}) {
  let doc;
  try { doc = JSON.parse(take(fs.realpathSync(file), 8 * SMALL)); } catch (e) { return { ok: false, say: [e.code === 'ENOENT' ? `There is no file at ${file}.` : `This is not a card: the file ${e instanceof SyntaxError || e.code ? 'can not be read' : e.message}.`] }; }
  if (!doc || doc.format !== CARD) return { ok: false, say: ['This is not a Sentinel card.'] };
  const leads = (note, index, proof) => { const r = Array.isArray(proof) && typeof doc.statement === 'string' ? sign.rootFrom(sign.leafOf(doc.statement), index, note.size, proof.map((h) => Buffer.from(String(h), 'base64'))) : null; return Boolean(r) && r.toString('base64') === note.root; };
  const signed = (note, m) => { const r = note.id === m.id ? sign.checkNote('log', note, m.id, m.keys) : { why: 'is signed as somebody else' }; if (!r.ok) throw new Error(`its checkpoint ${r.why}`); return r; };
  let m; let said; let second; let saw;
  try {
    try { m = sign.readCard(doc.member); } catch (e) { throw new Error(`the member in it ${e.message}`); }
    const note = sign.readNote(doc.checkpoint);
    second = signed(note, m).second;
    if (!leads(note, doc.index, doc.proof)) throw new Error('the statement in it is not the one that was signed');
    const s = JSON.parse(doc.statement);
    if (!s || s.kind !== 'card' || !date(s.at)) throw new Error('the statement in it is not about how a computer is doing');
    said = cardOf(s);
    saw = (Array.isArray(doc.witnesses) ? doc.witnesses : []).map((x) => {
      let w;
      try { w = sign.readCard(x.member); } catch (e) { throw new Error(`a witness in it ${e.message}`); }
      const seen = sign.readNote(x.checkpoint);
      signed(seen, m);
      const r = sign.checkNote('witness', seen, w.id, w.keys);
      if (!r.ok || w.id === m.id) throw new Error(`the signature of a witness ${r.why || 'is from the member itself'}`);
      if (x.proof && !leads(seen, doc.index, x.proof)) throw new Error('a witness in it saw something else');
      return { id: w.id, name: shown(w.name), at: r.at, saw: Boolean(x.proof), second: r.second };
    });
  } catch (e) { return { ok: false, say: [`This card is not right: ${e.message}.`, 'Do not rely on it. Ask the person who gave it to you for a new one.'] }; }

  let st = null;
  try { st = readState(deps); } catch {}
  const trusted = st && (m.id === st.me.id ? { own: true } : st.trusted[m.id]);
  const name = trusted && trusted.name ? trusted.name : shown(m.name);
  // Whoever makes a card chooses the names in it. Only the keys prove anything.
  const sure = st ? { [st.me.id]: st.me, ...st.trusted } : {};
  for (const w of saw) w.confirmed = Object.hasOwn(sure, w.id);
  const [yes, no] = [saw.filter((w) => w.saw), saw.filter((w) => !w.saw)];
  const by = (some) => some.map((w) => `"${w.name}" on ${utc(w.at)}`).join(', ');
  const [mine, others] = [yes.filter((w) => w.confirmed), yes.filter((w) => !w.confirmed)];
  const posing = [{ id: m.id, name: shown(m.name) }, ...saw].filter((x) => !sure[x.id]).flatMap((x) => { const like = Object.values(sure).find((t) => looksLike(t.name, x.name)); return like ? [`Careful: the "${x.name}" in this card is not the "${like.name}" you know. It has another key, so somebody may be pretending.`] : []; });
  const loose = second === 'unchecked' || saw.some((w) => w.second === 'unchecked');
  const say = [
    `The Sentinel of "${name}" said on ${utc(said.at)}: ${cardSay(said).say}${said.checked_at ? ` The oldest check behind this is from ${utc(said.checked_at)}.` : ''}`,
    `Proven: whoever holds the key ${group(m.id)} said this, and not one letter was changed since.`,
    ...(second === 'checked' ? ['Proven twice: the usual signature and the quantum-safe one both fit.'] : second === 'none' ? ['It carries one signature, the usual one. This member has no quantum-safe key.'] : []),
    ...(loose ? [`Not checked: the second, quantum-safe signature. It is there, but the Node on this computer (${process.version}) can not check it. ${NEWER} can.`] : []),
    ...(mine.length ? [`Proven: ${one(mine.length, 'member')} you confirmed signed that they saw it: ${by(mine)}.`] : []),
    ...(others.length ? [`${one(others.length, 'other')} signed that they saw it: ${by(others)}. You have not confirmed who that is, and anyone can make up a name.`] : []),
    ...(yes.length ? [] : ['It carries no signature of anybody else who saw it.']),
    ...(no.length ? [`${list(no.map((w) => `"${w.name}"`))} had seen earlier statements when this card was made, but not this one.`] : []),
    ...posing,
    trusted ? (trusted.own ? 'This is the card of this computer.' : `You compared the number with ${name} on ${utc(trusted.at)}, so this key is the one you confirmed.`) : `Not proven: that this key belongs to ${name}. Ask ${name} by phone to read you the key that this shows there: atris sentinel network`,
    'Not proven: that the computer is safe. This shows who said it, not that it is right.',
  ];
  return { ok: true, say, member: { id: m.id, name, confirmed: Boolean(trusted) }, said, signatures: { ed25519: 'checked', [sign.SECOND]: second }, witnesses: saw };
}

module.exports = { netState, sync, checkWarned, verifyFile, join, find, trust, distrust, leave, makeCard, group, when };
