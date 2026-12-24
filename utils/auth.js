const os = require('os');
const path = require('path');
const { stateHome } = require('../lib/state-home');
const fs = require('fs');
const { execFile } = require('child_process');
const readline = require('readline');
const agentClient = require('./agent-client');

/**
 * Open a URL in the system's default browser.
 * @param {string} url - URL to open
 */
function openBrowser(url) {
  const platform = os.platform();
  let command;
  let args = [url];

  if (platform === 'darwin') {
    command = 'open';
  } else if (platform === 'win32') {
    command = 'rundll32.exe';
    args = ['url.dll,FileProtocolHandler', url];
  } else {
    command = 'xdg-open';
  }

  // Pass the URL as data, including on Windows, without a command shell.
  execFile(command, args, (error) => {
    if (error) {
      console.log(`\nCouldn't open browser automatically. Please visit:\n${url}`);
    }
  });
}

// Shared readline for piped input
let sharedRl = null;
let inputLines = [];
let inputIndex = 0;

/**
 * Prompt the user for input, handling both TTY and piped input.
 * @param {string} question - Prompt text to display
 * @param {{secret?: boolean}} [opts] - secret: never print the answer back
 * @returns {Promise<string>} User's input
 */
function promptUser(question, opts = {}) {
  const shown = (answer) => (opts.secret ? '' : answer);
  // If stdin is not a TTY (piped input), read all lines upfront
  if (!process.stdin.isTTY && inputLines.length === 0 && !sharedRl) {
    return new Promise((resolve) => {
      let data = '';
      process.stdin.setEncoding('utf8');
      process.stdin.on('data', chunk => data += chunk);
      process.stdin.on('error', () => {
        inputLines = [];
        resolve('');
      });
      process.stdin.on('end', () => {
        inputLines = data.trim().split('\n');
        process.stdout.write(question);
        const answer = inputLines[inputIndex++] || '';
        console.log(shown(answer));
        resolve(answer.trim());
      });
      process.stdin.resume();
    });
  }

  // If we already have buffered lines from piped input
  if (inputLines.length > 0 && inputIndex < inputLines.length) {
    return new Promise((resolve) => {
      process.stdout.write(question);
      const answer = inputLines[inputIndex++] || '';
      console.log(shown(answer));
      resolve(answer.trim());
    });
  }

  // Interactive TTY mode - create readline per prompt
  // A secret typed at a terminal must stay hidden even when stdout is a file:
  // terminal mode turns off the terminal's own echo, and the prompt goes to
  // whichever stream is still the screen.
  const secretOut = opts.secret && !process.stdout.isTTY && process.stderr.isTTY ? process.stderr : process.stdout;
  const rl = readline.createInterface({
    input: process.stdin,
    output: secretOut,
    ...(opts.secret ? { terminal: Boolean(process.stdin.isTTY) } : {}),
  });

  // Secret answers: let the prompt through, then swallow the typed echo.
  let muted = false;
  if (opts.secret) {
    rl._writeToOutput = (text) => { if (!muted) rl.output.write(text); };
  }
  return new Promise((resolve) => {
    rl.question(question, (answer) => {
      if (muted) rl.output.write('\n');
      rl.close();
      resolve(answer.trim());
    });
    muted = Boolean(opts.secret);
  });
}

const TOKEN_REFRESH_BUFFER_SECONDS = 300;
const AGENT_TOKEN_EXPIRED_DETAIL = 'Agent token expired. Mint a new one: atris login --agent';

/**
 * Decode and parse the claims from a JWT token.
 * @param {string} token - JWT token string
 * @returns {Object|null} Decoded claims or null if invalid
 */
function decodeJwtClaims(token) {
  if (!token || typeof token !== 'string') {
    return null;
  }
  const parts = token.split('.');
  if (parts.length < 2) {
    return null;
  }
  try {
    const normalized = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const padded = normalized.padEnd(normalized.length + ((4 - (normalized.length % 4)) % 4), '=');
    const decoded = Buffer.from(padded, 'base64').toString('utf8');
    return JSON.parse(decoded);
  } catch {
    return null;
  }
}

/**
 * Get the expiration time of a JWT token in epoch seconds.
 * @param {string} token - JWT token string
 * @returns {number|null} Expiry epoch seconds or null if invalid
 */
function getTokenExpiryEpochSeconds(token) {
  const claims = decodeJwtClaims(token);
  if (!claims || typeof claims.exp !== 'number') {
    return null;
  }
  return claims.exp;
}

/**
 * Check if a JWT token should be refreshed based on expiry.
 * @param {string} token - JWT token string
 * @param {number} [bufferSeconds=300] - Seconds before expiry to trigger refresh
 * @returns {boolean} True if token needs refresh
 */
function shouldRefreshToken(token, bufferSeconds = TOKEN_REFRESH_BUFFER_SECONDS) {
  const exp = getTokenExpiryEpochSeconds(token);
  if (!exp) {
    return false;
  }
  const nowSeconds = Math.floor(Date.now() / 1000);
  return exp <= nowSeconds + bufferSeconds;
}

// Credentials management

// Create a directory owner-only (0o700). Under the default umask (0o022) a bare
// recursive mkdir yields 0o755, leaving ~/.atris and its profiles/sessions
// world-traversable so any local user can enumerate tokens and workspace ids.
function mkPrivateDir(dir) {
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  try {
    fs.chmodSync(dir, 0o700);
  } catch {
    // Best effort: permissions may be unsupported on this platform.
  }
  return dir;
}

// Credential files hold login tokens. If they cannot be limited to the owner,
// say so once per file instead of leaving them readable in silence.
const permissionWarned = new Set();
function restrictToOwner(filePath) {
  try {
    fs.chmodSync(filePath, 0o600);
  } catch (err) {
    if (permissionWarned.has(filePath)) return;
    permissionWarned.add(filePath);
    const reason = err && err.code ? ` (${err.code})` : '';
    console.error(`atris: could not limit ${filePath} to your user${reason}. other users on this machine may be able to read it.`);
  }
}

function getAtrisDir() {
  return mkPrivateDir(path.join(stateHome(), '.atris'));
}

function getCredentialsPath() {
  return path.join(getAtrisDir(), 'credentials.json');
}

function getPlacedAgentTokenPath() {
  const override = process.env.ATRIS_AGENT_TOKEN_FILE;
  if (override && override.trim()) return override.trim();
  return path.join(stateHome(), '.atris', 'agent-token.json');
}

function expiryTimeMs(value) {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value > 1e12 ? value : value * 1000;
  }
  if (typeof value !== 'string' || !value.trim()) return null;
  const trimmed = value.trim();
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const numeric = Number(trimmed);
    if (Number.isFinite(numeric)) return numeric > 1e12 ? numeric : numeric * 1000;
  }
  const parsed = Date.parse(trimmed);
  return Number.isFinite(parsed) ? parsed : null;
}

function loadPlacedAgentToken() {
  try {
    const parsed = JSON.parse(fs.readFileSync(getPlacedAgentTokenPath(), 'utf8'));
    const token = typeof parsed?.token === 'string' ? parsed.token.trim() : '';
    if (!token || expiryTimeMs(parsed?.expires_at) === null) return null;
    return {
      token,
      expires_at: parsed.expires_at,
      scopes: Array.isArray(parsed.scopes) ? parsed.scopes : [],
      provider: null,
      source: 'agent_token_file',
    };
  } catch {
    return null;
  }
}

function leftoverStoredAgentToken(parsed, envToken) {
  if (!parsed || !envToken) return null;
  const leftover = typeof parsed.agent_token === 'string' ? parsed.agent_token.trim() : '';
  if (!leftover || leftover !== envToken) return null;
  const expiresAt = parsed.agent_token_expires_at;
  if (expiryTimeMs(expiresAt) === null) return null;
  const scopes = Array.isArray(parsed.agent_token_scopes) ? parsed.agent_token_scopes : [];
  return {
    token: leftover,
    expires_at: expiresAt,
    scopes,
    provider: null,
    source: 'env',
    agent_token: leftover,
    agent_token_scopes: scopes,
    agent_token_expires_at: expiresAt,
  };
}

function loadLeftoverCredentialsAgentToken(envToken) {
  if (!envToken) return null;
  try {
    return leftoverStoredAgentToken(JSON.parse(fs.readFileSync(getCredentialsPath(), 'utf8')), envToken);
  } catch {
    return null;
  }
}

function resolveProfileOverride(profileOverride) {
  if (!profileOverride) return null;
  if (loadProfile(profileOverride)) return profileOverride;
  const profiles = listProfiles();
  const q = String(profileOverride).toLowerCase();
  return profiles.find((name) => name.toLowerCase() === q)
    || profiles.find((name) => name.toLowerCase().startsWith(q))
    || profiles.find((name) => name.toLowerCase().includes(q))
    || null;
}

function loadLeftoverProfileAgentToken(envToken) {
  const name = resolveProfileOverride(process.env.ATRIS_PROFILE) || getSessionProfile();
  if (!envToken || !name) return null;
  return leftoverStoredAgentToken(loadProfile(name), envToken);
}

function isUnexpiredCredential(credentials) {
  const expiresAt = expiryTimeMs(credentials?.expires_at);
  return expiresAt !== null && expiresAt > Date.now();
}

function getSessionsDir() {
  return mkPrivateDir(path.join(getAtrisDir(), 'sessions'));
}

function getTerminalSessionId() {
  // Unique per terminal window/tab — works across macOS terminals, tmux, VS Code, Ghostty
  const envId = process.env.TERM_SESSION_ID     // macOS Terminal.app
    || process.env.ITERM_SESSION_ID              // iTerm2
    || process.env.TMUX_PANE                     // tmux pane
    || process.env.WT_SESSION                    // Windows Terminal
    || process.env.WEZTERM_PANE;                 // WezTerm
  if (envId) return envId;

  // Universal fallback: TTY device name (unique per terminal tab on macOS/Linux)
  // Each Ghostty/iTerm/Terminal tab gets a unique /dev/ttysNNN
  try {
    // Method 1: check if stdin is a TTY and resolve its path
    if (process.stdin.isTTY) {
      const resolved = fs.realpathSync('/dev/stdin');
      if (resolved && resolved.startsWith('/dev/tty')) return resolved;
    }
  } catch {}

  try {
    // Method 2: shell out to tty command
    const { execSync } = require('child_process');
    const tty = execSync('tty', { encoding: 'utf8', stdio: ['inherit', 'pipe', 'pipe'] }).trim();
    if (tty && tty !== 'not a tty' && tty.startsWith('/dev/')) return tty;
  } catch {}

  return null;
}

function sanitizeSessionId(id) {
  // Make filesystem-safe: replace non-alphanumeric with dashes, truncate
  return id.replace(/[^a-zA-Z0-9_-]/g, '-').slice(0, 64);
}

function getSessionFilePath() {
  const sessionId = getTerminalSessionId();
  if (!sessionId) return null;
  return path.join(getSessionsDir(), `${sanitizeSessionId(sessionId)}.json`);
}

function setSessionProfile(profileName) {
  const sessionPath = getSessionFilePath();
  if (!sessionPath) {
    // No terminal session ID — fall back to global switch
    return false;
  }
  assertSafeLoginWrite(sessionPath);
  fs.writeFileSync(sessionPath, JSON.stringify({
    profile: profileName,
    set_at: new Date().toISOString(),
  }));
  return true;
}

function getSessionProfile() {
  const sessionPath = getSessionFilePath();
  if (!sessionPath || !fs.existsSync(sessionPath)) return null;
  try {
    const data = JSON.parse(fs.readFileSync(sessionPath, 'utf8'));
    return data.profile || null;
  } catch {
    return null;
  }
}

function clearSessionProfile() {
  const sessionPath = getSessionFilePath();
  if (sessionPath && fs.existsSync(sessionPath)) {
    fs.unlinkSync(sessionPath);
  }
}

function cleanStaleSessions() {
  // Remove session files older than 7 days
  const dir = path.join(getAtrisDir(), 'sessions');
  if (!fs.existsSync(dir)) return;
  const cutoff = Date.now() - 7 * 24 * 60 * 60 * 1000;
  try {
    for (const f of fs.readdirSync(dir)) {
      const fp = path.join(dir, f);
      try {
        const stat = fs.statSync(fp);
        if (stat.mtimeMs < cutoff) fs.unlinkSync(fp);
      } catch {}
    }
  } catch {}
}

function getProfilesDir() {
  return mkPrivateDir(path.join(getAtrisDir(), 'profiles'));
}

function profileNameFromEmail(email) {
  if (!email) return null;
  // "alex@example.com" becomes "alex".
  const name = email.split('@')[0].toLowerCase().replace(/[^a-z0-9_-]/g, '-');
  return name || null; // Guard against emails like "@domain.com"
}

// The file a login is saved under: "alex", or "alex-other-org" when another
// address (alex@example.com) already holds the short name.
function savedProfileName(email) {
  const name = profileNameFromEmail(email);
  if (!name) return null;
  const address = email.toLowerCase();
  const full = address.replace(/[^a-z0-9_-]/g, '-');
  const holder = loadProfile(name)?.email;
  const takenByOther = holder && holder.toLowerCase() !== address;
  return takenByOther || loadProfile(full)?.email?.toLowerCase() === address ? full : name;
}

function runningUnderTest() {
  if (process.env.NODE_TEST_CONTEXT) return true;
  if ((process.execArgv || []).includes('--test')) return true;
  return /\.test\.[cm]?js$/.test(path.basename(process.argv[1] || ''));
}

function realDir(dir) {
  try { return fs.realpathSync(dir); } catch { return path.resolve(dir); }
}

// A test that forgets to point HOME at a scratch dir would overwrite the
// real login (2026-10-23: a mutant test minted a fake token into
// ~/.atris/credentials.json and logged the owner out). Under a test runner,
// login files may only be written inside the OS temp dir.
function assertSafeLoginWrite(targetPath) {
  if (!runningUnderTest()) return;
  const target = realDir(path.dirname(targetPath));
  const tmp = realDir(os.tmpdir());
  if (target === tmp || target.startsWith(tmp + path.sep)) return;
  throw new Error(`Refusing to write ${targetPath} during a test: set HOME to a temp dir first`);
}

// Whole file or nothing: another command reading a half-written login would
// say you are not signed in. A linked file stays a link.
function writeLogin(filePath, credentials) {
  let target = filePath;
  try { target = fs.realpathSync(filePath); } catch {} // not there yet
  agentClient.writeFileAtomic(target, JSON.stringify(credentials, null, 2));
}

function saveProfile(name, credentials) {
  const profilePath = path.join(getProfilesDir(), `${name}.json`);
  assertSafeLoginWrite(profilePath);
  writeLogin(profilePath, credentials);
  restrictToOwner(profilePath);
}

function loadProfile(name) {
  const profilePath = path.join(getProfilesDir(), `${name}.json`);
  if (!fs.existsSync(profilePath)) return null;
  try {
    return JSON.parse(fs.readFileSync(profilePath, 'utf8'));
  } catch {
    return null;
  }
}

function listProfiles() {
  const dir = getProfilesDir();
  try {
    return fs.readdirSync(dir)
      .filter(f => f.endsWith('.json'))
      .map(f => f.replace('.json', ''));
  } catch {
    return [];
  }
}

// A saved agent client profile holds only the client id and the secret file
// path; attach its cached token like the credentials.json path does.
function activeProfile(profile) {
  return agentClient.isAgentClientCredential(profile) ? agentClient.withCachedToken(profile) : profile;
}

function readStoredCredentialsFile() {
  try {
    return JSON.parse(fs.readFileSync(getCredentialsPath(), 'utf8'));
  } catch {
    return null;
  }
}

// Before anything overwrites credentials.json, keep an agent client login as
// a profile named after its client id, so `atris switch <client_id>` brings
// it back with its token cache and secret file intact. Returns the name.
function preserveAgentClientLogin() {
  const stored = readStoredCredentialsFile();
  if (!agentClient.isAgentClientCredential(stored)) return null;
  const name = agentClient.profileNameForClient(stored.client_id);
  saveProfile(name, stored);
  return name;
}

function deleteProfile(name) {
  const profilePath = path.join(getProfilesDir(), `${name}.json`);
  if (fs.existsSync(profilePath)) {
    const profile = loadProfile(name);
    fs.unlinkSync(profilePath);
    if (agentClient.isAgentClientCredential(profile)) {
      // Last reference to this client gone: drop its token cache and secret copy.
      const stored = readStoredCredentialsFile();
      if (!agentClient.isAgentClientCredential(stored) || stored.client_id !== profile.client_id) {
        agentClient.deleteAgentClientFiles(profile.client_id);
      }
    }
    return true;
  }
  return false;
}

function autoSaveProfile(credentials) {
  const name = savedProfileName(credentials?.email);
  if (name) {
    saveProfile(name, credentials);
  }
}

function saveCredentials(token, refreshToken, email, userId, provider, extras = {}) {
  if (decodeJwtClaims(token)?.type === 'agent_access') {
    throw new Error('Refusing to save a scoped agent token as the login token; keep it under agent_token');
  }
  preserveAgentClientLogin();
  const credentialsPath = getCredentialsPath();
  assertSafeLoginWrite(credentialsPath);
  const credentials = {
    ...extras,
    token,
    refresh_token: refreshToken || null,
    email: email || null,
    user_id: userId || null,
    provider: provider || null,
    saved_at: new Date().toISOString()
  };

  writeLogin(credentialsPath, credentials);
  restrictToOwner(credentialsPath);

  // Auto-save as named profile
  autoSaveProfile(credentials);
}

// Supplying the auth client enables asynchronous repair. Local-only readers stay synchronous.
function loadCredentials(apiRequestJson) {
  const credentials = readCredentials();
  if (agentClient.isAgentClientCredential(credentials)) {
    // Given the API helper, renew a missing or nearly expired token first.
    if (!apiRequestJson || !agentClient.needsRenewal(credentials)) return credentials;
    return agentClient.ensureAgentClientToken(credentials).catch(() => credentials);
  }
  if (!credentials || credentials.source || decodeJwtClaims(credentials.token)?.type !== 'agent_access') {
    return credentials;
  }
  if (!credentials.refresh_token) {
    console.error('atris login');
    return credentials;
  }
  if (!apiRequestJson) return credentials;
  return repairLoginCredentials(credentials, apiRequestJson);
}

async function repairLoginCredentials(credentials, apiRequestJson) {
  const refreshed = await refreshAccessToken(credentials.refresh_token, null, apiRequestJson);
  const token = refreshed.data?.access_token;
  if (!refreshed.ok || !token || decodeJwtClaims(token)?.type === 'agent_access') {
    throw new Error('Could not repair login file. Run atris login');
  }
  const claims = decodeJwtClaims(credentials.token);
  const { source_profile, ...rest } = credentials;
  const next = {
    ...rest,
    token,
    refresh_token: refreshed.data.refresh_token || credentials.refresh_token,
    agent_token: credentials.token,
    agent_token_scopes: claims.scopes || [],
    agent_token_expires_at: typeof claims.exp === 'number' ? new Date(claims.exp * 1000).toISOString() : null,
  };
  if (source_profile) saveProfile(source_profile, next);
  else saveCredentials(token, next.refresh_token, next.email, next.user_id, next.provider, next);
  console.error('Repaired login file: moved a scoped agent token aside.');
  return { ...next, ...(source_profile ? { source_profile } : {}) };
}

// ATRIS_PROFILE is also a player name, so it is no error on its own. With saved
// accounts, a name that fits none usually means a typo and the wrong account.
let warnedUnknownProfile = false;
function warnUnknownProfile(name, profiles) {
  if (warnedUnknownProfile || !profiles.length) return;
  warnedUnknownProfile = true;
  console.error(`atris: no saved account matches ATRIS_PROFILE=${name}, so your usual login is used. saved: ${profiles.join(', ')}`);
}

function readCredentials() {
  // Priority: ATRIS_TOKEN env var → placed agent token → ATRIS_PROFILE env var
  // → per-terminal session file → global credentials.json. A fresh placed token
  // overrides env when the leftover is newer or when env only repeats that
  // leftover, so billed auth still sees leftover scopes.

  // 0. Raw token injection. Headless boxes (cloud business computers) have no
  //    browser for `atris login`; the runner injects a scoped token as env
  //    instead, so no credentials file ever lands on disk.
  const envToken = process.env.ATRIS_TOKEN;
  const normalizedEnvToken = envToken && envToken.trim();
  const placedAgentToken = loadPlacedAgentToken();
  if (normalizedEnvToken && placedAgentToken && isUnexpiredCredential(placedAgentToken)) {
    // Fresh placed leftover wins over env, including when env repeats the same
    // token, so billed auth still sees leftover scopes and does not remint.
    return placedAgentToken;
  }
  if (normalizedEnvToken) {
    const leftoverCredentials = loadLeftoverCredentialsAgentToken(normalizedEnvToken);
    if (leftoverCredentials && isUnexpiredCredential(leftoverCredentials)) {
      // Env repeating leftover credentials.agent_token keeps leftover scopes
      // and expiry so billed auth does not remint.
      return leftoverCredentials;
    }
    const leftoverProfile = loadLeftoverProfileAgentToken(normalizedEnvToken);
    if (leftoverProfile && isUnexpiredCredential(leftoverProfile)) {
      // Env repeating leftover profile or session-profile agent_token keeps
      // leftover scopes and expiry so billed auth does not remint.
      return leftoverProfile;
    }
    return { token: normalizedEnvToken, provider: null, source: 'env' };
  }

  // 0b. Agent client named by env (ATRIS_CLIENT_ID + secret). ATRIS_TOKEN
  //     above still wins, so boxes that inject a raw token are unchanged.
  const envClient = agentClient.envAgentClient();
  if (envClient) {
    return agentClient.withCachedToken(envClient);
  }

  // 1. Backend-placed key for per-user cloud computers. Missing, malformed,
  //    incomplete, and expired files are ignored so later sources keep their
  //    existing order.
  if (placedAgentToken && isUnexpiredCredential(placedAgentToken)) {
    return placedAgentToken;
  }

  // 2. Explicit env var override
  const profileOverride = process.env.ATRIS_PROFILE;
  if (profileOverride) {
    const profile = loadProfile(profileOverride);
    if (profile) return { ...activeProfile(profile), source_profile: profileOverride };
    const profiles = listProfiles();
    const q = profileOverride.toLowerCase();
    const match = profiles.find(p => p.toLowerCase() === q)
      || profiles.find(p => p.toLowerCase().startsWith(q))
      || profiles.find(p => p.toLowerCase().includes(q));
    if (match) {
      const matched = loadProfile(match);
      if (matched) return { ...activeProfile(matched), source_profile: match };
    }
    warnUnknownProfile(profileOverride, profiles);
  }

  // 3. Per-terminal session override (set by atris switch)
  const sessionProfile = getSessionProfile();
  if (sessionProfile) {
    const profile = loadProfile(sessionProfile);
    if (profile) return { ...activeProfile(profile), source_profile: sessionProfile };
  }

  // 4. Global credentials.json
  const credentialsPath = getCredentialsPath();

  if (!fs.existsSync(credentialsPath)) {
    return null;
  }

  try {
    const data = fs.readFileSync(credentialsPath, 'utf8');
    const parsed = JSON.parse(data);
    if (agentClient.isAgentClientCredential(parsed)) {
      // Saved by `atris login --client-id`. The token lives in its own cache.
      return agentClient.withCachedToken(parsed);
    }
    if (!parsed.provider) {
      parsed.provider = null;
    }
    if (!parsed.saved_at && parsed.created_at) {
      parsed.saved_at = parsed.created_at;
    }
    return parsed;
  } catch (error) {
    return null;
  }
}

// Save an agent client as the active login. The secret itself is never
// written here, only the file that holds it. Atomic, owner-only.
function saveAgentClientCredentials(record) {
  const credentialsPath = getCredentialsPath();
  agentClient.writeFileAtomic(credentialsPath, JSON.stringify({
    auth_type: agentClient.AUTH_TYPE,
    client_id: record.client_id,
    client_secret_file: record.client_secret_file,
    scope: record.scope || null,
    provider: agentClient.AUTH_TYPE,
    email: null,
    user_id: null,
    saved_at: new Date().toISOString(),
  }, null, 2));
}

function deleteCredentials() {
  const credentialsPath = getCredentialsPath();

  const stored = readStoredCredentialsFile();
  if (agentClient.isAgentClientCredential(stored)
    && !loadProfile(agentClient.profileNameForClient(stored.client_id))) {
    // No saved profile still points at this client, so its files go too.
    agentClient.deleteAgentClientFiles(stored.client_id);
  }

  if (fs.existsSync(credentialsPath)) {
    fs.unlinkSync(credentialsPath);
  }
}

// Token validation and refresh
async function validateAccessToken(token, apiRequestJson) {
  if (!token) {
    return { ok: false, status: 0, error: 'Missing token' };
  }
  return apiRequestJson('/auth/validate', {
    method: 'POST',
    body: { token },
    token,
  });
}

function refreshProviderHint(provider, refreshToken) {
  const hint = typeof provider === 'string' ? provider.trim().toLowerCase() : '';
  if (!hint) return null;
  // provider=google makes /auth/refresh skip app-JWT refresh and POST the
  // minted refresh JWT to Google OAuth, which returns google_refresh_failed.
  // Only send that hint when the stored token is actually a Google OAuth
  // refresh token (they start with 1//). Pack refresh already strips this.
  if (hint === 'google' && !String(refreshToken || '').startsWith('1//')) {
    return null;
  }
  return hint;
}

async function refreshAccessToken(refreshToken, provider, apiRequestJson) {
  if (!refreshToken) {
    return { ok: false, status: 0, error: 'Missing refresh token' };
  }
  const body = { refresh_token: refreshToken };
  const hint = refreshProviderHint(provider, refreshToken);
  if (hint) {
    body.provider = hint;
  }
  return apiRequestJson('/auth/refresh', {
    method: 'POST',
    body,
  });
}

function isAuthFailure(result) {
  const status = result && result.status;
  return status === 401 || status === 403;
}

function printAuthRequired() {
  console.error('Auth problem. Run: atris login');
  console.error('Check with: atris whoami');
}

function abortOnAuthFailure(result, printedWake = false, exitFn = (code) => process.exit(code)) {
  if (!isAuthFailure(result)) return false;
  if (printedWake) console.log('auth failed');
  printAuthRequired();
  exitFn(1);
  return true;
}

async function performTokenRefresh(credentials, apiRequestJson, { validate = true } = {}) {
  if (!credentials || !credentials.refresh_token) {
    return { ok: false, error: 'missing_refresh_token' };
  }

  const refreshed = await refreshAccessToken(credentials.refresh_token, credentials.provider, apiRequestJson);
  if (!refreshed.ok) {
    return { ok: false, error: refreshed.error || 'Refresh request failed' };
  }

  const accessToken = refreshed.data?.access_token;
  if (!accessToken) {
    return { ok: false, error: 'No access token returned by refresh API' };
  }

  const newRefreshToken = refreshed.data?.refresh_token || credentials.refresh_token;
  const refreshUser = refreshed.data?.user || null;
  const provider = refreshed.data?.provider || credentials.provider;
  const email = refreshUser?.email || credentials.email;
  const userId = refreshUser?.id || credentials.user_id;
  const refreshedCredentials = { ...credentials };
  const refreshedExpiry = getTokenExpiryEpochSeconds(accessToken);
  if (credentials.expires_at != null && refreshedExpiry !== null) {
    refreshedCredentials.expires_at = new Date(refreshedExpiry * 1000).toISOString();
  }

  // Refreshed tokens must land in the file they were loaded from. Writing a
  // profile's refresh to the global credentials.json leaves the profile token
  // to expire permanently (every ATRIS_PROFILE session then 401s forever).
  const persistRefreshed = () => {
    if (credentials.source_profile) {
      const { source_profile, source, ...rest } = refreshedCredentials;
      saveProfile(credentials.source_profile, {
        ...rest,
        token: accessToken,
        refresh_token: newRefreshToken,
        email,
        user_id: userId,
        provider,
        saved_at: new Date().toISOString(),
      });
    } else {
      saveCredentials(accessToken, newRefreshToken, email, userId, provider, refreshedCredentials);
    }
  };

  persistRefreshed();
  let latestCreds = loadCredentials();

  const validation = validate ? await validateAccessToken(accessToken, apiRequestJson) : null;
  let finalUser = refreshUser;

  if (validation?.ok && validation.data?.valid) {
    finalUser = validation.data.user || refreshUser || null;
    const updatedEmail = finalUser?.email || latestCreds?.email || email;
    const updatedProvider = finalUser?.provider || latestCreds?.provider || provider;
    const updatedUserId = finalUser?.id || latestCreds?.user_id || userId;

    if (
      !latestCreds ||
      updatedEmail !== latestCreds.email ||
      updatedProvider !== latestCreds.provider ||
      updatedUserId !== latestCreds.user_id
    ) {
      if (credentials.source_profile) {
        const { source_profile, source, ...rest } = refreshedCredentials;
        saveProfile(credentials.source_profile, {
          ...rest,
          token: accessToken,
          refresh_token: newRefreshToken,
          email: updatedEmail,
          user_id: updatedUserId,
          provider: updatedProvider,
          saved_at: new Date().toISOString(),
        });
      } else {
        saveCredentials(accessToken, newRefreshToken, updatedEmail, updatedUserId, updatedProvider, refreshedCredentials);
      }
      latestCreds = loadCredentials();
    }
  }

  return {
    ok: true,
    payload: {
      credentials: latestCreds || loadCredentials(),
      user: finalUser,
      source: 'refreshed',
    },
  };
}

// Sync only needs local expiry checks, not a validation request per file.
async function ensureFreshCredentials(apiRequestJson) {
  const credentials = loadCredentials();
  if (!credentials || credentials.source || agentClient.isAgentClientCredential(credentials)) return credentials;
  const claims = decodeJwtClaims(credentials.token);
  if (claims?.type === 'agent_access' || !credentials.refresh_token) return credentials;

  const selectedExpiry = expiryTimeMs(credentials.expires_at);
  const isExpired = () => (selectedExpiry !== null && selectedExpiry <= Date.now())
    || (typeof claims?.exp === 'number' && claims.exp * 1000 <= Date.now());
  if (!isExpired() && !shouldRefreshToken(credentials.token)) return credentials;

  try {
    const refreshed = await performTokenRefresh(credentials, apiRequestJson, { validate: false });
    if (refreshed.ok) return refreshed.payload.credentials;
  } catch {
    // A still-valid token can keep syncing if proactive renewal is unavailable.
  }
  if (isExpired()) {
    console.error('Session expired. Run: atris login');
    process.exit(1);
  }
  return credentials;
}

async function ensureValidCredentials(apiRequestJson, options = {}) {
  let credentials = await loadCredentials(apiRequestJson);
  if (agentClient.isAgentClientCredential(credentials)) {
    try {
      const fresh = await agentClient.ensureAgentClientToken(credentials);
      return { credentials: fresh, user: null, source: 'agent_client' };
    } catch (error) {
      return { error: 'token_invalid', detail: agentClient.scrub(error && error.message, []) };
    }
  }
  if (!credentials || !credentials.token) {
    return { error: 'not_logged_in' };
  }

  const selectedExpiry = expiryTimeMs(credentials.expires_at);
  if (selectedExpiry !== null && selectedExpiry <= Date.now()) {
    if (credentials.refresh_token) {
      const refreshed = await performTokenRefresh(credentials, apiRequestJson);
      if (refreshed.ok) return refreshed.payload;
      return { error: 'refresh_failed', detail: refreshed.error };
    }
    return { error: 'token_invalid', detail: AGENT_TOKEN_EXPIRED_DETAIL };
  }

  const claims = decodeJwtClaims(credentials.token);
  if (claims?.type === 'agent_access') {
    if (typeof claims.exp === 'number' && claims.exp <= Math.floor(Date.now() / 1000)) {
      return { error: 'token_invalid', detail: AGENT_TOKEN_EXPIRED_DETAIL };
    }
    // Server-side scope enforcement on every real request is unchanged and remains the actual security boundary.
    return { credentials, user: null, source: 'agent_token' };
  }

  if (credentials.refresh_token && shouldRefreshToken(credentials.token)) {
    const proactive = await performTokenRefresh(credentials, apiRequestJson);
    if (proactive.ok) {
      return proactive.payload;
    }
    credentials = loadCredentials() || credentials;
  }

  const validation = await validateAccessToken(credentials.token, apiRequestJson);
  if (validation.ok && validation.data?.valid) {
    const user = validation.data.user || null;
    const updatedEmail = user?.email || credentials.email;
    const updatedProvider = user?.provider || credentials.provider;
    const updatedUserId = user?.id || credentials.user_id;

    if (
      credentials.source !== 'env' &&
      credentials.source !== 'agent_token_file' &&
      (updatedEmail !== credentials.email ||
        updatedProvider !== credentials.provider ||
        updatedUserId !== credentials.user_id)
    ) {
      if (credentials.source_profile) {
        const { source_profile, source, ...rest } = { ...credentials };
        saveProfile(credentials.source_profile, {
          ...rest,
          email: updatedEmail,
          user_id: updatedUserId,
          provider: updatedProvider,
          saved_at: new Date().toISOString(),
        });
      } else {
        saveCredentials(
          credentials.token,
          credentials.refresh_token,
          updatedEmail,
          updatedUserId,
          updatedProvider,
          credentials
        );
      }
    }

    return {
      credentials: loadCredentials(),
      user,
      source: 'access_token',
    };
  }

  // No answer, or a server error, says nothing about the login itself.
  const unreachable = !validation.ok && (!validation.status || validation.status >= 500);
  if (!credentials.refresh_token) {
    return { error: unreachable ? 'unreachable' : 'token_invalid', detail: validation.error || 'Token expired' };
  }

  const refreshed = await performTokenRefresh(credentials, apiRequestJson);
  if (!refreshed.ok) {
    return { error: unreachable ? 'unreachable' : 'refresh_failed', detail: refreshed.error };
  }

  return refreshed.payload;
}

async function fetchMyAgents(token, apiRequestJson) {
  if (!token) {
    return null;
  }

  const response = await apiRequestJson('/agent/my-agents', {
    method: 'GET',
    token,
  });

  if (!response.ok) {
    if (response.status === 404) {
      return null;
    }
    throw new Error(response.error || 'Failed to fetch agents');
  }

  return response.data;
}

function loginProblem(ensured) {
  return ensured.error === 'unreachable'
    ? 'Status: Could not check your login. The saved login is unchanged, try again later.'
    : 'Status: Not logged in';
}

async function displayAccountSummary(apiRequestJson) {
  const ensured = await ensureValidCredentials(apiRequestJson);

  if (ensured.error) {
    console.log(loginProblem(ensured));
    if (ensured.detail) {
      console.log(`Reason: ${ensured.detail}`);
    }
    return { error: ensured.error, detail: ensured.detail };
  }

  const { credentials, user } = ensured;
  const email = user?.email || credentials?.email || 'unknown';
  const userId = user?.id || credentials?.user_id || 'unknown';
  const provider = user?.provider || credentials?.provider || 'unknown';
  const savedAt = credentials?.saved_at || 'unknown';

  console.log('Status: Logged in ✓');
  console.log(`Email: ${email}`);
  console.log(`User ID: ${userId}`);
  console.log(`Provider: ${provider}`);
  console.log(`Credentials saved: ${savedAt}`);

  try {
    const agentsResponse = await fetchMyAgents(credentials.token, apiRequestJson);
    if (agentsResponse && agentsResponse.my_agents) {
      const agents = agentsResponse.my_agents;
      const total = agentsResponse.total ?? agents.length;
      console.log(`Agents: ${total}`);
      agents.slice(0, 5).forEach((agent) => {
        const name = agent.name || agent.id || 'Unnamed agent';
        console.log(`  • ${name}`);
      });
      if (total > 5) {
        console.log(`  …and ${total - 5} more`);
      }
    }
  } catch (error) {
    console.log(`Agents: Unable to load (${error.message})`);
  }

  return { credentials, user };
}

module.exports = {
  assertSafeLoginWrite,
  AGENT_TOKEN_EXPIRED_DETAIL,
  decodeJwtClaims,
  getTokenExpiryEpochSeconds,
  shouldRefreshToken,
  getAtrisDir,
  getCredentialsPath,
  saveCredentials,
  saveAgentClientCredentials,
  loadCredentials,
  readActiveCredentials: readCredentials,
  deleteCredentials,
  readStoredCredentialsFile,
  writeLogin,
  preserveAgentClientLogin,
  openBrowser,
  promptUser,
  validateAccessToken,
  refreshAccessToken,
  performTokenRefresh,
  ensureFreshCredentials,
  ensureValidCredentials,
  isAuthFailure,
  abortOnAuthFailure,
  fetchMyAgents,
  loginProblem,
  displayAccountSummary,
  // Profile switching
  saveProfile,
  loadProfile,
  listProfiles,
  deleteProfile,
  profileNameFromEmail,
  savedProfileName,
  // Per-terminal sessions
  getTerminalSessionId,
  getSessionsDir,
  setSessionProfile,
  getSessionProfile,
  clearSessionProfile,
  cleanStaleSessions,
};
