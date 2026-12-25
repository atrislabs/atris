# Commands and built-in systems

Everything runs without an Atris account unless its row or line says "needs `atris login`". Commands that start an AI also need that tool signed in. `atris help --all` prints the full list.

| Command | Purpose |
|---------|---------|
| `atris` | Show where things stand and the one next step |
| `atris "<what you want>"` | Start your coding tool on it and leave the result for you to approve. Until the first map job is done, it only saves the idea and prints the command to run |
| `atris init` | Scaffold an Atris workspace |
| `atris brainstorm "<idea>"` | Capture an idea in today's journal before planning |
| `atris plan` | Create the plan/spec |
| `atris do` | Execute work |
| `atris review` | Validate work and capture learnings |
| `atris run` | One bounded mission pursuit: start or resume, tick, complete. Uses Atris 2 once you run `atris login`, else a coding tool on this computer. Pick one with `--engine claude` or `--engine codex` (`--legacy` for the old plan/do/review chain) |
| `atris run logs` | Browse glass run logs (phase reasoning persisted to disk) |
| `atris run prune-logs` | Prune old run logs, keeping only the most recent N |
| `atris run search` | Search phase reasoning across all run logs by keyword |
| `atris run stats` | Show run log stats: phase counts, avg durations |
| `atris run export` | Export all run logs as a JSON bundle |
| `atris run diff` | Compare two run logs side by side |
| `atris autopilot` | Keep the workspace moving: mission/member legs until `atris autopilot stop`. Start it with `--yes`. Picks its tool the same way as `atris run` (`--legacy` for the old approval loop) |
| `atris pulse` | Run the overnight heartbeat, or install it on a Mac |
| `atris log "note"` | Add an inbox item to today's journal (`log --repl` for the editor; `wish` for headless intake) |
| `atris now` | Show the current operating truth |
| `atris radar` | Show live agents joined with tasks, missions, and worktrees |
| `atris ctop` | Show process-first live agent CPU and memory |
| `atris status` | Show active work and completions |
| `atris task` | Durable local task state and the agent work loop |
| `atris mission` | Durable goal, owner, verifier, tick receipts, and loop state |
| `atris play` | Enter the AgentXP player loop for one proof-backed mission |
| `atris gm` | Enter AgentXP General Manager mode for player missions and review queues |
| `atris xp` | Show the local AgentXP card and sync eligible proof to the hosted leaderboard (sync needs `atris login`) |
| `atris codex-goal` | Inspect native Codex task goals and keep completed tasks closed |
| `atris learn` | Manage structured learnings |
| `atris ingest` | Stage raw evidence into `atris/context/` and compile into `atris/wiki/` |
| `atris loop` | The self-improvement loop: queue small tasks, run them, see what it did |
| `atris wiki loop` | Refresh wiki health, stale/orphan signals and next ingest candidates |
| `atris wiki` | Full wiki namespace: ingest, query, lint, search, log, and loop |
| `atris receipt` | Save evidence from an agent run |
| `atris channel` | The team's shared channels across computers: `atris channel <name>` reads, `atris channel <name> "message"` posts, `claim` and `done` take a task (`--business <slug>`, `--as <member>`). Needs `atris login` and a business. |
| `atris tell` | Send one note or task to one team member with a receipt (saved, delivered, wakes); `atris tell status <id>` shows seen, picked up, or finished. Needs `atris login` and a business. |
| `atris pay` | Pay another Atris account in credits (100 credits = $1); `history`, `show`, `accept`, `cancel`. Needs `atris login`. |
| `atris trust` | See an account's trust and the friends you share; `vouch` or `unvouch` for someone. Needs `atris login`. |
| `atris experiments` | Run small experiments and compare results |
| `atris computer card` | Show or write the local owner/computer card |
| `atris computer list` | Every computer you can use: your own, your teams' and the ones shared with you in a network. Shows which are awake and what you can do with each. Needs `atris login`. |
| `atris computer use <computer> <action>` | Use one of them by name: `ls`, `cat`, `save`, `run`, `wake`, `message`, `messages`, `task`, `tasks`. A task takes `take`, `done`, `fail`, `decline` or `cancel`. `run` exits with the command's own exit code. Needs `atris login`. |
| `atris network` | The networks you are in. `show` one with its people, agents, computers and groups; `add`, `change` or `remove` your team's computer; `approve` or `decline` a waiting one; `group` makes a group; `join` and `leave`. Needs `atris login`. |
| `atris computer pr <owner/repo> "<task>"` | A cloud computer does the task on a new branch and opens a pull request. It never merges. Needs `atris login`. |
| `atris release` | Draft or publish a version bump, tag, GitHub release, and launch post |
| `atris slop` | Deterministic slop detector: frontend/prose tells, plus `slop dead --exports` for dead code |
| `atris clean` | Housekeeping: heal MAP refs, archive journals, report stale pages and dead code |

## Doctor

`atris doctor [--json]` checks Node, git, sign-in, this folder and your coding tools, then prints one fix. `atris doctor --live` asks Claude Code or Codex for one real reply.

## Document health

`atris doc-health [--json] [--questions <path>]` scores document size, map coverage, lookup hops, and feature/member freshness from 0 to 100, and lists similar feature names. Tokens are estimated as characters divided by four. Boot load earns all 20 points at or below 80,000 characters, falls linearly to zero at 200,000, and stays at zero above that. Questions default to `atris/doc-health/questions.jsonl`, one `{"q":"where is the CLI router","expect":"bin/atris.js"}` per line. Custom paths are relative to the workspace root. Missing questions skip lookup scoring and contribute zero of its 30 points. Member age uses the newest log file's modification time.

## Built-in systems

- `atris learn` stores structured project memory in `atris/learnings.jsonl`
- `atris wiki` keeps repo memory in `atris/wiki/` by default, with `--cloud` when you want the remote workspace path
- `atris ingest` stages local source packs under `atris/context/_ingest/`, writes a manifest receipt, and refreshes `atris/wiki/STATUS.md` plus `log.md`
- `atris wiki query` and `atris wiki lint` print a prompt for your coding agent, which does the reading
- `atris wiki --private` stores local-only sensitive notes under `.atris/presidio/`
- `atris wiki loop` refreshes `atris/wiki/STATUS.md` and `atris/wiki/log.md`, flags stale/orphan pages, and suggests the next ingest
- `atris activate` loads the current focus and says when wiki pages are going stale
- `atris member` keeps team-member identity and learning local-first: `MEMBER.md` is the role contract, `goals.json` is the machine-readable goal/experiment state, `goals.md` is the human readout, and `logs/YYYY-MM-DD.md` records what happened. Use `atris member goal`, `tick`, `status`, `block`, and `review <name> <experiment-id> --accept --proof "..." --value 1..5` to test whether a member is making useful progress or needs the operator/orchestrator.
- `atris codex-goal` is the read-only bridge for native Codex `/goal`: `status` inspects the live goal database, while the legacy `reset` command now refuses every mutation. Active tasks continue in place; completed tasks retain their final goal, and new work or recurring monitors use a new dedicated Codex task.
- `atris task` keeps durable local task state and append-only events for agents; `atris/TODO.md` is just a regenerated readable board. How it works: [tasks.md](../tasks.md). Run the loop with `atris task new`, `claim <id> --as <name>`, `say`, and `ready <id> --verify "<check>" --result "<sentence>"`; human approval is `atris task accept <id>` (moves to Done, awards Career XP) or `revise <id> --note "..."`. Final task transitions also append the general daily log and, when a real `atris/team/<member>/MEMBER.md` matches the task owner, that member's daily log. Add `--json` for headless agents, `atris task serve` for the local board, and `atris task show <ref>` / `events --all` for the full ledger. The board prints a private link with a fresh token on each run and listens only on 127.0.0.1. Open that full link in the browser; API clients send its token in `x-atris-token` and use `application/json` for changes. Browser changes must come from the board's own origin. Commands accept semantic refs (`OBL-18`), full IDs, or any unique prefix. In cloud business workspaces, Supabase `tasks` is the source of truth and Swarlo the live claim layer.
- `atris mission` is the durable autonomy layer: start with an owner, verifier, runner, and stop condition; record bounded work with `mission tick`; close with `mission complete` only after proof. Runners include `manual`, `claude`, `atris2`, and `codex_goal`.
- `atris pulse` is the scheduled heartbeat for overnight self-improvement. Use `atris pulse status`, `tick`, `run`, `install --cadence "<cron>" --days 7 --verify "npm test" --model claude-opus-5-5`, and `uninstall`.
- `atris experiments` runs small test packs in `atris/experiments/`
- `atris pull` and `atris push` sync cloud workspaces and journals (needs `atris login`)
- `atris live` (needs `atris login` and a business) keeps a business brain fresh by checking/fixing the workspace, pushing local state, pulling cloud state, and pushing again after local changes go quiet
