# Loop - Quality

**Owner:** `team/validator`
**Wiki:** [release and tests](../refs/map/release-and-tests.md)
**Runner:** `node --test test/loops.test.js`

**Protects:** shipped loop changes do not make the project harder to trust, operate,
or understand.

**Signal (green =):** the focused loop command regression suite passes.

**Check:** `node --test test/loops.test.js`

**Cadence:** per loop audit tick, per PR touching loops, and before release.

**Feeds:** feedback, release confidence, owner trust.
**Fed by:** feedback, reviews, incidents, failed checks.

## Log

- 2026-07-07: Setup tick replaced the scaffold owner/check with validator ownership and the focused loop regression test; receipt `node bin/atris.js loops audit` exit 0.
- 2026-12-25: The ci-speed loop joined, and the notes link now points at a page every checkout has (the old one is not in git, so this loop read as open on every fresh copy); receipt `node --test test/loops.test.js` exit 0.
