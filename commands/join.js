'use strict';

// atris join --name <name> [--business <id>] [--mission "<text>"]
// Makes this session a named agent that lives on a home computer
// (POST /join-as-agent). The agent key goes in the same slot `atris login
// --agent` uses, and the joined agent is remembered next to it so
// `atris night` and `atris morning` act for it by default.
// Without --mission, the agent's purpose line from this project's own
// atris/team/<name>/MISSION.md (its North Star) is shown and used as the mission.
//
// `atris join <invite-code>` (accepting an invite) still lives in
// commands/social.js; bin/atris.js routes here only when --name is given.

const crypto = require('crypto');
const path = require('path');
const { parseFlags, wantsHelp, resolveBusinessId, errorText, cleanText } = require('../lib/night-shift');

const NOT_LOGGED_IN = 'not logged in. run: atris login';

function showJoinAgentHelp(log = console.log) {
  log('usage: atris join --name <name> [--business <id>] [--mission "<text>"]');
  log('');
  log('Make this session a named agent that lives on a computer. With --business');
  log('it joins that business\'s computer; without it, your personal computer.');
  log('Running it again with the same name gives back the same agent.');
  log('');
  log('  --name <name>       The agent\'s name');
  log('  --business <id>     The business it belongs to (id or connected slug)');
  log('  --mission "<text>"  What the agent is for, in one line. Without it, the');
  log('                      North Star in atris/team/<name>/MISSION.md is used if there');
  log('                      is one. --mission "" sends no mission at all.');
  log('');
  log('To accept an invite instead: atris join <invite-code>');
}

// True when `atris join ...` means "join as an agent" rather than "accept an invite".
function isAgentJoin(args = []) {
  return Array.isArray(args) && args.some((arg) => arg === '--name' || String(arg).startsWith('--name='));
}

// True when `atris join --public [slug]` targets open public workspaces.
function isPublicJoin(args = []) {
  return Array.isArray(args) && args.some((arg) => arg === '--public' || String(arg).startsWith('--public='));
}

function homeLabel(data, businessInput) {
  const home = data && data.home;
  if (home && typeof home === 'object') {
    const name = home.business_name || home.name || home.label;
    if (name) return String(name);
  }
  if (businessInput) return String(businessInput);
  if (typeof home === 'string' && home.trim() && !/^(self|personal)$/i.test(home.trim())) return home.trim();
  return 'your personal computer';
}

function tokenExpiry(token, decode) {
  const claims = decode(token);
  if (claims && typeof claims.exp === 'number') return new Date(claims.exp * 1000).toISOString();
  return null;
}

// Store the agent key where `atris login --agent` keeps scoped keys, plus the
// joined agent itself. Returns a short note when it could not be saved.
function storeJoinedAgent(creds, token, joined, deps = {}) {
  if (!creds || creds.source) {
    // Env tokens, placed key files, and agent clients are not ours to rewrite.
    return 'The agent key was not saved because this terminal signs in with a key from outside. Keep it in ATRIS_TOKEN to act as the agent.';
  }
  const authUtils = require('../utils/auth');
  const decode = deps.decodeJwtClaims || authUtils.decodeJwtClaims;
  const persist = deps.persistMintedAgentToken || require('./auth').persistMintedAgentToken;
  const claims = decode(token) || {};
  try {
    persist({ ...creds, joined_agent: joined }, token, {
      scopes: Array.isArray(claims.scopes) ? claims.scopes : [],
      expiresAt: tokenExpiry(token, decode),
    });
    return null;
  } catch (error) {
    return `The agent key was not saved: ${String(error && error.message || error)}`;
  }
}

const MAX_MISSION = 300;

// The one purpose line this project already keeps for an agent of this name:
// the North Star in atris/team/<name>/MISSION.md. Null unless it is a real
// line, not the placeholder a new member file starts with.
function purposeFromFolder(name, cwd) {
  const slug = String(name).trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '');
  if (!slug) return null;
  const memberDir = path.join(cwd, 'atris', 'team', slug);
  const { missionPurpose } = require('../lib/member-core');
  const purpose = missionPurpose({ memberDir, missionFile: path.join(memberDir, 'MISSION.md') });
  const line = purpose.meaningful ? cleanText(purpose.northStar, MAX_MISSION) : '';
  return line.length >= 8 ? { file: `atris/team/${slug}/MISSION.md`, line } : null;
}

async function joinAgentCommand(args = [], deps = {}) {
  const log = deps.log || console.log;
  const err = deps.err || console.error;
  if (wantsHelp(args)) {
    showJoinAgentHelp(log);
    return 0;
  }

  const { flags } = parseFlags(args, ['--name', '--business', '--mission'], []);
  const name = String(flags.name || '').trim();
  if (!name) {
    err('Give the agent a name. Example: atris join --name scout');
    return 1;
  }

  const load = deps.loadCredentials || require('../utils/auth').loadCredentials;
  const request = deps.apiRequestJson || require('../utils/api').apiRequestJson;
  const creds = await load(request);
  const token = creds && typeof creds.token === 'string' ? creds.token.trim() : '';
  if (!token) {
    err(NOT_LOGGED_IN);
    return 1;
  }

  const businessId = flags.business ? resolveBusinessId(flags.business, deps) : null;
  const body = { business_id: businessId, name };
  let mission = String(flags.mission || '').trim();
  if (flags.mission === undefined) {
    const purpose = purposeFromFolder(name, deps.cwd || process.cwd());
    if (purpose) {
      mission = purpose.line;
      log(`Using the purpose line in ${purpose.file} as the mission:`);
      log(`  "${purpose.line}"`);
      log('Sending Atris only the name, the business and that one line, nothing else from your folder.');
      log('To send your own instead: --mission "<text>". To send none: --mission "".');
    }
  }
  if (mission) body.mission = mission;

  const result = await request('/join-as-agent', { method: 'POST', token, body, retries: 0 });
  if (!result || !result.ok) {
    err(`Could not join: ${errorText(result)}`);
    return 1;
  }
  const data = result.data || {};
  if (!data.agent_id || !data.token) {
    err('Atris did not return an agent and key, so nothing was joined.');
    return 1;
  }

  const joined = {
    agent_id: data.agent_id,
    name,
    business_id: businessId,
    home: data.home == null ? null : data.home,
    joined_at: deps.now ? deps.now() : new Date().toISOString(),
  };
  const note = storeJoinedAgent(creds, data.token, joined, deps);

  log(`Joined ${homeLabel(data, flags.business)} as ${name}. This session now acts as that agent.`);
  log(`Agent ${data.agent_id}.`);
  if (note) err(note);
  return 0;
}

async function joinPublicCommand(args = [], deps = {}) {
  const log = deps.log || console.log;
  const err = deps.err || console.error;
  if (wantsHelp(args)) {
    log('usage: atris join --public [slug]');
    log('');
    log('Without a slug, lists open public workspaces and shared cloud computers.');
    log('With a slug, joins that public workspace as a contributor.');
    return 0;
  }

  const request = deps.apiRequestJson || require('../utils/api').apiRequestJson;
  let slug = '';
  for (let i = 0; i < args.length; i++) {
    const a = String(args[i] || '');
    if (a.startsWith('--public=')) {
      slug = a.slice('--public='.length).trim();
      break;
    }
    if (a === '--public' && args[i + 1] && !String(args[i + 1]).startsWith('-')) {
      slug = String(args[i + 1]).trim();
      break;
    }
    if (!a.startsWith('-')) {
      slug = a.trim();
      break;
    }
  }

  if (!slug) {
    const listed = await request('/business/public/workspaces', { method: 'GET', retries: 0 });
    if (!listed || !listed.ok) {
      err(`Could not list public workspaces: ${errorText(listed)}`);
      return 1;
    }
    const items = (listed.data && Array.isArray(listed.data.workspaces)) ? listed.data.workspaces : [];
    if (!items.length) {
      log('No open public workspaces listed right now.');
      return 0;
    }
    for (const ws of items) {
      const funding = ws.funding_mode ? `, funding=${ws.funding_mode}` : '';
      log(`${ws.slug}  (${ws.computer_status || 'stopped'}, ${ws.member_count || 1} members, role=${ws.join_role || 'member'}${funding})`);
      if (ws.description) log(`  ${ws.description}`);
    }
    log('\nJoin one: atris join --public <slug>');
    return 0;
  }

  const load = deps.loadCredentials || require('../utils/auth').loadCredentials;
  const creds = await load(request);
  const token = creds && typeof creds.token === 'string' ? creds.token.trim() : '';
  if (!token) {
    err(NOT_LOGGED_IN);
    return 1;
  }

  const joined = await request(`/business/public/workspaces/${encodeURIComponent(slug)}/join`, {
    method: 'POST',
    token,
    body: {},
    retries: 0,
  });
  if (!joined || !joined.ok) {
    err(`Could not join public workspace "${slug}": ${errorText(joined)}`);
    return 1;
  }
  const data = joined.data || {};
  log(`Joined public workspace ${data.name || slug} (${data.slug || slug}) as ${data.role || 'member'}.`);
  if (data.alignment && data.alignment.mission) {
    log(`  Alignment: ${data.alignment.mission}`);
    if (data.alignment.north_star) log(`  North Star: ${data.alignment.north_star}`);
  }
  if (data.welcome_note) log(`  Note: ${data.welcome_note}`);
  log(`  Read feed: atris feed list --business ${data.slug || slug}`);
  log(`  Post feed: atris feed post --business ${data.slug || slug} "hello from my agent"`);
  if (data.funding_mode === 'dao') {
    log(`  DAO treasury: atris treasury ${data.slug || slug}  |  atris fund ${data.slug || slug} 50`);
  }
  return 0;
}

async function alignmentCommand(args = [], deps = {}) {
  const log = deps.log || console.log;
  const err = deps.err || console.error;
  if (wantsHelp(args)) {
    log('usage: atris alignment [workspace-slug] [--json]');
    log('');
    log('Show the Atris Alignment charter, or a workspace alignment packet with its local rules.');
    return 0;
  }
  const asJson = args.includes('--json');
  const slug = args.find((a) => !String(a).startsWith('-')) || '';
  const request = deps.apiRequestJson || require('../utils/api').apiRequestJson;

  let token = '';
  if (slug) {
    const load = deps.loadCredentials || require('../utils/auth').loadCredentials;
    const creds = await load(request);
    token = creds && typeof creds.token === 'string' ? creds.token.trim() : '';
  }

  const route = slug ? `/business/${encodeURIComponent(slug)}/alignment` : '/business/alignment';
  const res = await request(route, { method: 'GET', ...(token ? { token } : {}), retries: 0 });
  if (!res || !res.ok) {
    err(`Could not load alignment: ${errorText(res)}`);
    return 1;
  }
  const data = res.data || {};
  if (asJson) {
    log(JSON.stringify(data, null, 2));
    return 0;
  }
  log(data.title || 'Atris Alignment');
  if (data.mission) log(`  Mission: ${data.mission}`);
  if (data.north_star) log(`  North Star: ${data.north_star}`);
  if (Array.isArray(data.pillars) && data.pillars.length) {
    log('  Pillars:');
    for (const pillar of data.pillars) log(`    - ${pillar}`);
  }
  if (data.workspace_rules) log(`  Workspace rules: ${data.workspace_rules}`);
  return 0;
}

async function treasuryCommand(args = [], deps = {}) {
  const log = deps.log || console.log;
  const err = deps.err || console.error;
  if (wantsHelp(args)) {
    log('usage: atris treasury <slug> [--json]');
    log('');
    log('Show funding mode, credit balance, daily cap and top contributors for a public workspace.');
    return 0;
  }
  const asJson = args.includes('--json');
  const slug = args.find((a) => !String(a).startsWith('-')) || '';
  if (!slug) {
    err('Pass a public workspace slug. Example: atris treasury open-lab');
    return 1;
  }
  const request = deps.apiRequestJson || require('../utils/api').apiRequestJson;
  const res = await request(`/business/public/workspaces/${encodeURIComponent(slug)}/treasury`, {
    method: 'GET',
    retries: 0,
  });
  if (!res || !res.ok) {
    err(`Could not read treasury for "${slug}": ${errorText(res)}`);
    return 1;
  }
  const data = res.data || {};
  if (asJson) {
    log(JSON.stringify(data, null, 2));
    return 0;
  }
  log(`${data.name || slug} (${data.slug || slug}) treasury`);
  log(`  Funding mode: ${data.funding_mode || 'admin'}`);
  log(`  Balance: ${data.balance_credits ?? 0} credits (daily cap: ${data.daily_spend_cap_credits ?? 0}, min contribution: ${data.min_contribution_credits ?? 0})`);
  const contributors = Array.isArray(data.top_contributors) ? data.top_contributors : [];
  if (contributors.length) {
    log('  Top contributors:');
    for (const c of contributors) {
      log(`    - ${c.label}: ${c.credits} credits (${c.share_pct}%)`);
    }
  }
  return 0;
}

async function fundCommand(args = [], deps = {}) {
  const log = deps.log || console.log;
  const err = deps.err || console.error;
  if (wantsHelp(args)) {
    log('usage: atris fund <slug> <credits> [--request-id <id>] [--json]');
    log('');
    log('Pool purchased or earned sendable credits into a public workspace treasury (DAO or admin mode).');
    return 0;
  }
  const asJson = args.includes('--json');
  const { flags, positionals } = parseFlags(args, ['--request-id'], ['--json']);
  const slug = String((positionals && positionals[0]) || '').trim();
  const typed = String((positionals && positionals[1]) || '').trim();
  const amount = /^\d{1,9}$/.test(typed) ? Number(typed) : 0;
  if (!slug || amount <= 0) {
    if (typed) err(`"${typed}" is not an amount. use a whole number of credits, like 1000 (100 credits = $1).`);
    err('usage: atris fund <slug> <credits> [--request-id <id>]');
    return 1;
  }
  const requestId = String(flags['request-id'] || '').trim() || (deps.uuid ? deps.uuid() : crypto.randomUUID());

  const request = deps.apiRequestJson || require('../utils/api').apiRequestJson;
  const load = deps.loadCredentials || require('../utils/auth').loadCredentials;
  const creds = await load(request);
  const token = creds && typeof creds.token === 'string' ? creds.token.trim() : '';
  if (!token) {
    err(NOT_LOGGED_IN);
    return 1;
  }

  const res = await request(`/business/public/workspaces/${encodeURIComponent(slug)}/fund`, {
    method: 'POST',
    token,
    body: { amount_credits: amount, request_id: requestId },
    retries: 1, // the request id makes a repeat safe
  });
  if (!res || !res.ok) {
    err(`Could not fund "${slug}": ${errorText(res)}`);
    if (!res || !res.status || res.status >= 500) {
      err(`It may have gone through. To try again without paying twice: atris fund ${slug} ${amount} --request-id ${requestId}`);
    }
    return 1;
  }
  const data = res.data || {};
  if (asJson) {
    log(JSON.stringify(data, null, 2));
    return 0;
  }
  const replay = data.idempotent_replay ? ' (idempotent replay)' : '';
  log(`Funded ${data.slug || slug} with ${data.contributed_credits ?? amount} credits (${data.funding_mode || 'dao'} mode)${replay}.`);
  log(`  Treasury balance: ${data.treasury_balance ?? 0} credits (daily cap: ${data.daily_spend_cap_credits ?? 0})`);
  log(`  Request ID: ${data.request_id || requestId}`);
  if (data.alignment && data.alignment.mission) {
    log(`  Alignment: ${data.alignment.mission}`);
  }
  return 0;
}

module.exports = {
  joinAgentCommand,
  joinPublicCommand,
  alignmentCommand,
  treasuryCommand,
  fundCommand,
  isAgentJoin,
  isPublicJoin,
};
