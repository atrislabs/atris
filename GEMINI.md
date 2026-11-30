# GEMINI

## Mission Autonomy

Use `atris mission` when work should survive this chat or run as an autonomous loop.

Mission-shaped user intent wins before normal task selection: if the user says

`atris mission run ...`, execute it first, then run `atris mission goal --json`

and mirror `goal.visible_goal`.

```
member -> mission start --verify -> status --status active -> one bounded step -> mission tick --verify -> receipt -> complete|run|stop
```

- Start current-agent work: `atris mission start "<objective>" --owner <member> --runner codex_goal --lane code --verify "<cmd>" --stop "<condition>"`
- Start headless Claude work: add `--runner claude --cadence "15m" --always-on`, then use `atris mission run <id> --max-ticks 4 --complete-on-pass`.
- Resume: `atris mission status --status active --json`, then pick the mission matching your owner/member.
- Prove: after one bounded step, run `atris mission tick <id> --verify --summary "<what changed>"`.
- Close: if the verifier passes, run `atris mission complete <id> --proof "<receipt_path>"`; if current-agent work should keep going, repeat status -> step -> tick.

Default to the current checkout for small, clean, single-agent fixes. Use

worktrees only for dirty launchers, parallel agents, long proof, risky edits, or

release/publish work; clean old merged worktrees with `atris worktree cleanup`.

<!-- ATRIS_BRAIN_COMPILE:START -->
## Atris start-up notes

This folder keeps notes that give every agent the same starting context.

At the start of a session, run this and read what it prints:
`atris brain activate --root .`

Then read these files in order:
- `atris/now.md`
- `atris/brain/STATUS.md`
- `atris/brain/self_improvement_ledger.md`
- `.atris/state/chat_scan.latest.json`
- `atris/wiki/concepts/agent-activation-contract.md`
- `atris/skills/atris/SKILL.md`
- `atris/PERSONA.md`
- `atris/MAP.md`
- `atris/TODO.md`
- `atris/wiki/index.md`

First reply: open with the one thing most worth doing today. Then say why, what is already prepared and where to look for more.
Shape: `<name>, today is about <the one thing>` -> `I picked this because <why now>` -> `Ready: <what is prepared>` -> `Go deeper: <2 to 4 paths>`.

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

After meaningful work, save fresh notes:
`atris brain compile --root . --yes`
<!-- ATRIS_BRAIN_COMPILE:END -->
