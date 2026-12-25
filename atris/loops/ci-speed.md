# Loop - CI speed

**Owner:** `team/ci-keeper`
**Wiki:** [release and tests](../refs/map/release-and-tests.md)
**Runner:** `node scripts/ci-speed.js`

**Protects:** a person who opens a pull request gets a true answer in under a minute,
and no check gets faster by testing less without saying so.

**Signal (green =):** `node scripts/ci-speed.js judge` exits 0. It reads the median of the
last green runs from GitHub and compares it with `ci-speed.json`.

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
- GitHub ran 32 machines at once for us on 2026-12-25 with no queue. Do not plan for more
  than 32 without measuring again.
- When every lane passes, lower one target in `ci-speed.json`. Never raise one.

## Log

- 2026-12-25: First tick. Guess: planning on every machine saves 13s. Real: pull request check 85s to 64s, with 12 machines instead of 6. Lesson: a machine that only decides what the others do costs its own start, about 16s, on every run.
