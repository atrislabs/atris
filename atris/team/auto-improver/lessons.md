# Lessons

- 2026-12-14: an "operate failed" repeat in one member's log can be a shared engine outage, not that member's bug. Read the run receipt's agent error before fixing. On 12-14 the architect's two failures were "workspace routing discovery failed" (Codex could not reach its service), which hit 21 runs across six members between 03:52 and 10:44 and cleared without any change. The member log line drops that reason, so the repeat list cannot tell an outage from a real bug yet.
