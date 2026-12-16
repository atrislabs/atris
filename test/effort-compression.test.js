'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const {
  normalizeDifficultyLabel,
  inferStartingDifficulty,
  evaluateFamilyEffort,
  summarizeMissionEffort,
  summarizeCampaignEffort,
} = require('../lib/effort-compression');

function makeEpisode(idx, overrides = {}) {
  return {
    episode_id: `ep-${idx}`,
    task_family: 'creative',
    status: 'completed',
    owner_verdict: 'good',
    checks: [{ name: 'links_valid', passed: true }],
    tools_used: ['read_file', 'write_file'],
    tool_calls: 4,
    attempts: 1,
    result_summary: 'Drafted concise update and passed link check.',
    completed_at: `2026-12-${String(10 + idx).padStart(2, '0')}T12:00:00Z`,
    ...overrides,
  };
}

test('optional starting difficulty infers quick edits as easy and respects explicit labels', () => {
  assert.deepEqual(inferStartingDifficulty({ title: 'Quick edit on hero copy' }), {
    difficulty: 'easy',
    source: 'inferred',
  });
  assert.deepEqual(inferStartingDifficulty({ title: 'Redesign billing architecture' }), {
    difficulty: 'hard',
    source: 'inferred',
  });
  assert.deepEqual(inferStartingDifficulty({ title: 'Write weekly update' }), {
    difficulty: 'medium',
    source: 'inferred',
  });
  assert.deepEqual(
    inferStartingDifficulty({ title: 'Redesign billing architecture', explicitLabel: 'easy' }),
    { difficulty: 'easy', source: 'explicit' },
  );
  assert.equal(normalizeDifficultyLabel('fast'), 'easy');
  assert.equal(normalizeDifficultyLabel('bogus'), null);
});

test('slow downgrade compresses recurring work and instant escalation protects quality', () => {
  // Unverified runs never compress.
  const unverified = evaluateFamilyEffort(
    [makeEpisode(1, { owner_verdict: null }), makeEpisode(2, { checks: [] })],
    { taskFamily: 'creative', startingDifficulty: 'hard' },
  );
  assert.equal(unverified.difficulty, 'hard');
  assert.equal(unverified.compressed_steps, 0);
  assert.equal(unverified.compression_reward, null);

  // Three verified wins step down hard -> medium with reward note.
  const three = [makeEpisode(1), makeEpisode(2), makeEpisode(3)];
  const mid = evaluateFamilyEffort(three, { taskFamily: 'creative', startingDifficulty: 'hard' });
  assert.equal(mid.difficulty, 'medium');
  assert.equal(mid.swarm_mode, 'single_with_verify');
  assert.equal(mid.compressed_steps, 1);
  assert.match(mid.compression_reward, /Compressed from hard to medium/);

  // Six verified wins step down medium -> easy (single fast agent).
  const six = [...three, makeEpisode(4), makeEpisode(5), makeEpisode(6)];
  const easy = evaluateFamilyEffort(six, { taskFamily: 'creative', startingDifficulty: 'hard' });
  assert.equal(easy.difficulty, 'easy');
  assert.equal(easy.swarm_mode, 'single_fast');
  assert.equal(easy.recommended_agents, 1);

  // Single verified failure escalates immediately back to medium.
  const escalated = evaluateFamilyEffort([...six, makeEpisode(7, { owner_verdict: 'bad' })], {
    taskFamily: 'creative',
    startingDifficulty: 'hard',
  });
  assert.equal(escalated.difficulty, 'medium');
  assert.equal(escalated.streak, 0);
});

test('mission rollup and campaign scoreboard track Easy vs Hard ratio', () => {
  const hardMission = summarizeMissionEffort({ taskDifficulties: ['easy', 'hard'] });
  assert.equal(hardMission.difficulty, 'hard');
  assert.equal(hardMission.starting_source, 'task_rollup');

  const compressedMission = summarizeMissionEffort({
    taskDifficulties: ['easy', 'hard'],
    missionEpisodes: [
      makeEpisode(1, { task_family: 'release' }),
      makeEpisode(2, { task_family: 'release' }),
      makeEpisode(3, { task_family: 'release' }),
    ],
    missionFamily: 'release',
  });
  assert.equal(compressedMission.difficulty, 'medium');
  assert.equal(compressedMission.compressed_steps, 1);

  const easyMission = summarizeMissionEffort({ taskDifficulties: ['easy', 'easy'] });
  assert.equal(easyMission.difficulty, 'easy');

  const campaign = summarizeCampaignEffort([hardMission, compressedMission, easyMission]);
  assert.equal(campaign.total, 3);
  assert.deepEqual(campaign.counts, { easy: 1, medium: 1, hard: 1 });
  assert.equal(campaign.compressed_items, 1);
  assert.match(campaign.reward_note, /1 of 3 work items compressed/);
});

test('atris task add stores optional --difficulty and inferred effort guidance', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-effort-cli-'));
  try {
    fs.mkdirSync(path.join(tmpDir, 'atris'), { recursive: true });
    const cliBin = path.join(__dirname, '..', 'bin', 'atris.js');

    const explicitOut = execFileSync(
      process.execPath,
      [cliBin, 'task', 'add', 'Ship landing copy tweak', '--difficulty', 'easy', '--json'],
      { cwd: tmpDir, encoding: 'utf8' },
    );
    const explicitJson = JSON.parse(explicitOut);
    assert.equal(explicitJson.ok, true);
    assert.equal(explicitJson.task.difficulty, 'easy');
    assert.equal(explicitJson.task.effort_guidance.swarm_mode, 'single_fast');
    assert.equal(explicitJson.task.effort_guidance.starting_source, 'explicit');

    const inferredOut = execFileSync(
      process.execPath,
      [cliBin, 'task', 'add', 'Fix typo in docs', '--json'],
      { cwd: tmpDir, encoding: 'utf8' },
    );
    const inferredJson = JSON.parse(inferredOut);
    assert.equal(inferredJson.ok, true);
    assert.equal(inferredJson.task.difficulty, 'easy');
    assert.equal(inferredJson.task.effort_guidance.starting_source, 'inferred');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});


test('missionRunInputFromArgs strips --difficulty and rejects invalid --difficulty in task add', () => {
  const { missionRunInputFromArgs } = require('../lib/mission-core');
  const parsed = missionRunInputFromArgs(['Fix typo in readme', '--difficulty', 'easy', '--json']);
  assert.equal(parsed.ref, 'Fix typo in readme');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-effort-cli-err-'));
  try {
    fs.mkdirSync(path.join(tmpDir, 'atris'), { recursive: true });
    const cliBin = path.join(__dirname, '..', 'bin', 'atris.js');
    assert.throws(() => {
      execFileSync(
        process.execPath,
        [cliBin, 'task', 'add', 'Bad difficulty task', '--difficulty', 'extreme', '--json'],
        { cwd: tmpDir, encoding: 'utf8', stdio: 'pipe' },
      );
    });
    assert.throws(() => {
      execFileSync(
        process.execPath,
        [cliBin, 'task', 'add', 'Bare difficulty flag', '--difficulty'],
        { cwd: tmpDir, encoding: 'utf8', stdio: 'pipe' },
      );
    });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('tool-call drift on easy escalates back to medium', () => {
  const six = [1, 2, 3, 4, 5, 6].map((i) => makeEpisode(i, { tool_calls: 4 }));
  const drifted = evaluateFamilyEffort([...six, makeEpisode(7, { tool_calls: 12 })], {
    taskFamily: 'creative',
    startingDifficulty: 'hard',
  });
  assert.equal(drifted.difficulty, 'medium');
  assert.equal(drifted.counts.drift_events, 1);
});

test('replayed episodes never inflate streak and conflicting duplicate fails closed', () => {
  const single = makeEpisode(1, { task_family: 'creative' });
  const replayed = evaluateFamilyEffort([{ ...single }, { ...single }, { ...single }], {
    taskFamily: 'creative',
    startingDifficulty: 'hard',
  });
  assert.equal(replayed.difficulty, 'hard');
  assert.equal(replayed.streak, 1);
  assert.equal(replayed.compressed_steps, 0);
  assert.equal(replayed.counts.total, 1);
  assert.equal(replayed.counts.verified_passes, 1);
  assert.equal(replayed.counts.duplicates_skipped, 2);

  // Conflicting duplicate with same episode_id fails closed as verified_fail.
  const episodes = [1, 2, 3, 4, 5, 6].map((i) => makeEpisode(i, { task_family: 'creative' }));
  episodes.push(makeEpisode(7, { task_family: 'creative', owner_verdict: 'good' }));
  episodes.push(makeEpisode(7, { task_family: 'creative', owner_verdict: 'bad' }));
  const conflict = evaluateFamilyEffort(episodes, {
    taskFamily: 'creative',
    startingDifficulty: 'hard',
  });
  assert.equal(conflict.difficulty, 'medium');
  assert.equal(conflict.counts.verified_fails, 1);
  assert.equal(conflict.counts.duplicates_skipped, 1);

  // Anonymous (empty episode_id) identical replays also deduplicate.
  const anon = makeEpisode(1, { task_family: 'creative', episode_id: '' });
  const anonResult = evaluateFamilyEffort([{ ...anon }, { ...anon }, { ...anon }], {
    taskFamily: 'creative',
    startingDifficulty: 'hard',
  });
  assert.equal(anonResult.difficulty, 'hard');
  assert.equal(anonResult.counts.total, 1);
  assert.equal(anonResult.counts.duplicates_skipped, 2);
});

test('false and failing check evidence never counts as success', () => {
  const badValues = ['false', 'False', '0', 'no', 'failed', 'error', null];
  for (const badPassed of badValues) {
    const episodes = [1, 2, 3, 4, 5, 6].map((i) => makeEpisode(i, { task_family: 'creative' }));
    episodes.push(makeEpisode(7, {
      task_family: 'creative',
      checks: [{ name: 'links_valid', passed: badPassed }],
      checks_total: 1,
      checks_passed: 1,
    }));
    const res = evaluateFamilyEffort(episodes, {
      taskFamily: 'creative',
      startingDifficulty: 'hard',
    });
    assert.equal(res.difficulty, 'medium', `expected escalate for passed=${String(badPassed)}`);
    assert.equal(res.counts.verified_fails, 1);
    assert.equal(res.transitions[res.transitions.length - 1].direction, 'escalate');
  }

  // Unnamed failing check must not be dropped.
  const unnamedEpisodes = [1, 2, 3, 4, 5, 6].map((i) => makeEpisode(i, { task_family: 'creative' }));
  unnamedEpisodes.push(makeEpisode(7, {
    task_family: 'creative',
    checks: [{ name: 'links_valid', passed: true }, { passed: 'false' }],
  }));
  const resUnnamed = evaluateFamilyEffort(unnamedEpisodes, {
    taskFamily: 'creative',
    startingDifficulty: 'hard',
  });
  assert.equal(resUnnamed.difficulty, 'medium');
  assert.equal(resUnnamed.counts.verified_fails, 1);

  // goal_hit="false" overrides status="completed".
  const goalEpisodes = [1, 2, 3, 4, 5, 6].map((i) => makeEpisode(i, { task_family: 'creative' }));
  goalEpisodes.push(makeEpisode(7, {
    task_family: 'creative',
    status: 'completed',
    goal_hit: 'false',
  }));
  const resGoal = evaluateFamilyEffort(goalEpisodes, {
    taskFamily: 'creative',
    startingDifficulty: 'hard',
  });
  assert.equal(resGoal.difficulty, 'medium');
  assert.equal(resGoal.counts.verified_fails, 1);
});

test('blank task family never mixes recipes or compresses', () => {
  const mixedEpisodes = [
    makeEpisode(1, { task_family: 'creative', tools_used: ['figma'], result_summary: 'Creative recipe' }),
    makeEpisode(2, { task_family: 'billing', tools_used: ['stripe'], result_summary: 'Billing recipe' }),
    makeEpisode(3, { task_family: '', tools_used: ['shell'], result_summary: 'Blank recipe' }),
    makeEpisode(4, { task_family: 'creative', tools_used: ['figma'], result_summary: 'Creative recipe 2' }),
  ];
  const blank = evaluateFamilyEffort(mixedEpisodes, {
    taskFamily: '',
    startingDifficulty: 'hard',
  });
  assert.equal(blank.difficulty, 'hard');
  assert.equal(blank.compressed_steps, 0);
  assert.equal(blank.recipe, null);
  assert.equal(blank.counts.total, 0);

  // Named family ignores blank-family and other-family episodes.
  const named = evaluateFamilyEffort(mixedEpisodes, {
    taskFamily: 'creative',
    startingDifficulty: 'hard',
  });
  assert.equal(named.counts.total, 2);
  assert.ok(named.recipe);
  assert.deepEqual(named.recipe.recommended_tools, ['figma']);

  // Mission rollup with blank missionFamily also fails closed.
  const blankMission = summarizeMissionEffort({
    taskDifficulties: ['hard'],
    missionEpisodes: mixedEpisodes,
    missionFamily: '',
  });
  assert.equal(blankMission.difficulty, 'hard');
  assert.equal(blankMission.compressed_steps, 0);
  assert.equal(blankMission.recipe, null);
  assert.equal(blankMission.counts.total, 0);
});

test('repeated 3x tool-use drift escalates medium to hard and easy to hard', () => {
  // 3 passes compress hard -> medium with baseline tool_calls=4.
  const base = [1, 2, 3].map((i) => makeEpisode(i, { task_family: 'creative', tool_calls: 4 }));
  const escalated = evaluateFamilyEffort([
    ...base,
    makeEpisode(4, { task_family: 'creative', tool_calls: 12 }),
    makeEpisode(5, { task_family: 'creative', tool_calls: 12 }),
  ], {
    taskFamily: 'creative',
    startingDifficulty: 'hard',
  });
  assert.equal(escalated.difficulty, 'hard');
  assert.equal(escalated.counts.drift_events, 2);
  const last = escalated.transitions[escalated.transitions.length - 1];
  assert.equal(last.from, 'medium');
  assert.equal(last.to, 'hard');
  assert.equal(last.direction, 'escalate');

  // From easy (6 passes), two consecutive 3x spikes escalate easy -> medium -> hard.
  const easyBase = [1, 2, 3, 4, 5, 6].map((i) => makeEpisode(i, { task_family: 'creative', tool_calls: 4 }));
  const fromEasy = evaluateFamilyEffort([
    ...easyBase,
    makeEpisode(7, { task_family: 'creative', tool_calls: 12 }),
    makeEpisode(8, { task_family: 'creative', tool_calls: 12 }),
  ], {
    taskFamily: 'creative',
    startingDifficulty: 'hard',
  });
  assert.equal(fromEasy.difficulty, 'hard');
  assert.equal(fromEasy.counts.drift_events, 2);
  const tail = fromEasy.transitions.slice(-2).map((t) => [t.from, t.to]);
  assert.deepEqual(tail, [['easy', 'medium'], ['medium', 'hard']]);

  // Non-consecutive single 3x drift on medium breaks streak without escalating to hard.
  const nonConsecutive = evaluateFamilyEffort([
    ...base,
    makeEpisode(4, { task_family: 'creative', tool_calls: 12 }),
    makeEpisode(5, { task_family: 'creative', tool_calls: 4 }),
    makeEpisode(6, { task_family: 'creative', tool_calls: 12 }),
  ], {
    taskFamily: 'creative',
    startingDifficulty: 'hard',
  });
  assert.equal(nonConsecutive.difficulty, 'medium');
  assert.equal(nonConsecutive.counts.drift_events, 2);
  assert.equal(nonConsecutive.streak, 0);
});

// Shared parity cases: an identical copy lives in atrisos-backend at
// backend/tests/fixtures/effort_evidence_cases.json and is run by the Python
// evaluator, so both implementations must agree on every case.
test('shared evidence contract parity', async (t) => {
  const cases = require('./fixtures/effort-evidence-cases.json');
  const { classifyEpisodeRow: classify, evaluateFamilyEffort: evaluate } = require('../lib/effort-compression');
  for (const c of cases.episodes) {
    await t.test(`classifies: ${c.name}`, () => {
      assert.deepStrictEqual(classify(c.row), { kind: c.kind, reason: c.reason });
    });
  }
  for (const s of cases.sequences) {
    await t.test(`evaluates: ${s.name}`, () => {
      const result = evaluate(s.episodes, { taskFamily: 'f', startingDifficulty: s.starting });
      assert.strictEqual(result.difficulty, s.effort);
    });
  }
});
