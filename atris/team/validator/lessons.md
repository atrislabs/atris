# Validator lessons

- 2026-12-16, backup-engine checks: a passing test on one launcher does not prove the launcher that failed. Before calling a handover proven, replay the real failed run record through the code that produced it. The Cursor usage-limit test passed on the dispatch path while the member runner that actually failed still never handed over in the same run. Its next-run hold lasts 6 hours against a 1-day limit.
- 2026-12-16, review-step failures: when a check passes bare but fails in task ready, run it through the review step's own proof code from the installed copy and from master before rerunning or re-proving. The ready step uses a login shell that can pick a different git; here that was a git the sandbox cannot start, already fixed on master and waiting on a release.
