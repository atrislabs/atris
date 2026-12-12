# MAP notes: the deep map with rg shortcuts and code refs

- Fresh walks check arrival even on resumed cards in `lib/element-walk.js:59`, then handle a confirmed handoff at line 156. Contributions are validated in `lib/feed-room.js:174`. The optional background request observes the team limits in `lib/feed-team.js:1394`. Run `node --test test/element-walk.test.js test/element-fresh.test.js`.
- For Element voice walks, `lib/element-cycle.js` (`filterCycleCards`) limits the default feed by arrival time. `lib/feed-room.js` (`addResult`) saves the recap and evidence. `lib/element-publish.js` (`publish`) sends it to a business. `lib/element-walk.js` (`walk`, `formatSpokenCard`) handles playback, confirmation and offline evidence. The walkthrough runs in `test/element-walk.test.js`.

- Endpoint speed checks: `commands/perf.js` (`perfCommand`), `lib/perf.js` (`measure`, `summarize`, `rankRuns`), `lib/perf-routes.js` (`fetchRoutes`, `rankRoutes`, `printRoutes`), `lib/perf-html.js` (`renderHtml`); runtime coverage in `test/perf.test.js`.

The short routing table is `atris/MAP.md`. This page points to one note per area, each with refs that name the file and the function, plus `rg` search shortcuts. Open only the note your work touches. `atris doc-health` checks every ref in these notes and `atris doc-health --fix-refs` pins old line refs to their function names.

- How `bin/atris.js` routes commands, the plain-English entry, flag parsing, chat and the ax app. Open [cli-entry.md](map/cli-entry.md) when you change how a command is dispatched, parsed or named.
- What runs when a session starts: activate, brain, setup, the first-minute view and the context gatherer. Open [boot-and-first-minute.md](map/boot-and-first-minute.md) when you touch session start, activation or the first screen a person sees.
- Login and logout, tokens and refresh, the API client, config files, the auto update check and portable local roots. Open [auth-and-config.md](map/auth-and-config.md) when you touch sign-in, credentials, API calls or where local state lives.
- The task database, claims, the task plane, task production readiness and returned jobs. Open [tasks.md](map/tasks.md) when you change how tasks are created, claimed, released or closed.
- Verification, code review, receipts, scorecards and the auto-accept gate. Open [review-and-receipts.md](map/review-and-receipts.md) when you change how work is checked, certified or proven.
- Autoland and its hourly pass, the landing contract, member worktrees and merge queues. Open [landing.md](map/landing.md) when you change how finished work lands on main or how working copies are made and reaped.
- Releases, version checks, publish and the balanced CI test groups. Open [release-and-tests.md](map/release-and-tests.md) when you cut a release or change how tests are grouped and run.
- The mission runtime: rooms, runners, ledgers, protected lanes and late pings. Open [missions.md](map/missions.md) when you change how a mission starts, runs, recovers or reports.
- Human-facing missions, goals, the overnight runner and the Codex goal bridge. Open [human-missions-and-goals.md](map/human-missions-and-goals.md) when you work on goals a person sets or the overnight runner.
- Campaign judges, traces, loops, cadence and learning reports. Open [campaigns.md](map/campaigns.md) when you change long goals that run until a judge passes.
- Autopilot and its legacy loop, the run front door, the pulse heartbeat, auto-advance and the wiki upkeep loop. Open [autopilot-and-loops.md](map/autopilot-and-loops.md) when you change an unattended loop or a tick.
- Improve, RSI, experiments, bench, compile, lessons and project learnings. Open [improvement-and-learning.md](map/improvement-and-learning.md) when you change how the system scores itself, runs experiments or keeps lessons.
- Member runs, wake announcements, goal loops, assigned jobs and member maintenance. Open [members.md](map/members.md) when you change how a team member is woken, run or handed work.
- For a member’s next task or idea, see `lib/member-next-work.js` (`pickMemberNextWork`). `commands/member.js` (`memberGoalFromMission` and `wakeRuleTerminalMissionGoal`) reports an ended mission. The command and both signals are exercised in `test/member-next-work.test.js`.
- The fleet that runs many members at once, the orb and zen. Open [fleet.md](map/fleet.md) when you change how parallel members are dispatched or summarized.
- The engine registry, engine resource readings and cleanup, runner commands, model aliases, dispatch settings and independent mission reviews. Open [engines.md](map/engines.md) when you add an engine, change which model runs a job or debug a dispatch.
- The idea inbox, idea ticks and scores, wishes, teammate names and decisions. Open [ideas-and-wishes.md](map/ideas-and-wishes.md) when you work on how a raw idea or wish becomes work.
- XP, career records, ratings, balances and scoreboards. Open [scores-and-xp.md](map/scores-and-xp.md) when you change how work is counted or credited.
- Video notes, captions, search, watch and digest, plus X search and research sweeps. Open [youtube-and-research.md](map/youtube-and-research.md) when you work on the video notes rail or research tools.
- Business owners and computers, cloud sync, pull and push, sites and the local computer bridge. Open [business-and-cloud.md](map/business-and-cloud.md) when you touch business workspaces, sync or anything that runs in the cloud.
- Agent home and model publishing: `commands/agent-home.js:27` help, `commands/agent-home.js:46` routing, `commands/agent-home.js:54` agent lookup, `commands/agent-home.js:314` publish and unpublish, `commands/agent-home.js:398` command entry; `bin/atris.js:2285` dispatch; `test/agent-publish.test.js:1` checks.
- Decision feed, local edition: `bin/atris.js:31` fast path, `commands/decision-feed.js:522` handles (which feed a command means), `commands/decision-feed.js:278` run; `lib/feed-core.js` FEED_MAX_RUNNING, `lib/feed-core.js` readFeedRows, `lib/feed-core.js` taskProof, `lib/feed-core.js:529` pump, `lib/feed-core.js` runEntry, `lib/feed-core.js` buildTaskCards, `lib/feed-core.js` decisionBlock, `lib/feed-core.js` listCards, `lib/feed-core.js` proposeCard, `lib/feed-core.js:1926` decide, `lib/feed-core.js` requestMoreIdeas; `lib/feed-plain-words.js` plumbingWords; `lib/feed-visuals.js` checkSvg; `lib/protected-lane.js` protectedLaneOf; `lib/workspace-root.js` linkedWorktreeRootsFromDisk; `lib/feed-core.js` placeOf and `lib/feed-core.js` queueOf (reading queue, as the cloud feed), `lib/feed-core.js` passCards, `lib/feed-core.js` setWaiting, `lib/feed-core.js` clearWaiting, `lib/feed-core.js` listWaiting, `lib/feed-core.js` waitingCards (stopped chats first, atomically saved in `.atris/state/feed/waiting.json`, expire after 24 hours, never passed or decided), `test/feed-waiting.test.js:1` checks, `lib/feed-core.js` talkBriefLines (waiting messages that open a member's run, used by `commands/mission.js` buildTickPrompt and `commands/member.js` buildMemberSubagentShell); `commands/decision-feed.js:511` route (old bare call kept for scripts one release); `test/decision-feed.test.js:1` checks.
- Feed team side: `lib/feed-team.js` listEngines, `lib/feed-team.js` memberEngine (own roster line, feed default in atris/.config, workspace default), `lib/feed-team.js` setOn (the `atris wake`/`sleep` switch), `lib/feed-team.js` runTurn and `lib/feed-team.js` answerTalk (one streamed tool-free turn), `lib/feed-team.js:698` ping, `lib/feed-team.js` runPing (read-only), `lib/feed-team.js:950` emit, `lib/feed-team.js:1055` start, `lib/feed-team.js:1167` repair, `lib/feed-team.js:1221` doctor; recovery in `lib/feed-core.js` runEntry, `lib/feed-core.js` settleTask, `lib/feed-core.js` returnToWaiting, `lib/feed-core.js` reconcileRuns; behaviour list `test/feed-behaviours.md:1`, runner `scripts/feed-behaviours.js:1`, soak `scripts/feed-soak.js:1`.
- Feed project setup: `lib/feed-setup.js` setup (team, read, questions; one step event each), `lib/feed-setup.js` answered (a person's reply on a setup question into the lessons, then the next question), `lib/feed-setup.js` skip; `lib/feed-team.js` start (`onStep`, `ping: false`, `whenNoneOn`); `lib/try-repo.js` buildRepoMap (`maxFiles`, `maxMs`, `skipTop`, `capped`); checks `test/feed-setup.test.js:1`.
- Feed card discussion: `lib/feed-team.js` askMember (`feed talk --member`, any awake member answers on any card, counted like a ping), `lib/feed-team.js` peopleComments (what a think turn may answer with ANSWER P<n>), `lib/feed-room.js:473` replies (`feed replies <card>`), `lib/feed-room.js` REPLY_MAX (1000); checks `test/feed-discussion.test.js:1`.
- Agent always-on check-ins: `commands/agent-always-on.js:23` help, `commands/agent-always-on.js:40` --every parsing, `commands/agent-always-on.js:130` plain error lines, `commands/agent-always-on.js:171` bill printout, `commands/agent-always-on.js:225` command entry; `bin/atris.js:2280` dispatch; `test/agent-always-on.test.js:1` checks.
- Packs, apps, buying, Google and Slack integrations and outside CLI wrappers. Open [packs-apps-and-integrations.md](map/packs-apps-and-integrations.md) when you work on packs, apps or a connected account.
- Slop checks, voice, design checks, outbound gates, local HTTP server safety and the sentinel security audit. Open [quality-and-security.md](map/quality-and-security.md) when you change a quality gate or review security.
- Init, update, workflow, wiki, skills, doc health, the map tools and the hourly map note fold. Open [workspace-docs-and-maps.md](map/workspace-docs-and-maps.md) when you change workspace setup, docs, skills or these map notes.
- Daily logs, status, launchpad, analytics, briefs, recaps and visualize. Open [journals-and-briefs.md](map/journals-and-briefs.md) when you change journals, status views or summaries.
- Nexus people commands and map notes from member changes that no area has claimed yet. Open [member-notes.md](map/member-notes.md) for Today pagination or when no note above fits.

New notes go in the area note that owns the code. Write a ref as the file and the function it points at, like `lib/map-refs.js` (`fixMapDocs`), with no line number. Line numbers move with every change. Each rewrite of a shared map line used to be a merge conflict for the next branch.

- `atris element listen` in `commands/element.js` (run) hands a single fresh card to a voice agent through `lib/element-listen.js` (listen). Confirm only after playback.

## Daily Element scoreboard

Run `atris element scoreboard --file receipts.json --day 2026-12-12 --zone America/Los_Angeles --json`.
Read-only local estimates. This does not award Project 99 points or verify an external proof.
Use a trusted JSON array containing the full history through the target date for correct incremental credit.
Include stable outcome_id across cards for shared outcomes. A card_id is the fallback.
Each recognized stage counts once per outcome. The first credited member at each threshold gets only the XP increase.
Supply timestamps with offsets. Default reporting zone is UTC. Zero means no qualifying evidence in this input.
Swarlo claim and blocked report rows supply starts and unresolved blockers. They never prove shipment.
For native completion supply an accepted Element receipt under receipt with matching owner, card_id and an at timestamp.
For normalized events use reviewed (0), accepted (5), approved/declined (10), completed (25), shipped/activated (50), paid (100).
Example:

```json
[{"at":"2026-12-12T18:00:00Z","outcome_id":"demo-1","owner":"shannon","stage":"approved","verified":true,"proof":"decision-1"}]
```

Check with `node --test test/element-scoreboard.test.js`. Implementation lives in `lib/element-scoreboard.js`.
