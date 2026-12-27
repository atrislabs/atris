'use strict';

// atris sentinel ai: which AIs give Sentinel a second look. What they do and
// why nobody has to take their word is in lib/sentinel-ai.js.

const fs = require('fs');
const os = require('os');
const path = require('path');
const ai = require('../lib/sentinel-ai');
const cloud = require('../lib/sentinel-cloud');
const health = require('../lib/sentinel-health');
const { cleanName } = require('../lib/sentinel-folder-text');

const HELP = `
  atris sentinel ai                   which AIs help Sentinel, and how good they are

  some letters are a trick only in what they say: a boss who wants gift cards,
  a bill with a new bank account. any AI you have can read what people sent
  you and point those out. it can only add a warning, never take one away.

    atris sentinel ai add                     use an AI that runs on this computer
    atris sentinel ai add claude              an AI program you are signed in to: claude or codex
    atris sentinel ai add https://host/v1 --model name --key-env NAME
                                              an AI online. NAME is where your key is, never the key
    atris sentinel ai add ./questions         a folder. any agent can write the answers in it
    atris sentinel ai test [name]             let it take the exam again
    atris sentinel ai remove <name>           stop using it

  every AI takes an exam first. one that does no better than guessing is turned away.
  the exam is public. it shows how well an AI reads, not that its maker is honest.
  if words would leave this computer, Sentinel says what and to whom, and waits for your yes.

  an AI can also look at what your agents are about to do: atris sentinel guard ai
`;

function parse(argv) {
  const o = { words: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const [name, given] = argv[i].split(/=(.*)/s);
    if (!argv[i].startsWith('-')) o.words.push(argv[i]);
    else if (name === '--json') o.json = true;
    else if (name === '--yes-send') o.yes = true;
    else if (name === '--model' || name === '--key-env') { o[name === '--model' ? 'model' : 'keyEnv'] = given !== undefined ? given : argv[i += 1]; if (!o[name === '--model' ? 'model' : 'keyEnv']) throw new Error(`${name} needs a value`); } else throw new Error(`unknown flag: ${name}`);
  }
  return o;
}

const list = (models) => models.slice(0, 8).map((m) => cleanName(m.id, 60)).join(', ');

function fromServer(address, m, extra = {}) {
  const away = m.runs_at || !ai.cleanAddress(address).here;
  return ai.made({ kind: 'server', name: `${ai.modelName(m.id)}${!away || m.runs_at ? '' : ` at ${new URL(address).hostname}`}`, where: away ? 'online' : ai.HERE, address, model: m.id, ...(m.runs_at ? { runs_at: cleanName(m.runs_at, 60) } : {}), ...extra });
}

// Turns the word a person typed into a helper, or says in plain words why not.
// Returns { helper, note }. Nothing outside this computer is contacted here.
async function helperFor(word, o, deps) {
  const env = deps.env || process.env;
  const pick = (models) => (o.model ? models.find((m) => m.id === o.model) : models.find((m) => !m.runs_at) || models[0]);
  const others = (models, m) => (models.length > 1 && !o.model ? `it also has ${list(models.filter((x) => x !== m))}. pick one with --model` : '');
  if (!word) {
    const found = await ai.findServers(deps);
    for (const s of found) { const m = pick(s.models); if (m) return { helper: fromServer(s.address, m), note: others(s.models, m) }; }
    if (found.length) throw new Error(`no AI on this computer is called ${o.model}. there is ${found.map((s) => list(s.models)).join(', ')}`);
    const programs = Object.keys(ai.PROGRAMS).filter((p) => cloud.localEngineAvailable(p, { env }));
    throw new Error(`no AI runs on this computer right now. ways to get one:\n    install Ollama from ollama.com, start it, then run this again. it is free and nothing leaves this computer\n${programs.length ? `    you have ${programs.join(' and ')} here: atris sentinel ai add ${programs[0]}\n` : ''}    an online AI, or a folder for any agent: atris sentinel ai --help`);
  }
  const engine = require('../lib/engine-registry').canonicalEngineName(word.toLowerCase());
  if (engine || /^(?:gemini|cursor-agent)$/i.test(word)) {
    if (!Object.hasOwn(ai.PROGRAMS, engine)) throw new Error(`Sentinel does not know how to run ${word} without its tools, and a message from a stranger could then tell it what to do here. let it answer through a folder: atris sentinel ai add <folder>`);
    if (!cloud.localEngineAvailable(engine, { env })) throw new Error(`${engine} is not on this computer`);
    if (cloud.engineSignedIn(engine, { env }) === false) throw new Error(`${engine} is not signed in. sign in first: ${cloud.signInHow(engine)}`);
    return { helper: ai.made({ kind: 'program', name: ai.modelName(engine), where: 'subscription', engine, model: o.model || '' }) };
  }
  if (/^https?:\/\//i.test(word) || /^(?:localhost|\[?[\w.:-]+\]?:\d+)(?:\/|$)/i.test(word)) {
    const at = ai.cleanAddress(word);
    // A key pasted in place of its name must not be repeated or stored.
    if (o.keyEnv && !env[o.keyEnv]) throw new Error('nothing is stored under the name you gave with --key-env. give the name of the variable that holds your key, never the key itself');
    if (o.keyEnv && !at.locked && !at.here) throw new Error('that address is not locked (http), so your key could be read on the way. use one that starts with https');
    const extra = o.keyEnv ? { key_env: o.keyEnv } : {};
    if (!at.here) {
      if (!o.model) throw new Error('say which model to use there with --model');
      return { helper: fromServer(at.address, { id: o.model }, extra) };
    }
    const models = await ai.modelsAt(at.address, deps, o.keyEnv ? env[o.keyEnv] : '');
    if (!models.length) throw new Error(`no AI answers at ${at.address}. is it running?`);
    const m = pick(models);
    if (!m) throw new Error(`no AI there is called ${o.model}. there is ${list(models)}`);
    return { helper: fromServer(at.address, m, extra), note: others(models, m) };
  }
  const folder = path.resolve(word.replace(/^~(?=\/|$)/, health.homeOf(deps) || os.homedir()));
  const here = fs.existsSync(folder);
  if (here && !fs.statSync(folder).isDirectory()) throw new Error(`${folder} is a file. give a folder`);
  // A word that is no path is more likely the name of a model, or a slip.
  if (!here && !/[\\/]/.test(word)) {
    for (const s of await ai.findServers(deps)) { const m = s.models.find((x) => x.id === word || x.id.split(':')[0] === word); if (m) return { helper: fromServer(s.address, m) }; }
    throw new Error(`there is no AI called ${cleanName(word, 60)} on this computer, and no such folder. for a new folder write ./${cleanName(word, 60)}`);
  }
  // Its questions repeat what the messages say, so the check would find them
  // there again, and ask about them again, without end.
  const real = here ? fs.realpathSync(folder) : folder;
  const inside = (a, b) => a === b || a.startsWith(b + path.sep);
  const clash = health.readProjects(deps).projects.find((p) => inside(real, p.path) || inside(p.path, real));
  if (clash) throw new Error(`Sentinel looks after ${clash.name}, and the questions must lie outside of it. choose another folder`);
  return { helper: ai.made({ kind: 'box', name: `Agent at ${cleanName(path.basename(real), 40)}`, where: 'drop box', folder: real }) };
}

function askYes(question, deps) {
  if (deps.ask) return deps.ask(question);
  if (!process.stdin.isTTY || !process.stdout.isTTY) return Promise.resolve(false);
  return new Promise((resolve) => {
    const rl = require('readline').createInterface({ input: process.stdin, output: process.stdout });
    rl.question(question, (answer) => { rl.close(); resolve(/^\s*y(es)?\s*$/i.test(answer)); });
  });
}

// The exam with a line that moves, since a small computer needs minutes.
async function exam(h, deps, salt) {
  const tty = process.stderr.isTTY && !deps.quiet;
  const began = Date.now();
  const r = await ai.takeExam(h, deps, { salt, onStep: (n, of) => { if (tty) process.stderr.write(`\r  exam: ${n} of ${of} read, about ${Math.ceil(((Date.now() - began) / n) * (of - n) / 60000)} minutes to go   ${n === of ? '\n' : ''}`); } });
  return r;
}

async function add(o, deps) {
  const { helper, note } = await helperFor(o.words[0], o, deps);
  const set = ai.load(deps);
  if (set.helpers.some((h) => h.id === helper.id)) throw new Error(`${helper.name} helps already. let it take the exam again with: atris sentinel ai test`);
  const sent = ai.whatIsSent(helper);
  if (sent) {
    if (!o.json) console.log(`\n  ${sent.replace(/\n/g, '\n  ')}\n`);
    if (!o.yes && !(!o.json && await askYes('  send those words there? (y/N) ', deps))) {
      const why = 'nothing was sent and nothing was added. if you agree, run the same again with --yes-send';
      if (o.json) console.log(JSON.stringify({ added: false, needs_yes: true, what_is_sent: sent, why }, null, 2)); else console.log(`  ${why}`);
      return 2;
    }
    helper.yes = { at: new Date().toISOString(), to: sent };
  } else if (helper.kind === 'server' && !o.json) console.log('  it answers on this computer. Sentinel cannot see if that program passes words on, so use one you know.');
  const refuse = (why) => { if (o.json) console.log(JSON.stringify({ added: false, helper: ai.show(helper), why }, null, 2)); else console.error(`  ${helper.name} was not added: ${why}`); return 1; };
  if (helper.kind === 'program') {
    const r = await ai.opensFiles(helper, deps);
    if (r.off) return refuse(r.off);
    if (r.yes) return refuse('it can open files on this computer, and a message from a stranger could tell it which');
  }
  if (!o.json) console.log(`  ${helper.name} takes the exam first: messages with a known answer.${note ? `\n  ${note}` : ''}`);
  const r = await exam(helper, deps, set.salt);
  if (r.off) return refuse(r.off);
  if (!r.left && !r.passed) return refuse(ai.show(helper).say);
  ai.saveHelper(helper, deps, { salt: set.salt, add: true });
  if (o.json) { console.log(JSON.stringify({ added: true, helper: ai.show(helper), ...(r.left ? { exam_questions_waiting: r.left } : {}) }, null, 2)); return 0; }
  if (r.left) console.log(`  ${r.left} exam questions wait in ${helper.folder}\n  point any agent at that folder. READ ME FIRST.txt tells it what to do.\n  Sentinel looks for the answers at every check, or now: atris sentinel ai test`);
  else console.log(`  ${helper.name} passed. ${ai.show(helper).say}.\n  from the next check on it reads what people sent you.${helper.key_env ? `\n  the hourly timer does not see variables you set in a window. set ${helper.key_env} for the whole computer, or it can only help when you check by hand.` : ''}`);
  return 0;
}

const named = (set, word) => { const w = word.toLowerCase(); return set.helpers.filter((h) => h.id === word || h.name.toLowerCase() === w || (h.model || h.engine || h.folder || '').toLowerCase() === w); };

async function test(o, deps) {
  const set = ai.load(deps);
  const some = o.words[0] ? named(set, o.words[0]) : set.helpers;
  if (!some.length) throw new Error(o.words[0] ? `no AI here is called ${cleanName(o.words[0], 60)}` : 'no AI helps yet. add one with: atris sentinel ai add');
  let bad = false;
  const out = [];
  for (const h of some) {
    // A drop box may be in the middle of its exam. That one goes on.
    if (h.kind !== 'box' || h.exam) delete h.sitting;
    const r = await exam(h, deps, set.salt);
    ai.saveHelper(h, deps);
    bad = bad || Boolean(r.off || r.left || !r.passed);
    out.push({ ...ai.show(h), ...(r.off ? { passed: false, say: r.off } : r.left ? { say: `${r.of - r.left} of ${r.of} exam questions are answered` } : {}) });
  }
  if (o.json) console.log(JSON.stringify({ helpers: out }, null, 2)); else for (const h of out) console.log(`  ${h.name}: ${h.say}.`);
  return bad ? 1 : 0;
}

function remove(o, deps) {
  if (!o.words[0]) throw new Error('say which one: atris sentinel ai remove <name>');
  const gone = named(ai.load(deps), o.words[0]);
  if (!gone.length) throw new Error(`no AI here is called ${cleanName(o.words[0], 60)}`);
  for (const h of gone) {
    ai.dropHelper(h.id, deps);
    for (const p of health.readProjects(deps).projects) {
      const memory = ai.readMemory(p.id, deps);
      if (!memory.helpers[h.id]) continue;
      if (h.kind === 'box') ai.clearBox(h, (memory.helpers[h.id].box || {}).names);
      delete memory.helpers[h.id];
      health.writeJson(ai.readPath(p.id, deps), memory);
    }
  }
  if (o.json) console.log(JSON.stringify({ removed: gone.map((h) => h.id) }, null, 2)); else console.log(`  ${gone.map((h) => h.name).join(' and ')} no longer helps. what it said is gone too.`);
  return 0;
}

function status(o, deps) {
  const st = ai.aiState(deps) || { helpers: [], waiting: 0 };
  if (o.json) { console.log(JSON.stringify(st, null, 2)); return 0; }
  if (!st.helpers.length) { console.log('\n  no AI helps Sentinel yet. its own rules do all the checking.\n  add one with: atris sentinel ai add\n  more about it: atris sentinel ai --help\n'); return 0; }
  console.log(`\n${st.helpers.map((h) => `  ${h.name}, ${h.where}\n    ${h.say}.`).join('\n')}\n\n  ${st.waiting ? `${health.one(st.waiting, 'file')} still wait${st.waiting === 1 ? 's' : ''} to be read.` : 'no file waits to be read.'}\n`);
  return 0;
}

async function aiCommand(argv, deps = {}) {
  if (argv.includes('--help') || argv.includes('-h')) { console.log(HELP); return 0; }
  try {
    const o = parse(argv);
    const word = o.words.shift();
    if (!word) return status(o, deps);
    if (word === 'add') return await add(o, deps);
    if (word === 'test') return await test(o, deps);
    if (word === 'remove') return remove(o, deps);
    throw new Error(`atris sentinel ai knows add, test and remove, not ${cleanName(word, 40)}`);
  } catch (e) { console.error(`  ${e.message}`); return 2; }
}

module.exports = { aiCommand, helperFor, parse, askYes };
