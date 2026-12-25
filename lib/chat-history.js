'use strict';

// Copies agent chats from this computer into one private folder, with secrets
// hidden. Local only: nothing here opens a network connection. The originals
// are read and never changed, and a saved chat stays when its original goes.

const fs = require('fs');
const os = require('os');
const path = require('path');
const readline = require('readline');
const zlib = require('zlib');
const { once } = require('events');
const { finished } = require('stream/promises');
const { strictSecretHit } = require('./sentinel-cloud');
const { SECRET_NAME, isReference } = require('./sentinel-secret-shapes');
const { dangerousWorkspaceReason } = require('./workspace-safety');

const SCHEMA = 'atris.chat_history.v1';
// Raise this when the hiding rules change: every chat still on disk is saved again.
const RULES = 1;
const HIDDEN = '[hidden: looks like a secret]';
const HIDDEN_FILE = '[hidden: came from a file or command that holds secrets]';

// ---------------------------------------------------------------- hiding

const KEY_BEGIN = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY( BLOCK)?-----/;
const KEY_END = /-----END [A-Z0-9 ]*PRIVATE KEY( BLOCK)?-----/;
const SECRET_FILE = /(?:^|[/\s"'=\\])(?:\.env(?!\.(?:example|sample|template))(?:\.[\w-]+)*|\.netrc|\.npmrc|\.pypirc|\.pgpass|(?<=\/)credentials|credentials\.json|id_(?:rsa|dsa|ecdsa|ed25519)|[\w.-]+\.(?:pem|p8|p12|pfx|key|keystore))(?=$|[\s"'|;&)\\,])/i;
const SECRET_COMMAND = /\bprintenv\b|"\s*env\s*"|\benv\s*\|\s*(?:grep|sort)|find-generic-password|dump-keychain|\bauth (?:print-access-)?token\b|\bop read\b/;
const LONG_TOKEN = /[A-Za-z0-9_-]{40,}/g;
const LONG_BASE64 = /[A-Za-z0-9+/]{40,}={0,2}/g;
const BLOB = /^[A-Za-z0-9+/_=\s-]{400,}$/;

const mixed = (s) => /[a-z]/.test(s) && /[A-Z]/.test(s) && /\d/.test(s);

// Long random runs with no name beside them. Only the run goes, not the line.
function hideTokens(line, tally) {
  const swap = (match, sure) => {
    if (!mixed(match) || !sure) return match;
    tally.hidden += 1;
    return HIDDEN;
  };
  return line
    .replace(LONG_BASE64, (m) => swap(m, m.length === 40 || /[+=]/.test(m)))
    .replace(LONG_TOKEN, (m) => swap(m, true));
}

// A line with a secret goes whole. The secret rules slow down sharply on very
// long lines (minified code), so those are judged a piece at a time, each with
// enough of its neighbours to see a secret that crosses the cut.
const PIECE = 2000;
const EDGE = 400;
function hideLine(line, tally) {
  let out = '';
  for (let at = 0; at === 0 || at < line.length; at += PIECE) {
    if (strictSecretHit(line.slice(Math.max(0, at - EDGE), at + PIECE + EDGE))) {
      tally.hidden += 1;
      out += HIDDEN;
    } else out += line.slice(at, at + PIECE);
  }
  return out;
}

function hideText(text, tally, { isId = false } = {}) {
  if (text.length < 6) return text;
  if (BLOB.test(text) && mixed(text) && !/\s\S{1,30}\s/.test(text)) {
    tally.blobs += 1;
    return `[removed: ${text.length} characters of encoded data]`;
  }
  let inKey = false;
  return text.split('\n').map((line) => {
    const begins = KEY_BEGIN.test(line);
    const ends = KEY_END.test(line);
    if (inKey || begins || ends) {
      inKey = !ends;
      tally.hidden += 1;
      return HIDDEN;
    }
    return hideLine(isId || line.length < 40 ? line : hideTokens(line, tally), tally);
  }).join('\n');
}

function hideAll(node, tally) {
  if (typeof node === 'string') {
    if (!node) return node;
    tally.hidden += 1;
    return HIDDEN_FILE;
  }
  if (Array.isArray(node)) return node.map((item) => hideAll(item, tally));
  if (node && typeof node === 'object') {
    return Object.fromEntries(Object.entries(node).map(([k, v]) => [k, k === 'type' ? v : hideAll(v, tally)]));
  }
  return node;
}

const CALL_FIELDS = ['input', 'arguments', 'args', 'action', 'command', 'parsed_cmd'];
const RESULT_FIELDS = new Set(['content', 'output', 'stdout', 'stderr', 'aggregated_output', 'formatted_output', 'result', 'resultDisplay']);
const PATH_FIELDS = ['file_path', 'filePath', 'filename', 'path'];

// Remember every tool call that opened a file of secrets or printed one, so
// its answer can be hidden whole, whatever the values in it look like.
function noteSecretCalls(node, calls) {
  if (Array.isArray(node)) return node.forEach((item) => noteSecretCalls(item, calls));
  if (!node || typeof node !== 'object') return undefined;
  const id = node.call_id || node.id;
  if (typeof id === 'string') {
    const asked = CALL_FIELDS.filter((k) => node[k]).map((k) => (typeof node[k] === 'string' ? node[k] : JSON.stringify(node[k]))).join(' ');
    if (asked && (SECRET_FILE.test(asked) || SECRET_COMMAND.test(asked))) calls.add(id);
  }
  return Object.values(node).forEach((value) => noteSecretCalls(value, calls));
}

function answersSecretCall(node, calls) {
  if (Array.isArray(node)) return node.some((item) => answersSecretCall(item, calls));
  if (!node || typeof node !== 'object') return false;
  if (calls.has(node.tool_use_id)) return true;
  return Object.values(node).some((value) => answersSecretCall(value, calls));
}

function hideNode(node, tally, calls, key = '') {
  if (typeof node === 'string') {
    if (SECRET_NAME.test(key) && node && !isReference(node)) {
      tally.hidden += 1;
      return HIDDEN;
    }
    return hideText(node, tally, { isId: /(?:^|_)id$|Id$|uuid$/i.test(key) });
  }
  if (Array.isArray(node)) return node.map((item) => hideNode(item, tally, calls, key));
  if (!node || typeof node !== 'object') return node;
  const answer = calls.has(node.tool_use_id) || calls.has(node.call_id) || calls.has(node.id);
  const secretFile = PATH_FIELDS.some((k) => typeof node[k] === 'string' && SECRET_FILE.test(node[k]));
  const out = {};
  for (const [name, value] of Object.entries(node)) {
    const hideWhole = (answer && RESULT_FIELDS.has(name)) || (secretFile && !PATH_FIELDS.includes(name) && name !== 'type');
    out[hideText(name, tally)] = hideWhole ? hideAll(value, tally) : hideNode(value, tally, calls, name);
  }
  return out;
}

// One line of a chat log in, the same line with secrets hidden out.
function hideRow(line, tally, calls) {
  let row;
  try { row = JSON.parse(line); } catch { return hideText(line, tally); }
  if (!row || typeof row !== 'object') return hideText(line, tally);
  noteSecretCalls(row, calls);
  // Claude Code keeps a second copy of a tool's answer beside the message.
  const second = row.toolUseResult !== undefined && answersSecretCall(row.message, calls);
  const { toolUseResult, ...rest } = row;
  const out = hideNode(rest, tally, calls);
  if (toolUseResult !== undefined) out.toolUseResult = second ? hideAll(toolUseResult, tally) : hideNode(toolUseResult, tally, calls);
  return JSON.stringify(out);
}

// ---------------------------------------------------------------- finding

function chatSources({ home = os.homedir(), env = process.env } = {}) {
  const claude = env.CLAUDE_CONFIG_DIR || path.join(home, '.claude');
  const codex = env.CODEX_HOME || path.join(home, '.codex');
  const jsonl = /\.jsonl(?:\.zst)?$/;
  return [
    { tool: 'claude', name: 'Claude Code', root: path.join(claude, 'projects'), pattern: jsonl },
    { tool: 'codex', name: 'Codex', root: path.join(codex, 'sessions'), pattern: jsonl },
    { tool: 'codex-archived', name: 'Codex', root: path.join(codex, 'archived_sessions'), pattern: jsonl },
    { tool: 'cursor', name: 'Cursor', root: path.join(home, '.cursor', 'projects'), pattern: /agent-transcripts\/.*\.(?:jsonl|txt)$/ },
    { tool: 'gemini', name: 'Gemini CLI', root: path.join(home, '.gemini', 'tmp'), pattern: /\/chats\/[^/]+\.jsonl?$/ },
    { tool: 'atris', name: 'Atris', root: path.join(home, '.atris', 'sessions'), pattern: jsonl },
    { tool: 'atris-runs', name: 'Atris', root: path.join(home, '.atris', 'runs'), pattern: /\.log$/ },
  ];
}

function findChats(options = {}) {
  const chats = [];
  const unreadable = [];
  for (const source of chatSources(options)) {
    const walk = (dir) => {
      let entries;
      try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (error) {
        if (error.code !== 'ENOENT') unreadable.push({ path: dir, reason: error.message });
        return;
      }
      for (const entry of entries) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        // Links are not followed: one could point at any file on the computer.
        else if (entry.isFile() && source.pattern.test(full.split(path.sep).join('/'))) {
          try {
            const stat = fs.statSync(full);
            chats.push({ tool: source.tool, name: source.name, path: full, key: `${source.tool}/${path.relative(source.root, full)}`, size: stat.size, mtimeMs: stat.mtimeMs });
          } catch (error) {
            if (error.code !== 'ENOENT') unreadable.push({ path: full, reason: error.message });
          }
        }
      }
    };
    walk(source.root);
  }
  return { chats, unreadable };
}

// ---------------------------------------------------------------- where to

function realPath(target) {
  let base = path.resolve(target);
  const rest = [];
  while (!fs.existsSync(base) && path.dirname(base) !== base) {
    rest.unshift(path.basename(base));
    base = path.dirname(base);
  }
  return path.join(fs.realpathSync(base), ...rest);
}

// Why this folder is not private enough, or null when it is fine.
function notPrivateReason(target, options = {}) {
  const dir = realPath(target);
  const danger = dangerousWorkspaceReason(dir) || dangerousWorkspaceReason(target);
  if (danger) return `it is ${danger}`;
  if (/\/(?:Library\/Mobile Documents|Library\/CloudStorage|iCloud Drive[^/]*|Dropbox[^/]*|OneDrive[^/]*|Google Drive[^/]*)(?:\/|$)/i.test(dir.split(path.sep).join('/'))) {
    return 'that folder is copied to the cloud';
  }
  for (let at = dir; path.dirname(at) !== at; at = path.dirname(at)) {
    if (fs.existsSync(path.join(at, '.git'))) return `it is inside the git project at ${at}, where it could be pushed by mistake`;
  }
  const inside = chatSources(options).find((s) => `${dir}${path.sep}`.startsWith(`${path.resolve(s.root)}${path.sep}`));
  if (inside) return `it is inside the folder ${inside.name} keeps its own chats in`;
  if (fs.existsSync(dir) && !fs.existsSync(path.join(dir, 'index.json')) && fs.readdirSync(dir).length) return 'it already holds other files';
  return null;
}

// ---------------------------------------------------------------- saving

function readIndex(dir) {
  const file = path.join(dir, 'index.json');
  if (!fs.existsSync(file)) return { schema: SCHEMA, chats: {} };
  const index = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (index.schema !== SCHEMA || !index.chats) throw new Error(`${file} was not written by atris chat save`);
  return index;
}

function writeIndex(dir, index) {
  const tmp = path.join(dir, `.index.${process.pid}.tmp`);
  fs.writeFileSync(tmp, `${JSON.stringify(index, null, 1)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, path.join(dir, 'index.json'));
}

function openChat(file) {
  const raw = fs.createReadStream(file);
  if (!file.endsWith('.zst')) return raw;
  if (!zlib.createZstdDecompress) throw new Error('compressed chat: needs Node 22.15 or newer');
  const plain = zlib.createZstdDecompress();
  raw.on('error', (error) => plain.destroy(error));
  return raw.pipe(plain);
}

async function saveChat(chat, dir, before) {
  const target = path.join(dir, `${chat.key.replace(/\.zst$/, '')}.gz`);
  fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
  const tmp = `${target}.${process.pid}.tmp`;
  const tally = { hidden: 0, blobs: 0 };
  const calls = new Set();
  const gzip = zlib.createGzip();
  const file = fs.createWriteStream(tmp, { mode: 0o600 });
  const done = finished(gzip.pipe(file));
  done.catch(() => {});
  gzip.on('error', (error) => file.destroy(error));
  file.on('error', (error) => gzip.destroy(error));
  try {
    const input = openChat(chat.path);
    if (chat.path.endsWith('.json')) {
      const parts = [];
      for await (const part of input) parts.push(part);
      gzip.write(`${hideRow(Buffer.concat(parts).toString('utf8'), tally, calls)}\n`);
    } else if (chat.path.endsWith('.log') || chat.path.endsWith('.txt')) {
      // Plain text is read whole, so a private key across lines is seen as one.
      const parts = [];
      for await (const part of input) parts.push(part);
      gzip.write(hideText(Buffer.concat(parts).toString('utf8'), tally));
    } else {
      const lines = readline.createInterface({ input, crlfDelay: Infinity });
      const failed = new Promise((_, reject) => input.on('error', reject));
      failed.catch(() => {});
      await Promise.race([failed, (async () => {
        for await (const line of lines) {
          if (line && !gzip.write(`${hideRow(line, tally, calls)}\n`)) await Promise.race([once(gzip, 'drain'), done]);
        }
      })()]);
    }
    gzip.end();
    await done;
    // The original got shorter, so the older copy holds lines this one lacks.
    if (before && before.size > chat.size && fs.existsSync(target)) {
      fs.renameSync(target, target.replace(/\.gz$/, `.until-${new Date(before.mtimeMs).toISOString().replace(/[:.]/g, '-')}.gz`));
    }
    fs.renameSync(tmp, target);
  } catch (error) {
    gzip.destroy();
    file.destroy();
    fs.rmSync(tmp, { force: true });
    throw error;
  }
  return { ...tally, saved_size: fs.statSync(target).size };
}

async function saveChatHistory({ to, days = null, dryRun = false, now = Date.now(), home, env, onProgress = null } = {}) {
  const options = { home, env };
  const dir = path.resolve(to || path.join(home || os.homedir(), 'atris-agent-history'));
  const reason = notPrivateReason(dir, options);
  if (reason) throw new Error(`cannot save to ${dir}: ${reason}. Pick another folder with --to.`);
  const index = readIndex(dir);
  const { chats: found, unreadable } = findChats(options);
  const chats = days ? found.filter((c) => c.mtimeMs >= now - days * 86400000) : found;
  const failed = [...unreadable];
  const report = { schema: SCHEMA, folder: dir, dry_run: dryRun, uploaded: false, found: chats.length, saved: 0, unchanged: 0, hidden: 0, blobs: 0, bytes_read: 0, bytes_saved: 0, oldest: null, newest: null, tools: {}, failed };
  if (!dryRun) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.chmodSync(dir, 0o700);
    writeIndex(dir, index);
  }
  let lastWrite = Date.now();
  for (const chat of chats) {
    report.tools[chat.name] = (report.tools[chat.name] || 0) + 1;
    if (!report.oldest || chat.mtimeMs < report.oldest) report.oldest = chat.mtimeMs;
    if (!report.newest || chat.mtimeMs > report.newest) report.newest = chat.mtimeMs;
    const before = index.chats[chat.key];
    const target = path.join(dir, `${chat.key.replace(/\.zst$/, '')}.gz`);
    if (before && before.rules === RULES && before.size === chat.size && before.mtimeMs === chat.mtimeMs && fs.existsSync(target)) {
      report.unchanged += 1;
      continue;
    }
    report.bytes_read += chat.size;
    if (dryRun) { report.saved += 1; continue; }
    try {
      const result = await saveChat(chat, dir, before);
      index.chats[chat.key] = { tool: chat.tool, size: chat.size, mtimeMs: chat.mtimeMs, rules: RULES, ...result };
      report.saved += 1;
      report.hidden += result.hidden;
      report.blobs += result.blobs;
      report.bytes_saved += result.saved_size;
    } catch (error) {
      if (error.code === 'ENOSPC') {
        throw new Error(`the disk is full after ${report.saved} chats. Free some space and run it again; it picks up where it stopped.`);
      }
      failed.push({ path: chat.path, reason: error.message });
    }
    if (onProgress) onProgress(report);
    if (Date.now() - lastWrite > 5000) { writeIndex(dir, index); lastWrite = Date.now(); }
  }
  if (!dryRun) writeIndex(dir, index);
  for (const key of ['oldest', 'newest']) if (report[key]) report[key] = new Date(report[key]).toISOString();
  return report;
}

// Claude Code deletes its own chats after this many days (30 unless set).
function claudeKeepsDays({ home = os.homedir(), env = process.env } = {}) {
  try {
    const file = path.join(env.CLAUDE_CONFIG_DIR || path.join(home, '.claude'), 'settings.json');
    const days = JSON.parse(fs.readFileSync(file, 'utf8')).cleanupPeriodDays;
    if (Number.isFinite(days)) return days;
  } catch {}
  return 30;
}

module.exports = { claudeKeepsDays, saveChatHistory };
