'use strict';

// Sentinel on Atris: hosted engines, credit quotes, run upload, and the
// review timer. lib/security-audit.js does the audit; this file only talks
// to the Atris backend and the local timer.
//
//   engines   atris:fast hunts, atris:pro verifies and critiques, through
//             POST /api/atris2/turn. The backend's turn billing charges the
//             credits; this file only reads what each turn's receipt reports.
//   quote     GET /api/atris2/billing/quote prices one call per model, so the
//             caller can show an estimate before any spend.
//   upload    POST /api/sentinel/runs gets summary fields only (titles,
//             locations, counts). Never source, traces, or code lines.
//   schedule  the same launchd/cron timer `atris worktree sweep --install` uses.
//
// Zero external deps (Node built-ins only).

const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const https = require('https');
const { readJson: readJsonFile } = require('./json-file');

const HUNTER_MODEL = 'atris:fast';
const VERIFIER_MODEL = 'atris:pro';
const LOCAL_ENGINES = ['codex', 'claude'];
const SEVERITIES = ['critical', 'high', 'medium', 'low', 'informational'];
const MAX_UPLOAD_BYTES = 1024 * 1024;
const MAX_UPLOAD_FINDINGS = 500;
const SCHEDULE_EVERY = { day: 86400, week: 7 * 86400 };

// ---------------------------------------------------------------- identity

function authToken({ env = process.env, loadCredentials } = {}) {
  if (env.OBELISK_AUTH_TOKEN) return env.OBELISK_AUTH_TOKEN;
  if (env.ATRIS_TOKEN) return env.ATRIS_TOKEN;
  try {
    const load = loadCredentials || require('../utils/auth').loadCredentials;
    const creds = load();
    return creds && creds.token ? String(creds.token) : '';
  } catch {
    return '';
  }
}

// What a person reads when this computer's Atris sign-in cannot reach the models.
const SIGNED_OUT = 'This computer is signed out of Atris. Sign it in again.';

// Scopes a scoped pass (a token of type agent_access) can carry that never
// open the model turn (POST /api/atris2/turn). The backend refuses every route
// a pass's scopes do not name (atrisos-backend services/agent_scopes.py
// scope_allows, default deny), and none of these names that route. Left out on
// purpose: "account", which opens every route its login could reach, and
// "ai:complete", the one other scope about model calls. An unknown scope is
// never in this list, so a pass carrying one is not called signed out.
const NON_MODEL_SCOPES = new Set([
  'x-search', 'youtube', 'gmail-read', 'calendar-read', 'commerce:quote', 'transactions:read',
  'scoreboard:read', 'scoreboard:write', 'sms:send', 'integrations:act', 'payments:write',
  'files:read', 'files:write', 'groups:read', 'groups:write', 'mcp:publish', 'mcp:workspace:read',
  'mcp:workspace:run', 'mcp:plaza', 'mcp:town:build', 'world', 'pay',
]);

// Whether this token can call the Atris models, judged on this computer only
// (no request). Signed out only when that is sure: no token, a readable pass
// whose expiry has passed, or a scoped pass whose every scope is one that never
// opens the model turn. A token that cannot be read is left to the server.
function modelSignIn(token, { now = Date.now() } = {}) {
  const raw = String(token || '').trim();
  if (!raw) return { signed_in: false, why: 'no_token' };
  let claims = null;
  try { claims = require('../utils/auth').decodeJwtClaims(raw); } catch {}
  if (!claims || typeof claims !== 'object') return { signed_in: true, why: null };
  if (typeof claims.exp === 'number' && claims.exp * 1000 <= now) return { signed_in: false, why: 'expired' };
  if (claims.type === 'agent_access' && Array.isArray(claims.scopes)
    && claims.scopes.every((scope) => NON_MODEL_SCOPES.has(String(scope)))) {
    return { signed_in: false, why: 'scoped' };
  }
  return { signed_in: true, why: null };
}

// Whether a failed model call failed on the sign-in: the server refused the
// pass (401 or 403) or said it expired or was revoked.
function isSignInFailure(reason) {
  const raw = String(reason || '');
  return /\bthe server said (401|403)\b/.test(raw)
    || /\b(token|session|login|credentials?)\b[^\n]{0,40}\b(expired|revoked|invalid)\b/i.test(raw)
    || /\b(expired|revoked|invalid)\b[^\n]{0,20}\b(token|session|login|credentials?)\b/i.test(raw)
    || /\bnot authenticated\b|could not validate credentials/i.test(raw);
}

function apiBase() {
  return require('../utils/api').getApiBaseUrl();
}

// A local engine counts as available when its binary is on PATH.
function localEngineAvailable(name, { env = process.env, platform = process.platform } = {}) {
  const exts = platform === 'win32' ? (env.PATHEXT || '.EXE;.CMD;.BAT').split(';') : [''];
  for (const dir of String(env.PATH || '').split(path.delimiter).filter(Boolean)) {
    for (const ext of exts) {
      try { fs.accessSync(path.join(dir, `${name}${ext}`), fs.constants.X_OK); return true; } catch {}
    }
  }
  return false;
}

// Which engines run the review. An explicit choice always wins; with none,
// local engines stay the default and Atris models step in only when no local
// engine is installed and the user is logged in.
function resolveEngines({ engine = null, hunter = null, verifier = null, token = '', env = process.env } = {}) {
  if (engine && engine !== 'atris' && engine !== 'local') throw new Error('--engine must be atris or local');
  if (engine === 'atris' && (hunter || verifier)) throw new Error('pick --engine atris or --hunter and --verifier, not both');
  if (engine === 'atris') {
    if (!token) throw new Error('reviews on atris models need a login; run atris login first');
    return { mode: 'atris', hunter: HUNTER_MODEL, verifier: VERIFIER_MODEL, chosen: 'flag' };
  }
  if (hunter || verifier) return { mode: 'local', hunter: hunter || null, verifier: verifier || null, chosen: 'flag' };
  const installed = LOCAL_ENGINES.filter((name) => localEngineAvailable(name, { env }));
  // Both installed: codex finds, claude checks. One installed: it does both
  // in separate sessions, so a person with only Claude Code still gets a review.
  if (installed.length === LOCAL_ENGINES.length) return { mode: 'local', hunter: null, verifier: null, chosen: 'default' };
  if (installed.length === 1) return { mode: 'local', hunter: installed[0], verifier: installed[0], chosen: 'only_one_local', only: installed[0] };
  if (token && engine !== 'local') return { mode: 'atris', hunter: HUNTER_MODEL, verifier: VERIFIER_MODEL, chosen: 'no_local_engine' };
  return { mode: 'local', hunter: null, verifier: null, chosen: 'none_installed' };
}

// The plain words a person sees when no AI tool is on this computer. The
// review never pretends to run without one.
function noEngineMessage({ loggedIn = false } = {}) {
  return [
    '',
    '  sentinel needs Claude Code or Codex on this computer to read your code.',
    '  neither was found.',
    '',
    '  install one, sign in once, then run atris sentinel again:',
    '    Claude Code   npm install -g @anthropic-ai/claude-code   then: claude',
    '    Codex         npm install -g @openai/codex               then: codex login',
    '',
    loggedIn
      ? '  or run it on atris models: atris sentinel --engine atris'
      : '  or run it on atris models: atris login, then atris sentinel --engine atris',
    '  that costs atris credits, shows the price first, and sends the files it reads to atris.',
    '',
  ].join('\n');
}

// Is this AI tool signed in? Asks the tool's own free status command, so no
// model is called. true or false only when the tool answered clearly; null
// when it could not say (an older tool, a key in the environment, a cloud
// provider), and null never stops a review.
const SIGN_IN = {
  codex: { args: ['login', 'status'], keys: ['OPENAI_API_KEY', 'CODEX_API_KEY'], how: 'codex login' },
  claude: { args: ['auth', 'status'], keys: ['ANTHROPIC_API_KEY', 'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'ANTHROPIC_AUTH_TOKEN'], how: 'claude auth login' },
};

function engineSignedIn(name, { env = process.env, spawnSync = require('child_process').spawnSync, timeoutMs = 8000 } = {}) {
  const how = SIGN_IN[name];
  if (!how || how.keys.some((k) => env[k])) return null;
  // Run from an empty folder of its own, never the project.
  let r;
  let cwd = null;
  try {
    cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-sentinel-signin-'));
    r = spawnSync(name, how.args, { cwd, env, encoding: 'utf8', timeout: timeoutMs, stdio: ['ignore', 'pipe', 'pipe'] });
  } catch { return null; } finally {
    if (cwd) try { fs.rmSync(cwd, { recursive: true, force: true }); } catch {}
  }
  if (!r || r.error || r.signal || typeof r.status !== 'number') return null;
  const text = `${r.stdout || ''}\n${r.stderr || ''}`;
  if (name === 'claude') {
    const m = /"loggedIn"\s*:\s*(true|false)/.exec(text);
    return m ? m[1] === 'true' : null;
  }
  if (r.status === 0 && /logged in/i.test(text) && !/not logged in/i.test(text)) return true;
  if (r.status !== 0 && /not logged in/i.test(text)) return false;
  return null;
}

function signInHow(name) {
  return (SIGN_IN[name] && SIGN_IN[name].how) || `${name} login`;
}

// Sentinel reviews a person's own project, which is usually not an Atris
// workspace. There it writes nothing inside the project: the AI tool
// resource log is turned off, and with no .atris folder the usage count
// never starts either. An Atris workspace keeps its logs as before.
function keepProjectClean(start, env = process.env) {
  let root = path.resolve(start || process.cwd());
  try {
    const top = require('child_process').execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    if (top) root = top;
  } catch {}
  if (fs.existsSync(path.join(root, '.atris'))) return false;
  env.ATRIS_ENGINE_RESOURCE_LOG = 'off';
  return true;
}

// A named tool that is not installed gets one plain line, before any wait.
function missingEngines(names, { env = process.env } = {}) {
  return [...new Set(names.filter(Boolean))].filter((n) => !/^atris:/i.test(n) && !localEngineAvailable(n, { env }));
}

function usesAtrisModels(meta) {
  const e = (meta && meta.engines) || {};
  return [e.hunter, e.verifier, e.critic].some((x) => /^atris:/i.test(String(x || '')));
}

// ---------------------------------------------------------------- http

// timeoutMs ends it after that long without a word, wholeMs after that long in
// all, and mostBytes when the answer grows past it.
// still: asked once the connection stands, right before the body leaves. No
// means that it stays here.
function request(method, url, { token, body = null, accept = 'application/json', timeoutMs = 30000, wholeMs = 0, mostBytes = Infinity, onData = null, still = null } = {}) {
  return new Promise((resolve, reject) => {
    let parsed;
    try { parsed = new URL(url); } catch (e) { reject(new Error(`bad url: ${url}`)); return; }
    const transport = parsed.protocol === 'https:' ? https : http;
    const data = body === null ? null : Buffer.from(JSON.stringify(body));
    const headers = { Accept: accept, 'User-Agent': 'atris-cli-sentinel' };
    if (token) headers.Authorization = `Bearer ${token}`;
    if (data) { headers['Content-Type'] = 'application/json'; headers['Content-Length'] = data.length; }
    const req = transport.request({
      hostname: parsed.hostname,
      port: parsed.port || (parsed.protocol === 'https:' ? 443 : 80),
      path: `${parsed.pathname}${parsed.search}`,
      method,
      headers,
    }, (res) => {
      res.setEncoding('utf8');
      let text = '';
      res.on('data', (chunk) => { text += chunk; if (text.length > mostBytes) { req.destroy(new Error('the answer is too long')); return; } if (onData && res.statusCode >= 200 && res.statusCode < 300) onData(chunk); });
      res.on('end', () => {
        let json = null;
        try { json = text ? JSON.parse(text) : null; } catch {}
        resolve({ status: res.statusCode, text, json });
      });
      res.on('error', reject);
    });
    req.setTimeout(timeoutMs, () => req.destroy(new Error(`timed out after ${Math.round(timeoutMs / 1000)}s`)));
    if (wholeMs) { const clock = setTimeout(() => req.destroy(new Error(`timed out after ${Math.round(wholeMs / 1000)}s`)), wholeMs); req.on('close', () => clearTimeout(clock)); }
    req.on('error', reject);
    const leave = () => { if (data) req.write(data); req.end(); };
    if (!still) { leave(); return; }
    req.once('socket', (s) => {
      const go = () => (still() ? leave() : req.destroy(Object.assign(new Error('things changed on the way'), { stopped: true })));
      if (s.connecting || s.secureConnecting) s.once(transport === https ? 'secureConnect' : 'connect', go); else go();
    });
  });
}

function httpError(res) {
  const detail = res.json && (res.json.detail || res.json.error);
  const text = typeof detail === 'string' ? detail : (detail ? JSON.stringify(detail) : String(res.text || '').slice(0, 200));
  return `the server said ${res.status}${text ? `: ${text}` : ''}`;
}

// ---------------------------------------------------------------- engines

// The strict secret check: every scanner rule, matched raw, plus the
// shapes the scanner's quality bar lets through (database passwords,
// connection strings, values named like a password or key, basic auth:
// lib/sentinel-secret-shapes.js). No allow markers and no placeholder
// exemptions, so `example` next to a token does not let it through.
function strictSecretHit(text) {
  let rules = [];
  try { rules = require('./security-scan').SECRET_RULES || []; } catch {}
  const hit = String(text || '').split('\n').some((part) => rules.some((rule) => {
    if (rule.scanOnly) return false;
    try { rule.re.lastIndex = 0; return rule.re.test(part); } catch { return true; }
  }));
  if (hit) return true;
  try { return require('./sentinel-secret-shapes').extraSecretHit(text); } catch { return true; }
}

// Long encoded runs: 40+ base64 characters holding at least one digit, plus
// or equals sign (plain words and slash paths have none), or 40+ hex digits.
const LONG_BASE64 = /[A-Za-z0-9+/=_-]{40,}/g;
const LONG_HEX = /[0-9a-fA-F]{40,}/;
function hasEncodedRun(line) {
  if (LONG_HEX.test(line)) return true;
  for (const m of String(line).match(LONG_BASE64) || []) if (/[0-9+=]/.test(m)) return true;
  return false;
}

const PRIVATE_KEY_BEGIN = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY( BLOCK)?-----/;
const PRIVATE_KEY_END = /-----END [A-Z0-9 ]*PRIVATE KEY( BLOCK)?-----/;

// Every message bound for an Atris model passes through here, so no prompt
// part (seeded lines, cited code, source blocks, candidate JSON) can skip
// it. Whole private key blocks go, BEGIN through END (to the end of the
// message when END never comes). Then any line with a secret rule match,
// read as is or with JSON escapes undone, or with a long encoded run goes.
const HIDDEN_LINE = '[line hidden: looks like a secret]';
function redactOutgoing(message) {
  let hidden = 0;
  const lines = String(message || '').split('\n');
  let inKey = false;
  const out = lines.map((line) => {
    const variants = [line, line.replace(/\\"/g, '"').replace(/\\'/g, "'"), line.replace(/\\n/g, '\n')];
    if (!inKey && variants.some((v) => PRIVATE_KEY_BEGIN.test(v))) {
      inKey = !variants.some((v) => PRIVATE_KEY_END.test(v));
      hidden += 1;
      return HIDDEN_LINE;
    }
    if (inKey) {
      if (PRIVATE_KEY_END.test(line)) inKey = false;
      hidden += 1;
      return HIDDEN_LINE;
    }
    if (variants.some((v) => PRIVATE_KEY_END.test(v) || strictSecretHit(v) || hasEncodedRun(v))) {
      hidden += 1;
      return HIDDEN_LINE;
    }
    return line;
  });
  // The home folder path names the person, so it is written as ~.
  return { text: hideHome(out.join('\n')), hidden };
}

function hideHome(text) {
  let out = text;
  const homes = [...new Set([process.env.HOME, os.homedir()].filter((h) => h && h.length > 1 && h !== '/'))].sort((a, b) => b.length - a.length);
  for (const h of homes) {
    const esc = h.replace(/\/+$/, '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    out = out.replace(new RegExp(`${esc}(?=$|[/\\s'"\`:;,)\\]}])`, 'gm'), '~');
  }
  return out;
}

// One turn on an Atris model. The reply streams as server-sent events: text
// arrives as text_delta, the final answer as result, and the receipt carries
// what the turn was charged.
// onText, when given, gets each piece of text as it arrives (for a reply shown live).
async function runAtrisTurn({ model, prompt, token, base = apiBase(), timeoutMs = 15 * 60 * 1000, maxOutputTokens = null, onText = null }) {
  let buffer = '';
  let text = '';
  let result = null;
  let credits = 0;
  let billed = false;
  const errors = [];
  const readBilling = (billing) => {
    if (!billing || typeof billing !== 'object') return;
    billed = true;
    if (billing.billed === false) return;
    const c = Number(billing.credits_charged);
    if (Number.isFinite(c) && c > 0) credits += c;
  };
  const handle = (block) => {
    const data = block.split(/\r?\n/).filter((l) => l.startsWith('data:')).map((l) => l.replace(/^data:\s?/, '')).join('\n').trim();
    if (!data || data === '[DONE]') return;
    let ev;
    try { ev = JSON.parse(data); } catch { return; }
    if (!ev || typeof ev !== 'object') return;
    if ((ev.type === 'text_delta' || ev.type === 'text') && ev.content) {
      text += ev.content;
      if (onText) { try { onText(String(ev.content)); } catch {} }
    }
    if (ev.type === 'result' && ev.result) result = String(ev.result);
    if (ev.type === 'error' || ev.error) errors.push(String(ev.error || ev.message || 'stream error'));
    readBilling((ev.receipt && ev.receipt.billing) || ev.billing);
  };
  const onData = (chunk) => {
    buffer += chunk;
    let at = buffer.indexOf('\n\n');
    while (at !== -1) { handle(buffer.slice(0, at)); buffer = buffer.slice(at + 2); at = buffer.indexOf('\n\n'); }
  };
  const { text: message } = redactOutgoing(prompt);
  const body = { message, model, max_turns: 1, disable_connector_tools: true };
  if (Number.isInteger(maxOutputTokens) && maxOutputTokens >= 16) body.max_output_tokens = Math.min(8192, maxOutputTokens);
  let res;
  try {
    res = await request('POST', `${base}/atris2/turn`, { token, body, accept: 'text/event-stream', timeoutMs, onData });
  } catch (e) {
    return { ok: false, stdout: '', reason: e.message, credits_charged: 0, billed: false };
  }
  if (res.status < 200 || res.status >= 300) return { ok: false, stdout: '', reason: httpError(res), credits_charged: 0, billed: res.status === 402 ? false : billed };
  if (buffer.trim()) handle(buffer);
  // A plain JSON reply (no stream) still counts.
  if (!text && !result && res.json && typeof res.json === 'object') {
    result = String(res.json.result || res.json.output || res.json.text || '');
    readBilling((res.json.receipt && res.json.receipt.billing) || res.json.billing);
  }
  const stdout = result || text;
  if (!stdout && errors.length) return { ok: false, stdout: '', reason: errors.join('; '), credits_charged: credits, billed };
  return { ok: Boolean(stdout), stdout, reason: stdout ? undefined : 'empty answer', credits_charged: credits, billed };
}

const CAP_REASON = 'stopped at the approved credit limit';

// The spend guard every hosted call goes through. `max` is the approved
// limit. Before a call starts, its own worst case (quoted at its exact size
// and output limit) is held against the limit along with every call still
// running; a call that could pass the limit never starts. After a call, the
// receipt's charge is counted, or the worst case when no receipt came back.
function spendGuard({ max = 0, quoteCall } = {}) {
  return { max, spent: 0, held: 0, blocked: 0, calls: 0, limits: {}, quoteCall };
}

// A runJobs for runAudit: atris:* jobs go to the backend, anything else to
// the local engine runner.
function atrisJobRunner({ token, base = null, localRunJobs = null, spend = null } = {}) {
  return async (jobs, { root, concurrency = 3, timeoutMs } = {}) => {
    const answers = new Array(jobs.length);
    const hosted = [];
    const local = [];
    jobs.forEach((job, i) => (/^atris:/i.test(String(job.engine || '')) ? hosted : local).push(i));
    if (local.length) {
      const run = localRunJobs || ((js, o) => {
        const { runEngineAskJobs } = require('./engine-ask');
        return runEngineAskJobs(js, o);
      });
      const got = await run(local.map((i) => ({ ...jobs[i], no_web: true })), { root, concurrency, timeoutMs });
      local.forEach((i, k) => { answers[i] = got[k]; });
    }
    const url = base || apiBase();
    const one = async (job) => {
      const model = job.engine;
      const outTokens = Number.isInteger(job.max_output_tokens) ? job.max_output_tokens : 8192;
      if (!spend) return runAtrisTurn({ model, prompt: job.prompt, token, base: url, timeoutMs, maxOutputTokens: outTokens });
      const bytes = Buffer.byteLength(redactOutgoing(job.prompt).text);
      const limit = spend.limits[model];
      if (limit && bytes > limit) { spend.blocked += 1; return { ok: false, stdout: '', reason: `message is larger than the size this run was priced for (${bytes} of ${limit} bytes)`, credits_charged: 0 }; }
      let worst;
      try { worst = await (spend.quoteCall || ((m, i, o) => quoteCall(m, i, o, { token, base: url })))(model, bytes, outTokens); } catch (e) { spend.blocked += 1; return { ok: false, stdout: '', reason: `no price for this call: ${e.message}`, credits_charged: 0 }; }
      if (spend.spent + spend.held + worst > spend.max) { spend.blocked += 1; return { ok: false, stdout: '', reason: CAP_REASON, credits_charged: 0 }; }
      spend.held += worst;
      spend.calls += 1;
      let answer;
      try { answer = await runAtrisTurn({ model, prompt: job.prompt, token, base: url, timeoutMs, maxOutputTokens: outTokens }); } finally { spend.held -= worst; }
      spend.spent += answer.billed ? Number(answer.credits_charged) || 0 : worst;
      return answer;
    };
    let next = 0;
    const work = async () => {
      while (next < hosted.length) {
        const i = hosted[next++];
        answers[i] = await one(jobs[i]);
      }
    };
    await Promise.all(Array.from({ length: Math.max(1, Math.min(concurrency, hosted.length)) }, work));
    return answers;
  };
}

// ---------------------------------------------------------------- quote

// The price of one call at these exact counts, capped by the backend's own
// most-per-request when it reports one.
async function quoteCall(model, inputTokens, outputTokens, { token, base = apiBase(), timeoutMs = 15000 } = {}) {
  const qs = new URLSearchParams({ model, input_tokens: String(Math.ceil(inputTokens)), output_tokens: String(Math.ceil(outputTokens)) });
  const res = await request('GET', `${base}/atris2/billing/quote?${qs}`, { token, timeoutMs });
  if (res.status < 200 || res.status >= 300 || !res.json || !Number.isFinite(Number(res.json.credits))) {
    throw new Error(`could not get a price for ${model}: ${httpError(res)}`);
  }
  return Number(res.json.credits);
}

// Prices every hosted row of a spend estimate: each call at its largest
// allowed size and full output limit, times the calls. Throws when any quote
// fails, so a run never spends without a price shown.
async function quoteEstimate(estimate, { token, base = apiBase(), timeoutMs = 15000 } = {}) {
  const rows = [];
  for (const row of estimate.calls || []) {
    const per = await quoteCall(row.model, row.input_tokens, row.output_tokens, { token, base, timeoutMs });
    rows.push({ ...row, credits_per_call: per, credits: per * row.calls });
  }
  const credits = rows.reduce((n, r) => n + r.credits, 0);
  const limits = {};
  for (const r of rows) if (r.max_input_bytes) limits[r.model] = Math.max(limits[r.model] || 0, r.max_input_bytes);
  return { rows, credits, limits };
}

function describeQuote(quote) {
  const parts = quote.rows.map((r) => `${r.calls} ${r.role === 'hunter' ? 'search' : (r.role === 'builder' ? 'fix' : 'check')} call${r.calls === 1 ? '' : 's'} on ${r.model} at most ${r.credits_per_call} credit${r.credits_per_call === 1 ? '' : 's'} each`);
  return [
    `this review runs on atris models and costs at most ${quote.credits} credits`,
    `  ${parts.join('; ')}`,
    '  the run stops before it could pass that. most runs spend far less',
    '  your code is sent to atris models to be read. lines that look like secrets are hidden first',
  ].join('\n');
}

// ---------------------------------------------------------------- upload

// The upload guarantee: POST /api/sentinel/runs carries only plain
// sentences, file:line locations and counts. Never source, traces, code
// lines or identifiers. Every sentence passes the allowlist below or is
// replaced whole with FALLBACK_SENTENCE; nothing is cleaned up and kept.
//
// Accepted limit: a model could still describe a secret in ordinary words
// ("the password is the word swordfish followed by seven"). No filter can
// tell that from a normal sentence, so the prompts ask for sentences with
// no code, identifiers, file contents or secrets, and this is where the
// guarantee stops.
const FALLBACK_SENTENCE = 'See the full report on your machine.';
const PROSE_CHARS = /^[A-Za-z0-9 .,'():-]+$/;

function plain(value, max = 500) {
  const s = String(value == null ? '' : value).replace(/\s+/g, ' ').trim();
  if (!s) return '';
  if (s.length > max) return FALLBACK_SENTENCE;
  if (!PROSE_CHARS.test(s)) return FALLBACK_SENTENCE;
  if (/[A-Za-z0-9]\(/.test(s)) return FALLBACK_SENTENCE; // a call shape: word(
  if (s.replace(/[A-Za-z]'(?=[A-Za-z])/g, '').includes("'")) return FALLBACK_SENTENCE; // quotes, not apostrophes
  if (/\([^)]*[,'][^)]*\)/.test(s)) return FALLBACK_SENTENCE; // argument lists
  if (/[A-Za-z0-9]\.[A-Za-z0-9]/.test(s)) return FALLBACK_SENTENCE; // a.b: paths, members, versions
  if (/[a-z][A-Z]/.test(s)) return FALLBACK_SENTENCE; // camelCase
  if (/[A-Za-z0-9]{20,}/.test(s)) return FALLBACK_SENTENCE; // tokens and long ids
  if (strictSecretHit(s)) return FALLBACK_SENTENCE;
  return s;
}

// file:line from a trace step, kept as is when it is a plain repo path.
// An absolute path names the person and their folders,
// so it never leaves.
function location(sink) {
  if (!sink || typeof sink.file !== 'string') return '';
  const file = sink.file.trim();
  if (!/^[\w./@+-]+$/.test(file) || file.startsWith('/') || file.split('/').includes('..') || file.length > 280) return '';
  return `${file}${Number.isInteger(sink.line) && sink.line > 0 ? `:${sink.line}` : ''}`;
}

function hardeningFromReport(text) {
  const lines = String(text || '').split('\n');
  const start = lines.findIndex((l) => /^##\s+Hardening notes/i.test(l));
  if (start === -1) return [];
  const out = [];
  for (const l of lines.slice(start + 1)) {
    if (/^##\s/.test(l)) break;
    const m = l.match(/^\s*-\s+(.*)$/);
    const note = m ? plain(m[1], 400) : '';
    if (note) out.push(note);
  }
  return [...new Set(out)].slice(0, 50);
}

function needsFromMarkdown(text) {
  const out = [];
  let cur = null;
  let inBlocked = false;
  for (const l of String(text || '').split('\n')) {
    const h = l.match(/^##\s+(.*)$/);
    if (h) { cur = { title: plain(h[1], 300), blocked_on: '' }; out.push(cur); inBlocked = false; continue; }
    if (!cur) continue;
    if (/^Blocked on:/i.test(l)) { inBlocked = true; continue; }
    if (/^\S.*:$/.test(l)) { inBlocked = false; continue; }
    const m = l.match(/^-\s+(.*)$/);
    if (inBlocked && m && !cur.blocked_on) cur.blocked_on = plain(m[1], 400);
  }
  return out;
}

function count(v) {
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 0;
}

// The contract body (POST /api/sentinel/runs), built from a run folder.
function buildUploadBody(dir) {
  const meta = readJsonFile(path.join(dir, 'run-metadata.json'));
  if (!meta) throw new Error(`no run-metadata.json in ${dir}`);
  const warning = require('./security-audit').sourceWarning(meta);
  if (warning) throw new Error(warning);
  const records = readJsonFile(path.join(dir, 'findings.json')) || [];
  // Confirmed records a run could not settle wait in carried-pending.json.
  // They are still open and still count.
  const waiting = (readJsonFile(path.join(dir, 'carried-pending.json')) || []).filter((r) => r && r.verdict === 'confirmed' && !records.some((x) => x && x.fingerprint === r.fingerprint));
  let report = '';
  try { report = fs.readFileSync(path.join(dir, 'REPORT.md'), 'utf8'); } catch {}
  let nvText = '';
  try { nvText = fs.readFileSync(path.join(dir, 'NEEDS-VALIDATION.md'), 'utf8'); } catch {}

  const cov = meta.coverage || {};
  const counts = meta.counts || {};
  const sev = counts.severity || {};
  const rank = Object.fromEntries(SEVERITIES.map((s, i) => [s, i]));
  const bySeverity = (a, b) => (rank[(a.severity || {}).overall] ?? 9) - (rank[(b.severity || {}).overall] ?? 9);
  const confirmed = [...records.filter((r) => r && r.verdict === 'confirmed'), ...waiting].sort(bySeverity);
  // Fixed records carry the verifier's yes and the line that closes them.
  const fixed = records.filter((r) => r && r.verdict === 'fixed' && r.closed_at && r.fixed_by).sort(bySeverity);
  const findings = [...confirmed, ...fixed].slice(0, MAX_UPLOAD_FINDINGS).map((r, i) => {
    const trace = Array.isArray(r.trace) ? r.trace : [];
    const sink = trace[trace.length - 1] || {};
    const severity = SEVERITIES.includes((r.severity || {}).overall) ? r.severity.overall : 'informational';
    return {
      id: `f-${require('crypto').createHash('sha256').update(String(r.fingerprint || `f${i + 1}`)).digest('hex').slice(0, 12)}`,
      severity,
      title: plain(r.title, 300),
      location: location(sink),
      // Only the plain summary leaves; the code-level strategy stays local.
      fix: plain((r.remediation || {}).summary, 600) || FALLBACK_SENTENCE,
      status: r.verdict === 'fixed' ? 'fixed' : 'open',
    };
  });
  let needs = records.filter((r) => r && r.verdict === 'needs_validation').map((r) => ({
    title: plain(r.title, 300),
    blocked_on: plain(Array.isArray(r.blockers) && r.blockers[0] ? r.blockers[0] : '', 400),
  }));
  if (!needs.length && nvText) needs = needsFromMarkdown(nvText);
  const engines = meta.engines || {};
  const body = {
    repo: require('./sentinel-events').cleanRepo(String(meta.repo || path.basename(path.dirname(dir)))),
    run_id: String(meta.run_id || path.basename(dir)),
    started_at: meta.started_at || null,
    finished_at: meta.finished_at || null,
    profile: String(meta.profile || 'standard'),
    source: usesAtrisModels({ engines }) ? 'atris-models' : 'cli-local',
    coverage: { in_scope: count(cov.in_scope), done: count(cov.done), deferred: count(cov.deferred), blocked: count(cov.blocked) },
    counts: {
      confirmed: count(counts.confirmed),
      needs_validation: count(counts.needs_validation),
      rejected: count(counts.rejected),
      severity: Object.fromEntries(SEVERITIES.map((s) => [s, count(sev[s])])),
    },
    findings,
    needs_validation: needs.slice(0, MAX_UPLOAD_FINDINGS),
    hardening: hardeningFromReport(report),
    credits_used: Number(meta.credits_used) > 0 ? Number(meta.credits_used) : 0,
  };
  while (Buffer.byteLength(JSON.stringify(body)) > MAX_UPLOAD_BYTES && (body.findings.length || body.needs_validation.length || body.hardening.length)) {
    if (body.hardening.length) body.hardening.pop();
    else if (body.needs_validation.length) body.needs_validation.pop();
    else body.findings.pop();
  }
  return body;
}

async function uploadRun(dir, { token, base = apiBase(), timeoutMs = 20000 } = {}) {
  if (!token) return { ok: false, reason: 'not logged in' };
  let body;
  try { body = buildUploadBody(dir); } catch (e) { return { ok: false, reason: e.message }; }
  try {
    const res = await request('POST', `${base}/sentinel/runs`, { token, body, timeoutMs });
    if (res.status < 200 || res.status >= 300) return { ok: false, reason: httpError(res), body };
    return { ok: true, id: res.json && res.json.id ? String(res.json.id) : null, body };
  } catch (e) {
    return { ok: false, reason: e.message, body };
  }
}

// ---------------------------------------------------------------- schedule

function schedulePlan({ target, every, homeDir = os.homedir(), platform = process.platform, atrisBin, envPath = process.env.PATH || '' }) {
  if (!SCHEDULE_EVERY[every]) throw new Error('--every must be day or week');
  const { planKeep } = require('./campaign-keep');
  return planKeep({
    root: target,
    home: path.join(homeDir, '.atris', 'sentinel'),
    platform,
    homeDir,
    atrisBin,
    envPath,
    job: {
      name: 'sentinel-review',
      args: ['sentinel', '--quick', '--scheduled'],
      every_seconds: SCHEDULE_EVERY[every],
      marker: 'ATRIS_SENTINEL_REVIEW',
    },
  });
}

// What the owner approved when the timer went on: which engines, and for
// atris models the most credits one run may spend. A scheduled run reads
// this and nothing else; with no record it does not run at all.
function scheduleKey(target) {
  let real = path.resolve(target);
  try { real = fs.realpathSync(real); } catch {}
  return require('crypto').createHash('sha256').update(real).digest('hex').slice(0, 16);
}

function approvalPath(target, homeDir = os.homedir()) {
  return path.join(homeDir, '.atris', 'sentinel', 'schedules', `${scheduleKey(target)}.json`);
}

function writeApproval(target, approval, homeDir) {
  const file = approvalPath(target, homeDir);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify({ target: path.resolve(target), ...approval }, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, file);
  return file;
}

function readApproval(target, homeDir) {
  const a = readJsonFile(approvalPath(target, homeDir));
  if (!a || (a.engine !== 'atris' && a.engine !== 'local')) return null;
  if (a.engine === 'atris' && !(Number(a.max_credits) > 0)) return null;
  return a;
}

function removeApproval(target, homeDir) {
  const file = approvalPath(target, homeDir);
  const had = fs.existsSync(file);
  if (had) fs.unlinkSync(file);
  return had;
}

module.exports = {
  FALLBACK_SENTENCE,
  plain,
  strictSecretHit,
  request,
  httpError,
  writeApproval,
  readApproval,
  removeApproval,
  CAP_REASON,
  redactOutgoing,
  spendGuard,
  quoteCall,
  SCHEDULE_EVERY,
  authToken,
  SIGNED_OUT,
  modelSignIn,
  isSignInFailure,
  apiBase,
  runAtrisTurn,
  resolveEngines,
  noEngineMessage,
  missingEngines,
  engineSignedIn,
  signInHow,
  keepProjectClean,
  localEngineAvailable,
  atrisJobRunner,
  quoteEstimate,
  describeQuote,
  buildUploadBody,
  location,
  uploadRun,
  schedulePlan,
};
