'use strict';

const { parseArgs } = require('node:util');
const { errorText, resolveBusinessId, wantsHelp } = require('../lib/night-shift');

const PUBLIC = '/business/public/workspaces';
const HELP = `usage: atris env [list] [--json]
  atris env [show] <slug> [--json]
  atris env join <slug>
  atris env feed <slug> [n] [--author <name>] [--since <7d|24h>] [--full] [--json]
  atris env fund <slug> <credits> [--request-id <id>] [--json]
  atris env open <slug-or-business-id> [--dao|--admin] [--daily-cap <n>]
      [--min-contrib <n>] [--require-aligned] [--public-feed]
      [--welcome <text>] [--rules <text>] [--json]
  atris env close <slug-or-business-id> [--json]

opening lists the computer and makes its feed public. funding defaults to admin.`;

const identifier = s => typeof s === 'string' && /^[a-z0-9][a-z0-9_-]*$/i.test(s);
const positive = s => /^\d+$/.test(s) && Number.isSafeInteger(Number(s)) && Number(s) > 0;
// Public text is workspace data. Keep it on one line and strip terminal controls.
const clean = value => String(value ?? '').replace(/[\x00-\x1f\x7f-\x9f\u200e\u200f\u202a-\u202e\u2066-\u2069\s]+/g, ' ').trim();
const boolean = { type: 'boolean' };
const string = { type: 'string' };
const openOptions = {
  dao: boolean, admin: boolean, 'public-feed': boolean, 'require-aligned': boolean,
  'daily-cap': string, 'min-contrib': string, welcome: string, rules: string,
};

function settings(open, flags) {
  const body = { enabled: open, listed: open, public_feed: open };
  if (!open) return body;
  if (flags.dao && flags.admin) throw new Error('choose either --dao or --admin');
  body.funding_mode = flags.dao ? 'dao' : 'admin';
  for (const [flag, key] of [['daily-cap', 'daily_spend_cap_credits'], ['min-contrib', 'min_contribution_credits']]) {
    if (flags[flag] === undefined) continue;
    if (!positive(flags[flag])) throw new Error(`--${flag} needs a positive whole number`);
    body[key] = Number(flags[flag]);
  }
  if (flags['require-aligned']) body.require_aligned = true;
  if (flags.welcome !== undefined) body.welcome_note = flags.welcome;
  if (flags.rules !== undefined) body.rules = flags.rules;
  return body;
}

async function read(request, route) {
  try {
    const result = await request(route, { method: 'GET', retries: 0 });
    if (result?.ok && result.data) return result.data;
    throw new Error(errorText(result));
  } catch (error) {
    return { error: clean(error.message) || 'request failed' };
  }
}

async function list(request, output) {
  const [places, computers] = await Promise.all([read(request, '/environments'), read(request, PUBLIC)]);
  const missing = [];
  if (!Array.isArray(places.environments)) missing.push('environments');
  if (!Array.isArray(computers.workspaces)) missing.push('public computers');
  if (missing.length === 2) throw new Error('could not load environments or public computers');
  const environments = (Array.isArray(places.environments) ? places.environments : []).filter(e => e && e.open !== false);
  const workspaces = (Array.isArray(computers.workspaces) ? computers.workspaces : []).filter(w => identifier(w?.slug));
  const rows = [
    ...environments.map(e => [e.name || e.id, e.kind || 'environment', e.status || 'open', e.funding_mode || '-',
      e.enter?.command || e.enter?.web || (identifier(e.slug) ? `atris env join ${e.slug}` : '-')]),
    ...workspaces.map(w => [w.slug, 'computer', w.computer_status || 'unknown', w.funding_mode || 'admin', `atris env join ${w.slug}`]),
  ];
  const lines = missing.length ? [`${missing[0]} unavailable`] : [];
  if (rows.length) {
    lines.push('name | kind | status | funding | join');
    for (const row of rows) lines.push(row.map(clean).join(' | '));
  } else lines.push('no open environments listed');
  return output({ environments, workspaces, missing }, lines);
}

async function show(request, id, output) {
  const route = `${PUBLIC}/${id}`;
  const [detail, treasury] = await Promise.all([read(request, route), read(request, route + '/treasury')]);
  if (detail.error) throw new Error(detail.error);
  const w = detail.workspace || detail;
  const slug = identifier(w.slug) ? w.slug : id;
  const alignment = detail.alignment || w.alignment;
  const minimum = treasury.min_contribution_credits ?? w.min_contribution_credits;
  const balance = treasury.balance_credits;
  return output({ workspace: w, alignment, treasury }, [
    clean(w.name || slug),
    `status: ${clean(w.computer_status || 'unknown')} | funding: ${clean(w.funding_mode || treasury.funding_mode || 'admin')}`,
    `treasury: ${balance == null ? 'unavailable' : clean(balance) + ' credits'}`,
    `atris alignment north star: ${clean(alignment?.north_star) || 'unavailable'}`,
    `rules (workspace data): ${clean(w.rules) || 'none listed'}`,
    `atris env join ${slug}`,
    `atris env fund ${slug} ${positive(minimum) ? minimum : 100}`,
  ]);
}

async function update(request, deps, id, body, output) {
  const load = deps.loadCredentials || require('../utils/auth').loadCredentials;
  const token = (await load(request))?.token?.trim();
  if (!token) throw new Error('not logged in. run: atris login');
  const route = `/business/${encodeURIComponent(resolveBusinessId(id, deps))}/public-workspace`;
  const options = { method: 'PATCH', token, body, retries: 0 };
  let result = await request(route, options);
  // Older routers expose the same partial update only via PUT.
  if (result?.status === 405) result = await request(route, { ...options, method: 'PUT' });
  if (!result?.ok) throw new Error(errorText(result));
  const slug = identifier(result.data?.slug) ? result.data.slug : id;
  const url = `https://atris.ai/env/${slug}`;
  return output({ slug, enabled: body.enabled, ...(body.enabled && { url }) },
    body.enabled ? [url, `atris env join ${slug}`] : [`closed ${slug}`]);
}

async function envCommand(args = [], deps = {}) {
  const log = deps.log || console.log;
  const err = deps.err || console.error;
  if (wantsHelp(args)) { log(HELP); return 0; }
  const json = args.includes('--json');
  const output = (data, lines) => {
    if (json) log(JSON.stringify({ ok: true, ...data }));
    else for (const line of lines) log(line);
    return 0;
  };
  try {
    const [verb, slug, ...rest] = args;
    if (['join', 'feed', 'fund'].includes(verb)) {
      if (!identifier(slug)) throw new Error(`usage: atris env ${verb} <slug>`);
      if (verb === 'feed') {
        if (rest.some(a => /^--(personal|business)(=|$)/.test(a))) throw new Error('use only the workspace slug for feed');
        const feed = deps.feedCommand || require('./feed').feedCommand;
        return await feed(['list', '--business', slug, ...rest]);
      }
      if (verb === 'join') {
        if (rest.length) throw new Error('usage: atris env join <slug>');
        return await require('./join').joinPublicCommand(['--public', slug], deps);
      }
      const { values, positionals } = parseArgs({ args: rest, options: { 'request-id': string, json: boolean }, allowPositionals: true });
      if (positionals.length !== 1 || !positive(positionals[0]) || values['request-id']?.trim() === '') {
        throw new Error('usage: atris env fund <slug> <credits> [--request-id <id>]');
      }
      return await require('./join').fundCommand([slug, ...rest], deps);
    }

    const options = { json: boolean, ...(verb === 'open' && openOptions) };
    const { values, positionals } = parseArgs({ args, options, allowPositionals: true });
    const request = deps.apiRequestJson || require('../utils/api').apiRequestJson;
    const [action = 'list', target] = positionals;
    if (action === 'list' && !target && positionals.length <= 1) return await list(request, output);
    const explicit = ['show', 'open', 'close'].includes(action);
    const id = explicit ? target : action;
    if (action === 'list' || !identifier(id) || positionals.length !== (explicit ? 2 : 1)) {
      throw new Error('expected a workspace slug or business id. run: atris env --help');
    }
    if (action === 'open' || action === 'close') {
      return await update(request, deps, id, settings(action === 'open', values), output);
    }
    return await show(request, id, output);
  } catch (error) {
    const message = clean(error.message);
    if (json) log(JSON.stringify({ ok: false, error: message }));
    else err(message);
    return 1;
  }
}

module.exports = { envCommand };
