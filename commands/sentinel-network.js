'use strict';

// Sentinels that warn each other, and one command to check what one said.
//
//   atris sentinel network                       how everyone is doing
//   atris sentinel network start|join <folder>   begin in a folder you share
//   atris sentinel network trust <name>          compare a number by phone
//   atris sentinel network card <file>           a signed card to hand to anyone
//   atris sentinel network leave
//   atris sentinel verify <file>                 check such a card
//
// What it does and why is in lib/sentinel-net.js.

const fs = require('fs');
const path = require('path');
const net = require('../lib/sentinel-net');
const { one } = require('../lib/sentinel-health');
const { cleanName } = require('../lib/sentinel-folder-text');

const HELP = `
  atris sentinel network                       how everyone is doing

  Sentinels of people who trust each other warn each other. when one finds
  something harmful, the others look for the same thing at their next check.
  it uses a folder you already share: Drive, Dropbox, a git repo or a stick.

    atris sentinel network start <folder> --name Sam     start one there
    atris sentinel network join <folder> --name Dad      on every other computer
    atris sentinel network trust Dad                     compare the number by phone
    atris sentinel network trust Dad --stop              no longer listen to Dad
    atris sentinel network card <file>                   a signed card about this
                                                         computer, for anyone
    atris sentinel network leave                         leave and forget it all

  the others see how many of your folders need something, the fingerprints of
  harmful files and the names of harmful sites. never a file name, a folder
  name or anything else from inside a file.
  add --json for a program or an AI.
`;
const VERIFY = `
  atris sentinel verify <file>                 check the card of a Sentinel

  says who signed it, whether anything in it was changed, who else saw it, and
  what it does not prove. works without the shared folder and without a network.
  add --json for a program or an AI.
`;

function parse(argv) {
  const o = { words: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const [flag, given] = argv[i].split(/=(.*)/s);
    if (!flag.startsWith('-')) o.words.push(argv[i]);
    else if (flag === '--name' || flag === '--number') { o[flag.slice(2)] = given !== undefined ? given : argv[i += 1]; if (o[flag.slice(2)] === undefined) throw new Error(`${flag} needs a value`); } else if (['--json', '--stop'].includes(flag) && given === undefined) o[flag.slice(2)] = true;
    else throw new Error(`unknown flag: ${argv[i]}`);
  }
  return o;
}

const SHOWN = 20; // warnings in the terminal. all of them are in the dashboard

function render(st, now = new Date()) {
  const L = ['', `  your network: ${one(st.members.length + 1, 'Sentinel')} in ${st.folder}`, ''];
  L.push(`  ${st.me.name} (this computer)`);
  L.push(`    you told the others about ${one(st.me.warned, 'harmful thing')}.`, `    your key: ${st.me.id ? net.group(st.me.id) : 'none'}`, '');
  for (const m of st.members) {
    L.push(`  ${m.name}`, `    ${m.say}`);
    if (m.confirmed) { if (m.seen_at && m.state !== 'silent') L.push(`    last checked in ${net.when(m.seen_at, now)}.`); } else L.push(`    call them. read them this number, and ask for theirs: ${m.safety}`, `    then type what they read: atris sentinel network trust ${m.id.slice(0, 12)}`);
    L.push('');
  }
  if (!st.members.length) L.push('  nobody else is here yet. on another computer: atris sentinel network join <the same folder>', '');
  if (st.warnings.length) L.push('  warnings from others:');
  for (const w of st.warnings.slice(0, SHOWN)) {
    L.push(`    ${net.when(w.at, now)}, ${w.from}: ${w.say}`);
    if (!w.withdrawn) L.push(`      ${w.here === null ? 'this computer looks for it at its next check.' : w.here.length ? `it is on this computer too: ${w.here.map((h) => cleanName(`${h.file} in ${h.project}`)).join(', ')}` : w.part ? 'it was not found here, but not every file could be opened and compared.' : 'it is not in the folders Sentinel looks after here.'}`);
  }
  if (st.warnings.length > SHOWN) L.push(`    and ${st.warnings.length - SHOWN} older ones. all of them: atris sentinel dashboard`);
  if (st.warnings.length) L.push('');
  if (st.problems.length) L.push('  look at this:', ...st.problems.map((p) => `    ${p}`), '');
  const loose = st.members.filter((m) => m.second === 'unchecked').map((m) => m.name);
  if (loose.length) L.push(`  not checked: the second, quantum-safe signature of ${loose.join(', ')}. it is there, but the Node on this`, `  computer (${process.version}) can not check it. Node 24.6 or newer can. the first signature is right.`, '');
  return L.join('\n');
}

const ask = (question) => new Promise((done) => {
  const rl = require('readline').createInterface({ input: process.stdin, output: process.stdout });
  rl.on('close', () => done(''));
  rl.question(question, (answer) => { done(answer); rl.close(); });
});

async function trustCommand(o, deps) {
  const word = o.words[1];
  if (!word) throw new Error('say who: atris sentinel network trust <name>');
  await net.sync(deps);
  const { exact, near } = net.find(word, deps);
  if (exact.length !== 1) {
    const some = exact.length ? exact : near;
    if (!some.length) throw new Error(`nobody in your network is called ${word}. see who is there: atris sentinel network`);
    throw new Error(`${exact.length ? 'more than one member is called that' : 'nobody is called exactly that, and this one only looks like it'}. use the first signs of the key instead:\n${some.map((m) => `    atris sentinel network trust ${m.id.slice(0, 12)}   ${m.name}${m.confirmed ? ', confirmed' : ''}`).join('\n')}`);
  }
  const [who] = exact;
  if (o.stop) { await net.distrust(who.id, deps); await net.sync(deps); console.log(`  ${who.name} is no longer confirmed. nothing from ${who.name} is used until you compare the number again.`); return 0; }
  let { number } = o;
  if (number === undefined && !deps.ask && !process.stdin.isTTY) throw new Error(`call ${who.name}, ask for the number on their screen, and add it: --number "12345 ..."`);
  if (number === undefined) {
    console.log(`\n  call ${who.name}. ask them to open: atris sentinel network\n  and to read you the thirty digits that stand under your name there.\n  type what you hear, not what is on your own screen.\n`);
    number = await (deps.ask || ask)('  the number they read out: ');
  }
  if (!await net.trust(who.id, number, deps)) {
    console.error(`  that is not the same number. ${who.name} is not confirmed and nothing changed.\n  try once more in case of a typing slip. if it differs again, somebody may be\n  pretending to be ${who.name}, so do not believe what comes from there.`);
    return 1;
  }
  await net.sync(deps);
  if (o.json) console.log(JSON.stringify(net.netState(deps), null, 2));
  else console.log(`  it is the same number. ${who.name} is confirmed, and this computer now looks for what ${who.name} warns about.\n  now read yours out, so ${who.name} can confirm you too: ${who.safety}`);
  return 0;
}

const COMMANDS = {
  async start(o, deps) {
    if (!o.words[1]) throw new Error(`say which folder you share: atris sentinel network ${o.words[0]} <folder>`);
    const r = net.join(o.words[1], { name: o.name, start: o.words[0] === 'start' }, deps);
    const st = await net.sync(deps);
    if (o.json) { console.log(JSON.stringify(st, null, 2)); return 0; }
    console.log(render(st));
    console.log(r.joined ? `  this computer is in the network now, as ${st.me.name}.` : `  the network is started, and this computer is in it as ${st.me.name}. on every other computer:\n    atris sentinel network join <the same folder> --name <name>`);
    console.log('  nobody is believed until you have compared a number with them by phone.\n');
    return 0;
  },
  trust: trustCommand,
  async card(o, deps) {
    if (!o.words[1]) throw new Error('say where to write it: atris sentinel network card <file>');
    if (!await net.sync(deps)) throw new Error('this Sentinel is not in a network. start one with: atris sentinel network start <shared folder>');
    const file = path.resolve(o.words[1]);
    const text = `${JSON.stringify(net.makeCard(deps), null, 1)}\n`;
    // An older card may be replaced. Any other file is somebody's work.
    if (fs.existsSync(file) && !net.verifyFile(file, deps).ok) throw new Error(`${file} is there already and is not a card. give another name`);
    fs.writeFileSync(file, text);
    const r = net.verifyFile(file, deps);
    if (o.json) console.log(JSON.stringify({ file, ...r }, null, 2));
    else console.log([`  wrote ${file}`, ...r.say.slice(0, 1).map((l) => `  ${l}`), '  anyone can check it, also without a network: atris sentinel verify <file>'].join('\n'));
    return 0;
  },
  async leave(o, deps) {
    if (!net.netState(deps)) throw new Error('this Sentinel is not in a network');
    const { left } = await net.leave(deps);
    if (o.json) console.log(JSON.stringify({ left }, null, 2));
    else console.log(['  this Sentinel left the network. its key and the numbers you compared are forgotten.', ...(!left ? ['  its notes were damaged, so it could not find its files in the shared folder. they are still there.'] : left.length ? ['  the shared folder could not be reached, so these files are still in it:', ...left.map((f) => `    ${f}`)] : ['  its files are gone from the shared folder. the others keep what they already heard.'])].join('\n'));
    return 0;
  },
};
COMMANDS.join = COMMANDS.start;

async function networkCommand(argv = [], deps = {}) {
  if (argv.includes('--help') || argv.includes('-h')) { console.log(HELP); return 0; }
  try {
    const o = parse(argv);
    const [word] = o.words;
    if (word) { if (!Object.hasOwn(COMMANDS, word)) throw new Error(`there is no "network ${word}". see: atris sentinel network --help`); return await COMMANDS[word](o, deps); }
    const st = await net.sync(deps);
    if (o.json) console.log(JSON.stringify(st, null, 2));
    else console.log(st ? render(st) : '\n  this Sentinel is not in a network yet. a network is a few people who trust\n  each other. when one finds something harmful, the others look for it too.\n\n  start one in a folder you share: atris sentinel network start <folder> --name Sam\n');
    return st && st.problems.length ? 1 : 0;
  } catch (e) { console.error(`  ${e.message}`); return 2; }
}

function verifyCommand(argv = [], deps = {}) {
  if (argv.includes('--help') || argv.includes('-h')) { console.log(VERIFY); return 0; }
  try {
    const o = parse(argv);
    if (!o.words[0]) throw new Error('say which file: atris sentinel verify <file>');
    const r = net.verifyFile(path.resolve(o.words[0]), deps);
    if (o.json) console.log(JSON.stringify(r, null, 2)); else console.log(['', ...r.say.map((l) => `  ${l}`), ''].join('\n'));
    return r.ok ? 0 : 1;
  } catch (e) { console.error(`  ${e.message}`); return 2; }
}

module.exports = { networkCommand, verifyCommand };
