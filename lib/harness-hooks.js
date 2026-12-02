'use strict';

const fs = require('node:fs');
const path = require('node:path');

const bootCommand = harness => 'command -v atris >/dev/null 2>&1 && atris boot --hook ' + harness + ' || true';
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const legacy = new Set([
  'atris atris.md',
  '[ -d atris ] && atris atris.md || true',
  '[ -d atris ] && atris atris.md && node atris/scripts/zero-prompt.js || true',
  'atris atris.md || true',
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

module.exports = { upsertClaudeBootHook, upsertCodexBootHook, upsertAntigravityBootHook, syncAllHarnessHooks };
