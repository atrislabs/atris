# Navigator lessons

- Before proposing a gate on job selection, read `lib/agent-next.js` (`planningNeeds`, `checkFor`, `recommendAgentWork`). The no-check rule already exists there: a job without a runnable check goes to planning, never to a claim. The open gap is visibility, not enforcement.
- Count before you call a backlog broken. On 2026-12-14, 43 of 46 open jobs had no verify command, but only the one job the chooser picks is shown with its missing check.
- A chooser fix is proven by `node --test test/agent-next.test.js` (14 tests). Run it unpiped.
