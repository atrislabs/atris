'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { RUNNER_PROFILE_DEFS } = require('./runner-command');
const { sameAskModel } = require('./engine-ask');

const MODELS = {
  astra: { engine: 'codex', model: 'gpt-6.2-astra', effort: 'xhigh' },
  sol: { engine: 'codex', model: 'gpt-6.2-sol', effort: 'high' },
  terra: { engine: 'codex', model: 'gpt-6.1-terra', effort: 'low' },
  neon: { engine: 'agy', model: 'gemini-4-neon-high' },
  opus: { engine: 'claude', model: 'claude-opus-5-5' },
  fable: { engine: 'fable', model: RUNNER_PROFILE_DEFS.fable.model },
  haiku: { engine: 'haiku', model: RUNNER_PROFILE_DEFS.haiku.model },
};

function parseDispatchSpec(spec) {
  const [name, ...modifiers] = spec.trim().toLowerCase().split(/\s+/);
  const selected = Object.hasOwn(MODELS, name) ? MODELS[name] : Object.values(MODELS).find(item => item.model === name);
  if (!selected) throw new Error(`unknown model "${name}". choose ${Object.keys(MODELS).join(', ')}`);
  const settings = { ...selected };
  let effort = '';
  for (const word of modifiers) {
    if (['fast', 'ultrafast'].includes(word)) {
      if (settings.service_tier || selected.engine !== 'codex' || (word === 'ultrafast' && selected === MODELS.terra)) {
        throw new Error(`unsupported speed "${word}" for ${name}`);
      }
      settings.service_tier = word;
    } else {
      if (effort || !RUNNER_PROFILE_DEFS[selected.engine].efforts?.includes(word)) throw new Error(`invalid effort "${word}" for ${name}`);
      effort = word;
    }
  }
  if (effort && selected === MODELS.neon) settings.model = 'gemini-4-neon-' + effort;
  else if (effort) settings.effort = effort;
  return settings;
}

// Codex prints its session id at startup. Read only that session's startup
// records, in the local or UTC date directory (including a midnight crossing).
// The transcript can be large; the first two MiB cover the normal preamble.
function codexSessionSettings(id, started) {
  if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id)) return {};
  const dates = new Set();
  for (const date of [new Date(started), new Date()]) {
    dates.add(date.toISOString().slice(0, 10));
    dates.add([date.getFullYear(), date.getMonth() + 1, date.getDate()].map(n => String(n).padStart(2, '0')).join('-'));
  }
  const home = process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
  for (const date of dates) {
    const directory = path.join(home, 'sessions', ...date.split('-'));
    let fd;
    try {
      const name = fs.readdirSync(directory).find(name => name.startsWith('rollout-') && name.endsWith('-' + id + '.jsonl'));
      if (!name) continue;
      fd = fs.openSync(path.join(directory, name), 'r');
      const buffer = Buffer.alloc(Math.min(fs.fstatSync(fd).size, 2 * 1024 * 1024));
      const bytes = fs.readSync(fd, buffer);
      const lines = buffer.toString('utf8', 0, bytes).trimEnd().split('\n');
      const meta = JSON.parse(lines.shift());
      if (meta.type !== 'session_meta' || meta.payload?.id !== id) continue;
      const settings = {};
      for (const line of lines) {
        let row;
        try { row = JSON.parse(line); } catch { continue; }
        const value = row.payload || {};
        if (row.type === 'turn_context') {
          if (value.model) settings.model = value.model;
          if (value.effort) settings.effort = value.effort;
        }
        if (row.type === 'event_msg' && value.type === 'thread_settings_applied' && value.thread_id === id) {
          const applied = value.thread_settings || {};
          if (applied.model) settings.model = applied.model;
          if (applied.reasoning_effort) settings.effort = applied.reasoning_effort;
          if (Object.hasOwn(applied, 'service_tier')) settings.service_tier = applied.service_tier;
        }
      }
      return settings;
    } catch { /* A missing or ephemeral session leaves only the startup header. */ }
    finally { if (fd !== undefined) fs.closeSync(fd); }
  }
  return {};
}

// Only read Codex's startup header. Tool output and the worker's prose may
// also contain lines named "model" or "reasoning effort".
function dispatchObservation(effective, stderr, modelRan, started = Date.now()) {
  const observed = {};
  let sessionId;
  if (modelRan) observed.model = modelRan;
  if (effective.engine === 'codex') {
    const header = /^OpenAI Codex[^\r\n]*\r?\n-{4,}\r?\n([\s\S]*?)\r?\n-{4,}(?:\r?\n|$)/m.exec(stderr || '');
    sessionId = header && /^session id: ([a-f0-9-]+)$/im.exec(header[1])?.[1];
    for (const [label, key] of [['model', 'model'], ['reasoning effort', 'effort'], ['service tier', 'service_tier']]) {
      const line = header && header[1].split(/\r?\n/).find(line => line.startsWith(label + ':'));
      if (line) observed[key] = line.slice(label.length + 1).trim();
    }
    if (sessionId) Object.assign(observed, codexSessionSettings(sessionId, started));
  }
  const mismatch = Object.entries(observed).some(([key, value]) => {
    if (!effective[key]) return false;
    if (key === 'model') return !sameAskModel(effective.model, value);
    if (key === 'service_tier' && effective[key] === 'fast' && value === 'priority') return false;
    return effective[key] !== value;
  });
  const confirmed = ['model', 'effort', 'service_tier'].every(key => !effective[key] || Object.hasOwn(observed, key));
  return { observed, settings_drift: mismatch || (confirmed ? false : null), ...(sessionId ? { provider_session_id: sessionId } : {}) };
}

module.exports = { parseDispatchSpec, dispatchObservation };
