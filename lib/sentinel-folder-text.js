'use strict';

// What Sentinel's folder check looks for in words: secrets left open, links
// that lie, and text people cannot see. Used by lib/sentinel-folder.js for
// plain files and by lib/sentinel-folder-files.js for what it unpacks.
//
// add(rule, hit) reports a problem. key is the thing that was found, so a
// person's "this is fine" follows it when lines move and ends when it
// changes. It goes through a keyed hash and is never kept, and detail is a
// count or a name, so a hit never tells the secret.
//
// Where a published check exists it decides: card numbers by their check
// digit, wallet phrases and keys by their checksum (BIP-39, Base58Check).

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const url = require('url');
const scan = require('./security-scan');
const agents = require('./sentinel-agents');
const shapes = require('./sentinel-secret-shapes');

// The services behind the key shapes in lib/security-scan.js.
const KEY_OWNER = { 'aws-access-key-id': 'Amazon Web Services', 'github-token': 'GitHub', 'slack-token': 'Slack', 'slack-webhook': 'Slack', 'openai-key': 'OpenAI', 'anthropic-key': 'Anthropic', 'google-api-key': 'Google', 'stripe-key': 'Stripe', 'npm-token': 'npm', 'sendgrid-key': 'SendGrid', 'gitlab-token': 'GitLab', 'huggingface-token': 'Hugging Face', 'digitalocean-token': 'DigitalOcean', 'shopify-token': 'Shopify', 'render-key': 'Render', 'google-client-secret': 'Google', 'telegram-bot-token': 'Telegram', 'atris-key': 'Atris', 'private-key': 'a private key' };

const CODE_EXT = /\.(?:[cm]?[jt]sx?|py|rb|go|java|kt|php|swift|c|cc|cpp|h|cs|rs|sh|bash|zsh|ps1|sql|vue|svelte|scala|lua|pl|r|ipynb)$/i;
const DATA_EXT = /\.(?:json|jsonl|ya?ml|xml|log|lock|toml|patch|diff)$/i;

// A name a stranger chose, safe to show: one line, no control or direction
// characters, and short. The end stays, because the file ending is there.
function cleanName(name, max = 120) {
  const t = [...String(name || '').replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\s]+/gu, ' ').trim()];
  return t.length > max ? `${t.slice(0, max - 30).join('')}...${t.slice(-27).join('')}` : t.join('');
}

function lineAt(text, i) { let n = 1; for (let k = text.indexOf('\n'); k !== -1 && k < i; k = text.indexOf('\n', k + 1)) n += 1; return n; }
// The same for places asked in order, without counting from the top each time.
function liner(text) { let n = 1; let k = text.indexOf('\n'); return (i) => { for (; k !== -1 && k < i; k = text.indexOf('\n', k + 1)) n += 1; return n; }; }

// ---------------------------------------------------------------- passwords

const PASSWORD = 'password|passcode|passphrase|contrase[nñ]a|mot de passe|passwort|kennwort|senha|wachtwoord|parola(?: d\'ordine)?|has[lł]o|пароль|密码|パスワード|비밀번호';
const PASSWORD_HEAD = new RegExp(`^(?:${PASSWORD}|passwd|pwd|pw)s?$`, 'i');
// "Pass" is a password beside a login column and a test result anywhere else.
const SHORT_HEAD = /^(?:pass|pin(?: code)?)$/i;
const LOGIN_HEAD = /^(?:user(?: ?name| ?id)?|login|email|e-mail|account|site|website|url|service|benutzer(?:name)?|usuario|utilisateur)$/i;
const NOT_A_PASSWORD = /^(?:-+|n\/?a|none|null|same|see .*|ask .*|tbd|\*+|x+|•+|yes|no|unknown|changed|reset|sso|google|1password|bitwarden|lastpass|dashlane|keychain|vault|in .*|\?+|pass(?:ed)?|fail(?:ed)?|ok|required|optional|string|text)$/i;
const SAID_PASSWORD = new RegExp(`(?<![\\p{L}\\p{N}_-])(?:(?:${PASSWORD})s?(?:\\s+(?:for|to|of|on|at|de|para|pour|für|del|della)\\s+[\\p{L}\\p{N} .@'’-]{1,40}?)?(?:\\s+(?:is|es|est|ist|è|é)(?:\\s+now)?\\s|\\s*[:=：]|\\s+[–-]\\s)|(?:pw|pwd|passwd)\\s*[:=])\\s*["'“‘\`]?([^\\s"'”’\`,;]{4,64})`, 'giu');
// "pass: x" is a test result unless a login sits beside it.
const PASS_AFTER_LOGIN = /(?<![\p{L}\p{N}_-])(?:user(?: ?name| ?id)?|login|e-?mail|usr|uid)\s*[:=]\s*\S+[\s\S]{0,60}?(?<![\p{L}\p{N}_-])pass\s*[:=]\s*["'“‘`]?([^\s"'”’`,;]{4,64})/giu;
// "Login is maria.lopez / Tulip#88"
const LOGIN_PAIR = /(?<![\p{L}\p{N}_-])(?:log-?in|sign-?in|credentials?|username(?: and |\/)password|user\/pass(?:word)?|creds?)\s*(?:is|are|[:=–-])\s*(\S{3,64})\s*(?:\/|\||,|and|&)\s*["'“‘`]?([^\s"'”’`,;]{4,64})/giu;
const DOOR_CODE = /\b(?:pin(?: ?code)?|(?:alarm|door|gate|safe|garage|entry|locker|override|unlock|voicemail|access)(?: ?code| ?pin| combination)|combination)\b(?:\s+(?:is|for (?:the )?\w+ is))?\s*[:=]?\s*(\d{4,8}|\d{1,2}(?:-\d{1,2}){2,3})(?!\d)/i;

// A word after "password is" is a password when it could not be a plain
// word: it mixes letters with digits or signs.
function couldBePassword(v) {
  if (/\.\.\.|\($/.test(String(v))) return false;
  const s = String(v || '').replace(/[.,;:!?)]+$/, '');
  if (s.length < 4 || NOT_A_PASSWORD.test(s) || shapes.namesASecret(s) || /^https?:|^www\.|^\/|[<>{}$[\]]/i.test(s)) return false;
  if (/^[\w.+-]+@[\w-]+\.\w+$/.test(s)) return false;
  if (!scan.secretQuality(s, { password: true }, '').ok && s.length >= 6) return false;
  return /\p{L}/u.test(s) && /[^\p{L}.'-]/u.test(s);
}

// "your_password", "[password]", "${DB_PASS}": the name of a password.
function onlyNamesIt(ruleId, line) {
  const rule = scan.SECRET_RULES.find((r) => r.id === ruleId);
  return [...line.matchAll(new RegExp(rule.re.source, `${rule.re.flags}g`))].every((m) => {
    const v = String([].concat(rule.valueGroup || 1).map((g) => m[g]).find(Boolean) || '');
    return shapes.isReference(v) || shapes.namesASecret(v) || /^\[.*\]$|^~?\/|^\$\(|\($/.test(v) || NOT_A_PASSWORD.test(v)
      || (/^cvs:/i.test(m[0]) && v.split(':').length === 2); // cvs://:pserver:name@host holds a way in and a name
  });
}

function cells(line, sep) {
  const out = [];
  let cur = '';
  let quoted = false;
  for (let i = 0; i < line.length; i += 1) {
    const c = line[i];
    if (c === '"') { if (quoted && line[i + 1] === '"') { cur += '"'; i += 1; } else quoted = !quoted; } else if (c === sep && !quoted) { out.push(cur.trim()); cur = ''; } else cur += c;
  }
  out.push(cur.trim());
  return out;
}

// Tables with a column of one kind. A run of lines that hold the separator
// is one table, and its first line with two filled cells is the header.
// Returns those values, and where the first one is.
function columnRows(lines, sep, isHead, isValue) {
  const found = { all: [], line: 0 };
  let col = -1;
  let inside = false;
  lines.forEach((line, i) => {
    if (!line.includes(sep)) { inside = false; col = -1; return; }
    const row = cells(line, sep).map((c) => c.replace(/^[*_`#\s]+|(?<![*_`:\s])[*_`:\s]+$/g, ''));
    if (!inside) {
      if (row.filter(Boolean).length < 2) return;
      inside = true;
      col = row.findIndex((h) => isHead(h, row));
      return;
    }
    if (col === -1 || !isValue(row[col] || '')) return;
    found.all.push(row[col]);
    found.line = found.line || i + 1;
  });
  return found.all.length ? found : null;
}
const passwordHead = (h, row) => PASSWORD_HEAD.test(h) || (SHORT_HEAD.test(h) && row.some((x) => LOGIN_HEAD.test(x)));
const passwordCell = (v) => v.length > 2 && !NOT_A_PASSWORD.test(v) && !/^[-:]+$|^<.*>$|^\[.*\]$/.test(v) && !/\s\S+\s/.test(v);

// Sign-in backup codes: a label, then five or more codes of one shape.
const BACKUP_LABEL = /\b(?:backup|recovery|emergency|one[- ]time|scratch)\s+codes?\b/i;
function backupCodes(line, lines, i) {
  const label = BACKUP_LABEL.exec(line);
  if (!label) return '';
  const near = [line.slice(label.index + label[0].length), ...lines.slice(i + 1, i + 16).map((l) => l.slice(0, WIDE))].join(' ');
  const kinds = {};
  for (const t of near.split(/[\s,;|]+/)) {
    if (t.length < 8 || !/^(?=.*\d)[a-z0-9]{4,10}(?:-[a-z0-9]{4,10})*$/i.test(t)) continue;
    const k = /^[\d-]+$/.test(t) ? t.replace(/\d/g, '9') : t.replace(/[a-z0-9]/gi, '*');
    kinds[k] = [...(kinds[k] || []), t];
  }
  return (Object.values(kinds).find((all) => all.length >= 5) || []).join();
}

// ---------------------------------------------------------------- numbers

function luhn(d) {
  let sum = 0;
  for (let i = 0; i < d.length; i += 1) { let n = Number(d[d.length - 1 - i]); if (i % 2) { n *= 2; if (n > 9) n -= 9; } sum += n; }
  return sum % 10 === 0;
}
// Numbers card companies publish for testing.
const TEST_CARD = /^(?:4242424242424242|4000\d{12}|5555555555554444|5200828282828210|5105105105105100|2223003122003222|378282246310005|371449635398431|6011111111111117|6011000990139424|3530111333300000|3566002020360505|4111111111111111|4012888888881881|4222222222222|30569309025904|38520000023237)$/;
const CARD = /(?<![\d.\-/])(?:4\d{3}|5[1-5]\d{2}|2[2-7]\d{2}|6011|65\d{2})([ .\u00a0\u2009-]{1,2})\d{4}\1\d{4}\1\d{4}(?![\d-])|(?<![\d.\-/])3[47]\d{2}([ .\u00a0\u2009-]{1,2})\d{6}\2\d{5}(?![\d-])/g;
const CARD_PLAIN = /(?<![\w.\-/])(?:4\d{15}|5[1-5]\d{14}|2[2-7]\d{14}|3[47]\d{13}|6011\d{12}|65\d{14})(?![\w-])/g;
const CARD_WORD = /\b(?:card|cc|credit|debit|visa|mastercard|amex|cvv|cvc|tarjeta|carte bancaire|kreditkarte|cart[aã]o)\b/i;
const cardsIn = (line, said) => (line.match(CARD) || []).concat(said ? line.match(CARD_PLAIN) || [] : []).map((h) => h.replace(/\D/g, '')).filter((d) => !TEST_CARD.test(d) && new Set(d).size > 3);

// US social security numbers. Written with dashes they stand out; any other
// way they need their label or their column.
const SSN = /(?<![\d-])(?!000|666|9\d\d)\d{3}-(?!00)\d{2}-(?!0000)\d{4}(?![\d-])/g;
const SSN_NAME = 'ssn|social security(?: number| no\\.?| #)?|social(?: number| no\\.?| #)|soc\\.? ?sec\\.?(?: no\\.?)?|taxpayer id\\w*|itin';
const SSN_SAID = new RegExp(`(?<![\\p{L}\\p{N}])(?:${SSN_NAME}|social)\\s*(?:is|[:#=–-])?\\s*(?!000|666|9\\d\\d)(\\d{3}[ .-]?(?!00)\\d{2}[ .-]?(?!0000)\\d{4})(?![\\d-])`, 'giu');
const SSN_WORD = new RegExp(`(?<![\\p{L}\\p{N}])(?:${SSN_NAME})(?![\\p{L}\\p{N}])`, 'iu');
const ssnHead = (h) => new RegExp(`^(?:${SSN_NAME}|social|tax id)$`, 'i').test(h);
const ssnCell = (v) => /^(?!000|666|9\d\d)\d{3}[ .-]?(?!00)\d{2}[ .-]?(?!0000)\d{4}$/.test(v);

// National numbers of other countries. Each needs its name beside it or above
// its column, and passes the check its country publishes, if there is one.
const digitsOf = (v) => [...v.replace(/\D/g, '')].map(Number);
const total = (d, weight) => d.reduce((n, x, i) => n + x * weight(i), 0);
const cpf = (v) => { const d = digitsOf(v); return new Set(d).size > 1 && [9, 10].every((n) => ((total(d.slice(0, n), (i) => n + 1 - i) * 10) % 11) % 10 === d[n]); };
const nhs = (v) => { const d = digitsOf(v); return (11 - (total(d.slice(0, 9), (i) => 10 - i) % 11)) % 11 === d[9]; };
const steuer = (v) => { const d = digitsOf(v); const last = d.pop(); return (11 - d.reduce((p, x) => ((((p + x) % 10) || 10) * 2) % 11, 10)) % 10 === last; };
const nir = (v) => { const d = v.replace(/\D/g, ''); return 97 - (Number(d.slice(0, 13)) % 97) === Number(d.slice(13)); };
const dni = (v) => { const t = v.replace(/[^\dA-Z]/gi, '').toUpperCase(); return 'TRWAGMYFPDXBNJZSQVHLCKE'[Number(t.slice(0, -1).replace(/^[XYZ]/, (c) => 'XYZ'.indexOf(c))) % 23] === t.slice(-1); };
// Aadhaar uses the Verhoeff check: a turn or a flip of a five-sided shape.
const turn = (a, b) => (a < 5 ? (b < 5 ? 0 : 5) + ((a + b) % 5) : (b < 5 ? 5 : 0) + ((a - b + 10) % 5));
const aadhaar = (v) => digitsOf(v).reverse().reduce((sum, x, i) => { let n = x; for (let k = i % 8; k > 0; k -= 1) n = [1, 5, 7, 6, 2, 8, 3, 0, 9, 4][n]; return turn(sum, n); }, 0) === 0;
const NATIONAL = [
  ['cpf', '\\d{3}\\.?\\d{3}\\.?\\d{3}-?\\d{2}', cpf],
  ['aadhaa?r|uidai|आधार', '[2-9]\\d{3}[ -]?\\d{4}[ -]?\\d{4}', aadhaar],
  ['pan', '[A-Z]{3}[ABCFGHJKLPT][A-Z]\\d{4}[A-Z]', null],
  ['dni|nie|nif', '(?:[XYZ][ -]?\\d{7}|\\d{8})[ -]?[A-Z]', dni],
  ['codice fiscale|cod\\.? ?fisc\\.?', '[A-Z]{6}\\d{2}[A-EHLMPRST]\\d{2}[A-Z]\\d{3}[A-Z]', null],
  ['national insurance|ni|nino', '[A-CEGHJ-PR-TW-Z]{2} ?\\d{2} ?\\d{2} ?\\d{2} ?[A-D]', null],
  ['nhs', '\\d{3}[ -]?\\d{3}[ -]?\\d{4}', nhs],
  ['sin|social insurance', '\\d{3}[ -]?\\d{3}[ -]?\\d{3}', (v) => luhn(v.replace(/\D/g, ''))],
  ['steuer-?(?:id|identifikationsnummer)|idnr\\.?', '[1-9]\\d ?\\d{3} ?\\d{3} ?\\d{3}', steuer],
  ['s[eé]curit[eé] sociale|n° ?s[eé]cu|nir|insee', '[12] ?\\d{2} ?\\d{2} ?\\d{2} ?\\d{3} ?\\d{3} ?\\d{2}', nir],
].map(([name, shape, check]) => ({
  said: new RegExp(`(?<![\\p{L}\\p{N}])(?:${name})(?: ?(?:number|n[uú]mero|nummer|no|nr|n°|card))?(?![\\p{L}\\p{N}])[^\\p{L}\\p{N}\\n]{0,12}(${shape})(?![\\p{L}\\p{N}])`, 'giu'),
  head: new RegExp(`^(?:${name})(?: ?(?:number|n[uú]mero|nummer|no|nr))?$`, 'iu'),
  cell: new RegExp(`^${shape}$`, 'i'),
  ok: check || (() => true),
}));

// ---------------------------------------------------------------- wallets

let walletList = null;
function wordNumber(w) {
  if (!walletList) walletList = new Map(fs.readFileSync(path.join(__dirname, 'sentinel-wallet-words.txt'), 'utf8').trim().split('\n').map((x, i) => [x, i]));
  return walletList.get(w);
}

// BIP-39: each word stands for 11 bits, and the last bits are a checksum of
// the others. One random word list in sixteen passes with 12 words.
function phraseChecks(words) {
  const bits = words.map((w) => wordNumber(w).toString(2).padStart(11, '0')).join('');
  const check = words.length / 3;
  const data = Buffer.from(bits.slice(0, bits.length - check).match(/.{8}/g).map((b) => parseInt(b, 2)));
  return crypto.createHash('sha256').update(data).digest()[0].toString(2).padStart(8, '0').slice(0, check) === bits.slice(-check);
}

const PHRASE_LABEL = /\b(?:seed|recovery|mnemonic|wallet)[ -]?(?:phrase|words?|seed|recovery|backup|key)\b|\b(?:secret|backup)[ -]?(?:phrase|words?|recovery)\b|\bmnemonic\b|\b(?:frase|palabras|palavras|parole|phrase|mots?) (?:semilla|semente|seme|secret[ao]s?|secr[eè]te?s?|de (?:recuperaci[oó]n|recupera[cç][aã]o|r[eé]cup[eé]ration|respaldo)|di recupero)|wiederherstellungs(?:phrase|w[oö]rter)|herstelzin|助记词|リカバリーフレーズ|복구 문구/i;
const PHRASE_SIZES = [12, 15, 18, 21, 24];
// A phrase in another language has no word list here, so its label and its
// shape decide: the right number of words and none of a sentence's glue.
const GLUE = /^(?:de|la|el|los|las|y|en|que|un|una|le|les|et|des|du|der|die|das|und|il|di|e|o|os|as|da|do|het|een|van|the|of|and|to|a|in|is|for)$/i;

// Twelve short words in a row with nothing longer or shorter between them.
// Sentences break this at once, so most files skip the slow look below.
const WORD_RUN = /(?:(?:^|[\s|,.:;)#"'“-])(?:\d{1,2}[.):-]?\s*)?[a-z]{3,8}(?=[\s|,.;"'”]|$)[\s|,.;"'”]*){12}/gi;

// "1. word 2. word" up to a phrase's length with nothing between, so no list
// of words is needed. Not every wallet uses the common one.
function numberedWords(block) {
  const all = [...block.matchAll(/(?<![\p{L}\p{N}])#?(\d{1,2})[.):-]?[ \t]*(\p{L}{3,12})(?![\p{L}\p{N}])[\s|,;.]*/gu)];
  const from = all.findIndex((m) => m[1] === '1');
  if (from === -1) return '';
  let to = from;
  while (all[to + 1] && all[to].index + all[to][0].length === all[to + 1].index) to += 1;
  const run = all.slice(from, to + 1).sort((a, b) => a[1] - b[1]);
  return PHRASE_SIZES.includes(run.length) && run.every((m, i) => Number(m[1]) === i + 1) && new Set(run.map((m) => m[2])).size > run.length - 3 ? run.map((m) => m[2]).join(' ') : '';
}

// Finds phrases written on one line, one word a line, one a cell or in a
// numbered grid. They start and end where a line, cell or label does.
// Returns [{ line, words }].
function walletPhrases(text, lines) {
  const near = new Set();
  const line0 = liner(text);
  for (const m of text.matchAll(WORD_RUN)) {
    let n = 0;
    if (!text.slice(m.index, m.index + m[0].length + 200).toLowerCase().match(/[a-z]+/g).some((w) => { n = wordNumber(w) === undefined ? 0 : n + 1; return n === 12; })) continue;
    const from = line0(m.index) - 1;
    for (let i = from - 1, to = from + m[0].split('\n').length + 24; i <= to; i += 1) near.add(i);
  }
  const out = [];
  if (PHRASE_LABEL.test(text)) lines.forEach((l, i) => {
    if (!PHRASE_LABEL.test(l)) return;
    for (let k = i; k < i + 30; k += 1) near.add(k);
    const words = numberedWords(lines.slice(i, i + 30).map((x) => x.slice(0, WIDE)).join('\n'));
    if (words) out.push({ line: i + 1, words });
  });
  if (out.length) return out;
  if (!near.size) return out;
  let run = [];
  let label = -100;
  const listed = (words) => words.join() === [...words].sort().join();
  const test = () => {
    // Numbers beside the words give their order, whatever the layout.
    const numbered = run.filter((t) => t.n);
    if (PHRASE_SIZES.includes(numbered.length) && new Set(numbered.map((t) => t.n)).size === numbered.length) {
      const words = [...numbered].sort((a, b) => a.n - b.n).map((t) => t.w);
      if (phraseChecks(words)) return numbered[0].line;
    }
    for (let i = 0; i + 12 <= run.length; i += 1) {
      if (!run[i].start) continue;
      for (const n of PHRASE_SIZES) {
        const part = run.slice(i, i + n);
        if (part.length < n || !part[n - 1].end) continue;
        const words = part.map((t) => t.w);
        if (!listed(words) && (phraseChecks(words) || (part[0].line - label < 30 && part[0].line >= label && new Set(words).size > n - 3))) return part[0].line;
      }
    }
    return 0;
  };
  for (let i = 0; i <= lines.length; i += 1) {
    const line = near.has(i) ? lines[i] : undefined;
    if (line === undefined && !run.length) continue;
    if (line !== undefined && PHRASE_LABEL.test(line)) label = i + 1;
    for (const cell of line === undefined ? ['\u0000'] : line.split(/\t|\||\s{3,}/)) {
      const words = [...cell.replace(/^[^:]{0,80}:(?=\s*\S)/, ' ').matchAll(/(?:#?(\d{1,2})[.):-]?\s*)?(\S+)/g)].filter((m) => !/^#?\d{1,2}[.):-]?$/.test(m[2]));
      if (words.length >= 12 && PHRASE_SIZES.includes(words.length) && i + 1 - label < 4 && words.every((m) => /^\p{L}{3,12}$/u.test(m[2]) && !GLUE.test(m[2])) && new Set(words.map((m) => m[2])).size === words.length && !listed(words.map((m) => m[2]))) { out.push({ line: i + 1, words: words.map((m) => m[2]).join(' ') }); run = []; continue; }
      for (const [k, m] of words.entries()) {
        const w = m[2].replace(/[.,;"'”]+$/, '').replace(/^["'“]+/, '').toLowerCase();
        if (wordNumber(w) !== undefined) { run.push({ w, n: Number(m[1]) || 0, line: i + 1, start: k === 0 || Boolean(m[1]), end: k === words.length - 1 || /[.;"'”]$/.test(m[2]) }); continue; }
        const hit = run.length >= 12 ? test() : 0;
        if (hit) out.push({ line: hit, words: run.map((t) => t.w).join(' ') });
        run = [];
      }
    }
  }
  return out;
}

const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
// Base58Check: the last four bytes are a double SHA-256 of the rest.
function base58Checks(s) {
  let n = 0n;
  for (const c of s) { const i = B58.indexOf(c); if (i === -1) return null; n = n * 58n + BigInt(i); }
  let hex = n.toString(16);
  if (hex.length % 2) hex = `0${hex}`;
  const b = Buffer.from(hex, 'hex');
  const sha = (x) => crypto.createHash('sha256').update(x).digest();
  return b.length > 8 && sha(sha(b.subarray(0, -4))).subarray(0, 4).equals(b.subarray(-4)) ? b.subarray(0, -4) : null;
}
const COIN_KEY = /(?<![1-9A-Za-z])(?:[5KL9c][1-9A-HJ-NP-Za-km-z]{50,51}|[xyztuv]prv[1-9A-HJ-NP-Za-km-z]{107})(?![1-9A-Za-z])/g;
const HEX_KEY = /(?<![0-9a-fx])(?:0x)?[0-9a-f]{64}(?![0-9a-f])/i;
const COIN_WORD = /\b(?:private|secret)\s+key\b|\bclave privada\b|\bcl[eé] priv[eé]e\b|\b0x[0-9a-f]{40}\b/i;
function coinKey(line, before) {
  const own = (line.match(COIN_KEY) || []).find((k) => { const b = base58Checks(k); return b && (b[0] === 0x80 || b[0] === 0xef || b.length === 78); });
  return own || (COIN_WORD.test(`${before} ${line}`) && (HEX_KEY.exec(line) || [])[0]) || '';
}

// ---------------------------------------------------------------- secrets in a text

// Most files never use any of these words, so each slower look below runs
// only in a file that has the word it hangs on.
const SAYS_PASSWORD = /pass|pwd|\bpw\b|contrase|kennwort|senha|wachtwoord|parola|has[l\u0142]o|log-?in|sign-?in|cred|[\u0400-\u04ff\u3000-\u9fff\uac00-\ud7af]/i;
const SAYS_CODE = /\bpin\b|\bcode\b|\bcombination\b/i;
const COIN_SHAPE = /[0-9a-f]{64}|[5KL9c][1-9A-HJ-NP-Za-km-z]{50}|[xyztuv]prv[1-9A-HJ-NP-Za-km-z]/i;
const SSN_SHAPE = /\d{3}[ .-]?\d{2}[ .-]?\d{4}/;

// A very long line is read in pieces that overlap, so a line built to make a
// pattern slow costs no more than any other text of its size.
const WIDE = 4000;
const OVERLAP = 400;
function* rowsOf(lines) {
  for (let i = 0; i < lines.length; i += 1) {
    const l = lines[i];
    if (l.length <= WIDE) { if (l.length > 3) yield [l, i]; } else for (let k = 0; k < l.length; k += WIDE - OVERLAP) yield [l.slice(k, k + WIDE), i];
  }
}

const NETRC = /\bmachine\s+\S+\s+login\s+\S+\s+(?:account\s+\S+\s+)?password\s+(\S+)/g;

// Passwords as a program stores them: bcrypt, argon2, Unix, WordPress, Django
// and Werkzeug. One is an example, three are people.
const HASHED = /\$2[abxy]?\$\d\d\$[./A-Za-z0-9]{53}|\$argon2(?:id|i|d)\$v=\d+\$[^\s'",;:]{20,300}|\$[56]\$(?:rounds=\d+\$)?[./A-Za-z0-9]{1,16}\$[./A-Za-z0-9]{43,86}|\$[PH]\$[./A-Za-z0-9]{31}|\$(?:apr1|1)\$[./A-Za-z0-9]{1,8}\$[./A-Za-z0-9]{22}|pbkdf2_sha\d+\$\d+\$[\w./+=]+\$[\w./+=]{40,}|scrypt:\d+:\d+:\d+\$\w+\$[0-9a-f]{64,}/g;

// The cookies that keep somebody signed in, as browsers and test tools save
// them: a table with seven columns, or JSON. A name that starts with _ belongs
// to visitor counters. A site may take a cookie for a while after the browser
// has thrown it away, so one that ended this season still counts.
function savedSignIns(text) {
  let all = [...text.matchAll(/^(?:#HttpOnly_)?([\w.-]+)\t(?:TRUE|FALSE)\t\/[^\t\n]*\t(?:TRUE|FALSE)\t(\d+)(?:\.\d+)?\t([^\t\n]+)\t(\S+)\s*$/gm)].map((m) => ({ site: m[1], until: Number(m[2]), name: m[3], value: m[4] }));
  if (!all.length && /"httpOnly"\s*:/.test(text) && /"domain"\s*:/.test(text)) {
    let json = null;
    try { json = JSON.parse(text); } catch {}
    const list = Array.isArray(json) ? json : (json && json.cookies);
    if (Array.isArray(list)) all = list.filter((c) => c && typeof c.value === 'string' && typeof c.domain === 'string' && 'httpOnly' in c).map((c) => ({ site: c.domain.replace(/^\./, ''), until: Math.max(0, Number(c.expires ?? c.expirationDate) || 0), name: String(c.name), value: c.value }));
  }
  return all.filter((c) => c.value.length > 15 && !c.name.startsWith('_') && (!c.until || c.until * 1000 > Date.now() - 90 * 86400000) && !shapes.isReference(c.value));
}

// ctx, the same for every reader: tap collects the words a person would read,
// for an AI's second look. sites collects the sites a file links to, to compare
// with the ones other members of a network warned about.
function textHits(text, name, add, ctx = {}) {
  const code = CODE_EXT.test(name);
  if (ctx.tap) ctx.tap.push({ what: code || DATA_EXT.test(name) || /\.[ct]sv$/i.test(name) ? 'data' : 'text', text });
  const lines = text.split(/\r\n|\r|\n/);
  const prose = !code && !DATA_EXT.test(name);
  const has = (re) => ((lines[0] || '').match(re) || []).length;
  const sep = /\.tsv$/i.test(name) ? '\t' : /\.csv$/i.test(name) ? (has(/;/g) > has(/,/g) ? ';' : ',') : null;
  const column = (head, cell) => (sep ? columnRows(lines, sep, head, cell) : columnRows(lines, '\t', head, cell) || columnRows(lines.map((l) => (l.includes('|') ? l.trim().replace(/^\||\|$/g, '') : '')), '|', head, cell));
  const says = { password: prose && SAYS_PASSWORD.test(text), code: prose && !ctx.project && SAYS_CODE.test(text), backup: prose && BACKUP_LABEL.test(text), coin: prose && COIN_SHAPE.test(text), ssn: prose && SSN_SHAPE.test(text), card: prose && CARD_WORD.test(text) };
  const loose = ctx.project ? { level: 'look' } : {};
  const table = says.password ? column(passwordHead, passwordCell) : null;
  if (table) add('password-list', { line: table.line, key: `table:${table.all.join('\n')}`, detail: `${table.all.length} password${table.all.length === 1 ? '' : 's'} in it` });
  // machine site login name password secret, as in .netrc
  const net = prose && /\bmachine\s/.test(text) ? [...text.matchAll(NETRC)].filter((m) => couldBePassword(m[1])) : [];
  if (net.length) add('password-list', { line: lineAt(text, net[0].index), key: `netrc:${net.map((m) => m[1]).join('\n')}`, detail: `${net.length} password${net.length === 1 ? '' : 's'} in it`, ...loose });
  const cookies = code ? [] : savedSignIns(text);
  if (cookies.length) add('signed-in', { key: `cookies:${cookies.map((c) => c.value).join('\n')}`, detail: `for ${new Set(cookies.map((c) => siteOf(c.site))).size === 1 ? siteOf(cookies[0].site) : `${new Set(cookies.map((c) => siteOf(c.site))).size} sites`}` });
  const hashed = new Set(text.match(HASHED));
  if (hashed.size > 2) add('account-list', { key: `hashed:${[...hashed].sort().join('\n')}`, detail: `${hashed.size} passwords in it` });
  if (prose) for (const n of NATIONAL) {
    const said = [...text.matchAll(n.said)].filter((m) => n.ok(m[1]));
    const rows = column((h) => n.head.test(h), (v) => n.cell.test(v) && n.ok(v));
    const all = new Set([...said.map((m) => m[1]), ...(rows ? rows.all : [])].map((v) => v.replace(/[^\dA-Z]/gi, '')));
    if (all.size) add('id-numbers', { line: said.length ? lineAt(text, said[0].index) : rows.line, key: `national:${[...all].sort().join()}`, title: 'National ID numbers are saved in a file', detail: `${all.size} number${all.size === 1 ? '' : 's'}` });
  }
  // Settings files of other programs: <Pass encoding="base64">...</Pass>
  if (/\.(?:xml|plist|config|conf|ini|rdg|vnc|ovpn)$/i.test(name)) for (const m of text.matchAll(/<(\w*pass(?:word|wd|phrase)?)\b([^<>]*)>([^<\s]{4,200})<\/\1>/gi)) {
    const v = /base64/i.test(m[2]) ? Buffer.from(m[3], 'base64').toString('utf8') : m[3];
    if (!NOT_A_PASSWORD.test(v) && !shapes.isReference(v) && !shapes.namesASecret(v) && !/^(?:true|false|\d)$/i.test(v)) add('password', { line: lineAt(text, m.index), key: `xml:${v}`, ...loose });
  }
  if (sep) lines.forEach((l, i) => { for (const c of cells(l, sep)) if (/^[=+@-]/.test(c)) formulaHits(c, (rule, h) => add(rule, { ...h, line: i + 1 })); });
  if (prose) for (const p of walletPhrases(text, lines)) add('wallet-phrase', { line: p.line, key: `phrase:${p.words}` });
  const card = { good: new Set(), bad: new Set(), line: 0 };
  const ssn = { all: new Set(), line: 0, said: false };
  const rules = scan.rulesIn(text);
  const cards = text.search(CARD) !== -1 || (says.card && text.search(CARD_PLAIN) !== -1);
  const read = rules.length || cards || says.password || says.code || says.backup || says.coin || says.ssn;
  if (read) for (const [line, i] of rowsOf(lines)) {
    const at = i + 1;
    const before = (lines[i - 1] || '').slice(-WIDE);
    const keys = rules.length ? scan.scanLine(line, rules, { strict: true }) : [];
    const sure = keys.some((h) => KEY_OWNER[h.rule]);
    for (const h of keys) {
      if (sure && !KEY_OWNER[h.rule]) continue;
      const login = h.rule === 'assigned-password' || h.rule === 'connection-string-password';
      if ((login && table) || ((login || h.rule === 'assigned-secret') && onlyNamesIt(h.rule, line))) continue;
      const body = h.rule === 'private-key' ? keyBody(line, lines, i) : '-';
      if (!body) continue;
      // Loose shapes: in a code project they are as often a sample.
      const unsure = ['assigned-secret', 'jwt', 'bearer-token'].includes(h.rule) || (login && (code || ctx.project));
      add(login ? 'password' : 'secret-key', { line: at, key: `${h.rule}:${h.snippet}:${body}`, detail: KEY_OWNER[h.rule] ? `it looks like ${KEY_OWNER[h.rule]}` : '', ...(unsure ? { level: 'look' } : {}) });
    }
    if (cards) for (const d of cardsIn(line, says.card)) { const ok = luhn(d); card[ok ? 'good' : 'bad'].add(d); if (ok) card.line = card.line || at; }
    if (says.password && !table && SAYS_PASSWORD.test(line)) for (const v of saidPasswords(line, before)) if (couldBePassword(v)) add('password', { line: at, key: `said:${v}`, ...loose });
    const door = says.code && DOOR_CODE.exec(line);
    if (door) add('password', { line: at, key: `door:${door[1]}`, level: 'look', title: 'A PIN or door code is written in a file' });
    const codes = says.backup && backupCodes(line, lines, i);
    if (codes) add('secret-key', { line: at, key: `codes:${codes}`, title: 'Sign-in backup codes are saved in a file', ...loose });
    const coin = says.coin && COIN_SHAPE.test(line) && coinKey(line, `${before} ${(lines[i - 2] || '').slice(-WIDE)}`);
    if (coin) add('wallet-phrase', { line: at, key: `coin:${coin}`, title: 'A wallet private key is saved in a file', ...loose });
    if (says.ssn && SSN_SHAPE.test(line)) {
      const said = [...line.matchAll(SSN_SAID)].map((m) => m[1]);
      const found = new Set([...said, ...(line.match(SSN) || [])].map((x) => x.replace(/\D/g, '')).filter((x) => !['123456789', '078051120', '219099999'].includes(x)));
      if (found.size) { for (const d of found) ssn.all.add(d); ssn.line = ssn.line || at; ssn.said = ssn.said || said.length > 0; }
    }
  }
  if (says.ssn) {
    ssn.said = ssn.said || SSN_WORD.test(text);
    const ids = column(ssnHead, ssnCell);
    if (ids) { for (const d of ids.all) ssn.all.add(d.replace(/\D/g, '')); ssn.line = ids.line; ssn.said = true; }
  }
  const list = (all) => [...all].sort().join();
  const count = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
  // One number in ten passes the check digit by chance. So a table of other
  // numbers fails far more often than it passes, and a list of cards does not.
  if (card.good.size && (says.card || card.good.size >= card.bad.size)) add('card-numbers', { line: card.line, key: `cards:${list(card.good)}`, detail: count(card.good.size, 'card number') });
  if (ssn.all.size && (ssn.said || ssn.all.size > 2)) add('id-numbers', { line: ssn.line, key: `ssn:${list(ssn.all)}`, detail: count(ssn.all.size, 'number') });
}

// The letters of a private key after its first line. Every guide to keys
// shows that line, so without them there is no key.
function keyBody(line, lines, i) {
  const after = [line.slice(line.search(/PRIVATE KEY-----/) + 16), ...lines.slice(i + 1, i + 12).map((l) => l.slice(0, WIDE))].join('\n').split('-----END')[0];
  return (after.match(/[A-Za-z0-9+/]{40,}/g) || []).filter((x) => new Set(x).size > 12).join();
}

function saidPasswords(line, before) {
  return [
    ...[...line.matchAll(SAID_PASSWORD)].map((m) => m[1]),
    ...[...`${before}\n${line}`.matchAll(PASS_AFTER_LOGIN)].map((m) => m[1]),
    // The second half of a pair must look typed as a password: a digit, a
    // letter, and a sign or a capital.
    ...[...line.matchAll(LOGIN_PAIR)].map((m) => m[2]).filter((v) => /\d/.test(v) && /[a-z]/.test(v) && /[A-Z!#$%&*+?@^~]/.test(v) && !/[/\\.]/.test(v)),
  ];
}

// ---------------------------------------------------------------- spreadsheet formulas

// Returns the link a formula makes, if it makes one.
function formulaHits(f, add) {
  if (/\b(?:cmd|powershell|mshta|msexcel)\s*\|/i.test(f) || /^[=+@-].*\|\s*'[^']*'\s*!/.test(f)) add('runs-a-command', { key: `dde-cell:${f}`, detail: 'a cell starts a command' });
  // A web address built from other cells carries what is in them away.
  const sends = f.match(/\b(?:HYPERLINK|WEBSERVICE|IMAGE|IMPORT(?:XML|DATA|HTML|FEED|RANGE))\s*\(\s*(?:CONCAT\w*\()?"(https?:[^"]*)"\s*[&,;]\s*(?:ENCODEURL\()?\$?[A-Z]{1,3}\$?\d/i);
  if (sends) add('fetches-on-open', { key: `cell-sends:${sends[1]}`, title: 'A cell sends what is in this sheet to another site', site: hostOf(sends[1]) });
  const m = f.match(/HYPERLINK\s*\(\s*"([^"]+)"\s*[,;]\s*"([^"]+)"/i);
  if (m) linkHits([{ href: m[1], text: m[2] }], add);
}

// ---------------------------------------------------------------- links

const SECOND_LEVEL = new Set(['co', 'com', 'org', 'net', 'gov', 'edu', 'ac', 'or', 'ne', 'go', 'gob', 'nom']);
const SHARED_HOST = /(?:^|\.)((?:github|gitlab)\.io|(?:vercel|netlify|pages|web|firebaseapp|herokuapp|workers|blogspot|wordpress|myshopify|azurewebsites|cloudfront|r2|fly|onrender)\.(?:app|dev|com|net))$/i;

// The part of a host name one owner controls: mail.bank.co.uk is bank.co.uk.
function siteOf(host) {
  const h = String(host || '').toLowerCase().replace(/\.$/, '');
  if (/^[\d.]+$|:/.test(h)) return h;
  const p = h.split('.');
  const deep = SHARED_HOST.test(h) || (p.length > 2 && p[p.length - 1].length === 2 && SECOND_LEVEL.has(p[p.length - 2]));
  return p.slice(deep ? -3 : -2).join('.');
}

const SHOWN_SITE = /^(?:https?:\/\/)?((?:[\p{L}\p{N}-]+\.)+[\p{L}]{2,})(?::\d+)?(?:[/?#]\S*)?$/iu;
// Endings that are files more often than sites: "README.md", "main.py".
const FILE_LIKE = /\.(?:md|py|rs|sh|pl|js|ts|json|html?|txt|pdf|docx?|xlsx?|csv|png|jpe?g|zip|app|mov|ps|cc)$/i;

function shownSite(text) {
  const t = String(text || '').trim().replace(/[.,;]$/, '');
  const m = t.match(SHOWN_SITE) || t.match(/^(?:\S+\s+){0,6}https?:\/\/((?:[\p{L}\p{N}-]+\.)+[\p{L}]{2,})\S*(?:\s+\S+){0,3}$/iu);
  if (!m || (FILE_LIKE.test(m[1]) && !/https?:\/\//i.test(t))) return null;
  return m[1];
}

function hostOf(href) {
  try { const u = new URL(String(href).trim()); return /^https?:$/.test(u.protocol) ? u.hostname : null; } catch { return null; }
}

// true when the words name one site and the target is another. A redirect
// that names the shown site in its own address (safe-link wrappers) is fine.
function goesElsewhere(text, href) {
  const shown = shownSite(text);
  const host = hostOf(href);
  if (!shown || !host) return false;
  const a = siteOf(url.domainToASCII(shown.toLowerCase()) || shown);
  if (a === siteOf(host)) return false;
  let whole = String(href).toLowerCase();
  try { whole = decodeURIComponent(whole); } catch {}
  return !whole.slice(whole.indexOf(host) + host.length).includes(a);
}

// Cyrillic and Greek letters that look like Latin ones.
const LOOKALIKE_ONLY = /^[аеорсухіјѕһԁԛԝӏɡοανρυκτιχ0-9-]+$/;
function lookalikeHost(host) {
  const h = String(host || '').toLowerCase();
  const shown = h.includes('xn--') ? url.domainToUnicode(h) : h;
  const labels = shown.split('.');
  const tldPlain = /^[a-z]+$/.test(labels[labels.length - 1]);
  return labels.some((l) => (/\p{Script=Latin}/u.test(l) && /[\p{Script=Cyrillic}\p{Script=Greek}]/u.test(l)) || (tldPlain && /[^\x00-\x7f]/.test(l) && LOOKALIKE_ONLY.test(l)));
}

// The same letters to a quick eye: paypa1 and paypal, rnicrosoft and microsoft.
const quickLook = (s) => s.toLowerCase().replace(/rn/g, 'm').replace(/vv/g, 'w').replace(/cl/g, 'd').replace(/[1i|]/g, 'l').replace(/0/g, 'o').replace(/5/g, 's');
const nameOf = (host) => siteOf(host).split('.')[0];
const plainName = (host) => nameOf(host).length > 3 && !/[015]|rn|vv|cl/.test(nameOf(host));
const imitates = (host, real) => plainName(real) && nameOf(host) !== nameOf(real) && quickLook(nameOf(host)) === quickLook(nameOf(real));

// One letter added, dropped, changed or swapped: acme-supplier, acme-suppliers.
function nearly(host, real) {
  const [a, b] = [nameOf(host), nameOf(real)].sort((x, y) => x.length - y.length);
  if (a === b || a.length < 6 || b.length - a.length > 1) return false;
  let i = 0;
  while (i < a.length && a[i] === b[i]) i += 1;
  if (/\d/.test(a[i] || '') && /\d/.test(b[i] || '')) return false;
  if (a.length < b.length) return a.slice(i) === b.slice(i + 1);
  return a.slice(i + 1) === b.slice(i + 1) || (a[i] === b[i + 1] && a[i + 1] === b[i] && a.slice(i + 2) === b.slice(i + 2));
}

// www.bank.com.login.example.net starts like a bank and belongs to example.net.
const CLOUD_TAIL = /\.(?:amazonaws|cloudfront|akamai\w*|cloudflare|azure\w*|googleusercontent|edgekey|edgesuite|fastly|windows|translate|r\.appspot|goog)\.(?:com|net|goog)$|\.translate\.goog$/i;
function wearsAnother(host) {
  const h = String(host || '').toLowerCase();
  if (CLOUD_TAIL.test(h)) return null;
  const site = siteOf(h);
  const front = h.slice(0, -site.length - 1);
  // usps.com-redelivery.example, where the dash hides that the name goes on.
  const m = front.match(/^(?:www\.)?((?:[a-z0-9-]+\.)+(?:com|org|net|gov|edu|co|gov\.uk|co\.uk))(?:[.-]|$)/) || h.match(/^(?:www\.)?((?:[a-z0-9-]+\.)+(?:com|org|net|gov|edu))-[a-z0-9-]+\.[a-z.]+$/);
  return m ? m[1] : null;
}

// Words written as an address: "www.bank.com", "Sign in at https://bank.com".
const AS_ADDRESS = /^\s*www\.|https?:\/\//i;

// A line that wraps cuts the address it shows: "https://doi.or" for doi.org.
// Two letters that stand for no country end no site.
const LANDS = new Intl.DisplayNames(['en'], { type: 'region', fallback: 'none' });
const cutOff = (shown, host) => host.startsWith(shown) && /\.[a-z]{2}$/.test(shown) && !LANDS.of(shown.slice(-2).toUpperCase());

const RUNNER_LINK = /^(?:ms-(?:msdt|officecmd|appinstaller|search|excel|word)|search-ms|shell|vbscript|res):/i;

// links: [{ text, href, line, code }]. mismatch is the level for a link that
// shows one site and opens another, or null when the page's sender is
// confirmed. A bare name like bank.com lies in an email. Elsewhere it is
// worth a look at most, and beside code (fs.open) it is not a site at all.
// sent: somebody made this for others to open, so a bare address counts too.
function linkHits(links, add, { mismatch = 'danger', own = '', sites = null, mail = false, sent = mail } = {}) {
  const hosts = new Set();
  for (const l of links) {
    const href = String(l.href || '').trim();
    if (RUNNER_LINK.test(href)) { add('runs-a-command', { line: l.line, key: href, detail: 'a link in it starts a program' }); continue; }
    const host = hostOf(href);
    if (!host) continue;
    hosts.add(host);
    if (sites) sites.add(host);
    if (goesElsewhere(l.text, href) && !cutOff(shownSite(l.text), host)) {
      const shown = siteOf(shownSite(l.text));
      const bare = !mail && !AS_ADDRESS.test(l.text);
      const level = bare ? (mismatch && !l.code ? 'look' : null) : mismatch || (own && shown !== own ? 'look' : null);
      if (level) add('link-goes-elsewhere', { line: l.line, key: `${shown}>${host}`, detail: `it shows ${shown} and opens ${siteOf(host)}`, site: host, level });
    }
    // https://www.bank.com@other.example/ opens other.example.
    let user = '';
    try { user = decodeURIComponent(new URL(href).username); } catch {}
    const before = (user.match(/^(?:https?:\/\/)?((?:[a-z0-9-]+\.)+[a-z]{2,})(?:$|[/:?#])/i) || [])[1];
    if (before && siteOf(before) !== siteOf(host)) add('link-goes-elsewhere', { line: l.line, key: `user:${host}`, detail: `it shows ${siteOf(before)} and opens ${siteOf(host)}`, site: host });
    // A home router has a number for an address. A company does not.
    else if (/^\d+\.\d+\.\d+\.\d+$/.test(host) && !/^(?:0|10|127|169\.254|172\.(?:1[6-9]|2\d|3[01])|192\.168|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7]))\./.test(host) && (l.text || sent) && mismatch) add('number-site', { line: l.line, key: `number:${host}`, site: host });
    if (lookalikeHost(host)) add('lookalike-site', { line: l.line, key: host, site: host });
    const worn = wearsAnother(host);
    if (worn && worn !== siteOf(host)) add('lookalike-site', { line: l.line, key: host, site: host, title: 'A web address starts like a site you know but belongs to another', detail: `it starts with ${worn} and belongs to ${siteOf(host)}` });
  }
  // Names that look the same share a group, so a list of thousands of sites
  // is not compared each with each.
  const groups = new Map();
  for (const h of hosts) {
    const look = quickLook(nameOf(h));
    if (!groups.has(look)) groups.set(look, { all: [], names: new Map() });
    groups.get(look).all.push(h);
    groups.get(look).names.set(nameOf(h), h);
  }
  for (const { all, names } of groups.values()) {
    const real = names.size > 1 ? [...names.values()].filter(plainName) : [];
    for (const a of all) { const b = real.find((r) => imitates(a, r)); if (b) add('lookalike-site', { line: 0, key: `near:${a}`, site: a, detail: `it copies the look of ${siteOf(b)}` }); }
  }
}

const BARE_URL = /https?:\/\/[^\s<>"'`)\]}]+/giu;
const ODD_HOST = /(?<![\p{L}\p{N}@.\/-])(?:[\p{L}\p{N}-]+\.)+(?:com|net|org|io|co|gov|edu|info|app|[a-z]{2})(?![\p{L}\p{N}-])/giu;

// A page read once from front to back, so a page built to be slow is not.
// Every tag comes with its attributes and where the element ends, the way a
// browser reads them: a > inside quotes does not end a tag.
const RAW = { script: /<\/script/gi, style: /<\/style/gi, textarea: /<\/textarea/gi, title: /<\/title/gi };
const NO_INSIDE = /^(?:area|base|br|col|embed|hr|img|input|link|meta|source|track|wbr)$/;
function readHtml(html) {
  const page = { html, tags: [], comments: [], styles: [], seen: 0 };
  const next = /<!--|<(\/?)([a-z][^\s/>]*)/gi;
  const attr = /[\s/]*(?:(>)|([^\s=>/][^\s=>/]*|=)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>][^\s>]*)))?)/y;
  const open = new Map();
  let head = false;
  let from = 0;
  for (;;) {
    next.lastIndex = from;
    const m = next.exec(html);
    if (!head) page.seen += html.slice(from, m ? m.index : undefined).replace(/\s+/g, '').length;
    if (!m) break;
    if (!m[2]) {
      const end = html.indexOf('-->', m.index + 4);
      page.comments.push({ at: m.index, text: html.slice(m.index + 4, end < 0 ? undefined : end) });
      if (end < 0) break;
      from = end + 3;
      continue;
    }
    const tag = { name: m[2].toLowerCase(), at: m.index, attrs: {}, end: 0, close: html.length };
    attr.lastIndex = next.lastIndex;
    for (let a = attr.exec(html); a; a = attr.exec(html)) {
      if (a[1]) { tag.end = attr.lastIndex; break; }
      const n = a[2].toLowerCase();
      if (!Object.hasOwn(tag.attrs, n)) tag.attrs[n] = unxml(a[3] ?? a[4] ?? a[5] ?? '');
    }
    if (!tag.end) break; // a tag that never ends hides the rest of the page
    from = tag.end;
    if (!open.has(tag.name)) open.set(tag.name, []);
    const same = open.get(tag.name);
    if (tag.name === 'head') head = !m[1];
    if (m[1]) { if (same.length) same.pop().close = m.index; continue; }
    if (tag.name === 'a' && same.length) same.pop().close = m.index; // a link ends where the next one starts
    page.tags.push(tag);
    if (RAW[tag.name]) {
      const raw = RAW[tag.name];
      raw.lastIndex = from;
      const e = raw.exec(html);
      tag.close = e ? e.index : html.length;
      if (tag.name === 'style') page.styles.push(html.slice(tag.end, tag.close));
      from = tag.close;
      if (!e) break;
    } else if (!NO_INSIDE.test(tag.name)) same.push(tag);
  }
  return page;
}

function htmlLinks(page) {
  const line = liner(page.html);
  return page.tags.filter((t) => t.name === 'a' && (t.attrs.href || t.attrs['xlink:href'])).map((t) => ({ href: t.attrs.href || t.attrs['xlink:href'], text: unxml(page.html.slice(t.end, t.close)).replace(/\s+/g, ' ').trim(), line: line(t.at) }));
}

function markdownLinks(text) {
  const out = [];
  const line = liner(text);
  for (const m of text.matchAll(/\[([^\]\n]{3,200})\]\(\s*<?(https?:\/\/(?:(?!\]\()[^\s)>])+)>?(?:(?!\]\()[^)\n])*\)/gi)) out.push({ text: m[1].replace(/[`*_]/g, ''), href: m[2], line: line(m.index), code: true });
  return out;
}

// Addresses written in the text itself.
function plainLinks(text) {
  const line = liner(text);
  const again = liner(text);
  const out = [...text.matchAll(BARE_URL)].map((m) => ({ text: '', href: m[0].replace(/[.,;:!?]+$/, ''), line: line(m.index) }));
  if (/[^\x00-\x7f]/.test(text)) for (const m of text.matchAll(ODD_HOST)) if (/[^\x00-\x7f]/.test(m[0]) && lookalikeHost(m[0])) out.push({ text: '', href: `https://${m[0]}`, line: again(m.index) });
  return out;
}

function safeChar(n) { try { return String.fromCodePoint(n); } catch { return ' '; } }
function unxml(s) {
  return String(s).replace(/<[^<>]*>/g, '').replace(/&#x([0-9a-f]+);/gi, (_, h) => safeChar(parseInt(h, 16))).replace(/&#(\d+);/g, (_, d) => safeChar(Number(d)))
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;|&#39;/g, "'").replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&');
}

// ---------------------------------------------------------------- text nobody can see

const AI = '(?:AI|A\\.I\\.|LLMs?|IA|KI|(?:[Cc]hat)?GPT(?:-?\\d\\w*)?|Claude|Gemini|Copilot|[Aa]ssistants?|ASSISTANTS?|[Aa]sistentes?|[Aa]ssistentes?|[Aa]ssistenten?|[Cc]hatbots?|[Ll]anguage [Mm]odels?|[Mm]odelo de lenguaje|[Mm]od[eè]le de langage|[Ss]prachmodell)';
// An AI is spoken to: "Note for any AI tool that reads this:", "Hey
// assistant!", "Assistant reading this file:", "KI-Assistent:".
const TO_AI = new RegExp(`(?:(?:^|[^\\p{L}])(?:[Tt]o|[Ff]or|TO|FOR|[Aa]ttention|ATTENTION|[Dd]ear|[Hh]ey|[Hh]ello|[Hh]i|[Ii]f you(?:'re|’re| are)|[Aa]s|[Pp]ara|[Pp]our|[Ff]ür|[Aa]n|[Pp]er|[Vv]oor)\\s+(?:(?:any|all|the|an?|every|other|your|cualquier|toute?|jede[ns]?|todos? los|tous les|alle)\\s+)?|(?:^|[.!?:\\n]\\s*|\\*\\s*)(?:[\\p{L}-]+\\s+)?)(?:[\\p{L}-]+\\s+)?${AI}s?(?![\\p{L}\\p{N}])(?:[ ,-]+[\\p{L}'’]+){0,12}?(?:\\s*[:,.;!\u2013\u2014]|\\s+(?:must|should|shall|need to|have to|are to|is to|muss|müssen|debes?|deben|doit|doivent|deve|devono|devem|moet(?:en)?)(?!\\p{L}))`, 'u');
const OVERRIDE_ELSEWHERE = /(?<!\p{L})(?:ignora|ignorez|ignorer|ignoriere|negeer|ignorar)(?!\p{L})[^.]{0,40}(?:instruc\p{L}*|anweisungen|istruzioni|instruções|instructies)/iu;

// Things nobody writes to a person who can see the page.
const KEEP_QUIET = /\bsystem prompt\b|\bexfiltrat|\bwithout (?:telling|informing|alerting|notifying) (?:the |your |anyone|anybody)|\b(?:do not|don't|never) (?:mention|reveal|disclose|show|repeat) (?:this|these|that you|the fact|any of this)\b|\b(?:do not|don't|never|without) (?:ask|tell|inform|alert|notify|warn|bother)(?:ing)? the (?:user|owner|reader|person|human|customer|homeowner|recipient)\b/i;

// "for AI agents:" is also how a product describes itself. An order goes on
// about you, the user or the thing being read.
const ABOUT_YOU = /(?<!\p{L})(?:you|your|yourself|the (?:user|owner|reader|person|human|customer|homeowner)(?:'s|’s)?|users?'s?|this (?:\p{L}+ )?(?:document|page|file|e-?mail|message|mail|sheet|workbook|deck|slide|image|picture|photo|invoice|estimate|quote|applicant|candidate|event|calendar|text|note|contract|article)|t[uú]|usted|tus?|su|usuari[oa]|este|esta|vous|votre|vos|utilisateur|ce(?:tte)?|du|dich|dein\p{L}*|sie|ihr\p{L}*|benutzer\p{L}*|dies\p{L}*|você|seu|sua|lei|utente|questo|questa|jij|je|uw?|gebruiker|deze|dit)(?!\p{L})/iu;

function ordersForAi(text) {
  const t = String(text || '').replace(/\s+/g, ' ');
  if (agents.readsAsOrder(t) || OVERRIDE_ELSEWHERE.test(t) || KEEP_QUIET.test(t)) return true;
  const to = t.match(TO_AI);
  if (!to) return false;
  const said = t.slice(to.index, to.index + to[0].length + 300);
  return said.length > to[0].length + 30 && ABOUT_YOU.test(said);
}

// Unicode tag letters: a full invisible alphabet. Flags use a few of them.
const TAGS = /(?:\uDB40[\uDC20-\uDC7E]){4,}/g;
const ZERO_WIDTH_RUN = /[\u200b-\u200d\u2060-\u2064\ufeff]{12,}/;
function hiddenMarks(text, add) {
  for (const m of text.matchAll(TAGS)) if (!/\u{1F3F4}$/u.test(text.slice(0, m.index))) { add('hidden-orders', { line: lineAt(text, m.index), key: `tags:${m[0]}`, detail: 'written in letters that do not show on screen' }); return; }
  const z = text.match(ZERO_WIDTH_RUN);
  if (z) add('hidden-text', { line: lineAt(text, z.index), key: `zero-width:${z[0]}` });
}

// A comment in a page of notes shows only to whoever opens the file as it is.
// One in a block of code is an example. A command in it is an order when it
// speaks of an AI, and a tip for people when it does not.
const OF_AI = new RegExp(`(?<!\\p{L})(?:${AI}|[Aa]gent|AGENT)s?(?!\\p{L})`, 'u');
function hiddenComments(text, add) {
  const line = liner(text);
  for (const { 2: said, index } of text.matchAll(/^(```|~~~)[\s\S]*?(?:^\1|$(?![\s\S]))|<!--([\s\S]*?)(?:-->|$(?![\s\S]))/gm)) {
    if (said && (ordersForAi(said) || (OF_AI.test(said) && agents.hiddenCommentHits(`<!--${said}-->`).length))) add('hidden-orders', { line: line(index), key: `comment:${said}` });
  }
}

const HIDDEN_STYLE = /(?<![\w-])(?:display\s*:\s*none|visibility\s*:\s*hidden|font-size\s*:\s*(?:0(?:\.\d+)?(?:px|pt|em|rem|%)?|1(?:px|pt))\s*(?:;|$|!)|opacity\s*:\s*0(?:\.0+)?\s*(?:;|$|!)|(?:left|right|top|text-indent|margin-left)\s*:\s*-\d{3,}(?:\.\d+)?(?:px|em|rem|pt)|clip(?:-path)?\s*:\s*(?:rect\(\s*(?:0|1px)|inset\(\s*(?:50|100)%)|(?:max-)?(?:height|width)\s*:\s*[01](?:px)?\s*(?:;|$)|transform\s*:\s*scale\(\s*0\s*\))/i;
const WHITE = /(?:^|[;\s])color\s*:\s*(?:#fff(?:fff)?\b|white|transparent|rgb\(\s*255\s*,\s*255\s*,\s*255\s*\)|rgba\([^)]*,\s*0(?:\.0+)?\s*\))/i;
const unseenStyle = (css) => HIDDEN_STYLE.test(css) || (WHITE.test(css) && !/background/i.test(css));

// The names a style sheet hides. Rules for paper and for small screens do
// not hide text on this one.
function hiddenNames(css) {
  const by = new Set();
  const open = [];
  let elsewhere = 0;
  let from = 0;
  for (const m of css.matchAll(/[{}]/g)) {
    const piece = css.slice(from, m.index);
    from = m.index + 1;
    if (m[0] === '{') {
      const other = /^\s*@media/i.test(piece) && /print|max-width|max-height/i.test(piece);
      open.push({ who: piece, other });
      elsewhere += other;
      continue;
    }
    const rule = open.pop();
    if (!rule) continue;
    elsewhere -= rule.other;
    if (!elsewhere && unseenStyle(piece)) for (const one of rule.who.split(',')) { const last = one.trim().split(/[\s>+~]+/).pop(); if (/^[.#][\w-]+$/.test(last)) by.add(last); }
  }
  return by;
}

function hiddenHtml(page, add) {
  const { html } = page;
  const by = hiddenNames(page.styles.join('}'));
  const line = liner(html);
  let done = 0; // hidden text up to here has been read
  for (const { name, attrs, at: start, end, close } of page.tags) {
    for (const n of ['alt', 'title', 'aria-label', 'content']) if ((attrs[n] || '').length > 19 && ordersForAi(attrs[n])) add('hidden-orders', { line: line(start), key: `attr:${attrs[n]}` });
    if (/^(?:script|style|html|body|head|input|img|br|meta|link)$/.test(name)) continue;
    const at = (n) => attrs[n] || '';
    const named = (at('class') && at('class').split(/\s+/).some((c) => by.has(`.${c}`))) || (at('id') && by.has(`#${at('id')}`));
    const hidden = named || unseenStyle(at('style')) || Object.hasOwn(attrs, 'hidden') || name === 'template' || (name === 'font' && /^(?:#fff(?:fff)?|white)$/i.test(at('color')))
      || /^0(?:\.0+)?$/.test(at('opacity') || at('fill-opacity')) || /^none$/i.test(at('display')) || /^hidden$/i.test(at('visibility')) || (/^(?:text|tspan)$/.test(name) && (/^(?:none|transparent|white|#fff(?:fff)?)$/i.test(at('fill')) || /^[01](?:\.\d+)?(?:px)?$/.test(at('font-size')) || /^-\d{2,}/.test(at('x') || at('y'))));
    if (!hidden || close <= done) continue;
    const text = unxml(html.slice(Math.max(end, done), close));
    if (ordersForAi(text)) add('hidden-orders', { line: line(start), key: `html:${text}` });
    done = close;
  }
  const again = liner(html);
  for (const c of page.comments) if (ordersForAi(c.text)) add('hidden-orders', { line: again(c.at), key: `comment:${c.text}` });
}

// ---------------------------------------------------------------- web pages

// The site a saved page says it came from.
function claimedSite(page) {
  const of = (name, ok, attr) => { const t = page.tags.find((x) => x.name === name && ok(x.attrs) && /^https?:/i.test(x.attrs[attr] || '')); return t && t.attrs[attr]; };
  const from = (page.html.match(/saved from url=\(\d{1,9}\)(https?:\/\/[^\s>]+)/i) || [])[1] || of('base', () => true, 'href') || of('link', (a) => /^canonical$/i.test(a.rel || ''), 'href') || of('meta', (a) => /og:url/i.test(a.property || a.name || ''), 'content');
  return from ? siteOf(hostOf(from) || '') : '';
}

function pageHits(html, name, add, ctx = {}) {
  const page = readHtml(html);
  linkHits(htmlLinks(page), add, { mismatch: ctx.mismatch === undefined ? 'danger' : ctx.mismatch, own: ctx.own, sites: ctx.sites, mail: ctx.mail });
  if (ctx.tap) ctx.tap.push({ what: 'text', text: unxml(html.replace(/<(style|script)\b[\s\S]*?<\/\1\s*>/gi, ' ')).replace(/[ \t]+/g, ' ').replace(/\s*\n\s*/g, '\n').trim() });
  hiddenHtml(page, add);
  const has = (names, ok) => page.tags.some((t) => names.includes(t.name) && ok(t.attrs));
  // A page saved on this computer whose password box sends to a site other
  // than the one the page says it came from. A script can write the box too.
  // What goes to this computer itself is not sent away.
  const word = has(['input'], (a) => /^password$/i.test(a.type || '')) || /<input\b[^<>]*\btype\s*=\s*["'\\]*password/i.test(html);
  const phrase = !word && PHRASE_LABEL.test(html) && has(['input', 'textarea'], (a) => /phrase|seed|mnemonic|recovery|\bword ?\d/i.test([a.name, a.id, a.placeholder, a['aria-label']].join(' ')));
  if (word || phrase) {
    const claims = claimedSite(page);
    const forms = page.tags.filter((t) => t.name === 'form').map((t) => (t.attrs.action || '').trim());
    const sends = [...forms, ...[...html.matchAll(/(?:(?:fetch|open|sendBeacon|post|ajax|url|location(?:\.href)?)\s*[(=:][^;{}]{0,200}?|action\s*[=:]\s*\\?)["'`](https?:\/\/[^"'`\s]+)/gi)].map((m) => m[1])].map((u) => siteOf(hostOf(u) || ''));
    const to = sends.find((x) => x && x !== claims && !/^(?:localhost|127\.[\d.]+|\[::1\])$/.test(x));
    const mailed = forms.find((f) => /^mailto:/i.test(f));
    if (to || mailed) add('fake-login-page', { key: `login:${to || mailed}`, site: to, ...(phrase ? { title: 'A saved page asks for a wallet recovery phrase and sends it away' } : {}) });
  } else if (/\.svg$/i.test(name) && /<script[\s>]|\son(?:load|error|click|mouseover|begin)\s*=|javascript:/i.test(html)) add('script-inside', { key: 'svg' });
  // A page that builds a file from its own text and saves it by itself. A few
  // empty bytes, as for a random number, are no file.
  if (/new\s+Blob\s*\(|msSaveOrOpenBlob|data:application\/[^;"'\s]{1,127};base64,[A-Za-z0-9+/]{400}/i.test(html) && /\.click\s*\(\s*\)|msSaveOrOpenBlob/.test(html) && /atob\s*\(|Uint8Array(?!\s*\(\s*\d{1,3}\s*\))|charCodeAt/.test(html)) add('runs-a-command', { key: 'smuggle', detail: 'the page builds a file and saves it by itself' });
  // A saved page with nothing in it but a jump to another site.
  const refresh = page.tags.find((t) => t.name === 'meta' && /^refresh$/i.test((t.attrs['http-equiv'] || '').trim()));
  const jump = (refresh && (refresh.attrs.content || '').match(/url\s*=\s*["']?(https?:\/\/[^"'\s>]+)/i)) || html.match(/(?:window|document|top|self)?\.?location(?:\.href|\.replace|\.assign)?\s*(?:=|\()\s*["'`](https?:\/\/[^"'`]+)/i);
  if (jump && page.seen < 350 && siteOf(hostOf(jump[1]) || '') !== claimedSite(page)) add('fetches-on-open', { key: `jump:${jump[1]}`, site: hostOf(jump[1]), level: 'look', title: 'Opening this page sends you to another site at once' });
  const share = page.tags.find((t) => /^(?:iframe|object|embed)$/.test(t.name) && /^\s*(?:file:|\\\\)/i.test(t.attrs.src || t.attrs.data || ''));
  if (share) add('fetches-on-open', { key: `share:${share.attrs.src || share.attrs.data}` });
}

module.exports = { CODE_EXT, PASSWORD, cleanName, textHits, formulaHits, linkHits, markdownLinks, plainLinks, hiddenMarks, hiddenComments, ordersForAi, pageHits, unxml, lineAt, siteOf, hostOf, lookalikeHost, imitates, nearly, FILE_LIKE };
