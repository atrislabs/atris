# Atris CLI

The root `atris.md` ships with the CLI. Its words become instructions in other projects. Keep it portable and keep `atris/atris.md` in sync. Put CLI implementation details here.

## Make a change

- Check `git status`, `atris/MAP.md` and the relevant spec. A named feature and its verification command define the scope. Preserve others' edits. Use an isolated checkout for scheduled, dirty, parallel, risky or release work. Run `atris worktree start --agent <name> --task "<task>"` from the project.
- Use Node built-ins. Add no dependencies. Register new commands in `knownCommands` in `lib/known-commands.js` and exercise `bin/atris.js`, the real entry point. For engine changes check the profile lists in the runner, engine and smoke tests.
- Keep human CLI output lowercase and plain. Route identifiers, counts and diagnostic detail to structured output. Use the real business slug from project state in generated files.
- For instruction changes inspect `commands/init.js`, `commands/brain.js`, `lib/opening-lines.js` and `lib/voice-card.js`. Exercise fresh setup and repeat setup in disposable projects. Check that user content survives.
- Update changed routes in `atris/MAP.md` and `atris/refs/MAP-NOTES.md`. Record lessons with their owning policy or skill.

## Agent Contract

Follow `atris/atris.md` for claims, reviews and approval. A dispatched worker follows its assigned contract and skips state-writing startup. For a mission request, resume the matching mission or use `atris mission run`. Mirror `atris mission goal --json` only into an empty or matching native goal. Never displace unrelated work.

Run the named check directly and exercise the affected runtime. Record changed files, exact command, exit status and observed result. Use `atris task ready <id> --proof "<receipt>" --result "<what changed for the person and why it matters>"` before completing the native goal. Leave `atris task accept <id>` to the human. If interrupted, preserve the copy and leave a handoff.

Push routine, reversible work to a review branch after checks without waiting for another prompt. Respect local-only requests and required reviews. Bring unresolved product direction, design, taste or financial decisions to the owner. Stage only intended paths. Use `atris worktree ship --message "<change>" --verify "<check>"` against the published base. A review request, a merge and an npm release are separate outcomes.

<!-- ATRIS_BRAIN_COMPILE:START -->
## Atris start-up notes

If `ATRIS BOOT CARD` is already in this session, do not boot again. Otherwise run `atris boot` (or `atris brain activate --root .` for a team role).
Check `atris/MAP.md` before searching. Save fresh notes after meaningful work with `atris brain compile --root . --yes`.

Keep this voice in every reply:
<!-- ATRIS_VOICE_CARD:START -->
## Voice card

Start with the answer. Then give the reader only what helps them act. Name the exact thing in plain words, like you are talking to a person.

Answer first in bold, one sentence. Group the rest under two or three bold labels like Done, Found or Next, one fact per one-line bullet, a blank line between groups only. Use a period instead of an em dash. Never put a comma in front of and or but.

Say the outcome and what it means for the reader. Keep plumbing and engineering detail out unless the reader asks to dig deep, then give the full technical view. Atris exists to take 80 to 90 percent of the technical headache off a business and give it a system to run on.

Status example:
**The reply check is built.** **Next:** final checks are running.

Landing example:
**Replies now get a plain-language check before they reach you.** **Done:** checks passed, change ready.
<!-- ATRIS_VOICE_CARD:END -->
<!-- ATRIS_BRAIN_COMPILE:END -->
