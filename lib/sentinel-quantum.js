'use strict';

// Sentinel quantum: is this project ready for "record now, read later"?
// Someone can save encrypted traffic today and open it once the old
// public-key math breaks. The defence is the new lock: a key exchange that
// mixes the old math with ML-KEM (X25519MLKEM768), so a recording stays shut
// unless both break.
//
// Three questions, fixed rules, no model, nothing uploaded:
//   code   where the code locks data with the old math, pins the new lock
//          off, or signs with the old math
//   tools  whether node, openssl, curl and python on this computer can ask
//          for the new lock when they call out (by library version)
//   sites  whether each named site accepts the new lock: one normal
//          handshake per site, no request sent, only sites the person names
//          or asks for with --sites-in-code
//
// It never runs the project's code and never prints a code line.
//
// Zero external deps (Node built-ins only).

const fs = require('fs');
const path = require('path');
const tls = require('tls');
const { execFileSync } = require('child_process');

const NEW_LOCK = 'X25519MLKEM768';
const OLD_LOCKS = 'X25519:P-256:P-384';
// OpenSSL 3.5 is the first release that has ML-KEM and offers it by default.
const MIN_OPENSSL = [3, 5, 0];
const MAX_FILE_BYTES = 512 * 1024;
const MAX_FILES = 20000;
const MAX_SITES = 25;
const PROBE_TIMEOUT_MS = 8000;

const CODE_EXTS = ['.py', '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.go', '.rb', '.java', '.kt', '.rs', '.php', '.cs', '.swift'];
const CONFIG_EXTS = ['.conf', '.yml', '.yaml', '.toml'];
const TEST_PATH = /(^|\/)(tests?|__tests__|spec|specs|e2e|fixtures?|testdata|mocks?)(\/|$)|(\.|_|-)(test|spec)\.[a-z]+$|(^|\/)test_[^/]+$/i;
const COMMENT_LINE = /^\s*(#|\/\/|\*|\/\*|<!--|--\s)/;
// A line that carries this marker is skipped, the same marker the secret scan honours.
const ALLOW_MARKER = /atris-security-ignore/;
// Folders of other people's code or build output the shared walker still enters.
const SKIP_PATH = /(^|\/)(\.next|\.nuxt|\.venv|vendor|site-packages|coverage|out|target|\.agent-worktrees|\.terraform|Pods)(\/|$)|\.min\.(js|mjs|cjs)$/;

// kind: lock (a recording made today opens later), pin (a line that turns
// the new lock off), sign (forgery once the math breaks, nothing to record
// today), safe (names the new math).
const RULES = [
  { id: 'rsa-encrypt', kind: 'lock', re: /\bpadding\.OAEP\b|\bPKCS1_OAEP\b|\bpublicEncrypt\s*\(|\bprivateDecrypt\s*\(|\bRSA\/ECB\/|\brsa\.Encrypt(?:OAEP|PKCS1v15)\b|['"]RSA-OAEP(?:-256)?['"]|\bOPENSSL_PKCS1_OAEP_PADDING\b/, title: 'Data is locked with RSA here. A copy saved today opens once RSA breaks.', fix: 'Lock it with a shared secret key, or wrap the key with ML-KEM next to RSA.' }, // atris-security-ignore
  { id: 'key-agreement', kind: 'lock', re: /\bX25519(?:PrivateKey|PublicKey)\b|\bx25519\.(?:X25519|ScalarMult|scalarmult|generateKey)|\bec\.ECDH\s*\(|\bcreateECDH\s*\(|\bcreateDiffieHellman(?:Group)?\s*\(|\bcrypto\.diffieHellman\s*\(|\bcrypto_box(?:_seal)?\b|\bnacl\.box\b|\bSealedBox\b|\bfrom nacl\.public\b|\bnacl\.public\b|\bECDH-ES\b|\becdh\.(?:P256|P384|P521|X25519)\s*\(|name:\s*['"]ECDH['"]|\bcurve25519\.(?:ScalarMult|X25519)\b|\bKeyAgreement\.getInstance\b/, title: 'Two sides agree on a secret with the old math here. A recording made today opens once that math breaks.', fix: 'Mix in ML-KEM so the secret needs both to break, or let TLS 1.3 with the new lock carry it.' }, // atris-security-ignore
  { id: 'new-lock-pinned-off', kind: 'pin', re: /\becdhCurve\s*:\s*['"](?![^'"]*MLKEM)[^'"]+['"]|\bset_ecdh_curve\s*\(\s*['"](?![^'"]*MLKEM)|\bssl_ecdh_curve\s+(?![^;]*MLKEM)[^;]+;|\bCurvePreferences\s*:\s*\[\]tls\.CurveID\s*\{(?![^}]*MLKEM)|\bssl_conf_command\s+Groups\s+(?![^;]*MLKEM)[^;]+;/, title: 'This line lists the key exchanges a connection may use and leaves the new lock out.', fix: 'Add X25519MLKEM768 to the list, or drop the line so the library default applies.' }, // atris-security-ignore
  { id: 'tls-capped-at-1-2', kind: 'pin', re: /\bmaxVersion\s*:\s*['"]TLSv1(?:\.[012])?['"]|\bmaximum_version\s*=\s*ssl\.TLSVersion\.TLSv1(?:_[12])?\b|\bMaxVersion\s*:\s*tls\.VersionTLS1[012]\b|\bssl_protocols\s+(?![^;]*TLSv1\.3)[^;]+;|\bSSLProtocol\s+(?!.*TLSv1\.3)(?!.*\ball\b).+/, title: 'Connections are capped below TLS 1.3 here. The new lock only exists in TLS 1.3.', fix: 'Allow TLS 1.3.' }, // atris-security-ignore
  { id: 'old-math-signature', kind: 'sign', re: /['"](?:RS|PS|ES)(?:256|384|512)K?['"]|['"]EdDSA['"]|\bEd25519(?:PrivateKey|PublicKey)\b|\bed25519\.(?:Sign|Verify|GenerateKey|NewKeyFromSeed|sign|verify)\b|\bfrom nacl\.signing\b|\bnacl\.sign\b|\b(?:rsa|ec|dsa)\.generate_private_key\s*\(|\bgenerateKeyPair(?:Sync)?\s*\(\s*['"](?:rsa|rsa-pss|ec|ed25519|dsa)['"]|\becdsa\.(?:Sign|Verify|GenerateKey)\b|\brsa\.(?:SignPKCS1v15|SignPSS|GenerateKey)\b|\bcreateSign\s*\(|\bSignature\.getInstance\b/, title: 'This signs or checks a signature with the old math. Nothing can be recorded today. A break would let someone forge it.', fix: 'No rush. Note who chose the method. Move when that side offers ML-DSA.' }, // atris-security-ignore
  { id: 'new-math-named', kind: 'safe', re: /\bX25519MLKEM768\b|\bSecP(?:256|384)r1MLKEM(?:768|1024)\b|\bmlkem(?:512|768|1024)\b|\bML_?KEM_?(?:512|768|1024)\b|\bml_kem\b|\bml_dsa\b|\bslh_dsa\b|\bML_?DSA_?(?:44|65|87)\b|\bmldsa(?:44|65|87)\b|\bsntrup761x25519\b|\bKyber(?:512|768|1024)\b|\bDilithium[235]\b|\bliboqs\b|\bfrom oqs\b|\bimport oqs\b/, title: 'The new math is named here.', fix: '' }, // atris-security-ignore
];

// ---------------------------------------------------------------- code

function isTestPath(rel) {
  return TEST_PATH.test(rel);
}

// One finding per rule per line. Comment lines and lines that only talk
// about the method are skipped. The line itself is never kept.
function checkText(rel, text) {
  const out = [];
  const lines = String(text).split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (line.length > 2000 || COMMENT_LINE.test(line) || ALLOW_MARKER.test(line)) continue;
    for (const rule of RULES) {
      if (rule.re.test(line)) out.push({ rule: rule.id, kind: rule.kind, file: rel, line: i + 1, title: rule.title, fix: rule.fix });
    }
  }
  return out;
}

const SITE_RE = /https:\/\/([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+)(?=[/:'"`\s)?#]|$)/gi;
const SITE_SKIP = /(^|\.)(example\.(com|org|net)|example|localhost|test|invalid|local|internal|w3\.org|schema\.org|json-schema\.org|github\.com|githubusercontent\.com|npmjs\.(com|org)|pypi\.org|mozilla\.org|wikipedia\.org|stackoverflow\.com|apache\.org|opensource\.org|creativecommons\.org|shields\.io|localhost\.run)$/i;

function sitesInText(text) {
  const out = [];
  let m;
  SITE_RE.lastIndex = 0;
  while ((m = SITE_RE.exec(text))) {
    const host = m[1].toLowerCase();
    if (!SITE_SKIP.test(host) && !/^[0-9.]+$/.test(host)) out.push(host);
  }
  return out;
}

// Copies of the same code that agents and tools leave inside a project. Read
// them and one real line shows up once per copy, and the copies use up the
// file budget before the real code is reached.
const COPY_DIR = /(^|\/)(\.claude\/worktrees|\.codex\/worktrees|\.atris\/salvage|\.agent-worktrees|\.worktrees)$/;

// The same folder names the shared walker in sentinel-agents leaves out.
const WALK_SKIP_NAMES = new Set(['node_modules', '.git', '__pycache__', '.venv', 'venv', 'dist', 'build', '.trash', '.Trash']);

// A folder whose .git is a file pointing into some repo's .git/worktrees is a
// linked work copy. Submodules point into .git/modules and are kept.
function isLinkedCopy(dir) {
  try {
    const marker = path.join(dir, '.git');
    if (!fs.lstatSync(marker).isFile()) return false;
    return /^gitdir:.*[\\/]\.git[\\/]worktrees[\\/]/m.test(fs.readFileSync(marker, 'utf8'));
  } catch { return false; }
}

// The shared walker plus pruning of copies before they are entered, so the
// file budget goes to the real code. Returns the files and the copies skipped.
function walkSkippingCopies(root, { exts, limit }) {
  const out = [];
  const copies = [];
  const visit = (dir) => {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (out.length >= limit) return;
      const p = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (WALK_SKIP_NAMES.has(e.name)) continue;
        const rel = path.relative(root, p).split(path.sep).join('/');
        if (COPY_DIR.test(rel) || isLinkedCopy(p)) { copies.push(rel); continue; }
        visit(p);
        continue;
      }
      if (!e.isFile()) continue;
      if (exts && !exts.some((x) => e.name.toLowerCase().endsWith(x))) continue;
      out.push(p);
    }
  };
  visit(root);
  out.copies = copies;
  return out;
}

function scanCode(root, { walk = walkSkippingCopies, maxFiles = MAX_FILES } = {}) {
  const files = walk(root, { exts: [...CODE_EXTS, ...CONFIG_EXTS], limit: maxFiles });
  const places = [];
  const sites = new Map();
  let read = 0;
  let inTests = 0;
  const tooBig = [];
  for (const file of files) {
    const rel = path.relative(root, file).split(path.sep).join('/');
    if (SKIP_PATH.test(rel)) continue;
    let text;
    try {
      if (fs.statSync(file).size > MAX_FILE_BYTES) { tooBig.push(rel); continue; }
      text = fs.readFileSync(file, 'utf8');
    } catch { continue; }
    read += 1;
    const isConfig = CONFIG_EXTS.some((x) => rel.toLowerCase().endsWith(x));
    const found = checkText(rel, text).filter((f) => !isConfig || f.kind === 'pin');
    if (isTestPath(rel)) { inTests += found.filter((f) => f.kind !== 'safe').length; continue; }
    places.push(...found);
    if (!isConfig) for (const host of sitesInText(text)) sites.set(host, (sites.get(host) || 0) + 1);
  }
  const ranked = [...sites.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([host, count]) => ({ host, count }));
  return { files: read, incomplete: files.length >= maxFiles, places, in_tests: inTests, too_big: tooBig, sites: ranked, copies_skipped: (files.copies || []).length };
}

// ---------------------------------------------------------------- tools

function parseVersion(text) {
  const m = String(text || '').match(/(\d+)\.(\d+)\.(\d+)/);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

function atLeast(v, min) {
  for (let i = 0; i < 3; i += 1) {
    if (v[i] !== min[i]) return v[i] > min[i];
  }
  return true;
}

// 'yes', 'no' or 'unknown' from a line that names the TLS library.
function libraryCan(text) {
  const s = String(text || '');
  if (!s) return { can: 'unknown', library: '' };
  const open = s.match(/OpenSSL[ /]v?(\d+\.\d+\.\d+)/i);
  if (/LibreSSL|SecureTransport|Secure Transport|Schannel/i.test(s) && !open) {
    const name = s.match(/LibreSSL[ /]?[\d.]*|SecureTransport|Secure Transport|Schannel/i)[0].trim();
    return { can: 'no', library: name };
  }
  if (open) return { can: atLeast(parseVersion(open[1]), MIN_OPENSSL) ? 'yes' : 'no', library: `OpenSSL ${open[1]}` };
  const other = s.match(/BoringSSL|AWS-LC|GnuTLS[ /]?[\d.]*|wolfSSL[ /]?[\d.]*|rustls[ /]?[\d.]*/i);
  return { can: 'unknown', library: other ? other[0].trim() : '' };
}

function runTool(run, cmd, args) {
  try { return String(run(cmd, args, { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] }) || ''); } catch { return null; }
}

// What the tools on this computer can ask for. Only programs on PATH, never
// a program inside the project folder.
function checkTools({ runTool: run = execFileSync, versions = process.versions } = {}) {
  const tools = [];
  const node = versions.openssl ? libraryCan(`OpenSSL ${String(versions.openssl).replace(/[^0-9.].*$/, '')}`) : { can: 'unknown', library: '' };
  tools.push({ tool: 'node', found: true, ...node });
  const openssl = runTool(run, 'openssl', ['version']);
  tools.push({ tool: 'openssl', found: openssl !== null, ...libraryCan(openssl) });
  const curl = runTool(run, 'curl', ['--version']);
  tools.push({ tool: 'curl', found: curl !== null, ...libraryCan(curl === null ? '' : curl.split('\n')[0]) });
  // -I keeps python from loading anything out of the current folder.
  const py = runTool(run, 'python3', ['-I', '-c', 'import ssl; print(ssl.OPENSSL_VERSION)']);
  tools.push({ tool: 'python3', found: py !== null, ...libraryCan(py) });
  return tools;
}

// ---------------------------------------------------------------- sites

const HOST_SHAPE = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

// "atris.ai", "atris.ai:8443" or "https://atris.ai/x" to { host, port }.
function parseSite(input) {
  let s = String(input || '').trim().toLowerCase();
  s = s.replace(/^https:\/\//, '').replace(/[/?#].*$/, '');
  const m = s.match(/^([^:]+)(?::(\d{1,5}))?$/);
  // A bare number address has no name to check the certificate against.
  if (!m || !HOST_SHAPE.test(m[1]) || /^[0-9.]+$/.test(m[1])) throw new Error(`not a site name: ${String(input).slice(0, 80)}`);
  const port = m[2] ? Number(m[2]) : 443;
  if (port < 1 || port > 65535) throw new Error(`not a port: ${m[2]}`);
  return { host: m[1], port };
}

function plainReason(err) {
  const code = String((err && err.code) || '');
  const msg = String((err && err.message) || '');
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return 'the name was not found';
  if (code === 'ECONNREFUSED') return 'nothing answered on that port';
  if (code === 'ETIMEDOUT' || code === 'TIMEOUT') return 'no answer in time';
  if (/CERT|certificate|self.signed|altnames/i.test(code + msg)) return 'its certificate did not check out';
  if (/HANDSHAKE_FAILURE|handshake failure|INSUFFICIENT_SECURITY|insufficient security|NO_SUITABLE|no suitable|ILLEGAL_PARAMETER/i.test(code + msg)) return 'refused';
  return 'the connection failed';
}

// One handshake that offers only `groups`. Resolves, never rejects.
function handshake({ host, port }, groups, { connect = tls.connect, timeoutMs = PROBE_TIMEOUT_MS, tlsOptions = {} } = {}) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (v) => { if (!done) { done = true; resolve(v); } };
    let socket;
    try {
      socket = connect({ host, port, servername: host, ecdhCurve: groups, timeout: timeoutMs, ...tlsOptions }, () => {
        const protocol = socket.getProtocol ? socket.getProtocol() : '';
        socket.destroy();
        finish({ ok: true, protocol });
      });
    } catch (e) { finish({ ok: false, thrown: true, reason: plainReason(e) }); return; }
    socket.on('error', (e) => finish({ ok: false, reason: plainReason(e) }));
    socket.on('timeout', () => { socket.destroy(); finish({ ok: false, reason: 'no answer in time' }); });
  });
}

// accepts      the site completed a handshake that offered only the new lock
// refuses      it turned that down and completed one with the old locks
// unreachable  neither handshake completed
// unchecked    this node cannot ask for the new lock
async function probeSite(site, deps = {}) {
  const base = { host: site.host, port: site.port };
  if (deps.canAsk === false) return { ...base, status: 'unchecked', reason: 'this node cannot ask for the new lock' };
  const first = await handshake(site, NEW_LOCK, deps);
  if (first.ok) return { ...base, status: 'accepts', protocol: first.protocol };
  if (first.thrown) return { ...base, status: 'unchecked', reason: 'this node cannot ask for the new lock' };
  const second = await handshake(site, OLD_LOCKS, deps);
  if (second.ok) return { ...base, status: 'refuses', protocol: second.protocol };
  return { ...base, status: 'unreachable', reason: second.reason || first.reason };
}

async function probeSites(sites, deps = {}) {
  const out = [];
  for (const site of sites) out.push(await probeSite(site, deps));
  return out;
}

// ---------------------------------------------------------------- result

// fail  a site that was asked turned the new lock down
// warn  code locks data with the old math or pins the new lock off, a tool
//       here cannot ask for the new lock, or a site could not be checked
// pass  none of those
function gradeOf({ code, tools, sites }) {
  if (sites.some((s) => s.status === 'refuses')) return 'fail';
  const risky = code.places.some((p) => p.kind === 'lock' || p.kind === 'pin');
  const oldTool = tools.some((t) => t.found && t.can === 'no');
  const unsure = sites.some((s) => s.status !== 'accepts');
  return risky || oldTool || unsure ? 'warn' : 'pass';
}

async function runQuantum(root, { hosts = [], sitesInCode = false, deps = {} } = {}) {
  const code = scanCode(root, deps);
  const tools = (deps.checkTools || checkTools)(deps);
  const wanted = new Map();
  for (const h of hosts) { const s = parseSite(h); wanted.set(`${s.host}:${s.port}`, { ...s, from: 'named' }); }
  let skippedSites = 0;
  if (sitesInCode) {
    for (const { host } of code.sites) {
      if (wanted.has(`${host}:443`)) continue;
      if (wanted.size >= MAX_SITES) { skippedSites += 1; continue; }
      wanted.set(`${host}:443`, { host, port: 443, from: 'code' });
    }
  }
  const node = tools.find((t) => t.tool === 'node');
  const list = [...wanted.values()];
  const probed = await probeSites(list, { ...deps, canAsk: deps.canAsk !== undefined ? deps.canAsk : !(node && node.can === 'no') });
  const sites = probed.map((p, i) => ({ ...p, from: list[i].from }));
  const result = { code, tools, sites, skipped_sites: skippedSites };
  result.grade = gradeOf(result);
  return result;
}

// ---------------------------------------------------------------- report

const KIND_HEAD = {
  lock: 'locks data with the old math. a copy saved today opens later',
  pin: 'turns the new lock off',
  sign: 'signs with the old math. nothing to record today, forgery risk later',
};

function count(n, one, many) { return `${n} ${n === 1 ? one : many}`; }

function renderReport(result, { max = 40 } = {}) {
  const { code, tools, sites } = result;
  const L = [''];
  L.push(`  sentinel quantum: read ${count(code.files, 'file', 'files')} in this project`);
  L.push('  the new lock is a key exchange that mixes the old math with ML-KEM (X25519MLKEM768).');
  L.push('  a recording made today stays shut unless both break.');
  L.push('');
  L.push('  sites');
  if (!sites.length) L.push('    none asked. name yours with --host example.com');
  for (const s of sites) {
    const name = s.port === 443 ? s.host : `${s.host}:${s.port}`;
    if (s.status === 'accepts') L.push(`    accepts    ${name}`);
    else if (s.status === 'refuses') L.push(`    refuses    ${name}  it only offers the old locks${s.protocol ? ` (${s.protocol})` : ''}`);
    else if (s.status === 'unchecked') L.push(`    unchecked  ${name}  ${s.reason}`);
    else L.push(`    no answer  ${name}  ${s.reason}`);
  }
  if (result.skipped_sites) L.push(`    ${count(result.skipped_sites, 'more site', 'more sites')} in the code not asked. this check asks at most ${MAX_SITES}`);
  L.push('');
  L.push('  tools on this computer, when they call out');
  for (const t of tools) {
    if (!t.found) { L.push(`    not here   ${t.tool}`); continue; }
    const lib = t.library ? ` (${t.library})` : '';
    if (t.can === 'yes') L.push(`    can ask    ${t.tool}${lib}`);
    else if (t.can === 'no') L.push(`    cannot     ${t.tool}${lib}  it cannot ask for the new lock`);
    else L.push(`    unknown    ${t.tool}${lib}`);
  }
  L.push('    the server that runs this code has its own tools. run this check there too');
  L.push('');
  L.push('  code');
  const shown = code.places.filter((p) => p.kind !== 'safe');
  if (!shown.length) L.push('    no place found that uses the old math');
  let left = max;
  for (const kind of ['pin', 'lock', 'sign']) {
    const rows = shown.filter((p) => p.kind === kind);
    if (!rows.length) continue;
    L.push(`    ${count(rows.length, 'place', 'places')}: ${KIND_HEAD[kind]}`);
    const take = rows.slice(0, Math.max(0, left));
    for (const p of take) L.push(`      ${p.file}:${p.line}`);
    left -= take.length;
    if (rows.length > take.length) L.push(`      and ${rows.length - take.length} more. run with --json to see all`);
    const fixes = [...new Set(rows.map((p) => p.fix).filter(Boolean))];
    for (const f of fixes) L.push(`      fix: ${f.toLowerCase()}`);
  }
  const safe = code.places.filter((p) => p.kind === 'safe').length;
  if (safe) L.push(`    ${count(safe, 'place names', 'places name')} the new math`);
  if (code.in_tests) L.push(`    ${count(code.in_tests, 'more place', 'more places')} in test files, not listed`);
  if (code.copies_skipped) L.push(`    skipped ${count(code.copies_skipped, 'copy', 'copies')} of the code that agents or tools left here, so each place shows once`);
  if ((code.too_big || []).length) L.push(`    not read, over ${MAX_FILE_BYTES / 1024} KB: ${code.too_big.slice(0, 5).join(', ')}${code.too_big.length > 5 ? ` and ${code.too_big.length - 5} more` : ''}`);
  if (code.incomplete) L.push('    this project has more files than one check reads. the list is not complete');
  const unasked = code.sites.filter((s) => !sites.some((x) => x.host === s.host));
  if (unasked.length) {
    L.push('');
    L.push(`  the code names ${count(code.sites.length, 'outside site', 'outside sites')}. ask them too with --sites-in-code`);
    L.push(`    ${unasked.slice(0, 8).map((s) => s.host).join(', ')}${unasked.length > 8 ? `, and ${unasked.length - 8} more` : ''}`);
  }
  L.push('');
  const word = { pass: 'nothing here leaves a recording that opens later', warn: 'a few things to look at', fail: 'at least one site turned the new lock down' }[result.grade];
  L.push(`  overall: ${result.grade}. ${word}`);
  L.push('  what this cannot tell you: fixed patterns miss code that hides its method, and a');
  L.push('  site that accepts the new lock still uses the old one for a visitor who cannot ask.');
  L.push('  stored data locked with a shared secret key (AES, Fernet) is not part of this risk.');
  L.push('  nothing was sent anywhere. each site got one handshake and no request.');
  L.push('');
  return L.join('\n');
}

module.exports = {
  RULES,
  checkText,
  isTestPath,
  scanCode,
  libraryCan,
  checkTools,
  parseSite,
  handshake,
  probeSite,
  runQuantum,
  gradeOf,
  renderReport,
};
