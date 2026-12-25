# Atris tasks

A task holds one piece of work: what is wanted, who has it, what was said, the check that proves it and who approved it. People, coding agents, the desktop app and the web app all use the same record.

## From idea to done

```bash
atris task new "fix the login timeout" --verify "npm test"
atris task claim <id> --as codex
atris task say <id> "the timeout only happens on slow networks" --as codex
atris task ready <id> --verify "npm test" --result "<one plain sentence: what someone can do now and why it helps>"
```

`ready` runs the check and saves a receipt in `atris/runs/`. Commit the work first. Then a person decides:

```bash
atris task accept <id>
atris task revise <id> --note "<what to change>"
```

An agent never accepts its own work.

`<id>` can be the short name (`OBL-18` or `OBL18`), the full 26-character id or any unique start of it. Tools that read `--json` should keep the full `id`.

## States

```text
open      ready to start
claimed   someone is doing it
review    the check passed and it waits for a yes
done      accepted
failed    could not be finished
archived  closed without landing
```

## Everyday commands

| Command | What it does |
|---|---|
| `atris task` | The one next step |
| `atris task next --as <name>` | The next step for one agent. It only reads. Claim the task yourself |
| `atris task list` | Open work. Add `--status review` or `--status done` |
| `atris task day` | Today's work, grouped by owner |
| `atris task show <id>` | Everything about one task |
| `atris task events <id>` | Every change to a task, in order |
| `atris task delegate "<title>" --to <name>` | A new task with an owner. Add `--via swarlo` to announce it on the team board |
| `atris task status --json` | A small live summary for apps and agents |
| `atris task render --out atris/TODO.md` | Rebuilds the readable list |
| `atris task serve` | A local web board |

`atris task --help` prints the rest.

## Where it is stored

| Place | What it holds |
|---|---|
| `~/.atris/tasks.db` | The real record, in SQLite. `tasks` has the latest state and `task_events` has every change |
| `.atris/state/tasks.projection.json` | A short copy for apps, rewritten on every change. Read this, not the database |
| `.atris/state/task_episodes.jsonl` | One line per reviewed task, for learning |
| `atris/TODO.md` | A readable list made from the database. Editing it does not change a task |

The short copy leaves out older finished tasks and trims long threads. It links tasks to the goals in `atris/goals.md` when that file exists.

## Cloud sync

`atris task sync --dry-run --business-id <id> --json` prints what would be sent. Sending from this command is not built yet: anything but `--dry-run` is refused.

The code is in `lib/task-db.js` and [commands/task/](commands/task/README.md).
