'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// GUI launches can miss Homebrew on PATH; a missing or older atris must never block a session.
const HOOK_PATH = 'PATH="$PATH:/opt/homebrew/bin:/usr/local/bin" ';
const bootCommand = harness => HOOK_PATH + 'command -v atris >/dev/null 2>&1 && ' + HOOK_PATH +
  'atris boot --hook ' + harness + ' 2>/dev/null || ' + (harness === 'antigravity' ? "printf '{\"injectSteps\":[]}\\n'" : 'true');
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const legacy = new Set([
  'atris atris.md',
  '[ -d atris ] && atris atris.md || true',
  '[ -d atris ] && atris atris.md && node atris/scripts/zero-prompt.js || true',
  'atris atris.md || true',
  ...['claude', 'codex', 'antigravity'].map(h => 'command -v atris >/dev/null 2>&1 && atris boot --hook ' + h + ' || true'),
]);

function install(settings, harness, preserveCustomClaudeStart) {
  const flat = harness === 'antigravity';
  const key = flat ? 'atris-boot' : 'hooks';
  if (settings[key] === undefined) settings[key] = {};
  const events = settings[key];
  if (!object(events)) return false;
  if (events.SessionStart === undefined) events.SessionStart = [];
  if (!Array.isArray(events.SessionStart)) return false;

  const command = bootCommand(harness);
  const owned = hook => hook?.type === 'command' && (hook.command === command || legacy.has(hook.command));
  if (preserveCustomClaudeStart && harness === 'claude' && events.SessionStart.length &&
      !events.SessionStart.some(group => group?.hooks?.some?.(owned))) return true;
  const entry = { type: 'command', command };
  if (flat) entry.timeout = 10;
  let installed = false;
  function replace(hooks, unconditional) {
    return hooks.flatMap(hook => {
      if (!owned(hook)) return [hook];
      if (installed || !unconditional) return [];
      installed = true;
      return [{ ...hook, ...entry }];
    });
  }
  if (flat) events.SessionStart = replace(events.SessionStart, true);
  else {
    events.SessionStart = events.SessionStart.flatMap(group => {
      if (!Array.isArray(group?.hooks) || !group.hooks.some(owned)) return [group];
      const hooks = replace(group.hooks, !group.matcher || group.matcher === '*');
      return hooks.length ? [{ ...group, hooks }] : [];
    });
  }
  if (!installed) events.SessionStart.push(flat ? entry : { hooks: [entry] });
  return true;
}

function upsert(filePath, harness, { dryRun = false, preserveCustomClaudeStart = false } = {}) {
  const exists = fs.existsSync(filePath);
  let settings = {};
  if (exists) {
    try { settings = JSON.parse(fs.readFileSync(filePath, 'utf8')); }
    catch { return { action: 'skipped' }; }
  }
  const before = JSON.stringify(settings);
  if (!object(settings) || !install(settings, harness, preserveCustomClaudeStart)) return { action: 'skipped' };
  if (JSON.stringify(settings) === before) return { action: 'unchanged' };
  const content = JSON.stringify(settings, null, 2) + '\n';
  if (!dryRun) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, content);
  }
  return { action: exists ? 'updated' : 'created', content };
}

const upsertClaudeBootHook = (file, options) => upsert(file, 'claude', options);
const upsertCodexBootHook = (file, options) => upsert(file, 'codex', options);
const upsertAntigravityBootHook = (file, options) => upsert(file, 'antigravity', options);

function syncAllHarnessHooks(root, options) {
  return {
    claude: upsertClaudeBootHook(path.join(root, '.claude', 'settings.json'), options),
    codex: upsertCodexBootHook(path.join(root, '.codex', 'hooks.json'), options),
    antigravity: upsertAntigravityBootHook(path.join(root, '.agents', 'hooks.json'), options),
  };
}

const globalHookPath = homeDir => path.join(homeDir, '.gemini', 'config', 'hooks.json');

function installGlobalAntigravityHook(homeDir = os.homedir(), options = {}) {
  const filePath = globalHookPath(homeDir);
  const { action, content } = upsertAntigravityBootHook(filePath, options);
  return { filePath, action, content };
}

function checkCodexHookTrust(repoRoot, { homeDir = os.homedir() } = {}) {
  const hook = path.join(repoRoot, '.codex', 'hooks.json');
  if (!fs.existsSync(hook)) return 'missing';
  try {
    const roots = [path.resolve(repoRoot), fs.realpathSync(repoRoot)];
    const prefixes = roots.map(root => path.join(root, '.codex', 'hooks.json') + ':session_start:');
    const config = fs.readFileSync(path.join(homeDir, '.codex', 'config.toml'), 'utf8');
    let matches = false;
    for (const line of config.split(/\r?\n/).map(line => line.trim())) {
      if (line.startsWith('[')) {
        const section = /^\[hooks\.state\.("(?:[^"\\]|\\.)*")\]\s*(?:#.*)?$/.exec(line);
        matches = Boolean(section && prefixes.some(prefix => JSON.parse(section[1]).startsWith(prefix)));
      } else if (matches && /^trusted_hash\s*=\s*"[^"]+"\s*(?:#.*)?$/.test(line)) return 'trusted';
    }
  } catch {}
  return 'untrusted';
}

function hasBootHook(file, harness) {
  try {
    const settings = JSON.parse(fs.readFileSync(file, 'utf8'));
    const owned = hook => hook?.type === 'command' && hook.command === bootCommand(harness);
    if (harness === 'antigravity') return settings['atris-boot'].SessionStart.some(owned);
    return settings.hooks.SessionStart.some(group => (!group?.matcher || group.matcher === '*') &&
      Array.isArray(group?.hooks) && group.hooks.some(owned));
  } catch { return false; }
}

function checkHarnessHooks(repoRoot, { homeDir = os.homedir() } = {}) {
  const recentReceipts = [];
  try {
    const lines = fs.readFileSync(path.join(repoRoot, '.atris', 'boot-receipts.jsonl'), 'utf8').split('\n');
    for (let i = lines.length - 1; i >= 0 && recentReceipts.length < 5; i--) {
      try {
        const entry = JSON.parse(lines[i]);
        if (object(entry)) recentReceipts.unshift(entry);
      } catch {}
    }
  } catch {}
  return {
    claude: hasBootHook(path.join(repoRoot, '.claude', 'settings.json'), 'claude'),
    codex: hasBootHook(path.join(repoRoot, '.codex', 'hooks.json'), 'codex'),
    codexTrust: checkCodexHookTrust(repoRoot, { homeDir }),
    antigravityRepo: hasBootHook(path.join(repoRoot, '.agents', 'hooks.json'), 'antigravity'),
    antigravityGlobal: hasBootHook(globalHookPath(homeDir), 'antigravity'),
    recentReceipts,
  };
}

module.exports = { upsertClaudeBootHook, upsertCodexBootHook, upsertAntigravityBootHook, syncAllHarnessHooks,
  installGlobalAntigravityHook, checkCodexHookTrust, checkHarnessHooks, bootCommand };
