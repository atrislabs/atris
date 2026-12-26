'use strict';

// A network of Sentinels: what one finds the others look for, nobody can fake,
// change or take back a statement unseen, and a warning can not frighten
// anyone about a normal site. Three made-up members, one shared folder.

const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { networkCommand, verifyCommand } = require('../commands/sentinel-network');
const health = require('../lib/sentinel-health');
const net = require('../lib/sentinel-net');
const sign = require('../lib/sentinel-sign');

const print = (s) => crypto.createHash('sha256').update(s).digest('hex');
const BAD = print('a program dressed as an invoice');
const HARM = { id: 'f-1', rule: 'program-in-disguise', level: 'danger', title: 'A program is dressed up as a document', file: 'Private/Invoice for Ana.pdf', sha: BAD };
const seenOf = (files) => ({ files: Object.fromEntries(Object.entries(files).map(([rel, f]) => [rel, { read: 'full', hits: [], sites: [], ...f }])) });

async function world(t) {
  const top = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'atris-net-')));
  t.after(() => fs.rmSync(top, { recursive: true, force: true }));
  const w = { top, shared: path.join(top, 'shared'), now: Date.parse('2026-12-25T07:00:00Z') };
  fs.mkdirSync(w.shared);
  const files = path.join(w.shared, 'atris-sentinel');
  const person = (name, homeDir = path.join(top, name)) => {
    const folder = path.join(homeDir, 'papers');
    fs.mkdirSync(folder, { recursive: true });
    const deps = { homeDir, get now() { w.now += 1000; return new Date(w.now).toISOString(); } };
    const run = async (command, ...argv) => {
      const out = [];
      const [log, err] = [console.log, console.error];
      console.log = (x) => out.push(String(x)); console.error = console.log;
      try { return { code: await command(argv, deps), out: out.join('\n') }; } finally { console.log = log; console.error = err; }
    };
    const me = { deps, run, folder, sync: () => net.sync(deps), network: (...a) => run(networkCommand, ...a), files: () => { const { id } = net.netState(deps).me; return { id, card: path.join(files, 'members', `${id}.json`), record: path.join(files, 'records', `${id}.jsonl`), note: path.join(files, 'records', `${id}.note`), witness: path.join(files, 'witness', `${id}.json`) }; } };
    // One check of the folder as lib/sentinel-health.js saves it.
    me.check = async (findings, seen = seenOf({})) => {
      const { project } = health.addProject(folder, deps);
      const r = net.checkWarned(project, seen, findings, deps);
      health.writeJson(path.join(health.base(deps), 'health', `${project.id}.json`), { checked_at: deps.now, areas: [{ id: 'files', name: 'Files', state: 'checked' }, ...(r ? [r.area] : [])], findings: [...findings, ...(r ? r.findings : [])] });
      return { project, r, st: await net.sync(deps) };
    };
    return me;
  };
  const reads = (a, b) => net.netState(a.deps).members.find((m) => m.id === b.files().id).safety;
  const believe = (a, b) => a.network('trust', b.files().id.slice(0, 12), '--number', reads(b, a));
  Object.assign(w, { files, person, reads, believe, sam: person('sam'), dad: person('dad'), till: person('till') });
  await w.sam.network('start', w.shared, '--name', 'Sam');
  await w.dad.network('join', w.shared, '--name', 'Dad');
  await w.till.network('join', w.shared, '--name', 'Shop till');
  for (const p of [w.sam, w.dad, w.till]) await p.sync();
  return w;
}

test('what one member finds the others look for, with who said it and never what it was called', async (t) => {
  const w = await world(t);
  const { sam, dad, till } = w;
  await sam.check([HARM]);
  // Somebody who was not confirmed is listed, and nothing is looked for.
  const mail = seenOf({ 'mail/pack.zip': { sha: print('zip'), inner: [print('x'), BAD] }, 'notes.txt': { sha: print('notes') } });
  assert.strictEqual((await dad.check([], mail)).r.area.state, 'unchecked');
  assert.deepStrictEqual([net.netState(dad.deps).warnings, net.netState(dad.deps).members.map((m) => m.state)], [[], ['unconfirmed', 'unconfirmed']]);
  // The number is compared, never waved through.
  assert.strictEqual((await dad.network('trust', 'Sam', '--number', '11111 22222 33333 44444 55555 66666')).code, 1);
  assert.ok(!net.netState(dad.deps).members.some((m) => m.confirmed));
  assert.strictEqual(w.reads(sam, dad), w.reads(dad, sam));
  dad.deps.ask = async () => w.reads(sam, dad);
  assert.strictEqual((await dad.network('trust', 'sam')).code, 0);
  // One member is worth a look, two are not left lying around.
  const first = await dad.check([], mail);
  assert.deepStrictEqual(first.r.findings.map((f) => [f.level, f.title, f.file, f.detail]), [['look', 'Sam warned about a file inside this one', 'mail/pack.zip', 'inside it: a program is dressed up as a document']]);
  // The rest of a zip may be the only copy of something.
  assert.match(first.r.findings[0].fix, /The rest may be fine, so do not delete all of it\.$/);
  const known = (sha, inside) => net.checkWarned({}, mail, [{ ...HARM, file: 'mail/pack.zip', sha, inside }], dad.deps).findings[0];
  assert.deepStrictEqual([known(BAD, 'a.pdf').level, known(BAD, 'a.pdf').inside, known(BAD, 'a.pdf').fix], ['danger', 'a.pdf', 'Do not open a.pdf in it. Delete only that file and keep the rest.']);
  assert.strictEqual(known(print('x'), 'b.pdf').level, 'look', 'the rules here saw another file in the zip');
  assert.strictEqual(first.r.area.say, 'compared 2 files with 1 warning from Sam');
  assert.deepStrictEqual(net.netState(dad.deps).warnings.map((x) => [x.from, x.here]), [['Sam', [{ project: 'papers', file: 'mail/pack.zip' }]]]);
  const same = seenOf({ 'scan.pdf': { sha: BAD } });
  assert.strictEqual(net.checkWarned({}, same, [{ ...HARM, file: 'scan.pdf' }], dad.deps).findings[0].level, 'danger', 'the rules here flag it too');
  for (const other of [{ rule: 'password' }, { level: 'look' }]) assert.strictEqual(net.checkWarned({}, same, [{ ...HARM, file: 'scan.pdf', ...other }], dad.deps).findings[0].level, 'look', 'the rules here do not call it harmful');
  await till.check([{ ...HARM, file: 'till.pdf' }]);
  await dad.sync();
  await w.believe(dad, till);
  const both = net.checkWarned({}, same, [], dad.deps).findings[0];
  assert.deepStrictEqual([both.level, both.title], ['danger', 'Sam and Shop till warned about this file']);
  const copies = net.checkWarned({}, seenOf(Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`${i}.pdf`, { sha: BAD }]))), [], dad.deps).findings;
  assert.deepStrictEqual(copies.map((f) => f.detail), ['a program is dressed up as a document, in 40 files']);
  // A person who says it is fine takes the warning back, and that stays to be
  // read. A letter with a bad link in it is told by the site alone.
  // A short name like "anna" can also occur in an unrelated Base64 field.
  // Include a hyphen in the private marker and still scan every shared byte.
  const privateName = 'an-na';
  const { project } = await sam.check([HARM, { ...HARM, id: 'f-2', rule: 'link-goes-elsewhere', sha: print('letter'), site: privateName + '-jones.clinic.example.com' }]);
  health.markFine(project.id, HARM.id, true, sam.deps);
  await sam.sync();
  await dad.sync();
  assert.match(net.netState(dad.deps).warnings.find((x) => x.from === 'Sam' && x.sha256).say, /A program is dressed up as a document\. Sam took this back/);
  assert.strictEqual(net.checkWarned({}, same, [], dad.deps).findings[0].level, 'look');
  // Nothing private is in the shared folder, and nothing is open at home.
  const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]));
  const told = walk(w.shared).map((f) => fs.readFileSync(f, 'utf8')).join();
  const sites = [...told.matchAll(/"site"\s*:\s*"([^"]+)"/g)].map(m => m[1]);
  assert.deepStrictEqual([...new Set(sites)], ['example.com']);
  for (const secret of ['Invoice', 'Private', 'papers', w.top, 'PRIVATE', 'pack.zip', privateName, 'jones.clinic', print('letter')]) assert.ok(!told.includes(secret), `the shared folder tells: ${secret}`);
  for (const f of walk(path.join(sam.deps.homeDir, '.atris', 'sentinel', 'network'))) assert.strictEqual(fs.statSync(f).mode & 0o077, 0, `${f} is open to others`);
});

test('one person with two keys is one voice, and no name gets into a line for the terminal', async (t) => {
  const w = await world(t);
  const { sam, dad } = w;
  for (let i = 0; i < 2; i += 1) {
    await sam.check([HARM]);
    await dad.sync();
    await w.believe(dad, sam);
    if (!i) { await sam.network('leave'); await sam.network('join', w.shared, '--name', 'Sam'); }
  }
  assert.deepStrictEqual(net.checkWarned({}, seenOf({ x: { sha: BAD } }), [], dad.deps).findings.map((f) => [f.level, f.title]), [['look', 'Sam warned about this file']]);
  // Whoever joins may choose the name, also the first signs of another key.
  for (const name of ['$(id)', sam.files().id.slice(0, 12)]) stranger(w, name);
  const { out } = await dad.network();
  assert.match(out, /The files of Sam are gone from the shared folder/);
  for (const [, word] of out.matchAll(/network trust (.*)/g)) assert.match(word, /^[0-9a-f]{12}(?: --stop)?$/);
  assert.strictEqual((await w.believe(dad, sam)).code, 0);
});

test('a warning about a normal site is one line that is worth a look, whoever sends it', async (t) => {
  const w = await world(t);
  const { sam, dad, till } = w;
  const site = (host) => ({ id: `f-${host}`, rule: 'link-goes-elsewhere', level: 'danger', title: 'x', file: 'a.html', site: host });
  for (const p of [sam, till]) await p.check([site('google.com'), site('co.uk')]);
  await dad.sync();
  for (const p of [sam, till]) await w.believe(dad, p);
  const seen = seenOf(Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`${i}.html`, { sha: print(String(i)), sites: ['docs.google.com', 'shop.co.uk', 'notgoogle.com'] }])));
  const { findings } = net.checkWarned({}, seen, [{ rule: 'fake-login-page', level: 'danger', file: '0.html' }], dad.deps);
  assert.deepStrictEqual(findings.map((f) => [f.level, f.title, f.detail]), [['look', 'Sam and Shop till warned about a site that files here link to', 'google.com, in 40 files']]);
});

// Each one changes the shared folder the way an attacker with access to it
// could. what Dad is told must fit, and Sam's warning must still count.
const edit = (file, how) => fs.writeFileSync(file, how(fs.readFileSync(file, 'utf8')));
const json = (file, how) => edit(file, (s) => { const o = JSON.parse(s); how(o); return JSON.stringify(o); });
// A new member with the usual key, and with a second one that did not sign.
function stranger(w, name, more = {}) {
  const { keys: { ed25519 }, secret } = sign.makeKeys();
  const keys = { ed25519 };
  const card = sign.makeCard(name, { ...keys, ...more }, { ed25519: secret.ed25519 }, new Date(w.now).toISOString());
  fs.writeFileSync(path.join(w.files, 'members', `${card.id}.json`), JSON.stringify(card));
  return card;
}
const junk = (n) => crypto.randomBytes(n).toString('base64');
const ATTACKS = {
  'a changed statement': [(w, s) => edit(s.record, (x) => x.replace(BAD, print('other'))), /What Sam said was changed after it was signed/],
  'two lines swapped': [(w, s) => edit(s.record, (x) => `${x.trim().split('\n').reverse().join('\n')}\n`), /What Sam said was changed after it was signed/],
  'sixty million empty lines after the signed ones': [(w, s) => fs.appendFileSync(s.record, Buffer.alloc(60e6, 10)), /^$/],
  'what Sam saw of the others taken out': [(w, s) => fs.rmSync(s.witness), /What Sam saw of the others is not in the shared folder.*can go unnoticed/],
  'an old copy of what Sam saw put back': [(w, s) => fs.copyFileSync(path.join(w.old, 'witness', path.basename(s.witness)), s.witness), /What Sam saw of the others is older than what it said itself/],
  'forty cards that nobody knows': [(w) => { for (let i = 0; i < 40; i += 1) fs.writeFileSync(path.join(w.files, 'members', `${print(String(i))}.json`), '{}'); }, /Not every member card was read: the shared folder has 11 more, and 30 members wait/],
  'the last line dropped': [(w, s) => edit(s.record, (x) => `${x.trim().split('\n').slice(0, -1).join('\n')}\n`), /not complete: 1 signed line of 3 is missing/],
  'everything Sam said removed': [(w, s) => { fs.rmSync(s.record); fs.rmSync(s.note); }, /What Sam said is gone from the shared folder/],
  'an old copy of the whole folder put back': [(w) => { fs.rmSync(w.files, { recursive: true }); fs.cpSync(w.old, w.files, { recursive: true }); }, /What this Sentinel wrote in the shared folder was changed, removed or replaced by an old copy[^]*An old copy of what Sam said is in the shared folder: 1 line, and this Sentinel already saw 3/],
  'a signature moved from a witness line to a checkpoint': [(w, s) => {
    const own = JSON.parse(fs.readFileSync(s.witness, 'utf8')).saw[0].split('\n\n')[1].trim().split('\n').map((l) => l.split(' ')[2]);
    const [log, seen] = [own[0], own[own.length / 2]].map((b) => Buffer.from(b, 'base64'));
    edit(s.note, (x) => x.replace(own[0], Buffer.concat([log.subarray(0, 4), seen.subarray(12)]).toString('base64')));
  }, /What Sam said was changed after it was signed, or somebody else signed it/],
  'a card with the id of Sam and other keys': [(w, s) => { const { keys, secret } = sign.makeKeys(); fs.writeFileSync(s.card, JSON.stringify({ ...sign.makeCard('Sam', keys, secret, '2026-12-25'), id: s.id })); }, /The member card of Sam in the shared folder .* uses the id of somebody else/],
  'a card under the name of another': [(w, s) => { fs.copyFileSync(path.join(w.files, 'members', `${stranger(w, 'Eve').id}.json`), s.card); }, /has the name of one member and the id of another/],
  'the quantum-safe signature taken away': [(w) => stranger(w, 'Eve', { 'ml-dsa-65': junk(1952) }), /A member card in the shared folder .* has only one of its two signatures, so somebody took the quantum-safe one away/],
  'a link to a file of this computer': [(w, s) => { fs.rmSync(s.card); fs.symlinkSync(path.join(w.dad.deps.homeDir, '.atris', 'sentinel', 'network', 'key.json'), s.card); }, /is a link to another place/],
  'a link in place of a folder': [(w) => { fs.renameSync(path.join(w.files, 'members'), path.join(w.top, 'away')); fs.symlinkSync(path.join(w.top, 'away'), path.join(w.files, 'members')); }, /"members" in the shared folder is a link or a file/],
  'a file too big to read': [(w, s) => fs.truncateSync(s.record, 65 * 1024 * 1024), /What Sam said is far too big/],
  'a file that is not what it should be': [(w, s) => { fs.writeFileSync(s.note, '['.repeat(100000)); fs.writeFileSync(s.witness, 'null'); fs.writeFileSync(s.card, '['.repeat(100000)); }, /can not be read[^]*What Sam saw of the others can not be read/],
  'a name with signs that do not show': [(w) => stranger(w, 'Mom\u202e\u0007\u001b[2J'), /holds signs that do not show, or is very long\. It is shown as "Mom \[2J"/],
  'a name that looks like another': [(w) => stranger(w, 'S\u0430rn'), /names that look the same: "Sam" and "S\u0430rn"/],
  'the shared folder gone': [(w) => fs.renameSync(w.shared, `${w.shared}-off`), /The shared folder is not there: .*Nothing was sent or read this time/],
  'a private key others can read': [(w) => fs.chmodSync(path.join(w.dad.deps.homeDir, '.atris', 'sentinel', 'network', 'key.json'), 0o644), /The file with the key this Sentinel signs with was open to other people who use this computer/],
};
test('an attack on the shared folder ends in a plain sentence and never takes a warning away', async (t) => {
  // Each takes under a second. The one with sixty million lines took forty.
  for (const [name, [attack, said]] of Object.entries(ATTACKS)) await t.test(name, { timeout: 20000 }, async (tt) => {
    const w = await world(tt);
    fs.cpSync(w.files, w.old = path.join(w.top, 'old'), { recursive: true });
    await w.sam.check([HARM]);
    await w.dad.sync();
    await w.believe(w.dad, w.sam);
    assert.deepStrictEqual(net.netState(w.dad.deps).problems, []);
    attack(w, w.sam.files());
    const st = await w.dad.sync();
    assert.match(st.problems.join('\n'), said);
    for (const p of st.problems) assert.match(p, /^[A-Z"].*[."]$/s, 'a whole sentence');
    assert.strictEqual(net.checkWarned({}, seenOf({ x: { sha: BAD } }), [], w.dad.deps).findings.length, 1, 'the warning still counts');
    assert.ok(!st.members.some((m) => m.name !== 'Sam' && m.confirmed));
    assert.notStrictEqual((await w.dad.network()).code, 2);
    assert.strictEqual(fs.statSync(path.join(w.dad.deps.homeDir, '.atris', 'sentinel', 'network', 'key.json')).mode & 0o077, 0);
  });
});

test('a member who tells two people two different stories is caught, and one who is silent is shown', async (t) => {
  const w = await world(t);
  const { sam, dad, till } = w;
  await w.believe(dad, sam);
  await w.believe(dad, till);
  await w.believe(till, sam);
  await w.believe(sam, till);
  // The same key on a second computer, and a second folder that only the till sees.
  const twin = w.person('twin');
  fs.cpSync(path.join(sam.deps.homeDir, '.atris'), path.join(twin.deps.homeDir, '.atris'), { recursive: true });
  fs.cpSync(w.files, path.join(w.top, 'two'), { recursive: true });
  await sam.check([HARM]);
  await dad.sync();
  assert.deepStrictEqual(net.netState(dad.deps).problems, []);
  fs.renameSync(w.files, path.join(w.top, 'one'));
  fs.renameSync(path.join(w.top, 'two'), w.files);
  await twin.check([{ ...HARM, sha: print('another story') }]);
  await till.sync();
  const saw = fs.readFileSync(till.files().witness);
  fs.rmSync(w.files, { recursive: true });
  fs.renameSync(path.join(w.top, 'one'), w.files);
  fs.writeFileSync(till.files().witness, saw);
  const caught = await dad.sync();
  assert.match(caught.problems.join('\n'), /Sam told two different stories, both signed with the key of Sam: one to Shop till and another one here/);
  assert.strictEqual(caught.members.find((m) => m.name === 'Sam').state, 'broken');
  assert.match((await till.sync()).problems.join('\n'), /Sam told two different stories.*: what is in the shared folder now is not what it said before/);
  assert.match((await sam.sync()).problems.join('\n'), /Somebody else signs with the key of this Sentinel/);
  // They talked and compared the number again: what was seen before that is settled.
  assert.strictEqual((await w.believe(dad, sam)).code, 0);
  assert.strictEqual(net.netState(dad.deps).members.find((m) => m.name === 'Sam').state, 'needs');
  // Silence is measured by what a member says about its own checks, and without
  // a timer by the week after which a check counts as old.
  const seen = () => net.netState(dad.deps).members.find((m) => m.name === 'Shop till');
  await till.check([]);
  await dad.sync();
  w.now += 7 * 86400000;
  assert.strictEqual(seen().state, 'good');
  w.now += 2 * 86400000;
  assert.strictEqual(seen().state, 'silent');
  health.writeJson(path.join(health.base(till.deps), 'projects.json'), { ...health.readProjects(till.deps), every: 'day' });
  await till.check([]);
  // A clock that once ran a year ahead neither makes it look alive for a year
  // nor hides the next time it checks in.
  w.now += 400 * 86400000;
  await till.sync();
  w.now -= 400 * 86400000;
  await dad.sync();
  w.now += 3 * 86400000;
  assert.match(seen().say, /^Not heard from since (?:Saturday|Sunday|Monday)\.$/);
  await till.check([]);
  await dad.sync();
  assert.strictEqual(seen().state, 'good');
  // A round that was cut off is told, not hidden behind the last good one.
  json(path.join(dad.deps.homeDir, '.atris', 'sentinel', 'network', 'state.json'), (s) => { s.began = new Date(w.now - 120000).toISOString(); });
  assert.match(net.netState(dad.deps).problems[0], /^This Sentinel began to read the shared folder .* and did not finish/);
  // One who left is remembered until the person says so.
  assert.strictEqual((await till.network('leave')).code, 0);
  assert.strictEqual(net.netState(till.deps), null);
  assert.match((await dad.sync()).problems.join('\n'), /The files of Shop till are gone from the shared folder.*trust [0-9a-f]{12} --stop$/m);
  await dad.network('trust', 'Shop till', '--stop');
  assert.deepStrictEqual(net.netState(dad.deps).members.map((m) => m.name), ['Sam']);
  // With nobody left to listen to, an earlier match does not stay on the list.
  await dad.network('trust', 'Sam', '--stop');
  assert.strictEqual(net.checkWarned({}, { files: {} }, [], dad.deps).sawIn?.('a.pdf'), true);
});

test('a card can be checked by anyone without the folder, and any change to it shows', async (t) => {
  const w = await world(t);
  const { sam, dad, till } = w;
  await sam.check([HARM]);
  const file = path.join(w.top, 'card.json');
  await sam.network('card', file);
  assert.match((await dad.run(verifyCommand, file)).out, /It carries no signature of anybody else who saw it\./);
  await w.believe(sam, dad);
  await w.believe(dad, sam);
  assert.strictEqual((await sam.network('card', file)).code, 0);
  fs.rmSync(w.shared, { recursive: true });
  const nobody = w.person('nobody');
  const ok = await nobody.run(verifyCommand, file);
  assert.strictEqual(ok.code, 0);
  for (const words of ['"Sam" said on 25 December 2026', '1 thing to fix now, in 1 of 1 folder', '1 other signed that they saw it: "Dad"', 'Not proven: that this key belongs to Sam', 'Not proven: that the computer is safe']) assert.ok(ok.out.includes(words), `says: ${words}`);
  assert.strictEqual(ok.out.includes('Proven twice'), sign.canSecond());
  const card = fs.readFileSync(file, 'utf8');
  const other = JSON.parse(fs.readFileSync(path.join(till.deps.homeDir, '.atris', 'sentinel', 'network', 'state.json'), 'utf8')).me;
  const changes = {
    statement: (c) => { c.statement = c.statement.replace('"needs":1', '"needs":0'); }, name: (c) => { c.member.name = 'Dad'; }, member: (c) => { c.member = other; }, size: (c) => { c.checkpoint = c.checkpoint.replace(/\n(\d)\n/, (_, n) => `\n${Number(n) + 1}\n`); },
    place: (c) => { c.index = 0; }, proof: (c) => { c.proof.pop(); }, 'signature of the member': (c) => { delete c.member.sigs.ed25519; }, 'what a witness saw': (c) => { c.witnesses[0].proof = [junk(32)]; }, 'who a witness is': (c) => { c.witnesses[0].member = other; }, 'a member as its own witness': (c) => { c.witnesses[0].member = c.member; },
  };
  for (const [what, change] of Object.entries(changes)) {
    const c = JSON.parse(card);
    change(c);
    fs.writeFileSync(file, JSON.stringify(c));
    const r = await nobody.run(verifyCommand, file);
    assert.deepStrictEqual([what, r.code, /This card is not right/.test(r.out)], [what, 1, true]);
  }
  // Anyone can sign as a witness and call himself Dad. Only the key tells.
  const [c, k] = [JSON.parse(card), sign.makeKeys()];
  const fake = sign.makeCard('Dad', k.keys, k.secret, '2026-12-25');
  c.witnesses = [{ member: fake, checkpoint: c.checkpoint + sign.noteLines('witness', { ...fake, secret: k.secret }, sign.readNote(c.checkpoint).body, '2026-12-25T07:00:00Z'), proof: c.proof }];
  fs.writeFileSync(file, JSON.stringify(c));
  assert.match((await sam.run(verifyCommand, file)).out, /1 other signed that they saw it: "Dad".*You have not confirmed who that is[^]*Careful: the "Dad" in this card is not the "Dad" you know/);
});

// Fixed values. The roots are the ones Certificate Transparency tests with. Go
// (x/mod note and tlog, crypto/mldsa, and torchwood for the witness line) took
// this note and made the second id from the same seeds.
test('the tree, the note, the witness line and the ids are the published formats', () => {
  const leaves = ['', '00', '10', '2021', '3031', '40414243', '5051525354555657', '606162636465666768696a6b6c6d6e6f'].map((h) => sign.leafOf(Buffer.from(h, 'hex')));
  assert.deepStrictEqual([1, 2, 7, 8].map((n) => sign.rootOf(leaves, 0, n).toString('hex')), ['6e340b9cffb37a989ca544e6bb780a2c78901d3fb33738768511a30617afa01d', 'fac54203e7cc696cf0dfcb42c92a1d9dbaf70ad9e621f4bd8d98662f00e3c125', 'ddb89be403809e325750d3d263cd78929c2942b7942a34b77e122c9594a74c8c', '5dc9da79a70659a9ad559cb701ded9a2ab9d823aad2f4960cfe370eff4604328']);
  const from = { ed25519: '302e020100300506032b657004220420', 'ml-dsa-65': '3034020100300b060960864801650304031204228020' };
  const who = (seeds) => {
    const secret = Object.fromEntries(Object.entries(seeds).map(([k, b]) => [k, crypto.createPrivateKey({ key: Buffer.concat([Buffer.from(from[k], 'hex'), Buffer.alloc(32, b)]), format: 'der', type: 'pkcs8' }).export({ format: 'pem', type: 'pkcs8' })]));
    const keys = Object.fromEntries(Object.entries(secret).map(([k, pem]) => [k, crypto.createPublicKey(pem).export({ format: 'der', type: 'spki' }).subarray(k === 'ed25519' ? -32 : -1952).toString('base64')]));
    return { id: sign.idOf(keys), keys, secret };
  };
  const [one, two] = [who({ ed25519: 1 }), who({ ed25519: 3 })];
  const lines = Array.from({ length: 13 }, (_, i) => `{"at":"2026-12-25T07:00:${String(i).padStart(2, '0')}.000Z","kind":"card","n":${i}}`);
  const note = sign.makeNote(one, lines.map((l) => sign.leafOf(l)));
  assert.strictEqual(note + sign.noteLines('witness', two, sign.readNote(note).body, '2026-12-25T07:00:00.000Z'), `atris.ai/sentinel/718792be50640863b031459671e2c375b72a3cb83cf42d651b0e44a597300ed4
13
ncSZiWA5isCHAwYmyEAltxzGo1wZ0h+5f0PToyguPiY=

\u2014 atris.ai/sentinel/718792be50640863b031459671e2c375b72a3cb83cf42d651b0e44a597300ed4 iIsSBvJ9X1/6IFY2FxjCjT4wuE8IilmLkMnGQ8DCA8X0pFS7HAhOMnvhvMKFGfs5Y6Zy6CCZ9g03giyVnJhxewAQtAw=
\u2014 atris.ai/sentinel/f533014305c7a5f83f008924321cde299e2530b57b6413648cb63b4ec2a98270 bTLf3wAAAABrLhRwCK7g4Ad+hSuv1mSZVKaYIh9V2VY1PqqaA0hbonPrrve5IYJqmB5qthL9McMa55bs6LQ+AXZs/lghyZ22i4/ADw==
`);
  // A second signature counts as checked only where this Node could check it.
  const fake = { ...one.keys, 'ml-dsa-65': junk(1952) };
  const r = sign.check('x', fake, { ...sign.sign('x', one.secret), 'ml-dsa-65': junk(3309) });
  assert.deepStrictEqual([r.ok, r.second], sign.canSecond() ? [false, undefined] : [true, 'unchecked']);
  if (sign.canSecond()) assert.strictEqual(who({ ed25519: 5, 'ml-dsa-65': 6 }).id, '5c29946fd6a089f7050bb680cbb8eebac2d7121991c76c04a2819632f2b6ad3a');
});
