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
