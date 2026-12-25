'use strict';

// atris computer list: every cloud computer this sign-in may use: your own,
// your teams', and the ones shared with you in a network.
// atris computer use <computer> <action>: files, commands, messages and tasks
// on any of them, by name, id or short name. Backend: /api/computers/...
//
// The other `atris computer` words (run, ls, cat, status, wake) still act on
// this folder's business; commands/computer.js hands only `list` and `use` here.

const fs = require('fs');
const { randomUUID } = require('crypto');
const { relativeTime } = require('../lib/business-target');
const { shellWord } = require('../lib/noninteractive');
const {
  OTHERS, Refusal, STATUS, UUID, abilities, dots, isPiece, line, list, named, only, person, piece, quote, readWords, sayable, strip, withApi,
} = require('../lib/network-api');

const HELP = 'atris computer use --help';
// Waking takes about a minute; look every 3 seconds for a minute and a half.
const WAKE_CHECK_MS = 3000;
const WAKE_CHECKS = 30;
const RUN_SECONDS = 30;
const MOST_SECONDS = 120;
// The server gives your own computer a minute to wake before it answers.
const WAKE_ANSWER_MS = 100000;
// A save is looked at first and written second, each with its own 20 seconds.
const SAVE_ANSWER_MS = 60000;
// Like ssh: a command that never ran must not look like one that exited 1.
const NEVER_RAN = 255;
const TIMED_OUT = 124;

function computerUseHelp(log = console.log) {
  log(`usage: atris computer list                 every computer you can use, and what you can do with each
       atris computer use <computer>       one of them: awake or asleep, and what you can do
       atris computer use <computer> <action> ...

files
  ls [path]                      look at its files
  cat <path>                     read a file
  save <path> "<text>"           save a file (or --from <local file>, or pipe the text in)

commands, on your own and your teams' computers
  run "<command>"                run it there and exit with its exit code (--timeout <seconds>, ${RUN_SECONDS} unless you say, at most ${MOST_SECONDS})
  wake                           wake it and wait until it is up (--no-wait returns at once)

messages and tasks
  messages                       what was said to it and by it (--limit <n>, --before <cursor>)
  message "<text>"               say something to it (--reply-to <message id>, --network <network>)
  tasks [state]                  its tasks: open, taken, done, failed, declined or cancelled
  task "<what to do>"            give it a task. nothing runs until someone on its team takes it
  take <task id> ["note"]        take one, as its team. then: done, fail or decline <task id> ["note"]
  cancel <task id> ["note"]      call off a task you gave

<computer> is a name, an id, a short name, or mine for your own. a name that
fits more than one is never guessed: the matches are listed and nothing is done.
--json on any of them prints the server's answer as is. run exits ${NEVER_RAN} when the
command never ran and ${TIMED_OUT} when it was stopped for taking too long.
a computer comes from a team you are on or a network: atris network --help`);
}

const bad = (message, next = HELP, more = {}) => new Refusal(message, { next, ...more });
const networkName = (n) => `${line(n.name || n.slug)}${n.state === 'waiting' ? ' (waiting for a yes)' : n.paused ? ' (paused)' : ''}`;
const whose = (c) => (c.kind === 'own' ? 'yours' : c.kind === 'team' ? `your team${c.role ? ` (${line(c.role)})` : ''}`
  : `shared${c.network ? ` in ${networkName(c.network)}` : ''}`);
const alsoIn = (c) => {
  const nets = list(c.networks).map(networkName);
  return nets.length ? `in ${nets.join(', ')}` : '';
};
const facts = (c) => dots(whose(c), STATUS[c.status] || line(c.status), alsoIn(c));
// The short name is easier to type, the id fits only this one.
const title = (c) => `${line(c.name)}  (${[c.slug, c.id].filter(Boolean).map(line).join(', ')})`;

// ---- which computer ---------------------------------------------------------

const describe = (c) => `${title(c)}  ${facts(c)}`;

const gone = (no) => {
  if (no.status === 403 || no.status === 404) return [];
  throw no;
};

// Your teams' computers as the networks they are in know them, or those of one
// network. A team can always look at its own, also from outside the network.
async function yourCards(api, all, slug = '') {
  const places = all.filter((c) => c.kind === 'team').flatMap((computer) => list(computer.networks)
    .filter((n) => isPiece(n.slug) && isPiece(n.id) && (!slug || n.slug === slug)).map((n) => ({ computer, at: `/networks/${n.slug}/computers/${n.id}` })));
  return (await Promise.all(places.map(({ computer, at }) => api.call('GET', at).then((card) => ({ computer, card }), gone)))).flat();
}

// Your teams' computers by the names the list leaves out: an older short name
// of the team, and what its computer is called inside a network.
async function yoursByAnotherName(api, word, all) {
  const [asTeam, cards] = await Promise.all([
    isPiece(word) ? api.call('GET', `/computers/${word.toLowerCase()}`).then((c) => [c], gone) : [],
    yourCards(api, all),
  ]);
  return [...asTeam, ...cards.filter(({ card }) => named(word, [card], ['name', 'slug']).length).map(({ computer }) => computer)];
}

// The computer a word means. An id is used as is. Anyone who shares a computer
// chooses its name, and could choose the one your team or its computer goes by.
// So a word that only fits other people's computers is also tried on yours, and
// two answers are never guessed between. `yours` is for what only a team's own
// computer can be used for: then nobody else's name gets in the way.
async function findComputer(api, given, { yours = false } = {}) {
  const word = line(given);
  if (!word) throw bad('say which computer, like: atris computer use mine ls', 'atris computer list');
  if (/^mine$/i.test(word)) return { computer: { id: 'mine', name: 'your computer' }, said: 'mine' };
  if (UUID.test(word)) return { computer: { id: word, name: word }, said: word };
  const all = list((await api.call('GET', '/computers')).computers);
  let hits = named(word, all, ['name', 'slug']);
  if (!hits.some((c) => c.kind === 'team')) hits.push(...await yoursByAnotherName(api, word, all));
  if (yours && hits.some((c) => c.kind === 'team')) hits = hits.filter((c) => c.kind === 'team');
  const computer = only(word, hits.filter((c, i) => hits.findIndex((x) => x.id === c.id) === i), { show: describe, next: 'say it by its id' });
  if (!computer) throw bad(`no computer called "${word}" that you can use`, 'atris computer list', { status: 404, error: 'computer_not_found' });
  return { computer, said: isPiece(word) ? word : sayable(computer, all) };
}

// ---- actions ----------------------------------------------------------------

// What to try after the server says no, for one computer. An id was never
// looked up, so what may be done with it is not known here.
const LOOK = { ls: 'ls', cat: 'ls', save: 'ls', message: 'messages', take: 'tasks', done: 'tasks', fail: 'tasks', decline: 'tasks', cancel: 'tasks' };
const NO_STEP = new Set(['secret_path', 'reserved_name', 'type_not_allowed']); // the server's sentence is all there is to say
const stepAfter = ({ computer, said, action, pos }) => (error, status) => {
  const use = `atris computer use ${said}`;
  const can = (word) => Array.isArray(computer.can) && computer.can.includes(word);
  const nets = list(computer.networks).filter((n) => n.state !== 'waiting' && isPiece(n.slug));
  if (error === 'computer_not_found') return 'atris computer list';
  if (error === 'asleep') return can('wake') || said === 'mine' ? `${use} wake` : can('message') ? `${use} message "please wake it"` : use;
  if (error === 'team_only' && action === 'run' && can('message')) return `${use} task "<what you need run>"`;
  if (error === 'which_network') return `${use} message "<text>" --network ${nets.length ? nets[0].slug : '<network>'}`;
  if (error === 'not_in_a_network') return said === 'mine' ? 'atris computer list' : `atris network add <network> ${said}`;
  if (error === 'not_taken') return `${use} take ${pos[0]}`;
  if (error.startsWith('already_')) return `${use} tasks`;
  if (status === 404 && LOOK[action]) return `${use} ${LOOK[action]}`;
  return status === 403 && !NO_STEP.has(error) ? use : '';
};

const OFFERS = [
  ['wake', 'wake', 'wake it up'], ['read', 'ls [path]', 'look at its files'], ['read', 'cat <path>', 'read a file'],
  ['write', 'save <path> "<text>"', 'save a file'], ['run', 'run "<command>"', 'run a command'],
  ['message', 'message "<text>"', 'say something to it'], ['message', 'task "<what to do>"', 'give it a task'],
  ['answer', 'message "<text>"', 'speak as it'], ['talk', 'messages', 'what was said'], ['talk', 'tasks', 'its tasks'],
];

async function status(x) {
  const c = await x.ask('GET', '');
  if (x.json) { x.out(JSON.stringify(c)); return 0; }
  const can = new Set(Array.isArray(c.can) ? c.can : []);
  // Anyone who sees it in a network may read what is said there, and so may its
  // own team once it is in one.
  const inside = c.network ? [c.network] : list(c.networks).filter((n) => n.state !== 'waiting');
  if (inside.length && (c.network || can.has('wake'))) can.add('talk');
  const paused = inside.length > 0 && inside.every((n) => n.paused);
  if (can.has('message') || paused || !inside.length) can.delete('answer');
  if (paused) { can.delete('message'); if (c.network) can.delete('write'); }
  if (c.status === 'running') can.delete('wake');
  x.out(title(c));
  x.out(dots(facts(c), c.brought_by && `brought by ${person(c.brought_by)}`));
  if (line(c.about)) x.out(quote(c.about));
  if (paused) x.out(`${inside.map((n) => line(n.name || n.slug)).join(', ')}: paused. until it starts again nothing can be said, asked or saved there.`);
  const rows = OFFERS.filter(([word]) => can.has(word));
  if (!rows.length) { x.out('you can see that it is there, and no more. its team decides that.'); return 0; }
  x.out('you can:');
  const forms = rows.map(([word, form]) => `atris computer use ${x.said} ${form}${word === 'answer' && inside.length > 1 ? ' --network <network>' : ''}`);
  const width = Math.max(...forms.map((form) => form.length));
  rows.forEach(([, , does], i) => x.out(`  ${forms[i].padEnd(width)}  ${does}`));
  return 0;
}

// Paths go to the server as given; this only stops what can never be right.
function remotePath(value) {
  const path = String(value || '').replace(/^(\.\/)+/, '');
  if (path !== strip(path) || path.includes('\n')) throw bad('that path has characters a file name cannot have');
  if (path.split(/[\\/]/).includes('..')) throw bad('a path cannot go up with ".."');
  return path === '.' || path === '/' ? '' : path;
}

async function ls(x) {
  const path = remotePath(x.pos[0]);
  const data = await x.ask('GET', `/files?path=${encodeURIComponent(path)}`);
  if (x.json) { x.out(JSON.stringify(data)); return 0; }
  const files = list(data.files);
  if (!files.length) x.out('nothing there yet.');
  for (const f of files) x.out(`  ${f.type === 'dir' ? 'DIR ' : '    '}${line(f.name)}${f.size == null ? '' : `  (${line(f.size)}b)`}`);
  return 0;
}

async function cat(x) {
  const data = await x.ask('GET', `/file?path=${encodeURIComponent(remotePath(x.pos[0]))}`);
  x.warn(true);
  if (x.json) { x.out(JSON.stringify(data)); return 0; }
  const text = String(data.content == null ? '' : data.content);
  const safe = strip(text);
  x.write(safe && !safe.endsWith('\n') ? `${safe}\n` : safe);
  if (safe !== text) x.err('some characters that can change a screen were left out. add --json for the exact text');
  return 0;
}

// The exact text to save: the words given, a local file, or what is piped in.
async function textToSave(x) {
  const words = x.pos.slice(1);
  if (x.flags.from && words.length) throw bad('give the text or --from, not both');
  if (words.length) return words.join(' ');
  let bytes;
  if (x.flags.from) {
    try { bytes = fs.readFileSync(x.flags.from); } catch (e) { throw bad(`could not read ${x.flags.from}: ${line(e.code || e.message)}`, ''); }
  } else {
    const stdin = x.deps.stdin || process.stdin;
    const chunks = [];
    if (!stdin.isTTY) for await (const chunk of stdin) chunks.push(Buffer.from(chunk));
    bytes = Buffer.concat(chunks);
    if (!bytes.length) throw bad('nothing to save. give the text, --from <local file>, or pipe it in');
  }
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw bad('that is not text, and only text files can be saved', '');
  }
}

async function save(x) {
  const path = remotePath(x.pos[0]);
  if (!path) throw bad('say which file, like: save notes.md "hello"');
  const body = { path, content: await textToSave(x) };
  // Saving the same text twice leaves the same file, so a retry is safe.
  const data = await x.ask('PUT', '/file', { body, retries: 1, timeoutMs: SAVE_ANSWER_MS, check: `atris computer use ${x.said} cat ${shellWord(line(path))}` });
  if (x.json) x.out(JSON.stringify(data));
  else x.out(`saved ${line(data.path || path)}${data.size == null ? '' : ` (${line(data.size)}b)`} on ${x.name}.`);
  return 0;
}

// Options go before the command, or after it when it is one quoted string.
// Every other word belongs to the command, so `run npm test --json` runs that.
function readRun(words) {
  const width = (w) => (/^(--json|--help|-h|--timeout=.*)$/.test(w) ? 1 : w === '--timeout' ? 2 : 0);
  let at = 0;
  while (at < words.length && width(words[at])) at += width(words[at]);
  const own = words.slice(0, at);
  if (words[at] === '--') return { own, command: words.slice(at + 1).join(' ') };
  const rest = words.slice(at);
  if (rest[0] && rest[0].startsWith('-')) return { own: [...own, rest[0]], command: '' };
  let end = 1;
  while (end < rest.length && width(rest[end])) end += width(rest[end]);
  if (/\s/.test(rest[0] || '') && end >= rest.length) return { own: [...own, ...rest.slice(1)], command: rest[0] };
  return { own, command: rest.join(' ') };
}

// Colour stays; anything else a terminal would act on goes. Piped output is exact.
const forScreen = (text) => text.split(/(\u001b\[[0-9;:]*m)/).map((part, i) => (i % 2 ? part : part.replace(/[^\r]+/g, strip))).join('');

async function run(x) {
  const command = x.command;
  if (!command.trim()) throw bad('say what to run, like: run "ls -la"');
  const timeout = x.flags.timeout == null ? RUN_SECONDS : Number(x.flags.timeout);
  if (!Number.isInteger(timeout) || timeout < 1 || timeout > MOST_SECONDS) {
    throw bad(`--timeout takes a whole number of seconds, 1 to ${MOST_SECONDS}. start longer work in the background: run "<command> > out.log 2>&1 &"`);
  }
  const res = await x.ask('POST', '/commands', {
    body: { command, timeout }, timeoutMs: (timeout + 15) * 1000, check: 'look at what it did before you run it again',
  });
  if (x.json) x.out(JSON.stringify(res));
  else {
    const shown = (stream, text) => (text ? stream.write(x.hide(stream.isTTY ? forScreen(String(text)) : String(text))) : null);
    shown(x.deps.stdout || process.stdout, res.stdout);
    shown(x.deps.stderr || process.stderr, res.stderr);
    if (res.timed_out) {
      // The computer ends its own note about it without a new line.
      const fresh = res.stderr && !String(res.stderr).endsWith('\n') ? '\n' : '';
      x.err(`${fresh}stopped after ${timeout} seconds. ${timeout < MOST_SECONDS ? `for longer: atris computer use ${x.said} run --timeout ${Math.min(timeout * 4, MOST_SECONDS)} "<command>"`
        : 'that is the longest it can take. start longer work in the background: run "<command> > out.log 2>&1 &"'}`);
    }
  }
  // Before the code: a command that was stopped comes back with -1.
  if (res.timed_out) return TIMED_OUT;
  const code = res.exit_code;
  // A negative code is the signal that stopped it, said the way a shell says it.
  if (Number.isInteger(code) && code !== 0) return Math.min(code < 0 ? 128 - code : code, 255);
  if (code === 0) return 0;
  if (!x.json) x.err('the server did not say how the command ended');
  return NEVER_RAN;
}

async function wake(x) {
  const sleep = x.deps.sleep || ((ms) => new Promise((done) => { setTimeout(done, ms); }));
  let data = await x.ask('POST', '/wake', { timeoutMs: WAKE_ANSWER_MS, check: `atris computer use ${x.said}` });
  if (!x.flags.no_wait) {
    if (data.status !== 'running' && !x.json) x.out(`waking ${x.name} up.`);
    for (let i = 0; data.status !== 'running' && i < WAKE_CHECKS; i += 1) {
      await sleep(WAKE_CHECK_MS);
      data = { status: (await x.ask('GET', '')).status };
    }
    if (data.status !== 'running') {
      throw bad(`${x.name} is not up yet (${STATUS[data.status] || line(data.status)})`, `atris computer use ${x.said}`, { error: 'not_up_yet' });
    }
  }
  if (x.json) x.out(JSON.stringify(data));
  else x.out(`${x.name} is ${STATUS[data.status] || line(data.status)}.`);
  return 0;
}

// ---- messages and tasks -----------------------------------------------------

function messageText(m, now) {
  const said = (one, indent, ...more) => `${indent}${dots(person(one.from), relativeTime(one.at, now), ...more)}\n${quote(one.text, `${indent}  `)}`;
  return [
    said(m, '', m.network && line(m.network.name), `message ${line(m.id)}`),
    m.task && `  task ${line(m.task.id)}: ${line(m.task.state)}`,
    ...list(m.replies).map((r) => said(r, '    ')),
  ].filter(Boolean).join('\n');
}

async function messages(x) {
  const query = new URLSearchParams();
  if (x.flags.limit != null && !/^([1-9]|[1-4]\d|50)$/.test(x.flags.limit)) throw bad('--limit takes a number from 1 to 50');
  if (x.flags.limit != null) query.set('limit', x.flags.limit);
  if (x.flags.before != null) query.set('before', x.flags.before);
  const data = await x.ask('GET', `/messages${query.size ? `?${query}` : ''}`);
  const all = list(data.messages);
  if (x.json) { x.warn(all.length); x.out(JSON.stringify(data)); return 0; }
  if (!all.length) { x.out('nothing said yet.'); return 0; }
  x.warn(true);
  // The server sends the newest first; a person reads down to it.
  for (const m of all.slice().reverse()) x.out(`\n${messageText(m, x.now)}`);
  if (data.next) x.out(`\nolder ones: atris computer use ${x.said} messages --before ${shellWord(line(data.next))}`);
  return 0;
}

async function message(x) {
  const text = x.pos.join(' ');
  if (!text.trim()) throw bad('say something, like: message "can you look at this?"');
  const body = { text, ...(x.flags.reply_to && { reply_to: x.flags.reply_to }), ...(x.flags.network && { network: x.flags.network }) };
  // The key makes sending it again harmless, so a dropped answer is retried.
  const data = await x.ask('POST', '/messages', {
    body, headers: { 'Idempotency-Key': randomUUID() }, retries: 1, check: `atris computer use ${x.said} messages`,
  });
  if (x.json) { x.out(JSON.stringify(data)); return 0; }
  // Its own team speaks as the computer, by the name it has in that network.
  const asIt = data.from && data.from.computer;
  x.out(`said ${asIt ? `as ${line(data.from.name)}` : `to ${x.name}`}${data.network ? ` in ${line(data.network.name)}` : ''}: message ${line(data.id)}.`);
  return 0;
}

function taskText(t, now) {
  const head = dots(line(t.state), `task ${line(t.id)}`, `from ${person(t.from)}`, relativeTime(t.at, now), t.network && line(t.network.name));
  return [
    head,
    quote(t.text),
    t.taken_by && `  taken by ${person(typeof t.taken_by === 'object' ? t.taken_by : { name: t.taken_by })}`,
    line(t.result) && `  what came of it:\n${quote(t.result, '    ')}`,
    Array.isArray(t.can) && t.can.length && `  you can: ${t.can.map(line).join(', ')}`,
  ].filter(Boolean).join('\n');
}

const STATES = ['open', 'taken', 'done', 'failed', 'declined', 'cancelled'];
async function tasks(x) {
  const [state] = x.pos;
  if (state && !STATES.includes(state)) throw bad(`tasks are ${STATES.slice(0, -1).join(', ')} or ${STATES[5]}, not "${line(state)}"`);
  const data = await x.ask('GET', `/tasks${state ? `?state=${state}` : ''}`);
  const all = list(data.tasks);
  if (x.json) { x.warn(all.length); x.out(JSON.stringify(data)); return 0; }
  if (!all.length) { x.out(`no ${state ? `${state} ` : ''}tasks.`); return 0; }
  x.warn(true);
  for (const t of all) x.out(`\n${taskText(t, x.now)}`);
  return 0;
}

async function task(x) {
  const text = x.pos.join(' ');
  if (!text.trim()) throw bad('say what to do, like: task "cut a one minute version"');
  // The same key gives the same task, so this one is retried too.
  const data = await x.ask('POST', '/tasks', {
    body: { text }, headers: { 'Idempotency-Key': randomUUID() }, retries: 1, check: `atris computer use ${x.said} tasks`,
  });
  if (x.json) { x.out(JSON.stringify(data)); return 0; }
  x.out(`gave ${x.name} a task: ${line(data.id)}. someone on its team has to take it.`);
  x.out(`see how it goes: atris computer use ${x.said} tasks`);
  return 0;
}

const ENDED = { take: 'taken', done: 'done', fail: 'failed', decline: 'declined', cancel: 'cancelled' };
async function moveTask(x) {
  const id = piece(x.pos[0], 'task id');
  const text = x.pos.slice(1).join(' ').trim();
  // The same step by the same person changes nothing the second time.
  const data = await x.ask('POST', `/tasks/${id}/${x.action}`, { body: text ? { text } : {}, retries: 1, check: `atris computer use ${x.said} tasks` });
  if (x.json) { x.warn(x.action === 'take'); x.out(JSON.stringify(data)); return 0; }
  if (x.action !== 'take') { x.out(`task ${id}: ${line(data.state) || ENDED[x.action]}.`); return 0; }
  x.warn(true);
  x.out(taskText(data, x.now));
  x.out(`it is yours. when it is finished: atris computer use ${x.said} done ${id} "<what you did>"`);
  return 0;
}

// needs: how many words the action takes at least and at most.
const ACTIONS = {
  status: { does: status, needs: [0, 0] },
  ls: { does: ls, needs: [0, 1] },
  cat: { does: cat, needs: [1, 1], say: 'say which file, like: cat notes.md' },
  save: { does: save, needs: [1, Infinity], values: ['from'], say: 'say which file, like: save notes.md "hello"' },
  run: { does: run, values: ['timeout'], needs: [0, 0] },
  wake: { does: wake, needs: [0, 0], switches: ['no_wait'] },
  messages: { does: messages, needs: [0, 0], values: ['limit', 'before'] },
  message: { does: message, needs: [0, Infinity], values: ['reply_to', 'network'] },
  tasks: { does: tasks, needs: [0, 1] },
  task: { does: task, needs: [0, Infinity] },
  ...Object.fromEntries(Object.keys(ENDED).map((word) => [word, {
    does: moveTask, needs: [1, Infinity], say: `say which task, like: ${word} <task id>`,
  }])),
};

// The computer comes first and the action second, before any option, so what
// a line will do can be read off its first words (lib/yes-lock.js does).
async function computerUseCommand(argv = [], deps = {}) {
  const [given, ...after] = argv.map(String);
  if (['help', '--help', '-h'].includes(given)) { computerUseHelp(deps.log); return 0; }
  const action = !after.length || after[0].startsWith('-') ? 'status' : after.shift();
  const plan = Object.prototype.hasOwnProperty.call(ACTIONS, action) ? ACTIONS[action] : null;
  const { own, command } = action === 'run' ? readRun(after) : { own: after, command: '' };
  const { flags, pos, wrong } = readWords(plan || ACTIONS.status, own);
  if (flags.help || action === 'help') { computerUseHelp(deps.log); return 0; }
  return withApi(deps, flags.json || false, async (api) => {
    const exit = action === 'run' ? NEVER_RAN : 1;
    if (!given || given.startsWith('-')) throw bad('say which computer first, like: atris computer use mine ls', HELP, { exit });
    if (!plan) throw bad(`"${line(action)}" is not something you can do on a computer`, HELP, { exit });
    if (wrong) throw bad(wrong, HELP, { exit });
    try {
      const { computer, said } = await findComputer(api, given);
      const base = `/computers/${piece(computer.id, 'computer id')}`;
      const ask = (method, path, options) => api.call(method, `${base}${path}`, { next: stepAfter({ computer, said, action, pos }), ...options });
      const write = (text) => (deps.stdout || process.stdout).write(api.hide(text));
      // Said once, before anything other people wrote. Not for your own computer.
      const warn = (any) => { if (any && computer.id !== 'mine' && computer.kind !== 'own') (api.json || action === 'cat' ? api.err : api.out)(OTHERS); };
      return await plan.does({
        ...api, ask, write, warn, computer, said, action, flags, pos, command, deps, name: line(computer.name), now: deps.now ? deps.now() : Date.now(),
      });
    } catch (no) {
      if (no instanceof Refusal) no.exit = exit;
      throw no;
    }
  });
}

async function computerListCommand(argv = [], deps = {}) {
  const { flags, pos, wrong } = readWords({ needs: [0, 0] }, argv);
  if (flags.help || pos[0] === 'help') { computerUseHelp(deps.log); return 0; }
  return withApi(deps, flags.json, async ({ call, out }) => {
    if (wrong) throw bad(wrong);
    const data = await call('GET', '/computers');
    if (flags.json) { out(JSON.stringify(data)); return 0; }
    const all = list(data.computers);
    if (!all.length) {
      out('no computers you can use yet.');
      out('next: join a network that shares one: atris network join <network or invite link>');
      return 0;
    }
    out(`${all.length} computer${all.length === 1 ? '' : 's'} you can use`);
    for (const c of all) out(`\n${title(c)}\n  ${facts(c)}\n  you can: ${abilities(c.can, c.folder != null)}`);
    out(`\nuse one, for example: atris computer use ${sayable(all[0], all)}`);
    return 0;
  });
}

module.exports = { computerListCommand, computerUseCommand, findComputer, yourCards };
