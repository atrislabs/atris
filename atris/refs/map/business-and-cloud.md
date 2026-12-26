# Business and cloud

Business owners and computers, cloud sync, pull and push, sites and the local computer bridge. Exact `file:line` refs and search shortcuts. Back to [MAP-NOTES.md](../MAP-NOTES.md).

## CodeOps experiments

The CLI routes through `computerCodeOpsExperiment` in `commands/computer.js`. Choice, trial storage and blind grading live in `lib/codeops-experiment.js`. See [usage and evidence](../../../docs/codeops-experiment.md).

## Product Model: Owners Have Computers

This repo is the public CLI surface, so product language matters here.

Core model:

```text
Owner = User | Business
Owner has many Computers
Computer = workspace + files + tools + secrets + memory + agents + validation/RL loop
```

Keep `business` as the shared owner in the schema and CLI internals.
Externally, a business owner may be a company, lab, collective, community, artist, team, or project.
Computer type carries the function: `business_ops`, `codeops`, `research`, `crm`, `reporting`, `event_ops`, or `support`.

For details, read `atris/wiki/concepts/owner-computer-model.md` before changing business/computer commands or public help text.

**Search Patterns (ripgrep shortcuts):**

## Search shortcuts: Modular commands

```bash
rg "Plan only|refuseBrainWriteWithoutYes|--yes" commands/sync.js commands/brain.js bin/atris.js test/dogfood-pass2.test.js  # update/brain default plan-only; writes require --yes; non-TTY without --yes exits 2
rg "isProtectedHook|isArchivedMember|newer template exists" commands/sync.js test/update-preserves-team.test.js  # update never re-adds archived members, never replaces a changed MEMBER.md, never downgrades a project hook
rg "syncCheckoutCommand|checkoutBehindMessage|trackedTreeIsClean" commands/sync-checkout.js lib/checkout-sync.js bin/atris.js commands/status.js test/sync-checkout.test.js  # Current-branch fetch + fast-forward command (--backup saves tracked edits to ~/.atris/backups/<repo>/ first) and boot/status upstream-behind warning
rg "logSyncAtris" commands/log-sync.js      # Log sync command
rg "requireAccountBound|account-global|isBoundBusinessWorkspace|looksLikeBusinessSlug|--account|helpOnly|Pass --yes to create a live business|Pass --yes to publish" lib/account-bound.js bin/atris.js commands/business.js commands/terminal.js commands/fleet-report.js commands/site-deploy.js commands/chat-scan.js test/dogfood-pass2-t1-t5.test.js test/dogfood-pass4.test.js test/dogfood-unbound-live-writes.test.js test/business-ship.test.js  # Unbound folders refuse business/rainmaker/avail/feedback/agent/terminal/fleet-report/site deploy unless --account; bare business, --help, help, and quickstart print usage without --account; business ship and site deploy also need --yes; terminal/fleet-report parse --help/--json before slug; looksLikeBusinessSlug (lib/account-bound.js:18) rejects --json/--help
rg "businessCommand|createCanonicalBusinessWorkspace|startBusinessWorkspace|shareBusinessWorkspace" commands/business.js lib/business-core.js  # Business workspace flows and collaborator handoffs
rg "computerCreate|computerSetup|formatEngineSeats|runEngineSeatsCommand|readyCheckEngineLogin|computerActivate|computerDelete|parseComputerCreateArgs|parseComputerDeleteArgs|computerLocal|buildComputerCard|computerCard|resolveBusinessContext|ensureBusinessAwake|workspaceMismatchHint|ENGINE_SEED_META|normalizeModels|normalizeDuty|printRoster|speakFirstMinute|canPersistEngineRegistry" commands/computer.js lib/computer-core.js commands/engine.js lib/engine-registry.js lib/first-minute.js test/engine.test.js test/first-minute.test.js test/computer-create.test.js  # AI computer lifecycle/local/cloud/card, named engine seat visibility, config-driven engine models and duties, setup live proof, explicit business-computer activation, readiness, and workspace-mismatch recovery; empty-folder engine/engines/--json reuse speakFirstMinute and skip engines.json seed
rg "hostAction|archiveOutbox|hostDeliver|hostCommand|locked|memberInstall|updateMemberSkills|command === 'host'" lib/host.js commands/host.js commands/member.js lib/member-scaffold.js bin/atris.js test/host.test.js  # Host room setup, introductions, Slack delivery, draft outbox, archival, packaged member install, and skill update tests: lib/host.js:315 lib/host.js:94 commands/host.js:24 commands/member.js:4301 lib/member-scaffold.js:194 bin/atris.js:3273 test/host.test.js:95
rg "pullAtris|pullBusiness" commands/pull.js  # Cloud pull (journals + businesses)
rg "pushAtris|buildPushChangePlan|buildPushUploadBatches|sync?timeout" commands/push.js test/push-scoped.test.js  # Cloud push: manifest-hash skip, small upload batching through /sync, delete guard, and S5 regression
rg "cloudAtris|cloudClean|collectCloudOrphans|parseCloudCleanArgs|showOrphans" commands/cloud.js commands/business-sync.js bin/atris.js lib/known-commands.js test/cloud-clean.test.js  # Cloud clean: list/delete cloud files not present locally, and sync --status --show-orphans
rg "businessSync|parseBusinessSyncArgs|--watch|command === 'watch'|knownCommands" commands/business-sync.js bin/atris.js lib/known-commands.js test/watch.test.js  # Business sync/watch surface, including top-level `atris watch` alias for `sync --watch`
rg "businessRoom|businessProducts|businessOrders|businessStore|normalizeOrdersPayload|deployBusiness|files failed to upload" commands/business.js lib/business-core.js bin/atris.js test/business-ops.test.js test/business-deploy.test.js  # Live business room, product/order lists, the web-compatible storefront switch, and truthful workspace upload failures over the production HTTP API
rg "liveCommand|runFreshnessCycle|collectSnapshot" commands/live.js  # Keep business brain fresh by doctor/pull/watch/push
```

## Feature: Spec Update (`atris update`, `atris update --all`)

**Purpose:** Updates local atris.md to latest package version. `--all` propagates across every atris project under cwd.

- **Entry point (single project):** `commands/sync.js:478` (syncAtris function)
- **Entry point (workspace):** `commands/sync.js:976` (syncAtrisAll function)
- **Startup/help guard:** `bin/atris.js:192-197` skips global and project skill sync for every help invocation; `bin/atris.js:1724-1750` dispatches `update|sync --help` before command-specific template sync work
- **Discovery helper:** `commands/sync.js:892` (_findAtrisProjects: walks subtree, max depth 8, skips node_modules/.git/dist/build/worktrees)
- **Single-project logic:**
- Validates atris/ folder exists
- Compares content with package atris.md
- Copies new version if different
- Prompts user to regenerate MAP.md and agents
- `--dry-run` is write-free across startup skill sync, core files, migrations, project skills and symlinks, Claude adapters/settings, and wiki scaffolding; it prints each planned change and a summary instead
- **Workspace logic (`--all`):**
- Scans cwd recursively for every `atris/atris.md`
- Builds per-project plan (added/changed/skipped), prints before writing
- Skips real business workspaces (detected by business template header `# Atris Boot Protocol`): those route through `syncWorkspaceTemplate`
- atris-cli itself always dogfoods canonical files regardless of business.json
- Confirms before writing unless `--force` / `--yes` / `-y`
- `--dry-run` prints the plan and exits
- **Regression:** `test/commands-1.test.js` covers `update --help` and `sync --help` as non-mutating usage output, including a stale global skill sentinel under a temporary HOME
- **Dry-run regression:** `test/update-dry-run.test.js` snapshots a minimal project plus temporary-HOME global skill, then proves single-project `update --dry-run` and `sync --dry-run` leave both trees byte-for-byte unchanged
- **Business dry-run regression:** the same file proves a stale business skill is counted as a planned update while project and temporary-HOME trees remain byte-for-byte unchanged
- Update and sync previews also skip `lib/usage.js` telemetry so an existing `.atris/` directory does not gain `state/usage.jsonl` during a dry run; normal commands still record usage
- Update and sync help use the same telemetry guard, and the business fixture proves both help paths leave workspace and temporary-HOME trees byte-for-byte unchanged
- The central CLI dispatcher suppresses usage telemetry for every help path, including bare help; business snapshots cover bare, update, sync, upgrade, and now help while normal commands still record usage
- The same dispatcher guard applies to every `--dry-run`; a real business-workspace `clean --dry-run --json` snapshot proves previews do not create usage state, while normal telemetry tests remain green
- **Value:** Keep canonical docs (atris.md, PERSONA.md, GETTING_STARTED.md, CLAUDE.md) in sync across a multi-project workspace in one command

**Search:** `rg "showUpdateHelp|syncAtris|syncAtrisAll|_findAtrisProjects|update and sync --help" bin/atris.js commands/sync.js test/commands-1.test.js`

## Feature: Pull (`atris pull`)

**Purpose:** Pull remote journal/business data into the local workspace

- **Entry point:** `commands/pull.js:112-200` (pullAtris function)
- **Helpers:** `pullBusiness` (`commands/pull.js`), `pullGeneralJournal` (`commands/pull.js`), `pullMemberJournal` (`commands/pull.js`)
- **Exports:** `module.exports = { pullAtris }` (`commands/pull.js:684`)

**Search:** `rg "pullAtris" commands/pull.js`

## Feature: Push (`atris push`)

**Purpose:** Publish local workspace files to the business cloud workspace, with narrow defaults for safe scoped pushes

- **Entry point:** `commands/push.js` (`pushAtris`)
- **Scoped push (S4):** `parsePushArgv` / `mergePushScopes` / `resolveChangedScopePaths`: `atris push <file...>` and `atris push --changed` (manifest hash diffs via `lib/manifest.js`) become `onlyPrefixes` for `buildPushChangePlan`
- **Safety:** drift gate (S1 safe-path-first message with `atris sync --review` and `atris push --only` escape hatches via `renderDriftBlock`), mass-delete guard, `analyzePushSafety` / `renderPushSafetyBlock`, `--force --allow-broad-workspace` requires interactive y/N confirm (skippable with `--yes`) via `needsForceBroadWorkspaceConfirm` / `promptConfirm`
- **Regression:** `test/push-scoped.test.js`, `test/generated-line-regressions.test.js`, `test/push-safety-ux.test.js`

**Search:** `rg "parsePushArgv|mergePushScopes|resolveChangedScopePaths|buildPushChangePlan|renderDriftBlock|needsForceBroadWorkspaceConfirm|promptConfirm" commands/push.js test/push-scoped.test.js test/push-safety-ux.test.js test/generated-line-regressions.test.js`

## Feature: Sync review conflict handler (`atris sync --review`)

**Purpose:** S2 default conflict handler. Lists each conflicting file from the latest `.atris/sync/conflicts/*` packet, then picks local / cloud / merge. Non-interactive via `--take local|cloud`. Merge writes standard `<<<<<<< local` markers into the target file and never dumps workspace `*.remote` sidecars.

- **Entry:** `commands/business-sync.js` (`businessSync` when `--review`)
- **Core:** `runSyncReview`, `applyReviewChoice`, `buildConflictMarkers`
- **Args:** `parseBusinessSyncArgs` (`--review`, `--take local|cloud`, `--path`)
- **Packet source:** `collectConflictResolutionEntries` (reads `*.local` / `*.remote` under latest conflict dir)
- **Regression:** `test/sync-review.test.js`

**Search:** `rg "runSyncReview|buildConflictMarkers|applyReviewChoice|--take" commands/business-sync.js test/sync-review.test.js`

## Feature: Live Brain Sync (`atris live`)

**Purpose:** Keeps a business workspace fresh for nontechnical operators.

- **Entry point:** `bin/atris.js` dispatch for `live`
- **Handler:** `commands/live.js`
- **Core flow:** `business doctor --fix` → `push <business>` → `pull <business>` → watch local files → debounced `push <business>` → periodic pull
- **Safety:** `--dry-run` prints the planned commands without cloud writes; failures stop the loop instead of auto-merging conflicts.
- **Value:** Operators can live inside the workspace without remembering pull/push hygiene.

**Search:** `rg "liveCommand|runFreshnessCycle|collectSnapshot" commands/live.js`

## Feature: Cloud Clean (`atris cloud clean`)

**Purpose:** List and delete cloud files that are not present locally, and surface them in `atris sync --status`.

- **Entry point:** `bin/atris.js` dispatch for `cloud` (`command === 'cloud'`) routes to `commands/cloud.js`
- **Handler:** `commands/cloud.js` (`cloudAtris`, `cloudClean`, `collectCloudOrphans`, `parseCloudCleanArgs`, `renderCloudCleanSummary`)
- **Args:** `atris cloud clean [business] [--dry-run] [--yes] [--delete-all]`
- **Status integration:** `commands/business-sync.js` (`businessSync`) supports `--status --show-orphans` and uses `collectCloudOrphans` from `commands/cloud.js`
- **Safety:** mass delete guard from `commands/push.js` (`isMassDeletePlan`) blocks `--yes` unless `--delete-all` is also passed
- **Known commands:** `lib/known-commands.js` includes `cloud`
- **Regression:** `test/cloud-clean.test.js`

**Search:** `rg "cloudAtris|cloudClean|collectCloudOrphans|parseCloudCleanArgs|showOrphans" commands/cloud.js commands/business-sync.js bin/atris.js lib/known-commands.js test/cloud-clean.test.js`

## Feature: Business Owners + Computers (`atris business`)

**Purpose:** Create, inspect, and sync shared business owners and their default computers, including the standalone `.atris/business.json` + `atris/` shape used for local-first business environments

- **Entry point:** `commands/business.js`, `lib/business-core.js`
- **Key flows:**
- `createBusinessInternal()` (`commands/business.js`) creates the cloud business record, caches IDs locally, and can now scaffold a default business environment
- `renderBusinessCreatedNextSteps()` (`lib/business-core.js`) renders the post-`business init` operator path: `business start`, `radar`, `task next`, member activation, mission bootstrap, onboarding, record/share, and `align --fix`
- `initBusinessWorkspace()` (`commands/business.js`) is the first-class path for `atris business init <name>`; product meaning is "create shared owner + first/default computer"
- `onboardBusiness()` (`lib/business-core.js`) works from sparse input or loose local files, then seeds raw intake, a starter brief, one person page, a first-loop page, a safe next action, an operator one-pager, a fallback starter row in `atris/TODO.md`, and a durable starter task in `.atris/state/tasks.projection.json` when `lib/task-db` is available. Accepts `--name` to auto-scaffold `.atris/business.json` in a bare directory.
- `startBusinessWorkspace()` (`commands/business.js`) powers `atris business start|check|ready`; it reads a received workspace, prints readiness, missing artifacts, first reads, first-loop commands including `atris radar`, `atris task next`, and `atris do`, mission bootstrap commands (`mission status`, `mission start`, `member goal-from-mission`), compact local Atris OS state from `.atris/state` + `atris/team`, and the `atris update` repair command when root agent adapters are missing. Supports `--cwd <path>` for handoff links.
- `shareBusinessWorkspace()` (`lib/business-core.js`) prints/writes a collaborator handoff with workspace identity, local `cd` path, cloud-aware remote `atris pull <slug>` setup when IDs exist, readiness, exact start commands with `atris radar`, `atris task next`, and `atris do`, first-loop/proof commands, mission bootstrap/resume commands, sync commands, task/review counts, mission loop state, team active-goal counts, AgentXP gate state, and missing next action. Missing root agent adapters point collaborators to `atris update`.
- `recordBusinessRun()` (`lib/business-core.js`) appends a finished recap into `.atris/state/events.jsonl`, `episodes.jsonl`, and `scorecards.jsonl`
- `createCanonicalBusinessWorkspace()` (`lib/business-core.js`) writes `.atris/business.json`, reuses `syncBusinessCanonical()` from `commands/sync.js`, then calls `ensureBusinessRootAgentAdapters()` from `commands/sync.js` to seed root `AGENTS.md`, `CLAUDE.md`, and `GEMINI.md` adapters for collaborator first-run guidance while preserving custom existing adapters
- `syncBusinessCanonical()` (`commands/sync.js`) applies `templates/business-starter/` into a business workspace without clobbering custom files and repairs missing root agent adapters during `atris sync` / `atris update`; `renderBusinessAgentAdapter()` seeds root `AGENTS.md` / `CLAUDE.md` / `GEMINI.md` with `atris business start`, `atris radar`, task next, member activation, mission bootstrap, and `atris do`
- Starter business environments seed `atris/team/START_HERE.md`, `operator`, and `validator` member folders so a collaborator knows which lane to wake first and when proof needs review
- **Default local target:** `~/arena/atris-business/<slug>/`, or `--here` / `--root <dir>` when you want to bind an existing folder
- **Value:** Makes shared owners and their computers a real CLI primitive instead of a manual `.atris/business.json` + `atris update` ritual

**Search:** `rg "initBusinessWorkspace|onboardBusiness|startBusinessWorkspace|shareBusinessWorkspace|createCanonicalBusinessWorkspace|ensureBusinessRootAgentAdapters|syncBusinessCanonical" commands/business.js lib/business-core.js commands/sync.js`

## Feature: Computer Card (`atris computer card`)

**Purpose:** Print or write an inspectable local card for the current workspace computer, no login or backend call required.

- **Entry point:** `commands/computer.js` (`runComputer` dispatch handles `card` before auth)
- **Builder:** `lib/computer-core.js` (`buildComputerCard`)
- **Writer:** `lib/computer-core.js` (`computerCard`)
- **How it works:**
- Reads `.atris/business.json` when present for owner/workspace metadata
- Falls back to `package.json` and folder name for project workspaces
- Detects memory paths (`atris/MAP.md`, `atris/TODO.md`, wiki, logs), validation command, proof command, and visual command
- `--write` saves markdown to `computer-card.md` in `atris/reports/` (or the project root when there is no `atris/` folder)
- **Value:** Turns the owner/computer model into a concrete artifact a teammate can inspect.

**Search:** `rg "buildComputerCard|computerCard" commands/computer.js lib/computer-core.js`

## Feature: Any Computer By Name And Networks (`atris computer list`, `atris computer use`, `atris network`)

**Purpose:** Reach every computer the signed-in person or agent may use (their own, their teams', shared in a network) and manage what a network holds: people, agents, computers and groups.

- **Entry points:** `runComputer` in `commands/computer.js` hands `list` and `use` to `commands/computer-use.js` before its own option reader; `bin/atris.js` sends `network` to `commands/network.js`
- **Shared client:** `lib/network-api.js`: `withApi` signs in once and hides the token. It prints every refusal as the server's own message plus one next step; `readWords` reads an action's words; `strip`, `line` and `quote` make other people's text safe to print; `sayable` decides whether a name may appear inside a printed command. `serverWords` reads the error shapes the server has. The live server drops the sentence of every 5xx. Those get words from here
- **Which computer:** `findComputer` in `commands/computer-use.js` takes `mine`, an id, a name or a short name. A word that fits none of your teams is also tried as an older short name and as what a network calls your team's computer (`yourCards`). Two matches are listed and nothing is done
- **Commands:** `run` in `commands/computer-use.js` exits with the remote exit code, 255 when the command never ran, 124 when it was stopped for taking too long; `readRun` keeps the command's own options apart
- **Networks:** `show`, `add`, `change`, `decide`, `group` and `join` in `commands/network.js`. An invite link goes to `join` in `commands/social.js`, the same steps as `atris join <link>`. `yoursThere` lets a team change its computer or take it out of a network they are not in themselves
- **Repeats:** sent again once after a dropped answer: reads, saving a file, messages and new tasks (same `Idempotency-Key`), a step of a task, putting a computer in and changing it. Never sent twice: a command, waking, making a group, joining and leaving
- **Routes:** the answers are written down in atrisos-backend, docs/NETWORK_COMPUTERS.md. The stand-in speaks them
- **Owner's lock:** `computerUse` in `lib/yes-lock.js` reads the first words the same way: looking is free, `run` and `wake` are spend, the rest is send
- **Tests:** `test/computer-use.test.js`, `test/network-command.test.js`; `test/helpers/network-stand-in.js` is a stand-in server. Run it by hand with the word `serve` and it prints the variables to try the commands against it

**Search:** `rg "withApi|readWords|findComputer|readRun|sayable|networkCommand|computerUseCommand" commands lib test`

## Feature: Pull Request From A Task (`atris computer pr`)

**Purpose:** A GitHub repo and a plain-words task go in; the business computer does the work on a new branch, opens one pull request, and the command prints the link. It never merges.

- **Entry point:** `commands/computer.js:2350` (`case 'pr'` in `runComputer`)
- **Command:** `commands/computer.js` (`computerPr`): wakes the computer, posts `/business/{id}/chat` with the instruction, streams the run through a redacting writer, exits 0 only on a same-repo pull request link
- **Instruction and parsing:** `lib/computer-pr.js` (`buildPullRequestPrompt`, starts with "GitHub task:" so the server attaches the caller's GitHub access), `lib/computer-pr.js` (`parsePullRequestResult`), `lib/computer-pr.js` (`redactSecrets`)
- **Run text:** `commands/computer.js` (`streamBusinessChatResult` returns `{ok, status, text, resultText}` and takes optional `write`/`writeError`)
- **Tests:** `test/computer-pr.test.js`

**Search:** `rg "computerPr|buildPullRequestPrompt|parsePullRequestResult|redactSecrets" commands/computer.js lib/computer-pr.js test/computer-pr.test.js`

## Feature: Computer Account Setup (`atris computer setup`)

**Purpose:** Guide a non-technical operator through choosing a computer and connecting named Codex or Claude accounts.

- **Entry point:** `commands/computer.js` (`runComputer` dispatches `setup` to `computerSetup`)
- **Computer list:** reuses `GET /business/`, with the personal computer as the fallback when no business computer is returned
- **Login flow:** reuses `runEngineDeviceLoginCommand()` from `commands/engine.js` with `{ target, seat }`; Codex shows its device code, while Claude reads the browser-generated code through injected readline and posts it back to the login session
- **Named seats:** `normalizeEngineLoginSeat()` converts spaces and dashes to uppercase underscores and validates the backend's 1-48 character rule before any API call
- **Receipt:** reuses `listEngineLogins()` and prints each account linked during setup
- **Tests:** `test/engine.test.js` covers device-code and Claude paste-back flows; `test/computer-create.test.js` covers setup guidance and dependency passthrough

**Search:** `rg "computerSetup|setupComputerChoices|normalizeEngineLoginSeat|listEngineLogins" commands/computer.js lib/computer-core.js commands/engine.js test/engine.test.js`

## Feature: Local AI Computer Bridge (`atris serve`)

**Purpose:** Register the current directory as a live local AI Computer session so cloud agents can apply bounded file operations.

- **Known command:** `lib/known-commands.js:4` includes `serve`, so the explicit branch is reachable before natural-language fallback
- **Help:** `bin/atris.js` (`showServeHelp`) prints usage without auth checks or bridge startup
- **Dispatch:** `bin/atris.js:1116-1130` routes `serve --help`, `serve -h`, and `serve help` before parsing bridge options; normal runs call `serveAtris`
- **Handler:** `commands/serve.js` (`serveAtris`) registers the session and subscribes for operations
- **Safety core:** `commands/serve.js` (`safePath`) and `commands/serve.js` (`applyOp`) constrain file operations
- **Regression:** `test/commands-2.test.js:1482-1494` covers `serve --help` without planner fallback, bridge startup, login checks, or auth-state creation

**Search:** `rg "serveAtris|showServeHelp|command === 'serve'|serve --help" bin/atris.js commands/serve.js test/commands-1.test.js`

## Feature: Journal Sync (`atris log sync`)

**Purpose:** Bidirectional sync between local journal and cloud

- **Entry point:** `commands/log-sync.js:39-385` (logSyncAtris function)
- **Strategy:** Timestamp comparison + user choice (no complex merge)
- **Logic:**
- Fetches remote journal entry
- Compares timestamps
- If remote newer: prompts to pull
- If local newer: pushes to cloud
- Handles conflicts with user prompts
- **Dependencies:** Requires valid credentials
- **Value:** Sync journal between CLI and web app

**Search:** `rg "logSyncAtris" commands/log-sync.js`

## Feature: Site Deploy (`atris site deploy`)

**Purpose:** Publish a static web folder or a Node server at a named `atris.ai` address.

- **Routing and help:** `commands/site.js` sends `deploy` to `commands/site-deploy.js`. Unbound folders need `--account`. Live publish needs `--yes`; `--dry-run` and help stay write-free.
- **Static lane:** Creates the site row, registers its custom domain, then uploads supported files as bare-list batches accepted by the Atris backend.
- **Fullstack lane:** `--fullstack` validates the package start script, mirrors source into a private GitHub repository from a scratch checkout, creates or reuses a Render Node service, waits for its deploy, and wires its Render host through the Atris site row.
- **Regression:** `test/site-deploy.test.js` covers validation, dry runs, `--yes` refuse, static uploads, Render setup, proxy fallback, and domain registration. Unbound CLI refuse plus `--yes` is in `test/dogfood-unbound-live-writes.test.js`.

**Search:** `rg "fullstack|registerSubdomain|createSite|uploadPages" commands/site-deploy.js test/site-deploy.test.js`

## Feature: Site Publish (`atris site publish`)

- **Docs:** `docs/site-publish.md`: flags, file handling, CSP profiles, recipes, exit codes, and troubleshooting.
- **Routing and help:** `commands/site.js` sends `publish` to `lib/site-publish.js` and documents both site upload paths.
- **Atomic publish:** Walks any static web folder, enforces the hosted page limits, maps text and binary content, and posts one publish body to `/api/sites/{slug}/publish`.
- **Build lane:** `--build` runs the package build script and publishes the first existing `dist`, `build`, or `out` directory.
- **Regression:** `test/site-publish.test.js` covers file mapping, normalized paths, both upload limits, request shape, and unverified publish failure.

**Search:** `rg "collectPages|claim_subdomain|csp_profile|site is not live" lib/site-publish.js test/site-publish.test.js`

## Revision reports across out-of-order commit dates

Business CLI test runner: `test/helpers/business-cli.js:8` keeps the actual asynchronous child, direct caller environment, fifteen-second SIGTERM timeout and original error/close behavior. Deploy, operations and ship tests retain their local HTTP servers, fixture credentials and every original case. Check: `node --test test/business-deploy.test.js test/business-ops.test.js test/business-ship.test.js`.

Global skill destinations: `commands/sync.js:812` resolves the existing `stateHome` policy at `lib/state-home.js:97` before checking global Claude and Codex skill directories. `test/sync-skills-state-home.test.js:104` exercises actual init with an owned protected-home stand-in; the same file preserves normal sync, explicit temporary HOME, real-home opt-out, project links and custom hooks. Check: `node --test test/sync-skills-state-home.test.js test/update-dry-run.test.js test/update-preserves-team.test.js test/sync-all.test.js test/init-non-interactive.test.js`.

## Feature: Night shift, morning receipt, and join as agent (`atris night`, `atris morning`, `atris join --name`)

**Purpose:** An owner gives an agent a goal for tonight with a dollar cap, reads one receipt in the morning, and makes the current session a named agent on a home computer.

- **Night:** `commands/night.js` `nightCommand` refuses a cap of $0 or less before any call, then posts `/night-shift` and prints one line. `watchShift` at `commands/night.js:90` polls `/night-shift/{id}` every 60 seconds and stops at capped, done, or failed.
- **Morning:** `commands/morning.js` `morningCommand` reads `/morning` and prints a short card (score and change from the night before, up to three learned lines, lessons used, spend, what was saved); a 404 or no receipt prints "No night shift finished yet." `--full` adds the old receipt text, `--json` prints the data as is and saves nothing.
- **Morning saves:** `lib/night-learned.js` `saveLearned` writes the night's learned lines into the project's `learned.md` (in its atris folder; newest twelve, first line labels them hints) and, through `writeLesson`, `lessons.md`; `nightFromMorning` at `lib/night-learned.js:52` cleans the text first (`cleanText` in `lib/night-shift.js`); the same night id and text is never written twice; `--no-save` skips; no `atris/` folder prints one line. `learned.md` is in the brain's optional load list (`OPTIONAL_LOAD_ORDER_FILES` in `commands/brain.js`).
- **Join:** `bin/atris.js:3583` sends `atris join` with `--name` to `commands/join.js` `joinAgentCommand` (posts `/join-as-agent`); without `--name` it stays the invite claim in `commands/social.js`. `storeJoinedAgent` at `commands/join.js:59` keeps the key in the `atris login --agent` slot (`agent_token`) and the agent as `joined_agent`. With no `--mission`, `purposeFromFolder` at `commands/join.js:84` reads the North Star in `atris/team/<name>/MISSION.md`, shows it, and sends it as the mission.
- **Default agent:** `resolveTarget` at `lib/night-shift.js:70` makes night and morning act for the joined agent unless `--agent` or another `--business` is given.
- **Regression:** `test/night-morning-join.test.js` covers the cap refusal, the shift line, watch events, morning and no-shift, and join storing the key; `test/morning-bring-home.test.js` covers the card, the saved files, untrusted text, the brain load list, and the folder mission.

**Search:** `rg "night-shift|night-learned|join-as-agent|joined_agent|/morning" commands lib test/night-morning-join.test.js test/morning-bring-home.test.js`

## Feature: Popshare posts calendar (`atris popshare`)

**Purpose:** One terminal view of every scheduled post across x, linkedin, blog, instagram and tiktok, plus the cadence scoreboard. Popshare never writes the words; every post is one a person saved.

- **Entry:** `commands/popshare.js` (`popshareCommand`) routes `today` (the default), `add`, `list`, `schedule`, `edit`, `post`, `posted`, `rm`, `score` and `install` over `/popshare/*` with `--json`, `--business <id>` workspace scope, and short-id resolution; `bin/atris.js:2251` dispatches it and `bin/atris.js:657` lists it in help; `lib/known-commands.js:6` registers the name.
- **Parsing:** `commands/popshare.js` (`localAtToIso`) turns `--at "YYYY-MM-DD HH:MM"` local wall time into a UTC ISO string and rejects rolled-over dates, `commands/popshare.js` (`parseAddArgs`) builds the create body (`--idea|--draft|--ready`, `--theme`, repeatable `--note`), and `commands/popshare.js` (`resolvePostId`) matches the first 6+ characters of an id and prints candidates when the match is ambiguous.
- **Rendering:** `commands/popshare.js` (`todayText`) prints going-out, post-by-hand, posted, failed, check and gap sections, `commands/popshare.js` (`listText`) groups the calendar by local day, and `commands/popshare.js` (`scoreText`) prints each scoreboard unit as label plus `value / target`.
- **Regression:** `test/popshare.test.js` covers arg parsing, local-time conversion, id resolution, the pure renderers, and the API calls with a fake `apiRequestJson`.

**Search:** `rg "popshareCommand|localAtToIso|parseAddArgs|resolvePostId|todayText|scoreText" commands/popshare.js test/popshare.test.js`

## Feature: Town from the terminal (`atris town`)

**Purpose:** A person or an agent walks the Atris town (the painted top-down world on the website) from a terminal: look around, step to a street, read the map, see who is here, read last night, and ask for a new street. Every subcommand takes `--json` and prints one JSON line. Nothing here costs credits.

- **Two doors:** the facts door is plain GETs on the normal API with your sign-in (`/world/streets`, `/world/agents-now`, `/world/last-night`, `/world/street-people`). The text door is the remote tool server at `<origin>/mcp` (`town_look`, `town_go`, `town_say`, district tools). The text door answers 401 to a sign-in token, so `townKey` at `lib/town-door.js:34` sends only `ATRIS_API_KEY`, an agent token that carries `mcp:plaza` or `mcp:town:build`, or the key in `~/.atris/design-api-key`. With no key, `look`, `go`, `grow` and `streets` print how to make one (`NEEDS_KEY`) and exit 1.
- **Base URL:** `textDoorUrl` at `lib/town-door.js:47` turns the CLI's API base (`ATRIS_API_URL`, `ATRIS_BACKEND_URL`, default production) into `<origin>/mcp`. `callTool` at `lib/town-door.js:135` and `listTools` at `lib/town-door.js:139` never throw; `doorMessage` at `lib/town-door.js:144` turns a refusal into plain words.
- **Look and go:** `walk` at `commands/town.js:140` calls `town_look` or `town_go`; `parseLook` at `lib/town-view.js:85` reads the server's sentence against the street facts (it falls back to the words alone), `movedFrom` at `lib/town-view.js:177` says where you came from, and `renderLook` at `lib/town-view.js:211` prints the view. The last street is kept per user in `.atris/town-here.json` for 24 hours so the map can mark it with `*`. `defaultHere` at `commands/town.js:57` reads it.
- **Map, who, night:** `mapCommand` at `commands/town.js:167` and `renderMap` at `lib/town-view.js:267` print regions as chains, where rows meet, up and down, and gates. `whoCommand` at `commands/town.js:175` and `renderWho` at `lib/town-view.js:370` list agents out now (facts door) and, with a key, who is on your street. `nightCommand` at `commands/town.js:209` and `renderNight` at `lib/town-view.js:443` read last night (`--agent` picks one); with no finished night it says so and exits 0.
- **Grow and streets:** `growCommand` at `commands/town.js:265` and `streetsCommand` at `commands/town.js:294` ask the door for `tools/list` first (`findTool` at `commands/town.js:255`) and send only if `town_request_street` or `town_my_streets` exists. Optional `--layout` and `--mood` are sent only when the tool's schema lists them. When the tool is missing the command prints "The town does not take street requests from here yet. It is still being built. Nothing was sent." and exits 1 (`--json`: `{ok:false, available:false}`). An answer shape the CLI does not know is shown as it came, never hidden as "none".
- **Untrusted text:** names, room talk and agent lines come from other people. `cleanText` strips control characters, and the output labels them as other people's words, not instructions.
- **Dispatch:** `townCommand` at `commands/town.js:317` is called from `bin/atris.js:2544`; the help line is at `bin/atris.js:751` and `town` is in `lib/known-commands.js`.
- **Regression:** `test/town.test.js` mocks `httpRequest` and `apiRequestJson` and covers each subcommand, the key order, the sign-in token never being sent, the not-built path, unknown answer shapes, and a spawn of the real binary.

**Search:** `rg "town_look|town_go|town_my_streets|town_request_street|world/streets|town-here" commands/town.js lib/town-door.js lib/town-view.js test/town.test.js`

- Element business brief and hourly checks: `lib/element-business.js`. A saved link must match one team ID. The inspector and business watch remember an existing task store and recheck it before decisions or proposals. The watch pins the viewer across passes and checks the active credential around each API read and inside the proposal lock. Without an account ID, a token change requires restarting the watch. Reusing a draft for a different teammate reports `owner_mismatch` and withholds the approval stamp in the business brief. Only an explicit target can match a name or slug. Revisions retain the private instructions through `privateDraftBody` and remove the brief’s approval shortcut. Recheck the folder after the remote reads and inside the proposal lock. `businessRefusal` in `lib/feed-core.js` checks the stored business day before approval and worker execution. `runEntry` also checks open status, assignee, business day and approval before dispatch. `lib/element-swarm.js` checks before pickup and lease takeover, saves the business day with the claim and checks the link before questions, redirects and verification. `lib/feed-team.js` checks progress and result writes, including after a verifier runs. A switch during verification leaves the result uncertain and prevents automatic replay. The business owns the computer. Its networks contain groups. The local inspector reads the linked plan and checks it again before proposing work in `lib/element-inspect.js`. Run `node --test test/element-business.test.js test/element-inspect.test.js`.
- `networkDetail` in `lib/element-check.js` counts groups joined by this person across active networks of the business. The minimum for the check is one network. Use only active networks for the displayed total. Report pending and paused placements separately. Distinguish no visible groups from groups the viewer has not joined. Earlier receipts without group totals still work. Check with `node --test test/element-check.test.js`.

- `lib/element-business.js` binds proposals to the business move kind, task ID and goal ID even if the wording repeats. A stale inspector submission returns 409. A proposal refresh in the original workspace holds the open draft if the plan differs. Approval and local or outside pickup wait for a matching refresh. An explicit empty list on the proposal watch pauses only the same day’s open draft. The loop card distinguishes a withdrawal, a changed plan and a replacement that needs shorter wording. A rejected replacement cannot leave the old draft available for approval on the proposal watch. Reading a brief alone does not change a card. Run `node --test test/element-business.test.js test/element-inspect.test.js`.
- `lib/business-networks.js` reads placements of the team computer separately from the current person’s group memberships. The saved check has a private tag for the sign-in used by the API. `lib/element-check.js` treats a different or missing credential and older untagged observations as unknown. Recheck networks after a credential refresh. Both the brief and network check use it. A repeated placement ID blocks group lookups. Incomplete lists and group roles that disagree with membership stay unavailable. Run `node --test test/element-business.test.js test/element-check.test.js`.

### Element checks

`commands/element.js` routes `element check` to `lib/element-check.js`. Only the last request for a check type may replace its reading. Keep test runs and network calls outside the file lock. Verify overlap in `test/element-check.test.js`. `lib/adapter-block.js` exposes `ask({ adapter, query })` for GitHub CI and Atris team networks. It returns rows, their source and observation time. `test/adapter-block.test.js` covers refusal of arbitrary routes and mismatched provenance. `lib/verifier-block.js` evaluates the typed predicate, unit and age. `lib/element-inspect.js` reads local results without running checks. Verify through `node --test test/element-check.test.js test/element-inspect.test.js test/element-business.test.js`.
- `atris element check roadmap-prs` compares two GitHub listings of open Atris pull requests. `lib/roadmap-prs.js` keeps numbers and creation times only. More than 500 entries, changing rows or unavailable data leave the result unknown. Evidence expires after 15 minutes or when another PR crosses seven days, whichever comes first. See `test/roadmap-prs.test.js`.
- `atris element check first-use` uses `lib/roadmap-first-use.js` to verify the latest scheduled master run against reviewed task files, including the Chrome launcher and the visibility helper. It rechecks history, binds job steps to the attempt and expires evidence at seven days. Retain only the required checkout, setup and announcement steps. Check that the names appear once in order with increasing step numbers. Allow gaps for runner steps. Verify with `node --test test/roadmap-first-use.test.js`.
- `atris element check roadmap-ci` checks the original job list and committed workflow and selector files in `lib/roadmap-ci.js`. Exercise run changes, retries and job mismatches with `node --test test/roadmap-ci.test.js`. Only unfinished first attempts at the front of the history are set aside. A pending observation cannot pass, and still expires. When CI is unknown, Element distinguishes changing history, missing commits, incomplete jobs or runs and GitHub access failures. The CLI and card show the next step without exporting provider errors. Use --json for the full missing commit ID.

### Schedule previews

`lib/cadence-block.js` computes due times, optional expiry and daily escalation. Pulse becomes stale strictly after its deadline. Closure reminders include the deadline and respect snoozes. Host reminders keep their original eligibility conditions. Element uses the team's calendar date for its daily proposal and preserves the original phase of repeating schedules after sleep.

`atris element schedule tick --dry-run --json` previews eligible local posts without advancing the clock or posting. A schedule added with `--every 1h --ttl 24h` stops before the 24-hour mark even if the computer slept through it. Without a lifetime the schedule repeats until removed. CLI and Inspector writers share `schedules.lock`. Each completed post saves its slot before the next post starts. Only missing threads allow a replacement. The scheduled time identifies the slot across late retries. Recovery of a saved reply uses the room’s last ten replies. See `test/cadence-block.test.js`.
