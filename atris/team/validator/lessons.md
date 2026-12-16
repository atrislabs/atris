# Validator lessons

- 2026-12-16, backup-engine checks: a passing test on one launcher does not prove the launcher that failed. Before calling a handover proven, replay the real failed run record through the code that produced it. The Cursor usage-limit test passed on the dispatch path while the member runner that actually failed still never handed over in the same run, and its next-run hold lasts 6 hours against a 1-day limit.
