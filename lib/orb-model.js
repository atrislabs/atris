'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');

// Keep the preference outside the checkout. A project must not be able to
// select an executable or change where another project's prompts are sent.
function preferenceFile(root) {
  const project = createHash('sha256').update(fs.realpathSync(root)).digest('hex');
  return path.join(require('./state-home').atrisHome(), 'state', 'orb-models', project + '.json');
}

function readPick(root) {
  try {
    const pick = JSON.parse(fs.readFileSync(preferenceFile(root), 'utf8'));
    return typeof pick.engine === 'string' && typeof pick.model === 'string' ? pick : null;
  } catch { return null; }
}

function codexModels() {
  try {
    const home = process.env.CODEX_HOME || path.join(require('node:os').homedir(), '.codex');
    const cache = JSON.parse(fs.readFileSync(path.join(home, 'models_cache.json'), 'utf8'));
    return cache.models.filter(m => m.visibility === 'list').map(m => m.slug);
  } catch { return []; }
}

function matches(a, b) {
  return !!a && !!b && a.engine === b.engine && a.model === b.model;
}

const unavailable = new Map();

function activePick(root) {
  const pick = readPick(root);
  return pick && !matches(pick, unavailable.get(path.resolve(root))) ? pick : null;
}

// Reuse the list briefly for the save that follows a read. Recheck provider
// sign-in on every save, and never take a command or a path from the phone.
function createPicker(root, deps = {}) {
  let listing, until = 0;
  const options = { ...deps, codexModels: async () => {
    if (!listing || Date.now() >= until) {
      listing = Promise.resolve(deps.codexModels ? deps.codexModels() : require('./orb-codex-models').listCodexModels({ root }));
      until = Date.now() + 30000;
    }
    return (await listing) ?? codexModels();
  } };
  return async body => {
    const result = body ? await save(root, body, options) : await catalog(root, options);
    if (result.ok) {
      const key = path.resolve(root);
      if (result.unavailable) unavailable.set(key, readPick(root));
      else unavailable.delete(key);
    }
    return result;
  };
}

async function catalog(root, deps = {}) {
  const reg = require('./engine-registry');
  const engines = (deps.registry || reg.readEngineRegistry)(root).engines;
  const status = new Map();
  const choices = [];
  for (const e of engines) {
    if (!e.installed || reg.engineHosted(e) || e.health?.status === 'signed_out') continue;
    const engine = e.bin === 'claude' ? 'claude' : e.id;
    if (!status.has(engine)) {
      const probe = deps.signedIn || require('./sentinel-cloud').engineSignedIn;
      status.set(engine, probe(engine, { timeoutMs: 1200 }));
    }
    const signed = status.get(engine);
    if (signed === false) continue;
    const models = [...(e.models || [])];
    if (engine === 'codex' && !e.models_set_by_owner) models.push(...await (deps.codexModels || codexModels)());
    for (const raw of models) {
      if (typeof raw !== 'string' || !/^[a-z0-9][a-z0-9._:/ +@-]{0,119}$/i.test(raw)) continue;
      const model = raw === engine || raw === 'built-in' ? '' :
        engine === 'claude' ? require('./model-names').claudeModelId(raw) : raw;
      const item = { engine, model, signed_in: signed === true ? true : null };
      if (choices.some(c => matches(c, item))) continue;
      try {
        // Only offer models the read-only adapter can actually launch.
        require('./engine-ask').buildReadOnlyEngineInvocation(engine, 'check', model);
      } catch { continue; }
      choices.push(item);
    }
  }
  const saved = readPick(root);
  const selected = choices.find(c => matches(c, saved)) || null;
  return { ok: true, choices, selected, unavailable: !!saved && !selected };
}

async function save(root, body, deps) {
  const file = preferenceFile(root);
  if (body.auto === true) {
    fs.rmSync(file, { force: true });
    return { ok: true, selected: null };
  }
  const selected = (await catalog(root, deps)).choices.find(c => matches(c, body));
  if (!selected) return { ok: false, reason: 'unavailable' };
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = file + '.' + randomUUID();
  try {
    fs.writeFileSync(temp, JSON.stringify({ engine: selected.engine, model: selected.model }), { flag: 'wx', mode: 0o600 });
    fs.renameSync(temp, file);
  } finally { fs.rmSync(temp, { force: true }); }
  return { ok: true, selected };
}

module.exports = { activePick, readPick, createPicker };
