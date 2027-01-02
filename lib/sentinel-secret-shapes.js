'use strict';

// Secret shapes the scanner's SECRET_RULES leave out because they are too
// short or too plain to pass its quality bar: database passwords,
// connection strings with a password in them, values named like a
// password or key, basic auth and a few more cloud key prefixes.
//
// These rules are for what leaves the machine (prompts to Atris models,
// upload titles, signed record entries). A line that matches is hidden
// whole. They lean toward hiding: a hidden line costs the reviewer one
// line, a leaked password costs the person their database. What they never
// hide is code that only names a secret (process.env.DB_PASSWORD,
// os.environ["X"], ${DB_PASS}, settings.password, a function call).

const zlib = require('zlib');

// A value that is a reference to a secret, not the secret.
const REFERENCE = /^(?:\$\{[^}]*\}|\$\(?[A-Za-z_][A-Za-z0-9_]*\)?|\{\{[^}]*\}\}|\{[A-Za-z_][A-Za-z0-9_.]*\}|%\(?[A-Za-z_]*\)?s|%s|<[^>]*>|\*+|x+|X+|\.{3,}|#\{[^}]*\})$/;
const NOT_A_VALUE = /^(?:none|null|nil|undefined|true|false|yes|no|on|off|required|optional|string|str|int|bool|text|password|secret|token|env|omit|include|same-origin|number|boolean|any|unknown|object|never|void|bigint|date|buffer|uuid|bytes|float|double|long|char|\[\]|\{\}|""|'')$/i;

// Names that hold a secret value: the name ends with the secret word.
// DATABASE_PASSWORD, dbPassword, client_secret, AWS_SECRET_ACCESS_KEY,
// GITHUB_TOKEN, secret_key_base. Not password_reset_url, passwordLabel,
// tokenType or secretName, which only talk about one.
const SECRET_NAME = /(?:pass(?:word|wd|phrase)?|pwd|secret|token|api[_-]?key|apikey|access[_-]?key|secret[_-]?key|private[_-]?key|privatekey|signing[_-]?key|encryption[_-]?key|master[_-]?key|account[_-]?key|credentials?|auth[_-]?key|session[_-]?key|webhook[_-]?secret|dsn)(?:[_-]?(?:base|value|hash|b64|base64|enc|raw))?$/i;

// name = "value", name: 'value', "name": "value", name => 'value',
// :name => "value", NAME := `value`, name="value" inside a call.
const QUOTED_ASSIGN = /(?:^|[^A-Za-z0-9_$])[:@]?["'`]?([A-Za-z_$][A-Za-z0-9_.$-]{0,80})["'`]?\s*(?:=>|:=|\?\?=|\|\|=|=|:)\s*(?:[rbuf]{0,2})(["'`])((?:(?!\2).){1,400}?)\2/g;

// NAME=value or name: value at the start of a line, the shape of .env,
// YAML, INI, TOML and shell exports. The value runs to the end of the line
// or a comment.
const BARE_ASSIGN = /^\s*(?:export\s+|set\s+|-\s+)?["']?([A-Za-z_][A-Za-z0-9_.-]*)["']?\s*(?:=|:)\s*([^\s'"`#;,(){}\[\]]+)\s*(?:[#;].*)?$/;

// Passwords inside a URL: scheme://user:pass@host, scheme://:pass@host.
const URL_PASSWORD = /\b[a-z][a-z0-9+.-]{1,30}:\/\/([^\s:@\/'"`<>]*):([^\s@\/'"`<>]+)@[^\s'"`<>]/gi;

// key=value pairs inside a connection string or a query:
// Password=x;  ?password=x&  AccountKey=x;  SharedAccessKey=x
const PAIR_PASSWORD = /(?:^|[;?&\s"'])(?:password|passwd|pwd|pass|secret|token|access_token|api[_-]?key|apikey|accountkey|sharedaccesskey|sharedaccesssignature|sig|client_secret|private_key)=([^;&\s'"`,)]+)/gi;

// NAME=value in front of a command: PGPASSWORD=x psql, TOKEN=x ./deploy.sh
const ENV_PREFIX = /(?:^|\s)([A-Z][A-Z0-9_]*(?:PASSWORD|PASSWD|PASS|PWD|SECRET|TOKEN|API_KEY|APIKEY|ACCESS_KEY))=(?![$'"{<(`])([^\s'"`;]{3,})/g;

// Other shapes that are a secret on their own.
const SHAPES = [
  // Authorization: Basic dXNlcjpwYXNz (any length), and shorter bearer tokens.
  /\bBasic\s+(?=[A-Za-z+/]*[0-9+/=]|[a-z]+[A-Z])[A-Za-z0-9+/]{6,}={0,2}(?![A-Za-z0-9+/=])/,
  /\bBearer\s+(?![$<{%])[A-Za-z0-9._~+/-]{12,}=*/,
  // A whole private key or a PuTTY key file.
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY( BLOCK)?-----/,
  /PuTTY-User-Key-File-\d/,
  // Command lines that carry a password: mysql -pSecret, --password=x,
  // curl -u user:pass, sshpass -p x, PGPASSWORD=x psql.
  /\b(?:mysql|mysqldump|mysqladmin|mariadb)\b[^\n]*\s-p(?![\s$'"])\S{3,}/,
  /--(?:password|passwd|pass|token|secret|api-key|apikey)(?:=|\s+)(?![-$<{%])['"]?[^\s'"$]{3,}/i,
  /\b(?:curl|wget|http)\b[^\n]*\s(?:-u|--user)\s+['"]?[^\s:'"$]+:(?![$<{%])[^\s'"]{3,}/,
  /\bsshpass\s+-p\s*(?![$<{%])['"]?[^\s'"$]{3,}/,
  // .netrc: machine host login user password secret
  /^\s*(?:machine|default)\b[^\n]*\bpassword\s+(?![$<{%])\S{3,}/,
  // Cloud and service keys the scanner list does not carry.
  /\bglpat-[A-Za-z0-9_-]{20,}/,
  /\bhf_[A-Za-z0-9]{30,}/,
  /\bdop_v1_[a-f0-9]{40,}/,
  /\bshp(?:at|ss|ca|pa)_[a-fA-F0-9]{32}/,
  /\b[rs]k_test_[A-Za-z0-9]{20,}/,
  /\bwhsec_[A-Za-z0-9+/=]{20,}/,
  /\bxapp-\d-[A-Za-z0-9-]{20,}/,
  /\bAC[a-f0-9]{32}\b/,
  /\bSK[a-f0-9]{32}\b/,
  /\bya29\.[A-Za-z0-9_-]{20,}/,
  /\bGOCSPX-[A-Za-z0-9_-]{20,}/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\b(?:pat|pplx|gsk|xai|tvly|fw|r8|lin_api|sq0csp|sq0atp|EAAC|EAAG)[-_](?=[A-Za-z_-]*\d)[A-Za-z0-9_-]{20,}/,
  /"type"\s*:\s*"service_account"/,
];

// A value that is itself a name or a route: 'forgot-password', 'csrf_token',
// "OPENAI_API_KEY" (the name of an environment variable), '/reset-password'.
function namesASecret(value) {
  const v = String(value || '');
  if (/^\/[a-z0-9/_:.-]*$/.test(v)) return true;
  if (/^[a-z][a-z_-]*$/.test(v) && /pass|pwd|secret|token|key|cred|auth/.test(v)) return true;
  // snake_case words name a variable or a stored secret: nexus_home_db_dsn.
  if (/^_*[a-z]+(?:_[a-z]+)+_*$/.test(v)) return true;
  // a placeholder in docs: atris_..., YOUR_KEY, your-token, [REDACTED]
  if (/\.\.\.$|^your[_-]|YOUR_|REDACTED|^x{4,}|^\*{3,}/i.test(v)) return true;
  if (/^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$/.test(v) && /PASS|PWD|SECRET|TOKEN|KEY|CRED|AUTH/.test(v)) return true;
  return false;
}

function isReference(value) {
  const v = String(value || '').trim();
  if (!v) return true;
  if (REFERENCE.test(v)) return true;
  if (NOT_A_VALUE.test(v)) return true;
  // ${...} or {{ }} anywhere in the value: a template, filled in later.
  if (/\$\{[^}]+\}|\{\{[^}]+\}\}|^\$[A-Za-z_]|\{[A-Za-z_][A-Za-z0-9_.]*\}/.test(v)) return true;
  return false;
}

// A bare (unquoted) value that is code, not a literal: a call, an
// attribute chain, an environment lookup, or a variable named like the
// secret it holds (password = new_password).
function isCodeValue(value) {
  const v = String(value || '').trim();
  if (isReference(v) || namesASecret(v)) return true;
  if (/[()[\]]/.test(v)) return true;
  if (/^(?:process\.env|os\.environ|os\.getenv|ENV|env|System\.getenv|config|settings|self|this|cls|params|req|request|options|opts|props|args)\b/.test(v)) return true;
  if (/^[A-Za-z_$][A-Za-z0-9_$]*(?:\??\.[A-Za-z_$][A-Za-z0-9_$]*)+$/.test(v) && !/\d/.test(v)) return true;
  if (/^[a-z_][a-zA-Z_]*$/.test(v) && /pass|pwd|secret|token|key|cred/i.test(v)) return true;
  // a camelCase variable: refreshToken = legacyRefresh
  if (/^[a-z]+(?:[A-Z][a-z]+)+$/.test(v)) return true;
  if (/^[A-Z][A-Za-z]+$/.test(v) && /^(?:String|Optional|Secret|SecretStr|Field|None|Password|Token)$/.test(v)) return true;
  return false;
}

// "pass" alone is a word ("second pass:"); db_pass and dbPass are names.
function secretName(name) {
  return SECRET_NAME.test(name) && !/^pass$|(?:by|com|sur|over|under|on)[_-]?pass$/i.test(name);
}

function quotedHit(line) {
  // type Pass = 'ground' | 'air' lists words, it sets nothing.
  if (/^\s*(?:export\s+)?type\s+\w+/.test(line)) return false;
  QUOTED_ASSIGN.lastIndex = 0;
  let m;
  while ((m = QUOTED_ASSIGN.exec(line))) {
    const name = m[1].split('.').pop();
    const value = m[3];
    // Matches can overlap ("code":"DB_PASSWORD = \"x\""), so the next try
    // starts right after this name, not after this whole match.
    QUOTED_ASSIGN.lastIndex = m.index + m[0].indexOf(m[1]) + m[1].length;
    if (!secretName(name)) continue;
    // cond ? 'pass' : 'fail' is a choice of words, not a name and a value.
    if (/\?\s*["'`]?$/.test(line.slice(0, m.index + m[0].indexOf(m[1])))) continue;
    if (isReference(value)) continue;
    // A sentence is a label or a message, not a secret: "Enter your password".
    if (/\s/.test(value.trim())) continue;
    if (value.length < 3) continue;
    if (namesASecret(value)) continue;
    return true;
  }
  return false;
}

function bareHit(line) {
  const m = BARE_ASSIGN.exec(line);
  if (!m) return false;
  const name = m[1].split('.').pop();
  if (!secretName(name)) return false;
  const value = m[2];
  if (value.length < 3) return false;
  return !isCodeValue(value);
}

function urlHit(line) {
  URL_PASSWORD.lastIndex = 0;
  let m;
  while ((m = URL_PASSWORD.exec(line))) {
    const pass = m[2];
    if (isReference(pass)) continue;
    // user:${PASS}@ or user:%s@: filled in later.
    if (/^[$%{<]/.test(pass)) continue;
    return true;
  }
  return false;
}

function pairHit(line) {
  PAIR_PASSWORD.lastIndex = 0;
  let m;
  while ((m = PAIR_PASSWORD.exec(line))) {
    const v = m[1];
    if (v.length < 3 || isCodeValue(v) || /^[$%{<]/.test(v)) continue;
    return true;
  }
  return false;
}

// The ways one source line reaches a prompt: as is, after a line number
// ("   12  DB_PASSWORD=x"), and inside a JSON string ("code":"DB_PASSWORD=x").
function readings(line) {
  const out = [line];
  const numbered = /^\s*\d+[\s:|]+/.exec(line);
  if (numbered) out.push(line.slice(numbered[0].length));
  const strings = line.match(/"(?:[^"\\]|\\.)*"/g) || [];
  for (const lit of strings) {
    if (lit.length < 6) continue;
    let inner;
    try { inner = JSON.parse(lit); } catch { inner = lit.slice(1, -1); }
    if (typeof inner === 'string') out.push(...inner.split('\n'));
  }
  return out;
}

function envPrefixHit(line) {
  ENV_PREFIX.lastIndex = 0;
  let m;
  while ((m = ENV_PREFIX.exec(line))) if (secretName(m[1]) && !isCodeValue(m[2])) return true;
  return false;
}

function lineHit(line) {
  if (SHAPES.some((re) => re.test(line))) return true;
  if (envPrefixHit(line)) return true;
  return urlHit(line) || pairHit(line) || quotedHit(line) || bareHit(line);
}

// True when the text holds a secret in one of the shapes above. Reads
// line by line.
function extraSecretHit(text) {
  for (const line of String(text || '').split('\n')) {
    if (!line.trim()) continue;
    if (readings(line).some(lineHit)) return true;
  }
  return false;
}

// ---- a real key, for the guard

// The rules above hide a line when in doubt. The guard stops an agent that
// writes a key into a file, so it has to be sure: the value itself must look
// like a key, and not like a word, a path, code or something made up.

// How often one letter follows another in ordinary words, a to z by a to z,
// from 0 for never to 9. Letters that nobody would read out loud are a key.
const PAIRS = '1565035050475706076743314173437221641832730663720041704171075066308206575000307434944072252363055352123064674431211557242875143520722166108116327306456000516232835662063664175361002181248200700332751536511040456555500026586505661403046032701151212265139061400064359341720524630364413131723482108026207301555300508534821171155267225250003062667471614324530277440130445513404146685507565453207134712560262265075640107022042002320802250445904200724582307043547304665310405263722660344366326852304072428316810430730765402050555553505006672607770002127032923180033050033331012082338016702416730663100010526473347304604703482112306455544343266657257634422373139311711540600243512256';
function wordy(word) {
  const w = word.toLowerCase();
  let sum = 0;
  for (let i = 1; i < w.length; i += 1) sum += Number(PAIRS[(w.charCodeAt(i - 1) - 97) * 26 + w.charCodeAt(i) - 97]);
  return sum / (w.length - 1) >= 4.8;
}
// How many letters and digits belong to no word, date or short number.
function noise(value) {
  let n = 0;
  for (const part of value.split(/[^A-Za-z0-9]+/)) {
    if (/^(?:[A-Za-z]{1,3}|\d{1,4}|v\d+)$/.test(part)) continue;
    for (const p of part.match(/[A-Z]+(?![a-z])|[A-Z]?[a-z]+|\d+/g) || []) if (p.length < 4 || /\d/.test(p) || !wordy(p)) n += p.length;
  }
  return n;
}
const MADE_UP = /example|sample|dummy|fake|change.?me|placeholder|redacted|your|x{4}|\.\.\.|foo|insert|replace|todo|lorem|deadbeef|cafebabe/i;
// Code, a pattern, a path, an address, a key that everybody may see, or a
// word for where the real one is kept.
const NO_KEY = /[<>(){}[\]|\\]|^(?:[a-z]+:\/\/|\.{0,2}\/|-|arn:|vault:|op:|ssm:|projects\/|keychain:|env:|file:|enc:|\$|pbkdf2|sha\d+[:$-]|AES\d|phc_|pk_|0x[0-9a-f]{40}$)|\.(?:[cm]?[jt]sx?|py|md|json|ya?ml|sh|swift|html|rb|go|java|pem|key|txt|env)(?::\d+.*)?$/i;
const SWAPPED = { '@': 'a', 4: 'a', 0: 'o', 1: 'i', 3: 'e', 5: 's', $: 's', '!': 'i', 7: 't' };
function looksReal(value, least = 6) {
  let v = String(value).trim();
  if (isReference(v) || namesASecret(v) || MADE_UP.test(v) || NO_KEY.test(v) || /^[a-z]+(?:[A-Z][a-z]+)+$/.test(v)) return false;
  // itnc ptx8 wk2t m3mk is a key in groups. Other words with gaps are a text.
  if (/\s/.test(v)) { const g = v.split(/\s+/); if (g.length < 4 || g[0].length > 6 || g.some((x) => x.length !== g[0].length)) return false; v = g.join(''); }
  if (/^(.{1,8}?)\1{2,}/.test(v)) return false;
  // 01234, abcdef and aaaa are typed by somebody who needs any value.
  const at = (i) => v.toLowerCase().charCodeAt(i);
  let plain = '';
  for (let i = 0, j; i < v.length; i = j) { const step = at(i + 1) - at(i); for (j = i + 1; Math.abs(step) < 2 && at(j) - at(j - 1) === step;) j += 1; if (j - i < 3) { j = i + 1; plain += v[i]; } }
  if (!/[a-z]/i.test(plain)) return false;
  const n = noise(plain);
  if (n < least || n < plain.length / 2) return false;
  // P4ssw0rd! is a word all the same.
  const swaps = (v.match(/[@$!\d]/g) || []).length;
  return !(v.length < 15 && swaps && swaps < 5 && noise(v.replace(/[@$!\d]/g, (x) => SWAPPED[x] || x)) < 5);
}

// What has a name of its own in front, or a form that only one service uses.
const KEY_FORMS = [
  /\bglsa_([A-Za-z0-9]{32})_[0-9a-f]{8}/, /\bglc_([A-Za-z0-9+/=]{32,})/, /\bkey-([0-9a-z]{32})\b/, /\b(?:AKIA|ASIA|AROA|AIDA)([0-9A-Z]{16,17})\b/, /\bgh[pousr]_([A-Za-z0-9]{30,})/,
  /\bgithub_pat_([A-Za-z0-9_]{40,})/, /\bxox[baprs]-([A-Za-z0-9-]{10,})/, /\bsk-(?:ant-|proj-)?([A-Za-z0-9_-]{20,})/, /\bAIza([0-9A-Za-z_-]{30,})/, /\b[rs]k_live_([A-Za-z0-9]{20,})/, /\bnpm_([A-Za-z0-9]{36})\b/,
  /\bSG\.([\w-]{16,}\.[\w-]{16,})/, /\bglpat-([\w-]{20,})/, /\bhf_([A-Za-z0-9]{30,})/, /\bdo[opr]_v1_([a-f0-9]{40,})/, /\bshp(?:at|ss|ca|pa)_([a-fA-F0-9]{32})/, /\bGOCSPX-([\w-]{20,})/, /\b\d{8,10}:AA([\w-]{33})\b/,
  /hooks\.slack\.com\/services\/([A-Z0-9/]{12,}\/\w{16,})/, /\bwhsec_([\w+/=]{20,})/, /(?<![\w-])eyJ[\w-]{8,}\.[\w-]{2,}\.([\w-]{16,})/, /otpauth:\/\/[^\s"'`]*[?&]secret=([A-Z2-7]{12,})/i,
];
const NAMED = /([A-Za-z_$][\w.$-]{0,80})\\?["'`]?\]?\s*(=>|:=|\?\?=|\|\|=|={1,3}|[:(,])\s*(?:(?:new\s+)?[\w.]+\(\s*)?(?:@|[rbuf]{0,2})(?:(["'`])((?:\\.|(?!\3)[^\\]){1,600}?)\3|\\(["'])([^"'\\]{1,600})\\\5)/g;
const ON_ITS_LINE = /^[\s#/*>|-]*(?:export\s+|set\s+|ENV\s+|ARG\s+)?["']?([A-Za-z_][\w.-]*)["']?\s*[=:]\s*([^\s'"`#;,(){}\[\]]+)\s*(?:[#;].*)?$/;
const IN_A_LINE = /(?:^|[\s;&?"'`#])(-{1,2}[A-Za-z_][\w-]*(?:=|\s+)|[A-Za-z_][\w-]*=)([^\s'"`;&,()<>]{4,})/g;
const IN_SQL = /\b(?:PASSWORD|IDENTIFIED\s+(?:BY|WITH\s+\S+\s+(?:BY|AS)))\s+(?:\\?["'`]([^\s"'`;\\]+)|(?<=\b(?:CREATE|ALTER|GRANT)\b.*)([\w!@#$%^&*-]+)(?=\s*\\?(?:;|$)))/gi;
const TOLD = /\b(?:token|secret|password|passphrase|api[ _-]?key)\s+(?:is\s+)?[:=]?\s*["'`]?([A-Za-z0-9_+/=-]{20,})/gi;
const HOLDS_KEY = /(?:secret|token|password|passwd|credentials?)(?:_?-?(?:code|value|key|string|confirmation))?$|(?:consumer|subscription|validation|jwt|crypt\w*|signing|\bn|api|app|auth|pass|secret)_?-?key$/i;
const CAN_HOLD = /(?:key|auth|signature|nonce|cookie|session(?:id)?|pin|passcode|cred(?:ential)?s?|webhook)$/i;
const FOR_ALL = /resource_?-?key|pub(?:lic|lishable)?_?-?key|primary|foreign|sort|partition|cache|dedupe|idempoten|object|(?:site|source|task|map|row|item|group|hot|lead)_?-?key|anon|color|license|encod|decod|(?:proxy|boarding|orb|full|first|second|last)_?-?pass$/i;
const isHash = (v) => /^[0-9a-f-]+$/i.test(v) || v.includes('/');

// Every match, also one that begins inside another.
function* each(re, line) {
  re.lastIndex = 0;
  for (let m = re.exec(line); m; m = re.exec(line)) { yield m; re.lastIndex = m.index + m[0].indexOf(m[1]) + m[1].length; }
}
// "user:password" as a browser sends it.
function signIn(packed) {
  const text = Buffer.from(packed, 'base64').toString('latin1');
  const [, user, pass] = /^([\x20-\x7e]+):([\x20-\x7e]+)$/.exec(text) || [];
  return user ? !MADE_UP.test(text) && noise(user) + noise(pass) >= 5 : looksReal(packed, 8);
}
// The last six letters of a key of GitHub are a sum over the others, so a
// made-up one in a test or a guide does not add up.
const DIGITS = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
function addsUp(body, sum) {
  if (!zlib.crc32) return true;
  let n = zlib.crc32(body);
  let out = '';
  for (; n > 0; n = Math.floor(n / 62)) out = DIGITS[n % 62] + out;
  return out.padStart(6, '0') === sum;
}
// A signed token says inside who it is for. In the one of every guide that is
// 1234567890, and nobody has a real one at example.com.
const OF_A_GUIDE = /"sub"\s*:\s*"?1234567890\b|@example\.(?:com|net|org)\b/;
function keyInLine(line) {
  line = line.replace(/(?<![\w-])eyJ[\w-]{8,}\.([\w-]{2,})\.[\w-]+/g, (all, says) => (OF_A_GUIDE.test(Buffer.from(says, 'base64url')) ? '' : all));
  line = line.replace(/\bgh[pousr]_([A-Za-z0-9]{30})([A-Za-z0-9]{6})(?![A-Za-z0-9])/g, (all, body, sum) => (addsUp(body, sum) ? all : ''));
  for (const re of KEY_FORMS) { const m = re.exec(line); if (m && looksReal(m[1], 8)) return { name: '', value: m[0] }; }
  const basic = /\bBasic\s+([A-Za-z0-9+/]{8,}={0,2})(?![\w+/=])/.exec(line);
  if (basic && signIn(basic[1])) return { name: 'Authorization', value: basic[1] };
  const bearer = /\bBearer\s+([\w.~+/-]{12,}=*)/.exec(line);
  if (bearer && looksReal(bearer[1], 10)) return { name: 'Authorization', value: bearer[1] };
  for (const m of line.matchAll(URL_PASSWORD)) if (looksReal(m[2], 5)) return { name: 'password', value: m[2] };
  for (const m of line.matchAll(IN_SQL)) if (looksReal(m[1] || m[2], 5)) return { name: 'password', value: m[1] || m[2] };
  const check = (full, value, least, call) => {
    const name = full.split('.').pop();
    if (FOR_ALL.test(name)) return null;
    const sure = (secretName(name) || HOLDS_KEY.test(name)) && !/^pass$/i.test(name);
    return (sure ? looksReal(value, least) : !call && CAN_HOLD.test(name) && !isHash(value) && looksReal(value, 14)) ? { name, value } : null;
  };
  for (const m of each(NAMED, line)) {
    const value = m[4] || m[6];
    const call = /[(,]/.test(m[2]);
    // "Apitoken": "{\"id\":\"568l0270t00387p15pfm\"}"
    const hit = check(m[1], /^[{[]/.test(value) ? (value.match(/[A-Za-z0-9]{20,}/) || [''])[0] : value, call ? 8 : 6, call);
    if (hit) return hit;
  }
  for (const m of each(IN_A_LINE, line)) { const hit = check(m[1].replace(/^-+|[=\s]+$/g, ''), m[2], 7); if (hit) return hit; }
  const own = ON_ITS_LINE.exec(line);
  const hit = own && check(own[1], own[2], 6);
  if (hit) return hit;
  for (const m of line.matchAll(TOLD)) if (looksReal(m[1], 14)) return { name: 'token', value: m[1] };
  return null;
}
// The first real key in a text, { name, value } or null.
function keyIn(text) {
  const own = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----([^]{0,600})/.exec(text);
  if (own && !own[0].includes('ENCRYPTED') && /^[A-Za-z0-9+/=]{40}/.test(own[1].replace(/^[\s"'+\\n,]*[\w-]+: .*$/gm, '').replace(/\\n|[\s"'+\\,]/g, ''))) return { name: 'private key', value: own[1].slice(0, 80) };
  for (const line of String(text || '').split('\n')) {
    // A line of thousands of letters was made by a program.
    const part = line.slice(0, 4000);
    const inner = (part.match(/"(?:[^"\\]|\\.)*"/g) || []).filter((x) => x.length > 20 && x.includes('\\"')).flatMap((x) => { try { return JSON.parse(x).split('\n'); } catch { return []; } });
    for (const x of [part, ...inner]) { const hit = keyInLine(x); if (hit) return hit; }
  }
  return null;
}

// ---- a text without its keys, for whoever has no business with them

// What may be a key goes as well here. A word too many costs nothing.
const PRIVATE_KEY = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----[^]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----|$)/g;
const CALLED = 'pass(?:word|wd|phrase|wort|code)?|pwd|kennwort|mot de passe|contrase[nñ]a|senha|wachtwoord|парол[ьяю]|密码|パスワード|secret|token|credentials?|dsn|(?:api|access|secret|private|signing|encryption|master|account|auth|session)[ _-]?key';
const VALUE = `(?:\\\\?(["'\`])((?:(?!\\3)[^\\n]){3,400}?)\\\\?\\3|([^\\s"'\`;&,<>(){}\\\\]{3,}))`;
// [what stands before it, whether that alone says that it is one]
const BEHIND = [
  [new RegExp(`((${CALLED})(?:[_-]?(?:base|value|raw))?[\\\\"'\`\\]]*\\s*(?:=>|:=|=|:|：)\\s*)${VALUE}`, 'gi'), true],
  [new RegExp(`(--?(${CALLED})\\s+)${VALUE}`, 'gi'), true],
  [new RegExp(`((${CALLED})\\s+(?:(?:is|ist|est|es|é|è|är|er|to|for \\S+ is)\\s+)?)${VALUE}`, 'gi'), false],
  [new RegExp(`(\\s(-u|--user)(?:\\s+|=)["']?(?!\\d+:)[^\\s:"'$]+:)${VALUE}`, 'g'), true],
  [new RegExp(`(\\b(mysql|mariadb)[\\w-]*\\b[^\\n]{0,400}?\\s-p)${VALUE}`, 'g'), true],
  [new RegExp(`(\\b(sshpass\\s+-p|redis-cli\\b[^\\n]{0,400}?\\s-a)\\s*)${VALUE}`, 'g'), true],
  [new RegExp(`(\\b(secrets?)\\b[^\\n]{0,400}?\\s--?(?:body|b|value|secret-string|plaintext)(?:\\s+|=|(?=["'])))${VALUE}`, 'g'), true],
];
// Whether a word looks like nothing that one says: sommer2026! or Xk7q.
const odd = (v) => /\d|[^\p{L}-].*[\p{L}\d]|\p{Ll}\p{Lu}/u.test(v) || (/^[\x20-\x7e]+$/.test(v) && noise(v) > 4);
function withoutKeys(text) {
  const line = (part) => {
    let t = part;
    for (let hit = keyIn(t), at; hit && (at = [hit.value, JSON.stringify(hit.value).slice(1, -1)].find((v) => t.includes(v))); hit = keyIn(t)) t = t.replaceAll(at, '[key]');
    for (const re of KEY_FORMS) t = t.replace(re, '[key]');
    for (const [re, sure] of BEHIND) t = t.replace(re, (all, front, name, mark = '', quoted, bare) => { const v = quoted || bare; return isReference(v) || v.startsWith('[key') || !(sure ? !isCodeValue(v) : odd(v.replace(/[.!?:]+$/, ''))) ? all : `${front}${mark}[key]${mark}`; });
    return t;
  };
  // keyIn reads no more than 4000 letters of a line.
  return String(text).replace(PRIVATE_KEY, '[key]').split('\n').map((l) => (l.match(/[^]{1,3900}(?=[\s"'`,;]|$)|[^]{1,3900}/g) || ['']).map(line).join('')).join('\n');
}

module.exports = { extraSecretHit, SECRET_NAME, isReference, namesASecret, looksReal, keyIn, withoutKeys };
