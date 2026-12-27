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

// The picker and the automatic lineup can refer to the same checkout
// through different paths. Apply sign-out evidence to both, even when a
// stale selection is refused or the user switches to Automatic.
const availability = new Map();
const pending = new Map();

function projectKey(root) {
  try { return fs.realpathSync(root); }
  catch { return path.resolve(root || '.'); }
}

// A picker refresh can see an installation change before the ten-minute
// lineup expires. Give all paths to this project the same cache version.
function catalogVersion(root) {
  return availability.get(projectKey(root))?.version;
}

function availableLineup(root, lineup) {
  const signedOut = availability.get(projectKey(root))?.signedOut;
  if (!signedOut?.size) return lineup;
  return lineup.filter(t => !signedOut.has(t.lead ? 'claude' : t.id));
}

function activePick(root) {
  const pick = readPick(root);
  const state = availability.get(projectKey(root));
  return pick && !state?.signedOut.has(pick.engine) && !matches(pick, state?.unavailable) ? pick : null;
}

// A provider can switch accounts or withdraw a model while the picker is
// open. Share a lookup only within one request, including on save.
function createPicker(root, deps = {}) {
  return async (body, current = () => true) => {
    const key = projectKey(root);
    const request = Symbol();
    pending.set(key, request);
    try {
      if (body?.auto === true) return save(root, body);
      const { choices, status } = await catalog(root, deps);
      // A later refresh or reset wins even if the older provider call
      // finishes last. Never write a selection from that older list.
      if (!current() || pending.get(key) !== request) return { ok: false, reason: 'superseded' };
      // A partial catalog says nothing about omitted providers. Keep their
      // sign-outs while an older automatic lineup can still contain them.
      const signedOut = new Set(availability.get(key)?.signedOut);
      for (const [engine, signed] of status) {
        if (signed === false) signedOut.add(engine);
        else signedOut.delete(engine);
      }
      const saved = readPick(root);
      const selected = choices.find(c => matches(c, saved)) || null;
      const unavailable = saved && !selected ? saved : null;
      availability.set(key, { signedOut, unavailable, version: request });
      return body ? save(root, body, choices) : { ok: true, choices, selected, unavailable: !!unavailable };
    } finally {
      if (pending.get(key) === request) pending.delete(key);
    }
  };
}

async function catalog(root, deps = {}) {
  const reg = require('./engine-registry');
  const engines = (deps.registry || reg.readEngineRegistry)(root).engines;
  const previouslySignedOut = availability.get(projectKey(root))?.signedOut;
  const local = engines.filter(e => e.installed && !reg.engineHosted(e));
  const probe = deps.signedIn || require('./sentinel-cloud').engineSignedIn;
  function signedIn(engine, entry) {
    const result = entry.health?.status === 'signed_out' ? false : probe(engine, { timeoutMs: 1200 });
    // A timeout cannot undo an observed sign-out.
    return result !== true && previouslySignedOut?.has(engine) ? false : result;
  }
  const status = new Map();
  const choices = [];
  // Discovery may wait on multiple pages. Check before launching it, then
  // sample all accounts after the wait so a stale list cannot authorize a save.
  const codex = local.find(e => e.id === 'codex' && !e.models_set_by_owner);
  let discovered = [];
  if (codex) {
    if (signedIn('codex', codex) === false) status.set('codex', false);
    else {
      const models = await (deps.codexModels ? deps.codexModels() : require('./orb-codex-models').listCodexModels({ root }));
      discovered = models ?? codexModels();
    }
  }
  for (const e of local) {
    const engine = e.bin === 'claude' ? 'claude' : e.id;
    if (!status.has(engine)) status.set(engine, signedIn(engine, e));
    const signed = status.get(engine);
    if (signed === false) continue;
    const models = [...(e.models || [])];
    if (engine === 'codex' && !e.models_set_by_owner) models.push(...discovered);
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
  return { choices, status };
}

function save(root, body, choices) {
  const file = preferenceFile(root);
  if (body.auto === true) {
    fs.rmSync(file, { force: true });
    return { ok: true, selected: null };
  }
  const selected = choices.find(c => matches(c, body));
  if (!selected) return { ok: false, reason: 'unavailable' };
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = file + '.' + randomUUID();
  try {
    fs.writeFileSync(temp, JSON.stringify({ engine: selected.engine, model: selected.model }), { flag: 'wx', mode: 0o600 });
    fs.renameSync(temp, file);
  } finally { fs.rmSync(temp, { force: true }); }
  return { ok: true, selected };
}

module.exports = { catalogVersion, availableLineup, activePick, readPick, createPicker };
