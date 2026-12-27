'use strict';

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const {
  DEFAULT_CLAUDE_RUNNER_MODEL,
  RUNNER_PROFILE_DEFS,
} = require('./runner-command');
const {
  canonicalEngineName,
  claudeModelId,
  currentClaudeModel,
  DEFAULT_AGY_ASK_MODEL,
  engineFailureHealthStatus,
  setEngineHealth,
} = require('./engine-registry');
const {
  appendEngineLiveLogChunk,
  createEngineLiveLog,
  engineTerminalStatus,
} = require('./engine-job-lifecycle');
const { recordEngineResource } = require('./engine-resource');
const { checkClaudeSpend, guardStatus } = require('./claude-spend-guard');

const DEFAULT_ASK_CONCURRENCY = 3;
const DEFAULT_ASK_TIMEOUT_MS = 120000;
const MAX_ASK_CONCURRENCY = 4;
const MAX_ASK_JOBS = 8;
const DEFAULT_FABLE_ASK_TIMEOUT_MS = 10 * 60 * 1000;
const MAX_ASK_TIMEOUT_MS = 60 * 60 * 1000;
const MAX_ASK_PROMPT_BYTES = 16 * 1024;
const MAX_ASK_TOTAL_PROMPT_BYTES = 64 * 1024;
const MAX_ASK_OUTPUT_BYTES = 1024 * 1024;
const ASK_STOP_GRACE_MS = 250;
const ASK_MODEL_ENGINES = new Set(['claude', 'fable', 'haiku', 'codex', 'cursor', 'devin', 'grok', 'muse', 'agy', 'opencode', 'commandcode']);
const CLAUDE_ASK_ENGINES = new Set(['claude', 'fable', 'haiku']);
const READ_ONLY_PREAMBLE = [
  'This is a read-only request.',
  'Do not modify files, create worktrees, start background agents, or run commands with side effects.',
  'Return the answer in this process.',
].join(' ');

function askUsage() {
  return [
    'usage:',
    '  atris engine ask "<question>" --engine <name> [--engine <name> ...] [--model <name>]',
    '  atris engine ask --jobs <jobs.json>',
    '',
    'options:',
    '  --model <name>     exact model for every selected engine',
    '  --effort <level>   effort for every job that sets none; claude takes low, medium, high, xhigh or max',
    '  --full-context     claude asks load this project\'s instructions, hooks and servers (default: a light start)',
    `  --concurrency <n>  parallel runs, 1-${MAX_ASK_CONCURRENCY} (default ${DEFAULT_ASK_CONCURRENCY})`,
    `  --timeout <sec>    per-engine timeout, 1-${MAX_ASK_TIMEOUT_MS / 1000} (default ${DEFAULT_ASK_TIMEOUT_MS / 1000}; Fable ${DEFAULT_FABLE_ASK_TIMEOUT_MS / 1000})`,
    '  --json             print the receipt as json',
    '',
    'long jobs: set --timeout explicitly; agy receives the same print deadline.',
    'watch a running receipt from another shell: atris engine watch latest',
    '',
    `jobs files contain up to ${MAX_ASK_JOBS} objects: [{"engine":"codex","model":"optional","effort":"optional","prompt":"question","label":"optional"}]`,
    'a claude job may also set "full_context": true. --effort and --full-context also apply to a jobs file.',
    'a codex job may also set "service_tier": "fast" or "ultrafast" (codex only).',
    'service_tier in each answer receipt records the requested tier only; the provider tier is not confirmed.',
  ].join('\n');
}

function parseBoundedInteger(raw, flag, min, max) {
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${flag} must be an integer from ${min} to ${max}`);
  }
  return value;
}

// The ask job's roster line for this engine. Questions are not searches, so
// a bare ask rides the engine's own default model; only an `## ask` section
// that lists this engine as a live worker pins its model and effort. Layers
// resolve the way every job resolves: this session, this project, all
// projects. Never throws.
function askRosterPin(engine, root) {
  try {
    const {
      ENGINE_JOBS,
      ROSTER_LAYERS,
      readEngineRegistry,
      readRosterState,
      rosterWorkerWalk,
    } = require('./engine-registry');
    const registry = readEngineRegistry(root, { persist: false });
    const state = readRosterState(root, { registry });
    for (const layer of ROSTER_LAYERS) {
      const pick = state[layer] && state[layer].picks && state[layer].picks.ask;
      if (!pick || typeof pick !== 'object') continue;
      const role = ENGINE_JOBS[pick.like] || 'navigator';
      const step = rosterWorkerWalk(pick, role, registry).find(
        (entry) => !entry.skip && entry.engine && entry.engine.id === engine
      );
      if (!step) continue;
      const pin = {};
      for (const field of ['roster_model', 'roster_effort']) {
        if (step.engine[field]) pin[field] = step.engine[field];
      }
      return pin;
    }
    return {};
  } catch {
    return {};
  }
}

// An effort someone typed, checked against what the engine takes. Empty when
// none was given. Throws one plain line otherwise.
function explicitAskEffort(engine, effort, where) {
  const word = String(effort == null ? '' : effort).trim().toLowerCase();
  if (!word) return '';
  const profile = RUNNER_PROFILE_DEFS[engine];
  const allowed = profile && profile.effortFlag ? (profile.efforts || []) : [];
  if (!allowed.length) throw new Error(`${where} "${word}" cannot be used: ${engine} takes no effort setting`);
  if (!allowed.includes(word)) throw new Error(`${where} "${word}" is not one ${engine} takes: ${allowed.join(', ')}`);
  return word;
}

function assertAskServiceTierSupported(engine, serviceTier, where = 'service_tier') {
  if (serviceTier === undefined) return;
  if (engine !== 'codex') throw new Error(`${where} is only supported for codex`);
  if (!['fast', 'ultrafast'].includes(serviceTier)) throw new Error(`${where} must be exactly "fast" or "ultrafast"`);
}

function normalizeAskJob(job, index, pinFor = null, { effort: sharedEffort = '', fullContext = false } = {}) {
  if (!job || typeof job !== 'object' || Array.isArray(job)) {
    throw new Error(`job ${index + 1} must be an object`);
  }
  const requestedEngine = String(job.engine || '').trim();
  const engine = canonicalEngineName(requestedEngine);
  if (!engine) {
    throw new Error(`job ${index + 1} names an unknown engine "${requestedEngine}"`);
  }
  assertAskServiceTierSupported(engine, job.service_tier, `job ${index + 1} service_tier`);
  const prompt = String(job.prompt || '').trim();
  if (!prompt) throw new Error(`job ${index + 1} needs a prompt`);
  if (Buffer.byteLength(prompt) > MAX_ASK_PROMPT_BYTES) {
    throw new Error(`job ${index + 1} prompt must be ${MAX_ASK_PROMPT_BYTES} bytes or fewer`);
  }
  if (job.full_context !== undefined && typeof job.full_context !== 'boolean') {
    throw new Error(`job ${index + 1} full_context must be true or false`);
  }
  // An effort the job or --effort names always wins. With none, the ask
  // line's model and effort ride along when the roster has one for this
  // engine. A named model means the roster does not decide.
  const explicit = explicitAskEffort(engine, job.effort, `job ${index + 1} effort`)
    || explicitAskEffort(engine, sharedEffort, '--effort');
  const pin = !String(job.model || '').trim() && pinFor ? pinFor(engine) : {};
  const model = resolveAskModel(engine, job.model || pin.roster_model || '');
  const effort = explicit
    || (askEffortArgs(engine, pin.roster_effort).length ? String(pin.roster_effort).trim().toLowerCase() : '');
  const label = String(job.label || '').trim();
  if (label.length > 80) throw new Error(`job ${index + 1} label must be 80 characters or fewer`);
  // Claude asks start light unless this job or --full-context asks for the
  // project's own instructions and connected servers.
  const context = CLAUDE_ASK_ENGINES.has(engine)
    ? { context: (job.full_context === undefined ? fullContext : job.full_context) ? 'full' : 'light' }
    : {};
  return { engine, model, ...(effort ? { effort } : {}), ...(job.service_tier === undefined ? {} : { service_tier: job.service_tier }), ...context, prompt, label };
}

function labelAskJobs(jobs) {
  const totals = new Map();
  for (const job of jobs) totals.set(job.engine, (totals.get(job.engine) || 0) + 1);
  const seen = new Map();
  return jobs.map((job) => {
    if (job.label) return job;
    const number = (seen.get(job.engine) || 0) + 1;
    seen.set(job.engine, number);
    return { ...job, label: totals.get(job.engine) > 1 ? `${job.engine}-${number}` : job.engine };
  });
}

function parseEngineAskArgs(args, { root = process.cwd(), readFile = fs.readFileSync } = {}) {
  const promptParts = [];
  const requestedEngines = [];
  let jobsFile = '';
  let requestedModel = '';
  let modelFlagPresent = false;
  let effort = '';
  let effortFlagPresent = false;
  let fullContext = false;
  let concurrency = DEFAULT_ASK_CONCURRENCY;
  let timeoutMs = null;
  let json = false;
  let help = false;

  for (let index = 0; index < args.length; index += 1) {
    const arg = String(args[index]);
    if (arg === '--help' || arg === '-h') { help = true; continue; }
    if (arg === '--json') { json = true; continue; }
    if (arg === '--engine') { requestedEngines.push(String(args[index + 1] || '')); index += 1; continue; }
    if (arg.startsWith('--engine=')) { requestedEngines.push(arg.slice('--engine='.length)); continue; }
    if (arg === '--engines') { requestedEngines.push(...String(args[index + 1] || '').split(',')); index += 1; continue; }
    if (arg.startsWith('--engines=')) { requestedEngines.push(...arg.slice('--engines='.length).split(',')); continue; }
    if (arg === '--model') {
      modelFlagPresent = true;
      requestedModel = String(args[index + 1] || '').trim();
      index += 1;
      continue;
    }
    if (arg.startsWith('--model=')) {
      modelFlagPresent = true;
      requestedModel = arg.slice('--model='.length).trim();
      continue;
    }
    if (arg === '--effort') {
      effortFlagPresent = true;
      effort = String(args[index + 1] || '').trim();
      index += 1;
      continue;
    }
    if (arg.startsWith('--effort=')) {
      effortFlagPresent = true;
      effort = arg.slice('--effort='.length).trim();
      continue;
    }
    if (arg === '--full-context') { fullContext = true; continue; }
    if (arg === '--jobs') { jobsFile = String(args[index + 1] || ''); index += 1; continue; }
    if (arg.startsWith('--jobs=')) { jobsFile = arg.slice('--jobs='.length); continue; }
    if (arg === '--concurrency') {
      concurrency = parseBoundedInteger(args[index + 1], '--concurrency', 1, MAX_ASK_CONCURRENCY);
      index += 1;
      continue;
    }
    if (arg.startsWith('--concurrency=')) {
      concurrency = parseBoundedInteger(arg.slice('--concurrency='.length), '--concurrency', 1, MAX_ASK_CONCURRENCY);
      continue;
    }
    if (arg === '--timeout') {
      timeoutMs = parseBoundedInteger(args[index + 1], '--timeout', 1, MAX_ASK_TIMEOUT_MS / 1000) * 1000;
      index += 1;
      continue;
    }
    if (arg.startsWith('--timeout=')) {
      timeoutMs = parseBoundedInteger(arg.slice('--timeout='.length), '--timeout', 1, MAX_ASK_TIMEOUT_MS / 1000) * 1000;
      continue;
    }
    if (arg.startsWith('--')) throw new Error(`unknown option ${arg}`);
    promptParts.push(arg);
  }

  if (help) return { help: true, json, jobs: [], concurrency, timeoutMs: timeoutMs || DEFAULT_ASK_TIMEOUT_MS };
  if (modelFlagPresent && !requestedModel) throw new Error('--model needs a name');
  if (effortFlagPresent && !effort) throw new Error('--effort needs a level');
  const shared = { effort, fullContext };
  const commonPrompt = promptParts.join(' ').trim();
  let jobs;
  if (jobsFile) {
    if (commonPrompt || requestedEngines.length || modelFlagPresent) {
      throw new Error('--jobs cannot be combined with a shared prompt, --engine, or --model');
    }
    const absoluteJobsFile = path.resolve(root, jobsFile);
    let parsed;
    try {
      parsed = JSON.parse(readFile(absoluteJobsFile, 'utf8'));
    } catch (error) {
      throw new Error(`could not read --jobs ${jobsFile}: ${error.message}`);
    }
    if (!Array.isArray(parsed)) throw new Error('--jobs must contain a json array');
    jobs = parsed.map((job, index) => normalizeAskJob(job, index, (engine) => askRosterPin(engine, root), shared));
  } else {
    if (!commonPrompt || !requestedEngines.length) throw new Error(askUsage());
    jobs = requestedEngines.map((requestedEngine, index) => normalizeAskJob({
      engine: requestedEngine,
      model: requestedModel,
      prompt: commonPrompt,
    }, index, (engine) => askRosterPin(engine, root), shared));
  }

  if (!jobs.length) throw new Error('at least one engine ask job is required');
  if (jobs.length > MAX_ASK_JOBS) throw new Error(`engine ask accepts at most ${MAX_ASK_JOBS} jobs per run`);
  const totalPromptBytes = jobs.reduce((sum, job) => sum + Buffer.byteLength(job.prompt), 0);
  if (totalPromptBytes > MAX_ASK_TOTAL_PROMPT_BYTES) {
    throw new Error(`engine ask accepts at most ${MAX_ASK_TOTAL_PROMPT_BYTES} prompt bytes per run`);
  }
  const resolvedTimeoutMs = timeoutMs
    || (jobs.some((job) => job.engine === 'fable') ? DEFAULT_FABLE_ASK_TIMEOUT_MS : DEFAULT_ASK_TIMEOUT_MS);
  return { help: false, json, jobs: labelAskJobs(jobs), concurrency, timeoutMs: resolvedTimeoutMs };
}

function guardedPrompt(prompt) {
  return `${READ_ONLY_PREAMBLE}\n\n${prompt}`;
}

function assertAskModelSupported(engine, model) {
  if (!model || ASK_MODEL_ENGINES.has(engine)) return;
  const error = new Error(`${engine} does not support model selection for engine ask`);
  error.reason = 'model_not_supported';
  throw error;
}

function resolveAskModel(engine, modelName = '') {
  const requested = String(modelName || '').trim();
  if (requested) {
    // A spaced display name becomes an id only for the claude cli; every
    // other engine gets its model name as typed.
    return engine === 'claude' || engine === 'fable' || engine === 'haiku'
      ? claudeModelId(requested)
      : currentClaudeModel(requested);
  }
  // agy asks name their default so the receipt says which model answered.
  if (engine === 'agy') return DEFAULT_AGY_ASK_MODEL;
  if (engine !== 'claude' && engine !== 'fable' && engine !== 'haiku') return '';
  // No model named: the engine's own pin, else the default.
  return RUNNER_PROFILE_DEFS[engine]?.model || DEFAULT_CLAUDE_RUNNER_MODEL;
}

// The effort flag as argv, from the same profile table the runners use
// ("--effort high", "-c model_reasoning_effort=high"). Empty when the engine
// takes no effort or not that word.
function askEffortArgs(engine, effort) {
  const word = String(effort || '').trim().toLowerCase();
  const profile = RUNNER_PROFILE_DEFS[engine];
  if (!word || !profile || !profile.effortFlag || !(profile.efforts || []).includes(word)) return [];
  const parts = profile.effortFlag.split(/\s+/).filter(Boolean);
  const last = parts.pop();
  return last.endsWith('=') ? [...parts, `${last}${word}`] : [...parts, last, word];
}

function buildReadOnlyEngineInvocation(engineName, prompt, modelName = '', {
  timeoutMs = DEFAULT_ASK_TIMEOUT_MS,
  effort = '',
  context = '',
  service_tier: serviceTier,
  // noWeb: no WebSearch or WebFetch. Security reviews read code someone
  // else wrote, and a planted line could ask for a fetch that carries data.
  noWeb = false,
} = {}) {
  const engine = canonicalEngineName(engineName);
  const profile = RUNNER_PROFILE_DEFS[engine];
  if (!profile) throw new Error(`unknown engine "${engineName}"`);
  assertAskServiceTierSupported(engine, serviceTier);
  const model = resolveAskModel(engine, modelName);
  assertAskModelSupported(engine, model);
  const request = guardedPrompt(prompt);
  const effortArgs = askEffortArgs(engine, effort);

  if (engine === 'atris-fast' || engine === 'composer' || engine === 'mercury') {
    const lane = engine === 'mercury' ? '--mercury' : '--fast';
    return { engine, bin: profile.bin, args: [lane, '--cloud', '--print', request] };
  }
  if (engine === 'claude' || engine === 'fable' || engine === 'haiku') {
    const launchModel = model || profile.model || DEFAULT_CLAUDE_RUNNER_MODEL;
    // An engine ask job (context 'light' or 'full') reads back one json
    // result with its usage. A light start skips CLAUDE.md, hooks, plugins and
    // MCP servers: about a ninth of the input tokens on a small read
    // (measured 2026-11-15). Skipping hooks skips the spend guard's hook too.
    // Where that hook is installed, the launch asks the guard itself first
    // (spendCheck, in runAskProcess).
    const light = context === 'light';
    return {
      engine,
      bin: profile.bin,
      args: [
        '-p', request,
        '--model', launchModel,
        ...effortArgs,
        '--tools', noWeb ? 'Read,Glob,Grep' : 'Read,Glob,Grep,WebSearch,WebFetch',
        '--permission-mode', 'plan',
        '--no-session-persistence',
        ...(light ? ['--safe-mode'] : []),
        ...(context ? ['--output-format', 'json'] : []),
      ],
      ...(context ? { jsonResult: true } : {}),
      ...(light ? { spendCheck: { model: launchModel } } : {}),
    };
  }
  if (engine === 'codex') {
    return {
      engine,
      bin: profile.bin,
      args: ['exec', ...(model ? ['-m', model] : []), ...effortArgs, ...(serviceTier ? ['-c', `service_tier="${serviceTier}"`] : []), '--sandbox', 'read-only', '--ephemeral', '--skip-git-repo-check', '--ignore-user-config', '--ignore-rules', '--color', 'never', request],
    };
  }
  if (engine === 'cursor') {
    // Cursor pays roughly a minute of silent workspace setup in every
    // directory except the user's home, where the same ask answers in
    // seconds (measured 15+ runs, 2026-08-12). Asks are read-only, so
    // launch from home and skip the tax.
    return { engine, bin: profile.bin, cwd: os.homedir(), args: ['--trust', ...(model ? ['--model', model] : []), '-p', '--mode', 'ask', '--sandbox', 'enabled', request] };
  }
  if (engine === 'devin') {
    return { engine, bin: profile.bin, args: ['-p', request, ...(model ? ['--model', model] : []), '--permission-mode', 'auto', '--sandbox', '--respect-workspace-trust', 'false'] };
  }
  if (engine === 'grok') {
    return {
      engine,
      bin: profile.bin,
      args: ['--no-memory', '--no-subagents', '--permission-mode', 'plan', '--sandbox', 'read-only', ...(model ? ['--model', model] : []), ...effortArgs, '-p', request],
    };
  }
  if (engine === 'muse') {
    // --disable-write blocks file edits; the read-only preamble covers the
    // shell. Network stays on so a question can read atris memory.
    return {
      engine,
      bin: profile.bin,
      args: ['exec', '--sandbox-network', 'enabled', '--disable-write', ...(model ? ['--model', model] : []), request],
    };
  }
  if (engine === 'agy') {
    // Plan mode hangs headless: a one-line ask timed out at 60s and at 300s,
    // while edit mode answered in about 10s (measured 2026-11-11). So the ask
    // runs in edit mode from an empty folder made for it (scratchCwd), where
    // there is nothing real to edit; the prompt carries any repo context.
    // No skip-permissions: edits land only in that folder, and anything else
    // that would need a yes is refused instead of auto-approved.
    return {
      engine,
      bin: profile.bin,
      scratchCwd: true,
      args: [
        '--mode', 'accept-edits',
        '--sandbox',
        '--print-timeout', `${Math.max(1, Math.ceil(timeoutMs / 1000))}s`,
        '--model', model || DEFAULT_AGY_ASK_MODEL,
        ...effortArgs,
        '-p', request,
      ],
    };
  }
  if (engine === 'commandcode') {
    // Headless print mode blocks file edits and shell commands by default,
    // so plain -p is already read-only; no sandbox flags needed. Default is
    // no --model: the run rides this machine's configured Command Code
    // default, with an explicit ask --model still honored.
    return { engine, bin: profile.bin, args: ['-p', request, ...(model ? ['--model', model] : [])] };
  }
  if (engine === 'opencode') {
    // `run` with a message is headless print mode; the built-in plan agent
    // keeps the ask read-only (verified live 2026-08-21, ~7s per lookup).
    return { engine, bin: profile.bin, args: ['run', '--agent', 'plan', ...(model ? ['-m', model] : []), ...effortArgs, request] };
  }
  throw new Error(`engine ask has no read-only command for ${engine}`);
}

function appendCapped(chunks, chunk, state) {
  const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
  if (state.bytes >= MAX_ASK_OUTPUT_BYTES) {
    if (buffer.length) state.truncated = true;
    return;
  }
  const available = MAX_ASK_OUTPUT_BYTES - state.bytes;
  chunks.push(buffer.subarray(0, available));
  state.bytes += Math.min(buffer.length, available);
  if (buffer.length > available) state.truncated = true;
}

function cancelledAskResult(job, extra = {}) {
  return {
    ...job,
    ok: false,
    reason: 'cancelled',
    exit_code: extra.exit_code == null ? null : extra.exit_code,
    signal: extra.signal || 'SIGTERM',
    timed_out: false,
    cancelled: true,
    stdout: extra.stdout || '',
    stderr: extra.stderr || '',
    output_truncated: Boolean(extra.output_truncated),
    duration_ms: extra.duration_ms || 0,
  };
}

function normalizeAskResult(engine, result = {}) {
  const output = `${String(result.stdout || '')}\n${String(result.stderr || '')}`;
  if (engine === 'agy' && !result.cancelled && /timeout waiting for response/i.test(output)) {
    return { ...result, ok: false, reason: 'timeout', timed_out: true };
  }
  return result;
}

function osAccountName() {
  try {
    return String(os.userInfo().username || '').trim();
  } catch {
    return '';
  }
}

// Claude Code looks up macOS Keychain with process.env.USER, not whoami.
// Host apps sometimes pass a display name, so pin USER and LOGNAME to the OS account.
function buildAskSpawnEnv(sourceEnv = process.env) {
  const env = { ...sourceEnv };
  const username = osAccountName();
  if (!username) return env;
  env.USER = username;
  env.LOGNAME = username;
  return env;
}

// An empty folder made for one ask, for engines whose ask runs in edit mode
// (scratchCwd). The engine starts there instead of the repo, and the folder
// is removed when the ask ends. Returns null for every other engine.
function openAskScratch(invocation) {
  if (!invocation || !invocation.scratchCwd) return null;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `atris-ask-${invocation.engine || 'engine'}-`));
  return {
    cwd: dir,
    close() {
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
    },
  };
}

// The model that did the work, from claude's modelUsage: the one with the
// most output tokens when more than one ran.
function modelThatRan(modelUsage) {
  if (!modelUsage || typeof modelUsage !== 'object') return '';
  let best = '';
  let bestOut = -1;
  for (const [id, used] of Object.entries(modelUsage)) {
    const out = Number(used && used.outputTokens) || 0;
    if (out > bestOut) { best = id; bestOut = out; }
  }
  return best;
}

// Claude's --output-format json result: the answer text plus what it cost.
// Null when the output is not that shape. The caller then keeps it as text.
function readClaudeJsonResult(stdout) {
  let data;
  try { data = JSON.parse(String(stdout || '').trim()); } catch { return null; }
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
  if (typeof data.result !== 'string' && data.type !== 'result') return null;
  const count = (value) => (Number.isFinite(Number(value)) ? Number(value) : 0);
  const fields = {};
  if (data.usage && typeof data.usage === 'object') {
    const usage = {};
    for (const key of ['input_tokens', 'cache_creation_input_tokens', 'cache_read_input_tokens', 'output_tokens']) {
      usage[key] = count(data.usage[key]);
    }
    for (const extra of ['thinking_tokens', 'reasoning_tokens']) {
      if (data.usage[extra] !== undefined && Number.isFinite(Number(data.usage[extra]))) {
        usage[extra] = count(data.usage[extra]);
      }
    }
    fields.tokens_in = usage.input_tokens + usage.cache_creation_input_tokens + usage.cache_read_input_tokens;
    fields.tokens_out = usage.output_tokens;
    fields.usage = usage;
  }
  if (Number.isFinite(data.duration_api_ms)) fields.api_ms = data.duration_api_ms;
  if (typeof data.total_cost_usd === 'number' && Number.isFinite(data.total_cost_usd)) fields.cost_usd = data.total_cost_usd;
  const ran = modelThatRan(data.modelUsage);
  if (ran) fields.model_ran = ran;
  return {
    text: typeof data.result === 'string' ? data.result : '',
    isError: data.is_error === true,
    errorText: data.subtype ? `claude stopped: ${String(data.subtype).replace(/_/g, ' ')}` : 'claude reported an error',
    fields,
  };
}

function runAskProcess(invocation, {
  cwd = process.cwd(),
  timeoutMs = DEFAULT_ASK_TIMEOUT_MS,
  spawnProcess = spawn,
  killProcess = process.kill.bind(process),
  signal = null,
  onOutputChunk = null,
  env = null,
} = {}) {
  return new Promise((resolve) => {
    const startedAt = Date.now();
    let scratch = null;
    const stdoutChunks = [];
    const stderrChunks = [];
    const stdoutState = { bytes: 0, truncated: false };
    const stderrState = { bytes: 0, truncated: false };
    let child;
    let finished = false;
    let timedOut = false;
    let cancelled = false;
    let timeoutTimer;
    let hardStopTimer = null;
    let closeCode = null;
    let closeSignal = null;
    let onParentExit = null;

    const finish = (code, closeSignalValue, spawnError) => {
      if (finished) return;
      finished = true;
      if (scratch) scratch.close();
      clearTimeout(timeoutTimer);
      if (hardStopTimer) clearTimeout(hardStopTimer);
      if (onParentExit) process.removeListener('exit', onParentExit);
      if (signal && typeof signal.removeEventListener === 'function') signal.removeEventListener('abort', onAbort);
      let stdout = Buffer.concat(stdoutChunks).toString('utf8');
      let stderr = Buffer.concat(stderrChunks).toString('utf8');
      // A json result shows only its answer text; what it cost rides along.
      const parsed = invocation.jsonResult ? readClaudeJsonResult(stdout) : null;
      if (parsed) {
        stdout = parsed.text;
        if (parsed.isError && !stderr.trim()) stderr = parsed.text || parsed.errorText;
      }
      const engineError = Boolean(parsed && parsed.isError);
      const hasOutput = Boolean(stdout.trim() || stderr.trim());
      const ok = !cancelled && !timedOut && !spawnError && code === 0 && hasOutput && !engineError;
      let reason = 'ok';
      if (cancelled) reason = 'cancelled';
      else if (timedOut) reason = 'timeout';
      else if (spawnError) reason = spawnError.reason || 'spawn_error';
      else if (code !== 0) reason = `exit_${code == null ? 'unknown' : code}`;
      else if (engineError) reason = 'engine_error';
      else if (!hasOutput) reason = 'no_output';
      resolve({
        ...(parsed ? parsed.fields : {}),
        ok,
        reason,
        exit_code: Number.isInteger(code) ? code : null,
        signal: closeSignalValue || null,
        timed_out: timedOut && !cancelled,
        cancelled,
        stdout,
        stderr: spawnError ? `${stderr}${stderr ? '\n' : ''}${spawnError.message || spawnError}` : stderr,
        output_truncated: stdoutState.truncated || stderrState.truncated,
        duration_ms: Date.now() - startedAt,
      });
    };

    const stopOwnProcessGroup = (stopSignal) => {
      if (!child || !Number.isInteger(child.pid) || child.pid <= 0) return;
      try {
        if (process.platform === 'win32') child.kill(stopSignal);
        else killProcess(-child.pid, stopSignal);
      } catch {
        try { child.kill(stopSignal); } catch {}
      }
    };

    const requestStop = () => {
      stopOwnProcessGroup('SIGTERM');
      if (hardStopTimer) return;
      hardStopTimer = setTimeout(() => {
        hardStopTimer = null;
        stopOwnProcessGroup('SIGKILL');
        finish(closeCode, closeSignal || 'SIGTERM', null);
      }, ASK_STOP_GRACE_MS);
    };

    const onAbort = () => {
      cancelled = true;
      if (!child) {
        finish(null, 'SIGTERM', null);
        return;
      }
      requestStop();
    };

    if (signal) {
      if (signal.aborted) {
        cancelled = true;
        finish(null, 'SIGTERM', null);
        return;
      }
      if (typeof signal.addEventListener === 'function') signal.addEventListener('abort', onAbort, { once: true });
    }

    const spawnEnv = buildAskSpawnEnv(env || invocation.env || process.env);
    // A light claude start skips hooks, the spend guard's among them. Where
    // that hook is installed for the run's home, its own decision runs here
    // first instead, the same call the hook makes. No hook means no check,
    // as before.
    if (invocation.spendCheck && guardStatus(spawnEnv).installed) {
      const verdict = checkClaudeSpend({ model: invocation.spendCheck.model, job: 'claude spend guard', env: spawnEnv, checkKey: true });
      if (!verdict.ok) {
        const stopped = new Error(verdict.message);
        stopped.reason = 'spend_stopped';
        finish(null, null, stopped);
        return;
      }
    }

    try {
      scratch = openAskScratch(invocation);
      child = spawnProcess(invocation.bin, invocation.args, {
        cwd: scratch ? scratch.cwd : cwd,
        env: spawnEnv,
        detached: process.platform !== 'win32',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      finish(null, null, error);
      return;
    }

    // Exit handlers cannot wait for a grace period. Stop the owned group
    // synchronously so a detached engine cannot outlive its owner.
    onParentExit = () => stopOwnProcessGroup('SIGKILL');
    process.once('exit', onParentExit);

    if (child.stdout) child.stdout.on('data', (chunk) => {
      appendCapped(stdoutChunks, chunk, stdoutState);
      if (onOutputChunk) onOutputChunk(chunk, 'stdout');
    });
    if (child.stderr) child.stderr.on('data', (chunk) => {
      appendCapped(stderrChunks, chunk, stderrState);
      if (onOutputChunk) onOutputChunk(chunk, 'stderr');
    });
    child.once('error', (error) => finish(null, null, error));
    child.once('close', (code, closeSignalValue) => {
      closeCode = code;
      closeSignal = closeSignalValue;
      if (timedOut || cancelled) stopOwnProcessGroup('SIGKILL');
      finish(code, closeSignalValue, null);
    });
    timeoutTimer = setTimeout(() => {
      if (cancelled || finished) return;
      timedOut = true;
      requestStop();
    }, timeoutMs);
  });
}

async function runEngineAskJobs(jobs, {
  root = process.cwd(),
  concurrency = DEFAULT_ASK_CONCURRENCY,
  timeoutMs = DEFAULT_ASK_TIMEOUT_MS,
  executeAskJob = null,
  signal = null,
  onOutputChunk = null,
} = {}) {
  const answers = new Array(jobs.length);
  let nextIndex = 0;
  const launch = executeAskJob || (async (job) => {
    const invocation = buildReadOnlyEngineInvocation(job.engine, job.prompt, job.model, { timeoutMs, effort: job.effort || '', context: job.context || '', service_tier: job.service_tier, noWeb: job.no_web === true });
    return runAskProcess(invocation, { cwd: invocation.cwd || root, timeoutMs, signal, onOutputChunk });
  });
  // Machine memory and load at both ends, like a dispatch, so a killed ask
  // still says whether the machine was short on memory. This wraps a
  // caller's own launcher too (link, the dispatch scout); one that throws
  // still gets its end line before the error passes on.
  const execute = async (job, context) => {
    const resource = { engine: canonicalEngineName(job.engine) || job.engine, task: `ask ${job.label || job.engine}`, run_id: crypto.randomUUID() };
    recordEngineResource(root, { phase: 'start', ...resource });
    const startedAt = Date.now();
    const writeEnd = (ran, error = '') => recordEngineResource(root, {
      phase: 'end',
      ...resource,
      signal: ran.signal || null,
      timed_out: ran.timed_out,
      error,
      duration_ms: Number.isFinite(ran.duration_ms) ? ran.duration_ms : Date.now() - startedAt,
    });
    let result;
    try {
      result = await launch(job, context);
    } catch (error) {
      writeEnd({}, String(error && error.message || error).slice(-2000));
      throw error;
    }
    // A SIGKILL's cause goes on the answer so the failure line can name it.
    const end = writeEnd(result || {});
    return end && end.cause && !(result && result.timed_out) ? { ...result, kill_cause: end.cause } : result;
  };
  const workerCount = Math.min(concurrency, jobs.length);

  async function work() {
    while (true) {
      const index = nextIndex;
      nextIndex += 1;
      if (index >= jobs.length) return;
      const job = jobs[index];
      if (signal && signal.aborted) {
        answers[index] = cancelledAskResult(job);
        continue;
      }
      try {
        assertAskModelSupported(job.engine, job.model);
        const result = await execute(job, { root, timeoutMs, index, signal, onOutputChunk });
        answers[index] = { ...job, ...normalizeAskResult(job.engine, result) };
      } catch (error) {
        answers[index] = {
          ...job,
          ok: false,
          reason: error && error.reason ? error.reason : 'runner_error',
          exit_code: null,
          signal: null,
          timed_out: false,
          cancelled: false,
          stdout: '',
          stderr: String(error && error.message ? error.message : error),
          output_truncated: false,
          duration_ms: 0,
        };
      }
    }
  }

  await Promise.all(Array.from({ length: workerCount }, () => work()));
  return answers;
}

function answerStatus(answer) {
  return engineTerminalStatus(answer);
}

function recordEngineAskHealth(answers, root) {
  for (const answer of answers) {
    const status = answer.ok
      ? 'ready'
      : engineFailureHealthStatus({ ...answer, status: 'errored' });
    if (status) setEngineHealth(answer.engine, status, root);
  }
}

// One run-record line per answer, job "ask": the worker as it ran, its
// seconds, how it ended, and tokens when printed. A cancelled ask is the
// operator's stop, not the engine's result, so it writes nothing.
function recordEngineAskRuns(answers, root, { timeoutMs = 0, startedAt = '' } = {}) {
  let appendRosterRun;
  let parseRunUsage;
  let engineRunsView;
  try {
    ({ appendRosterRun, parseRunUsage } = require('./roster-runs'));
    ({ engineRunsView } = require('./roster-models'));
  } catch {
    return;
  }
  const maxSeconds = Math.round(Number(timeoutMs) / 1000) || 0;
  for (const answer of answers) {
    if (!answer || answer.cancelled || answer.reason === 'cancelled') continue;
    let outcome = 'landed';
    let detail = '';
    if (answer.timed_out || answer.reason === 'timeout') {
      outcome = 'stalled';
      detail = maxSeconds >= 60 ? `stalled at ${Math.round(maxSeconds / 60)} min` : `stalled at ${maxSeconds}s`;
    } else if (!answer.ok) {
      const credit = engineFailureHealthStatus({ ...answer, status: 'errored' }) === 'credit_out';
      outcome = credit ? 'credit out' : 'failed';
      detail = credit ? 'the engine hit its usage limit' : compactFailure(answer);
    }
    try {
      appendRosterRun(root, {
        at: startedAt || new Date(Date.now() - (Number(answer.duration_ms) || 0)).toISOString(),
        job: 'ask',
        engine: answer.engine,
        model: answer.model || engineRunsView(answer.engine).model || '',
        ...(answer.effort ? { effort: answer.effort } : {}),
        ...(maxSeconds ? { max_seconds: maxSeconds } : {}),
        seconds: Math.max(0, (Number(answer.duration_ms) || 0) / 1000),
        outcome,
        ...(detail ? { detail } : {}),
        ...(answer.label ? { task: answer.label } : {}),
        source: 'ask',
        ...parseRunUsage({ usage: answer.usage || null, cost_usd: answer.cost_usd == null ? null : answer.cost_usd, stdout: answer.stdout, stderr: answer.stderr }),
      });
    } catch { /* best effort */ }
  }
}

function engineAskReceipt(answers, { concurrency, timeoutMs, at = new Date().toISOString() }) {
  const receiptAnswers = answers.map((answer) => ({ ...answer, status: answerStatus(answer) }));
  const answered = receiptAnswers.filter((answer) => answer.status === 'answered').length;
  const failed = receiptAnswers.filter((answer) => answer.status === 'failed').length;
  const timedOut = receiptAnswers.filter((answer) => answer.status === 'timed out').length;
  const cancelled = receiptAnswers.filter((answer) => answer.status === 'cancelled').length;
  return {
    schema: 'atris.engine_ask_receipt.v1',
    at,
    read_only: true,
    limits: {
      jobs: answers.length,
      max_jobs: MAX_ASK_JOBS,
      max_prompt_bytes: MAX_ASK_PROMPT_BYTES,
      max_total_prompt_bytes: MAX_ASK_TOTAL_PROMPT_BYTES,
      concurrency,
      max_concurrency: MAX_ASK_CONCURRENCY,
      timeout_ms: timeoutMs,
    },
    summary: { answered, failed, timed_out: timedOut, cancelled },
    answers: receiptAnswers,
  };
}

function processGroupId(pid = process.pid) {
  if (process.platform === 'win32') return null;
  const result = spawnSync('ps', ['-o', 'pgid=', '-p', String(pid)], { encoding: 'utf8' });
  if (result.status !== 0) return null;
  const pgid = Number(String(result.stdout || '').trim());
  return Number.isInteger(pgid) && pgid > 0 ? pgid : null;
}

function atomicWriteEngineAskReceipt(receiptPath, receipt) {
  const tmpPath = path.join(path.dirname(receiptPath), `.${path.basename(receiptPath)}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`);
  try {
    fs.writeFileSync(tmpPath, `${JSON.stringify(receipt, null, 2)}\n`);
    fs.renameSync(tmpPath, receiptPath);
  } finally {
    try { fs.unlinkSync(tmpPath); } catch {}
  }
  return receiptPath;
}

function createEngineAskReceipt(root, receipt) {
  const runsDir = path.join(root, 'atris', 'runs');
  fs.mkdirSync(runsDir, { recursive: true });
  const stamp = receipt.started_at.replace(/[-:.TZ]/g, '');
  const suffix = crypto.randomBytes(4).toString('hex');
  const receiptPath = path.join(runsDir, `engine-ask-${stamp}-${process.pid}-${suffix}.json`);
  return atomicWriteEngineAskReceipt(receiptPath, receipt);
}

// Whether the model that ran is the one asked for. A bare alias (opus,
// haiku) matches any id that names it; a dated id matches its plain id.
function sameAskModel(asked, ran) {
  const plain = (id) => String(id || '').trim().toLowerCase().replace(/\[1m\]$/, '').replace(/-\d{8}$/, '');
  const a = plain(asked);
  const r = plain(ran);
  if (!a || !r || a === r) return true;
  return !a.includes('-') && r.includes(a);
}

// One line on what a json answer cost, plus one more when another model ran.
function askUsageLines(answer) {
  const lines = [];
  if (Number.isFinite(answer.tokens_in)) {
    const parts = [`${answer.tokens_in.toLocaleString('en-US')} tokens in`, `${(answer.tokens_out || 0).toLocaleString('en-US')} out`];
    if (Number.isFinite(answer.api_ms)) parts.push(`${(answer.api_ms / 1000).toFixed(1)}s api time`);
    if (answer.effort) parts.push(`effort ${answer.effort}`);
    if (answer.model_ran) parts.push(`ran ${answer.model_ran}`);
    lines.push(`used: ${parts.join(', ')}`);
  }
  if (answer.model_ran && answer.model && !sameAskModel(answer.model, answer.model_ran)) {
    lines.push(`note: asked for ${answer.model} but ${answer.model_ran} ran`);
  }
  return lines;
}

function compactFailure(answer) {
  if (answer.reason === 'cancelled' || answer.cancelled) return 'cancelled';
  if (answer.reason === 'timeout') return `timed out after ${Math.round(answer.duration_ms / 1000)}s`;
  if (answer.kill_cause) return `stopped by ${answer.signal || 'SIGKILL'}; ${answer.kill_cause}`;
  const detail = String(answer.stderr || '').trim().split(/\r?\n/).find(Boolean);
  return detail || String(answer.reason || 'failed').replace(/_/g, ' ');
}

async function runEngineAskCommand(args, root = process.cwd(), deps = {}) {
  let parsed;
  try {
    parsed = parseEngineAskArgs(args, { root, readFile: deps.readFile || fs.readFileSync });
  } catch (error) {
    console.error(`engine ask: ${error.message}`);
    return 2;
  }
  if (parsed.help) {
    console.log(askUsage());
    return 0;
  }

  const abort = deps.abortController || new AbortController();
  const startedAt = deps.now ? deps.now().toISOString() : new Date().toISOString();
  const engines = [...new Set(parsed.jobs.map((job) => job.engine))];
  const runningReceipt = {
    schema: 'atris.engine_ask_receipt.v1',
    status: 'running',
    pid: process.pid,
    pgid: processGroupId(),
    engine: engines.length === 1 ? engines[0] : 'multiple',
    engines,
    started_at: startedAt,
    at: startedAt,
    read_only: true,
    timeout_ms: parsed.timeoutMs,
  };
  const receiptPath = (deps.createReceipt || createEngineAskReceipt)(root, runningReceipt);
  const relativeReceiptPath = path.relative(root, receiptPath) || receiptPath;
  const liveLogPath = (deps.createLiveLog || createEngineLiveLog)(receiptPath);
  runningReceipt.live_log = path.relative(root, liveLogPath) || liveLogPath;
  (deps.updateReceipt || atomicWriteEngineAskReceipt)(receiptPath, runningReceipt);
  if (!parsed.json) {
    console.log(`engine ask started: ${relativeReceiptPath}`);
    console.log(`watch: atris engine watch ${path.basename(receiptPath, '.json')}`);
  }
  const appendLiveLog = deps.appendLiveLog
    || ((filePath, chunk) => appendEngineLiveLogChunk(filePath, chunk));
  let interruptedSignal = '';
  let finalized = false;
  const writeFinal = (receipt) => {
    (deps.updateReceipt || atomicWriteEngineAskReceipt)(receiptPath, receipt);
    finalized = true;
  };
  const signalHandlers = deps.abortController ? [] : ['SIGINT', 'SIGTERM', 'SIGHUP'].map((signalName) => {
    const handler = () => {
      interruptedSignal = interruptedSignal || signalName;
      abort.abort();
    };
    process.once(signalName, handler);
    return [signalName, handler];
  });
  const onExit = () => {
    if (finalized) return;
    try {
      writeFinal({
        ...runningReceipt,
        status: interruptedSignal ? 'cancelled' : 'failed',
        signal: interruptedSignal || null,
        finished_at: new Date().toISOString(),
        error: interruptedSignal ? 'engine ask interrupted' : 'engine ask exited before completion',
      });
    } catch {}
  };
  process.once('exit', onExit);

  try {
    const answers = await runEngineAskJobs(parsed.jobs, {
      root,
      concurrency: parsed.concurrency,
      timeoutMs: parsed.timeoutMs,
      executeAskJob: deps.executeAskJob,
      signal: abort.signal,
      onOutputChunk: (chunk, stream) => appendLiveLog(liveLogPath, chunk, stream),
    });
    recordEngineAskHealth(answers, root);
    recordEngineAskRuns(answers, root, { timeoutMs: parsed.timeoutMs, startedAt });
    const receipt = engineAskReceipt(answers, {
      concurrency: parsed.concurrency,
      timeoutMs: parsed.timeoutMs,
      at: startedAt,
    });
    let status = 'completed';
    if (interruptedSignal || receipt.summary.cancelled) status = 'cancelled';
    else if (receipt.summary.timed_out) status = 'timed_out';
    else if (receipt.summary.failed) status = 'failed';
    writeFinal({
      ...receipt,
      status,
      pid: runningReceipt.pid,
      pgid: runningReceipt.pgid,
      engine: runningReceipt.engine,
      engines,
      started_at: startedAt,
      finished_at: new Date().toISOString(),
      signal: interruptedSignal || null,
      live_log: runningReceipt.live_log,
    });

    if (parsed.json) {
      console.log(JSON.stringify({ ...receipt, status, receipt_path: relativeReceiptPath, live_log: runningReceipt.live_log }, null, 2));
    } else {
      for (const answer of answers) {
        console.log(`\n${answer.label} (${answer.engine})`);
        const output = String(answer.stdout || '').trim() || String(answer.stderr || '').trim();
        if (answer.ok) console.log(output);
        else console.log(`failed: ${compactFailure(answer)}`);
        for (const line of askUsageLines(answer)) console.log(line);
      }
      console.log('\nsummary:');
      for (const answer of answers) console.log(`  ${answer.label} (${answer.engine}): ${answerStatus(answer)}`);
      console.log(`\nreceipt: ${relativeReceiptPath}\n`);
    }
    return receipt.summary.failed || receipt.summary.timed_out || receipt.summary.cancelled ? 1 : 0;
  } catch (error) {
    writeFinal({
      ...runningReceipt,
      status: interruptedSignal ? 'cancelled' : 'failed',
      signal: interruptedSignal || null,
      finished_at: new Date().toISOString(),
      error: String(error && error.message ? error.message : error),
    });
    throw error;
  } finally {
    for (const [signalName, handler] of signalHandlers) process.removeListener(signalName, handler);
    process.removeListener('exit', onExit);
  }
}

module.exports = {
  MAX_ASK_CONCURRENCY,
  askRosterPin,
  MAX_ASK_JOBS,
  MAX_ASK_PROMPT_BYTES,
  normalizeAskJob,
  normalizeAskResult,
  parseEngineAskArgs,
  buildReadOnlyEngineInvocation,
  openAskScratch,
  buildAskSpawnEnv,
  runAskProcess,
  modelThatRan,
  atomicWriteEngineAskReceipt,
  sameAskModel,
  runEngineAskJobs,
  runEngineAskCommand,
};
