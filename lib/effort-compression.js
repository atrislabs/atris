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

function parseBool(value) {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number' && Number.isFinite(value)) {
    if (value === 1) return true;
    if (value === 0) return false;
    return null;
  }
  if (typeof value === 'string') {
    const text = value.trim().toLowerCase();
    if (['true', '1', 'yes', 'y', 'pass', 'passed', 'ok'].includes(text)) return true;
    if (['false', '0', 'no', 'n', 'fail', 'failed', 'error'].includes(text)) return false;
    return null;
  }
  return null;
}

function safeInt(value, fallback = 0) {
  if (typeof value === 'boolean' || value === null || value === undefined || value === '') {
    return fallback;
  }
  const num = Number(value);
  return Number.isFinite(num) ? Math.trunc(num) : fallback;
}

function normalizeChecks(raw) {
  if (!Array.isArray(raw)) return [];
  const checks = [];
  for (let idx = 0; idx < raw.length; idx += 1) {
    const item = raw[idx];
    if (!item || typeof item !== 'object') continue;
    const name = String(item.name || '').trim();
    const passed = parseBool(item.passed) === true;
    if (name) {
      checks.push({ name, passed });
    } else if (Object.prototype.hasOwnProperty.call(item, 'passed') && !passed) {
      checks.push({ name: `unnamed_check_${idx + 1}`, passed: false });
    }
  }
  return checks;
}

function normalizeEpisode(row = {}) {
  const ep = row && typeof row === 'object' ? row : {};
  const outcome = ep.outcome && typeof ep.outcome === 'object' ? ep.outcome : {};

  const rawChecks = Object.prototype.hasOwnProperty.call(outcome, 'checks')
    ? outcome.checks
    : ep.checks;
  const checks = normalizeChecks(rawChecks);
  const actualTotal = checks.length;
  const actualPassed = checks.filter((c) => c.passed).length;

  const hasOutcomeTotal = outcome.checks_total !== undefined && outcome.checks_total !== null;
  const hasOutcomePassed = outcome.checks_passed !== undefined && outcome.checks_passed !== null;
  const reportedTotal = hasOutcomeTotal
    ? safeInt(outcome.checks_total, actualTotal)
    : safeInt(ep.checks_total, actualTotal);
  const reportedPassed = hasOutcomePassed
    ? safeInt(outcome.checks_passed, actualPassed)
    : safeInt(ep.checks_passed, actualPassed);

  let checksTotal;
  let checksPassed;
  if (checks.length > 0) {
    checksTotal = Math.max(reportedTotal, actualTotal);
    checksPassed = Math.min(Math.max(0, reportedPassed), actualPassed);
  } else {
    checksTotal = Math.max(0, reportedTotal);
    checksPassed = Math.max(0, reportedPassed);
  }

  let toolsRaw = ep.tools_used;
  if ((!Array.isArray(toolsRaw) || !toolsRaw.length) && outcome.tool_counts && typeof outcome.tool_counts === 'object') {
    toolsRaw = Object.keys(outcome.tool_counts);
  }
  const toolsUsed = Array.isArray(toolsRaw)
    ? toolsRaw.map((t) => String(t || '').trim()).filter(Boolean)
    : [];

  let status = String(outcome.status || ep.status || '').trim().toLowerCase();
  const rawGoalHit = Object.prototype.hasOwnProperty.call(outcome, 'goal_hit')
    ? outcome.goal_hit
    : ep.goal_hit;
  const goalHit = parseBool(rawGoalHit);
  if (goalHit === false) {
    status = 'failed';
  } else if (!status && goalHit === true) {
    status = 'completed';
  }

  const ownerVerdict = String(ep.owner_verdict || ep.rating || outcome.owner_verdict || '').trim().toLowerCase();
  const rawToolCalls = outcome.tool_calls !== undefined && outcome.tool_calls !== null
    ? outcome.tool_calls
    : ep.tool_calls;
  const rawAttempts = outcome.attempts !== undefined && outcome.attempts !== null
    ? outcome.attempts
    : ep.attempts;

  return {
    episode_id: String(ep.episode_id || ep.id || '').trim(),
    task_family: String(ep.task_family || ep.task_type || '').trim().toLowerCase(),
    status,
    owner_verdict: ownerVerdict,
    checks,
    checks_total: checksTotal,
    checks_passed: checksPassed,
    tools_used: toolsUsed,
    tool_calls: Math.max(0, safeInt(rawToolCalls, 0)),
    attempts: Math.max(1, safeInt(rawAttempts, 1)),
    recipe_summary: String(ep.result_summary || ep.what_worked || outcome.result_summary || '').trim(),
    completed_at: String(ep.completed_at || outcome.completed_at || '').trim(),
  };
}

function classifyEpisode(ep = {}) {
  if (['failed', 'error', 'errored', 'stopped', 'budget_stopped', 'cancelled', 'canceled'].includes(ep.status)) {
    return { kind: 'verified_fail', reason: `terminal status ${ep.status}` };
  }
  if (['bad', 'rejected', 'needs_work'].includes(ep.owner_verdict)) {
    return { kind: 'verified_fail', reason: 'owner rejected outcome' };
  }
  if (ep.checks.some((c) => !c.passed)) {
    return { kind: 'verified_fail', reason: 'verification checks failed' };
  }
  if (ep.checks_total > 0 && ep.checks_passed < ep.checks_total) {
    return { kind: 'verified_fail', reason: 'verification checks failed' };
  }
  if (ep.attempts > 1) {
    return { kind: 'verified_fail', reason: `required ${ep.attempts} attempts` };
  }
  if (ep.status !== 'completed') return { kind: 'unverified', reason: 'missing completed status' };
  if (!['good', 'accepted', 'approved'].includes(ep.owner_verdict)) {
    return { kind: 'unverified', reason: 'missing owner acceptance' };
  }
  if (ep.checks_total <= 0) return { kind: 'unverified', reason: 'missing verification checks' };
  const hasRecipe = ep.tools_used.length > 0 || Boolean(ep.recipe_summary);
  if (!hasRecipe) return { kind: 'unverified', reason: 'missing reusable recipe evidence' };
  return { kind: 'verified_pass', reason: 'accepted first-pass completion with passing checks' };
}

function median(values) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}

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

    const existingKind = classifyEpisode(existing).kind;
    const candidateKind = classifyEpisode(ep).kind;
    if (candidateKind === 'verified_fail' && existingKind !== 'verified_fail') {
      selected.set(key, ep);
    } else if (existingKind === 'verified_fail' && candidateKind !== 'verified_fail') {
      continue;
    } else if (ep.completed_at > existing.completed_at) {
      selected.set(key, ep);
    }
  }

  const deduped = Array.from(selected.values()).sort((a, b) => (
    a.completed_at.localeCompare(b.completed_at) || a.episode_id.localeCompare(b.episode_id)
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
      unverified += 1;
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
  summarizeMissionEffort,
  summarizeCampaignEffort,
};
