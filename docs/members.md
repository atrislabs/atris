# Members

Members are helpers that work in their own copy of the repo. They need a coding tool that is installed and signed in, such as Claude Code or Codex. Three words cover it.

Run hands over one job. Atris picks the right member and starts it.

```bash
atris member run "fix one failing test"
```

Wake keeps members working, each one pulling the next task that fits. Give a number, or name the members you want.

```bash
atris member wake 5
atris member wake navigator executor
```

Wake only picks jobs that have a test to pass, so members know when they are done. Add one like this:

```bash
atris task new "fix the flaky login test" --verify "node --test test/login.test.js"
```

Each job gets the time limit set for building in your roster, plus a few minutes for review. To see or change it:

```bash
atris engine roster
```

Naming just one member runs one step of work. Add `--keep` to keep that one member working.

```bash
atris member wake executor --keep
```

Sleep stops the members that are awake.

```bash
atris member sleep --all
```

To watch them, open the board, or follow one member's steps as they happen.

```bash
atris member board --watch
tail -f ~/.atris/progress/executor.log
```

When a member finishes, ask for its result: what it changed, its receipt, and one number. Each member's copy of the repo stays until its work lands, then tidy puts it away.

Run `atris element loops` to see active workers. If a worker and task name different businesses or workspaces, the worker appears separately. Check the assignment before changing either record. The task keeps its original owner and any pending merge stays visible.

You can move or remove approved work while it waits. If the assignment, business or workspace changes, refresh the queue before acting. Removing a waiting job cannot release a task someone has already claimed. Each new approval belongs to one attempt. A previous attempt cannot start work or cancel the new approval after a restart.

The mission log and the local worker can have different states. In `atris element loops`, “worker stopped” means the recorded process exited. The mission can still be open between sessions. If the worker exits while its parent is saving the result, the parent keeps the lock until it finishes.

Each background mission keeps its own log and worker record. If two mission IDs have the same ending, Atris gives the second mission a separate filename. Use the log path printed when the worker starts.

When you approve a task in Element, the local worker can claim only that task. If someone else took it, put it on hold or changed the approval, the worker stops. Running `atris member go` directly still picks the oldest eligible assignment. Workers in a separate Git checkout report to the original feed. Switching the member off there stops new reports. The mission uses the same executable search path as the engine check, with the Git guard first.

If you hand off a task while a model is writing, Element checks the assignment and approval again before posting the answer. An old answer cannot replace a newer result or take the task back from its current owner. A local worker started by the feed can report progress and results only on the card and approval that started it.

```bash
atris member result executor
atris member tidy --dry-run
```

The older words still work as aliases: `dispatch` and `go` do what run does, and `up` does what wake does.

## How member work gets checked and lands

Every member job ends with its own check, a command that must pass. Then a second engine reviews the change, and it is never the engine that did the work.

For a one-lap review, the receipt must name the engine that built the change and a different registered engine that reviewed it. The reviewer must leave the work unchanged. A rejection, a failed reviewer process or conflicting records invalidate the signoff.

A one-lap receipt counts only after the task enters review and its check matches the dispatch result. A paused dispatch or an unfinished task keeps the card from showing a pass. The review queue checks the task ID before using a one-lap receipt. A pass on another task cannot authorize automatic acceptance.

Automatic acceptance checks up to five distinct receipt files. Every cited receipt must exist and show a pass without an override. A longer list needs human review. Repeating a file does not count twice.

After someone asks for changes or reopens a task, run the checks again. Each cited receipt must show a time later than the last revision or reopening. An undated result or a matching timestamp leaves the task waiting for review. The saved check must match the one submitted for review. If the work has a recorded commit, each task receipt must also name that commit. When automatic acceptance runs without strict verification and there is no runnable check, unprotected work with missing, changed or stale evidence goes back to the builder.

A passing task check must be able to fail. If the builder tested a broken copy, the same test must have failed its assertion there. If the check passed with all the work missing, Element holds the result for review.

When `atris task ready --verify <command> --json` saves a check, read `receipt_path` for the complete file name. This works with or without `--full`, even when long test output fills the review preview.

Resuming requires the original reviewed file at its recorded path with its contents unchanged. A newer dispatch for the same mission and task supersedes that review, even if the newer attempt failed.

For an imported one-lap build, the idea loop checks the retained commit against the landing target. It stops if the proof reference, commit or tree differs from the review.

Work lands on its own only after you switch self-landing on, once. From then on Atris pushes the branch, opens a pull request, and turns on GitHub auto-merge, so GitHub merges it when the branch is up to date and CI passes.

```bash
atris autoland on
```

Anything else keeps the work on its branch, with one plain line saying why. That covers a failed check or review, unsaved changes, a clash with the main branch, and work that touches a protected area like payments, deploys, or credentials.

A job that fails three times in a row stops and waits for a person.

## The Host

The Host is a team member that gets to know everyone in a room (a company, a club, your own network) through one fun question at a time, keeps a card for each person, and introduces two people only when both say yes. Then it offers to find a time and checks that it happened. It never reads anyone's messages and keeps no scores.

```bash
atris member install host
atris host setup --room personal     # your own network: it asks you, and drafts messages for you to send
atris host import people.jsonl       # bulk add people and who already knows whom
atris host room                      # the host's weekly read
```

## Designer-1

Designer-1 is a team member that builds web screens from a fixed set of 19 parts (button, field, select, dialog, tabs, row list and the rest). It reuses a part before writing one, keeps one spacing scale, writes very few words, and checks its work by keyboard, by control name, and at phone and desktop widths before it reports. A project's own taste files in `atris/taste/` win over its defaults.

```bash
atris member install designer-1
atris member install designer-1 --update   # pick up the latest skill; your edits to its other files stay
```
