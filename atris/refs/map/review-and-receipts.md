# Review and receipts

`verificationScope` in `commands/task/landing/landing.js` checks the named work copy against the task repository, business and workspace. A negative control may use a plain fixture. `lib/task-receipt.js` rechecks the selection before running that control and saving evidence. Run `node --test test/task-ready-work-root.test.js test/task-control.test.js`.

Verification, code review, receipts, scorecards and the auto-accept gate. Code refs and search shortcuts. Back to [MAP-NOTES.md](../MAP-NOTES.md).

The task page keeps reviewed failures and closed tasks in the terminal column. `commands/task/card/card.js` labels these results Failed or Closed. `commands/task/review-evidence/review-evidence.js` and `commands/task/projection/projection.js` check approval before describing a result as accepted. See `test/task-explanation.test.js`.

Element checks the newest task receipt alongside any cited receipts. In `lib/feed-core.js`, `finishCard` fingerprints their contents and review metadata. The inspector and interactive terminal review compare this version again at approval. A changed result requires a fresh review. The version only detects changes. The task acceptance gate still checks the evidence.

`buildVerifiedProof` in `lib/task-proof.js` and `writeTaskReceipt` in `lib/task-receipt.js` run checks with the worker's tools. A login profile can change which Git runs during review. Keep the mission guard first when selecting Node. The two paths share a regression test in `test/task-receipt.test.js`.

Before a project's first commit, `readyTask` in `lib/task-db.js` lets a local check in the project folder go to a person. `submittedCheckout` in `lib/task-receipt.js` confirms the initial branch and absence of Git refs. It records uncommitted work so automatic approval stays blocked. A named copy, pull request or known starting commit still needs a revision. See `test/falsifier-probe.test.js`.

The first submission records the copy even if another teammate claimed the task. `openPullRequestRefusal` checks the recorded teammate branch for a merge. In `lib/job-code-verify.js`, `jobCode` keeps a checked submission on its recorded commit even when the task began there. See `test/golden-path-e2e.test.js` and `test/job-code-verify-lib.test.js`.

For a job handed in on the project's starting commit, `reverifyBeforeLanding` in `commands/task/landing/landing.js` also checks later changes in the same branch before acceptance. A failure on uncommitted edits stays separate from the saved commit. See `test/autoland.test.js`.

When a second check fails on a submitted commit, `submittedFailure` in `commands/task/landing/landing.js` names the version it checked. A change to the main branch allows another check. Only a new submission can replace that version. Run `node --test test/certify-no-starve.test.js test/job-code-verify-lib.test.js test/certify-job-code.test.js`.

For a worker handoff, `readyWorkRoot` in `commands/task/landing/landing.js` resolves the copy for both `task ready` and `task receipt`. The check runs there and saves its result in the caller's project. `runWithTestSelection` in `lib/task-proof.js` uses the per-file counts from `lib/node-test-selection.cjs` so an empty match cannot pass as a test. `openPullRequestRefusal` in `lib/auto-accept-certified.js` checks the recorded pull request or the teammate’s commit against the project. A note alone cannot prove a merge or hold a task.

After a merge, `task ready --work-root <copy> --files <paths> --merge-commit <full hash>` can review the submitted lines in the original clean copy. In `lib/auto-accept-certified.js`, `mergedCandidateLines` checks the main branch history, both parents, the entire tree and coverage of every declared file. A mismatch keeps the full file check when the normal diff is empty. See `test/task-ready-work-root.test.js`.

The review event keeps the full list in `submitted_files` when the displayed list is shorter. For an older receipt, repeat the complete list on the next check. A local shell check can be replaced by a direct check on the same clean commit. A dirty handoff or a check against another revision stays on hold.

`reviewSummaryWithVerificationChat` in `commands/task/review-evidence/review-evidence.js` records the current hold in the task projection. The task card, board and review queue read the same reason. A fresh read checks the branch again after a merge.

In a verification command, leading Node test selectors after a script name or npm's `--` request a matching run. Use `node check.js --test-name-pattern=parser` to forward a filter. The wrapper must run Node tests with that selection and a matching test must pass. The same rule covers `--test-skip-pattern`, `--test-only` and `--test-shard` with or without a leading `--test`. To pass those flags as ordinary data, use `node tool.js -- --test-name-pattern=example` or `npm run tool -- -- --test-name-pattern=example`. Internal scripts started by an ordinary Node program have no forwarding requirement of their own.

## Search shortcuts: Modular commands

```bash
rg "renderCard|renderPageSection|renderEmailLine|renderMorningCardRow|directProofText|earnedUsd|collectMissionReceiptsToday|receiptProblem" lib/receipt-block.js commands/now.js commands/mission.js test/receipt-block.test.js # Receipt block: existing mission receipt schema gains optional render surfaces, now.md preserves complete mission results and their why clauses without ellipsis fragments, and first-person check process becomes a direct passed fact; surfaces lead with a plain sentence plus one checkable link (localhost, loopback and *.local hosts never count), machinery sits in a details line, and earned_usd (a real number or plain decimal string only) shows there as earned dollars
rg "namedUnrunProofCommand|unrunNamedProofCommandIssue|proof_command_not_run|requireRanNamedProofCommand" lib/task-proof.js commands/task.js test/task-proof.test.js  # Ready, step-to-ready, and API ready fail when --proof names npm test, node --test, or git diff --check and this process did not run that command; headless, no prompt
rg "planChecks|validateMap|lintMap|whereFromMarkers|codeIdentity|matchReceipt|findProof|changedLineCoverage|secretScan|buildGraph|selectTests|commentsOnly|planOptions|estimate|overBudget|replay|pushNowConditions|landCommand|cageEnv" commands/check.js lib/check-plan.js lib/check-select.js lib/check-comments.js lib/check-budget.js lib/check-context.js lib/check-replay.js lib/check-receipt.js lib/check-proof.js lib/check-imports.js test/check-command.test.js test/check-select.test.js  # atris check: rules and tiers in `lib/check-plan.js` (`planChecks`, `lintMap`), test selection in `lib/check-select.js` (`selectTests`), comments-only diffs in `lib/check-comments.js` (`commentsOnly`), the time budget in `lib/check-budget.js` (`estimate`, `overBudget`), what the planner reads in `lib/check-context.js` (`planOptions`), replay in `lib/check-replay.js` (`replay`), receipt and code identity in `lib/check-receipt.js` (`codeIdentity`, `matchReceipt`), proof and key scan in `lib/check-proof.js` (`findProof`, `secretScan`), the import graph in `lib/check-imports.js` (`buildGraph`), push rule (a) in `commands/check.js` (`pushNowConditions`), the cage in `commands/check.js` (`cageEnv`)
```

## By-Feature Map

- **atris scorecard:** `commands/scorecard.js:269` routes find, run and show (no step finds tasks the first time, then shows). `lib/repo-scorecard.js` (`findTasks`) walks first-parent changes and keeps one when its tests fail on the parent with the change's tests put back and pass on the change; the ask is the change's message, plus the merged commits' messages for a pull request merge. `lib/repo-scorecard.js` (`namesFor`) adds the names the hidden tests call that the change added or changed: new files the tests load, new JS exports, new Python functions, classes and top-level names, and functions whose arguments changed, each written the way its definition is called (`lib/repo-scorecard.js:682`). A result counts only for the exact ask it was given (`lib/repo-scorecard.js:770`), so a changed ask is tried again. `lib/repo-scorecard.js:594` makes the throwaway clone (no remote, venv and node_modules linked, `.env` only with `--with-env`). `lib/repo-scorecard.js` (`preflight`) needs the Claude plan login, extra usage off unless `--allow-extra-usage`, and `ATRIS_CLAUDE_SPEND_OK` for any model past haiku. `lib/repo-scorecard.js` (`runTry`) runs the engine with billing keys removed (`lib/repo-scorecard.js:153`) and pushes rewritten (`lib/repo-scorecard.js:182`), stops it when the stream's first line names a billing source other than the plan, then puts the hidden tests back to grade. `lib/repo-scorecard.js:960` resumes missing tries and stops when the plan runs out; `lib/repo-scorecard.js:1000` and `lib/repo-scorecard.js:1065` build and print the scorecard. Test commands per path come from `.atris/scorecard.json` or `--config`. `bin/atris.js:2197` routes it. Regression: `test/repo-scorecard.test.js` (temp repo, fake engine).

## Feature: Receipts (`atris receipt`)

**Purpose:** Save simple evidence from agent/business-computer work: task -> commands -> checks -> receipt.

- **Entry point:** `bin/atris.js` command routing for `receipt` (`proof` and `openclaw` remain quiet aliases).
- **Handler:** `commands/proof.js`
- **Core flows:** `doctor` checks business binding + `.atris/receipts`; `init <slug>` scaffolds `.atris/tasks/<slug>.json` and `.atris/receipts/`; `run --dry-run` prints the two commands without backend calls.
- **Value:** Gives users receipts instead of asking them to trust agent claims.

**Search:** `rg "proofCommand|Receipt check|Receipt run" commands/proof.js bin/atris.js`

## Feature: Autoland (`atris autoland`)

- **Personal protected work:** `lib/protected-lane.js` (`PROTECTED_LANE_TERMS`) includes personal money and messaging; `lib/protected-lane.js` (`sniffedProtectedLane`) uses word starts so syntax does not match tax. Regression: `test/auto-accept-certified.test.js:551`.

- **Eligibility engine:** `lib/auto-accept-certified.js` `evaluateAutoAccept()` checks independent review, denied tags, proof evidence, strict verify, and `candidatePolicyGate()`. Candidate scope comes only from declared artifacts or an exact checked-out branch diff; ambiguous scope records advice instead of blocking. Touched prose uses the existing slop rules and refuses as `slop_gate` with rule ids plus file:line locations. The verifier tokenizer accepts quoted Node test-name regexes, rejects shell operators, and executes with `shell: false`; `lib/task-proof.js` validates proof citations. Regression: `test/auto-accept-certified.test.js`, `test/landing-reasons.test.js`.

## Feature: Work Verification (`atris verify`)

**Purpose:** Validate work is actually done - tests pass, MAP.md updated, changes exist

- **Entry point:** `commands/verify.js:13-35` (verifyAtris function)
- **Help:** `bin/atris.js:774-785` (showVerifyHelp) and `bin/atris.js:774-785` (showVerifyHelp short-circuit)
- **Rubric runner:** `commands/verify.js:495-529` (verifyRubric)
- **Regression:** `test/commands-2.test.js:1512-1527` covers `verify --help` without verifier execution
- **Modes:**
- `atris verify`: Verify entire workspace health
- `atris verify [task]`: Verify specific task completion
- **Checks:**
- MAP.md has real content (not placeholder)
- Tests pass (auto-detects npm test, pytest, etc.)
- Recent git changes are documented in MAP.md
- Task-specific: claimed files exist, symbols defined
- **Output:**
- Verification status per check
- VERIFIED ✓ or issue count
- **Value:** Confidence before marking work complete

**Search:** `rg "verifyAtris|verifyRubric|showVerifyHelp|verify --help" bin/atris.js commands/verify.js test/commands-1.test.js`

## Feature: Wall of shame code review (`atris code-review`, `atris cr`)

**Purpose:** Check one change against the recurring mistakes in the project's atris/SPEC.md (qm-compatible `## Wall of shame` with `### Lens (always reviewed, reviewed on <model>, checked by CI, N examples)` headings). Distinct from the `atris review` workflow validator.

- **Routing:** `bin/atris.js` routes `code-review` and `cr` to `commands/review.js` (`reviewCommand`), which returns the exit code
- **Spec parsing:** `lib/wall-of-shame.js` (`parseSpec`) reads lenses and flags; (`addExample`) appends one dated bullet and bumps the heading count for `atris code-review add`
- **Diff target:** `commands/review.js` (`collectChange`): default is the merge base with origin's default branch (`defaultBranch` in `lib/zen.js`) plus uncommitted and untracked files (`untrackedDiff`); `--diff <range>` and `--pr <n>` (gh)
- **Triage and reviewers:** `commands/review.js` (`reviewLenses`) starts always-reviewed lenses alongside one haiku triage call, then one read-only `runEngineAskJobs` job per relevant lens; reviewers read the diff from a temp file under `.atris/reviews/`
- **Verdicts:** `lib/wall-of-shame.js` (`parseVerdict`, `parseTriage`, both on `extractJson` from `lib/security-audit.js`); a failed or garbled answer is `no verdict`, never accept; a failed triage reviews every lens
- **Over-testing:** `lib/wall-of-shame.js` (`overTesting`) over `git apply --numstat`, no model call
- **Report:** `lib/wall-of-shame.js` (`reportBlock`, `upsertBlock`); receipt at `.atris/reviews/<head-sha>.md`; `--pr <n> --comment` updates the block in the PR description (`writeComment`)
- **Starter spec:** `templates/code-review/SPEC.md`, written by `atris code-review init` (`initSpec`)
- **Regression:** `test/code-review.test.js` (temp git repo, fake `executeAskJob`)

**Search:** `rg "reviewCommand|collectChange|reviewLenses|parseSpec|parseVerdict|overTesting|upsertBlock|addExample" commands/review.js lib/wall-of-shame.js test/code-review.test.js`

## Concern: Endgame Scorecards

**Files:**

- `lib/reward-config.js`: Frozen reward constants + judge checksum (immutable by loop, guarded by `scripts/pre-commit`)
- `scripts/pre-commit`: Git pre-commit hook: blocks staged changes to `lib/reward-config.js` unless `ATRIS_REWARD_EDIT=1`
- `lib/scorecard.js` tracks tagged work through `lib/todo.js` and `lib/todo-fallback.js`. Autopilot counts blocked and review tasks as outstanding. It compares task IDs (titles for rows without IDs) against new completions before recording a closed goal.
- `.atris/presidio/scorecards.md` (generated, local-only): Append-only endgame results log
- `atris/wiki/concepts/horizon-types.md`: Horizon type categorization guide for slug prefixes and historical reward weighting

**Key functions (lib/scorecard.js):**

- Lines 147-184: `buildScorecardData(atrisDir, { slug, pickedAt })`: Synthesizes closeout metrics from TODO.md, journal reward blocks, and lessons.md so endgame scorecards reflect real loop output
- Line 220: `writeScorecard(atrisDir, data)` appends an endgame result to `.atris/presidio/scorecards.md`. New format: `- **[date] slug** - shipped: X/Y - wall-clock: Nh - halt: Z% - reward: total - lessons: N`.
- Lines 227-254: `detectEndgameCompletion(atrisDir)`: Check if all endgame-tagged tasks have been moved to Completed, return `{ complete: boolean, endgameSlug: string }`
- `readScorecards(atrisDir)` accepts both separators and both Unix and Windows line endings. Appending a result preserves the preceding entry even if its final newline was removed.

**Type Inference (commands/autopilot.js:2656):**

- Horizon slugs follow prefix-based type convention (e.g., `loop-*`, `wiki-*`, `verify-*`, `refactor-*`, `human-*`, `agent-*`)
- `scoreEndgameCandidates()` extracts type by splitting slug on first dash: `slug.split('-')[0]`
- Uses historical reward means per type to score and weight candidates
- Adaptive explore rate: 20% when diverse, up to 50% when last 5 are same type
- Difficulty floor: filters candidates with >80% success rate AND mean reward >5 when harder options exist
- Full convention rules in `atris/wiki/concepts/horizon-types.md`

**Data structure per scorecard:**

```
{
  endDate,           // ISO date when endgame closed (YYYY-MM-DD)
  slug,              // Horizon slug (e.g., "loop-self-seeds-horizons")
  tasksShipped,      // Count of completed tasks
  tasksAttempted,    // Count of started/completed tasks
  wallClockHours,    // Duration in hours (float, e.g., 18.5)
  haltRatio,         // Fraction of ticks that halted (0.0-1.0)
  totalReward,       // Sum of per-tick reward scores
  lessonsGenerated   // Count of lessons appended during endgame
}
```

**Usage:**

- Called by validator/autopilot when endgame completes (future wiring)
- Read by R5 task (`/endgame reads scorecards for historical reward weighting`)

**Search:** `rg "writeScorecard|detectEndgameCompletion" lib/scorecard.js`

## Concern: Output Quality Policies

- `test/generated-line-regressions.test.js`: CI ratchets repeated review corrections for bare test commands, hook-safe dispatch briefs, and database-backed endgame tasks; every rule proves a planted violation fails before checking the live repository.

## Engine dispatch default branch and refusals

- Readiness runtime selection: `lib/task-proof.js:561` uses `bash -lc`; a login profile can replace the caller's Node path. Reproduction and full failure evidence: `atris/receipts/readiness-runtime-proof-2026-10-14.txt`.

## Revision reports across out-of-order commit dates

Task verification receipts: `lib/task-receipt.js:46` resolves the bounded `ATRIS_VERIFY_TIMEOUT_MS` budget with the existing ten-minute default and one-hour ceiling; `lib/task-receipt.js:57` keeps actual timeout and launch-error results in nonpassing receipts. The caller Node selection and nonzero-exit checks remain intact. Real runtime and CLI regressions live in `test/task-receipt.test.js`; evidence rejection remains covered by `test/task-receipt-evidence.test.js`.

- Paired regression checks use `lib/task-control.js` from `lib/task-receipt.js`. Run `node --test test/task-control.test.js test/run-roadmap.test.js test/auto-accept-certified.test.js` to check negative controls, stale receipts and reviewer decisions.

## Review chat

The CLI and board share `appendTaskReviewChat` in `commands/task/reviews/reviews.js`. Check the business before showing proof. Compare the version again inside the note transaction so a new instruction cancels the prepared message. Run `node --test --test-name-pattern="review chat" test/certify-job-code.test.js test/task-api.test.js`.
