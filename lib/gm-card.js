'use strict';

// The one card contract between the desk on the Mac and the phone page.
//
// The desk serves exactly one card at a time:
//   { id, kind, title, body, options: [{ id, label, action, binds }], input, job, table }
// with a few more fields the page reads the same way for every kind:
//   option.style    primary | choice | option | quiet: how big the button is
//   option.confirm  the label a first tap turns the button into; the second tap sends
//   option.type     { placeholder, max }: the button turns into a typing box
//   option.detail   one plain line under the label
//   option.chosen   this one is picked already (a swap's scope, the model in use)
//   option.cell     { row, column }: drawn inside that table cell, not in the list
//   option.group    a few words that head a line of quiet options sharing them
//   input           { label, placeholder, action, max, kind }: the quiet line that opens into a box
//   thread          the turns so far, on a reply
//   line            one plain line under the body (who has it, what came of a word)
//   count, label    a deck card's place in the deck and its status
//   watch           the page looks again for the next idea while this shows
//   progress        on the waiting card: [{ at, line }], the plain lines of the
//                   drafting so far, newest last (at is ms since 1970)
//   started_at      on the waiting card: when that drafting began (ms since 1970)
//   waited_ms       on the waiting card: how long ago that was, read on the Mac
//
// A reply is a new card with a new id; nothing is ever patched in place.
// A card's id carries a hash of its words and options (stamp), so options
// that change, or mean something else, always come under a new id.
// Every action names the card it acts on and one option on it, or typed
// words for its input; the desk refuses anything else (lib/gm-bet.js act).
//
// The invariants live here, in cardProblems, and the desk checks every card
// before it serves it (enforce). Each option the desk builds says what it
// answers (answers: the card's asks) or that it only moves around (nav), so
// a card can never show an option that answers some other words.

const crypto = require('node:crypto');
const hash8 = x => crypto.createHash('sha256').update(JSON.stringify(x)).digest('hex').slice(0, 8);

const KINDS = new Set(['idea', 'question', 'report', 'choice', 'yes', 'done', 'wait', 'missed', 'reply', 'started', 'team', 'member', 'deck', 'swap']);
const STYLES = new Set(['primary', 'choice', 'option', 'quiet']);
const SAY = { label: 'or say something', placeholder: 'say something', action: 'say', max: 2000 };
const FLOW_INPUT = { label: 'keep talking', placeholder: 'reply or delegate...' };
const DELEGATION_STATUS = new Set(['started', 'sent', 'queued', 'needs_confirm', 'failed']);

// Words a person reads: no code spans, flags, paths, file names, or commands.
// A tool's name inside a sentence can be the product ("a page for atris gm
// phone"); a command is one the words tell someone to run, or start with.
const CODE = [
  /`/,
  /(^|\s)[\w.~-]*\/[\w./-]+/,
  /\b[\w-]+\.(js|ts|tsx|sh|md|json|py|yml|yaml|txt|html|css|jsonl)\b/i,
  /(^|\s)--?[a-z]/i,
  /(^|\b(run|ran|running|type|typed)\s+)(npm|npx|git|node|gh|atris)\s+(install|run|publish|test|view|push|commit|merge|tag|log|pr|task|mission|gm|slop|release|init)\b/i,
];
const isPlain = text => !CODE.some(re => re.test(String(text || '')));

// The same words with the code taken out, for a line that slipped through.
function plainWords(text) {
  const t = String(text || '');
  if (isPlain(t)) return t;
  return t.replace(/`[^`]*`/g, ' ')
    .split(/\s+/)
    .filter(w => w && !/^--?[a-z]/i.test(w))
    .map(w => (/\/|\.(js|ts|tsx|sh|md|json|py|yml|yaml|txt|html|css|jsonl)\b/i.test(w) ? 'a file' : w))
    .join(' ')
    .replace(/\b(npm|npx|git|node|gh|atris)\s+[a-z-]+\b/gi, 'a command')
    .replace(/\s+([,.;:])/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}

// ---- building options ---------------------------------------------------------------

// an option that answers the card's own words
const answer = (asks, o) => ({ style: 'quiet', ...o, answers: asks });
// an option that only moves around: back, the deck's next, more models
const nav = o => ({ style: 'quiet', ...o, nav: true });

const sayInput = (over = {}) => ({ ...SAY, ...over });

// concern: no draft passed every check in time, so this is the best one, with
// the second look's worry as its line, and the owner goes with it, has it
// sharpened, or asks for something else
function idea({ id, title, body, line = null, unstarted = null, concern = null }) {
  if (concern) {
    return {
      id, kind: 'idea', asks: id, title, body,
      line: concern,
      options: [
        answer(id, { id: 'do', label: 'go with it', action: 'do', style: 'primary', confirm: 'tap again to start' }),
        answer(id, { id: 'sharper', label: 'sharpen it', action: 'sharper' }),
        answer(id, { id: 'other', label: 'something else', action: 'next' }),
      ],
      input: sayInput(),
    };
  }
  return {
    id, kind: 'idea', asks: id, title, body,
    line: line || unstarted || null,
    options: [
      answer(id, { id: 'do', label: 'do it', action: 'do', style: 'primary', confirm: 'tap again to start' }),
      answer(id, { id: 'sharper', label: 'sharpen it', action: 'sharper' }),
      answer(id, { id: 'skip', label: 'not now', action: 'skip' }),
    ],
    input: sayInput(),
  };
}

// a started idea: who has it; the next card comes on the next tap
function started({ id, title, body, line }) {
  return { id, kind: 'started', asks: id, title, body, line, options: [nav({ id: 'next', label: 'next', action: 'next' })], input: null };
}

// choices: [{ id, label, other }]; an other choice turns into a box
function question({ id, title, body = null, choices }) {
  const other = choices.some(c => c.other);
  return {
    id, kind: 'question', asks: id, title, body,
    options: choices.map(c => answer(id, c.other
      ? { id: c.id, label: c.label, action: 'say', style: 'choice', type: { placeholder: c.label, max: 60 } }
      : { id: c.id, label: c.label, action: 'answer', style: 'choice', binds: { choice: c.id } })),
    // its own something else box is the one place to type
    input: other ? null : sayInput(),
  };
}

function report({ id, title, body }) {
  return {
    id, kind: 'report', asks: id, title, body,
    options: [answer(id, { id: 'later', label: 'not now', action: 'later' })],
    input: { label: 'type this week\'s number', placeholder: 'this week\'s number', action: 'report', max: 40 },
  };
}

// items: [{ id, title, why }]
function choice({ id, items }) {
  return {
    id, kind: 'choice', asks: id, title: 'which one next?', body: null,
    options: items.map(i => answer(id, { id: i.id, label: i.title, detail: i.why, action: 'pick', style: 'option', binds: { bet: i.id } })),
    input: sayInput(),
  };
}

// The yes and the no bind the one request the card shows: its job and its
// command's hash (a plain ask has no hash, only its place in the asks).
// exact: the held command a yes lets run, shown whole under the words. A
// held request that cannot be read back (request.unreadable) gets no yes.
function yesOptions(id, request) {
  const binds = { job: request.job, key: request.key, hash: request.hash || null };
  return [
    !request.unreadable && answer(id, { id: 'yes', label: 'yes', action: 'yes', style: 'primary', confirm: 'tap again to say yes', binds }),
    answer(id, { id: 'no', label: 'no', action: 'no', binds }),
    answer(id, { id: 'later', label: 'not now', action: 'later', binds }),
  ].filter(Boolean);
}

function yes({ id, title, body, request, exact = null, job = null, line = null }) {
  return { id, kind: 'yes', asks: id, title, body, exact, job, line, request, options: yesOptions(id, request), input: sayInput() };
}

function done({ id, title, body, job = null }) {
  return { id, kind: 'done', asks: id, title, body, job, options: [answer(id, { id: 'nice', label: 'nice', action: 'nice', style: 'primary' })], input: sayInput() };
}

// progress, started_at, waited_ms: how the page shows the drafting is alive;
// none of them is in the stamp, so the card keeps its id while they change.
// Its box stays open: words typed there are a note for the idea being
// written, and thread is those notes with the answer to them.
function wait({ id, progress = [], started_at = null, waited_ms = null, thread = [] }) {
  return { id, kind: 'wait', asks: id, title: 'writing your next idea.', body: null, options: [], input: sayInput({ placeholder: 'add a note for this idea' }), watch: true, progress, started_at, waited_ms, thread };
}

// the wait ended with nothing usable: a way to try again, and the box.
// noModel: no model answered at all, so the card says what it needs
// instead: 'none' when there is no model on this computer, 'failed' when
// the one here did not answer
const NO_MODEL_TITLE = 'the orb needs a model signed in on this computer.';
const NO_MODEL_BODY = {
  none: 'there is none here yet. once one is set up, tap try again.',
  failed: 'the model here did not answer. check that it is signed in, then tap try again.',
};
function missed({ id, noModel = null }) {
  return {
    id, kind: 'missed', asks: id,
    title: noModel ? NO_MODEL_TITLE : 'no idea came together this time.',
    body: noModel ? NO_MODEL_BODY[noModel] || NO_MODEL_BODY.failed : 'try again, or say what you want one about.',
    options: [answer(id, { id: 'again', label: 'try again', action: 'next', style: 'primary' })],
    input: sayInput(),
  };
}

// the way back from a reply that asks its own question names the card it returns to
const IDEA_KINDS = new Set(['idea', 'started']);
const ASK_KINDS = new Set(['question', 'yes', 'report', 'choice']);
const backToBase = base => (IDEA_KINDS.has(base.kind) ? 'back to the idea' : ASK_KINDS.has(base.kind) ? 'back to the question' : 'back');

// A reply to words said on a card. When it asks its own question (it ends
// in a question mark) only its answers show, with the box and a quiet way
// back to the first question. When it only explains, the first card's own
// options show once, and any answer it adds to them after. A member that
// is not running takes a second tap to start, or the words are kept as a note.
// base: the card the words were said on.
function reply({ id, base, text, thread = [], suggestions = [], confirm = null, flow = false, delegated = [], irl = null, proposedDelegations = [] }) {
  const own = Boolean(confirm) || /\?\s*$/.test(String(text || ''));
  const card = { id, kind: 'reply', title: text, body: null, thread, job: base.job || null, base: base.id, table: null };
  if (flow) {
    // the 1-on-1 keeps going: the reply, what the team took on, one real-life
    // move, a tap to hand off each proposed task, and the box, always
    const work = (Array.isArray(delegated) ? delegated : []).filter(d => d && d.member && d.task)
      .map(d => ({ member: String(d.member), task: String(d.task), status: DELEGATION_STATUS.has(d.status) ? d.status : 'failed', note: d.note ? String(d.note) : null }));
    const move = irl && irl.action ? { action: String(irl.action), why: irl.why ? String(irl.why) : '' } : null;
    const options = [
      ...(Array.isArray(proposedDelegations) ? proposedDelegations : []).filter(d => d && d.member && d.task).slice(0, 3).map(d => answer(id, {
        id: `d-${hash8([d.member, d.task])}`,
        label: `have ${d.member}: ${shortTask(d.task)}`,
        action: 'delegate_now',
        style: 'choice',
        binds: { member: d.member, task: d.task, ...(d.requires_confirm ? { requires_confirm: true } : {}) },
        ...(d.requires_confirm ? { confirm: 'tap again to confirm' } : {}),
      })),
      ...suggestions.map((s, i) => answer(id, { id: `r${i + 1}`, label: s, action: 'say', style: 'choice', binds: { text: s } })),
      nav({ id: 'back', label: base.kind === 'deck' ? 'back to the job' : base.kind === 'member' ? `back to ${base.title}` : backToBase(base), action: 'back' }),
    ];
    // a 1-on-1 box always keeps talking: never the base's own action (a number card's box would save the words as its number)
    const input = sayInput(FLOW_INPUT);
    return { ...card, asks: id, flow: true, delegated: work, irl: move, options, input };
  }
  if (confirm) {
    return {
      ...card, asks: id,
      options: [
        answer(id, { id: 'start', label: 'start it', action: 'start', style: 'choice', binds: { text: confirm.text } }),
        answer(id, { id: 'note', label: 'keep it as a note instead', action: 'note', style: 'choice', binds: { text: confirm.text } }),
        nav({ id: 'back', label: 'back', action: 'back' }),
      ],
      input: base.input || null,
    };
  }
  if (own) {
    return {
      ...card, asks: id,
      options: [
        ...suggestions.map((s, i) => answer(id, { id: `r${i + 1}`, label: s, action: 'say', style: 'choice', binds: { text: s } })),
        nav({ id: 'back', label: base.kind === 'deck' ? 'back to the job' : base.kind === 'member' ? `back to ${base.title}` : backToBase(base), action: 'back' }),
      ],
      input: base.input || sayInput(),
    };
  }
  // it explains the card it was said on: that card's options, once, any
  // answer the reply adds to them, and its box; its way back returns to that card
  const backTo = base.kind === 'deck' ? 'back to the job' : base.kind === 'member' ? `back to ${base.title}` : 'back';
  const kept = base.options.filter(o => !o.nav || o.action === 'back').map(o => (o.action === 'back' ? { ...o, label: backTo } : o));
  const have = new Set(kept.map(o => String(o.label).trim().toLowerCase()));
  const added = suggestions.filter(s => !have.has(String(s).trim().toLowerCase()))
    .map((s, i) => answer(base.asks, { id: `r${i + 1}`, label: s, action: 'say', style: 'choice', binds: { text: s } }));
  // the answers it adds sit with the card's own answers, before its quiet links
  const firstQuiet = kept.findIndex(o => !o.style || o.style === 'quiet');
  const options = firstQuiet < 0 ? [...kept, ...added] : [...kept.slice(0, firstQuiet), ...added, ...kept.slice(firstQuiet)];
  return {
    ...card, asks: base.asks,
    options: options.length ? options : [nav({ id: 'back', label: 'back', action: 'back' })],
    input: base.input || (base.options.some(o => o.type) ? null : sayInput()),
    request: base.request,
    exact: base.exact || null,
  };
}

// ---- the team, a member, the job deck, and the swap card -----------------------------

// a handed-off task on a button: short enough for one line
function shortTask(task) {
  const t = String(task || '').replace(/\s+/g, ' ').trim().replace(/[.\s]+$/, '');
  return t.length > 48 ? `${t.slice(0, 47)}…` : t;
}

// The orb's own model picker: a swap card whose options save the orb's
// model for this workspace, or hand it back to the roster (auto).
// choices: [{ engine, model, label }]; current: { model, label, source }
function orbModel({ id, choices = [], current = null, line = null }) {
  const auto = !current || current.source !== 'override';
  const options = [
    answer(id, { id: 'm-auto', label: 'auto (from roster)', detail: auto && current ? `now: ${current.label}` : null, action: auto ? 'none' : 'swap_orb_model', style: 'choice', chosen: auto, binds: { auto: true } }),
    ...choices.map((m) => {
      const on = !auto && current && current.model === m.model;
      return answer(id, { id: `m-${hash8([m.engine, m.model, m.label])}`, label: m.label, detail: on ? 'now' : null, action: on ? 'none' : 'swap_orb_model', style: 'choice', chosen: Boolean(on), binds: { engine: m.engine, model: m.model, label: m.label } });
    }),
    nav({ id: 'back', label: 'close', action: 'back' }),
  ];
  return { id, kind: 'swap', asks: id, title: 'the orb\'s model', body: `the orb thinks on ${current ? current.label : 'the roster pick'}. tap a model to switch it.`, line, options, input: null, orb_model: true };
}

const TEAM_COLUMNS = ['member', 'role', 'ovr', 'engine', 'status'];

// rows: the team table's rows. A tap on a member opens their talk card; a
// tap on their engine opens the swap card (a person has no engine to swap).
function team({ id, rows, line = null, deck = false }) {
  const options = [];
  rows.forEach((r, i) => {
    options.push(nav({ id: `talk:${r.member}`, label: r.member, action: 'member', binds: { member: r.member }, cell: { row: i, column: 'member' } }));
    if (r.engine !== 'person') options.push(nav({ id: `swap:${r.member}`, label: r.engine, action: 'swap', binds: { member: r.member }, cell: { row: i, column: 'engine' } }));
  });
  if (deck) options.push(nav({ id: 'deck', label: 'go through the jobs', action: 'deck' }));
  options.push(nav({ id: 'back', label: 'close', action: 'back' }));
  return {
    id, kind: 'team', asks: id, title: 'the team', body: rows.length ? 'tap a name to talk to them, or their engine to change it.' : 'nobody is on the team yet.', line,
    table: rows.length ? { columns: TEAM_COLUMNS, rows: rows.map(r => [r.member, r.role, r.ovr, r.engine, r.sentence]), status: rows.map(r => r.status) } : null,
    options, input: null,
  };
}

function member({ id, name, sentence: said, job = null, line = null }) {
  return {
    id, kind: 'member', asks: id, title: name, body: said, job, line,
    options: [nav({ id: 'back', label: 'back to the team', action: 'back' })],
    input: { ...SAY, label: `tell ${name} something`, placeholder: `tell ${name} something`, action: 'talk' },
    member: name,
  };
}

// what a job in the deck is doing, when there is no yes on it to answer;
// how long it has been is the card's own time line, so it is said once
function deckLine(card) {
  if (card.label === 'working') return `${card.member} is working on it. nothing needs you here.`;
  if (card.label === 'you answered') return `you answered this, so it is back with ${card.member}.`;
  return `${card.member} has not started it yet.`;
}

// one running job: its place in the deck, the yes it waits on, its table
// row, and a box to talk to its member
function deck({ id, at, total, card, columns, job = null }) {
  const options = [];
  // previous and next first: the page draws them at the top, beside the card's place in the deck
  if (total > 1) options.push(nav({ id: 'prev', label: 'previous', action: 'flip', binds: { step: -1 } }), nav({ id: 'next', label: 'next', action: 'flip', binds: { step: 1 } }));
  const request = card.yes ? { job: card.mission_id, key: card.yes.key, hash: card.yes.hash || null, ...(card.yes.unreadable ? { unreadable: true } : {}) } : null;
  if (request) options.push(...yesOptions(id, request));
  options.push(nav({ id: 'back', label: 'back to the team', action: 'back' }));
  return {
    id, kind: 'deck', asks: id,
    title: card.yes ? card.yes.what : card.rows[0].work,
    body: card.yes ? card.yes.why : deckLine(card),
    exact: (card.yes && card.yes.exact) || null,
    line: card.said || null,
    // a place with its unit, so it never reads as "1 of 4 needs you"
    count: `job ${at + 1} of ${total}`,
    label: card.label,
    time: card.time || null,
    job,
    // each row's status too, so its cell reads in the same color as on the team page
    table: { columns, rows: card.rows.map(r => columns.map(k => r[k] || '')), status: card.rows.map(r => r.status || '') },
    options,
    input: { ...SAY, label: `talk to ${card.member}`, placeholder: `talk to ${card.member}`, action: 'talk' },
    member: card.member,
    request,
    deck_job: card.job_id,
  };
}

// The swap card renders the swap list as it comes: Atris models, then the
// owner's picks, then "more models", which turns this card's options into
// the full list, with the models already shown first, where they were. A list with no picks opens short too: the model in use and
// the next two, then more models, when that hides at least two. Without the
// list, every model by tool.
const SHORT_LIST = 3;
function swapChoices(choices, all = false) {
  const flat = Array.isArray(choices.options)
    ? choices.options
    : (choices.groups || []).flatMap(g => g.models.map(m => ({ ...m, tool: g.tool })));
  let more = flat.find(o => o.more) || null;
  let list = flat.filter(o => !o.more);
  if (!more && list.length > SHORT_LIST + 1) {
    more = { more: true, label: 'more models', options: list };
    list = [...list.filter(o => o.current), ...list.filter(o => !o.current)].slice(0, SHORT_LIST);
  }
  if (all && more) {
    // the models already on the card keep their places, and the rest come in under them
    const same = (a, b) => a.engine === b.engine && a.model === b.model;
    const full = more.options || [];
    const kept = list.map(o => full.find(f => same(f, o))).filter(Boolean);
    return { list: [...kept, ...full.filter(f => !kept.includes(f))], more: null };
  }
  return { list, more };
}

// The models first, each its own option id from the model it picks, so no
// id ever points at another model; then more models, then who a swap is for.
function swap({ id, name, choices, scope = 'member', all = false, line = null }) {
  const { list, more } = swapChoices(choices, all);
  const options = list.map((m) => {
    // the tool under the model, unless it is the same word (codex on codex)
    const tool = m.tool && String(m.tool).trim().toLowerCase() !== String(m.label || '').trim().toLowerCase() ? m.tool : null;
    const detail = m.current ? 'now' : [tool, m.record].filter(Boolean).join(', ') || null;
    return answer(id, { id: `m-${hash8([m.engine, m.model, m.label])}`, label: m.label, detail, action: m.current ? 'none' : 'swap_to', style: 'choice', chosen: Boolean(m.current), binds: { engine: m.engine, model: m.model, scope } });
  });
  if (more) options.push(nav({ id: 'more', label: more.label || 'more models', action: 'more' }));
  if ((choices.scopes || []).length > 1) {
    const words = sc => (sc.id === 'member' ? `only ${name}` : `everyone doing ${name}'s kind of work`);
    for (const sc of choices.scopes) options.push(answer(id, { id: `scope:${sc.id}`, label: words(sc), action: 'scope', binds: { scope: sc.id }, chosen: sc.id === scope, group: 'who it is for' }));
  }
  options.push(nav({ id: 'back', label: 'back to the team', action: 'back' }));
  const how = (choices.scopes || []).length > 1 ? `tap a model to switch ${name} to it. it changes only ${name}, unless you pick everyone below first.` : `tap a model to switch ${name} to it.`;
  return { id, kind: 'swap', asks: id, title: name, body: [choices.line, how].filter(Boolean).join(' '), line, options, input: null, member: name, scope, all };
}

// ---- the invariants ---------------------------------------------------------------

// Everything wrong with one card, in plain words; [] when it is whole.
function cardProblems(card) {
  const out = [];
  if (!card || typeof card !== 'object') return ['there is no card'];
  if (!card.id || typeof card.id !== 'string') out.push('it has no id');
  if (!KINDS.has(card.kind)) out.push(`kind ${card.kind} is not a card kind`);
  if (!String(card.title || '').trim()) out.push('it has no title');
  const options = Array.isArray(card.options) ? card.options : [];
  if (!Array.isArray(card.options)) out.push('it has no option list');
  if (!options.length && !card.input) out.push('it has no way forward: no option and no box');
  const ids = new Set();
  for (const o of options) {
    if (!o.id || ids.has(o.id)) out.push(`option ${o.id || '(no id)'} has no id of its own`);
    ids.add(o.id);
    if (!String(o.label || '').trim()) out.push(`option ${o.id} has no label`);
    if (!o.action) out.push(`option ${o.id} does nothing`);
    if (o.style && !STYLES.has(o.style)) out.push(`option ${o.id} has style ${o.style}`);
    // the options shown answer the words shown
    if (!o.nav && o.answers !== card.asks) out.push(`option ${o.id} (${o.label}) answers other words than the card shows`);
  }
  // no raw commands, flags, or paths anywhere a person reads
  const read = [['title', card.title], ['body', card.body], ['line', card.line], ...options.flatMap(o => [[`option ${o.id}`, o.label], [`option ${o.id} detail`, o.detail], [`option ${o.id} group`, o.group]])];
  if (card.input) read.push(['box', card.input.label], ['box', card.input.placeholder]);
  if (card.table) for (const row of card.table.rows) for (const cell of row) read.push(['table', cell]);
  for (const p of Array.isArray(card.progress) ? card.progress : []) read.push(['progress', p && p.line]);
  for (const d of Array.isArray(card.delegated) ? card.delegated : []) read.push(['handed-off task', d && d.task], ['handed-off note', d && d.note]);
  if (card.irl) read.push(['real-life move', card.irl.action], ['real-life why', card.irl.why]);
  if (card.flow && !card.input) out.push('a 1-on-1 reply has no box to keep talking');
  for (const [where, text] of read) if (text && !isPlain(text)) out.push(`the ${where} has a command, flag, or path in it: ${String(text).slice(0, 80)}`);
  // a yes card says yes, no, and not now, and each binds the request it shows
  const asksYes = card.kind === 'yes' || (card.kind === 'deck' && card.request) || (card.kind === 'reply' && card.request && options.some(o => o.action === 'yes'));
  if (asksYes) {
    for (const want of (card.request || {}).unreadable ? ['no', 'later'] : ['yes', 'no', 'later']) if (!options.some(o => o.id === want)) out.push(`a yes card has no ${want === 'later' ? 'not now' : want}`);
    const r = card.request || {};
    for (const o of options.filter(x => x.action === 'yes' || x.action === 'no')) {
      const b = o.binds || {};
      if (!r.job || b.job !== r.job || b.key !== r.key || (b.hash || null) !== (r.hash || null)) out.push(`option ${o.id} does not bind the request on the card`);
    }
  }
  return out;
}

// Over a run of cards as they were served: never two yes cards in a row.
function sequenceProblems(cards) {
  const out = [];
  cards.forEach((c, i) => { if (i && c && cards[i - 1] && c.kind === 'yes' && cards[i - 1].kind === 'yes') out.push(`cards ${i} and ${i + 1} are both yes cards`); });
  return out;
}

// Words the owner reads say what a thing is, not where a number comes from:
// "300 more npm installs" reads "300 more installs".
const ownerText = t => (typeof t === 'string' ? t.replace(/\bnpm (installs?|downloads?)\b/gi, '$1') : t);
// Every card speaks lowercase, so an idea or a job written "Write the page"
// reads "write the page" like the cards around it. Only a plain capitalized
// first word moves: a capital, then lowercase letters, and no other capital
// before the next space. OpenAI, GitHub, YouTube, McKinsey, API, and CRM stay
// as written, and iPhone starts lowercase already.
const lowerFirst = t => (typeof t === 'string' && /^[A-Z][a-z]+[^A-Z\s]*(?=\s|$)/.test(t) ? t[0].toLowerCase() + t.slice(1) : t);
// Only the words that are an idea or a job move. A talk card, a swap card,
// and the team page are titled with a name, and member and model names in
// cells and buttons are never changed: only the deck's work cell and the
// ideas on a choice card are sentences of that kind.
const NAMED = new Set(['member', 'swap', 'team']);
function ownerWords(card) {
  const title = ownerText(card.title);
  const out = { ...card, title: NAMED.has(card.kind) ? title : lowerFirst(title), body: ownerText(card.body), line: ownerText(card.line) };
  out.options = (card.options || []).map(o => ({ ...o, label: card.kind === 'choice' && o.style === 'option' ? lowerFirst(ownerText(o.label)) : ownerText(o.label), ...(o.detail ? { detail: ownerText(o.detail) } : {}) }));
  if (card.table) out.table = { ...card.table, rows: card.table.rows.map(row => row.map((cell, j) => (card.table.columns[j] === 'work' ? lowerFirst(ownerText(cell)) : ownerText(cell)))) };
  return out;
}

// The card as it is served, in the owner's words. A card with a problem is
// made safe and the problem is said: code is taken out of the words, an
// option that answers other words is dropped, and a card with no way
// forward gets a next.
function enforce(raw, report = () => {}) {
  const card = ownerWords(raw);
  const problems = cardProblems(card);
  if (!problems.length) return card;
  report(problems);
  const fixed = { ...card, title: plainWords(card.title) || 'next', body: card.body && plainWords(card.body), line: card.line && plainWords(card.line) };
  fixed.options = (card.options || []).filter(o => o.nav || o.answers === card.asks).map(o => ({ ...o, label: plainWords(o.label), ...(o.detail ? { detail: plainWords(o.detail) } : {}) }));
  if (fixed.table) fixed.table = { ...fixed.table, rows: fixed.table.rows.map(row => row.map(plainWords)) };
  if (Array.isArray(fixed.progress)) fixed.progress = fixed.progress.map(p => ({ ...p, line: plainWords(p && p.line) }));
  if (Array.isArray(fixed.delegated)) fixed.delegated = fixed.delegated.map(d => ({ ...d, task: plainWords(d.task), note: d.note ? plainWords(d.note) : null }));
  if (fixed.irl) fixed.irl = { action: plainWords(fixed.irl.action), why: plainWords(fixed.irl.why) };
  if (fixed.flow && !fixed.input) fixed.input = sayInput(FLOW_INPUT);
  if (!fixed.options.length && !fixed.input) fixed.options = [nav({ id: 'next', label: 'next', action: 'next' })];
  return fixed;
}

// What goes over the wire: the contract fields, without what the desk keeps
// to check and act on (asks, answers, nav, request, binds of its own).
const OPTION_WIRE = ['id', 'label', 'action', 'binds', 'style', 'confirm', 'type', 'detail', 'chosen', 'cell', 'group'];
function wire(card) {
  if (!card) return null;
  const out = {
    id: card.id,
    kind: card.kind,
    title: card.title,
    body: card.body || null,
    options: (card.options || []).map((o) => {
      const w = {};
      for (const k of OPTION_WIRE) if (o[k] !== undefined && o[k] !== null && o[k] !== false) w[k] = o[k];
      return w;
    }),
    input: card.input || null,
    job: card.job || null,
    table: card.table || null,
  };
  // exact is the held command itself, the one line on a card that is code
  for (const k of ['thread', 'exact', 'line', 'count', 'label', 'time', 'watch']) if (card[k] !== undefined && card[k] !== null && !(Array.isArray(card[k]) && !card[k].length)) out[k] = card[k];
  // a 1-on-1 reply: it keeps going, what the team took on, and one real-life move
  if (card.kind === 'reply' && card.flow) {
    out.flow = true;
    out.delegated = (Array.isArray(card.delegated) ? card.delegated : []).map(d => ({ member: d.member, task: d.task, status: d.status, note: d.note || null }));
    out.irl = card.irl ? { action: card.irl.action, why: card.irl.why || '' } : null;
  }
  // the waiting card always says how far along it is, even before the first line
  if (card.kind === 'wait') {
    out.progress = Array.isArray(card.progress) ? card.progress.map(p => ({ at: p.at, line: p.line })) : [];
    if (Number.isFinite(card.started_at)) out.started_at = card.started_at;
    if (Number.isFinite(card.waited_ms)) out.waited_ms = card.waited_ms;
  }
  return out;
}

// The id a card is served under: its own id and a hash of its words and
// every option with what it binds, so new options always mean a new id.
function stamp(card) {
  if (!card) return card;
  const offer = {
    title: card.title,
    options: (card.options || []).map(o => [o.id, o.label, o.action, o.binds || null, o.confirm || null, o.type || null, Boolean(o.chosen)]),
    input: card.input ? [card.input.action, card.input.label] : null,
    request: card.request || null,
    ...(card.flow ? { delegated: (card.delegated || []).map(d => [d.member, d.task, d.status]) } : {}),
  };
  return { ...card, id: `${card.id}#${hash8(offer)}` };
}

module.exports = {
  stamp,
  KINDS,
  TEAM_COLUMNS,
  cardProblems,
  sequenceProblems,
  enforce,
  wire,
  idea,
  started,
  question,
  report,
  choice,
  yes,
  done,
  wait,
  missed,
  reply,
  team,
  member,
  deck,
  swap,
  orbModel,
  SAY,
};
