# Loop - CI speed

**Owner:** `team/ci-keeper`
**Wiki:** [release and tests](../refs/map/release-and-tests.md)
**Runner:** `node scripts/ci-speed.js`

**Protects:** a person who opens a pull request gets a true answer in under a minute,
and no check gets faster by testing less without saying so.

**Signal (green =):** `node scripts/ci-speed.js judge` exits 0. It reads the median of the
last green runs from GitHub and compares it with `ci-speed.json`; a lane with `gate_job`
stops its clock when that job finishes. It reads each named workflow file only until its
lanes have enough green runs. `measure` uses the same gate when it adds up waiting and
says how many green runs had gate evidence.

**Check:** `node --test test/ci-speed.test.js`

**Cadence:** weekly, and after any change to `.github/workflows` or `scripts/ci-*`.

**Feeds:** quality.
**Fed by:** quality, failed checks.

## One tick

1. Read the Log below. Never retry an idea it marks as failed.
2. `node scripts/ci-speed.js judge`. Then `measure` to see which lane costs the most waiting.
3. `node scripts/ci-speed.js next --run <id>` on the latest green run of that lane. Take the
   first finding. If it says to refresh the weights, use `weights --run <id> --write`.
4. Before editing, look for open pull requests on the same files:
   `atris worktree status --files .github/workflows/ci.yml,scripts/ci-test-plan.js`.
5. Make one change on its own branch. Write the guess first: "this saves N seconds".
6. Prove it on GitHub's machines, never from a laptop: `gh workflow run ci.yml --ref <branch>`,
   then `next --run <id>` on that run.
7. Open one pull request titled "CI Win: ...". Put three lines at the top: before and after,
   the 30-day saving, and the risk (low, medium or high). Low means no test runs less often.
8. Append a Log line with the guess, the real number and the lesson. That line is what makes
   the next tick better.

## Rules

- Never skip, delete or quarantine a test to go faster. Shortening one is medium risk, and the
  daily run must keep the long version.
- Count seconds a person waits first, then machine time. This repo is public, so GitHub's
  machines are free here; in a private repo each job is billed in whole minutes.
- GitHub gives this account about 60 machines at once (56 seen on 2026-12-25, then jobs waited up to
  76s). One full run and two pull requests fit. Time a change with nothing else running, or the wait
  for a machine will read as a slower check.
- When every lane passes, lower one target in `ci-speed.json`. Never raise one.

## Log

- 2026-12-25: First tick, PR 2337. Guess: planning on every machine saves 13s. Real: pull request
  check 87s to 65s and full suite 116s to 94s, with more machines too. Lesson: a machine that only
  decides what the others do costs its own start, about 16s, on every run.
- 2026-12-25: PR 2338. Guess: splitting the slowest browser tests takes the full suite under 75s.
  Real: 82s, 88s and 96s over three runs, so about 6s. Lesson: with the longest tests split, uneven
  part files take their place, and waiting for a machine moves a run by 10s. Time three runs before
  claiming a win.
- 2026-12-25: PR 2338 again. Guess: the 45-card endurance test can keep every card at double page speed.
  Real: 66s to 35s, and the full suite took 76s and 69s. Lesson: plant faults before trusting a faster
  clock. Double speed alone missed most jumps in the last frame of a fade, so the test now reads where each
  card sits. A check that waits is usually faster to speed up than to shorten.
- 2026-12-25: PR 2374. Guess: splitting commands-4 and commands-5 removes two 45 to 49 second serial
  bottlenecks. Real: the exact-head full check took 84s; the biggest commands file fell from 48.7s to 17.5s,
  while the slowest shard stayed 57.6s because phone parts set its pace. Lesson: splitting the next serial file
  only helps until the already split browser families; balance those parts before expecting wall time to fall.
- 2026-12-25: PR 2378. Guess: spreading the remaining phone layout and held-review serial files removes the last non-taste serial
  bottlenecks. Real: three exact full runs on the split head took 84s, 86s and 92s (median 86s); held-for-review's largest part
  median fell from 53.7s unsplit to 15.7s, while taste's two real-browser gate parts still set a 46s floor. Lesson: once each
  shard's work is balanced, a split can remove a file bottleneck without moving wall much; measure file bottleneck and wall
  separately, and count injected frame holds from the tap or they flake.
- 2026-12-26: PR 2379. Guess: clearing finished page-load timers removes about 23s of dead time from each real taste gate.
  Real: the exact-head full check took 84s; taste.part-2 fell from 50.7s to 15.5s and taste fell from 46.4s to 16.8s,
  while wall stayed near the 85s baseline because other phone and task shards now set the pace. Lesson: a timer that outlives
  its promise keeps Node alive after the browser closes; machine-time savings can be real even when wall does not move.
- 2026-12-29: PR 2400. Guess: four Macs side by side take the Mac tests from about 390s to 150s. Real: 106s, 119s
  and 129s. The one-lap file ran 22 tests one after another and held a Mac for 246s; its halves now take 75s and 96s.
  Lesson: `judge` watches only the Linux lanes, so the longest wait on a pull request was in a workflow it never
  looks at. Read every line of `measure` before asking `next`.
- 2026-12-29: PR 2403. Guess: measuring the publish gate makes the release lane honest without weakening its target,
  and direct lane reads avoid the broad scan. Real: the lane reads 226s through `publish` instead of 1606s of workflow
  wall, so it still fails the 90s target and names the real publish job as the next speed work; `judge` used 6 GitHub
  reads instead of 13. Lesson: measure the job that answers the person, and page only until the latest green evidence
  is present.
- 2026-12-30: PR 2405. Guess: measuring publish through its gate makes `measure` report the wait a person feels
  without changing the workflow. Real: the publish push lane read 225s median through `publish` over 12 timed runs
  instead of 814s of workflow wall; slow end fell from 1658s to 228s and counted waiting from 4.2h to 0.7h.
  Lesson: a waiting report and its target must share the same gate, or asynchronous follow-up work sends the loop
  after the wrong bottleneck.
