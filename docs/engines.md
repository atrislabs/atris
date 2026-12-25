# Engines

An engine is the intelligence that builds a mission. Every installed headless coding CLI is a swappable worker behind one contract: a bounded prompt goes in, verified proof comes out, and engines never self-certify their own work. The default is `atris-fast` (`ax`) once you run `atris login`. Without a login, `atris run` uses a coding tool on this computer; `claude`, `codex`, `cursor`, `devin`, `grok`, and others join when their CLIs are installed.

## Who does each job

`ROSTER.md` says which tool and model does each job. Edit it any time; every project, team member, and new chat follows it.

```markdown
## build
- claude code, model: opus 5.5

## review
- codex, model: gpt-6-astra, effort: medium, max: 20 min, prep: search
- claude code, model: opus 5.5
```

The first ready worker leads and the rest are backups. `~/.atris/ROSTER.md` covers every project on the machine; `atris/ROSTER.md` overrides it for one project. A worker that stalls sits out 30 minutes and the next one takes over.

The roster warns when a worker runs an old model and a newer one in the same family is on this machine, and prints the command that moves it. It also warns when a pinned model has no proof in 30 days. A landed run is proof; so is `verified 2026-09-30` on the line after a quick smoke test.

```bash
atris engine roster                                   # who does what, with each worker's recent record
atris engine assign build claude --model "opus 5.5"   # change a job's lead
atris engine roster --available                       # tools and models on this machine
atris team                                            # who really worked in the last 7 days, then quiet and idle
atris team status                                     # local Always On results and blockers
atris team status --business <slug>                    # add cloud check-ins, costs and blocked work
atris team --record                                   # also save one row per member per day for the learning loop
```

Show every installed engine and the current default:

```bash
atris engine
```

Flip the default for this workspace (persists to `.atris/engine.json`):

```bash
atris engine cursor
atris engine reset   # back to the house default (atris-fast)
```

Ride a different engine for one run only, without changing the default. `--engine <name>` works on `mission run`, `autopilot`, and `run`. Per-run flags and `ATRIS_RUNNER_PROFILE` always beat the saved file.

```bash
atris mission run "fix the flaky login test" --engine codex
```

## Fleet Flight

`atris mission run --fleet` staffs every idle installed engine on the board's claimable safe-lane tasks: one mission per task, one worktree per engine. Builds run in parallel; arrivals land serially with rebase-before-ship, so a rebase conflict pauses that landing (never auto-resolved) and keeps its worktree instead of orphaning work. Each flight writes a receipt to `atris/runs/fleet-<stamp>.json`.

```bash
atris mission run --fleet --slots 3          # staff up to 3 engines
atris mission run --fleet --dry-run          # preview the staffing only
```

Each job goes to the engine with the best record on work like it, and the flight prints why. How the pick works:

- **Your choice comes first.** `--engine <name>` sends every job to one engine. A job that names its engine gets that engine. A job assigned to a member uses that member's engine. If the flight does not have it, the job is left out and one line says why.
- **What counts.** A landing counts once, for the engine that finished it, when its commit is on origin's default branch. Misses count too. `atris rating` shows the same record.
- **New engines get tried.** Engines that keep missing get fewer jobs.
- **Who is skipped.** An engine that is out of credit, cooling down or blocked by the Claude spend guard is not picked. To stop paid Claude runs for real, install the guard: `atris spend guard install`.
- **When the record cannot be checked,** for example with no origin, jobs are dealt in turn and one line says why. If `origin/HEAD` is not set, run `git remote set-head origin --auto`.
- **If an engine dies mid-job,** the next one is picked the same way. If it stalls, the roster's backup order is used.

`--pick turns` (or `ATRIS_PICK=turns`) always deals engines in turn. The full rules are in `lib/builder-pick.js`.
