'use strict';

// atris nexus doubles: cards that look like the same person twice (same email, same LinkedIn,
// or same name at the same company), older card first. Reads only; merging stays on the Nexus screen.
//
// Backend (atrisos-backend routers/nexus_router.py, under /nexus):
//   GET /people/duplicates?limit=N   {pairs: [{keep, drop, reasons, cards: [{id, name, company_name}]}], total, capped}

const X = require('./nexus-experiments');

const { clean, plural } = X;
const SUBS = new Set(['doubles', 'duplicates', 'dupes']);
const HELP = ['  atris nexus doubles [--limit N]   people saved twice, older card first; merge them on the Nexus screen'];
const VALUES = new Set(['limit']);
const SWITCHES = new Set(['json', 'help']);
const LIMIT_DEFAULT = 20;
const LIMIT_MOST = 500;
const REASONS = { same_email: 'same email', same_linkedin: 'same LinkedIn', same_name_and_company: 'same name and company' };

function cardWords(card) {
  if (!card || typeof card !== 'object') return '';
  const name = clean(card.name) || 'no name';
  const company = clean(card.company_name);
  return company ? `${name} (${company})` : name;
}

function pairLine(pair) {
  const cards = Array.isArray(pair.cards) ? pair.cards : [];
  const reasons = (Array.isArray(pair.reasons) ? pair.reasons : []).map((r) => REASONS[clean(r)] || clean(r)).filter(Boolean);
  return `  ${cardWords(cards[0])} and ${cardWords(cards[1])}: ${reasons.join(', ') || 'looks alike'}`;
}

async function run(ctx) {
  const { log, err } = ctx;
  const raw = ctx.rawArgs || [];
  const json = raw.some((a) => String(a) === '--json');
  const fail = (message, code = 1) => {
    if (json) log(JSON.stringify({ ok: false, error: clean(message) }));
    else err(clean(message));
    return code;
  };
  const parsed = X.parse(raw, VALUES, SWITCHES);
  if (parsed.error) return fail(parsed.error, 2);
  if (parsed.flags.help) { log(HELP.join('\n')); return 0; }
  const limit = parsed.flags.limit !== undefined ? X.whole(parsed.flags.limit, 1, LIMIT_MOST) : LIMIT_DEFAULT;
  if (limit === null) return fail(`--limit takes a whole number from 1 to ${LIMIT_MOST}.`, 2);

  let token;
  try {
    ({ token } = await ctx.getToken());
  } catch (error) {
    return fail(error && error.message);
  }
  if (!token) return fail(ctx.notLoggedIn || 'Sign in first: atris login');
  const api = X.serviceApi(ctx.request, token);

  try {
    const data = await api.get(`/nexus/people/duplicates?limit=${limit}`);
    if (json) { log(JSON.stringify({ ok: true, ...data })); return 0; }
    const pairs = (Array.isArray(data && data.pairs) ? data.pairs : []).filter((p) => p && typeof p === 'object');
    if (!pairs.length) { log('No one is saved twice.'); return 0; }
    const total = Number.isFinite(Number(data.total)) ? Number(data.total) : pairs.length;
    log(`${plural(total, 'person looks', 'people look')} saved twice.`);
    for (const pair of pairs) log(pairLine(pair));
    log('Merge them on the Nexus screen, where you pick which card stays.');
    return 0;
  } catch (error) {
    return fail(error && error.message);
  }
}

module.exports = { SUBS, HELP, run, pairLine };
