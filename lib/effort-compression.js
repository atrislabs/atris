'use strict';

/**
 * Effort compression engine for CLI tasks, missions, and campaigns.
 *
 * Mirrors backend/services/effort_compression_service.py:
 * - easy: one fast agent, one shot, zero swarm overhead.
 * - medium: one agent with a proven recipe plus a verification check.
 * - hard: deeper thinking time, decomposition, or a multi-agent swarm.
 *
 * Difficulty is optional at creation time; when omitted it is inferred from
 * scope and risk, and recurring families compress downward only after
 * consecutive verified first-pass wins (any unverified episode in between
 * resets the streak) while escalating immediately on failure.
 */

const DIFFICULTY_LEVELS = Object.freeze(['easy', 'medium', 'hard']);
const DEFAULT_DOWNGRADE_STREAK = 3;
const DRIFT_TOOL_CALL_MULTIPLIER = 2.0;
const REPEATED_DRIFT_ESCALATION_COUNT = 2;

const EFFORT_PROFILES = Object.freeze({
  easy: Object.freeze({
    lane: 'fast',
    swarm_mode: 'single_fast',
    recommended_agents: 1,
    guidance: 'One fast agent, one shot, no swarm overhead.',
  }),
  medium: Object.freeze({
    lane: 'pro',
    swarm_mode: 'single_with_verify',
    recommended_agents: 1,
    guidance: 'One agent with a proven recipe plus a verification check.',
  }),
  hard: Object.freeze({
    lane: 'max',
    swarm_mode: 'swarm_or_deep_plan',
    recommended_agents: 3,
    guidance: 'Deeper thinking time, decomposition, or a multi-agent swarm.',
  }),
});

const EASY_HINTS = [
  'typo',
  'quick edit',
  'rename',
  'copy tweak',
  'update text',
  'fix wording',
  'small tweak',
  'lookup',
  'check status',
  'summarize',
];

const HARD_HINTS = [
  'architect',
  'architecture',
  'migration',
  'billing',
  'payment',
  'security',
  'auth',
  'release',
  'deploy',
  'campaign',
  'strategy',
  'redesign',
  'brainstorm',
  'from scratch',
];

// Text evidence only; lists, numbers and objects read as blank (as in Python).
// Only ASCII whitespace is trimmed, identically in JS and Python
// (JS trim and Python strip disagree on characters like U+FEFF).
const stripWs = (t) => t.replace(/^[ \t\n\r\f\v]+|[ \t\n\r\f\v]+$/g, '');
const textOf = (v) => (typeof v === 'string' ? stripWs(v) : '');
const TEXT_FIELDS = ['status', 'owner_verdict', 'rating'];

function normalizeDifficultyLabel(value) {
  const text = textOf(value).toLowerCase();
  if (DIFFICULTY_LEVELS.includes(text)) return text;
  const aliases = {
    simple: 'easy',
    fast: 'easy',
    quick: 'easy',
    moderate: 'medium',
    normal: 'medium',
    complex: 'hard',
    deep: 'hard',
    swarm: 'hard',
  };
  return aliases[text] || null;
}

function inferStartingDifficulty({
  title = '',
  description = '',
  explicitLabel = null,
  needsApproval = false,
} = {}) {
  const explicit = normalizeDifficultyLabel(explicitLabel);
  if (explicit) return { difficulty: explicit, source: 'explicit' };
  if (needsApproval) return { difficulty: 'hard', source: 'inferred' };
  const text = `${title} ${description}`.trim().toLowerCase();
  if (HARD_HINTS.some((hint) => text.includes(hint))) {
    return { difficulty: 'hard', source: 'inferred' };
  }
  if (EASY_HINTS.some((hint) => text.includes(hint))) {
    return { difficulty: 'easy', source: 'inferred' };
  }
  return { difficulty: 'medium', source: 'inferred' };
}

function buildEffortGuidance(difficulty, { source = 'inferred', compressedSteps = 0, startingDifficulty = null } = {}) {
  const normalized = normalizeDifficultyLabel(difficulty) || 'medium';
  const profile = EFFORT_PROFILES[normalized];
  const start = normalizeDifficultyLabel(startingDifficulty) || normalized;
  const compressionReward = compressedSteps > 0
    ? `Compressed from ${start} to ${normalized} through proven context, recipe, and checks.`
    : null;
  return {
    difficulty: normalized,
    starting_difficulty: start,
    starting_source: source,
    lane: profile.lane,
    swarm_mode: profile.swarm_mode,
    recommended_agents: profile.recommended_agents,
    guidance: profile.guidance,
    compressed_steps: compressedSteps,
    compression_reward: compressionReward,
  };
}

// Evidence contract, mirrored exactly by backend/services/episode_evidence.py
// and effort_compression_service.py in atrisos-backend:
// - booleans are true only for true, 1 or a known yes word; unknown never passes;
// - counts are non-negative whole numbers (int, integral float, or a plain
//   decimal string like "2" or "2.0", parsed exactly from the text), at
//   most 2^53-1; anything else is malformed;
// - tools_used must be a list of non-blank strings;
// - every source's reported check counts must match the checks it describes;
// - recorder outcomes without evidence_version >= 2 are legacy and unverified;
// - a failure in any source (row, outcome, each mission_outcome reward signal,
//   owner feedback) fails the episode;
// - pass evidence comes from the latest outcome source and its reported check
//   counts must match its checks list exactly, else the episode is unverified.
const TRUE_WORDS = new Set(['true', '1', 'yes', 'y', 'pass', 'passed', 'ok']);
const FALSE_WORDS = new Set(['false', '0', 'no', 'n', 'fail', 'failed', 'error']);
const FAILING_STATUSES = new Set(['failed', 'error', 'errored', 'stopped', 'budget_stopped', 'cancelled', 'canceled']);
const COUNT_FIELDS = ['attempts', 'checks_total', 'checks_passed', 'tool_calls'];
const MALFORMED = -1;
const COUNT_TEXT = /^([0-9]+)(\.0+)?$/;
// Recorder evidence version. Outcomes written before version 2 turned the
// string "false" into a pass, so they cannot prove a pass.
const EVIDENCE_VERSION = 2;

function parseBool(value) {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (value === 1) return true;
    if (value === 0) return false;
    return null;
  }
  if (typeof value === 'string') {
    const text = stripWs(value).toLowerCase();
    if (TRUE_WORDS.has(text)) return true;
    if (FALSE_WORDS.has(text)) return false;
  }
  return null;
}

/** Returns the count, null when absent, or MALFORMED when present but bad. */
function parseCount(value) {
  if (value === undefined || value === null) return null;
  if (typeof value === 'boolean') return MALFORMED;
  let num = value;
  if (typeof value === 'string') {
    const text = stripWs(value);
    const match = COUNT_TEXT.exec(text);
    if (!match) return MALFORMED;
    // Exact text parse: "1.00000000000000001" is a fraction, not 1.
    // Length check first so huge digit strings are rejected, matching Python.
    const digits = match[1].replace(/^0+/, '') || '0';
    if (digits.length > String(Number.MAX_SAFE_INTEGER).length) return MALFORMED;
    num = Number(digits);
  }
  if (typeof num !== 'number' || !Number.isSafeInteger(num)) return MALFORMED;
  return num >= 0 ? num : MALFORMED;
}

const isCount = (n) => n !== null && n !== MALFORMED;
const has = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);
const isObj = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);

function normalizeVerdict(value) {
  const text = textOf(value).toLowerCase();
  if (['good', 'accepted', 'approved'].includes(text)) return 'good';
  if (['bad', 'rejected', 'needs_work'].includes(text)) return 'bad';
  return null;
}

function normalizeChecks(raw) {
  if (!Array.isArray(raw)) return [];
  const checks = [];
  for (let idx = 0; idx < raw.length; idx += 1) {
    const item = raw[idx];
    if (!isObj(item)) continue;
    const name = textOf(item.name);
    const passed = parseBool(item.passed) === true;
    if (name) {
      checks.push({ name, passed });
    } else if (has(item, 'passed') && !passed) {
      checks.push({ name: `unnamed_check_${idx + 1}`, passed: false });
    }
  }
  return checks;
}

function outcomeSources(ep) {
  const sources = [];
  if (isObj(ep.outcome)) sources.push(ep.outcome);
  for (const item of Array.isArray(ep.reward_signals) ? ep.reward_signals : []) {
    if (isObj(item) && item.type === 'mission_outcome') sources.push(item);
  }
  return sources;
}

function findFailure(ep, sources) {
  for (const source of [ep, ...sources]) {
    const status = textOf(source.status).toLowerCase();
    if (FAILING_STATUSES.has(status)) return `terminal status ${status}`;
    if (parseBool(source.goal_hit) === false) return 'goal not hit';
    if (normalizeChecks(source.checks).some((c) => !c.passed)) return 'verification checks failed';
    const total = parseCount(source.checks_total);
    const passed = parseCount(source.checks_passed);
    if (isCount(total) && isCount(passed) && passed < total) return 'verification checks failed';
    const attempts = parseCount(source.attempts);
    if (isCount(attempts) && attempts > 1) return `required ${attempts} attempts`;
  }
  const verdicts = [ep.owner_verdict, ep.rating, ...sources.map((s) => s.owner_verdict)];
  for (const item of Array.isArray(ep.reward_signals) ? ep.reward_signals : []) {
    if (isObj(item) && item.type === 'owner_feedback') verdicts.push(item.rating);
  }
  if (verdicts.some((v) => normalizeVerdict(v) === 'bad')) return 'owner rejected outcome';
  return null;
}

function findEvidenceError(ep, sources, primary, checks) {
  if (ep.reward_signals !== undefined && ep.reward_signals !== null && !Array.isArray(ep.reward_signals)) {
    return 'malformed reward_signals';
  }
  const signalList = Array.isArray(ep.reward_signals) ? ep.reward_signals : [];
  if (signalList.some((item) => !isObj(item) || typeof item.type !== 'string')) return 'malformed reward_signals';
  if (ep.outcome !== undefined && ep.outcome !== null && !isObj(ep.outcome)) return 'malformed outcome';
  const feedback = signalList.filter((item) => isObj(item) && item.type === 'owner_feedback');
  for (const source of [ep, ...sources, ...feedback]) {
    for (const field of TEXT_FIELDS) {
      if (source[field] !== undefined && source[field] !== null && typeof source[field] !== 'string') {
        return `malformed ${field}`;
      }
    }
  }
  for (const source of [ep, ...sources]) {
    for (const field of COUNT_FIELDS) {
      if (parseCount(source[field]) === MALFORMED) return `malformed ${field}`;
    }
  }
  if (has(ep, 'tools_used') && ep.tools_used !== null && ep.tools_used !== undefined && (
    !Array.isArray(ep.tools_used)
    || ep.tools_used.some((t) => typeof t !== 'string' || !stripWs(t))
  )) return 'malformed tools_used';
  for (const source of sources) {
    const counts = source.tool_counts;
    if (counts !== undefined && counts !== null && (
      !isObj(counts)
      || Object.entries(counts).some(([name, value]) => !stripWs(name) || !isCount(parseCount(value)))
    )) return 'malformed tool_counts';
  }
  // Every source that reports check counts must agree with the checks it
  // describes: its own list when it has one, otherwise the primary list.
  for (const source of [ep, ...sources]) {
    const listed = has(source, 'checks') ? normalizeChecks(source.checks) : checks;
    const total = parseCount(source.checks_total);
    const passed = parseCount(source.checks_passed);
    if (total !== null && total !== listed.length) return 'inconsistent check counts';
    if (passed !== null && passed !== listed.filter((c) => c.passed).length) return 'inconsistent check counts';
  }
  for (const source of [ep, ...sources]) {
    // Recorder outcomes must carry the current version wherever they sit,
    // including the top level of the episode itself; a
    // CLI-native outcome without a version is fine, but one that declares an
    // old version is legacy too.
    const recorderShape = source.type === 'mission_outcome';
    if (recorderShape || (source.evidence_version !== undefined && source.evidence_version !== null)) {
      const version = parseCount(source.evidence_version);
      if (!isCount(version) || version < EVIDENCE_VERSION) return 'legacy evidence unverified';
    }
  }
  return null;
}

function lastOwnerFeedback(ep) {
  const signals = Array.isArray(ep.reward_signals) ? ep.reward_signals : [];
  for (let i = signals.length - 1; i >= 0; i -= 1) {
    if (isObj(signals[i]) && signals[i].type === 'owner_feedback') return signals[i];
  }
  return {};
}

function normalizeEpisode(row = {}) {
  const ep = isObj(row) ? row : {};
  const sources = outcomeSources(ep);
  const primary = sources.length ? sources[sources.length - 1] : {};

  const checks = normalizeChecks(has(primary, 'checks') ? primary.checks : ep.checks);

  // Recipe evidence is tools that actually ran: with tool_counts, only names
  // whose count is above zero; otherwise the tools_used list.
  let toolsRaw;
  if (isObj(primary.tool_counts)) {
    toolsRaw = Object.entries(primary.tool_counts)
      .filter(([, value]) => parseCount(value) > 0)
      .map(([name]) => name)
      .sort();
  } else {
    toolsRaw = Array.isArray(ep.tools_used) ? ep.tools_used : [];
  }
  let toolsUsed = toolsRaw.filter((t) => typeof t === 'string').map(stripWs).filter(Boolean);

  let toolCalls = toolsUsed.length;
  for (const candidate of [primary.tool_calls, ep.tool_calls, ep.action_count]) {
    const parsed = parseCount(candidate);
    if (parsed !== null) {
      toolCalls = Math.max(0, parsed);
      break;
    }
  }

  if (toolCalls === 0) toolsUsed = []; // zero recorded calls means no tool ran
  let attempts = 1;
  for (const source of [ep, ...sources]) {
    const parsed = parseCount(source.attempts);
    if (isCount(parsed)) attempts = Math.max(attempts, parsed);
  }

  const failure = findFailure(ep, sources);
  let ownerVerdict = normalizeVerdict(
    primary.owner_verdict || lastOwnerFeedback(ep).rating || ep.owner_verdict || ep.rating,
  );
  if (failure === 'owner rejected outcome') ownerVerdict = 'bad';

  let status = (textOf(primary.status) || textOf(ep.status)).toLowerCase();
  const goalHit = parseBool(has(primary, 'goal_hit') ? primary.goal_hit : ep.goal_hit);
  if (!status && goalHit === true) status = 'completed';

  return {
    episode_id: textOf(ep.episode_id) || textOf(ep.id),
    task_family: (textOf(ep.task_family) || textOf(ep.task_type)).toLowerCase(),
    status,
    owner_verdict: ownerVerdict,
    checks,
    checks_total: checks.length,
    checks_passed: checks.filter((c) => c.passed).length,
    tools_used: toolsUsed,
    tool_calls: toolCalls,
    attempts,
    recipe_summary: textOf(ep.result_summary) || textOf(ep.what_worked),
    completed_at: textOf(ep.completed_at) || textOf(ep.created_at),
    failure,
    evidence_error: findEvidenceError(ep, sources, primary, checks),
  };
}

function classifyEpisode(ep = {}) {
  if (ep.failure) return { kind: 'verified_fail', reason: ep.failure };
  if (ep.evidence_error) return { kind: 'unverified', reason: ep.evidence_error };
  if (ep.status !== 'completed') return { kind: 'unverified', reason: 'missing completed status' };
  if (ep.owner_verdict !== 'good') return { kind: 'unverified', reason: 'missing owner acceptance' };
  if (ep.checks_total <= 0) return { kind: 'unverified', reason: 'missing verification checks' };
  if (!ep.tools_used.length && !ep.recipe_summary) {
    return { kind: 'unverified', reason: 'missing reusable recipe evidence' };
  }
  return { kind: 'verified_pass', reason: 'accepted first-pass completion with passing checks' };
}

/** Classify one raw episode row under the shared evidence contract. */
function classifyEpisodeRow(row) {
  return classifyEpisode(normalizeEpisode(row));
}

function median(values) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}

// Code-point order, matching Python's tuple sort (localeCompare differs).
const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const DEDUPE_RANK = { verified_pass: 0, unverified: 1, verified_fail: 2 };

function deduplicateEpisodes(episodes) {
  const selected = new Map();
  for (const ep of episodes) {
    const key = ep.episode_id
      ? `id:${ep.episode_id}`
      : `sig:${JSON.stringify([
        ep.task_family,
        ep.completed_at,
        ep.status,
        ep.owner_verdict,
        ep.checks.map((c) => [c.name, Boolean(c.passed)]),
        ep.checks_passed,
        ep.checks_total,
        ep.tools_used,
        ep.tool_calls,
        ep.attempts,
        ep.recipe_summary,
      ])}`;

    const existing = selected.get(key);
    if (!existing) {
      selected.set(key, ep);
      continue;
    }

    // Fail closed: verified_fail beats unverified beats verified_pass; within
    // the same class the later completed_at wins.
    const existingRank = DEDUPE_RANK[classifyEpisode(existing).kind];
    const candidateRank = DEDUPE_RANK[classifyEpisode(ep).kind];
    if (candidateRank > existingRank) {
      selected.set(key, ep);
    } else if (candidateRank === existingRank && ep.completed_at > existing.completed_at) {
      selected.set(key, ep);
    }
  }

  const deduped = Array.from(selected.values()).sort((a, b) => (
    cmp(a.completed_at, b.completed_at) || cmp(a.episode_id, b.episode_id)
  ));
  return { deduped, duplicatesSkipped: episodes.length - deduped.length };
}

function extractProvenRecipe(verifiedPasses) {
  if (!verifiedPasses.length) return null;
  const latest = verifiedPasses[verifiedPasses.length - 1];
  const toolFreq = new Map();
  const checkNames = [];
  const seenChecks = new Set();

  for (const ep of verifiedPasses) {
    for (const tool of ep.tools_used) {
      toolFreq.set(tool, (toolFreq.get(tool) || 0) + 1);
    }
    for (const check of ep.checks) {
      if (check.passed && !seenChecks.has(check.name)) {
        seenChecks.add(check.name);
        checkNames.push(check.name);
      }
    }
  }

  const recommendedTools = Array.from(toolFreq.entries())
    .sort((a, b) => (b[1] - a[1]) || a[0].localeCompare(b[0]))
    .map(([tool]) => tool);
  const toolCallsList = verifiedPasses.map((ep) => ep.tool_calls).filter((n) => n > 0);

  return {
    recommended_tools: recommendedTools,
    required_checks: checkNames,
    recipe_summary: latest.recipe_summary,
    source_episode_ids: verifiedPasses.slice(-3).map((ep) => ep.episode_id).filter(Boolean),
    baseline_tool_calls: toolCallsList.length ? median(toolCallsList) : 0,
  };
}

function evaluateFamilyEffort(episodes = [], {
  taskFamily = '',
  startingDifficulty = 'medium',
  downgradeStreak = DEFAULT_DOWNGRADE_STREAK,
} = {}) {
  const start = normalizeDifficultyLabel(startingDifficulty);
  if (!start) throw new Error(`Invalid startingDifficulty: ${startingDifficulty}`);
  if (!Number.isInteger(downgradeStreak) || downgradeStreak < 1) {
    throw new Error('downgradeStreak must be >= 1');
  }
  const target = String(taskFamily || '').trim().toLowerCase();
  let filtered = [];
  let duplicatesSkipped = 0;
  if (target) {
    const familyEpisodes = episodes
      .map((row) => normalizeEpisode(row))
      .filter((ep) => ep.task_family === target);
    const dedup = deduplicateEpisodes(familyEpisodes);
    filtered = dedup.deduped;
    duplicatesSkipped = dedup.duplicatesSkipped;
  }

  let current = start;
  let streak = 0;
  let consecutiveDrift = 0;
  const verifiedPasses = [];
  let verifiedFails = 0;
  let unverified = 0;
  let driftEvents = 0;
  const transitions = [];

  for (const ep of filtered) {
    const { kind, reason } = classifyEpisode(ep);
    if (kind === 'unverified') {
      // Consecutive means consecutive: an unverifiable episode resets the
      // downgrade streak (it never escalates by itself).
      unverified += 1;
      streak = 0;
      continue;
    }
    if (kind === 'verified_fail') {
      verifiedFails += 1;
      streak = 0;
      consecutiveDrift = 0;
      const idx = DIFFICULTY_LEVELS.indexOf(current);
      const next = DIFFICULTY_LEVELS[Math.min(DIFFICULTY_LEVELS.length - 1, idx + 1)];
      if (next !== current) {
        transitions.push({ episode_id: ep.episode_id, from: current, to: next, direction: 'escalate', reason });
        current = next;
      }
      continue;
    }

    const passCalls = verifiedPasses.map((p) => p.tool_calls).filter((n) => n > 0);
    const baseline = passCalls.length ? median(passCalls) : null;
    const epCalls = ep.tool_calls;
    if (baseline !== null && epCalls > baseline * DRIFT_TOOL_CALL_MULTIPLIER) {
      driftEvents += 1;
      consecutiveDrift += 1;
      streak = 0;
      if (current === 'easy') {
        transitions.push({
          episode_id: ep.episode_id,
          from: 'easy',
          to: 'medium',
          direction: 'escalate',
          reason: `tool_calls ${epCalls} exceeded 2x baseline ${baseline}`,
        });
        current = 'medium';
      } else if (current === 'medium' && consecutiveDrift >= REPEATED_DRIFT_ESCALATION_COUNT) {
        transitions.push({
          episode_id: ep.episode_id,
          from: 'medium',
          to: 'hard',
          direction: 'escalate',
          reason: `repeated tool_calls drift (${consecutiveDrift}x): ${epCalls} exceeded 2x baseline ${baseline}`,
        });
        current = 'hard';
        consecutiveDrift = 0;
      }
      continue;
    }

    consecutiveDrift = 0;
    verifiedPasses.push(ep);
    streak += 1;
    if (streak >= downgradeStreak && current !== 'easy') {
      const idx = DIFFICULTY_LEVELS.indexOf(current);
      const next = DIFFICULTY_LEVELS[Math.max(0, idx - 1)];
      transitions.push({
        episode_id: ep.episode_id,
        from: current,
        to: next,
        direction: 'downgrade',
        reason: `${streak} consecutive verified passes`,
      });
      current = next;
      streak = 0;
    }
  }

  const compressedSteps = Math.max(0, DIFFICULTY_LEVELS.indexOf(start) - DIFFICULTY_LEVELS.indexOf(current));
  const guidance = buildEffortGuidance(current, {
    source: 'evaluated',
    compressedSteps,
    startingDifficulty: start,
  });
  return {
    ...guidance,
    task_family: target,
    streak,
    counts: {
      total: filtered.length,
      verified_passes: verifiedPasses.length,
      verified_fails: verifiedFails,
      unverified,
      drift_events: driftEvents,
      duplicates_skipped: duplicatesSkipped,
    },
    recipe: extractProvenRecipe(verifiedPasses),
    transitions,
  };
}

function summarizeMissionEffort({ taskDifficulties = [], missionEpisodes = [], explicitLabel = null, missionFamily = '' } = {}) {
  const explicit = normalizeDifficultyLabel(explicitLabel);
  let base = 'medium';
  let source = 'default';
  if (explicit) {
    base = explicit;
    source = 'explicit';
  } else {
    const valid = taskDifficulties.map(normalizeDifficultyLabel).filter(Boolean);
    if (valid.length) {
      const maxIdx = Math.max(...valid.map((d) => DIFFICULTY_LEVELS.indexOf(d)));
      base = DIFFICULTY_LEVELS[maxIdx];
      source = 'task_rollup';
    }
  }
  const result = evaluateFamilyEffort(missionEpisodes, {
    taskFamily: missionFamily,
    startingDifficulty: base,
  });
  return { ...result, starting_source: source };
}

function summarizeCampaignEffort(items = []) {
  const counts = { easy: 0, medium: 0, hard: 0 };
  let compressedItems = 0;
  let total = 0;
  for (const item of items) {
    const level = normalizeDifficultyLabel(item?.difficulty || item?.effort) || 'medium';
    counts[level] += 1;
    total += 1;
    if (Number(item?.compressed_steps || 0) > 0) compressedItems += 1;
  }
  const easyRatio = total ? Number((counts.easy / total).toFixed(4)) : 0;
  const hardRatio = total ? Number((counts.hard / total).toFixed(4)) : 0;
  const rewardNote = total === 0
    ? 'No scored work items yet.'
    : compressedItems > 0
      ? `${compressedItems} of ${total} work items compressed to easier tiers; ${counts.easy} easy, ${counts.medium} medium, ${counts.hard} hard.`
      : `${counts.easy} easy, ${counts.medium} medium, ${counts.hard} hard across ${total} items.`;
  return {
    total,
    counts,
    easy_ratio: easyRatio,
    hard_ratio: hardRatio,
    compressed_items: compressedItems,
    reward_note: rewardNote,
  };
}

module.exports = {
  DIFFICULTY_LEVELS,
  normalizeDifficultyLabel,
  inferStartingDifficulty,
  buildEffortGuidance,
  evaluateFamilyEffort,
  classifyEpisodeRow,
  summarizeMissionEffort,
  summarizeCampaignEffort,
};
