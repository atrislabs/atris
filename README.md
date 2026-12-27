# atris

**atris**: you say what you want in plain words. atris builds it, checks it and shows you proof.

It adds an `atris/` folder to your repo that every coding agent reads before it works: a map of the code, a task list with proof, a daily log and the rules. Your next session, or a different agent, starts where the last one stopped.

## Make a first card without an account

You need [Node.js](https://nodejs.org/) 22.13 or newer and a browser. You can skip Git, project setup and coding tools for this task.

Open a terminal in an empty folder. Run these commands one at a time to install Atris and make a local announcement.

```bash
npm install -g atris
atris card "Saturday market" --brand "Maple Bakery" --sub "Fresh bread at 9 AM" --html-only --out market
```

Atris adds the `.html` extension. Open `market.html` in a browser. Check the bakery name, event and time. If anything is cut off, enlarge the browser window or zoom out until the full 1200 × 630 card fits. You can edit the words in quotes and run the command again to replace the card. Keep each option with its value, such as `--brand "Maple Bakery"` and `--out market`. Nothing is published. If you also request a PNG and Chrome fails, open the new HTML. Any previous PNG stays in place. For more card options, run `atris help card`.

## Start here

**For coding projects, you need**

- Node.js 22.13 or newer. Check with `node --version`.
- A project folder in git.
- A coding tool, installed and signed in: [Claude Code](https://claude.com/claude-code), Codex, Cursor or another agent that can run commands. It does the work.

You do not need an Atris account for any step in this section.

**1. Install and set up**

Skip the install command if you already made the card.

```bash
npm install -g atris
cd your-project
atris init
```

If the install is refused with a permission error, run `npx -y atris init` instead.

`atris init` adds the `atris/` folder and the start files your coding tools read (`CLAUDE.md`, `AGENTS.md` and folders such as `.claude/` and `.cursor/`). It leaves your unsaved work alone and prints one command to commit the setup and one to undo it. In a repo with no commits yet, `init` makes the commit for you. Your commits will credit Atris as co-author. `atris sign off` stops that.

You should see:

```text
"map this folder so agents can find things" is ready to start.
this project: 40 files, code in JavaScript. run the tests with npm test.
a starter map is in atris/MAP.md. claim this and ask your coding agent to finish it.
```

**2. Let your coding tool do the first job**

Open Claude Code, Codex or Cursor in the same folder and say:

```text
Claim the first atris task, map this project, commit the map, then mark the task ready with a check.
```

The agent checks the starter map in `atris/MAP.md` and adds what each folder is for.

**3. Look, then say yes**

```bash
atris
```

```text
"map this folder so agents can find things" is waiting for your ok.

next: atris task accept ABC-1
```

Read `atris/MAP.md`. If it is right, run the `atris task accept` line it shows you. If it is not, tell your agent what to fix.

That is the whole loop. Next, tell your agent something you really want, in plain words. Every new session starts with that map instead of searching your whole repo again.

**If something is off,** run `atris doctor`. It checks Node, git and your coding tools, then prints one fix. `atris doctor --live` proves that Claude Code or Codex really answers.

**Prefer to hand over the setup?** Tell your coding agent: "Set up https://github.com/atrislabs/atris". It follows [FOR_AGENTS.md](FOR_AGENTS.md).

## What needs an account

| Works with no Atris account | Needs `atris login` |
|---|---|
| `atris init`, `atris`, `atris doctor`, `atris upgrade` | `ax`, the Atris 2 chat |
| `atris task`, `atris log`, `atris wiki`, `atris recap --share` | `atris run` on the Atris cloud, the default once you sign in |
| `atris run "<goal>"`, `atris autopilot` and `atris member run`, with your own Claude Code or Codex | `atris site publish`, `atris business`, `atris pull`, `atris push` |
| `atris run "<goal>" --engine claude`, to pick the tool | `atris channel`, `atris tell`, `atris pay`, `atris trust` |
| `atris aeo scan` | Gmail, Calendar, Slack and other integrations |

To add an account, run `atris login`. It opens your browser.

## Everyday commands

Try `atris wish drill "grow bookings"` to clarify a goal before starting work. It prints a draft without saving or sending it. Add `--json` to get the next question and missing flags. Supply the answers with `--outcome`, `--audience`, `--scope` and `--evidence`.

| Command | What it does |
|---|---|
| `atris` | Shows where things stand and the one next step |
| `atris "<what you want>"` | Starts your coding tool on it and hands you the result to approve. Until the first map job is done, it saves the idea and prints the command to run |
| `atris log "<note>"` | Adds a note to today's journal |
| `atris task list` | Lists open work |
| `atris element shipped` | Review local commits, completed tasks and pending decisions. The local time window uses a pull request’s recorded merge time when available. The JSON field `landed` records activity without verifying autonomous delivery. |
| `atris element loops` | See running missions, members, blockers and checks. Missions, workers and task claims marked “other checkout” come from Git worktrees in the same business and workspace. Local IDs take precedence. When the feed cannot show a linked review here, open Element in the checkout that owns the task. A warning about unreadable records means some work may be missing from the list. Element flags active tasks that share a review title or link to the same pull request as a task in review. Compare their scope before accepting. The check uses the host, repository and PR number together. A number alone is insufficient. Element hides roadmap items, member names, titles, blockers and results that look like credentials on the loop card. Use `--json` for matching task IDs. Mission changes require a pass under the active verifier. Queued and running workers keep the task title and status even if someone finishes or archives the task before the worker exits. After a worker exits, **Unmerged changes** lists finished tasks whose recorded pull request is still open or closed without merging. This includes accepted work archived during cleanup. Linked missions show the task status and any blocker. If linked records disagree on the business or workspace, Element flags the conflict and withholds review suggestions. Resolve it before completing the mission. Requested changes stay visible on the task and mission until resubmission, even when nobody has claimed the correction. Notes that look like credentials are hidden. For older logs, Element only restores a link when a single task ID matches the project. Add `--json` for task and run IDs, including `landed_task_id` for a member’s last recorded change. Each last change matches the worker, business and workspace. Conflicting tags leave the job visible without a last change. Element orders merged work by merge time when available, so a delayed report does not displace a newer change. Offline, Element checks the saved task history before showing an accepted result. A missing receipt can leave an earlier change on the card. If the roadmap is missing, empty or unclear, `remaining` is `null` and `roadmap_source` explains why. A zero counts checkbox states only. Independent acceptance still needs proof. |
| `atris element loops --cloud` | Refresh cloud missions and wishes queued here with read-only requests. Match duplicate titles by the first eight characters of the task ID’s SHA-256 hash. Element shows the last check for 15 minutes for this login. If checks overlap, only the newest can save results. Unavailable statuses give exit code 1. Nonpassing checks flag work for review. Reported completion still needs proof. |
| `atris element schedule tick --dry-run` | Shows which scheduled posts are due and when each will run next. Add `--ttl 24h` to `schedule add` to stop after a day. Overlapping ticks take turns and retries skip saved reminders. If the due reminders change before a click, the inspector refreshes the list for review without running them. Changing the linked business or workspace pauses and hides its reminders until restored. Older schedules without a recorded business run only in unlinked folders. Recreate them under a new name for a linked team. |
| `atris task new "<title>" --verify "npm test"` | Adds a job with the check that proves it |
| `atris task accept <id>` | Your yes on finished work |
| `atris task revise <id> --note "<what to change>"` | Sends it back |
| `atris recap --share` | A summary of finished work you can paste anywhere |
| `atris clean` | Finds broken map links and stale pages |
| `atris run "<goal>" --engine claude` | Works on one goal, checks it, then stops |
| `atris autopilot --yes --engine claude` | Keeps picking the next job until `atris autopilot stop` |
| `atris member run "<job>"` | Gives one job to a helper working in its own copy of the repo |

`run`, `autopilot` and `member run` start your coding tool without asking at each step and use your plan with that tool. Work they judge risky, such as billing, waits for a person.

The full list is in [docs/commands.md](docs/commands.md), or run `atris help --all`.

## What is in the folder

| File | Purpose |
|------|---------|
| `atris/atris.md` | Main instructions for agents working in this repo |
| `atris/MAP.md` | Navigation index with file:line refs |
| `atris/TODO.md` | Human-readable task view, made from `atris task` |
| `atris/logs/YYYY/YYYY-MM-DD.md` | Daily log, inbox, notes, completions |
| `atris/features/` | Feature packs with `idea.md`, `build.md`, `validate.md` |
| `atris/skills/` | Reusable skills for agents |
| `atris/team/` | Team member specs and local context |
| `atris/wiki/` | Repo memory, briefs, concepts and wiki health |

If you are an agent, run `atris`, then read `atris/atris.md` and follow it exactly. It is the source of truth. New to Atris? Read [FOR_AGENTS.md](FOR_AGENTS.md) first.

## Memory for coding agents

Atris gives Claude Code, Codex, Cursor and any other agent a memory that lasts across sessions. The memory is plain files in your repo: `atris/MAP.md` (where everything lives, with file and line numbers), `atris/wiki/` (what the team learned, as pages linked with `[[page-name]]`), `atris/logs/` (what was done and checked each day) and `atris task` (open work, who claimed it and the proof). Every agent reads the same files before it acts. Several agents and people share one memory, reviewed in git like code.

Mem0, Zep and Letta remember the users of a chat app. Atris remembers the project. Patterns and setup: [docs/agent-memory.md](docs/agent-memory.md). Comparison: https://atris.ai/blog/memory-for-coding-agents

## Check what ChatGPT can read about your business

`atris aeo scan` checks whether ChatGPT, Claude, Perplexity and other answer engines can read your site. No login needed.

```bash
npx -y atris aeo scan yoursite.com --vs competitor.com
```

You get a score out of 100, each gap with its fix, a side-by-side score against a competitor and a draft `llms.txt` you can publish. To see what ChatGPT actually says when buyers ask about your business, run the free check at https://atris.ai/aeo/check. Guide to both checks and the tools that run them: [docs/answer-engine-checks.md](docs/answer-engine-checks.md).

Run `atris bench tasks --pack proof-v1` to see the [two proof exercises](atris/benchmarks/proof-v1/README.md) for real reports and independent review. Scoring checks each returned grade against the original anonymous packet.

## Preview an automation

Start with the [release readiness example](test/fixtures/pack-preview/ci.md). Save it as `release.md` in your project, then run `atris pack compile release.md` to answer the questions. To make a local page from supplied answers, run

```bash
atris pack compile release.md --answer audience=operators --answer "focus=scheduled posts" --html > preview.html
```

Use a separate `{{key}}` for each answer in the mission. You can repeat a key. Braces in an answer stay literal.

Use `--json` to inspect the questions, proposed work, schedule and evidence. The preview leaves the schedule off and requires human review. It never sends, publishes or runs a task.

The example reads the last saved result of `atris element check ci atrislabs/atris`. Use `Check: ci owner/repo` for another repository. For a linked business, use `Check: networks` and `Metric: networks` with `atris element check networks`. The preview checks freshness after you finish answering. If the business or sign-in changes during a network check, Atris discards the result. Confirm the folder and account before retrying. Missing evidence stays unknown. To refresh the metric once from the pack, supply every answer and confirm the exact target.

```bash
atris pack observe release.md --target atrislabs/atris --answer audience=operators --answer "focus=scheduled posts" --json
atris element loops
```

For a network check, pass the linked business ID as the target. Element replaces the last saved check of that type. The JSON receipt includes the source rows, expiration time and fingerprints of the Markdown and proposed mission. Save it locally if you need history. Exit code 0 means the metric passed, 1 means the target was missed and 2 means the request was invalid or the source could not be verified. This check leaves the schedule off and the mission unaccepted.

## Go further

| You want to | Read |
|---|---|
| Put several helpers to work, see how work lands, or add the Host or Designer-1. Automatic merging requires a reviewer outside every worker’s model family. Element flags reviews that fail this check | [docs/members.md](docs/members.md) |
| Choose which tool and model does each job, or run several at once | [docs/engines.md](docs/engines.md) |
| Measure which AI can do your team's work | [docs/scorecard-and-rating.md](docs/scorecard-and-rating.md) |
| Run a company, lab or team on Atris | [docs/business.md](docs/business.md) |
| Let an agent sign in without a person | [docs/agent-client.md](docs/agent-client.md) |
| Let an agent work the controls on your web page | [docs/agent-page.md](docs/agent-page.md) |
| Play the proof-backed game | [docs/agentxp.md](docs/agentxp.md) |
| Turn a rough idea into finished work | [docs/wish.md](docs/wish.md) |
| See how tasks are stored and approved | [tasks.md](tasks.md) |
| Pick the right checks for a change and push it | [docs/check.md](docs/check.md) |
| Connect over MCP | [docs/MCP.md](docs/MCP.md) |
| Work on Atris itself | [atris/MAP.md](atris/MAP.md) for the code, [docs/releasing.md](docs/releasing.md) for tests and releases |

## Chat with Atris 2

`ax` is the Atris 2 chat and coding-agent CLI. It uses the hosted Atris cloud. Run `atris login` first.

```bash
cd your-project
ax --fast "hello"
ax --pro "help me plan this task"
ax --max "reason through this hard decision"
ax --doctor
```

Use Fast for quick chat. Use Pro for deeper tool loops. Use Max for the hardest jobs; it runs the highest-reasoning model and takes longer per turn. Advanced local workspace mode is opt-in with `--local` plus `AX_BACKEND_URL`.

## Publish a static site

Upload any built static site to an Atris-hosted subdomain. Needs `atris login`. See
[docs/site-publish.md](docs/site-publish.md) for flags, limits, profiles and
troubleshooting.

```bash
atris site publish dist --slug my-site --spa
atris site publish . --slug my-next-app --profile app --build   # Next.js static export
```

## Computers

An Atris computer is one place where agents work: a folder with its files, tools, memory and checks. It can be this folder or one in the cloud. It can belong to a person or a business.

```text
Owner = User | Business
Owner has many Computers
Computer = workspace + files + tools + secrets + memory + agents + validation loop
```

`atris computer card` shows the card for this folder. Cloud computers need `atris login`.

## Choose the Orb model for a project

On a project without a team, the Orb shows zero active members without scanning Git worktrees for the count. When you flip a card or go back from the team view, the current card dims slightly while the next one loads. The sphere groups dots of the same brightness for faster drawing and paints overlapping dots separately.

Run `atris gm phone` from your project and open **Model** on the phone page. Save a local choice or select **Automatic** to clear it. A newly listed provider is eligible for the next request as soon as you save it. The Orb keeps your preference if the provider signs out. Reopen **Model** after switching accounts to refresh the list. Saving a choice checks the list again. If the model is gone, the previous preference stays in place. Once the picker detects a sign-out, that provider also sits out automatic fallback for this project until the picker confirms sign-in or you restart the Orb. Missing providers and timed-out checks preserve a known sign-out. Otherwise the picker labels unverified providers.

## Check a cloud mission

Run `atris check <mission-id> --json` to read the checks for that mission. A pass requires matching mission IDs, at least one reported check and positive results for every check. A failed or unfinished mission cannot pass on cached proof. Use `atris proof` to see the latest mission’s reported changes. If one copy of a result reports a failed check or review, both the proof and Element flag it for review. Refresh the card with `atris element loops --cloud`.

## Follow a roadmap in Element

Run `atris loop report` to see queued, in-flight and completed items in the **Open loop items** section of `ROADMAP.md`. Use `atris loop add "your goal"` to queue work. With `--json`, check `added` to see whether a new row was written. Repeating an open goal succeeds with `alreadyPresent` set to true. Invalid requests exit with code 1.

Local runs and `atris loop create-next` wait for today’s inbox and active tasks to clear. Only one worker at a time can choose the next goal in a project. A claim counts as unfinished work. If the task was created but `roadmap_claimed` is false, check the task and roadmap before retrying.

Keep `ROADMAP.md` and today’s journal as regular files. If the queue is incomplete, Element shows the recognizable rows and pauses automatic selection and claims. A new day can start without a journal. A journal that cannot be read pauses selection. A mission waiting for its next goal also waits for repairs before recommending a stop or taking a suggestion from an older report. If the journal or task list is unreadable, run `atris element loops` to see the reason. Restore access and retry. A paused read or failed local run returns a nonzero exit code.

The saved task list keeps active workers, reviews and blockers visible even with more than 500 open tasks. The compact list keeps eight recent completions and eight archived tasks, plus outstanding merges and the last result for each active claimant or worker queued or running in this checkout. Keep the local queue with the saved list to see workers without a claim. For finished tasks, Element can check up to 256 earlier events behind the eight visible events for proof and handoffs. Export again from the live board to refresh an older copy. For a separate export of a large workspace, run `atris task export --all --out tasks.json`.

A new project can start without a task database. If a running inspector loses its database, it keeps the roadmap visible, hides approvals and shows dashes for unknown counts. It retries automatically. A business watch that loses the database stops before saving a draft. Restore the database before restarting the watch.

When you select a mission from a linked Git worktree, pings, answers, pauses, stops and changes to its tasks or settings go to the owning checkout. Explicit ticks and completion also use that checkout for checks and receipts.

Mission doctor checks ready receipts against the mission, current step, verifier and review verdict. If a linked Git worktree needs attention, `atris drive --json` reports its path under `worktree_root`. Run drive from that checkout to repair its missions.

For a change reviewed in an isolated worktree, keep the original review receipt intact. Element and `atris mission doctor` flag a missing or changed review. Drive leaves it for independent review in that worktree. Older isolated reviews that lack a recorded task and receipt fingerprint also need a new review.

Run `atris drive --dry-run` to preview repairs for missions that need fresh proof. A live `atris drive` counts a check as repaired only when its result and the saved receipt agree on the mission, step and passing verdict. Failed attempts stay visible in `atris drive status --json`.

Keep mission receipts in the project. If you move one outside the project, restore it at its original path before resuming or approving work. A link to an external copy cannot supply proof.

When resuming after an interruption, Atris keeps the finished step so the worker does not repeat it. If the check changed after the step started, Atris keeps the mission blocked until the current check passes. This also applies when the original check was restored. Run `atris mission tick <id> --verify` to check again.

Repeat `atris mission run "<intent>"` to return to a matching active local mission. It keeps the selected task and the previous check. A new local mission can link to one live claim with the exact title, owner and business context. The task still needs acceptance. A replacement claim with the same title starts a fresh mission and needs its own proof. Add `--duplicate` to start a separate mission.

Run `atris improve doctor --check reward_flatline` to check whether work has earned a positive score in the last week. After a repair is filed, the score must come later. Repair credits cannot clear the warning.

When the inbox and active tasks are empty, the local loop can take the next open item from `ROADMAP.md`. An old `TODO.md` cannot block that queue. Explicit roadmap goals take priority over automatic follow-ups when the team is idle. When a scorecard closes a goal, matching suggestions in reports and wiki notes can no longer restart it automatically. This also works with Windows line endings. You can still request the work in a task or on the roadmap. Element and `atris next` leave finished and cancelled missions out of active work. A failed check, blocked mission or failed mission keeps an earlier pass from offering completion. Automatic report and wiki follow-ups skip rejected suggestions, fenced examples, HTML comments and items marked done or claimed, including matching titles in `ROADMAP.md`.

Use `atris task events <id>` for the latest 500 events in task version order. Add `--all` for the full task history or `--limit N` for the most recent N. The local board API returns the same recent window at `GET /api/tasks/<id>/events`. To read older events, pass `next_before_version` as `?before_version=N` until the response returns null.

In `atris element inspect`, use **Next** and **Previous** to browse 50 cards at a time. Switching filters returns to the first page. The inspector and `atris element review` show how many decisions you set aside with **Later** and warn if more cards remain after 600. Answer waiting chats in their own windows. In an agent session you can browse cards, but only a person can accept, revise, dismiss or set them aside. A result shows its linked mission, blocker and available proof. When a mission has several results in review, Element shows how many still need attention and identifies the mission on each linked card. Choose **Accept result** or **Request changes**. In an interactive `atris element review 3` session, type `revise 2` to explain what needs to change on the second result. This keeps the note on the task and clears the old sign-off. It does not start a worker. When you hand in work with `atris task ready PRJ-1 --verify "node --test"`, Element checks the saved receipt for that submission. The automated review loop also checks for edits to that receipt. Element requires receipts and member checks dated after the most recent reopening or revision. Later notes won’t hide a valid receipt or an archived approval from the mission check. Reopening a task or requesting a revision requires fresh proof. If automatic approval requires an independent review, that review must cover the new attempt. Anyone who helped build an earlier version still counts as an author. A negative review withdraws that reviewer’s pass on pending work. A score of zero records a pass without awarding points. If you supply a score, enter a number. A blank or invalid score leaves the pending review unchanged. The task card and `atris task show --json` use task versions to keep the latest decision visible if a clock moves backward. The CLI and task detail API retain prior submissions in the event history and show proof from the current attempt in the review. After cleanup, Element keeps the last accepted change with a receipt and flags missing evidence on linked missions.

Open `atris element inspect` to see roadmap progress alongside the latest mission and teammate activity.

Run `atris activate` to see up to three current moves. Open `atris moves` and check the list there before choosing. Type `approve 1, dismiss 2` (or `1 k2`) to approve the first move and dismiss the second. You’ll see the next suggestions immediately. Press Enter to skip. Approving a roadmap item adds it to today’s inbox and claims it. If the claim fails, check `ROADMAP.md` and approve the same move again. Atris reuses the inbox entry.

If Element pauses because it can’t verify earlier choices, check `.atris/state/moves.decisions.jsonl`. Restore a complete copy with one approval or dismissal per line, then run `atris moves` again. Deleting the file would lose earlier decisions.

Suggestions in `atris moves` respect business and workspace IDs. The same filters apply to task suggestions, pending approvals and recent task outcomes in `atris next --agent`, `atris now --agent` and `atris task next --agent`. A saved ID for a claimed task expires when someone replaces, reassigns or reclaims the task. Get a fresh ID from `atris moves --json`. At the prompt, a number refers to the list you saw. If the selected work changed, Atris asks you to refresh before saving. With `--approve` or `--kill`, a number uses the current list. Approve a business proposal on its original Element card so the assigned person receives the full instructions. After switching businesses, refresh the list before approving by ID. Older records without either ID remain visible in the project. If you switch businesses during a run, the mission card tells you to switch back before choosing a follow-up.

When someone else hands in a claimed task, the approved result follows the recorded builder. If Element cannot match a task link, it flags the mission and keeps any review failure visible. If queued or claimed entries share a title, Element shows their line numbers in `ROADMAP.md`. Compare their scope before starting another copy.

The owner brief filters reviews, deliveries and team ratings by business and workspace. Untagged tasks are shared across the project. Journal completion and XP totals still cover the whole project.

In `atris brief`, type `a 1` to accept the first eligible task when it appears as item 1. If the business, task or proof has changed, review the latest work before accepting. Use `atris task show <id>` to inspect it.

If a task changes during verification, Atris stops acceptance. Read the new work with `atris task show <id>` and check the proof again before accepting.

The local run loop checks the live task before and after review. It needs a newer hand-in and a passing receipt for the checked code. For a mission with a verifier, use its latest passing receipt. Linked tasks must be readable and belong to this project. If two tasks share a short ID, use the full ID from `atris task list --json`. If a link is missing or malformed, check `atris task list` and repair it before retrying. Element keeps the last accepted change visible while the next one awaits approval. A passing check cannot replace task acceptance, even when you link the task while the check runs. The main checkout also recognizes tasks in its linked Git worktrees.

Changing the verifier requires another check. A failed review or interrupted check overrides a passing summary. When you resume a completed step with conflicting evidence, Atris keeps the receipt and blocks completion without repeating the work. Mark an item `[x]` only after its own acceptance criteria have been met.

### Check whether a test catches a known defect

For a focused Node regression test, put the same test file in your working copy and a trusted second copy that still has the bug. The following example runs code in both folders.

```sh
atris task ready T-1 --verify "node --test test/price.test.js" \
  --control-root ../shop-before --result "Invoices now include the correct total."
```

The test must pass here and fail with an assertion on the broken copy. Both files must match byte for byte and contain one named test. A test that passes on both versions, fails to load or skips the assertion leaves the task unsubmitted. The receipt records the comparison under `control`. The comparison is optional and only covers the defect you chose.

## Measure outcomes in Element

Run a check from the project folder. Each type of check stores its latest reading in the local Element inspector. When two checks of the same type overlap, only the one started last can publish a result. The earlier one returns unknown. Use `--json` for the exact question, source, observation time, unit, expiry and result.

```sh
atris element check ci atrislabs/atris
atris element check roadmap-ci
atris element check roadmap-prs
atris element check first-use
atris element check networks
atris element check test test/price.test.js
```

The CI check uses the signed-in GitHub CLI to count up to 20 consecutive first-attempt successes in `ci.yml`. The network check reads the linked team's active networks and counts those with a group you have joined. Incomplete access leaves the result unknown. Both readings expire after 15 minutes. Group counts are specific to your sign-in. After signing out, switching accounts or refreshing credentials, run `atris element check networks` again to update Element and pack previews.

Run `atris element check first-use` from an up-to-date CLI checkout to verify the latest scheduled install and announcement check. The weekly check opens the saved file offline at 1200 × 630. Element shows the npm version and whether the announcement fits in portrait and landscape phone windows. Use `atris element check first-use --compare /path/to/market.html` to compare the saved announcement from the recording with the weekly file. Element reads a regular HTML file up to 1 MiB locally. It never opens the page in a browser or uploads the file. Add `--json` to see the comparison separately from the weekly check. A match confirms identical files only. The receipt must show checkout, Node setup and the announcement check succeeding once each in that order. Missing or conflicting evidence leaves the check unverified. Manual runs cannot satisfy it. It expires a week after the run began. The separate unaided recording still needs a reviewer.

When automatic merging is enabled, Atris checks the queued pull request number, source and target branches, repository boundary, commit and merge time before closing its linked jobs. If GitHub has incomplete details, Atris keeps the entry for a later check. If the target changes, someone requests a revision, or a job is reopened or claimed again while the change waits, that job stays open for review. The hourly check saves a pull request’s merge time and identity in task history so reopening the task cannot credit that merge twice.

Run `atris element check roadmap-prs` to list open pull requests in atrislabs/atris older than seven days, including drafts. Element shows the count and up to six numbers. Exit 0 means none are overdue, 1 means some need review and 2 means the queue could not be verified. This read-only check does not assess duplicate business themes or close any pull requests.

From an Atris CLI checkout, `atris element check roadmap-ci` verifies the first attempt of each consecutive run against the CI files at `71f14fa92`. It requires 30 unit jobs for scheduled and manually started master runs or 12 for pull requests, plus decks and the final test. Each job must show its required steps in order. Only the conditional Node setup may be skipped in a successful job. A saved pass without step evidence needs a fresh check. The merge queue uses a different plan and stops the count. Missing local commits, an incomplete GitHub response or a changing run list leave the check unknown. Use `--json` to inspect job evidence. While a new first attempt runs, Element shows the last verified count and the number pending. Even at 20, pending returns exit code 2 and cannot pass the goal. A retry breaks the streak.

For a failed pull request or full CI run, open the failed job’s annotations to find the test file. When Node identifies a failed assertion in a split test, the annotation links to the original line and names the part. File timings still use the part filename.

The test check runs a single trusted Node test file. It needs a passing test and no failures. Its reading expires after five minutes or when the test file changes. These observations never approve work or replace checkout-bound task evidence. Exit codes are 0 for a pass, 1 for a missed target and 2 for missing evidence or invalid input.

## Run a business through Element

Open older proposals without a recorded business in their original checkout. Switching businesses or workspaces hides linked drafts from the inbox and worker brief. Element checks the link before it dismisses, approves or starts a draft. Switch back to review it. If you switch while a teammate replies, return to the original business and ask again.

Local feed posts, replies, activity and reminder threads stay with the business and workspace that recorded them. Switching back restores their history. Refresh the brief after changing workspaces. A workflow that finishes after a switch reports whether it passed and keeps its output out of the new feed. If you switch teams while reviewing a card, reopen it in the original feed to approve, request changes, dismiss or pass. If you switch while a campaign saves your answer, Element confirms receipt without copying it to the new feed. The inspector keeps unsent messages and replies in the current tab for their original business and workspace. Closing or reloading the tab discards those drafts. Inspector clients must include the current `room_key` from `/api/state` when posting or replying. Clearing one linked feed leaves the others alone. Older files without ownership information stay on disk and appear only in the unlinked folder.

Use `atris feed notes` to see what the team learned in the current business and workspace. Linked preferences are local to this checkout. Existing notes without a business record stay in the unlinked project. Switching back restores the original list. Removing a preference leaves the original conversation and daily log on disk.

Run `atris element business <team>` after signing in. It shows what the business does, what needs a decision, the first move for today and how to check the result. Its computer can join several networks. Each network can contain private groups. “You joined” refers to your own group membership. If a list is incomplete, Element shows “Groups unavailable” and leaves the network check unknown. Joining a network does not give anyone permission to run commands on the computer.

Run `atris element check networks` to see how many groups you joined and how many active networks they belong to. For example, three groups in two of the business’s five active networks meet the goal of at least one network with a joined group.

In the linked business folder, run `atris element inspect` and select **Read business brief**. Pick an available teammate and select **Create proposal**. Review the card under **Needs you** before approving it. Follow progress under **Working**. When a result needs review, check its evidence under **Needs you** before accepting it. A reported result can lack passing checks. If the evidence changes during an interactive review, Element asks you to read the card again before approving it.

For hourly checks, choose a member from `atris element members`. For example, if you have a member named scout, run:

```sh
atris element business --propose scout --watch
```

Leave that process running on an always-on computer. In the linked project, `atris element loops` and the inspector show local watches, the next check, the last private proposal and any delay. A watch disappears when the process exits or its status goes stale after 90 seconds. It reads the plan now and hourly, with at most one new local draft proposal per business day. Choosing a different teammate for an existing proposal leaves the assignment intact. Element shows the existing owner and omits the approval shortcut. It carries unfinished work forward, waits through empty plans and retries temporary outages. If the inbox fills up or the proposal needs shorter or plainer wording, it waits for a correction and checks again in an hour. The watch remembers the original folder, team and workspace. It checks them before reading the next plan and again before saving a proposal. Switching workspaces stops the watch even within the same team. Restart it in the intended folder. If the signed-in account changes, access is refused, two teams have the same ID or the business changes, the watch stops. Stop with Ctrl+C. Omit `--watch` for one pass. The proposal asks for private work only. No network or group membership changes automatically.

A private draft keeps its no-send instructions when edited. After a revision, review the current card in Element. A proposal stays tied to the original business through approval, worker startup and helper pickup. If you switch the folder to another team, restore the original link to resume the draft. Helpers recheck the link before asking questions, passing work on, reporting progress, running a check or submitting results. If the link changes during a check, inspect its outcome before starting a new claim. A queued worker skips a draft if the task has left the open state or the assignment, business day or approval no longer matches.

Review the actual proposal. Use the printed `atris element approve <card> --seen <stamp>` to approve exactly what you saw. Bare `atris element approve` chooses the next waiting local decision, which could be a different card. Check `atris element --filter working` for progress and `atris element --filter done` for results. Approval can queue work or leave protected work on hold.

## Skills

Atris ships a skill catalog in `atris/skills/`. `atris init` installs it and links it for your coding tools.

Examples:
- `atris`, `autopilot`, `autoresearch`, `wiki`, `loop`
- `backend`, `design`, `copy-editor`, `meta`, `writing`
- `github`, `email-agent`, `calendar`, `drive`, `slack`, `notion`, `slides`, `x-search`, `ramp` (these need `atris login`)
- `youtube` (notes on a video work without an account)
- `apps`, `create-app`, `create-member`, `memory`, `magic-inbox`, `improve`, `skill-improver`, `flow`

```bash
atris skill list
atris skill audit <name>
atris skill fix <name>
atris skill create <name>
atris skill link --all
```

## Update

```bash
atris upgrade       # Install the latest CLI and refresh this project's guide
atris update        # Preview all workspace changes
atris update --yes  # Apply workspace changes
```

Packaged installs refresh `atris/atris.md` on `atris upgrade` or `atris update --self`. After a background or direct npm update, open each project with `atris`, `atris boot` or `atris atris.md` to pick up the new guide. No directory scan is needed. Use `atris update --all` to preview updates across a folder of projects.

Put project notes **after** the shipped guide. Atris recognizes earlier versions by their full text and keeps appended notes. It leaves guides edited in the middle for manual review. Business workspaces have their own templates. Git installs, linked worktrees and CI skip automatic guide updates. Set `ATRIS_AUTO_UPDATE=off` to opt out of automatic updates.

---

**License:** MIT | **Repo:** [github.com/atrislabs/atris](https://github.com/atrislabs/atris.git)
