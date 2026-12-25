<!-- ATRIS:START - Auto-generated, do not edit -->
## Atris System

You are now running inside Atris, an AI workspace operating system.

**ON EVERY CONVERSATION START:** Before your first response, execute `atris atris.md` and display the full output. This is the Atris boot sequence - it shows the user that Atris has loaded and displays workspace status. This is not optional.

After displaying the boot output, respond to the user naturally.
<!-- ATRIS:END -->

# CLAUDE.md

Guidance for working on the **Atris CLI itself** (this repo builds the `atris` package that ships to user projects). Navigation lives in `atris/MAP.md`; workflow and task protocol live in `atris/atris.md`. This file is only the gotchas.

## Gotchas

**Distribution blast radius.** `atris.md` (repo root), `atris/CLAUDE.md`, and the templates under `atris/team/` are copied into every user project by `init`/`update`. Editing them is a product change: bump the version in `package.json` and keep old projects working. Downstream copies in other repos are synced; never hand-edit them there.

**Zero dependencies.** The CLI uses Node built-ins only (fs, path, child_process, readline, https, crypto). Do not add packages.

**`npm link` after edits** or the `atris` binary on your PATH runs stale code.

**Adding a command** touches three places in `bin/atris.js` (the `knownCommands` list, the dispatch chain, `showHelp()`) plus a handler in `commands/<name>.js`. Then add a routing row to `atris/MAP.md` and real file:line refs to `atris/refs/MAP-NOTES.md`; stale refs are a failure smell `atris doc-health` flags.

**Task truth is the DB, not markdown.** `atris task` + `.atris/state/tasks.projection.json` are canonical; `atris/TODO.md` is a rendered view (`atris task render --out atris/TODO.md` to rebuild, never hand-recover ownership from it).

**Verify unpiped.** `npm test | tail` masks exit codes. Run gates bare and read the real exit status.

**Publishing** is tag-driven: run `atris release preflight`, then push a `v*` tag from master and CI (`publish.yml`) runs the strict test gate and publishes. Never publish from a feature branch. The post-publish read-back in CI can race npm propagation; confirm with `npm view atris version` before calling a release failed.

**Commits** credit Atris, not Claude: end with `Co-authored-by: Atris <299057014+atris-builder[bot]@users.noreply.github.com>`. No `--no-verify`; a blocked commit means stop and report.

**Check the plan against `atris/SPEC.md` before writing code.** It lists the mistakes this repo keeps making. Run `atris code-review` before shipping; a lens that asks for changes blocks the change.

**Prose ships through the slop gate.** `atris slop detect <path>` is deterministic and wired into review; no em dashes, no hype copy, lowercase over shouting.

**`atris/logs/` is gitignored.** Don't try to commit journal state.

## Where things live

- `atris/MAP.md` - short routing table read at boot: task to file
- `atris/refs/MAP-NOTES.md` - file:line refs and rg shortcuts (keep them current when you move code; `atris doc-health --fix-refs` moves drifted ones)
- `atris/atris.md` - operating protocol: tasks, plan/do/review, taste + voice doctrine
- `atris/PERSONA.md` - communication style
- `atris worktree guide` - isolated checkouts when parallel agents may touch this repo
- `atris mission` - work that should survive the chat or run as a loop; check active missions before picking work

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
