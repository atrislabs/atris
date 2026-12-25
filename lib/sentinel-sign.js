'use strict';

// The signatures behind a network of Sentinels (lib/sentinel-net.js).
// Published designs only, with the cryptography that comes with Node:
//
//   two signatures   Ed25519 (RFC 8032) always, and ML-DSA-65 (FIPS 204), made
//                    to stand up to a quantum computer, when this Node has it.
//                    both sign the same bytes, and both must be right.
//   a record         a Merkle tree over its lines, RFC 9162 section 2.1
//   a checkpoint     a signed note with origin, size and root
//                    (c2sp.org/signed-note, c2sp.org/tlog-checkpoint)
//   a witness        a cosignature over a checkpoint and the time
//                    (c2sp.org/tlog-cosignature)
//   a safety number  scrypt (RFC 7914) over the ids of both members
//
// Every signed text starts with a line that says what it is for: "member" on
// a member card, the origin on a checkpoint, "cosignature/v1" on what a
// witness signs. So a signature made for one thing never fits another.

const crypto = require('crypto');
const { canonical } = require('./sentinel-record');

const ORIGIN = 'atris.ai/sentinel/';
const FIRST = 'ed25519';
const SECOND = 'ml-dsa-65';

// der is what comes before the bare key in its standard wrapping. log and
// witness are the type of the signature on a note. C2SP has no number for
// ML-DSA-65, so it goes under 0xff, the type for the ones without a number,
// and a name of its own. Go and other readers skip a line they do not know.
const type = (name) => Buffer.concat([Buffer.from([0xff]), Buffer.from(ORIGIN + name)]);
const KINDS = {
  [FIRST]: { der: Buffer.from('302a300506032b6570032100', 'hex'), key: 32, sig: 64, log: Buffer.from([1]), witness: Buffer.from([4]) },
  [SECOND]: { der: Buffer.from('308207b2300b0609608648016503040312038207a100', 'hex'), key: 1952, sig: 3309, log: type('ml-dsa-65'), witness: type('ml-dsa-65-cosignature') },
};

let quantum;
// Node 22 has no ML-DSA. Node 24.6 and later do.
function canSecond() {
  if (quantum === undefined) try { crypto.generateKeyPairSync(SECOND); quantum = true; } catch { quantum = false; }
  return quantum;
}

// ---------------------------------------------------------------- keys

const hash = (...parts) => { const h = crypto.createHash('sha256'); for (const p of parts) h.update(p); return h.digest(); };
// Bytes from base64, or null when they are not exactly n bytes.
const bytes = (s, n) => { const b = typeof s === 'string' ? Buffer.from(s, 'base64') : Buffer.alloc(0); return b.length === n ? b : null; };

function makeKeys() {
  const secret = {};
  const keys = {};
  for (const kind of canSecond() ? [FIRST, SECOND] : [FIRST]) {
    const pair = crypto.generateKeyPairSync(kind);
    secret[kind] = pair.privateKey.export({ format: 'pem', type: 'pkcs8' });
    keys[kind] = pair.publicKey.export({ format: 'der', type: 'spki' }).subarray(-KINDS[kind].key).toString('base64');
  }
  return { secret, keys };
}

// The keys on a card, or null when they are not what a card may hold.
function readKeys(keys) {
  const names = keys && typeof keys === 'object' ? Object.keys(keys) : [];
  if (!names.includes(FIRST) || names.some((k) => !Object.hasOwn(KINDS, k) || !bytes(keys[k], KINDS[k].key))) return null;
  return Object.fromEntries(names.map((k) => [k, bytes(keys[k], KINDS[k].key).toString('base64')]));
}

// The id is the hash of the keys, so an id can not be taken by other keys,
// and a key can not be added or dropped later.
const idOf = (keys) => hash(`${ORIGIN}id/v1\n`, canonical(keys)).toString('hex');

function sign(text, secret) {
  return Object.fromEntries(Object.entries(secret).map(([kind, pem]) => [kind, crypto.sign(null, Buffer.from(text), crypto.createPrivateKey(pem)).toString('base64')]));
}

// Every key on the card must have signed the text. why says what is wrong, in
// words that follow a name. second is 'none', 'checked' or 'unchecked'.
function check(text, keys, sigs) {
  let second = 'none';
  for (const kind of Object.keys(keys)) {
    const k = KINDS[kind];
    const sig = bytes(sigs && sigs[kind], k.sig);
    if (!sig) return { ok: false, why: kind === FIRST ? 'is not signed the way it must be' : 'has only one of its two signatures, so somebody took the quantum-safe one away' };
    if (kind === SECOND && !canSecond()) { second = 'unchecked'; continue; }
    let good = false;
    try { good = crypto.verify(null, Buffer.from(text), crypto.createPublicKey({ key: Buffer.concat([k.der, bytes(keys[kind], k.key)]), format: 'der', type: 'spki' }), sig); } catch {}
    if (!good) return { ok: false, why: kind === FIRST ? 'was changed after it was signed, or somebody else signed it' : 'has a quantum-safe signature that does not fit' };
    if (kind === SECOND) second = 'checked';
  }
  return { ok: true, second };
}

// ---------------------------------------------------------------- member cards

const cardText = ({ id, name, keys, at }) => `${ORIGIN}member/v1\n${canonical({ id, name, keys, at })}`;

function makeCard(name, keys, secret, at) {
  const card = { id: idOf(keys), name, keys, at };
  return { ...card, sigs: sign(cardText(card), secret) };
}

// Throws words that follow "a card".
function readCard(raw) {
  const keys = readKeys(raw && raw.keys);
  if (!keys || typeof raw.name !== 'string' || !Number.isFinite(Date.parse(raw.at))) throw new Error('is not a member card this version can read');
  const card = { id: raw.id, name: raw.name, keys, at: raw.at };
  if (idOf(keys) !== raw.id) throw new Error('uses the id of somebody else, but its keys do not belong to that id');
  const r = check(cardText(card), keys, raw.sigs);
  if (!r.ok) throw new Error(r.why);
  return { ...card, second: r.second };
}

// ---------------------------------------------------------------- the tree

const NODE = Buffer.from([1]);
const leafOf = (line) => hash(Buffer.from([0]), line);
const splitAt = (n) => { let k = 1; while (k * 2 < n) k *= 2; return k; }; // the largest power of two below n

function rootOf(leaves, from = 0, to = leaves.length) {
  if (to === from) return hash();
  if (to - from === 1) return leaves[from];
  const mid = from + splitAt(to - from);
  return hash(NODE, rootOf(leaves, from, mid), rootOf(leaves, mid, to));
}

// The hashes that lead from line i to the root (RFC 9162, 2.1.3.1).
function pathOf(leaves, i, from = 0, to = leaves.length) {
  if (to - from <= 1) return [];
  const mid = from + splitAt(to - from);
  return i < mid ? [...pathOf(leaves, i, from, mid), rootOf(leaves, mid, to)] : [...pathOf(leaves, i, mid, to), rootOf(leaves, from, mid)];
}

// The root those hashes lead to, or null when there are too many or too few
// for this place in a tree of this size (RFC 9162, 2.1.3.2).
function rootFrom(leaf, i, size, path) {
  if (!(Number.isSafeInteger(i) && i >= 0 && i < size)) return null;
  let [fn, sn, r] = [i, size - 1, leaf];
  const half = () => { fn = Math.floor(fn / 2); sn = Math.floor(sn / 2); };
  for (const p of path) {
    if (sn === 0) return null;
    if (fn % 2 || fn === sn) { r = hash(NODE, p, r); while (fn % 2 === 0 && fn) half(); } else r = hash(NODE, r, p);
    half();
  }
  return sn === 0 ? r : null;
}

// ---------------------------------------------------------------- notes

const keyId = (name, kind, role, keys) => hash(name, '\n', KINDS[kind][role], bytes(keys[kind], KINDS[kind].key)).subarray(0, 4);
const seconds = (at) => Math.floor(new Date(at).getTime() / 1000);

// The signature lines of one member under a note, as the one who wrote the
// record (log) or as somebody who saw it (witness, with the time).
function noteLines(role, who, body, at) {
  const name = ORIGIN + who.id;
  const time = Buffer.alloc(role === 'witness' ? 8 : 0);
  if (role === 'witness') time.writeBigUInt64BE(BigInt(seconds(at)));
  const sigs = sign(role === 'witness' ? `cosignature/v1\ntime ${seconds(at)}\n${body}` : body, who.secret);
  return Object.entries(sigs).map(([kind, sig]) => `\u2014 ${name} ${Buffer.concat([keyId(name, kind, role, who.keys), time, Buffer.from(sig, 'base64')]).toString('base64')}\n`).join('');
}

function makeNote(who, leaves) {
  const body = `${ORIGIN}${who.id}\n${leaves.length}\n${rootOf(leaves).toString('base64')}\n`;
  return `${body}\n${noteLines('log', who, body)}`;
}

function readNote(text) {
  const cut = String(text).lastIndexOf('\n\n');
  const m = String(text).slice(0, cut + 1).match(/^atris\.ai\/sentinel\/([0-9a-f]{64})\n(0|[1-9]\d{0,14})\n([A-Za-z0-9+/]{43}=)\n$/);
  if (!m) throw new Error('is not a checkpoint this version can read');
  return { id: m[1], size: Number(m[2]), root: m[3], body: m[0], lines: String(text).slice(cut + 2).split('\n') };
}

// Did this member sign the note? As check(), with the time a witness gave and
// the note with only the lines of this member: anyone can add others to it.
function checkNote(role, note, id, keys) {
  const name = ORIGIN + id;
  const sigs = {};
  const used = {};
  const times = new Set();
  for (const line of note.lines) {
    const m = line.match(/^\u2014 (\S+) ([A-Za-z0-9+/]+=*)$/);
    const blob = m && m[1] === name ? Buffer.from(m[2], 'base64') : null;
    const kind = blob && Object.keys(keys).find((k) => blob.subarray(0, 4).equals(keyId(name, k, role, keys)));
    if (!kind) continue;
    if (role === 'witness' && blob.length > 12) times.add(Number(blob.readBigUInt64BE(4)));
    sigs[kind] = blob.subarray(role === 'witness' ? 12 : 4).toString('base64');
    used[kind] = `${line}\n`;
  }
  const [time] = times;
  if (role === 'witness' && (times.size !== 1 || !(time < 1e11))) return { ok: false, why: 'is not signed the way it must be' };
  const r = check(role === 'witness' ? `cosignature/v1\ntime ${time}\n${note.body}` : note.body, keys, sigs);
  return r.ok ? { ...r, text: `${note.body}\n${Object.values(used).join('')}`, ...(role === 'witness' ? { at: new Date(time * 1000).toISOString() } : {}) } : r;
}

// ---------------------------------------------------------------- safety number

// Thirty digits both people can read out. Someone in the middle who may pick
// keys for both sides looks for two sets that give the same digits, about
// 2^50 tries. That is within reach with a fast hash, so each try is made to
// cost memory and time.
function safetyNumber(a, b) {
  const raw = crypto.scryptSync([a, b].sort().join('\n'), `${ORIGIN}safety/v1`, 30, { N: 2 ** 15, r: 8, p: 1, maxmem: 2 ** 26 });
  return [0, 5, 10, 15, 20, 25].map((i) => String(raw.readUIntBE(i, 5) % 100000).padStart(5, '0')).join(' ');
}

module.exports = { ORIGIN, SECOND, canSecond, makeKeys, idOf, sign, check, makeCard, readCard, cardText, leafOf, rootOf, pathOf, rootFrom, makeNote, readNote, noteLines, checkNote, safetyNumber };
