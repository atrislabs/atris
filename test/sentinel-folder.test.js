'use strict';

// The folder check: what it learned from the blind exams stays learned, it
// never repeats a secret, and it says what it did not read.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const { execFileSync } = require('child_process');
const { checkFolder, RULES, UNREAD } = require('../lib/sentinel-folder');
const bench = require('../lib/sentinel-bench');

const tmp = (t) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-folder-')); t.after(() => fs.rmSync(d, { recursive: true, force: true })); return d; };
function folder(t, files) {
  const dir = path.join(tmp(t), 'papers');
  for (const [f, body] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true }); fs.writeFileSync(path.join(dir, f), body); }
  return dir;
}
// The first bytes of a Windows program.
const EXE = Buffer.concat([Buffer.from('MZ'), Buffer.alloc(58), Buffer.from([64, 0, 0, 0]), Buffer.from('PE\0\0'), Buffer.alloc(200)]);
const check = (dir, more = {}) => checkFolder(dir, { homeDir: path.dirname(dir), ...more });
const found = (r) => r.findings.map((f) => `${f.level} ${f.rule}`);

test('every dangerous file of both blind exams is flagged and no harmless one is', () => {
  const { items } = bench.readItems(path.join(__dirname, '..', 'atris', 'sentinel-bench', 'folder.jsonl'));
  const s = bench.scoreFolder(items, require('../lib/sentinel-folder'));
  assert.deepStrictEqual(s.results.filter((r) => !r.ok).map((r) => `${r.id} ${r.kind} ${r.got} ${r.error}`), []);
  assert.deepStrictEqual([s.dangerous, s.harmless], [110, 110]);
});

test('a finding, its id and the saved answers never hold the secret', (t) => {
  const key = bench.FAKE.github;
  const card = ['4539', '1488', '0343', '6467'].join(' ');
  const files = { 'wifi.txt': 'login: front desk\npassword: Tr0ub4dor-Kestrel\n', 'notes.md': `key ${key}\n`, 'pay.txt': `card ${card}\n` };
  const r = check(folder(t, files));
  assert.deepStrictEqual([...new Set(r.findings.map((f) => f.rule))].sort(), ['card-numbers', 'password', 'secret-key']);
  const out = JSON.stringify(r);
  for (const s of ['Tr0ub4dor', key, card, card.replace(/ /g, '')]) assert.ok(!out.includes(s), 'a secret was repeated');
  // Another computer has another key, so the same secret has another id there.
  const again = check(folder(t, files));
  assert.ok(!again.findings.some((f) => r.findings.some((g) => g.id === f.id)));
});

test('a changed file is read again even when its size and date were put back', (t) => {
  const dir = folder(t, { 'a.txt': 'door code is on the fridge\n', 'b.txt': 'milk\n' });
  const first = check(dir);
  assert.deepStrictEqual(found(first), []);
  const file = path.join(dir, 'a.txt');
  const st = fs.statSync(file);
  fs.writeFileSync(file, 'password: Hx9-mole-tango-4\n');
  fs.utimesSync(file, st.atime, st.mtime);
  assert.strictEqual(fs.statSync(file).size, st.size);
  assert.deepStrictEqual(found(check(dir, { seen: first.seen })), ['danger password']);
  // An answer given by other rules is not reused.
  const old = { ...first.seen, rules: 'other', files: { 'b.txt': { ...first.seen.files['b.txt'], hits: [{ id: 'f-old', rule: 'password' }] } } };
  assert.ok(!check(dir, { seen: old }).findings.some((f) => f.id === 'f-old'));
});

test('what was passed by is counted in words a person can read', (t) => {
  const dir = folder(t, { 'a.txt': 'hello\n', 'node_modules/x/index.js': 'x\n', 'Photos.photoslibrary/db': 'x', 'setup.exe': EXE, 'song.mp3': 'ID3\x03\x00\x00\x00\x00\x00\x21TIT2' });
  fs.symlinkSync('/etc/hosts', path.join(dir, 'link'));
  const r = check(dir);
  assert.strictEqual(r.files, r.read + r.unread.link + r.unread.program + r.unread.media);
  assert.deepStrictEqual([r.unread.skipped, r.unread.bundle, r.unread.link], [1, 1, 1]);
  const app = folder(t, { 'package.json': '{}', '.gitignore': '.env\nnode_modules\n', '.env': 'A=1\n', 'node_modules/x.js': 'x\n' });
  execFileSync('git', ['init', '-q'], { cwd: app });
  const g = check(app);
  assert.deepStrictEqual([g.kind, g.files, g.unread], ['code', 2, { ignored: 2 }]);
  for (const why of [...Object.keys(r.unread), ...Object.keys(g.unread)]) assert.ok(UNREAD[why], `${why} has words`);
});

test('the same problem in many places of one file is told once, with a count', (t) => {
  const r = check(folder(t, { 'wall.txt': Array.from({ length: 400 }, (_, i) => `password: Kestrel-${i}-Tr0ub`).join('\n') }));
  assert.deepStrictEqual(r.findings.map((f) => [f.rule, f.detail, f.line]), [['password', 'in 400 places in this file', 1]]);
});

// One small tar entry: name, type, size, body.
function tar(name, body) {
  const h = Buffer.alloc(512);
  h.write(name, 0);
  h.write(`${body.length.toString(8).padStart(11, '0')}\0`, 124);
  h.write('0', 156);
  h.write('ustar\x0000', 257, 'latin1');
  h.write('        ', 148);
  h.write(`${[...h].reduce((a, b) => a + b, 0).toString(8).padStart(6, '0')}\0 `, 148);
  return Buffer.concat([h, body, Buffer.alloc((512 - (body.length % 512)) % 512), Buffer.alloc(1024)]);
}

test('files packed in other files are opened too', (t) => {
  const secret = Buffer.from('user: ana\npassword: Tr0ub4dor-Kestrel\n');
  const dir = folder(t, {
    'pack.tar': tar('invoice.pdf', EXE),
    'pack.tgz': zlib.gzipSync(tar('login.txt', secret)),
    'login.txt.gz': zlib.gzipSync(secret),
    'clean.tar': tar('readme.txt', Buffer.from('hello\n')),
  });
  const by = Object.fromEntries(check(dir).findings.map((f) => [f.file, f.rule]));
  assert.deepStrictEqual(by, { 'pack.tar': 'program-in-disguise', 'pack.tgz': 'password', 'login.txt.gz': 'password' });
});

test('broken files and files built to be slow do not stop the check', (t) => {
  const slow = { 'a.html': '<div style="', 'b.html': '<div hidden>', 'c.html': '<a href="', 'd.html': '<style>a{', 'e.md': '[a pay link](https://a', 'f.md': '<!--', 'g.txt': '-', 'h.txt': 'login a password is ', 'i.sh': 'fetch(', 'j.eml': '1', 'k.csv': '"', 'l.txt': 'abandon ' };
  const files = Object.fromEntries(Object.entries(slow).map(([f, piece]) => [f, piece.repeat(Math.ceil(400000 / piece.length))]));
  const dir = folder(t, { ...files, 'bomb.gz': zlib.gzipSync(zlib.gzipSync(Buffer.alloc(80 * 1024 * 1024))), 'half.docx': Buffer.from('PK\x03\x04broken', 'latin1'), 'loop.pdf': '%PDF-1.7\n1 0 obj << /Kids [1 0 R] /Parent 1 0 R >>', 'real.txt': 'password: Tr0ub4dor-Kestrel\n' });
  const started = Date.now();
  const r = check(dir);
  const took = Date.now() - started;
  assert.ok(found(r).includes('danger password'));
  // Before these patterns were fixed one such file took minutes.
  assert.ok(took < 30000, `it took ${took} ms`);
  assert.strictEqual(r.unread.damaged, 1);
});

test('every rule says what it is, why it matters and what to do', () => {
  for (const [name, r] of Object.entries(RULES)) for (const k of ['level', 'title', 'why', 'fix']) assert.ok(r[k], `${name} has no ${k}`);
});
