'use strict';

const { apiRequestJson } = require('../utils/api');
const { loadCredentials } = require('../utils/auth');
const { NOT_LOGGED_IN, wantsHelp, wantsJson, tokenFrom, oneLine, printResult } = require('../lib/developer-api');

const USAGE = 'usage: atris environments [list|look <id>|mine] [--json]';
const NOT_OPEN = 'the list of places is not open yet, try again shortly';
const WIDTH = 78;

function showEnvironmentsHelp(log = console.log) {
  log(USAGE);
  log('every place an agent or a person can enter: what it is, who owns it, its rules and the way in.');
  log('  list        public places, then your own private ones when you are logged in (the default)');
  log('  look <id>   one place in full: summary, owner, every rule, each way in on its own line');
  log('  mine        only your own private places (needs atris login)');
  log('every form takes --json and --help. short name: atris env');
}

// Names, summaries and rules are written by other people and agents: no control or direction-flipping characters reach the terminal.
// An empty value stays empty (oneLine alone would turn it into "request failed").
const clean = (value) => {
  const text = String(value == null ? '' : value).replace(/[\x00-\x1f\x7f-\x9f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, ' ');
  return text.trim() ? oneLine(text) : '';
};
const idOk = (s) => typeof s === 'string' && s.length <= 80 && /^[a-z0-9]+([-:][a-z0-9]+)*$/.test(s);

function wrap(text, indent = '  ') {
  const lines = [];
  let line = '';
  for (const word of clean(text).split(' ')) {
    if (line && indent.length + line.length + 1 + word.length > WIDTH) { lines.push(indent + line); line = word; }
    else line = line ? `${line} ${word}` : word;
  }
  if (line) lines.push(indent + line);
  return lines;
}

function parse(args) {
  const words = args.filter((a) => a !== '--json');
  if (words.some((w) => w.startsWith('-'))) return null;
  const action = words.shift() || 'list';
  const want = { list: 0, mine: 0, look: 1 }[action];
  if (want === undefined || words.length !== want) return null;
  if (action === 'look' && !idOk(words[0])) return null;
  return { action, id: words[0] };
}

const places = (data) => (data && Array.isArray(data.environments) ? data.environments.filter((e) => e && typeof e === 'object') : []);
const facts = (e) => [clean(e.kind), clean(e.visibility), e.open === false ? 'closed' : 'open', e.owner ? `by ${clean(e.owner)}` : '', Number.isInteger(e.count) ? `${e.count} in` : ''].filter(Boolean).join(', ');

function block(e) {
  return [clean(e.id), ...wrap(e.name), ...wrap(facts(e)), ...wrap(e.summary)].join('\n');
}

function detail(e) {
  const lines = [...wrap(`${clean(e.name)} (${clean(e.id)})`, ''), ...wrap(facts(e), ''), ...wrap(e.summary, '')];
  const rules = Array.isArray(e.rules) ? e.rules : [];
  lines.push('rules:', ...(rules.length ? rules.flatMap((r) => wrap(r, '  - ').map((l, i) => (i ? `    ${l.slice(4)}` : l))) : ['  none written']));
  const enter = e.enter && typeof e.enter === 'object' ? e.enter : {};
  const ways = [['web', 'in a browser'], ['command', 'from a terminal'], ['tool', 'for a connected agent']].filter(([k]) => enter[k]);
  lines.push('ways in:', ...(ways.length ? ways.flatMap(([k, label]) => [`  ${label}:`, `    ${clean(enter[k])}`]) : ['  none listed']));
  return lines.join('\n');
}

function missingLine(missing) {
  const parts = (Array.isArray(missing) ? missing : []).map(clean).filter(Boolean);
  if (!parts.length) return '';
  return `could not read your ${parts.join(' and ')} right now, so your own list may be missing some. try again shortly.`;
}

async function environmentsCommand(args = [], deps = {}) {
  const io = { log: deps.log || console.log, err: deps.err || console.error };
  if (wantsHelp(args)) { showEnvironmentsHelp(io.log); return 0; }
  const json = wantsJson(args);
  const fail = (error, status) => {
    const payload = { ok: false, error };
    if (status !== undefined) payload.status = status;
    printResult({ json, ok: false, error, payload }, io);
    return 1;
  };
  const parsed = parse(args);
  if (!parsed) return fail(`${USAGE}. run: atris environments --help`);
  const { action, id } = parsed;
  const request = deps.apiRequestJson || apiRequestJson;
  const why = (result) => clean(result && result.data && typeof result.data.detail === 'string' ? result.data.detail : result && result.error);
  try {
    const token = tokenFrom(await (deps.loadCredentials || loadCredentials)(request));
    if (action === 'mine' && !token) return fail(NOT_LOGGED_IN);

    let pub = null;
    if (action !== 'mine') {
      const result = await request('/environments', { method: 'GET', token });
      if (!result || !result.ok) return fail(result && result.status === 404 ? NOT_OPEN : why(result), result && result.status);
      pub = result.data || {};
    }
    let own = null;
    if (token) {
      const result = await request('/environments/mine', { method: 'GET', token });
      if (result && result.ok) own = result.data || {};
      else if (action === 'mine') return fail(result && result.status === 404 ? NOT_OPEN : why(result), result && result.status);
      else own = { environments: [], missing: ['businesses', 'sandboxes'] };
    }

    const base = pub || own;
    const answer = { environments: [...places(pub), ...places(own)], caution: base.caution, next: base.next };
    if (own && Array.isArray(own.missing) && own.missing.length) answer.missing = own.missing;
    const lines = [];

    if (action === 'look') {
      const found = answer.environments.find((e) => e.id === id);
      if (!found) return fail(`no place with the id ${id} that you can see.${token ? '' : ' log in to see your own: atris login.'} run: atris environments`, 404);
      printResult({ json, ok: true, text: [detail(found), clean(answer.caution)].filter(Boolean).join('\n'), payload: { ok: true, environment: found, caution: answer.caution, next: answer.next } }, io);
      return 0;
    }

    if (action === 'mine') {
      const mine = places(own);
      if (mine.length) lines.push(mine.map(block).join('\n\n'));
      else if (!answer.missing) lines.push('you have no private places yet. run: atris environments');
      printResult({ json, ok: true, text: [...lines, missingLine(answer.missing), mine.length ? 'next: atris environments look <id>' : '', clean(answer.caution)].filter(Boolean).join('\n'), payload: { ok: true, ...own } }, io);
      return 0;
    }

    const shown = places(pub);
    lines.push(shown.length ? shown.map(block).join('\n\n') : 'no public places listed right now.');
    const mine = places(own);
    if (mine.length) lines.push('', 'yours (private):', '', mine.map(block).join('\n\n'));
    lines.push('');
    if (!token) lines.push('log in to see your own private places too: atris login');
    const gap = missingLine(answer.missing);
    if (gap) lines.push(gap);
    lines.push('next: atris environments look <id>');
    if (answer.caution) lines.push(clean(answer.caution));
    const payload = token ? { ok: true, ...answer } : { ok: true, ...pub };
    printResult({ json, ok: true, text: lines.join('\n'), payload }, io);
    return 0;
  } catch (error) { return fail(clean(error && error.message)); }
}

module.exports = { environmentsCommand, showEnvironmentsHelp };
