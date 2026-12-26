'use strict';

// Friendly model names to the ids each engine's cli accepts. This is the ONE
// table of spellings: engine-registry checks roster picks with it and
// runner-command normalizes launch models with it. "opus 5.5" is
// claude-opus-5-5, "grok 4.7 fast" is grok-4.7-build-fast. Kept free of
// requires so both files can load it without a circular dependency.

// Claude-family engines run through the claude CLI, which rejects loose
// spellings like "opus-5.5". Assign saves the id the CLI accepts, and every
// read normalizes again, so older saved picks and hand edits work too.
const CLAUDE_FAMILY_ENGINES = Object.freeze(['claude', 'fable', 'haiku']);
const CLAUDE_MODEL_ALIASES = Object.freeze(['opus', 'sonnet', 'haiku', 'fable', 'opusplan', 'default']);
// A retired model runs as its replacement, so a saved pick keeps working
// after the upgrade. Retiring the next one is one line here.
const RETIRED_CLAUDE_MODELS = Object.freeze({
  'claude-fable-5': 'claude-fable-5-2',
  'claude-haiku-4-5': 'claude-haiku-5-5',
  'claude-haiku-4-5-20251001': 'claude-haiku-5-5',
});
const CLAUDE_MODEL_SPELLING = /^(opus|sonnet|haiku|fable)[\s_-]*(\d+)(?:[\s._-]+(\d+))?$/;
const CLAUDE_LONG_CONTEXT = /\s*\[1m\]$/;

// Grok takes friendly names too: "grok 4.7 fast" is grok-4.7-build-fast and
// "grok 4.7" is grok-4.7. Any full grok- id passes through as typed.
const GROK_MODEL_SPELLING = /^grok[\s_-]*(\d+(?:\.\d+)?)(?:[\s_-]+(?:build[\s_-]+)?(fast))?$/;

function normalizeGrokModel(raw) {
  const match = GROK_MODEL_SPELLING.exec(raw.toLowerCase());
  if (match) return `grok-${match[1]}${match[2] ? '-build-fast' : ''}`;
  if (/^grok-[a-z0-9][a-z0-9._-]*$/i.test(raw)) return raw;
  throw new Error(`grok does not know the model "${raw}". use grok 4.7 fast, grok 4.7, or a full grok- id`);
}

// Muse takes friendly names: "muse wonder" is muse-wonder-1.0, "spark 1.3"
// is muse-spark-1.3. Any full muse- id passes through as typed.
const MUSE_MODEL_SPELLING = /^(?:muse[\s_-]*)?(wonder|spark)(?:[\s_-]*(\d+(?:\.\d+)?))?$/;
const MUSE_DEFAULT_VERSIONS = Object.freeze({ wonder: '1.0', spark: '1.3' });

function normalizeMuseModel(raw) {
  const match = MUSE_MODEL_SPELLING.exec(raw.toLowerCase());
  if (match) return `muse-${match[1]}-${match[2] || MUSE_DEFAULT_VERSIONS[match[1]]}`;
  if (/^muse-[a-z0-9][a-z0-9._-]*$/i.test(raw)) return raw;
  throw new Error(`muse does not know the model "${raw}". use muse wonder, muse spark, or a full muse- id`);
}

// The model to run for a claude id: its replacement when it is retired,
// else the id as given. Keeps a "[1m]" tail.
function currentClaudeModel(value) {
  const raw = String(value || '').trim();
  const suffix = CLAUDE_LONG_CONTEXT.test(raw) ? '[1m]' : '';
  const base = raw.replace(CLAUDE_LONG_CONTEXT, '').trim();
  const next = RETIRED_CLAUDE_MODELS[base.toLowerCase()];
  return next ? `${next}${suffix}` : raw;
}

// The id the claude cli accepts for a display name typed with a space:
// "opus 5.5" is claude-opus-5-5, "fable 5.1" is claude-fable-5-1. A full id,
// a bare alias ("opus"), a "[1m]" tail and anything else pass through as given
// (a retired id still becomes its replacement).
const CLAUDE_DISPLAY_NAME = /^(opus|sonnet|haiku|fable)\s+(\d+)(?:\.(\d+))?$/i;

function claudeModelId(value) {
  const raw = String(value || '').trim();
  const suffix = CLAUDE_LONG_CONTEXT.test(raw) ? '[1m]' : '';
  const base = raw.replace(CLAUDE_LONG_CONTEXT, '').trim();
  const match = CLAUDE_DISPLAY_NAME.exec(base);
  if (!match) return currentClaudeModel(raw);
  return currentClaudeModel(`claude-${match[1].toLowerCase()}-${match[2]}${match[3] ? `-${match[3]}` : ''}${suffix}`);
}

// The retired models a roster file's text still names, by id or spelled
// out, each once, so the roster can say they were upgraded.
function retiredModelsNamed(text) {
  const found = [];
  for (const id of Object.keys(RETIRED_CLAUDE_MODELS)) {
    const [, family, major, minor] = /^claude-([a-z]+)-(\d+)-(\d+)/.exec(id) || [];
    if (!family) continue;
    const spelled = new RegExp(`\\b(?:claude[\\s_-]*)?${family}[\\s_-]*${major}[\\s._-]+${minor}(?![\\d.])`, 'i');
    const base = `claude-${family}-${major}-${minor}`;
    if (spelled.test(String(text || '')) && !found.includes(base)) found.push(base);
  }
  return found;
}

function normalizeRosterModel(engineId, value) {
  const raw = String(value || '').trim();
  if (!raw) return '';
  if (engineId === 'grok') return normalizeGrokModel(raw);
  if (engineId === 'muse') return normalizeMuseModel(raw);
  if (!CLAUDE_FAMILY_ENGINES.includes(engineId)) return raw;
  // "[1m]" asks the claude cli for the long context window; keep it on
  // whatever name it follows.
  const suffix = CLAUDE_LONG_CONTEXT.test(raw) ? '[1m]' : '';
  const base = raw.replace(CLAUDE_LONG_CONTEXT, '').trim();
  const lower = base.toLowerCase();
  if (CLAUDE_MODEL_ALIASES.includes(lower)) return `${lower}${suffix}`;
  const match = CLAUDE_MODEL_SPELLING.exec(lower.replace(/^claude[\s_-]*/, ''));
  if (match) {
    const id = `claude-${match[1]}-${match[2]}${match[3] ? `-${match[3]}` : ''}`;
    return currentClaudeModel(`${id}${suffix}`);
  }
  if (lower.startsWith('claude-')) return currentClaudeModel(`${base}${suffix}`);
  throw new Error(`${engineId} does not know the model "${raw}". use opus, sonnet, haiku, fable, opusplan, default, a version like opus 5.5, sonnet 5, haiku 5.5, or fable 5.1, or a full claude- id; add [1m] for the long context window`);
}

// A saved pick's model, normalized the same way assign does. null means the
// saved name is one the claude cli would reject, so the pick cannot run.
function savedRosterModel(engineId, value) {
  try {
    return normalizeRosterModel(engineId, value);
  } catch {
    return null;
  }
}

// Multi-provider tools can run a rival vendor's model. Identify those by the
// pinned model, never by the tool's brand. An unknown family cannot certify
// that a review is independent.
function modelFamily(engine, model = '') {
  if (CLAUDE_FAMILY_ENGINES.includes(engine)) return 'anthropic';
  if (engine === 'codex' || engine === 'codex_goal') return 'openai';
  if (engine === 'grok') return 'xai';
  if (engine === 'muse') return 'meta';
  const id = String(model || '').toLowerCase().split('/').pop();
  if (/^(?:claude-|opus\b|sonnet\b|haiku\b|fable\b)/.test(id)) return 'anthropic';
  if (/^(?:gpt-|o[1-9]\b)/.test(id)) return 'openai';
  if (/^gemini-/.test(id)) return 'google';
  if (/^grok-/.test(id)) return 'xai';
  if (/^(?:muse-|llama-)/.test(id)) return 'meta';
  if (/^composer[- ]/.test(id)) return 'cursor';
  return '';
}

// Check the recorded model as well as the tool. A provider switch or an
// unrecognized model reported by a proxy cannot establish independence.
function reviewFamily(engine, ...models) {
  const fixed = modelFamily(engine);
  let family = fixed;
  for (const model of models) {
    if (model == null || model === '') continue;
    if (typeof model !== 'string') return '';
    const id = model.trim().toLowerCase();
    const named = modelFamily('', id) ||
      (fixed === 'anthropic' && CLAUDE_MODEL_ALIASES.includes(id) ? fixed : '');
    if (!named || (family && family !== named)) return '';
    family = named;
  }
  return family;
}

// Cloud pull requests ask a stronger model for a proposal when the builder is
// stuck. Its default per worker lives here, with the other model names.
const CLOUD_PR_THINKER_MODELS = Object.freeze({ openai: 'gpt-6.1-sol' });
const WRITER_1_DEFAULT_MODELS = Object.freeze({ gather: 'gpt-6.1-terra', write: 'gemini-4-neon-low' });

module.exports = {
  modelFamily,
  reviewFamily,
  CLOUD_PR_THINKER_MODELS,
  WRITER_1_DEFAULT_MODELS,
  CLAUDE_FAMILY_ENGINES,
  CLAUDE_MODEL_ALIASES,
  RETIRED_CLAUDE_MODELS,
  CLAUDE_MODEL_SPELLING,
  CLAUDE_LONG_CONTEXT,
  GROK_MODEL_SPELLING,
  currentClaudeModel,
  claudeModelId,
  retiredModelsNamed,
  normalizeRosterModel,
  savedRosterModel,
};
