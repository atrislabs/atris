'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { evaluateAutoAccept, isAutoCertifyVerifyCommandAllowed, openPullRequestRefusal, parseVerifyChain, parseVerifyCommand, repoHygieneGate, runVerifyCommand } = require('../lib/auto-accept-certified');

let isolatedVerifyRoot;

function isolatedWorkspaceRoot() {
  if (isolatedVerifyRoot) return isolatedVerifyRoot;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-auto-accept-ws-'));
  fs.mkdirSync(path.join(root, 'lib'), { recursive: true });
  fs.writeFileSync(path.join(root, 'lib', 'auto-accept-certified.js'), 'module.exports = {};\n');
  isolatedVerifyRoot = root;
  return root;
}

test.after(() => {
  if (isolatedVerifyRoot) fs.rmSync(isolatedVerifyRoot, { recursive: true, force: true, maxRetries: 5 });
});

function trustRoot(actor, passed = 10, failed = 0) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-auto-accept-trust-'));
  const state = path.join(root, '.atris', 'state');
  fs.mkdirSync(state, { recursive: true });
  const receipts = [
    ...Array.from({ length: passed }, () => ({ claimed_by: actor, outcome: 'accepted' })),
    ...Array.from({ length: failed }, () => ({ claimed_by: actor, outcome: 'rejected' })),
  ].map(JSON.stringify);
  fs.writeFileSync(path.join(state, 'career_xp_receipts.jsonl'), `${receipts.join('\n')}\n`);
  fs.writeFileSync(path.join(state, 'scorecards.jsonl'), '');
  return root;
}

function reviewTask(overrides = {}) {
  return {
    id: 'task-1',
    display_id: 'OBL-TEST',
    status: 'review',
    tag: 'self-improve',
    workspace_root: isolatedWorkspaceRoot(),
    metadata: {
      approval_status: 'pending',
      agent_certified: true,
      agent_review_pass_count: 2,
      latest_agent_proof: 'npm run test:team-overall passed; git diff --check passed',
      verify: 'node --check lib/auto-accept-certified.js',
      ...overrides.metadata,
    },
    review: {
      approval_status: 'pending',
      agent_certified: true,
      agent_review_pass_count: 2,
      proof: 'npm run test:team-overall passed; git diff --check passed',
      ...overrides.review,
    },
    events: overrides.events || [
      { event_type: 'proof_ready', actor: 'codex' },
      { event_type: 'reviewed', actor: 'validator' },
    ],
    ...(overrides.tag ? { tag: overrides.tag } : {}),
  };
}

test('accepts certified review with two actors and meaningful proof', () => {
  const result = evaluateAutoAccept(reviewTask());
  assert.equal(result.eligible, true);
  assert.equal(result.policy, 'strict_verify');
});

test('solo whitespace verify cannot auto-accept under any execution or acceptance policy', () => {
  const task = reviewTask({ metadata: { verify: 'git diff --check' } });
  task.claimed_by = 'trusted-member';
  task.workspace_root = trustRoot('trusted-member');
  try {
    for (const acceptAll of [false, true]) {
      for (const strictVerify of [false, true]) {
        for (const executeVerify of [false, true]) {
          const result = evaluateAutoAccept(task, { acceptAll, strictVerify, executeVerify });
          assert.equal(result.eligible, false);
          assert.equal(result.reason, 'non_falsifying_verify');
        }
      }
    }
  } finally {
    fs.rmSync(task.workspace_root, { recursive: true, force: true });
  }
});

test('real npm test and whitespace check chains still run and decide auto-accept', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-auto-accept-chain-'));
  try {
    assert.equal(spawnSync('git', ['init', '-q'], { cwd: root }).status, 0);
    fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ scripts: { test: 'node --test check.test.js' } }));
    fs.writeFileSync(path.join(root, 'check.test.js'), "require('node:test')('passes', () => {});\n");
    const task = reviewTask({ metadata: { verify: 'npm test && git diff --check' } });
    task.workspace_root = root;
    for (const acceptAll of [false, true]) {
      for (const executeVerify of [false, true]) {
        const result = evaluateAutoAccept(task, { acceptAll, executeVerify });
        assert.equal(result.eligible, true, JSON.stringify(result));
      }
    }
    fs.writeFileSync(path.join(root, 'check.test.js'), "require('node:test')('fails', () => { throw new Error('regression'); });\n");
    const failed = evaluateAutoAccept(task);
    assert.equal(failed.eligible, false);
    assert.equal(failed.reason, 'verify_failed');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('strict verify missing points agents back to review chat', () => {
  const result = evaluateAutoAccept(reviewTask({
    metadata: { verify: '' },
  }));
  assert.equal(result.eligible, false);
  assert.equal(result.reason, 'strict_verify_missing');
  assert.match(result.next_action, /metadata\.verify/);
  assert.equal(result.review_chat_command, 'atris task review-chat OBL-TEST --as codex-review');
});

test('rejects three passes from a single actor: passes alone never land work', () => {
  const base = reviewTask();
  const result = evaluateAutoAccept({
    ...base,
    metadata: { ...base.metadata, agent_review_pass_count: 3 },
    review: { ...base.review, agent_review_pass_count: 3 },
    events: [{ event_type: 'proof_ready', actor: 'codex' }],
  });
  assert.equal(result.eligible, false);
  assert.equal(result.reason, 'probation_needs_review');
  assert.equal(result.builder, 'codex');
});

test('rejects denied tags and weak proof', () => {
  assert.equal(evaluateAutoAccept(reviewTask({ tag: 'security' })).eligible, false);
  assert.equal(evaluateAutoAccept(reviewTask({
    metadata: { latest_agent_proof: 'done' },
    review: { proof: 'done' },
  })).eligible, false);
});

function receiptWorkspace({ missionId = 'mission-forced-1', passed = true, forced = true } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-auto-accept-receipt-'));
  fs.mkdirSync(path.join(root, 'atris', 'runs'), { recursive: true });
  fs.mkdirSync(path.join(root, '.atris', 'state'), { recursive: true });
  const rel = 'atris/runs/mission-receipt.json';
  fs.writeFileSync(path.join(root, rel), JSON.stringify({
    schema: 'atris.mission_receipt.v1',
    mission_id: missionId,
    result: { kind: 'mission_tick', tick: { verifier_passed: passed } },
  }) + '\n');
  fs.writeFileSync(path.join(root, '.atris', 'state', 'missions.jsonl'), JSON.stringify({
    mission: { id: missionId, status: 'complete', completion_gate: { ok: !forced, forced } },
  }) + '\n');
  const proof = `${'context '.repeat(35)}Verifiers: node --test passed, receipt ${rel} attached, git diff --check clean`;
  return { root, proof };
}

test('forced mission receipts block auto-accept in certified and accept-all policies', () => {
  const { root, proof } = receiptWorkspace({ forced: true });
  const task = reviewTask({
    metadata: { latest_agent_proof: proof },
    review: { proof },
  });
  task.workspace_root = root;
  const certified = evaluateAutoAccept(task);
  assert.equal(certified.eligible, false);
  assert.equal(certified.reason, 'forced_completion_needs_human');
  const acceptAll = evaluateAutoAccept(task, { acceptAll: true });
  assert.equal(acceptAll.eligible, false);
  assert.equal(acceptAll.reason, 'forced_completion_needs_human');
});

test('failing receipt verifier blocks auto-accept; unforced passing receipt does not', () => {
  const failing = receiptWorkspace({ forced: false, passed: false });
  const failingTask = reviewTask({
    metadata: { latest_agent_proof: failing.proof },
    review: { proof: failing.proof },
  });
  failingTask.workspace_root = failing.root;
  const blocked = evaluateAutoAccept(failingTask, { acceptAll: true });
  assert.equal(blocked.eligible, false);
  assert.equal(blocked.reason, 'receipt_verifier_failed');

  const green = receiptWorkspace({ forced: false, passed: true });
  const greenTask = reviewTask({
    metadata: { latest_agent_proof: green.proof },
    review: { proof: green.proof },
  });
  greenTask.workspace_root = green.root;
  const allowed = evaluateAutoAccept(greenTask, { acceptAll: true, executeVerify: false });
  assert.equal(allowed.eligible, true);
});

test('rejects proof that names an open draft PR boundary', () => {
  const proof = 'PR #1611 is still OPEN and draft=true, mergedAt=null. git diff --check passed.';
  const result = evaluateAutoAccept(reviewTask({
    metadata: { latest_agent_proof: proof },
    review: { proof },
  }));
  assert.equal(result.eligible, false);
  assert.equal(result.reason, 'proof_unmerged_or_draft_pr_boundary');
  assert.match(result.next_action, /revise/);
});

test('rejects proof that names a closed unmerged PR boundary', () => {
  const proof = 'PR #1585 is CLOSED with mergedAt=null after json.tool passed and git diff --check passed.';
  const result = evaluateAutoAccept(reviewTask({
    metadata: { latest_agent_proof: proof, agent_review_pass_count: 3 },
    review: { proof, agent_review_pass_count: 3 },
    events: [{ event_type: 'proof_ready', actor: 'codex' }],
  }));
  assert.equal(result.eligible, false);
  assert.equal(result.reason, 'proof_unmerged_or_draft_pr_boundary');
});

test('rejects stale proof that uses a bare PR number reference', () => {
  const proof = 'Verified #1600 remains OPEN/draft/CLEAN at head be8797f. git diff --check passed.';
  const result = evaluateAutoAccept(reviewTask({
    metadata: { latest_agent_proof: proof },
    review: { proof },
  }));
  assert.equal(result.eligible, false);
  assert.equal(result.reason, 'proof_unmerged_or_draft_pr_boundary');
});

test('reports PR boundary before generic weak proof', () => {
  const proof = 'Verified #1595 remains OPEN draft CLEAN for the canonical replacement.';
  const result = evaluateAutoAccept(reviewTask({
    metadata: { latest_agent_proof: proof },
    review: { proof },
  }));
  assert.equal(result.eligible, false);
  assert.equal(result.reason, 'proof_unmerged_or_draft_pr_boundary');
});

test('allows merged proof that explains the rejected PR boundary terms', () => {
  const proof = [
    'Merged PR #78 at origin/master commit 7944f271.',
    'Changed evaluator tests to reject proof text that names open draft, draft=true, isDraft=true, mergedAt=null, or closed-unmerged PR boundaries.',
    'git diff --check passed.',
  ].join(' ');
  const result = evaluateAutoAccept(reviewTask({
    metadata: { latest_agent_proof: proof, agent_review_pass_count: 3 },
    review: { proof, agent_review_pass_count: 3 },
    events: [
      { event_type: 'proof_ready', actor: 'codex' },
      { event_type: 'reviewed', actor: 'validator' },
    ],
  }));
  assert.equal(result.eligible, true);
  assert.equal(result.policy, 'strict_verify');
});

// A flight leaves a protected-lane fix as an open pull request for a person, and
// task ready writes that pull request onto the row: state open, no merge commit.
// The proof says "not merged: ... waits for a person", which the text check above
// does not read as an unmerged pull request, so the row's own field decides.
const HELD_URL = 'https://github.example/repo/pull/77';
const HELD_PROOF = `Built by codex engine via atris engine dispatch. This task sits in the protected feedback lane, so it was not merged: pull request ${HELD_URL} waits for a person to land it. The declared verifier passed (exit 0). Verify output: # tests 3 # pass 3 # fail 0. Receipt saved at atris/runs/dispatch.json.`;
const OPEN_PULL_REQUEST = { state: 'open', number: 77, url: HELD_URL };
const MERGED_PULL_REQUEST = { state: 'merged', number: 77, url: HELD_URL, merge_commit: '93b6d4bcf66276bbd6a53aebe72ab48bf9a7b136', merged_at: '2026-10-31T02:10:45Z' };

test('a message about a branch is never a submission or a merge record', () => {
  const events = [
    { event_type: 'claimed', actor: 'builder' },
    { event_type: 'message', actor: 'builder', payload: { content: 'Branch old, PR ' + HELD_URL + ' was unrelated.' } },
    { event_type: 'proof_ready', actor: 'builder', payload: {} },
  ];
  const refusal = metadata => openPullRequestRefusal(reviewTask({ events, metadata }), 'T');
  assert.equal(refusal({ built_by: 'builder' }), null);
  assert.equal(refusal({ pull_request: OPEN_PULL_REQUEST }).reason, 'pull_request_open');
  assert.equal(refusal({ pull_request: MERGED_PULL_REQUEST }), null);
});

function heldTask(pullRequest, { tag = 'feedback', proof = HELD_PROOF, events } = {}) {
  // Keep the receipt valid so these cases isolate pull request state.
  const runs = path.join(isolatedWorkspaceRoot(), 'atris', 'runs');
  fs.mkdirSync(runs, { recursive: true });
  fs.writeFileSync(path.join(runs, 'dispatch.json'), JSON.stringify({
    schema: 'atris.dispatch_receipt.v1',
    result: { kind: 'dispatch_held_for_review', passed: true, verifier_result: { passed: true, status: 0 } },
  }));
  return reviewTask({
    tag,
    metadata: { latest_agent_proof: proof, ...(pullRequest ? { pull_request: pullRequest } : {}) },
    review: { proof },
    ...(events ? { events } : {}),
  });
}

const EVERY_MODE = [
  ['certified, protected lane allowed', { includeProtected: true }],
  ['accept-all, protected lane allowed', { acceptAll: true, includeProtected: true }],
];

test('a job whose pull request is still open never auto-accepts, in any mode, and its proof text alone would not have said so', () => {
  // The same job with no pull request on the row is landable: the proof text is not what blocks it.
  for (const [label, options] of EVERY_MODE) {
    const control = evaluateAutoAccept(heldTask(null), { ...options, executeVerify: false });
    assert.equal(control.eligible, true, `${label}: ${JSON.stringify(control)}`);
  }
  for (const [label, options] of EVERY_MODE) {
    const result = evaluateAutoAccept(heldTask(OPEN_PULL_REQUEST), { ...options, executeVerify: false });
    assert.equal(result.eligible, false, label);
    assert.equal(result.reason, 'pull_request_open', label);
    assert.deepEqual(result.pull_request, OPEN_PULL_REQUEST, label);
    assert.match(result.next_action, /a person lands the pull request/, label);
  }
  // A safe lane gets the same answer.
  const safe = evaluateAutoAccept(heldTask(OPEN_PULL_REQUEST, { tag: 'self-improve' }), { acceptAll: true, executeVerify: false });
  assert.equal(safe.reason, 'pull_request_open');
});

test('an open pull request on the row beats a proof that reads as merged; a merge record on the row frees it', () => {
  const mergedLooking = 'Merged PR #78 at origin/master commit 7944f271. git diff --check passed. npm run test:team-overall passed.';
  const stillOpen = evaluateAutoAccept(heldTask(OPEN_PULL_REQUEST, { proof: mergedLooking }), { acceptAll: true, includeProtected: true, executeVerify: false });
  assert.equal(stillOpen.reason, 'pull_request_open');
  // The state is read in any case, whichever tool wrote it.
  const shouting = evaluateAutoAccept(heldTask({ ...OPEN_PULL_REQUEST, state: 'OPEN' }), { acceptAll: true, includeProtected: true, executeVerify: false });
  assert.equal(shouting.reason, 'pull_request_open');

  for (const merged of [MERGED_PULL_REQUEST, { ...OPEN_PULL_REQUEST, merge_commit: MERGED_PULL_REQUEST.merge_commit }, { ...OPEN_PULL_REQUEST, merged_at: MERGED_PULL_REQUEST.merged_at }]) {
    const result = evaluateAutoAccept(heldTask(merged), { acceptAll: true, includeProtected: true, executeVerify: false });
    assert.equal(result.eligible, true, JSON.stringify(merged));
  }
});

test('the open pull request is read from the newest proof event when the row has none, and the protected lane still reports first', () => {
  const proofReady = (pull_request) => ({ event_type: 'proof_ready', actor: 'fleet-codex', payload: pull_request ? { pull_request } : {} });
  const reviewed = { event_type: 'reviewed', actor: 'validator' };
  const options = { acceptAll: true, includeProtected: true, executeVerify: false };

  // A row written before the row kept it: the proof event names it.
  const fromEvents = evaluateAutoAccept(heldTask(null, { events: [proofReady(OPEN_PULL_REQUEST), reviewed] }), options);
  assert.equal(fromEvents.reason, 'pull_request_open');
  // A later review pass that names none leaves the pull request on file open.
  const afterReview = evaluateAutoAccept(heldTask(null, { events: [proofReady(OPEN_PULL_REQUEST), proofReady(null), reviewed] }), options);
  assert.equal(afterReview.reason, 'pull_request_open');
  // The newest word wins: a recorded merge after the open one.
  const merged = evaluateAutoAccept(heldTask(null, { events: [proofReady(OPEN_PULL_REQUEST), proofReady(MERGED_PULL_REQUEST), reviewed] }), options);
  assert.equal(merged.eligible, true, JSON.stringify(merged));

  // Without --include-protected the lane is still what the "waiting on you" list reads.
  const lane = evaluateAutoAccept(heldTask(OPEN_PULL_REQUEST), { acceptAll: true, executeVerify: false });
  assert.equal(lane.reason, 'denied_tag_feedback');
});

// A held job can be sent back to open when its pull request is closed without merging.
// Reopening wipes the row's pull request and starts the job over, so what the event
// history said before the latest reopen is about an attempt that is over.
const REOPENED = { event_type: 'reopened', actor: 'keshav', payload: { previous_status: 'review', reason: 'the pull request was closed without merging' } };
const OTHER_PULL_REQUEST = { state: 'open', number: 78, url: 'https://github.example/repo/pull/78' };

test('after a held job is reopened, a new proof that names no pull request is judged on its own, not on the old open one', () => {
  const proofReady = (pull_request) => ({ event_type: 'proof_ready', actor: 'fleet-codex', payload: pull_request ? { pull_request } : {} });
  const reviewed = { event_type: 'reviewed', actor: 'validator' };
  const options = { acceptAll: true, includeProtected: true, executeVerify: false };

  // The original held case is still held: the open pull request, no reopen, so the old word stands.
  const held = evaluateAutoAccept(heldTask(null, { events: [proofReady(OPEN_PULL_REQUEST), reviewed] }), options);
  assert.equal(held.reason, 'pull_request_open');

  // Reopened, then a new proof with no pull request: the old open one is not this attempt's.
  const afterReopen = evaluateAutoAccept(heldTask(null, { events: [proofReady(OPEN_PULL_REQUEST), REOPENED, proofReady(null), reviewed] }), options);
  assert.equal(afterReopen.eligible, true, JSON.stringify(afterReopen));
  // The reopen alone is enough: before any new proof there is nothing to hold it.
  const justReopened = evaluateAutoAccept(heldTask(null, { events: [proofReady(OPEN_PULL_REQUEST), REOPENED, reviewed] }), options);
  assert.equal(justReopened.eligible, true, JSON.stringify(justReopened));

  // A new attempt that opens its own pull request is held again, by the new one.
  const reheld = evaluateAutoAccept(heldTask(null, { events: [proofReady(OPEN_PULL_REQUEST), REOPENED, proofReady(OTHER_PULL_REQUEST), reviewed] }), options);
  assert.equal(reheld.reason, 'pull_request_open');
  assert.deepEqual(reheld.pull_request, OTHER_PULL_REQUEST);
  // Only the latest reopen counts, however many came before it.
  const reopenedTwice = evaluateAutoAccept(heldTask(null, { events: [proofReady(OPEN_PULL_REQUEST), REOPENED, proofReady(OTHER_PULL_REQUEST), REOPENED, proofReady(null), reviewed] }), options);
  assert.equal(reopenedTwice.eligible, true, JSON.stringify(reopenedTwice));

  // The row is newer than any reopen (a reopen clears it), so a pull request on the row always holds.
  const rowWins = evaluateAutoAccept(heldTask(OTHER_PULL_REQUEST, { events: [proofReady(OPEN_PULL_REQUEST), REOPENED, proofReady(OTHER_PULL_REQUEST), reviewed] }), options);
  assert.equal(rowWins.reason, 'pull_request_open');
  assert.deepEqual(rowWins.pull_request, OTHER_PULL_REQUEST);

  // A send-back for changes is not a reopen: the pull request is still open, and the old word stands.
  const revision = { event_type: 'revision_requested', actor: 'keshav', payload: { note: 'tighten the copy' } };
  const revised = evaluateAutoAccept(heldTask(null, { events: [proofReady(OPEN_PULL_REQUEST), revision, proofReady(null), reviewed] }), options);
  assert.equal(revised.reason, 'pull_request_open');
});

test('one refusal for an open pull request is shared by every path that accepts without a person', () => {
  const ref = 'OBL-TEST';
  const refusal = openPullRequestRefusal(heldTask(OPEN_PULL_REQUEST), ref);
  assert.deepEqual(refusal, {
    eligible: false,
    ref,
    reason: 'pull_request_open',
    pull_request: OPEN_PULL_REQUEST,
    next_action: 'a person lands the pull request, then accepts the job with `atris task accept <ref> --as <human>`',
  });
  // It is the very answer the evaluator gives.
  const evaluated = evaluateAutoAccept(heldTask(OPEN_PULL_REQUEST), { acceptAll: true, includeProtected: true, executeVerify: false });
  assert.deepEqual(evaluated, refusal);
  // Nothing open, nothing to refuse: no pull request, a merged one, or one that names a merge.
  assert.equal(openPullRequestRefusal(heldTask(null), ref), null);
  assert.equal(openPullRequestRefusal(heldTask(MERGED_PULL_REQUEST), ref), null);
  assert.equal(openPullRequestRefusal(heldTask({ ...OPEN_PULL_REQUEST, merged_at: MERGED_PULL_REQUEST.merged_at }), ref), null);
  assert.equal(openPullRequestRefusal(null, ref), null);
});

test('rejects single actor with only two passes', () => {
  const result = evaluateAutoAccept(reviewTask({
    events: [{ event_type: 'proof_ready', actor: 'codex' }],
  }));
  assert.equal(result.eligible, false);
  assert.equal(result.reason, 'probation_needs_review');
});

test('casing and spacing tricks do not fake a second reviewer', () => {
  const result = evaluateAutoAccept(reviewTask({
    events: [
      { event_type: 'proof_ready', actor: 'codex' },
      { event_type: 'reviewed', actor: ' Codex ' },
    ],
  }));
  assert.equal(result.eligible, false);
  assert.equal(result.reason, 'probation_needs_review');
});

test('probation actor is held back without an independent review', () => {
  const result = evaluateAutoAccept(reviewTask({
    metadata: { executed_by: 'new-engine' },
    events: [{ event_type: 'proof_ready', actor: 'new-engine' }],
  }), { acceptAll: true });
  assert.equal(result.eligible, false);
  assert.equal(result.reason, 'probation_needs_review');
});

test('standard actor gets a strict verifier rerun under acceptAll', () => {
  const task = reviewTask({
    metadata: { executed_by: 'standard-engine', verify: 'pytest tests/' },
  });
  task.workspace_root = trustRoot('standard-engine', 7, 3);
  const result = evaluateAutoAccept(task, { acceptAll: true });
  assert.equal(result.eligible, false);
  assert.equal(result.reason, 'verify_command_not_allowed');
});

test('strict verify rejects compound shell commands', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-verify-'));
  const target = path.join(dir, 'pwned');
  const result = runVerifyCommand(`node --check lib/auto-accept-certified.js; echo pwned > ${target}`, process.cwd());
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'verify_command_not_allowed');
  assert.equal(fs.existsSync(target), false);
});

test('strict verify parser rejects path and npm config escapes', () => {
  assert.deepEqual(parseVerifyCommand('node --check lib/auto-accept-certified.js'), {
    ok: true,
    argv: ['node', '--check', 'lib/auto-accept-certified.js'],
  });
  assert.deepEqual(parseVerifyCommand('node --test --test-name-pattern=lineage test/commands.test.js'), {
    ok: true,
    argv: ['node', '--test', '--test-name-pattern=lineage', 'test/commands.test.js'],
  });
  assert.deepEqual(parseVerifyCommand('node bin/atris.js clean --dry-run --json'), {
    ok: true,
    argv: ['node', 'bin/atris.js', 'clean', '--dry-run', '--json'],
  });
  assert.equal(parseVerifyCommand('node bin/atris.js clean --json').ok, false);
  assert.equal(parseVerifyCommand('node bin/atris.js task accept CLI-1').ok, false);
  assert.equal(parseVerifyCommand('node scripts/../../tmp/pwn.js').ok, false);
  assert.equal(parseVerifyCommand('node --test ../../tmp/pwn.js').ok, false);
  assert.equal(parseVerifyCommand('npm run --script-shell=/bin/sh').ok, false);
  assert.equal(parseVerifyCommand('npm run test --prefix=/tmp/evil').ok, false);
  assert.equal(parseVerifyCommand('npm test --script-shell=scripts/malsh').ok, false);
  assert.equal(parseVerifyCommand('tsc --project=/tmp/evil/tsconfig.json').ok, false);
  assert.equal(parseVerifyCommand('git diff --check --output=/tmp/x').ok, false);
  assert.equal(parseVerifyCommand('node --test --test-reporter-destination=/tmp/x').ok, false);
  assert.equal(parseVerifyCommand('node --check --require=/tmp/pwn.js').ok, false);
  assert.equal(parseVerifyCommand('node --check file:///tmp/pwn.js').ok, false);
});

test('strict verify parser accepts mission-style file checks and rejects unsafe test shapes', () => {
  assert.deepEqual(parseVerifyCommand('test -s atris/team/researcher/casa-naranja/week-one.md'), {
    ok: true,
    argv: ['test', '-s', 'atris/team/researcher/casa-naranja/week-one.md'],
  });
  assert.deepEqual(parseVerifyCommand('test -f atris/runs/receipt.json'), {
    ok: true,
    argv: ['test', '-f', 'atris/runs/receipt.json'],
  });
  assert.equal(parseVerifyCommand('test -s /etc/passwd').ok, false);
  assert.equal(parseVerifyCommand('test -s ../outside.md').ok, false);
  assert.equal(parseVerifyCommand('test -e atris/runs').ok, false);
  assert.equal(parseVerifyCommand('test -s a.md -o -s b.md').ok, false);
  assert.equal(parseVerifyCommand('test -s').ok, false);
});

test('strict verify parser accepts quoted node test filters without enabling shell operators', () => {
  const command = "node --test --test-name-pattern='update and sync --help|upgrade --help|help invocations skip background' test/commands.test.js";
  assert.deepEqual(parseVerifyCommand(command), {
    ok: true,
    argv: [
      'node',
      '--test',
      '--test-name-pattern=update and sync --help|upgrade --help|help invocations skip background',
      'test/commands.test.js',
    ],
  });
  assert.equal(parseVerifyCommand("node --test --test-name-pattern='safe' | touch pwned test/commands.test.js").ok, false);
  assert.equal(parseVerifyCommand("node --test --test-name-pattern='unterminated test/commands.test.js").ok, false);
});

test('verify honors ATRIS_VERIFY_TIMEOUT_MS instead of a flat 120s ceiling', () => {
  const root = isolatedWorkspaceRoot();
  fs.mkdirSync(path.join(root, 'scripts'), {recursive:true});
  fs.writeFileSync(path.join(root, 'scripts', 'stop.cjs'), "process.kill(process.pid, 'SIGTERM');");
  const cancelled = runVerifyCommand('node scripts/stop.cjs', root);
  assert.equal(cancelled.unrunnable_cause, 'verify_terminated_SIGTERM');
  assert.equal(cancelled.signal, 'SIGTERM');
  const key = 'ATRIS_VERIFY_TIMEOUT_MS';
  const prior = process.env[key];
  // Use a fixed delay instead of assuming an unrelated suite takes a second.
  fs.mkdirSync(path.join(root, 'test'), { recursive: true });
  fs.writeFileSync(path.join(root, 'test', 'slow.test.js'),
    "require('node:test')('slow', () => new Promise(resolve => setTimeout(resolve, 3000)));\n");
  process.env[key] = '1000';
  try {
    const slow = runVerifyCommand('node --test test/slow.test.js', root);
    assert.equal(slow.ok, false);
    assert.equal(slow.reason, 'verify_unrunnable');
    assert.equal(slow.unrunnable_cause, 'verify_timed_out');
    assert.equal(slow.alarm, true);
  } finally {
    if (prior === undefined) delete process.env[key];
    else process.env[key] = prior;
  }
});

test('strict verify runtime passes a quoted alternation directly to node without a shell', () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-node-pattern-'));
  const testsDir = path.join(workspace, 'test');
  const target = path.join(workspace, 'pwned');
  fs.mkdirSync(testsDir, { recursive: true });
  fs.writeFileSync(
    path.join(testsDir, 'sample.test.js'),
    "const test = require('node:test'); test('safe', () => {});\n",
  );
  const result = runVerifyCommand(
    `node --test --test-name-pattern='safe|touch ${target}' test/sample.test.js`,
    workspace,
  );
  assert.equal(result.ok, true, result.stderr);
  assert.equal(fs.existsSync(target), false);
});

test('strict verify parser allows safe backend python commands with cd and env', () => {
  const commands = [
    'cd backend && OFFLINE_MODE=1 ../venv/bin/python -m pytest tests/test_api_tracking_service.py tests/test_api_key_usage.py -q',
    'cd backend && OFFLINE_MODE=1 ../venv/bin/python -m pytest tests/test_api_tracking_service.py -q',
    'cd backend && /Users/keshavrao/arena/atrisos-backend/venv/bin/python -m pytest tests/test_org_decision_loop.py -q',
    '/Users/keshavrao/arena/atrisos-backend/venv/bin/python scripts/measure_reward_ab.py',
  ];

  for (const command of commands) {
    assert.equal(parseVerifyCommand(command).ok, true, command);
  }

  assert.deepEqual(parseVerifyCommand(commands[0]), {
    ok: true,
    cwd: 'backend',
    env: { OFFLINE_MODE: '1' },
    argv: [
      '../venv/bin/python',
      '-m',
      'pytest',
      'tests/test_api_tracking_service.py',
      'tests/test_api_key_usage.py',
      '-q',
    ],
  });
});

test('strict verify parser rejects unsafe python command forms', () => {
  const denied = [
    'python -c "print(1)"',
    'cd .. && python -m pytest x',
    'cd backend; python -m pytest x',
    'python -m pytest tests/a.py && rm -rf /',
    'FOO=$(whoami) python -m pytest t.py',
    'python -m pytest tests/a.py `whoami`',
    'python -m pytest tests/a.py | cat',
    'python -m pytest tests/a.py; rm -rf /',
    '/usr/bin/python -m pytest tests/a.py',
  ];

  for (const command of denied) {
    assert.equal(parseVerifyCommand(command).ok, false, command);
  }
});

test('strict verify runtime uses cd cwd and env assignments without a shell', () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-verify-workspace-'));
  const scriptsDir = path.join(workspace, 'backend', 'scripts');
  fs.mkdirSync(scriptsDir, { recursive: true });
  fs.writeFileSync(
    path.join(scriptsDir, 'check-env.js'),
    'if (process.env.OFFLINE_MODE !== "1") process.exit(7);\n',
  );

  const result = runVerifyCommand('cd backend && OFFLINE_MODE=1 node scripts/check-env.js', workspace);
  assert.equal(result.ok, true);
  assert.equal(result.reason, 'verify_passed');
});

test('strict verify runtime rejects absolute venv python outside the workspace arena', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-verify-boundary-'));
  const workspace = path.join(root, 'arena', 'workspace');
  const outsidePython = path.join(root, 'outside', 'venv', 'bin', 'python');
  fs.mkdirSync(workspace, { recursive: true });
  const command = `${outsidePython} -m pytest tests/a.py`;

  assert.equal(parseVerifyCommand(command).ok, true);
  const result = runVerifyCommand(command, workspace);
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'verify_command_not_allowed');
});

test('strict verify parser allows bounded git worktree diff checks', () => {
  const sibling = path.join(os.tmpdir(), 'sibling-worktree');
  const parsed = parseVerifyCommand(`git -C ${sibling} diff --check origin/master^ origin/master`);
  assert.deepEqual(parsed, {
    ok: true,
    argv: ['git', '-C', sibling, 'diff', '--check', 'origin/master^', 'origin/master'],
  });
  assert.deepEqual(parseVerifyCommand('git diff --check HEAD~1 HEAD'), {
    ok: true,
    argv: ['git', 'diff', '--check', 'HEAD~1', 'HEAD'],
  });
  assert.equal(parseVerifyCommand('git -C ../../outside diff --check').ok, false);
  assert.equal(parseVerifyCommand('git -C /tmp/evil diff --check --output=/tmp/x').ok, false);
});

test('strict verify runtime blocks git -C outside the workspace parent', () => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-verify-parent-'));
  const workspace = path.join(parent, 'workspace');
  const sibling = path.join(parent, 'sibling');
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-verify-outside-'));
  fs.mkdirSync(workspace);
  fs.mkdirSync(sibling);

  const allowed = runVerifyCommand(`git -C ${sibling} diff --check`, workspace);
  assert.notEqual(allowed.reason, 'verify_command_not_allowed');

  const denied = runVerifyCommand(`git -C ${outside} diff --check`, workspace);
  assert.equal(denied.ok, false);
  assert.equal(denied.reason, 'verify_command_not_allowed');
});

test('acceptAll: only protected lanes and hard evidence block; certification does not', () => {
  // no certification, one actor, weak proof, no verify command — lands
  const bare = reviewTask({
    metadata: { agent_certified: false, agent_review_pass_count: 1, latest_agent_proof: '', verify: undefined },
    review: { agent_certified: false, agent_review_pass_count: 1, proof: '' },
  });
  delete bare.metadata.verify;
  bare.claimed_by = 'trusted-member';
  bare.workspace_root = trustRoot('trusted-member');
  const landed = evaluateAutoAccept(bare, { acceptAll: true });
  assert.equal(landed.eligible, true);
  assert.equal(landed.policy, 'all_but_protected');

  // protected lane still waits for a human
  const billing = evaluateAutoAccept({ ...bare, tag: 'billing' }, { acceptAll: true });
  assert.equal(billing.eligible, false);
  assert.equal(billing.reason, 'denied_tag_billing');

  // a proof naming an unmerged draft PR still blocks
  const draft = evaluateAutoAccept(reviewTask({
    metadata: { latest_agent_proof: 'Opened PR #42, currently open draft awaiting review.', verify: undefined },
  }), { acceptAll: true });
  assert.equal(draft.eligible, false);
  assert.equal(draft.reason, 'proof_unmerged_or_draft_pr_boundary');

  // a recorded check that FAILS still blocks (absence of one does not)
  const failing = evaluateAutoAccept(reviewTask({
    metadata: { verify: 'node --check does-not-exist.js' },
  }), { acceptAll: true });
  assert.equal(failing.eligible, false);
  assert.equal(failing.reason, 'verify_failed');
});

test('denied lanes match tag variants: plurals, compounds, whitespace', () => {
  for (const [tag, lane] of [['deploys', 'deploy'], ['infra-deploy', 'deploy'], [' Billing ', 'billing'], ['customer-facing', 'customer']]) {
    const loose = evaluateAutoAccept({ ...reviewTask(), tag }, { acceptAll: true });
    assert.equal(loose.eligible, false, `acceptAll should deny tag '${tag}'`);
    assert.equal(loose.reason, `denied_tag_${lane}`);
    const strict = evaluateAutoAccept({ ...reviewTask(), tag });
    assert.equal(strict.eligible, false, `certified mode should deny tag '${tag}'`);
    assert.equal(strict.reason, `denied_tag_${lane}`);
  }
  // an unrelated compound is not swallowed by the word matcher
  const fine = evaluateAutoAccept({ ...reviewTask(), tag: 'self-improve' }, { acceptAll: true });
  assert.equal(fine.eligible, true);
});

test('untagged personal money and people work waits for human approval', () => {
  const { sniffedProtectedLane, protectedLaneOf } = require('../lib/auto-accept-certified');
  const cases = [
    ['Verify United certificate and prepare remaining expense recovery', 'money'],
    ['Find more money Keshav can recover from personal Gmail', 'money'],
    ...['refund', 'reimbursement', 'payment', 'cash', 'bank', 'venmo', 'zelle', 'tax'].map(term => [`Review ${term} recovery`, 'money']),
    ...['imessage', 'text message', 'send a text', 'reply to', 'outreach', 'cold email', 'send to', 'dm '].map(term => [`Prepare ${term} Sam`, 'customer']),
  ];
  for (const [title, lane] of cases) {
    const task = { ...reviewTask(), title, tag: null };
    assert.equal(sniffedProtectedLane(task)?.lane, lane, title);
    assert.equal(protectedLaneOf(task), lane, title);
    const result = evaluateAutoAccept(task, { acceptAll: true, executeVerify: false });
    assert.equal(result.eligible, false, title);
    assert.equal(result.reason, 'untagged_protected_lane_text', title);
    assert.equal(result.declared_lane, lane, title);
  }
});

test('protected text matches word starts instead of ordinary word fragments', () => {
  const { sniffedProtectedLane } = require('../lib/auto-accept-certified');
  for (const title of ['Fix syntax error in parser', 'Improve cache rendering', 'Fix estripe parsing', 'Fix adm panel']) {
    const task = { ...reviewTask(), title, tag: null };
    assert.equal(sniffedProtectedLane(task), null, title);
    assert.equal(evaluateAutoAccept(task, { acceptAll: true, executeVerify: false }).eligible, true, title);
  }
  assert.equal(sniffedProtectedLane({ title: 'FIX: TAX recovery' })?.lane, 'money');
  assert.equal(sniffedProtectedLane({ title: 'Draft reply', objective: 'Request the expense refund.' })?.lane, 'money');
});

test('acceptAll: a check pointing at a vanished worktree blocks; an un-runnable check does not', () => {
  const gone = evaluateAutoAccept(reviewTask({
    metadata: { verify: 'git -C reaped-away-worktree diff --check' },
  }), { acceptAll: true });
  assert.equal(gone.eligible, false);
  assert.equal(gone.reason, 'verify_worktree_missing');

  const trusted = reviewTask({
    metadata: { verify: 'pytest tests/' },
  });
  trusted.claimed_by = 'trusted-member';
  trusted.workspace_root = trustRoot('trusted-member');
  const notAllowed = evaluateAutoAccept(trusted, { acceptAll: true });
  assert.equal(notAllowed.eligible, true);
});

test('acceptAll: a check whose cd workdir was reaped blocks instead of landing unchecked', () => {
  const trusted = reviewTask({
    metadata: { verify: 'cd reaped-away-dir && npm test' },
  });
  trusted.claimed_by = 'trusted-member';
  trusted.workspace_root = trustRoot('trusted-member');
  const gone = evaluateAutoAccept(trusted, { acceptAll: true });
  assert.equal(gone.eligible, false);
  assert.equal(gone.reason, 'verify_workdir_missing');
});

// Pre-land hygiene gate (lesson: engine-dead-exports): a dead export used to
// surface only after landing, when the full suite's repo-hygiene ratchet went
// red on master. The gate now runs the same detector before landing.
function hygieneWorkspace({ orphan }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-hygiene-gate-'));
  fs.mkdirSync(path.join(root, 'test'), { recursive: true });
  fs.writeFileSync(path.join(root, 'test', 'repo-hygiene.test.js'), '// ratchet marker\n');
  fs.mkdirSync(path.join(root, 'commands'), { recursive: true });
  fs.mkdirSync(path.join(root, 'bin'), { recursive: true });
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'fixture', bin: { fx: 'bin/cli.js' } }));
  const helper = orphan
    ? 'function usedHelper() { return 1; }\nfunction strandedHelper() { return 2; }\nmodule.exports = {\n  usedHelper,\n  strandedHelper,\n};\n'
    : 'function usedHelper() { return 1; }\nmodule.exports = {\n  usedHelper,\n};\n';
  fs.writeFileSync(path.join(root, 'commands', 'util.js'), helper);
  fs.writeFileSync(path.join(root, 'bin', 'cli.js'), '#!/usr/bin/env node\nconst { usedHelper } = require("../commands/util.js");\nconsole.log(usedHelper());\n');
  return root;
}

test('a dead export blocks the landing gate before landing, in both lanes', () => {
  const root = hygieneWorkspace({ orphan: true });
  const task = reviewTask({ metadata: { verify: 'node --check commands/util.js' } });
  task.workspace_root = root;

  const certified = evaluateAutoAccept(task);
  assert.equal(certified.eligible, false);
  assert.equal(certified.reason, 'dead_exports');
  assert.match(certified.message, /fails right after landing/);
  assert.deepEqual(certified.offenders, ['commands/util.js → strandedHelper']);

  const acceptAll = evaluateAutoAccept(task, { acceptAll: true });
  assert.equal(acceptAll.eligible, false);
  assert.equal(acceptAll.reason, 'dead_exports');
});

test('a clean ratchet repo lands; repos without the ratchet are untouched', () => {
  const clean = hygieneWorkspace({ orphan: false });
  const task = reviewTask({ metadata: { verify: 'node --check commands/util.js' } });
  task.workspace_root = clean;
  const landed = evaluateAutoAccept(task);
  assert.equal(landed.eligible, true, JSON.stringify(landed));

  const noRatchet = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-hygiene-plain-'));
  const gate = repoHygieneGate(noRatchet);
  assert.equal(gate.ok, true);
  assert.equal(gate.skipped, true);
});

function candidateGateWorkspace() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-candidate-gate-'));
  fs.mkdirSync(path.join(root, 'docs'), { recursive: true });
  fs.writeFileSync(path.join(root, 'verify.js'), 'process.exit(0);\n');
  return root;
}

function candidateGateTask(root, files) {
  const task = reviewTask({
    metadata: {
      verify: 'node --check verify.js',
      changed_files: files,
    },
  });
  task.workspace_root = root;
  return task;
}

test('touched markdown with an em dash is refused with its rule and location', (t) => {
  const root = candidateGateWorkspace();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const emDash = String.fromCharCode(0x2014);
  fs.writeFileSync(path.join(root, 'docs', 'landing.md'), `# fixture\nlanding${emDash}proof\n`);

  const result = evaluateAutoAccept(candidateGateTask(root, ['docs/landing.md']));

  assert.equal(result.eligible, false);
  assert.equal(result.reason, 'slop_gate');
  assert.deepEqual(result.rules, ['em-dash']);
  assert.deepEqual(result.offenders, ['docs/landing.md:2 em-dash']);
  assert.deepEqual(result.findings[0], {
    file: 'docs/landing.md',
    line: 2,
    rule: 'em-dash',
    severity: 'warn',
  });
});

test('slop in an untouched file does not block a scoped landing', (t) => {
  const root = candidateGateWorkspace();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const emDash = String.fromCharCode(0x2014);
  fs.writeFileSync(path.join(root, 'docs', 'old-debt.md'), `old${emDash}debt\n`);
  fs.writeFileSync(path.join(root, 'docs', 'landing.md'), '# clean candidate\n');

  const result = evaluateAutoAccept(candidateGateTask(root, ['docs/landing.md']));

  assert.equal(result.eligible, true, JSON.stringify(result));
  assert.deepEqual(result.candidate_gate.paths, ['docs/landing.md']);
  assert.equal(result.candidate_gate.advisory_only, false);
});

test('ambiguous candidate scope stays advisory instead of scanning repo debt', (t) => {
  const root = candidateGateWorkspace();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const emDash = String.fromCharCode(0x2014);
  fs.writeFileSync(path.join(root, 'docs', 'old-debt.md'), `old${emDash}debt\n`);
  const task = candidateGateTask(root, []);
  delete task.metadata.changed_files;

  const result = evaluateAutoAccept(task);

  assert.equal(result.eligible, true, JSON.stringify(result));
  assert.equal(result.candidate_gate.advisory_only, true);
  assert.equal(result.candidate_gate.advisories[0].reason, 'candidate_scope_unknown');
});

test('a failing detector-backed lesson refuses the touched work by lesson id', (t) => {
  const root = candidateGateWorkspace();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'atris'), { recursive: true });
  fs.mkdirSync(path.join(root, 'scripts'), { recursive: true });
  fs.writeFileSync(path.join(root, 'docs', 'landing.md'), '# candidate\n');
  fs.writeFileSync(path.join(root, 'scripts', 'lesson-detector.js'), 'process.exit(1);\n');
  fs.writeFileSync(path.join(root, 'atris', 'lessons.json'), JSON.stringify({
    'plain-landing-copy': {
      applies_to: ['docs/landing.md'],
      detector: 'node scripts/lesson-detector.js',
      status: 'resolved',
    },
  }));

  const result = evaluateAutoAccept(candidateGateTask(root, ['docs/landing.md']));

  assert.equal(result.eligible, false);
  assert.equal(result.reason, 'lesson_gate');
  assert.equal(result.lesson_id, 'plain-landing-copy');
  assert.deepEqual(result.lesson_ids, ['plain-landing-copy']);
  assert.equal(result.lessons[0].exit_code, 1);
});

test('a matching detectorless lesson remains advisory', (t) => {
  const root = candidateGateWorkspace();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'atris'), { recursive: true });
  fs.writeFileSync(path.join(root, 'docs', 'landing.md'), '# candidate\n');
  fs.writeFileSync(path.join(root, 'atris', 'lessons.json'), JSON.stringify({
    'human-copy-review': {
      applies_to: ['docs/landing.md'],
      status: 'observed',
    },
  }));

  const result = evaluateAutoAccept(candidateGateTask(root, ['docs/landing.md']));

  assert.equal(result.eligible, true, JSON.stringify(result));
  assert.deepEqual(result.candidate_gate.advisories, [{
    reason: 'lesson_has_no_detector',
    lesson_id: 'human-copy-review',
    matched_path: 'docs/landing.md',
  }]);
});

test('re-entrancy: a verify refuses to run when ATRIS_VERIFY_IN_PROGRESS is set', () => {
  const key = 'ATRIS_VERIFY_IN_PROGRESS';
  const prior = process.env[key];
  process.env[key] = '1';
  try {
    const result = runVerifyCommand('node --check lib/auto-accept-certified.js', process.cwd());
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'verify_unrunnable');
    assert.equal(result.unrunnable_cause, 'verify_reentrant');
    assert.equal(result.alarm, true);
  } finally {
    if (prior === undefined) delete process.env[key];
    else process.env[key] = prior;
  }
});




// Members join checks with `&&`; 78 waiting reviews were refused for it on
// 2026-10-01 even when every step was allowed on its own.
test('verify chains: allowed only when every step is allowed on its own', () => {
  const allowed = [
    'npm run test:a && node scripts/test-b.mjs',
    'cd sub && node scripts/a.mjs && npm test',
    'node --check lib/a.js && git diff --check',
    Array.from({ length: 9 }, () => 'node --check lib/a.js').join(' && '),
  ];
  const refused = [
    'node scripts/a.mjs && rm -rf /',
    'node scripts/a.mjs & node scripts/b.mjs',
    'node scripts/a.mjs || true',
    'node scripts/a.mjs && cd .. && node scripts/b.mjs',
    'node scripts/a.mjs &&',
    '&& node scripts/a.mjs',
    'cd /abs && node scripts/a.mjs',
    'node scripts/a.mjs && $(curl evil)',
    'GIT_DIR=../other/.git git diff --check',
  ];
  for (const verify of allowed) {
    assert.equal(parseVerifyChain(verify).ok, true, verify);
    assert.equal(isAutoCertifyVerifyCommandAllowed(verify), true, verify);
  }
  for (const verify of refused) {
    assert.equal(parseVerifyChain(verify).ok, false, verify);
    assert.equal(isAutoCertifyVerifyCommandAllowed(verify), false, verify);
  }
  assert.equal(parseVerifyCommand('npm run test:a && node scripts/test-b.mjs').ok, false, 'single-command callers keep their rule');
  assert.equal(parseVerifyChain('cd sub && npm test').steps[0].cwd, 'sub', 'the leading cd applies to every step');
});

test('verify chains: run in order and stop at the first failing step', () => {
  const nine = Array(9).fill('node --check lib/auto-accept-certified.js').join(' && ');
  assert.equal(runVerifyCommand(nine, process.cwd()).ok, true);
  const ok = runVerifyCommand('node --check lib/auto-accept-certified.js && node --check lib/trust-tiers.js', process.cwd());
  assert.equal(ok.ok, true, JSON.stringify(ok));
  const failed = runVerifyCommand('node --check lib/does-not-exist.js && node --check lib/trust-tiers.js', process.cwd());
  assert.equal(failed.ok, false);
  assert.equal(failed.reason, 'verify_failed');
  assert.equal(failed.failed_step, 'node --check lib/does-not-exist.js');
});

// Keep last: the spawn cap is process-global, so this test consumes the
// remaining budget and must not run before tests that need real spawns.
test('spawn cap: verifies beyond the cap refuse loudly instead of looping', () => {
  const key = 'ATRIS_VERIFY_SPAWN_CAP';
  const prior = process.env[key];
  process.env[key] = '40';
  let refused = null;
  try {
    const manySteps = Array(41).fill('test -s package.json').join(' && ');
    assert.equal(runVerifyCommand(manySteps, process.cwd()).ok, true);
    for (let i = 0; i < 60 && !refused; i += 1) {
    const result = runVerifyCommand('node --check lib/auto-accept-certified.js', process.cwd());
    if (result.unrunnable_cause === 'verify_spawn_cap') refused = result;
    else assert.equal(result.ok, true, JSON.stringify(result));
  }
  assert.ok(refused, 'expected the spawn cap to trip within 40 verifies');
  assert.equal(refused.ok, false);
  assert.equal(refused.reason, 'verify_unrunnable');
  assert.equal(refused.alarm, true);
  const after = runVerifyCommand('node --check lib/auto-accept-certified.js', process.cwd());
  assert.equal(after.unrunnable_cause, 'verify_spawn_cap');
  const gate = require('../lib/accept-verify-gate').evaluateAcceptVerify({
    metadata: { verify: 'node --check lib/auto-accept-certified.js' }
  }, process.cwd());
  assert.equal(gate.ran, false);
  assert.match(gate.detail, /verify_spawn_cap/);
  } finally {
    if (prior === undefined) delete process.env[key];
    else process.env[key] = prior;
  }
});


test('verifyCommandEnv keeps caller PATH order and only appends missing dirs', () => {
  const { verifyCommandEnv } = require('../lib/auto-accept-certified');
  const binDir = path.dirname(process.execPath);
  const callerParts = ['/tmp/fake-git-bin', '/usr/bin', '/tmp/fake-git-bin', '/bin'];
  const parts = verifyCommandEnv({ PATH: callerParts.join(path.delimiter) }).PATH.split(path.delimiter);
  assert.deepEqual(parts.slice(0, 3), ['/tmp/fake-git-bin', '/usr/bin', '/bin']);
  const callerIndex = [...new Set(callerParts)].indexOf(binDir);
  if (callerIndex >= 0) {
    assert.equal(parts.indexOf(binDir), callerIndex, 'node bin dir keeps its caller position');
    assert.equal(parts.filter((p) => p === binDir).length, 1, 'node bin dir appears once');
  } else {
    assert.ok(parts.indexOf(binDir) >= 3, 'node bin dir is appended after caller entries');
  }
  assert.ok(parts.indexOf('/opt/homebrew/bin') >= 3, 'homebrew is appended after caller entries');
  assert.equal(new Set(parts).size, parts.length, 'no duplicate PATH entries');
  const withBin = verifyCommandEnv({ PATH: [binDir, '/usr/bin'].join(path.delimiter) }).PATH.split(path.delimiter);
  assert.equal(withBin[0], binDir);
  assert.equal(withBin.filter((p) => p === binDir).length, 1);
});

test('CLI-1528: job with recorded commit touching only non-skill files is not held by dirty skills in main folder', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-1528-noskill-'));
  try {
    assert.equal(spawnSync('git', ['init', '-q', '-b', 'master'], { cwd: root }).status, 0);
    spawnSync('git', ['config', 'user.email', 'test@test'], { cwd: root });
    spawnSync('git', ['config', 'user.name', 'test'], { cwd: root });
    fs.mkdirSync(path.join(root, 'test'), { recursive: true });
    fs.writeFileSync(path.join(root, 'test', 'ok.test.js'), 'require("node:test")("ok", () => {});\n');
    fs.mkdirSync(path.join(root, 'lib'), { recursive: true });
    fs.writeFileSync(path.join(root, 'lib', 'foo.js'), 'module.exports = {};\n');
    spawnSync('git', ['add', '.'], { cwd: root });
    spawnSync('git', ['commit', '-qm', 'init'], { cwd: root });
    fs.writeFileSync(path.join(root, 'lib', 'bar.js'), 'module.exports = 1;\n');
    spawnSync('git', ['add', 'lib/bar.js'], { cwd: root });
    spawnSync('git', ['commit', '-qm', 'add bar'], { cwd: root });
    const commitSha = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).stdout.trim();
    // Unrelated dirty skill file sitting unsaved in the main folder (like the 44 files in personal_context).
    fs.mkdirSync(path.join(root, 'atris', 'skills', 'dirty-skill'), { recursive: true });
    fs.writeFileSync(path.join(root, 'atris', 'skills', 'dirty-skill', 'SKILL.md'), '---\nname: dirty\n---\nDirty skill\n');

    const withCommit = reviewTask({
      metadata: {
        work_commit: commitSha,
        verify: 'node --test',
        latest_agent_proof: 'node --test passed',
      },
      review: { proof: 'node --test passed' },
    });
    withCommit.workspace_root = root;
    const accepted = evaluateAutoAccept(withCommit, { acceptAll: true, executeVerify: true });
    assert.equal(accepted.eligible, true, JSON.stringify(accepted));

    // Without a recorded commit, the dirty skill file still holds the job (fail closed).
    const withoutCommit = reviewTask({
      metadata: {
        verify: 'node --test',
        latest_agent_proof: 'node --test passed',
      },
      review: { proof: 'node --test passed' },
    });
    withoutCommit.workspace_root = root;
    const held = evaluateAutoAccept(withoutCommit, { acceptAll: true, executeVerify: true });
    assert.equal(held.eligible, false, JSON.stringify(held));
    assert.equal(held.reason, 'skill_eval_receipt_required');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('CLI-1528: job with recorded commit touching a skill file IS held by skill eval gate', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-1528-skill-'));
  try {
    assert.equal(spawnSync('git', ['init', '-q', '-b', 'master'], { cwd: root }).status, 0);
    spawnSync('git', ['config', 'user.email', 'test@test'], { cwd: root });
    spawnSync('git', ['config', 'user.name', 'test'], { cwd: root });
    fs.mkdirSync(path.join(root, 'test'), { recursive: true });
    fs.writeFileSync(path.join(root, 'test', 'ok.test.js'), 'require("node:test")("ok", () => {});\n');
    fs.mkdirSync(path.join(root, 'atris', 'skills', 'my-skill'), { recursive: true });
    fs.writeFileSync(path.join(root, 'atris', 'skills', 'my-skill', 'SKILL.md'), '---\nname: my-skill\n---\nA skill\n');
    spawnSync('git', ['add', '.'], { cwd: root });
    spawnSync('git', ['commit', '-qm', 'init with skill'], { cwd: root });
    fs.writeFileSync(path.join(root, 'atris', 'skills', 'my-skill', 'SKILL.md'), '---\nname: my-skill\n---\nUpdated skill\n');
    spawnSync('git', ['add', '.'], { cwd: root });
    spawnSync('git', ['commit', '-qm', 'update skill'], { cwd: root });
    const commitSha = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).stdout.trim();

    const task = reviewTask({
      metadata: {
        work_commit: commitSha,
        verify: 'node --test',
        latest_agent_proof: 'node --test passed',
      },
      review: { proof: 'node --test passed' },
    });
    task.workspace_root = root;
    const held = evaluateAutoAccept(task, { acceptAll: true, executeVerify: true });
    assert.equal(held.eligible, false, JSON.stringify(held));
    assert.equal(held.reason, 'skill_eval_receipt_required');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a reviewer declining the work cannot make the builder’s self-grade eligible', () => {
  const grade = (reward, actor = 'observer') => ({ event_type:'reviewed', actor, payload:{reward} });
  const check = (...votes) => evaluateAutoAccept(reviewTask({events:[
    {event_type:'proof_ready', actor:'builder', payload:{handed_in_by:'builder', built_with:['pair']}},
    grade(1, 'Builder'), grade(1, 'PAIR'), ...votes,
  ]}), {executeVerify:false});
  for (const reward of [-1,null,'invalid']) {
    const result = check(grade(reward));
    assert.equal(result.eligible, false, JSON.stringify(result));
    assert.equal(result.reason, 'probation_needs_review');
  }
  assert.equal(check(grade(1), grade(-1, 'OBSERVER')).eligible, false);
  assert.equal(check(grade(-1), grade(0)).eligible, true);
});

test('a certified row cannot reuse an independent review after a revision', () => {
  const task = reviewTask();
  task.events.push({ event_type: 'revision_requested', actor: 'owner' },
    { event_type: 'proof_ready', actor: 'codex' });
  const held = evaluateAutoAccept(task);
  assert.equal(held.eligible, false);
  assert.equal(held.reason, 'probation_needs_review');
  task.events.push({ event_type: 'reviewed', actor: 'validator' });
  assert.equal(evaluateAutoAccept(task).eligible, true);
});

test('a passing one-lap receipt cannot certify a different task', t => {
  const { root, proof } = receiptWorkspace({ forced: false, passed: true });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const task = reviewTask({ metadata: { latest_agent_proof: proof }, review: { proof } });
  task.workspace_root = root;
  const verifier = { command: 'node --test count.test.js', passed: true, status: 0 };
  function inspect(ref, fullId) {
    const receipt = {
      schema: 'atris.dispatch_receipt.v1', review_only: true,
      context: { source: 'one_lap', task_id: fullId },
      tasks: [ref], ready: [{ task: ref, engine: 'codex', review_recorded: true, verifier_result: verifier }],
      result: {
        kind: 'dispatch_review_ready', passed: true, master_boundary_enforced: true, master_unchanged: true,
        verifier_result: verifier,
        validator_result: { engine: 'claude', executor_engine: 'codex', independent: true, passed: true, worktree_unchanged: true },
      },
    };
    fs.writeFileSync(path.join(root, 'atris/runs/mission-receipt.json'), JSON.stringify(receipt));
    return evaluateAutoAccept(task, { acceptAll: true, executeVerify: false });
  }
  assert.equal(inspect(task.display_id, task.id).eligible, true);
  assert.equal(inspect(task.id).eligible, true);
  assert.equal(inspect('OTHER-1').reason, 'receipt_verifier_failed');
  assert.equal(inspect(task.display_id, 'different-id').eligible, false);
  assert.equal(inspect('OTHER-1', task.id).eligible, false);
});

test('automatic approval requires every cited receipt even when the first five passed', t => {
  const { root, proof } = receiptWorkspace({ forced: false, passed: true });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const eligible = refs => {
    const text = proof + ' ' + refs.join(' ');
    const task = reviewTask({ metadata: { latest_agent_proof: text }, review: { proof: text } });
    task.workspace_root = root;
    return evaluateAutoAccept(task, { acceptAll: true, executeVerify: false });
  };
  const refs = Array.from({ length: 5 }, (_, i) => 'atris/runs/stock-' + i + '.json');
  assert.equal(eligible([refs[0]]).reason, 'receipt_missing');
  fs.writeFileSync(path.join(root, refs[0]), 'bad json');
  assert.equal(eligible([refs[0]]).reason, 'receipt_verifier_not_passed');
  refs.forEach((file, i) => fs.writeFileSync(path.join(root, file), JSON.stringify({ result: { passed: i !== 4 } })));
  assert.equal(eligible(refs).reason, 'receipt_limit_exceeded');
  assert.equal(eligible([...refs.slice(0, 4), refs[0]]).eligible, true);
});
