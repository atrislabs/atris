'use strict';

// The two gates every idea passes before it lands, kept apart from the tick
// so the loop cannot loosen them: a built change that edits this file is
// refused before landing (see JUDGE_PATHS in lib/idea-inbox.js).

const FORBIDDEN_SHIP_FLAGS = Object.freeze(['--force', '--force-with-lease', '--no-verify', '-f']);

// The builder and the reviewer must be two different engines, and the
// reviewer must have passed the change. One-lap enforces this already; the
// tick checks it again so a change can never land on its builder's word.
function independentSignoff(validator, builder) {
  const profiles = require('./runner-command').RUNNER_PROFILE_DEFS;
  const reviewer = validator?.engine;
  // The builder comes from the work record, not the reviewer's own account.
  // Older receipts omit the process fields. Never ignore a recorded failure.
  return typeof builder === 'string' && Object.hasOwn(profiles, builder)
    && typeof reviewer === 'string' && Object.hasOwn(profiles, reviewer)
    && reviewer !== builder && validator.executor_engine === builder
    && validator.independent === true && validator.passed === true
    && validator.worktree_unchanged === true
    && !validator.timed_out && !validator.timedOut && !validator.signal && !validator.aborted
    && (validator.status === undefined || validator.status === 0)
    && (validator.exit_code === undefined || validator.exit_code === 0)
    && (validator.verdict === undefined || validator.verdict === 'signoff');
}

function secondReviewerSignedOff(lap) {
  const validator = lap?.result?.validator_result;
  return lap?.result?.passed === true && independentSignoff(validator, lap.engine)
    && (lap.validator == null || lap.validator === validator.engine);
}

// Landing never force-pushes and never skips hooks.
function assertSafeShipArgs(args) {
  for (const flag of FORBIDDEN_SHIP_FLAGS) {
    if (args.includes(flag)) throw new Error(`refusing to land with ${flag}`);
  }
  return args;
}

module.exports = {
  assertSafeShipArgs,
  independentSignoff,
  secondReviewerSignedOff,
};
