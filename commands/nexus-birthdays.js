'use strict';

// atris nexus birthdays: every birthday on your people cards, soonest first.
// atris nexus birthdays --from-contacts [--save]: bring birthdays over from this Mac's Contacts.
//
// A birthday is your own `birthday` column (col_birthday in the card's private extras, as
// { v, by, at, src }), the same column atris nexus set writes and the web Today view reads.
// col_bday, col_dob and col_date_of_birth count too. Contacts is read on this Mac only and
// read-only. A birthday is brought over only onto a card that has none yet, and only when the
// match is sure: the same email, or the same full name held by exactly one card and one contact.
// Without --save nothing is written; the command shows what it would save.
//
// Backend (atrisos-backend routers/nexus_router.py, under /nexus):
//   GET   /people?limit=N&offset=M   your cards
//   PATCH /people/{id}/mine          { extra: { col_birthday: {...} } } merges one key

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const X = require('./nexus-experiments');

const { clean, plural } = X;
const SUBS = new Set(['birthdays', 'bdays']);
const HELP = [
  '  atris nexus birthdays               every birthday on your cards, soonest first',
  '  atris nexus birthdays --from-contacts [--save]   bring birthdays over from this Mac\'s Contacts (shows first, --save writes)',
];
const VALUES = new Set([]);
const SWITCHES = new Set(['json', 'help', 'from-contacts', 'save']);
const COLUMNS = ['col_birthday', 'col_bday', 'col_dob', 'col_date_of_birth'];
const KEY = 'col_birthday';
const SOURCE = 'Mac Contacts';
const NO_YEAR = new Set([1604, 1904]);
const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];
const SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const MOST_DAYS = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
const PAGE = 200;
const SHOW_MOST = 100;
const APPLE_EPOCH = Date.UTC(2001, 0, 1) / 1000;
// The same marks lib/task-core.js reads to tell an agent's shell from a person's.
const AGENT_MARKS = ['CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'CODEX_SANDBOX', 'CURSOR_AGENT', 'DEVIN_SESSION_ID'];

const leap = (y) => (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
const pad = (n) => String(n).padStart(2, '0');

// ---------------------------------------------------------------------------------------------
// Reading a birthday: the same rules as backend services/nexus_birthdays.py parse_birthday.

function made(month, day, year, thisYear) {
  if (!(month >= 1 && month <= 12) || !(day >= 1 && day <= MOST_DAYS[month - 1])) return null;
  const known = year != null && !NO_YEAR.has(year) && year >= 1900 && year <= thisYear;
  if (known && month === 2 && day === 29 && !leap(year)) return null;
  return { month, day, year: known ? year : null };
}

function monthOf(word) {
  const w = String(word).replace(/\.$/, '');
  if (w.length < 3) return 0;
  if (w === 'sept') return 9;
  const at = MONTHS.findIndex((m) => m.startsWith(w));
  return at + 1;
}

/** { month, day, year or null } from what a column holds, or null when it is not a day of the year. */
function parseBirthday(raw, thisYear = new Date().getUTCFullYear()) {
  if (raw && typeof raw === 'object') return parseBirthday(raw.v, thisYear);
  if (typeof raw !== 'string') return null;
  const s = raw.trim();
  if (!s || s.length > 40) return null;
  let m = /^(\d{4})-(\d{2})-(\d{2})(?:[T ].*)?$/.exec(s) || /^(\d{4})(\d{2})(\d{2})$/.exec(s);
  if (m) return made(+m[2], +m[3], +m[1], thisYear);
  m = /^--(\d{2})-?(\d{2})$/.exec(s);
  if (m) return made(+m[1], +m[2], null, thisYear);
  m = /^(\d{1,2})[/.-](\d{1,2})(?:[/.-](\d{4}|\d{2}))?$/.exec(s);
  if (m) {
    const a = +m[1];
    const b = +m[2];
    let year = m[3] === undefined ? null : +m[3];
    if (year != null && m[3].length === 2) year += year > thisYear % 100 ? 1900 : 2000;
    // Month first, as it is written here; a first number past 12 can only be the day.
    return a > 12 && b <= 12 ? made(b, a, year, thisYear) : made(a, b, year, thisYear);
  }
  const text = s.toLowerCase().replace(/,/g, ' ').replace(/\bof\b/g, ' ').replace(/(\d)(st|nd|rd|th)\b/g, '$1');
  const words = text.split(/\s+/).filter(Boolean);
  if (words.length < 2 || words.length > 3) return null;
  const year = words.length === 3 && /^\d{4}$/.test(words[2]) ? +words[2] : null;
  if (words.length === 3 && year == null) return null;
  if (/^\d{1,2}$/.test(words[1]) && monthOf(words[0])) return made(monthOf(words[0]), +words[1], year, thisYear);
  if (/^\d{1,2}$/.test(words[0]) && monthOf(words[1])) return made(monthOf(words[1]), +words[0], year, thisYear);
  return null;
}

/** The birthday a card holds, from the first birthday column that reads as one. */
function birthdayOf(card, thisYear) {
  const extra = (card && card.private && card.private.extra) || {};
  for (const key of COLUMNS) {
    if (extra[key] == null) continue;
    const b = parseBirthday(extra[key], thisYear);
    if (b) return b;
  }
  return null;
}

const hasBirthday = (card) => {
  const extra = (card && card.private && card.private.extra) || {};
  return COLUMNS.some((key) => extra[key] != null);
};

/** The day this birthday falls on in a year: 29 February is kept on 28 February in a short year. */
function fallsOn(b, year) {
  const day = b.month === 2 && b.day === 29 && !leap(year) ? 28 : b.day;
  return Date.UTC(year, b.month - 1, day);
}

/** Whole days from today to the next time this birthday comes round (0 is today). */
function daysUntil(b, today) {
  const start = Date.UTC(today.getFullYear(), today.getMonth(), today.getDate());
  let at = fallsOn(b, today.getFullYear());
  if (at < start) at = fallsOn(b, today.getFullYear() + 1);
  return { days: Math.round((at - start) / 86400000), year: new Date(at).getUTCFullYear() };
}

function whenWords(days) {
  if (days === 0) return 'today';
  if (days === 1) return 'tomorrow';
  return `in ${days} days`;
}

/** Every card with a birthday, soonest next birthday first. */
function upcoming(cards, today) {
  const thisYear = today.getFullYear();
  const rows = [];
  for (const card of cards) {
    const b = birthdayOf(card, thisYear);
    if (!b) continue;
    const next = daysUntil(b, today);
    const turns = b.year != null ? next.year - b.year : null;
    rows.push({
      id: card.id, name: clean(card.name) || 'Someone', month: b.month, day: b.day, year: b.year,
      in_days: next.days, turns: turns != null && turns > 0 && turns < 125 ? turns : null,
    });
  }
  return rows.sort((a, b) => a.in_days - b.in_days || a.name.localeCompare(b.name));
}

// ---------------------------------------------------------------------------------------------
// This Mac's Contacts, read-only.

function contactBooks(home = os.homedir()) {
  const root = path.join(home, 'Library', 'Application Support', 'AddressBook');
  const books = [];
  const sources = path.join(root, 'Sources');
  try {
    for (const dir of fs.readdirSync(sources)) {
      const file = path.join(sources, dir, 'AddressBook-v22.abcddb');
      if (fs.existsSync(file)) books.push(file);
    }
  } catch { /* no sources folder */ }
  const main = path.join(root, 'AddressBook-v22.abcddb');
  if (fs.existsSync(main)) books.push(main);
  return books;
}

const SEP = '\u001f';
const QUERY = [
  'select r.Z_PK, coalesce(r.ZFIRSTNAME, \'\'), coalesce(r.ZLASTNAME, \'\'), cast(r.ZBIRTHDAY as integer), coalesce(r.ZBIRTHDAYYEAR, \'\'),',
  '(select group_concat(e.ZADDRESSNORMALIZED, \',\') from ZABCDEMAILADDRESS e where e.ZOWNER = r.Z_PK)',
  'from ZABCDRECORD r where r.ZBIRTHDAY is not null;',
].join(' ');

/** One contact row as { name, emails, value }, value written the way the column keeps it. */
function contactFromRow(fields, thisYear) {
  const [, first, last, stamp, yearField, emails] = fields;
  const seconds = Number(stamp);
  if (!Number.isFinite(seconds)) return null;
  // Contacts keeps the day at 12:00 UTC, so the UTC date is the birthday.
  const d = new Date((APPLE_EPOCH + seconds) * 1000);
  const month = d.getUTCMonth() + 1;
  const day = d.getUTCDate();
  const y = Number(yearField) || d.getUTCFullYear();
  const b = made(month, day, y, thisYear);
  if (!b) return null;
  return {
    name: clean(`${first || ''} ${last || ''}`),
    emails: String(emails || '').split(',').map((e) => e.trim().toLowerCase()).filter(Boolean),
    value: b.year != null ? `${b.year}-${pad(month)}-${pad(day)}` : `${pad(month)}-${pad(day)}`,
  };
}

/** Every contact with a birthday on this Mac. Throws a plain message when Contacts cannot be read. */
function readContacts({ platform = process.platform, home = os.homedir(), run = execFileSync, thisYear = new Date().getFullYear() } = {}) {
  if (platform !== 'darwin') throw new Error('Bringing birthdays from Contacts works on a Mac only.');
  const books = contactBooks(home);
  if (!books.length) throw new Error('No Contacts found on this Mac.');
  const out = [];
  let readOne = false;
  for (const book of books) {
    let text;
    try {
      text = String(run('sqlite3', ['-readonly', '-separator', SEP, `file:${book}?mode=ro`, QUERY], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }));
    } catch {
      continue;
    }
    readOne = true;
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      const c = contactFromRow(line.split(SEP), thisYear);
      if (c) out.push(c);
    }
  }
  if (!readOne) throw new Error('Could not read Contacts. Let your terminal open Contacts in System Settings, Privacy and Security, then try again.');
  return out;
}

// ---------------------------------------------------------------------------------------------
// Matching contacts to cards: sure matches only.

const nameKey = (name) => clean(name).toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, ' ').replace(/\s+/g, ' ').trim();

/** { matches: [{ card, value, by }], counts } — a card gets a birthday only when one value is sure. */
function matchContacts(contacts, cards) {
  const byEmail = new Map();
  const byName = new Map();
  for (const c of contacts) {
    for (const e of c.emails) {
      if (!byEmail.has(e)) byEmail.set(e, new Set());
      byEmail.get(e).add(c.value);
    }
    const key = nameKey(c.name);
    if (key.includes(' ')) {
      if (!byName.has(key)) byName.set(key, new Set());
      byName.get(key).add(c.value);
    }
  }
  const cardsByName = new Map();
  for (const card of cards) {
    const key = nameKey(card.name);
    if (key) cardsByName.set(key, (cardsByName.get(key) || 0) + 1);
  }
  const matches = [];
  let had = 0;
  let unsure = 0;
  for (const card of cards) {
    const email = clean(card.private && card.private.email).toLowerCase();
    const key = nameKey(card.name);
    let values = null;
    let by = '';
    if (email && byEmail.has(email)) { values = byEmail.get(email); by = 'email'; }
    else if (key && byName.has(key)) {
      if (cardsByName.get(key) !== 1) { unsure += 1; continue; }
      values = byName.get(key);
      by = 'name';
    }
    if (!values) continue;
    if (hasBirthday(card)) { had += 1; continue; }
    if (values.size !== 1) { unsure += 1; continue; }
    matches.push({ card, value: [...values][0], by });
  }
  return { matches, had, unsure };
}

// ---------------------------------------------------------------------------------------------

function dayWords(month, day) {
  return `${SHORT[month - 1]} ${day}`;
}

function agentShell(env) {
  return AGENT_MARKS.some((mark) => String(env[mark] || '').trim() !== '');
}

async function everyone(api) {
  const all = [];
  for (let offset = 0; offset < 100000; offset += PAGE) {
    const data = await api.get(`/nexus/people?limit=${PAGE}&offset=${offset}`);
    const page = Array.isArray(data.people) ? data.people : [];
    all.push(...page);
    const total = Number(data.total);
    if (!page.length || page.length < PAGE || (Number.isFinite(total) && all.length >= total)) break;
  }
  return all;
}

async function run(ctx) {
  const { log, err } = ctx;
  const raw = ctx.rawArgs || [];
  const json = raw.some((a) => String(a) === '--json');
  const out = (data) => log(JSON.stringify(data));
  const fail = (message, code = 1) => {
    if (json) out({ ok: false, error: clean(message) });
    else err(clean(message));
    return code;
  };
  const parsed = X.parse(raw, VALUES, SWITCHES);
  if (parsed.error) return fail(parsed.error, 2);
  if (parsed.flags.help) { log(HELP.join('\n')); return 0; }
  if (parsed.words.length > 1) return fail('atris nexus birthdays takes no name. To set one: atris nexus set "<name>" birthday <day>', 2);
  const fromContacts = !!parsed.flags['from-contacts'];
  if (parsed.flags.save && !fromContacts) return fail('--save goes with --from-contacts.', 2);
  const now = ctx.now || new Date();
  const env = ctx.env || process.env;

  // Read Contacts before signing in, so a Mac that cannot read them says so first.
  let contacts = [];
  if (fromContacts) {
    try {
      contacts = await (ctx.readContacts || readContacts)({ thisYear: now.getFullYear() });
    } catch (error) {
      return fail(error && error.message);
    }
  }

  let token;
  try {
    ({ token } = await ctx.getToken());
  } catch (error) {
    return fail(error && error.message);
  }
  if (!token) return fail(ctx.notLoggedIn || 'Sign in first: atris login');
  const api = X.serviceApi(ctx.request, token);

  try {
    const cards = await everyone(api);

    if (!fromContacts) {
      const rows = upcoming(cards, now);
      if (json) { out({ ok: true, total: rows.length, birthdays: rows }); return 0; }
      if (!rows.length) {
        log(`No birthdays on your ${plural(cards.length, 'card', 'cards')} yet.`);
        log('Bring them over from this Mac: atris nexus birthdays --from-contacts');
        return 0;
      }
      log(`${plural(rows.length, 'birthday', 'birthdays')} on your cards, soonest first:`);
      for (const r of rows.slice(0, SHOW_MOST)) {
        log(`  ${r.name}: ${dayWords(r.month, r.day)}, ${whenWords(r.in_days)}${r.turns ? `, turns ${r.turns}` : ''}`);
      }
      if (rows.length > SHOW_MOST) log(`Showing ${SHOW_MOST} of ${rows.length}. Add --json for everyone.`);
      return 0;
    }

    const { matches, had, unsure } = matchContacts(contacts, cards);
    const save = !!parsed.flags.save;
    const by = agentShell(env) ? String(env.ATRIS_MEMBER || 'helper').slice(0, 40) : 'you';
    let saved = 0;
    if (save) {
      for (const m of matches) {
        const value = { v: m.value, by, at: now.toISOString(), src: SOURCE };
        try {
          await api.patch(`/nexus/people/${encodeURIComponent(m.card.id)}/mine`, { extra: { [KEY]: value } });
        } catch (error) {
          return fail(`Saved ${saved} of ${matches.length}, then stopped: ${error && error.message} Run it again to save the rest.`);
        }
        saved += 1;
      }
    }
    const rows = matches.map((m) => {
      const b = parseBirthday(m.value, now.getFullYear());
      return { id: m.card.id, name: clean(m.card.name) || 'Someone', birthday: m.value, matched_by: m.by, day: dayWords(b.month, b.day) };
    }).sort((a, b) => a.name.localeCompare(b.name));
    if (json) {
      out({ ok: true, contacts_with_birthday: contacts.length, cards: cards.length, matches: rows, already_had: had, unsure, saved });
      return 0;
    }
    log(`${plural(contacts.length, 'contact has', 'contacts have')} a birthday on this Mac.`);
    if (!rows.length) {
      log(had ? `The ${plural(had, 'person', 'people')} they match already ${had === 1 ? 'has' : 'have'} one on your cards.` : 'None of them match one of your cards for sure.');
      return 0;
    }
    log(`${plural(rows.length, 'matches one of your cards', 'match one of your cards')}${save ? ' and ' + (rows.length === 1 ? 'is' : 'are') + ' saved' : ''}:`);
    for (const r of rows.slice(0, SHOW_MOST)) log(`  ${r.name}: ${r.day}${r.matched_by === 'email' ? ' (same email)' : ''}`);
    if (rows.length > SHOW_MOST) log(`Showing ${SHOW_MOST} of ${rows.length}. Add --json for everyone.`);
    if (had) log(`Left alone: ${plural(had, 'card', 'cards')} that already ${had === 1 ? 'has' : 'have'} a birthday.`);
    if (unsure) log(`Skipped: ${plural(unsure, 'name', 'names')} held by more than one card or contact, so the match is not sure.`);
    if (!save) log('Nothing is saved yet. To save these: atris nexus birthdays --from-contacts --save');
    else log('Each one is marked as from Mac Contacts. Take one off: atris nexus unset "<name>" birthday');
    return 0;
  } catch (error) {
    return fail(error && error.message);
  }
}

module.exports = { SUBS, HELP, run, parseBirthday, upcoming, daysUntil, contactFromRow, readContacts, matchContacts, agentShell, everyone };
