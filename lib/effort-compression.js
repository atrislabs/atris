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
 * consecutive verified first-pass wins while escalating immediately on failure.
 */

const DIFFICULTY_LEVELS = Object.freeze(['easy', 'medium', 'hard']);
const DEFAULT_DOWNGRADE_STREAK = 3;
const DRIFT_TOOL_CALL_MULTIPLIER = 2.0;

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

function normalizeDifficultyLabel(value) {
  const text = String(value || '').trim().toLowerCase();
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

function classifyEpisode(ep = {}) {
  const status = String(ep.status || '').trim().toLowerCase();
  const verdict = String(ep.owner_verdict || ep.rating || '').trim().toLowerCase();
  const checks = Array.isArray(ep.checks) ? ep.checks : [];
  const checksTotal = Number.isFinite(ep.checks_total) ? ep.checks_total : checks.length;
  const checksPassed = Number.isFinite(ep.checks_passed)
    ? ep.checks_passed
    : checks.filter((c) => c && c.passed).length;
  const attempts = Math.max(1, Number(ep.attempts || 1));

  if (['failed', 'stopped', 'budget_stopped'].includes(status)) {
    return { kind: 'verified_fail', reason: `terminal status ${status}` };
  }
  if (['bad', 'rejected', 'needs_work'].includes(verdict)) {
    return { kind: 'verified_fail', reason: 'owner rejected outcome' };
  }
  if (checksTotal > 0 && checksPassed < checksTotal) {
    return { kind: 'verified_fail', reason: 'verification checks failed' };
  }
  if (attempts > 1) {
    return { kind: 'verified_fail', reason: `required ${attempts} attempts` };
  }
  if (status !== 'completed') return { kind: 'unverified', reason: 'missing completed status' };
  if (!['good', 'accepted', 'approved'].includes(verdict)) {
    return { kind: 'unverified', reason: 'missing owner acceptance' };
  }
  if (checksTotal <= 0) return { kind: 'unverified', reason: 'missing verification checks' };
  const hasRecipe = (Array.isArray(ep.tools_used) && ep.tools_used.length > 0)
    || Boolean(String(ep.result_summary || ep.what_worked || '').trim());
  if (!hasRecipe) return { kind: 'unverified', reason: 'missing reusable recipe evidence' };
  return { kind: 'verified_pass', reason: 'accepted first-pass completion with passing checks' };
}

function median(values) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}

function evaluateFamilyEffort(episodes = [], {
  taskFamily = '',
  startingDifficulty = 'medium',
  downgradeStreak = DEFAULT_DOWNGRADE_STREAK,
} = {}) {
  const start = normalizeDifficultyLabel(startingDifficulty);
  if (!start) throw new Error(`Invalid startingDifficulty: ${startingDifficulty}`);
  const target = String(taskFamily || '').trim().toLowerCase();
  const filtered = episodes
    .filter((ep) => !target || String(ep.task_family || ep.task_type || '').trim().toLowerCase() === target)
    .sort((a, b) => String(a.completed_at || '').localeCompare(String(b.completed_at || '')));

  let current = start;
  let streak = 0;
  const verifiedPasses = [];
  let verifiedFails = 0;
  let unverified = 0;
  let driftEvents = 0;
  const transitions = [];

  for (const ep of filtered) {
    const { kind, reason } = classifyEpisode(ep);
    if (kind === 'unverified') {
      unverified += 1;
      continue;
    }
    if (kind === 'verified_fail') {
      verifiedFails += 1;
      streak = 0;
      const idx = DIFFICULTY_LEVELS.indexOf(current);
      const next = DIFFICULTY_LEVELS[Math.min(DIFFICULTY_LEVELS.length - 1, idx + 1)];
      if (next !== current) {
        transitions.push({ from: current, to: next, direction: 'escalate', reason });
        current = next;
      }
      continue;
    }

    const passCalls = verifiedPasses.map((p) => Number(p.tool_calls || 0)).filter((n) => n > 0);
    const baseline = passCalls.length ? median(passCalls) : null;
    const epCalls = Number(ep.tool_calls || 0);
    if (baseline !== null && epCalls > baseline * DRIFT_TOOL_CALL_MULTIPLIER) {
      driftEvents += 1;
      streak = 0;
      if (current === 'easy') {
        transitions.push({
          from: 'easy',
          to: 'medium',
          direction: 'escalate',
          reason: `tool_calls ${epCalls} exceeded 2x baseline ${baseline}`,
        });
        current = 'medium';
      }
      continue;
    }

    verifiedPasses.push(ep);
    streak += 1;
    if (streak >= downgradeStreak && current !== 'easy') {
      const idx = DIFFICULTY_LEVELS.indexOf(current);
      const next = DIFFICULTY_LEVELS[Math.max(0, idx - 1)];
      transitions.push({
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
    },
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
  DEFAULT_DOWNGRADE_STREAK,
  EFFORT_PROFILES,
  normalizeDifficultyLabel,
  inferStartingDifficulty,
  buildEffortGuidance,
  classifyEpisode,
  evaluateFamilyEffort,
  summarizeMissionEffort,
  summarizeCampaignEffort,
};
