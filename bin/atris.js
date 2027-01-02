#!/usr/bin/env node

// Catch-all for uncaught async errors, prevents silent crashes
process.on('unhandledRejection', (err) => {
  console.error(`\n✗ Unexpected error: ${err?.message || err}`);
  process.exit(1);
});

// node:sqlite (task state) ships unflagged in Node 22.13. On older Node the
// first require crashes with ERR_UNKNOWN_BUILTIN_MODULE before any help prints.
{
  const [major, minor] = process.versions.node.split('.').map(Number);
  if (major < 22 || (major === 22 && minor < 13)) {
    console.error(`atris needs Node 22.13 or newer. this is Node ${process.versions.node}.`);
    console.error('upgrade from https://nodejs.org, then run atris again.');
    process.exit(1);
  }
}

require('../lib/compile-cache').useCompileCache();

// Asking for help must never run the command, so settle that before any handler.
process.argv.splice(2, Infinity, ...require('../lib/known-commands').normalizeHelpArgs(process.argv.slice(2)));

// Boot hooks must answer before general startup loads or prints anything.
if (process.argv[2] === 'boot') {
  require('../lib/boot-hook').runBootCommand(process.argv.slice(3)).then(code => { process.exitCode = code; });
  return;
}

// Agents call atris memory show, search, remember and the rest many times a
// session. Answer them before the rest of the CLI loads: half the start time.
if (process.argv[2] === 'memory'
  && require('../lib/memory-live').isLiveCommand(process.argv.slice(3).find((arg) => !arg.startsWith('-')))) {
  require('../commands/memory-live').runFromCli(process.argv.slice(3));
  return;
}

// The desktop app keeps the decision feed open all day and asks often, so
// atris feed answers before the rest of the CLI loads too. `feed list` and
// `feed post` (the business group feed) fall through to the normal dispatch.
if (process.argv[2] === 'element') {
  require('../commands/element').runFromCli(process.argv.slice(3));
  return;
}

if (process.argv[2] === 'feed') {
  const decisionFeed = require('../commands/decision-feed');
  const feedRoute = decisionFeed.route(process.argv.slice(3), { isTTY: Boolean(process.stdout.isTTY) });
  if (feedRoute.notice) console.error(feedRoute.notice);
  if (feedRoute.decision) {
    decisionFeed.runFromCli(process.argv.slice(3));
    return;
  }
}

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const PACKAGE_JSON_PATH = path.join(__dirname, '..', 'package.json');

// Exit without truncating piped stdout: process.exit() drops whatever is still
// queued in the pipe buffer (large outputs died at 512-byte boundaries). Let
// the event loop drain naturally; an unref'd timer forces exit if a stray
// handle keeps the process alive.
function exitWhenFlushed(code) {
  process.exitCode = code;
  setTimeout(() => process.exit(code), 3000).unref();
}

// Exit right after stdout drains: a write past the 64KB pipe buffer is async,
// and an empty write's callback fires only once every earlier write is out.
function exitAfterStdoutDrain(code) {
  if (process.stdout.writableLength === 0) process.exit(code);
  else process.stdout.write('', () => process.exit(code));
}

let CLI_VERSION = 'unknown';
try {
  const pkgRaw = fs.readFileSync(PACKAGE_JSON_PATH, 'utf8');
  const pkg = JSON.parse(pkgRaw);
  if (pkg && typeof pkg.version === 'string') {
    CLI_VERSION = pkg.version;
  }
} catch {
  // Ignore parse errors; fall back to unknown
}

const {
  requireAccountBound,
  refuseAccountGlobal,
} = require('../lib/account-bound');
const { isHelpToken, argsWantHelp, hasYesFlag, envForcesNonInteractive } = require('../lib/noninteractive');
const { isBareAtrisFlag } = require('../lib/bare-atris-flags');
const { knownCommands, suggestCommands } = require('../lib/known-commands');
const { recordUsage } = require('../lib/usage');

// Interactive setup, hosted chat and update machinery load only on the paths
// that use them. Agent-called commands should not pay for those subsystems.
function updateCheckUtils() {
  return require('../utils/update-check');
}

function authAndApiUtils() {
  const auth = require('../utils/auth');
  const api = require('../utils/api');
  return {
    ...auth,
    ...api,
    ensureValidCredentials: (opts) => auth.ensureValidCredentials(api.apiRequestJson, opts),
  };
}

// Run update check in background (non-blocking).
// Skip for machine-readable JSON and help commands to avoid corrupting stdout.
const updateCommand = process.argv[2];
const updateArgs = process.argv.slice(3);
const helpRequested = updateCommand === 'help'
  || updateCommand === '--help'
  || updateCommand === '-h'
  || updateArgs.includes('--help')
  || updateArgs.includes('-h')
  || updateArgs[0] === 'help';
const jsonRequested = process.argv.slice(2).includes('--json');
const dryRunRequested = updateArgs.includes('--dry-run');
const wishDraft = updateCommand === 'wish' && updateArgs.find(a => !a.startsWith('--')) === 'drill';
const localPackPreview = updateCommand === 'pack' && updateArgs[0] === 'compile';
const localPreview = localPackPreview || wishDraft || (updateCommand === 'element' && updateArgs.find(a => a !== '--json') === 'loops');
const skipUpdateCheck = Boolean(localPreview || dryRunRequested || updateCommand === 'upgrade' || process.env.ATRIS_SKIP_UPDATE_CHECK || process.env.NO_UPDATE_NOTIFIER || helpRequested || jsonRequested);
// Local-only commands make no registry call and start no background install.
// sentinel prints its own one-line notice at the end of the run instead.
// listen is polled by scripts every minute and its stdout is read by them.
if (!skipUpdateCheck && (!updateCommand || (updateCommand && !['version', 'update', 'mcp', 'recap', '99', 'sentinel', 'login', 'listen'].includes(updateCommand)))) {
  const { checkForUpdates, showUpdateNotification, autoUpdate } = updateCheckUtils();
  checkForUpdates()
    .then((updateInfo) => {
      if (updateInfo) {
        const packageRoot = path.join(__dirname, '..');
        if (!autoUpdate(updateInfo, { packageRoot })) showUpdateNotification(updateInfo, { packageRoot });
      }
      return updateInfo;
    })
    .catch(() => {
      // Silently fail - don't annoy users with update check errors
      return null;
    });
}

let command = process.argv[2];
const commandArgs = process.argv.slice(3);
const firstCommandArg = process.argv[3];
const RUNNER_FLAG_NAMES = ['--runner-bin', '--runner-template', '--runner-model', '--runner-profile'];
const NATURAL_VALUE_FLAGS = [...RUNNER_FLAG_NAMES, '--engine', '--verify'];
const SINGLE_WORD_NATURAL_INTENTS = new Set([
  'add', 'analyze', 'build', 'change', 'check', 'create', 'debug', 'document',
  'edit', 'fix', 'implement', 'inspect', 'investigate', 'make', 'patch',
  'refactor', 'remove', 'rename', 'research', 'test', 'update', 'validate', 'write',
]);

function readOptionArg(args, name) {
  const prefix = `${name}=`;
  const inline = args.find((arg) => arg.startsWith(prefix));
  if (inline) return inline.slice(prefix.length);
  const index = args.indexOf(name);
  if (index !== -1 && index < args.length - 1 && !String(args[index + 1]).startsWith('--')) return args[index + 1];
  return null;
}

function isOptionValue(args, index, optionNames) {
  return index > 0 && optionNames.includes(args[index - 1]);
}

function parseNaturalEntryArgs(args = []) {
  const positionals = [];
  let asJson = false;
  let engine = '';
  let verifier = '';
  let error = '';
  for (let i = 0; i < args.length; i += 1) {
    const value = String(args[i] || '');
    if (value === '--json') {
      asJson = true;
      continue;
    }
    if (value === '--yes' || value === '-y' || value === '--verbose') {
      continue;
    }
    if (isHelpToken(value)) {
      continue;
    }
    const inlineFlag = NATURAL_VALUE_FLAGS.find((name) => value.startsWith(`${name}=`));
    if (inlineFlag) {
      const optionValue = value.slice(inlineFlag.length + 1);
      if (!optionValue) error = `${inlineFlag} needs a value`;
      if (inlineFlag === '--engine') engine = optionValue;
      if (inlineFlag === '--verify') verifier = optionValue;
      continue;
    }
    if (NATURAL_VALUE_FLAGS.includes(value)) {
      const optionValue = String(args[i + 1] || '');
      if (!optionValue || optionValue.startsWith('--')) {
        error = `${value} needs a value`;
      } else {
        if (value === '--engine') engine = optionValue;
        if (value === '--verify') verifier = optionValue;
        i += 1;
      }
      continue;
    }
    positionals.push(value);
  }
  return {
    asJson,
    engine,
    verifier,
    error,
    positionals,
    input: positionals.join(' ').replace(/\s+/g, ' ').trim(),
    multiword: positionals.length > 1 || positionals.some((value) => /\s/.test(value.trim())),
  };
}

function applyRunnerFlags(args, options = {}) {
  // --engine <name> is the operator-facing spelling of --runner-profile:
  // one flag rents a specific intelligence for this run.
  const engineFlag = readOptionArg(args, '--engine');
  if (engineFlag) {
    const { canonicalEngineName } = require('../commands/engine');
    const { RUNNER_PROFILE_NAMES } = require('../lib/runner-command');
    const canonical = canonicalEngineName(engineFlag);
    if (!canonical) {
      console.error(`Unknown --engine "${engineFlag}". Known engines: ${RUNNER_PROFILE_NAMES.join(', ')}.`);
      process.exit(1);
    }
    process.env.ATRIS_RUNNER_PROFILE = canonical;
  }
  const runnerProfile = readOptionArg(args, '--runner-profile');
  if (runnerProfile) {
    // Fail fast at the CLI boundary: an unknown profile otherwise stays silent
    // until a heartbeat spawn resolves it mid-loop (silent overnight outage).
    const { RUNNER_PROFILES, RUNNER_PROFILE_NAMES } = require('../lib/runner-command');
    if (!Object.prototype.hasOwnProperty.call(RUNNER_PROFILES, runnerProfile)) {
      console.error(`Unknown --runner-profile "${runnerProfile}". Known profiles: ${RUNNER_PROFILE_NAMES.join(', ')}.`);
      process.exit(1);
    }
    process.env.ATRIS_RUNNER_PROFILE = runnerProfile;
  }
  const runnerBin = readOptionArg(args, '--runner-bin');
  if (runnerBin) {
    process.env.ATRIS_RUNNER_BIN = runnerBin;
    process.env.ATRIS_CLAUDE_BIN = runnerBin;
  }
  const runnerTemplate = readOptionArg(args, '--runner-template');
  if (runnerTemplate) {
    process.env.ATRIS_RUNNER_COMMAND_TEMPLATE = runnerTemplate;
    process.env.ATRIS_CLAUDE_COMMAND_TEMPLATE = runnerTemplate;
  }
  const runnerModel = readOptionArg(args, '--runner-model');
  if (runnerModel) {
    process.env.ATRIS_RUNNER_MODEL = runnerModel;
    process.env.ATRIS_CLAUDE_MODEL = runnerModel;
  }
  // Talk-only and unbound scratch still validate --engine / --runner-profile.
  // They skip this seed so resolveDefaultEngine cannot mint engines.json.
  if (options.seed === false) return;
  // No per-run choice and no env: the workspace's saved engine
  // (.atris/engine.json, written by `atris engine <name>`) becomes the
  // profile for every loop spawn. For the loop commands themselves, fall all
  // the way to the house engine (atris-fast when ax is installed) so the
  // default intelligence is our own. Heartbeats stay engine-agnostic without
  // any loop code knowing about engines.
  if (!process.env.ATRIS_RUNNER_PROFILE) {
    try {
      const engine = require('../commands/engine');
      const saved = engine.readSavedEngine();
      if (saved) {
        process.env.ATRIS_RUNNER_PROFILE = saved;
      } else if (RUNNER_SPAWNING_COMMANDS.includes(command)) {
        const resolved = engine.resolveDefaultEngine();
        const registry = require('../lib/engine-registry');
        // The house engine needs an Atris sign-in. Without one, use a tool installed here.
        const local = resolved.source === 'house' && !registry.atrisLoggedIn()
          ? registry.resolveEngineForRoleRanked('executor', process.cwd(), { quiet: true }).engine : null;
        if (resolved.source === 'house') process.env.ATRIS_RUNNER_PROFILE = local ? local.id : resolved.name;
      }
    } catch {}
  }
}

// Commands whose ticks spawn a worker engine; only these pay the engine
// detection probe when nothing is configured.
const RUNNER_SPAWNING_COMMANDS = ['run', 'autopilot', 'mission', 'pulse', 'gm', 'spaceship'];

const isBusinessSyncSafetyCommand = command === 'sync'
  && (
    commandArgs.includes('--status')
    || commandArgs.includes('--review')
    || commandArgs.includes('--resolve')
    || firstCommandArg === 'status'
    || firstCommandArg === 'doctor'
    || firstCommandArg === 'review'
    || firstCommandArg === 'resolve'
  );

// Auto-sync skills only for commands that modify workspace state. Help must
// stay read-only, including global ~/.claude and ~/.codex skill directories.
// update/sync stay plan-only until --yes, so do not write skills on a bare update.
const updateWriteYes = updateArgs.includes('--yes') || updateArgs.includes('-y');
if (!helpRequested && !dryRunRequested && (
  ['init', 'upgrade'].includes(command)
  || (command === 'update' && !updateArgs.includes('--self') && updateWriteYes)
  || (command === 'sync' && !isBusinessSyncSafetyCommand && updateWriteYes)
)) {
  try {
    const { syncSkills } = require('../commands/sync');
    const places = [];
    const skillsUpdated = syncSkills({ silent: true, places });
    if (skillsUpdated > 0) {
      console.log(`${skillsUpdated} skill file${skillsUpdated > 1 ? 's' : ''} updated in ${places.join(' and ')}`);
    }
  } catch (e) {
    // Non-critical
  }
}

/**
 * Load active missions from .atris/state/missions.jsonl (append-only event log).
 * Walks lines in reverse, deduping by mission id, returns missions whose latest
 * record has status in {ready, running, planning} sorted newest-first.
 *
 * Each mission: { id, owner, objective, status, verifier, verifier_passed, next_action, lane }.
 *
 * Returns [] if file missing or malformed, never throws.
 */
function loadActiveMissions(workspaceDir) {
  try {
    const file = path.join(workspaceDir, '.atris', 'state', 'missions.jsonl');
    if (!fs.existsSync(file)) return [];
    const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
    const seen = new Map(); // id -> mission record
    for (let i = lines.length - 1; i >= 0; i--) {
      let rec;
      try { rec = JSON.parse(lines[i]); } catch { continue; }
      const id = rec.id || rec.mission_id;
      if (!id || seen.has(id)) continue;
      seen.set(id, rec);
    }
    const live = [];
    for (const m of seen.values()) {
      const status = m.status;
      if (!['ready', 'running', 'planning'].includes(status)) continue;
      live.push({
        id: m.id || m.mission_id,
        owner: m.owner || '?',
        objective: m.objective || '',
        status,
        created_at: m.created_at || null,
        updated_at: m.updated_at || null,
        completed_at: m.completed_at || null,
        verifier: m.verifier || null,
        verifier_passed: (m.verifier_result && m.verifier_result.passed) === true,
        next_action: m.next_action || '',
        lane: m.lane || null,
        runner: m.runner || null,
      });
    }
    // Most recently started first (rough, relies on insertion order from reversed walk)
    return live;
  } catch {
    return [];
  }
}

function readAtrisGoalState(workspaceDir) {
  try {
    const file = path.join(workspaceDir, '.atris', 'state', 'atris_goal.json');
    if (!fs.existsSync(file)) return null;
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return parsed?.goal || null;
  } catch {
    return null;
  }
}

function currentAtrisGoal(workspaceDir) {
  const activeMissions = loadActiveMissions(workspaceDir);
  const stored = readAtrisGoalState(workspaceDir);
  if (stored && stored.objective) {
    const mission = activeMissions.find((item) => item.id === stored.mission_id) || null;
    return {
      ...stored,
      mission_status: mission?.status || stored.mission_status,
      created_at: stored.created_at || mission?.created_at || null,
      updated_at: stored.updated_at || mission?.updated_at || null,
      completed_at: stored.completed_at || mission?.completed_at || null,
      next_command: stored.next_command || mission?.next_action || null,
    };
  }
  const mission = activeMissions[0] || null;
  if (!mission) return null;
  return {
    objective: mission.objective,
    mission_id: mission.id,
    mission_status: mission.status,
    owner: mission.owner,
    runner: mission.runner || 'mission',
    created_at: mission.created_at,
    updated_at: mission.updated_at,
    completed_at: mission.completed_at,
    next_command: mission.next_action || `atris mission tick ${mission.id} --summary "<what changed>"`,
  };
}

function goalElapsedSeconds(goal) {
  const started = Date.parse(goal?.created_at || '');
  if (!Number.isFinite(started)) return null;
  const ended = Date.parse(goal?.completed_at || '') || Date.now();
  return Math.max(0, Math.floor((ended - started) / 1000));
}

function formatGoalDuration(seconds) {
  if (!Number.isFinite(seconds)) return null;
  const total = Math.max(0, Math.floor(seconds));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  if (hours > 0) return `${hours}h ${minutes}m`;
  if (minutes > 0) return `${minutes}m ${secs}s`;
  return `${secs}s`;
}

function goalAchieved(goal) {
  return ['complete', 'completed', 'achieved'].includes(String(goal?.mission_status || goal?.status || '').toLowerCase());
}

function printAtrisGoalBanner(workspaceDir = process.cwd(), label = 'Atris goal') {
  if (process.env.ATRIS_SHOW_GOAL_BANNER !== '1' && process.env.AX_SHOW_GOAL_BANNER !== '1') return null;
  const goal = currentAtrisGoal(workspaceDir);
  if (!goal) return null;
  if (String(goal.runner || '').trim().toLowerCase() === 'codex_goal') return null;
  const objective = String(goal.objective || '').length > 92
    ? `${String(goal.objective).slice(0, 89)}...`
    : String(goal.objective || '');
  console.log(`${label}: ${objective}`);
  if (goal.mission_id || goal.mission_status || goal.runner) {
    const elapsed = formatGoalDuration(goalElapsedSeconds(goal));
    const parts = [
      goal.mission_id || '?',
      goal.mission_status || '?',
      goal.runner || 'mission',
    ];
    if (elapsed) parts.push(`elapsed ${elapsed}`);
    parts.push(`achieved ${goalAchieved(goal) ? 'yes' : 'no'}`);
    console.log(`Mission: ${parts.join(' · ')}`);
  }
  if (goal.next_command) console.log(`Next: ${goal.next_command}`);
  console.log('');
  return goal;
}

function consoleCmd() {
  const extractedCommand = path.join(__dirname, '..', 'commands', 'console.js');
  if (fs.existsSync(extractedCommand)) {
    const loaded = require('../commands/console');
    if (loaded && typeof loaded.consoleCommand === 'function') {
      return loaded.consoleCommand();
    }
  }

  const workspace = process.cwd();
  const daemonScript = path.join(workspace, 'cli', 'atrisd.sh');

  if (!fs.existsSync(daemonScript)) {
    console.error('✗ Missing cli/atrisd.sh in this workspace.');
    console.error('  Run this from your project root, or add cli/atrisd.sh first.');
    process.exit(1);
  }

  const args = process.argv.slice(3);
  const result = spawnSync('bash', [daemonScript, ...args], {
    cwd: workspace,
    stdio: 'inherit',
    env: process.env,
  });

  if (result.error) {
    console.error(`✗ Failed to start console: ${result.error.message}`);
    process.exit(1);
  }

  process.exit(result.status ?? 0);
}

function showStartHelp() {
  console.log('');
  console.log('Usage: atris start [options]');
  console.log('');
  console.log('Starts the durable mission loop for one useful self-improvement mission.');
  console.log('');
  console.log('Options:');
  console.log('  --json       Print the mission route without starting it.');
  console.log('  --owner X    Override mission owner.');
  console.log('  --cadence X  Override mission cadence.');
  console.log('');
}

function showHelpShort() {
  console.log('atris: say what you want. see what is already done. get one next step.');
  console.log('');
  console.log('Start here:');
  console.log('  1. atris init                    set up this folder');
  console.log('  2. atris doctor                  check this computer is ready');
  console.log('  3. atris "what you want"         save what you want in plain words');
  console.log('');
  console.log('  atris                            see where things stand and the next step');
  console.log('  atris later "..."                save a thought for later');
  console.log('  atris idea "..."                 save an idea for later work');
  console.log('  atris guide "..."                suggest a command from your words');
  console.log('  atris do                         see the next step for work here');
  console.log('  atris done                       finish and keep what your agent built');
  console.log('  atris spaceship                  plan a few hours of work');
  console.log('  atris autopilot                  plan work that runs until you stop it');
  console.log('  atris mission                    see the current goal');
  console.log('  atris gm                         run your team like a sports front office');
  console.log('');
  console.log('Try a local card: atris help card   ·   atris help --all   ·   atris help --json');
}

function helpCatalog() {
  return [
    { name: 'init', summary: 'scaffold atris/ in this project', json: false, interactive_risk: 'medium' },
    { name: 'guide', summary: 'translate plain english into the right atris move', json: true, interactive_risk: 'none' },
    { name: 'done', summary: 'land what your coding agent built: check, accept, sign', json: true, interactive_risk: 'low' },
    { name: 'task', summary: 'local task plane: new, claim, ready, accept', json: true, interactive_risk: 'low' },
    { name: 'review', summary: 'validate work and capture learnings', json: false, interactive_risk: 'low' },
    { name: 'team', summary: 'team status checks local work, cloud timers and blockers', json: true, interactive_risk: 'none' },
    { name: 'recap', summary: 'what your ai agent and team did today', json: true, interactive_risk: 'low' },
    { name: 'mission', summary: 'durable goal + owner + verifier + tick', json: true, interactive_risk: 'medium' },
    { name: 'campaign', summary: 'long goal + judge + budget + seats, made of missions', json: true, interactive_risk: 'low' },
    { name: 'log', summary: 'append an idea to today inbox (or --repl)', json: true, interactive_risk: 'low' },
    { name: 'wish', summary: 'headless inbox / mission intake', json: true, interactive_risk: 'low' },
    { name: 'learn', summary: 'structured project learnings', json: false, interactive_risk: 'low' },
    { name: 'activate', summary: 'load atris context for this session', json: false, interactive_risk: 'low' },
    { name: 'status', summary: 'local work and completions', json: true, interactive_risk: 'low' },
    { name: 'engine', summary: 'engine roster, ask, validate, dispatch', json: true, interactive_risk: 'low' },
    { name: 'tell', summary: 'send one note or task to one team member; status shows seen, picked up, finished', json: true, interactive_risk: 'low' },
    { name: 'help', summary: 'this help (default short; --all full)', json: true, interactive_risk: 'none' },
  ];
}

function showHelpAll() {
  console.log('atris: say what you want. see what is already done. get one next step.');
  console.log('');
  console.log('  atris later "..."                save a thought for later');
  console.log('  atris idea "..."                 save an idea for later work');
  console.log('  atris guide "..."                suggest a command from your words');
  console.log('  atris do                         see the next step for work here');
  console.log('  atris done                       finish and keep what your agent built');
  console.log('  atris spaceship                  plan a few hours of work');
  console.log('  atris autopilot                  plan work that runs until you stop it');
  console.log('  atris mission                    see the current goal');
  console.log('  atris recap                      what your ai agent did today');
  console.log('  atris review                     check the work');
  console.log('  atris check                      pick checks by rule, prove the change, one receipt (--push to push it)');
  console.log('  atris stop                       stop the live goal');
  console.log('');
  console.log('How it fits together:');
  console.log('  you or your business can own computers.');
  console.log('  a computer brings a workspace, files, tools, saved logins, memory, agents and checks together.');
  console.log('  computers can be for code, research, sales, reporting, events, support or operations.');
  console.log('');
  console.log('Setup:');
  console.log('  setup      - Guided first-time setup (login, pick business, pull)');
  console.log('  init       - Initialize Atris in current project (--yes skips prompts; --minimal for lean scaffold)');
  console.log('  install    - Install the atris/ brain if missing (alias: workspace install)');
  console.log('  update     - Update local files to latest version');
  console.log('  upgrade    - Install latest Atris from npm');
  console.log('');
  console.log('Core workflow:');
  console.log('  plan       - Create build spec with visualization');
  console.log('  do         - Execute tasks');
  console.log('  review     - Validate work (tests, safety checks, docs)');
  console.log('  run        - One bounded mission pursuit: start or resume, tick, complete');
  console.log('  run logs   - Browse glass run logs (phase reasoning persisted to disk)');
  console.log('  run search - Search phase reasoning across all run logs');
  console.log('  pulse      - Durable overnight self-improvement heartbeat (OS cron, install/status/tick)');
  console.log('  spaceship  - Bounded overnight runner that survives bad ticks and emails updates');
  console.log('');
  console.log('Context & tracking:');
  console.log('  guide      - Translate plain english into the right Atris move');
  console.log('  log        - Add ideas to inbox (`atris log "note"`; `log --repl` for the editor; see also `wish`)');
  console.log('  wish       - Say one plain sentence, then Atris asks only for gaps or delegates it');
  console.log('  now        - Show atris/now.md, the current operating truth');
  console.log('  99         - focus, meditation, health, friends and the board, and optional sync');
  console.log('  goal       - goal, distance, and what moved today (alias: wtf)');
  console.log('  script     - Start something from zero with a guide: list, start newsletter or service, status, next, done, card');
  console.log('  founder    - show weekly commit and completed-task improvement from receipts');
  console.log('  orb        - Pick next moves while engine jobs work in the background');
  console.log('  activate   - Load Atris context');
  console.log('  radar      - Show live agents joined with tasks, missions, and worktrees');
  console.log('  who        - Show local engines and team members working, waiting, done, or stale');
  console.log('  stream     - Watch the whole team work live in one terminal');
  console.log('  team       - See the roster. Use team status [--business <slug>] for timers, costs and blockers');
  console.log('  gm         - Play your team as a front office: ratings, stuck jobs, league, replay, phone, walk');
  console.log('  host       - The Host: gets to know people, makes two-yes introductions (atris member install host)');
  console.log('  nexus      - Your people from the shared store: today, card, list, search, count, note, stage, add, due, paid, wall, goal, city, bring-over, mail, reply, pull, local, push-notes, rank, window, decides (--json for agents)');
  console.log('  watch      - Turn one sentence into an always-on background watcher');
  console.log('  ctop       - Show a process-first live agent CPU/memory view');
  console.log('  doctor     - Node/task/auth/workspace readiness (--json for agents)');
  console.log('  doc-health - workspace document size, navigation, freshness, and map line refs (--json, --fix-refs)');
  console.log('  launchpad  - Show the next action from local brain, task, mission, and proof state');
  console.log('  brief      - Show the one-glance operator brief');
  console.log('  status     - See local work and completions (`atris status <business>` for remote)');
  console.log('  recap      - What your AI agent and team did today, in plain lines (--verbose for the old report)');
  console.log('  report     - Weekly block: landings, journal completions, and Career XP');
  console.log('  xp         - Show Career XP and contribution graph');
  console.log('  analytics  - Show recent productivity from journals');
  console.log('  perf       - measure endpoint speed, rank backend routes and open a report');
  console.log('  revisions  - show possible human revisions after atris-assisted landings');
  console.log('  tree hash  - hash the live agent text tree (--json for manifest)');
  console.log('  search     - Search workspace memory (atris search <keyword>)');
  console.log('  clean      - Housekeeping (stale tasks, archive journals, broken refs, git vault)');
  console.log('  restore    - Restore files from the Atris hygiene vault (--list, --slice, --worktree)');
  console.log('  close      - keep ten active loops and park the rest with their history');
  console.log('  harvest    - Find bugs and next actions from receipts, run logs, and thinking');
  console.log('  verify     - Validate work is done (tests, MAP.md, changes)');
  console.log('  slop       - Deterministic slop detector: frontend/prose tells, dead code (slop dead --exports)');
  console.log('  sentinel   - Find ways a stranger could break into your app, and write the fix');
  console.log('               uses Claude Code or Codex on this computer. start: atris sentinel --help');
  console.log('  voice      - Scan binary voice tells or judge reply shape and plainness');
  console.log('  recover    - Explain stopped missions; --apply performs safe recovery only');
  console.log('  task       - Local agent task plane (atomic claims, TODO import)');
  console.log('  golden path (one tick, by cron or by hand):');
  console.log('    atris task delegate "fix the login bug" --to <member>');
  console.log('    atris task claim <id> --as <member>');
  console.log('    ... build ...');
  console.log('    atris task ready <id> --verify');
  console.log('    atris autoland tick   # second check runs, task lands');
  console.log('  mission    - Goal + loop + member owner + verifier + receipt; --budget quick|long|deep sets bounded tiers');
  console.log('  decide     - Answer open mission asks and send the decision to the next tick');
  console.log('  timestone  - Compare the paths of a hard decision, choose one, record what happened (scout, run, choose, result, outcome)');
  console.log('  campaign   - Long-running goals with a judge, a budget, and members in seats');
  console.log('  release    - Tag release, bump version, create GitHub release, draft /launch; atris release preflight before a v* tag');
  console.log('  learn      - Project learnings (patterns, pitfalls, preferences)');
  console.log('  study      - On-demand learning feed: ingest topic, start server, open browser');
  console.log('  rainmaker  - Relationship manager dashboard (atrisos-backend/scripts/rainmaker.py)');
  console.log('  meet       - onboard a stranger in one sitting and print their /book link');
  console.log('  avail      - Booking availability (/book/{username} weekly windows)');
  console.log('  scoreboard - Today\'s github contributions vs your best day, streak, repo commits (--watch, --json)');
  console.log('  growth     - Signups, paying, revenue, cli installs and countries, same as the growth page (--open, --json, note "...")');
  console.log('  popshare   - Posts calendar for x, linkedin, blog, instagram, tiktok: week, today, show, goals, open, add, schedule, score (--json)');
  console.log('  scorecard  - Which AI can do your team\'s work: past changes graded by their own tests, run on your Claude plan (find, run, show)');
  console.log('  rating     - The Atris Rating, 25 to 99: how much real work each engine and member finishes (atris rating opus)');
  console.log('  brain      - Compile MAP/TODO/wiki/state into a loadable agent brain');
  console.log('  lesson     - atris lesson add <slug> <pass|fail> "<text>" (mine/sweep/resolve/revert/ledger; --detector validates the falsifier at write time)');
  console.log('  taste      - Record the operator\'s keep, kill, and more creative verdicts; learn a look into a finished canvas, remix canvases into a new one, make pages in a look, open it, and check a page against it (atris taste learn <web address> --finish)');
  console.log('  teach      - Turn a bad turn into a failing benchmark, then a permanent guard (red gate: no promotion without a proven failure)');
  console.log('  ingest     - Local-first wiki ingest into atris/wiki/');
  console.log('  query      - Local-first wiki query against atris/wiki/');
  console.log('  lint       - Local-first wiki lint for atris/wiki/');
  console.log('  loop       - Recurring loops front door (wiki upkeep lives under: loop wiki)');
  console.log('  write      - Guided writing sessions: you write every word, atris structures + reviews');
  console.log('');
  console.log('Optional helpers:');
  console.log('  brainstorm - Explore ideas conversationally before planning');
  console.log('  autopilot  - Keep the workspace moving: mission/member loop until you stop it');
  console.log('  improve    - Run one paid RL tick (POST /api/improve, deducts credits)');
  console.log('  worktree   - Isolated Git worktrees plus guarded ship/merge for parallel agents');
  console.log('  land       - The landing: what is actually done vs still in the air; --reap backs up + clears overdue');
  console.log('  caretaker  - Classify open pull requests on origin (scan only; no fix, comment, or merge)');
  console.log('  drive      - One self-driving tick: mission doctor -> auto-fix -> count disengagements');
  console.log('  rsi        - Read the Dream-RSI attempt ledger; rsi loop ships notebook fixes with no mission');
  console.log(`  autoland   - Approve the policy once; ${require('../lib/autoland').certifiedWorkLandsPhrase(process.cwd())}, you keep irreversible calls`);
  console.log('  engine     - engine registry, answer validation, dispatch flights, and live progress');
  console.log('  link       - What two things could become together: one line, why, a first thing to make, who makes it');
  console.log('  ci         - run github actions jobs locally with runs-on: atris');
  console.log('  router     - inspect ax lane outcomes and promote gated reflex overrides');
  console.log('  sign       - Co-author trailer on every commit in an atris workspace (on/off/status)');
  console.log('  visualize  - Generate a Slack/deck-ready visual from a prompt');
  console.log('  youtube    - Free search + notes, weekly digest, 5-credit paid search, or 5-credit cloud process for YouTube videos');
  console.log('  x-search   - 5-credit X/Twitter search (tweet text + x.com links)');
  console.log('');
  console.log('Experiments:');
  console.log('  experiments init [slug]     - Prepare atris/experiments/ or scaffold a pack');
  console.log('  experiments validate        - Validate experiment packs');
  console.log('  experiments run <slug>      - Execute a pack or record an Endstate receipt');
  console.log('  experiments keep <slug>     - Keep a pack only when measure.py moves 0 to 1');
  console.log('  experiments revert <slug>   - Run a pack reset.py after a refused keep');
  console.log('  experiments benchmark [m]   - Run validate/runtime experiment benchmarks');
  console.log('  bench      - run benchmark gates or compare trees with bench pair');
  console.log('');
  console.log('Compile loop (learn like AI, run like code):');
  console.log('  compile record <name>       - Append an execution record (--input/--output)');
  console.log('  compile build <name>        - Compile records into a deterministic run.js');
  console.log('  compile backtest <name>     - Replay all records, score accuracy vs gate');
  console.log('  compile promote <name>      - Activate (gate: accuracy >= threshold)');
  console.log('  compile exec <name>         - Run the compiled process token-free');
  console.log('');
  console.log('Quick commands:');
  console.log('  atris      - Load context and start (natural language)');
  console.log('  next       - Auto-advance to next step');
  console.log('');
  console.log('Sync:');
  console.log('  pull       - Pull journals + member data from cloud');
  console.log('  push       - Push workspace files to cloud');
  console.log('  memory     - Your Atris memory for any agent: show, search, remember, notebook; pull/push a laptop copy');
  console.log('  sync-checkout - fetch and fast-forward the current branch (--vault or --backup saves edits first)');
  console.log('  zen        - make this repo calm and current, keeping everything (--check to only look)');
  console.log('  cloud      - Delete cloud files not present locally (cloud clean --dry-run|--yes)');
  console.log('  live       - Keep a business brain fresh (doctor, pull, watch, push)');
  console.log('  clean-workspace <slug> - Analyze & remove junk files from a workspace (alias: cw)');
  console.log('');
  console.log('GitHub for Context:');
  console.log('  browse [query]     - Discover workspace templates');
  console.log('  fork <template>    - Clone a template into a new workspace');
  console.log('  publish            - Share your workspace as a template');
  console.log('  pack               - Craft, publish, share, browse, or install an Atris brain zip');
  console.log('  sleep [business|member] [--loop id] - Pause compute or flip a member switch');
  console.log('  wake [business|member] [--loop id]  - Resume compute or flip a member switch');
  console.log('');
  console.log('Business:');
  console.log('  business init <name>   - Create shared owner + first/default computer');
  console.log('  business onboard       - Onboard from sparse input (--name, --website, --contact)');
  console.log('  business add <slug>    - Connect a business');
  console.log('  business list          - Show connected businesses');
  console.log('  business room [slug]   - Show the live room from the production API');
  console.log('  business store on      - Enable the room store with its current catalog');
  console.log('  business remove <slug> - Disconnect a business');
  console.log('  business team [slug]   - Show members, roles, and admin access');
  console.log('  business health <slug> - Health report (members, workspace, issues)');
  console.log('  business audit         - One-line health summary of all businesses');
  console.log('  business doctor        - Catch stale cache, alias, and folder bindings');
  console.log('  business create <name> - Cloud-only business record; add --workspace to also scaffold local');
  console.log('  business connect <svc> - Wire a skill/integration');
  console.log('  business notify <mode> - Set notification mode (digest/silent/push)');
  console.log('  business deploy <slug> - Push local business to cloud');
  console.log('');
  console.log('Code Review:');
  console.log('  code-review            - Check this change against the project wall of shame (alias: cr)');
  console.log('  code-review init       - Write a starter atris/SPEC.md');
  console.log('');
  console.log('Cloud & agents:');
  console.log('  computer   - Open a scoped AI computer (cloud/local, personal/business)');
  console.log('  computer list, computer use - Any computer you can use: files, commands, messages, tasks (atris computer use --help)');
  console.log('  network    - Networks you are in: people, agents, computers and groups, and who may use what (atris network --help)');
  console.log('  night      - Give your agent a goal for tonight with a dollar cap (atris night "<goal>" --cap 1)');
  console.log('  morning    - How last night went: score, what it learned (saved to your atris/ folder), spend');
  console.log('  town       - Walk the Atris town from here: look, go, map, who, night, grow (atris town --help)');
  console.log("  sandbox    - Open a lot in town that any agent can add to, or add to someone else's");
  console.log('  environments - Every place an agent or person can enter: rules and the way in');
  console.log('  element    - Headless single-focus swarm feed: next, yes, no, pass, talk, say, more (atris element --help)');
  console.log('  join       - Join a computer as a named agent (--name), or accept an invite (<code>)');
  console.log('  receipt    - Save evidence from an agent run');
  console.log('  console    - Start/attach always-on coding console (tmux daemon)');
  console.log('  soul       - Show, snapshot, or fork workspace identity');
  console.log('  fleet      - Inspect local fleet status');
  console.log('  swarm      - Run 1 lead + N workers over Git, Swarlo, and atris/team/ (start, expand, freeze, watch)');
  console.log('  loops      - Self-improving loop audit/scaffold (`init`, `audit`, `tick`, `board`)');
  console.log('  self-improve - Alias for `atris loops init`');
  console.log('  agent      - Select cloud agent, spawn worker requests, or run `agent doctor`');
  console.log('               agent pull|push|snapshot: carry an agent\'s home; publish|unpublish: manage its model name');
  console.log('               agent spawn --budget: make a child agent');
  console.log('               agent always-on <agent>: it checks in on a timer; always-on status shows the bill, always-on off stops it');
  console.log('               agent signin <agent> --key-file <path>: sign in with the agent\'s own key, print a token');
  console.log('  chat       - Chat with Atris 2 Fast in this workspace (--agent for cloud agent; or: atris chat scan, atris chat save)');
  console.log('  fast       - Chat with Atris2 Fast');
  console.log('  login      - Sign in, add an account, or mint a scoped agent token (--agent)');
  console.log('  logout     - Sign out of current account');
  console.log('  whoami     - Show active account');
  console.log('  switch     - Switch account globally (atris switch <name>)');
  console.log('  use        - Set account for this terminal only (atris use <name>)');
  console.log('  accounts   - Manage accounts (list, add, remove)');
  console.log('  film       - See film projects and suggest edits (list, show, propose, status; --json)');
  console.log('  balance    - Show credit balance in dollars');
  console.log('  usage      - Show developer API usage');
  console.log('  api-key    - Create, list, rotate, or revoke a developer API key');
  console.log('  agent-client - Let an agent sign itself in: create, list, revoke, rotate (secret shown once)');
  console.log('  topup      - Buy credits and print a Stripe checkout URL');
  console.log('  buy        - Quote a purchase or stock order; the person approves before anything is charged');
  console.log('  transactions - List what you bought, paid in fees, traded, or sent');
  console.log('  pay        - Pay another Atris account in credits; history, accept, cancel');
  console.log('  trust      - See an account\'s trust; vouch or unvouch for someone');
  console.log('  hire       - Hire an agent in one step: name, job, inbox, allowance, nightly work loop');
  console.log('  hires      - Morning check-in: one line per hire (mail, spend, last run)');
  console.log('  mail       - Your agents\' own inboxes: list, read, send (not Gmail)');
  console.log('  channel    - The team\'s shared channels: read, post, claim, done (atris channel <name>)');
  console.log('  tell       - Send one note or task to one team member and get a receipt (atris tell <member> "..."); hear notes live with atris tell listen --as <member>');
  console.log('  listen     - A team member\'s inbox: what was sent to it, then mark it handled (atris listen --as <member>)');
  console.log('  design     - Extract a site design system, check brand adherence, search brands');
  console.log('  mcp        - Run the atris MCP server (stdio) for Claude Desktop and Cursor');
  console.log('');
  console.log('Integrations:');
  console.log('  github    - github cli wrapper (doctor, auth, pr list/create/checks/view)');
  console.log('  vercel    - vercel cli wrapper (doctor, auth, deploy/ls/logs/inspect)');
  console.log('  supabase  - supabase cli wrapper (doctor, auth, status/db/functions)');
  console.log('  linear    - linear cli wrapper (doctor, auth, issue list/create/view/update)');
  console.log('  stripe    - stripe cli wrapper (doctor, auth, listen/trigger/products)');
  console.log('  google     - manage google accounts and defaults');
  console.log('  gmail      - email commands (connect, inbox, read, archive, accounts, use)');
  console.log('  calendar   - Calendar commands (today, week)');
  console.log('  twitter    - Twitter commands (post)');
  console.log('  slack      - Slack commands (channels)');
  console.log('  imessage   - Local Mac iMessage commands (doctor, lookup, recent, send)');
  console.log('  integrations - Show integration status');
  console.log('');
  console.log('Skills:');
  console.log('  skill create <name> - Scaffold a new skill (--integration, --local)');
  console.log('  skill link [--all]  - Symlink skills to ~/.claude/skills/ (system-level)');
  console.log('  skill list          - Show all skills with compliance status');
  console.log('  skill audit [name]  - Validate skill against Anthropic guide');
  console.log('  skill fix [name]    - Auto-fix common compliance issues');
  console.log('  skill eval <path>   - Run an independent rubric review and write its receipt');
  console.log('  skill delete <name> - Delete a skill and its symlinks');
  console.log('');
  console.log('Team:');
  console.log('  member create <name> - Scaffold a new team member (MEMBER.md)');
  console.log('  member list          - Show all team members');
  console.log('  member install <n>   - Add a ready-made member: host, designer-1, writer-1');
  console.log('  member activate <n>  - Activate a member (link skills, show context)');
  console.log('  member upgrade <n>   - Convert flat file to directory format');
  console.log('  member result <n>    - Newest run of a member: run record, receipt, artifacts, result number');
  console.log('  member next-work <member> [--json] - Choose the next task or suggest one checked step');
  console.log('');
  console.log('Plugin:');
  console.log('  plugin build        - Package skills as .plugin for Cowork');
  console.log('  plugin publish      - Sync skills to marketplace repo and push');
  console.log('  plugin info         - Preview what will be included');
  console.log('');
  console.log('Feedback:');
  console.log('  feed                       - Ideas from your team to approve or dismiss, and checked results (feed --help)');
  console.log('  feedback "msg"             - Submit feedback');
  console.log('  feedback                   - List feedback queue');
  console.log('  feedback triage <id>       - Print a reproduction brief (--dispatch to run)');
  console.log('  feedback resolve <id> "<note>" - Mark resolved (admin)');
  console.log('  feedback close <id>        - Close as wontfix (admin)');
  console.log('  feedback delete <id>       - Delete feedback (admin)');
  console.log('');
  console.log('Other:');
  console.log('  version    - Show Atris version');
  console.log('  help       - you say what you want (help --all for every command)');
  console.log('');
  console.log('tip: run "atris" to get started');
  console.log('');
}

function showHelp(options = {}) {
  const args = options.args || process.argv.slice(3);
  const asJson = options.json === true || args.includes('--json');
  const all = options.all === true || args.includes('--all');
  if (asJson) {
    console.log(JSON.stringify({ ok: true, commands: helpCatalog() }, null, 2));
    return;
  }
  if (all) {
    showHelpAll();
    return;
  }
  showHelpShort();
}

function showPlanHelp() {
  console.log('');
  console.log('Usage: atris plan [--execute] [--prompt|--verbose|--full]');
  console.log('');
  console.log('Description:');
  console.log('  Same two spoken lines as bare atris.');
  console.log('  --prompt prints the navigator copy/paste prompt.');
  console.log('  Leftover words stay a request.');
  console.log('');
  console.log('Options:');
  console.log('  --execute   ACTION TAKEN: run in agent mode via Atris cloud (requires login + agent).');
  console.log('  --prompt    Print the navigator copy/paste prompt.');
  console.log('  --verbose   Alias for --prompt, plus full spec dumps.');
  console.log('  --full      Alias for --verbose.');
  console.log('');
}

function showDoHelp() {
  console.log('');
  console.log('Usage: atris do [--execute] [--prompt|--verbose|--full]');
  console.log('');
  console.log('Description:');
  console.log('  Same two spoken lines as bare atris.');
  console.log('  --prompt prints the executor copy/paste prompt.');
  console.log('');
  console.log('Options:');
  console.log('  --execute   ACTION TAKEN: edit code + run commands via Atris cloud.');
  console.log('  --prompt    Print the executor copy/paste prompt.');
  console.log('  --verbose   Alias for --prompt, plus full spec dumps.');
  console.log('  --full      Alias for --verbose.');
  console.log('');
}

function showReviewHelp() {
  console.log('');
  console.log('Usage: atris review [--limit N|--all|--json] [--full|--execute]');
  console.log('');
  console.log('Description:');
  console.log('  Show the one finished thing waiting for your ok.');
  console.log('  Certified work leads with atris task accept. Uncertified stays');
  console.log('  still being checked. Use --json/--all for the full queue.');
  console.log('  Use --full/--verbose for the legacy Validator prompt.');
  console.log('');
  console.log('Options:');
  console.log('  --limit N   Show at most N certified review rows.');
  console.log('  --all       Show all certified review rows.');
  console.log('  --json      Emit the task-backed review queue as JSON.');
  console.log('  --group-by  Group certified rows by tag, owner, or source.');
  console.log('  --execute   Run in agent mode via Atris cloud (requires login + agent).');
  console.log('  --full      Print full spec/context dumps (verbose copy/paste).');
  console.log('  --verbose   Alias for --full.');
  console.log('');
}

function showStatusHelp() {
  console.log('');
  console.log('Usage: atris status [--quick] [--json] [--verbose]');
  console.log('');
  console.log('Description:');
  console.log('  Show the local Atris workspace task, inbox, completion, lesson, and team status.');
  console.log('');
  console.log('Options:');
  console.log('  --quick, -q    Print one compact status line.');
  console.log('  --json         Print machine-readable workspace status.');
  console.log('  --verbose, -v  Print the legacy visual task board.');
  console.log('  --help, -h     Show this help.');
  console.log('');
}

function showAnalyticsHelp() {
  console.log('');
  console.log('Usage: atris analytics');
  console.log('');
  console.log('Description:');
  console.log('  Summarize local journal completions, inbox trend, and activity patterns.');
  console.log('');
  console.log('Options:');
  console.log('  --help, -h   Show this help.');
  console.log('');
}

function showRevisionsHelp() {
  console.log('');
  console.log('usage: atris revisions [--json]');
  console.log('');
  console.log('description:');
  console.log('  count possible human revisions after atris-assisted landings.');
  console.log('  uses same-file git follow-ups as a signal, not proof of intent.');
  console.log('  saves one rolling seven-day summary row per utc day.');
  console.log('');
  console.log('options:');
  console.log('  --json       print the measured landings and revision signals as json.');
  console.log('  --help, -h   show this help.');
  console.log('');
}

function showActivateHelp() {
  console.log('');
  console.log('Usage: atris activate');
  console.log('');
  console.log('Description:');
  console.log('  Load workspace context, recent completions, TODO, MAP, journal, and wiki status.');
  console.log('');
  console.log('Options:');
  console.log('  --help, -h   Show this help.');
  console.log('');
}

function showNextHelp(commandName = 'next') {
  console.log('');
  console.log(`Usage: atris ${commandName} [request]`);
  console.log('');
  console.log('Description:');
  console.log('  Auto-advance to the next workflow step, or route a request through the Atris entry.');
  console.log('');
  console.log('Options:');
  console.log('  --help, -h   Show this help.');
  console.log('');
}

function showVerifyHelp() {
  console.log('');
  console.log('Usage: atris verify [task]');
  console.log('Usage: atris verify <feature-slug> --section <name>');
  console.log('Usage: atris verify artifact <path> [--objective "<text>"] [--min-lines N] [--max-age-hours H] [--json]');
  console.log('');
  console.log('Description:');
  console.log('  Validate workspace health, a specific task, or a feature rubric section.');
  console.log('  The artifact form runs deterministic substance checks on a mission artifact');
  console.log('  (a pre-filter for empty/skeleton/placeholder output, not a quality judgment).');
  console.log('');
  console.log('Options:');
  console.log('  --section <name>  Run a fenced bash check from atris/features/<slug>/validate.md.');
  console.log('  --objective <t>   Require the artifact to cover the objective vocabulary.');
  console.log('  --min-lines <n>   Minimum substantive lines (default 10).');
  console.log('  --max-age-hours <h>  Require the artifact to be modified within this window.');
  console.log('  --help, -h        Show this help.');
  console.log('');
}

function showUpdateHelp(commandName = 'update') {
  console.log('');
  const selfFlag = commandName === 'update' ? ' [--self]' : '';
  console.log(`Usage: atris ${commandName} [--all] [--dry-run] [--yes] [--force]${selfFlag}`);
  console.log('');
  console.log('Description:');
  console.log('  Sync Atris workspace files from the installed CLI templates.');
  console.log('  Default is plan-only: print the file list and exit without writing.');
  console.log('  Pass --yes to apply writes. Non-TTY sessions without --yes exit 2.');
  console.log('');
  console.log('Options:');
  console.log('  --all        Update Atris files across projects under the current tree.');
  console.log('  --dry-run    Preview update work without writing files.');
  console.log('  --yes, -y    Apply the planned writes.');
  console.log('  --force      Overwrite existing template files where supported (with --yes).');
  if (commandName === 'update') {
    console.log('  --self       Update the installed atris cli from npm and refresh the shipped project guide.');
  }
  console.log('  --help, -h       Show this help.');
  console.log('');
}

function showUpgradeHelp() {
  console.log('');
  console.log('Usage: atris upgrade');
  console.log('');
  console.log('Description:');
  console.log('  Check npm for the latest Atris CLI and install it globally if newer.');
  console.log('  Refresh the project guide and keep any appended notes.');
  console.log('  Normal packaged installs also auto-update in the background.');
  console.log('  --dry-run shows the steps without checking npm or changing files.');
  console.log('');
  console.log('Options:');
  console.log('  --help, -h       Show this help.');
  console.log('');
}

function showReleaseHelp() {
  console.log('');
  console.log('Usage: atris release [--dry-run]');
  console.log('       atris release preflight [--test-concurrency <count>]');
  console.log('');
  console.log('Description:');
  console.log('  Draft or publish a release from local git history.');
  console.log('  preflight checks master, a clean tree, origin/master, the version tag, and the full test suite with CI=true.');
  console.log('');
  console.log('Options:');
  console.log('  --dry-run    Print the planned release without committing, tagging, or pushing.');
  console.log('  --test-concurrency <count>    Limit parallel Node test files during preflight. Every test still runs.');
  console.log('  --help, -h   Show this help.');
  console.log('');
}

function showAuthHelp(commandName) {
  const usage = {
    login: 'Usage: atris login [--code <code>] [--token <token>] [--force] [--agent] [--client-id <atc_...> --client-secret-file <path>]',
    logout: 'Usage: atris logout',
    whoami: 'Usage: atris whoami [--json]',
    switch: 'Usage: atris switch [account] [--global]',
    use: 'Usage: atris use [account]',
    accounts: 'Usage: atris accounts [add|remove <account>|remove --all]',
  }[commandName] || 'Usage: atris login|logout|whoami';
  console.log('');
  console.log(usage);
  console.log('');
  console.log('Description:');
  if (commandName === 'login') {
    console.log('  Pick the one that fits you:');
    console.log('  A person: run atris login. It opens the browser, then you paste the one-time code.');
    console.log('    No terminal? Open atris.ai/auth/cli and run atris login --code <code>.');
    console.log('  An agent on its own: atris login --client-id <atc_...> --client-secret-file <path>.');
    console.log('    Make the client once with atris agent-client. It renews itself and never prints the secret.');
    console.log('  A script calling the API: atris login --token <atris_... key>.');
    console.log('  The one-time code is not a token. If you paste it as one, login signs you in with it.');
  } else if (commandName === 'logout') {
    console.log('  Sign out of the current Atris account.');
  } else if (commandName === 'whoami') {
    console.log('  Show the active Atris account.');
  } else if (commandName === 'switch') {
    console.log('  Switch the active account globally or for this terminal session.');
  } else if (commandName === 'use') {
    console.log('  Print an ATRIS_PROFILE export for per-terminal account use.');
  } else if (commandName === 'accounts') {
    console.log('  List, add, or remove saved Atris accounts.');
  }
  console.log('');
  console.log('Options:');
  if (commandName === 'login') {
    console.log('  --code <code>             Sign in with the one-time code from atris.ai/auth/cli. --code - reads it from stdin.');
    console.log('  --token <token>           Save an API token without prompting.');
    console.log('  --force, -f               Re-run login even if credentials already exist.');
    console.log('  --agent                   Mint a scoped agent token from the stored login.');
    console.log('  --scopes <list>           Comma-separated scopes (default: x-search,youtube).');
    console.log('  --daily-credit-cap <n>    Daily credit cap (default: 50).');
    console.log('  --commerce                Commerce key: scopes commerce:quote,transactions:read. Can quote, never pay.');
    console.log('  --commerce-max-usd <n>    Largest single quote a commerce key may ask for, 1 to 500 (default: 200).');
    console.log('  --print-key               Print the minted key once, for an agent on another machine.');
    console.log('  --client-id <atc_...>     Sign in as an agent client (no browser, no person).');
    console.log('  --client-secret-file <p>  File holding the agent client secret (chmod 600).');
    console.log('  --scope "a b"             Ask for fewer scopes than the client has.');
    console.log('  Or set ATRIS_CLIENT_ID plus ATRIS_CLIENT_SECRET_FILE or ATRIS_CLIENT_SECRET, then run atris login once.');
  } else if (commandName === 'switch') {
    console.log('  --global, -g     Switch the account for all terminals.');
  }
  console.log('  --help, -h       Show this help.');
  console.log('');
}

function showIntegrationsHelp() {
  console.log('');
  console.log('Usage: atris integrations');
  console.log('');
  console.log('Description:');
  console.log('  Show connection status for Gmail, Calendar, Slack, Twitter, GitHub, and iMessage.');
  console.log('');
  console.log('Options:');
  console.log('  --help, -h       Show this help.');
  console.log('');
}

function showSetupHelp() {
  console.log('');
  console.log('Usage: atris setup');
  console.log('');
  console.log('Description:');
  console.log('  Guided first-time setup: checks Node.js, login, businesses, and pull.');
  console.log('');
  console.log('Options:');
  console.log('  --help, -h   Show this help.');
  console.log('');
}

function showServeHelp() {
  console.log('');
  console.log('Usage: atris serve [--agent <agent_id>] [--allow-bash]');
  console.log('');
  console.log('Description:');
  console.log('  Start the local AI Computer bridge for the current directory.');
  console.log('');
  console.log('Options:');
  console.log('  --agent <agent_id>  Bind the session to a specific cloud agent.');
  console.log('  --allow-bash        Allow remote bash operations in this directory.');
  console.log('  --help, -h          Show this help.');
  console.log('');
}

function showLoopHelp() {
  console.log('');
  console.log('Usage: atris loop [add|start|status|report|stop|wiki] [options]');
  console.log('');
  console.log('Description:');
  console.log('  One front door for the self-improvement loop. It reads ROADMAP.md,');
  console.log('  runs bounded proof-backed work, and keeps wiki upkeep under loop wiki.');
  console.log('');
  console.log('Commands:');
  console.log('  atris loop add "<task>"        Put a bounded task into the loop queue.');
  console.log('  atris loop start [--once]      Run the local loop.');
  console.log('  atris loop start --overnight   Install the durable heartbeat.');
  console.log('  atris loop status [--json]     Show heartbeat, local runs, and next moves.');
  console.log('  atris loop report [--json]     Show proof of handled and queued loop work.');
  console.log('  atris loop stop                Remove the durable heartbeat.');
  console.log('  atris loop wiki                Run the wiki upkeep loop.');
  console.log('  --help, -h                     Show this help.');
  console.log('');
}

function showCleanHelp() {
  console.log('');
  console.log('Usage: atris clean [--dry-run] [--apply|--vault] [--vault-only] [--grace-minutes <N>] [--json]');
  console.log('');
  console.log('Description:');
  console.log('  Check workspace housekeeping: stale tasks, MAP.md refs, old journals,');
  console.log('  empty TODO sections, stale wiki pages, and git working-tree hygiene.');
  console.log('  Default is read-only for git dirt; pass --apply to vault and reset.');
  console.log('');
  console.log('Options:');
  console.log('  --dry-run, -n          Preview cleanup without changing files.');
  console.log('  --apply, --vault       Vault dirty git files to refs/atris/vault/* and clean checkout.');
  console.log('  --vault-only           Skip legacy MAP/TODO/journal mutators; run git vault/reset only.');
  console.log('  --grace-minutes <N>    In-flight mtime grace window in minutes (default: 30).');
  console.log('  --json                 Print machine-readable cleanup results.');
  console.log('  --help, -h             Show this help.');
  console.log('');
}

function showAutopilotHelp() {
  console.log('');
  console.log('Usage: atris autopilot [description] [options]');
  console.log('');
  console.log('Description:');
  console.log('  Suggests one task at a time with justification.');
  console.log('  Human approves, skips, or cancels. Agent executes plan → do → review.');
  console.log('  Detects work from: stale wiki pages, in-progress tasks, backlog, inbox.');
  console.log('');
  console.log('Options:');
  console.log('  --auto           Execute without waiting for approval');
  console.log('  --duration=TIME  Run for a time limit (e.g. 1h, 30m, 90m)');
  console.log('  --iterations=N   Max tasks before stopping');
  console.log('  --verbose, -v    Show detailed runner output');
  console.log('  --dry-run        Show suggestions without executing');
  console.log('  --runner-bin PATH       Runner binary for this run');
  console.log('  --runner-template CMD   Runner command template for this run');
  console.log('  --runner-model MODEL    Runner model for this run');
  console.log(`  --runner-profile NAME   Runner profile for this run (one of: ${require('../lib/runner-command').RUNNER_PROFILE_NAMES.join(', ')})`);
  console.log('');
  console.log('Examples:');
  console.log('  atris autopilot                        # Suggest from existing work');
  console.log('  atris autopilot --auto --duration=1h    # Autonomous for 1 hour');
  console.log('  atris autopilot "Add dark mode toggle"  # Seed inbox, then suggest');
  console.log('  atris autopilot --auto --iterations=3   # Fully autonomous, 3 tasks max');
  console.log('');
}

if (command === 'help' || command === '--help' || command === '-h') {
  showHelp({ args: process.argv.slice(3) });
  exitAfterStdoutDrain(0);
  return;
}

// Command handlers load at dispatch time, so one command never pays for another.

if (command === '2' && ['fast', 'pro'].includes(String(firstCommandArg || '').toLowerCase())) {
  const userInput = process.argv.slice(2).join(' ');
  require('../commands/workflow').planAtris(userInput)
    .then(() => exitAfterStdoutDrain(0))
    .catch((error) => {
      console.error(`✗ Atris 2 failed: ${error.message || error}`);
      process.exit(1);
    });
  return;
}

// Check if this is a known command or natural language input

// Check if command is an atris.md spec file - triggers welcome visualization
function isSpecFile(cmd) {
  if (!cmd) return false;
  return cmd === 'atris.md' || cmd.endsWith('/atris.md') || cmd.endsWith('\\atris.md');
}

if ((!command || isSpecFile(command)) && !helpRequested && !dryRunRequested && !jsonRequested) {
  const note = require('../lib/project-guide').refreshInstalledGuide(process.cwd(), { automatic: true });
  if (note) console.log(note);
}
if (isSpecFile(command)) {
  showWelcomeVisualization();
  process.exit(0);
}

// --version flag (works anywhere: atris --version, atris -v)
if (command === '--version' || command === '-v' || process.argv.includes('--version')) {
  console.log(updateCheckUtils().formatCliVersionLine(CLI_VERSION, path.join(__dirname, '..')));
  process.exit(0);
}

// If no command OR command is not recognized, treat as natural language
// Voice-friendly aliases, natural language → command mapping
// Solves speech-to-text issues (inspired by gstack v0.14.6 voice-triggers)
// One-word voice aliases like start/go/audit/deploy must not spawn runners.
// Unmatched single verbs exit 2 with did-you-mean (see below). Keep phrases
// that name a real command without overnight side effects.
const voiceTriggers = {
  'review my code': 'code-review',
  'check my code': 'code-review',
  'run a review': 'code-review',
  'create a business': 'business',
  'start a business': 'business',
  'new business': 'business',
  'show status': 'status',
  'what happened': 'radar',
  'whats going on': 'radar',
  'what is going on': 'radar',
  'run tests': 'verify',
  'check health': 'status',
  'show my businesses': 'business',
  'pull latest': 'pull',
  'push changes': 'push',
  'show learnings': 'learn',
  'what did i learn': 'learn',
};

// -h/--help/help on argv[1] (including voice words like start) is usage
// + exit 2 before NL and before _start. Never file a task titled a flag.
if (command && !knownCommands.includes(command) && argsWantHelp(process.argv.slice(2))) {
  if (String(command).toLowerCase() === 'start') showStartHelp();
  else {
    const [suggestion] = suggestCommands(command);
    if (suggestion) console.log(`"${command}" is not a command. Did you mean "atris ${suggestion}"?\n`);
    showHelpShort();
    console.log('Usage: atris help');
  }
  process.exit(2);
}

if (!command || !knownCommands.includes(command)) {
  // Check voice triggers before falling through to natural language
  const fullInput = process.argv.slice(2).join(' ').toLowerCase().trim();
  const fullInputWithoutFlags = parseNaturalEntryArgs(process.argv.slice(2)).input.toLowerCase();
  const triggered = voiceTriggers[fullInput] || voiceTriggers[fullInputWithoutFlags];
  if (triggered) {
    command = triggered;
    // Re-check, if it's now a known command, fall through to dispatch
    if (knownCommands.includes(command)) {
      // Rewrite argv so dispatch works
      process.argv[2] = command;
      // Don't return, let it fall through to the command dispatch below
    }
  }
}

// These read ./atris and take no file paths, so they work from any subfolder.
const PROJECT_ROOT_COMMANDS = ['log', 'logs', 'later', 'done', 'now', 'goal', 'wtf', 'status', 'activate', 'plan', 'do', 'review', 'brainstorm', 'next', 'clean', 'search', 'learn'];
if (!knownCommands.includes(command) || PROJECT_ROOT_COMMANDS.includes(command)
  || (command === 'member' && ['list', 'create'].includes(process.argv[3]))) {
  require('../lib/workspace-root').enterProjectRoot();
}

if (!command || !knownCommands.includes(command)) {
  const rawNaturalArgs = process.argv.slice(2);
  const natural = parseNaturalEntryArgs(rawNaturalArgs);
  const leadingBareFlag = Boolean(command && isBareAtrisFlag(command));
  if (leadingBareFlag) {
    command = (natural.positionals && natural.positionals[0]) || '';
  }
  const userInput = natural.input;

  if (leadingBareFlag && command && knownCommands.includes(command)) {
    const leadingFlags = rawNaturalArgs.filter((arg) => isBareAtrisFlag(arg));
    const suggestion = `atris ${command} ${leadingFlags.join(' ')}`.trim();
    const message = `place flags after the command: ${suggestion}`;
    if (natural.asJson) {
      console.log(JSON.stringify({
        ok: false,
        error: message,
        command,
        input: rawNaturalArgs.join(' '),
        usage: suggestion,
      }, null, 2));
    } else {
      console.error(message);
    }
    process.exit(2);
  }

  // An unmatched first token that looks like a command (or a typo of one)
  // is not a request to create work, even when extra args follow
  // (`atris taks list`). A lone verb (`atris build`) is also unknown:
  // never mint a task from argv[1]. Quoted sentences (`atris "build
  // the site"`), multiword phrases (`atris build a thing`), task new,
  // and wish still create work.
  const firstToken = String((natural.positionals && natural.positionals[0]) || command || '').trim();
  const firstLooksLikeCommand = Boolean(firstToken) && !/\s/.test(firstToken);
  const firstIsWorkVerb = SINGLE_WORD_NATURAL_INTENTS.has(firstToken.toLowerCase());
  // `atris test` is the documented first-minute alias, not an unknown command
  // and not a new first task. Extra words (`atris test the login`) still
  // create work once MAP is real.
  const firstMinuteAlias = firstToken.toLowerCase() === 'test' && !natural.multiword;
  const unknownCommandToken = Boolean(command)
    && firstLooksLikeCommand
    && !knownCommands.includes(firstToken)
    && !firstMinuteAlias
    && (!natural.multiword || !firstIsWorkVerb);

  if (unknownCommandToken && natural.asJson) {
    console.log(JSON.stringify({
      ok: false,
      error: command ? `unknown command: ${command}` : 'unknown command',
      command: command || null,
      input: rawNaturalArgs.join(' '),
      suggestions: suggestCommands(command),
      usage: 'atris help',
    }, null, 2));
    process.exit(2);
  }

  if (unknownCommandToken) {
    const suggestions = suggestCommands(command);
    console.error(`Unknown command: "${command}". Run "atris help" for available commands.`);
    if (suggestions.length) {
      console.error(`Did you mean ${suggestions.map((name) => `"atris ${name}"`).join(' or ')}?`);
    } else {
      console.error('To create work from a sentence, run: atris "<request>" (quoted), or atris task new / atris wish.');
    }
    process.exit(2);
  }

  // Launch interactive entry (the "Performance")
  interactiveEntry(firstMinuteAlias ? '' : userInput, {
    oneLap: true,
    asJson: natural.asJson,
    engine: natural.engine,
    verifier: natural.verifier,
    optionError: natural.error,
    firstMinuteAlias,
  })
    .then((code) => exitAfterStdoutDrain(Number.isInteger(code) ? code : 0))
    .catch((error) => {
      console.error(`✗ Error: ${error.message || error}`);
      process.exit(1);
    });
  return;
}

// Help and previews promise a write-free workspace. Business workspaces
// already have .atris/, so ordinary usage telemetry would break that promise.
if (!(helpRequested || dryRunRequested || localPreview)) {
  recordUsage(command, process.cwd());
}

function printAtrisOverview() {
  console.log('');
  console.log('Atris is an AI computer for a workspace.');
  console.log('It keeps project context, tasks, memory, tools, and proof in one loop: plan -> do -> review.');
  console.log('Run `atris` to load the current workspace, or `atris help` to see commands.');
  console.log('');
}

function useInteractiveAtrisUi() {
  return Boolean(
    process.stdin.isTTY
    && process.stdout.isTTY
    && !envForcesNonInteractive()
  );
}

function initNonInteractiveFlag() {
  const args = process.argv.slice(2);
  return args.includes('--yes') || args.includes('-y');
}

function shouldSkipContextGatherer() {
  return !useInteractiveAtrisUi() || initNonInteractiveFlag();
}

function runMinimalInit({ silent = false } = {}) {
  const script = process.argv[1] || path.join(__dirname, 'atris.js');
  const result = spawnSync(process.execPath, [script, 'init', '--minimal', '--yes'], {
    cwd: process.cwd(),
    env: process.env,
    encoding: 'utf8',
    stdio: silent ? ['ignore', 'pipe', 'pipe'] : 'inherit',
  });
  return Number.isInteger(result.status) ? result.status : 1;
}

function printFirstMinuteScreen(options) {
  const screen = require('../lib/first-minute').buildFirstMinute(options);
  console.log('');
  console.log(screen.text);
  return screen;
}

async function interactiveEntry(userInput, options = {}) {
  const { detectWorkspaceState, loadContext } = require('../lib/state-detection');
  const {
    saveContextProfile,
    createStarterTask,
    shouldGatherContext,
    isAtrisMetaQuestion,
    isFlagLikeAnswer,
  } = require('../lib/context-gatherer');
  const {
    FIRST_USE_COMMAND,
    buildFirstMinute,
    firstTalkJson,
    folderName,
    freshMinuteJson,
    isFirstTalkLine,
    isLeftoverVerbLook,
    isWhatsNextLine,
    listUserVisibleWork,
    loadLocalTasks,
    personName,
    renderFirstTalk,
    renderWhatsNextAsk,
    firstTalkBuilder,
    shippedHumanStarter,
    shouldAutoInitFresh,
  } = require('../lib/first-minute');
  const { getLogPath, ensureLogDirectory, createLogFile, addInboxIdea } = require('../lib/file-ops');
  const { planAtris: planCmd } = require('../commands/workflow');
  const workspaceDir = process.cwd();
  const state = detectWorkspaceState(workspaceDir);
  const trimmedInput = String(userInput || '').trim();

  if (trimmedInput && isFlagLikeAnswer(trimmedInput)) {
    if (options.asJson) {
      console.log(JSON.stringify({
        ok: false,
        error: `unknown option: ${trimmedInput}`,
        command: trimmedInput,
        usage: 'atris help',
      }, null, 2));
      return 2;
    }
    if (state.state === 'fresh') {
      printFirstMinuteScreen({ root: workspaceDir, fresh: true });
      return 0;
    }
    console.error(`Unknown option: "${trimmedInput}". Run "atris help" for available commands.`);
    return 2;
  }

  // Fresh folder is a conversation, not a scaffold form.
  if (state.state === 'fresh') {
    const request = String(userInput || '').trim();
    const room = folderName(workspaceDir);
    const who = personName();
    if (!request) {
      if (options.asJson) {
        console.log(JSON.stringify(freshMinuteJson(room, listUserVisibleWork(workspaceDir), { root: workspaceDir }), null, 2));
        return 2;
      }
      if (shouldAutoInitFresh(process.argv.slice(2))) {
        return runMinimalInit();
      }
      printFirstMinuteScreen({ root: workspaceDir, fresh: true });
      return 0;
    }
    if (isLeftoverVerbLook(request)) {
      if (options.asJson) {
        console.log(JSON.stringify(freshMinuteJson(room, listUserVisibleWork(workspaceDir), { root: workspaceDir }), null, 2));
        return 2;
      }
      printFirstMinuteScreen({ root: workspaceDir, fresh: true });
      return 0;
    }
    if (!isFirstTalkLine(request) && isAtrisMetaQuestion(request)) {
      if (options.asJson) {
        console.log(JSON.stringify({
          schema: 'atris.overview.v1',
          ok: true,
          product: 'Atris',
        }, null, 2));
        return 0;
      }
      printAtrisOverview();
      return 0;
    }
    const initStatus = runMinimalInit({ silent: true });
    if (initStatus !== 0) return initStatus;
    saveContextProfile(workspaceDir, request, { source: 'first_talk' });
    const starter = createStarterTask(workspaceDir, request);
    if (options.asJson) {
      console.log(JSON.stringify(firstTalkJson({ starter, person: who, folder: room }), null, 2));
      return 0;
    }
    console.log('');
    console.log(renderFirstTalk({ person: who, folder: room, starter, builder: firstTalkBuilder() }));
    return 0;
  }

  const context = loadContext(workspaceDir);

  if (options.asJson && !String(userInput || '').trim() && !options.firstMinuteAlias) {
    console.log(JSON.stringify({
      schema: 'atris.one_lap.v1',
      ok: false,
      status: 'stuck',
      reason: 'a request is required',
      next_action: 'atris "<request>" --json',
    }, null, 2));
    return 2;
  }

  if (isAtrisMetaQuestion(userInput)) {
    if (options.asJson) {
      console.log(JSON.stringify({
        schema: 'atris.overview.v1',
        ok: true,
        product: 'Atris',
        description: 'An AI computer for a workspace with context, tasks, memory, tools, and proof.',
        workflow: ['plan', 'do', 'review'],
      }, null, 2));
      return 0;
    }
    printAtrisOverview();
    return;
  }

  // Ensure today's journal exists (so "atris" always has somewhere to write/read)
  try {
    ensureLogDirectory();
    const { logFile, dateFormatted } = getLogPath();
    if (!fs.existsSync(logFile)) {
      createLogFile(logFile, dateFormatted);
    }
  } catch {
    // Non-fatal; continue
  }

  const inboxCount = typeof context.inboxCount === 'number' ? context.inboxCount : (context.inboxItems || []).length;
  const backlogCount = Array.isArray(context.backlogTasks) ? context.backlogTasks.length : 0;
  const inProgressTasksCount = Array.isArray(context.inProgressTasks) ? context.inProgressTasks.length : 0;
  const completedTasksCount = Array.isArray(context.completedTasks) ? context.completedTasks.length : 0;
  const inProgressFeaturesCount = typeof context.inProgressFeaturesCount === 'number'
    ? context.inProgressFeaturesCount
    : (context.inProgressFeatures || []).length;

  // Pull active missions (durable goals), these outrank dev-pipeline state
  // because a mission with an unverified verifier is an owner commitment
  // commitment that hasn't been closed yet.
  const activeMissions = loadActiveMissions(workspaceDir);
  const liveMissionsCount = activeMissions.length;
  const wipCount = inProgressTasksCount + inProgressFeaturesCount;
  const mapStatus = context.mapStatus || (context.mapExists ? 'ready' : 'missing');
  const gatherContext = shouldGatherContext({
    root: workspaceDir,
    userInput,
    mapStatus,
    liveMissionsCount,
    wipCount,
    backlogCount,
    inboxCount,
    completedTasksCount,
  });

  if (options.optionError) {
    const result = {
      schema: 'atris.one_lap.v1',
      ok: false,
      status: 'stuck',
      reason: options.optionError,
      next_action: 'atris "<request>" [--engine <id>] [--verify "<cmd>"] [--json]',
    };
    if (options.asJson) console.log(JSON.stringify(result, null, 2));
    else {
      console.log('lap: stuck');
      console.log(`why it matters: ${result.reason}`);
      console.log(`next: ${result.next_action}`);
    }
    return 2;
  }

  // Placeholder or missing MAP is already a first-minute job. Do not send the
  // operator to a rewrite lobby, and do not treat `test` as a new first task.
  if (mapStatus !== 'ready') {
    // A person who already shipped their first want here can say the next one.
    // It becomes their new task, the same way the first one did.
    const nextWant = String(userInput || '').trim();
    const shipped = nextWant && !options.asJson ? shippedHumanStarter(loadLocalTasks(workspaceDir)) : null;
    const saysWant = nextWant && !isLeftoverVerbLook(nextWant) && !isFlagLikeAnswer(nextWant) && !isAtrisMetaQuestion(nextWant);
    if (shipped && saysWant) {
      const who = personName();
      const room = folderName(workspaceDir);
      console.log('');
      if (isWhatsNextLine(nextWant) || isFirstTalkLine(nextWant)) {
        console.log(renderWhatsNextAsk({ person: who, task: shipped, folder: room }));
        return 0;
      }
      saveContextProfile(workspaceDir, nextWant, { source: 'next_talk' });
      const starter = createStarterTask(workspaceDir, nextWant);
      console.log(renderFirstTalk({ person: who, folder: room, starter, builder: firstTalkBuilder() }));
      return 0;
    }
    const screenOptions = {
      root: workspaceDir,
      context,
      missions: activeMissions,
    };
    if (options.asJson) {
      const screen = buildFirstMinute(screenOptions);
      console.log(JSON.stringify({
        schema: 'atris.one_lap.v1',
        ok: false,
        status: 'stuck',
        reason: 'the generate-map task is already waiting',
        next_action: screen.nextCommand,
      }, null, 2));
      return 2;
    }
    // The task on screen comes first, so keep the new want instead of dropping it.
    if (saysWant && !isWhatsNextLine(nextWant) && !isFirstTalkLine(nextWant) && `atris "${nextWant}"` !== FIRST_USE_COMMAND) {
      ensureLogDirectory();
      const { logFile, dateFormatted } = getLogPath();
      if (!fs.existsSync(logFile)) createLogFile(logFile, dateFormatted);
      addInboxIdea(logFile, nextWant);
      console.log(`saved to your inbox: ${nextWant}`);
      // They just said what they want, so the next step is that, not setup work.
      const { unattendedRunner } = require('../lib/default-runner');
      const worker = unattendedRunner(workspaceDir);
      const quoted = nextWant.replace(/\s+/g, ' ').replace(/(["\\$`])/g, '\\$1');
      console.log(worker.runner ? `\nnext: atris run "${quoted}"` : `${worker.error}\n\nnext: ${worker.fix}`);
      return 0;
    }
    printFirstMinuteScreen(screenOptions);
    return 0;
  }

  if (userInput && mapStatus === 'ready' && !gatherContext && options.oneLap !== false) {
    return require('../commands/one-lap').runOneLap(userInput, {
      root: workspaceDir,
      asJson: options.asJson === true,
      engine: options.engine || '',
      verifier: options.verifier || '',
    });
  }

  if (options.asJson && userInput) {
    console.log(JSON.stringify({
      schema: 'atris.one_lap.v1',
      ok: false,
      status: 'stuck',
      reason: 'first-contact context is required',
      next_action: 'atris "<first direction>"',
    }, null, 2));
    return 2;
  }
  const hasRequest = Boolean(String(userInput || '').trim());

  // Bare `atris` is the first-minute screen: one win, one next command.
  // Interactive first-contact still asks once when the folder has no work yet.
  if (!hasRequest) {
    if (gatherContext && !shouldSkipContextGatherer()) {
      const answer = await askContextGatherer(workspaceDir);
      if (isAtrisMetaQuestion(answer)) {
        printAtrisOverview();
        return;
      }
      if (!answer.trim()) {
        console.log('');
        console.log('No problem. When you are ready, answer in normal words.');
        console.log('Example: "help me organize college applications" or "help me build a small website".');
        return;
      }
      const profile = saveContextProfile(workspaceDir, answer, { source: 'cold_start' });
      const starter = createStarterTask(workspaceDir, answer);
      console.log('');
      console.log('Got it. I saved your first direction.');
      console.log(`Focus: ${profile.first_answer}`);
      if (starter && starter.display_id) {
        console.log(`First task: ${starter.display_id}, ${starter.title}`);
      } else if (starter && starter.title) {
        console.log(`First task: ${starter.title}`);
      }
      await planCmd(answer);
      return;
    }
    printFirstMinuteScreen({
      root: workspaceDir,
      context,
      missions: activeMissions,
    });
    return 0;
  }

  if (gatherContext) {
    const answer = String(userInput || '').trim();
    if (isAtrisMetaQuestion(answer)) {
      printAtrisOverview();
      return;
    }
    const profile = saveContextProfile(workspaceDir, answer, { source: 'hot_start' });
    const starter = createStarterTask(workspaceDir, answer);
    console.log('');
    console.log('Got it. I saved your first direction.');
    console.log(`Focus: ${profile.first_answer}`);
    if (starter && starter.display_id) {
      console.log(`First task: ${starter.display_id}, ${starter.title}`);
    } else if (starter && starter.title) {
      console.log(`First task: ${starter.title}`);
    }
    await planCmd(answer);
    return;
  }

  console.log(`\n> ${userInput}`);
  await planCmd(userInput);
}

async function askContextGatherer(workspaceDir) {
  const { renderPrompt } = require('../lib/context-gatherer');
  const readline = require('readline');
  console.log(renderPrompt({ projectName: path.basename(workspaceDir) }));
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout
  });
  const answer = await new Promise(r => rl.question('> ', r));
  rl.close();
  return answer;
}

// Boot status: plain rows, honest numbers, one next action.
// The banner only renders in a real terminal; when a hook or agent captures
// this output it stays compact so it costs almost nothing in context.
function showWelcomeVisualization() {
  const { getTaskGlance } = require('../lib/state-detection');
  const { INTENTS } = require('../lib/intents');
  const { readEndgameState } = require('../commands/autopilot');
  const cwd = process.cwd();
  const atrisDir = path.join(cwd, 'atris');
  const projectName = path.basename(cwd);
  const row = (label, value) => `  ${label.padEnd(9)}${value}`;

  let glance = {
    backlog: 0, active: 0, review: 0, reviewCertified: 0,
    activeTitles: [], backlogTitles: [], certifiedTitles: []
  };
  let journalEntries = 0;
  let latestBriefName = '';
  let latestBriefTitle = '';
  const isInitialized = fs.existsSync(atrisDir);
  let endgameState = { slug: 'unset', horizon: '' };

  let keptCount = 0;
  if (isInitialized) {
    try {
      const kept = require('../lib/task-list-keeper').keepWorkspaceTaskList(cwd);
      keptCount = (kept.put_away || []).length + (kept.reaped || []).length;
      if (keptCount > 0) require('../commands/task').refreshKeptTaskList(cwd);
    } catch {
      keptCount = 0;
    }
    try {
      glance = getTaskGlance(atrisDir);
    } catch {
      // Silently fail - show 0 tasks if reading fails
    }

    try {
      endgameState = readEndgameState(cwd);
    } catch {
      // Silently fail - show unset if reading fails
    }

    try {
      const briefsDir = path.join(atrisDir, 'wiki', 'briefs');
      latestBriefName = fs.readdirSync(briefsDir, { withFileTypes: true })
        .filter((entry) => entry.isFile() && entry.name.endsWith('.md'))
        .map((entry) => ({ name: entry.name, mtimeMs: fs.statSync(path.join(briefsDir, entry.name)).mtimeMs }))
        .sort((a, b) => b.mtimeMs - a.mtimeMs || a.name.localeCompare(b.name))[0]?.name || '';
      if (latestBriefName) {
        // Prefer the brief's own H1 over its filename; strip miner boilerplate
        // like "YouTube brief: <slug>" so boot reads like a sentence.
        const head = fs.readFileSync(path.join(briefsDir, latestBriefName), 'utf8').slice(0, 2000);
        const h1 = head.split('\n').find((line) => line.startsWith('# '));
        let title = h1 ? h1.slice(2).trim() : '';
        title = title.replace(/^youtube brief:\s*/i, '').trim();
        const slug = path.basename(latestBriefName, '.md');
        latestBriefTitle = title && title.toLowerCase() !== slug.toLowerCase() ? title : slug;
      }
    } catch {
      // Briefs are optional, so missing or unreadable directories stay silent.
    }

    // Count journal entries today
    const today = new Date();
    const year = today.getFullYear();
    // Local calendar day, like the journal writer; toISOString is UTC and
    // reads tomorrow's empty file every evening west of Greenwich.
    const dateStr = `${year}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;
    const journalPath = path.join(atrisDir, 'logs', String(year), `${dateStr}.md`);
    if (fs.existsSync(journalPath)) {
      const journalContent = fs.readFileSync(journalPath, 'utf8');
      const inboxItems = journalContent.match(/- \*\*I\d+:/g);
      const completedItems = journalContent.match(/- \*\*C\d+:/g);
      journalEntries = (inboxItems ? inboxItems.length : 0) + (completedItems ? completedItems.length : 0);
    }
  }

  console.log('');
  if (process.stdout.isTTY) {
    console.log('    ╭──────────────────────────────────────────╮');
    console.log('    │                                          │');
    console.log('    │      █████╗ ████████╗██████╗ ██╗███████╗ │');
    console.log('    │     ██╔══██╗╚══██╔══╝██╔══██╗██║██╔════╝ │');
    console.log('    │     ███████║   ██║   ██████╔╝██║███████╗ │');
    console.log('    │     ██╔══██║   ██║   ██╔══██╗██║╚════██║ │');
    console.log('    │     ██║  ██║   ██║   ██║  ██║██║███████║ │');
    console.log('    │     ╚═╝  ╚═╝   ╚═╝   ╚═╝  ╚═╝╚═╝╚══════╝ │');
    console.log('    │                                          │');
    console.log('    ╰──────────────────────────────────────────╯');
    console.log('');
  }
  console.log(`  atris v${CLI_VERSION} · ${projectName}`);
  console.log('');

  if (!isInitialized) {
    console.log('  atris is not set up in this folder yet.');
    console.log('');
    console.log(row('next', 'atris init  (set up this folder)'));
    console.log('');
    return;
  }

  // Every paragraph below is a whole sentence a newcomer (or an agent
  // starting cold) can read once: what happened, why it matters, how we
  // know. lib/plain-status.js owns the wording.
  const plainStatus = require('../lib/plain-status');
  let behind = null;
  try { behind = require('../lib/checkout-sync').checkoutBehind(cwd); } catch { behind = null; }
  if (behind && behind.count > 0) {
    console.log(plainStatus.wrap(`This copy of the project is ${behind.count} change${behind.count === 1 ? '' : 's'} behind the shared copy on ${behind.remote}, so the newest work is not shown here yet. Run atris sync-checkout to catch up.`));
    console.log('');
  }
  const nowMs = Date.now();
  if (!Array.isArray(glance.activeItems) || !glance.activeItems.length) {
    glance.activeItems = (glance.activeTitles || []).map((title) => ({ title }));
  }

  // When the hourly autoland tick is alive it lands, salvages, and clears
  // finished branches and old agent copies itself, so boot must not hand the
  // owner that chore. Only a dead or missing heartbeat brings the counts and
  // `land --reap` back.
  let autolandAlive = false;
  try { autolandAlive = require('../lib/autoland').heartbeatIsLive(cwd); } catch { autolandAlive = false; }

  // landSummary is expensive (git board classification) - compute once per boot.
  let landInfo = null;
  if (!autolandAlive) {
    try { landInfo = require('../commands/land').landSummary(cwd); } catch (err) { landInfo = null; }
  }
  let worktrees = 0;
  let openProblems = 0;
  try {
    const { parseLessons } = require('../lib/memory-view');
    const resolved = path.resolve(cwd);
    const parent = path.dirname(resolved);
    const grandparent = path.dirname(parent);
    const worktreeDir = path.basename(grandparent) === '.agent-worktrees'
      ? parent
      : path.join(path.dirname(resolved), '.agent-worktrees', path.basename(resolved));
    if (!autolandAlive && fs.existsSync(worktreeDir)) {
      worktrees = fs.readdirSync(worktreeDir, { withFileTypes: true }).filter((entry) => entry.isDirectory()).length;
    }
    let lessonsText = '';
    try { lessonsText = fs.readFileSync(path.join(atrisDir, 'lessons.md'), 'utf8'); } catch { lessonsText = ''; }
    // Only fail lessons nobody has resolved. A `pass` lesson is knowledge
    // that worked; counting it guilt-trips the owner with a number no one
    // can drive to zero.
    openProblems = parseLessons(lessonsText)
      .filter((lesson) => lesson.status === 'fail' && !lesson.resolved && !/\[resolved[\]:]/i.test(lesson.text)).length;
  } catch {
    openProblems = 0;
  }
  const chores = [];
  if (landInfo && landInfo.branches > 0) {
    chores.push(`${landInfo.branches} finished piece${landInfo.branches === 1 ? ' of work is' : 's of work are'} not yet added to the main copy${landInfo.due > 0 ? ` (${landInfo.due} overdue)` : ''}`);
  }
  if (worktrees > 0) chores.push(`${worktrees} old working cop${worktrees === 1 ? 'y is' : 'ies are'} still on disk`);

  // One history read serves both the quality check and "what changed in the
  // last day". No git history (not a repo, git missing) stays silent.
  // Boot never waits on GitHub: a squash merge it has not asked about yet
  // reads as a person's until `atris improve revisions` asks and saves it.
  let revisions = null;
  let recent = null;
  try {
    revisions = require('../commands/improve').collectRevisionSignals(cwd, {
      days: 7,
      pullBranch: () => null,
      onCommits: (commits, arrival) => { recent = plainStatus.recentChanges(commits, nowMs, { arrival }); },
    });
    if (revisions && !Number.isFinite(revisions.fixed)) revisions.fixed = revisions.revised;
  } catch {
    revisions = null;
  }

  // The latest lesson brief, only when it has a real title and says it was
  // written today or yesterday. The file's own date (front matter, name or
  // title) decides; a fresh checkout stamps every file with today's time,
  // so the file time alone cannot tell new notes from old ones.
  let brief = null;
  if (latestBriefName && latestBriefTitle && latestBriefTitle !== path.basename(latestBriefName, '.md')) {
    try {
      const head = fs.readFileSync(path.join(atrisDir, 'wiki', 'briefs', latestBriefName), 'utf8').slice(0, 2000);
      const stamp = (head.match(/^(?:date|created|written):\s*['"]?(\d{4}-\d{2}-\d{2})/m) || [])[1]
        || (`${latestBriefName} ${latestBriefTitle}`.match(/(\d{4}-\d{2}-\d{2})/) || [])[1];
      const local = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
      const today = new Date(nowMs);
      const yesterday = new Date(nowMs - 24 * 60 * 60 * 1000);
      if (stamp && (stamp === local(today) || stamp === local(yesterday))) {
        brief = { title: latestBriefTitle, path: `atris/wiki/briefs/${latestBriefName}` };
      }
    } catch { brief = null; }
  }

  // The guide only speaks up when it needs work.
  let docs = '';
  try {
    const health = require('../commands/doc-health').computeDocHealth(cwd);
    const map = fs.readFileSync(path.join(atrisDir, 'MAP.md'), 'utf8');
    const starterMap = require('../lib/workspace-scaffold').isUnfinishedMap(map);
    if (health.ok && map.trim() && !starterMap && Math.round(health.overall.total) < 85) {
      const score = health.lookup_hops.score;
      const found = score === null ? ', and it has no sample questions to test it with yet (add them to atris/doc-health/questions.jsonl)' : `, and agents find the right file from it on the first try for ${score >= 1 ? 'every one' : `${Math.min(99, Math.round(score * 100))} percent`} of the test questions`;
      docs = `The project guide that agents read first needs work: it scores ${Math.round(health.overall.total)} out of 100${found}.`;
    }
  } catch {
    docs = '';
  }

  let lately = '';
  try {
    const line = require('../lib/cleanup-summary').latestCleanupLine(cwd);
    if (line) {
      lately = line.replace(/^[a-z][a-z -]{0,30}:\s*/i, '')
        .replace(/\blanded\b/gi, 'completed')
        .replace(/\bland on their own\b/gi, 'finish on their own')
        .replace(/\b([0-9]+) agent branch(es)? parked for you\b/g, (m, n, many) => `${n} ${many ? 'pieces' : 'piece'} of agent work set aside for you`)
        .replace(/\bput away\b/gi, 'cleared')
        .replace(/\bdone or long-idle items\b/gi, 'finished or long-idle jobs off the list');
      lately = lately.charAt(0).toLowerCase() + lately.slice(1);
    }
  } catch {
    lately = '';
  }

  let wikiGrown = false;
  try { wikiGrown = Boolean(require('../lib/wiki').wikiMetabolismNudge(cwd)); } catch { wikiGrown = false; }

  // Every new chat sees which tool and model does each job, and the values
  // that settle close calls (lib/values.js). Neither read ever stops boot.
  let team = '';
  let tools = '';
  try {
    const engineView = require('../commands/engine');
    const jobs = engineView.jobRosterView(cwd);
    team = require('../lib/team-lineup').bootTeamSentence(cwd, { jobs });
    const endsLine = engineView.bootExpiringLine(engineView.expiringWorkers(jobs));
    if (endsLine) tools = `${endsLine.replace(/;?\s*renew: atris engine roster confirm/, '').replace(/\.?$/, '.')} Renew it with atris engine roster confirm, or the job falls to its backup.`;
  } catch {
    team = '';
  }
  let values = '';
  try { values = plainStatus.valuesSentence(require('../lib/values').valuesForRoot(cwd)); } catch { values = ''; }

  const text = plainStatus.renderStatus({
    now: nowMs,
    glance,
    recent,
    revisions,
    openProblems,
    cleared: keptCount,
    lately,
    tidyChores: chores.length ? `Loose ends: ${chores.join(', and ')}.` : '',
    docs,
    wikiGrown,
    brief,
    diaryEntries: journalEntries,
    // Repeated impression: the horizon sentence renders verbatim every boot
    // so agents keep the target in mind (test/boot-impression.test.js).
    goal: endgameState.slug !== 'unset' ? (endgameState.horizon || endgameState.slug) : '',
    team,
    tools,
    values,
  });
  if (text) console.log(text);

  const hasNoTasks = glance.active === 0
    && glance.review === 0
    && glance.reviewCertified === 0;
  if (hasNoTasks) {
    const phrases = INTENTS
      .filter((intent) => intent.offer === 'boot_empty')
      .map((intent) => intent.say[0])
      .slice(0, 2);
    console.log('');
    const lead = glance.backlog > 0 ? 'To get going' : 'Nothing is on the list yet. To start';
    console.log(plainStatus.wrap(`${lead}, tell your agent what you want in your own words, like "${phrases[0]}" or "${phrases[1]}".`));
  }

  // The next command always carries a plain gloss in parentheses: a newcomer
  // should know what typing it will do before they type it.
  let next;
  if (glance.reviewCertified > 0) {
    next = 'atris task reviews  (approve the finished work)';
  } else if (landInfo && landInfo.due > 0) {
    next = 'atris land --reap  (put away the overdue work)';
  } else if (endgameState.slug !== 'unset') {
    next = 'atris autopilot  (keep working on the goal; it asks before it starts)';
  } else {
    next = 'atris plan  (plan the first tasks)';
  }
  console.log('');
  console.log(row('next', next));
  console.log('');
}

if (command === 'guide') {
  const code = require('../commands/guide').guideCommand(process.argv.slice(3));
  process.exit(typeof code === 'number' ? code : 0);
} else if (command === 'init') {
  // Help flag must short-circuit before initAtris() (which scaffolds files)
  // and before interactiveEntry (which loads workspace context).
  const initArgs = process.argv.slice(3);
  const { initAtris } = require('../commands/init');
  if (initArgs.includes('-h') || initArgs.includes('--help') || initArgs[0] === 'help') {
    initAtris();
    process.exit(0);
  }
  initAtris();
  // Flow directly into interactive prompt
  interactiveEntry()
    .then(() => exitAfterStdoutDrain(0))
    .catch((error) => {
      console.error(`✗ Error: ${error.message || error}`);
      process.exit(1);
    });
} else if (command === 'install' || command === 'workspace') {
  const { installCommand } = require('../commands/install');
  const code = installCommand(process.argv.slice(3), { verb: command });
  process.exit(typeof code === 'number' ? code : 0);
} else if (command === 'task') {
  // SQLite-backed task plane. ~/.atris/tasks.db, gitignored, per-workspace.
  Promise.resolve().then(() => require('../commands/task').run(process.argv.slice(3)))
    .then(() => exitAfterStdoutDrain(0))
    .catch((err) => { console.error(`\n✗ Error: ${err.message || err}`); process.exit(1); });
} else if (command === 'team') {
  Promise.resolve().then(() => require('../commands/team').teamCommand(process.argv.slice(3)))
    .then((code) => exitAfterStdoutDrain(code || 0))
    .catch((err) => { console.error(`\nerror: ${err.message || err}`); process.exit(1); });
} else if (command === 'campaign') {
  Promise.resolve().then(() => require('../commands/campaign').campaignCommand(process.argv.slice(3)))
    .then((code) => exitAfterStdoutDrain(code || 0))
    .catch((err) => { console.error(`\nerror: ${err.message || err}`); process.exit(1); });
} else if (command === 'who') {
  Promise.resolve().then(() => require('../commands/who').whoCommand(process.argv.slice(3)))
    .then((code) => exitAfterStdoutDrain(code || 0))
    .catch((err) => { console.error(`\nerror: ${err.message || err}`); process.exit(1); });
} else if (command === 'wish') {
  Promise.resolve().then(() => require('../commands/wish').wishCommand(process.argv.slice(3)))
    .then((code) => exitAfterStdoutDrain(code || 0))
    .catch((err) => { console.error(`\n✗ Error: ${err.message || err}`); process.exit(1); });
} else if (command === 'drill') {
  Promise.resolve().then(() => require('../commands/drill').drillCommand(process.argv.slice(3)))
    .then((code) => exitAfterStdoutDrain(code || 0))
    .catch((err) => { console.error(`\n✗ Error: ${err.message || err}`); process.exit(1); });
} else if (command === 'bench') {
  Promise.resolve().then(() => require('../commands/bench').benchCommand(process.argv.slice(3)))
    .then((code) => exitAfterStdoutDrain(code || 0))
    .catch((err) => { console.error(`\n✗ Error: ${err.message || err}`); process.exit(2); });
} else if (command === 'router') {
  const code = require('../commands/router').routerCommand(process.argv.slice(3));
  if (Number.isInteger(code) && code !== 0) process.exit(code);
} else if (command === 'decide') {
  // process.exit() can outrun a piped stdout: writes beyond the 64KB pipe
  // buffer are async, so large --json payloads truncate at 64KB multiples.
  // Queue an empty write and exit from its callback, it fires only after
  // every earlier buffered write has drained (BCK-1306).
  const exitAfterStdoutDrain = (code) => {
    if (process.stdout.writableLength === 0) process.exit(code);
    else process.stdout.write('', () => process.exit(code));
  };
  Promise.resolve().then(() => require('../commands/decide').decideCommand(process.argv.slice(3)))
    .then(() => exitAfterStdoutDrain(process.exitCode || 0))
    .catch((err) => { console.error(`\n✗ Error: ${err.message || err}`); exitAfterStdoutDrain(1); });
} else if (
  ['ask', 'approve', 'stop', 'ready', 'check'].includes(command)
  || (command === 'proof' && process.argv.slice(3).every((value) => String(value).startsWith('-')))
) {
  const humanCommands = require('../commands/human-missions');
  const handlers = {
    ask: humanCommands.askCommand,
    approve: humanCommands.approveCommand,
    stop: humanCommands.stopCommand,
    ready: humanCommands.readyCommand,
    // local rule-picked checks; `atris check <mission-id>` still reaches the cloud mission checks
    check: (args) => require('../commands/check').checkCommand(args),
    proof: humanCommands.proofCommand,
  };
  Promise.resolve().then(() => handlers[command](process.argv.slice(3)))
    .then((code) => exitWhenFlushed(Number.isInteger(code) ? code : (process.exitCode || 0)))
    .catch((err) => { console.error(`\nAtris could not finish that request: ${err.message || err}`); exitWhenFlushed(1); });
} else if (command === 'mission') {
  // process.exit() can outrun a piped stdout: writes beyond the 64KB pipe
  // buffer are async, so large --json payloads truncate at 64KB multiples.
  // Queue an empty write and exit from its callback, it fires only after
  // every earlier buffered write has drained (BCK-1306).
  const exitAfterStdoutDrain = (code) => {
    if (process.stdout.writableLength === 0) process.exit(code);
    else process.stdout.write('', () => process.exit(code));
  };
  Promise.resolve().then(() => require('../commands/mission').missionCommand(process.argv.slice(3)))
    .then(() => exitAfterStdoutDrain(process.exitCode || 0))
    .catch((err) => { console.error(`\n✗ Error: ${err.message || err}`); exitAfterStdoutDrain(1); });
} else if (command === 'recover') {
  Promise.resolve().then(() => require('../commands/recover').recoverCommand(process.argv.slice(3)))
    .then((code) => exitAfterStdoutDrain(code || 0))
    .catch((err) => { console.error(`\nerror: ${err.message || err}`); process.exit(1); });
} else if (command === 'agents') {
  // Glanceable view of every member's state: stuck, waiting on you, working, resting.
  const code = require('../commands/agents').agentsCommand(process.argv.slice(3));
  process.exit(code || 0);
} else if (command === 'pulse') {
  // Pulse: durable overnight self-improvement heartbeat (OS cron) for atris-cli.
  Promise.resolve().then(() => require('../commands/pulse').pulseCommand(process.argv.slice(3)))
    .then((res) => exitAfterStdoutDrain(res && res.ok === false ? 1 : 0))
    .catch((err) => { console.error(`\n✗ Error: ${err.message || err}`); process.exit(1); });
} else if (command === 'probe') {
  // Chat-lane probe (TRR-22): one real /atris2/turn over the full tool relay.
  Promise.resolve().then(() => require('../commands/probe').probeCommand(process.argv.slice(3)))
    .then((code) => exitAfterStdoutDrain(code || 0))
    .catch((err) => { console.error(`\n✗ Error: ${err.message || err}`); process.exit(1); });
} else if (command === 'heavy') {
  Promise.resolve().then(() => require('../commands/heavy').heavyCommand(process.argv.slice(3)))
    .then((code) => exitAfterStdoutDrain(code || 0))
    .catch((err) => { console.error(`\n✗ Error: ${err.message || err}`); process.exit(1); });
} else if (command === 'worktree') {
  Promise.resolve().then(() => require('../commands/worktree').worktreeCommand(process.argv.slice(3)))
    .then((code) => exitAfterStdoutDrain(code || 0))
    .catch((err) => { console.error(`\n✗ Error: ${err.message || err}`); process.exit(1); });
} else if (command === 'autoland') {
  Promise.resolve().then(() => require('../commands/autoland').autolandCommand(process.argv.slice(3)))
    .then((code) => exitAfterStdoutDrain(code || 0))
    .catch((err) => { console.error(`\n✗ Error: ${err.message || err}`); process.exit(1); });
} else if (command === 'land') {
  // landCommand can throw synchronously on empty repos; wrap so callers get a
  // one-line sentence instead of an uncaught stack from Promise.resolve(fn()).
  Promise.resolve()
    .then(() => require('../commands/land').landCommand(process.argv.slice(3)))
    .then((code) => exitAfterStdoutDrain(typeof code === 'number' ? code : 0))
    .catch((err) => {
      const msg = String(err && err.message || err || 'land could not run').split('\n')[0];
      console.log(msg);
      process.exit(2);
    });
} else if (command === 'caretaker') {
  Promise.resolve().then(() => require('../commands/caretaker').caretakerCommand(process.argv.slice(3)))
    .then((code) => exitAfterStdoutDrain(typeof code === 'number' ? code : 0))
    .catch((err) => { console.error(`\nerror: ${err.message || err}`); process.exit(1); });
} else if (command === 'close') {
  Promise.resolve().then(() => require('../commands/close').run(process.argv.slice(3)))
    .then((code) => exitAfterStdoutDrain(typeof code === 'number' ? code : 0))
    .catch((err) => { console.error(`\nerror: ${err.message || err}`); process.exit(1); });
} else if (command === 'goal' || command === 'wtf') {
  Promise.resolve().then(() => require('../commands/goal').run(process.argv.slice(3)))
    .then((code) => exitAfterStdoutDrain(typeof code === 'number' ? code : 0))
    .catch((err) => { console.error(`\nerror: ${err.message || err}`); process.exit(1); });
} else if (command === 'founder') {
  Promise.resolve().then(() => require('../commands/founder').founderCommand(process.argv.slice(3)))
    .then((code) => exitAfterStdoutDrain(typeof code === 'number' ? code : 0))
    .catch((err) => { console.error(`\nerror: ${err.message || err}`); process.exit(1); });
} else if (command === 'drive') {
  // Drive: one self-driving tick, mission doctor -> auto-fix safe findings -> count disengagements.
  Promise.resolve().then(() => require('../commands/drive').driveCommand(process.argv.slice(3)))
    .then((code) => exitAfterStdoutDrain(code || 0))
    .catch((err) => { console.error(`\n✗ Error: ${err.message || err}`); process.exit(1); });
} else if (command === 'rsi') {
  // RSI: read the Dream-RSI attempt ledger (trees, attempts, policy, dreams).
  Promise.resolve().then(() => require('../commands/rsi').run(process.argv.slice(3)))
    .then((code) => exitAfterStdoutDrain(typeof code === 'number' ? code : 0))
    .catch((err) => { console.error(`\n✗ Error: ${err.message || err}`); process.exit(1); });
} else if (command === 'orb') {
  Promise.resolve().then(() => require('../commands/orb').runOrb(process.argv.slice(3)))
    .then((code) => exitAfterStdoutDrain(typeof code === 'number' ? code : 0))
    .catch((err) => { console.error(`\nError: ${err.message || err}`); process.exit(1); });
} else if (command === 'radar' || command === 'ctop') {
  const radarArgs = command === 'ctop' ? ['--agents', ...process.argv.slice(3)] : process.argv.slice(3);
  Promise.resolve().then(() => require('../commands/radar').radarCommand(radarArgs))
    .then((code) => exitAfterStdoutDrain(code || 0))
    .catch((err) => { console.error(`\n✗ Error: ${err.message || err}`); process.exit(1); });
} else if (command === 'stream') {
  Promise.resolve().then(() => require('../commands/stream').streamCommand(process.argv.slice(3)))
    .then((code) => exitAfterStdoutDrain(code || 0))
    .catch((err) => { console.error(`\n✗ Error: ${err.message || err}`); process.exit(1); });
} else if (command === 'truth') {
  // Truth: one table rolling up mission state, tasks, feature proof receipts, and loop heartbeats.
  Promise.resolve().then(() => require('../commands/truth').truthCommand(process.argv.slice(3)))
    .then((code) => exitAfterStdoutDrain(typeof code === 'number' ? code : 0))
    .catch((err) => { console.error(`\n✗ Error: ${err.message || err}`); process.exit(1); });
} else if (command === 'codex-goal') {
  Promise.resolve().then(() => require('../commands/codex-goal').codexGoalCommand(process.argv.slice(3)))
    .then(() => exitAfterStdoutDrain(process.exitCode || 0))
    .catch((err) => { console.error(`\n✗ Error: ${err.message || err}`); process.exit(1); });
} else if (command === 'aeo') {
  // AEO: AI Engine Optimization, credit-metered citation drafting against the customer workspace.
  Promise.resolve().then(() => require('../commands/aeo').run(process.argv.slice(3)))
    .then(() => exitAfterStdoutDrain(0))
    .catch((err) => { console.error(`\n✗ Error: ${err.message || err}`); process.exit(1); });
} else if (command === 'design') {
  // Design: extract a site's design system, check brand adherence, search brands.
  Promise.resolve().then(() => require('../commands/design').run(process.argv.slice(3)))
    .then((code) => exitAfterStdoutDrain(typeof code === 'number' ? code : 0))
    .catch((err) => { console.error(String(err.message || err).replace(/\s+/g, ' ')); process.exit(1); });
} else if (command === 'mcp') {
  // MCP: stdio Model Context Protocol server exposing the design tools.
  if (process.argv[3] === '--help') {
    console.log('Usage: atris mcp\n\nLets an AI app on this computer use Atris: ask Sentinel how your folders are doing, run campaigns, check a design.\nThe app starts it, you do not.\n\n  Claude Code:  claude mcp add --scope user atris-local -- atris mcp\n  Codex:        codex mcp add atris-local -- atris mcp\n  other apps:   add a local (stdio) server with the command atris and the argument mcp');
  } else {
    const serverPath = require('path').join(__dirname, '..', 'mcp', 'atris-mcp', 'index.mjs');
    const child = require('child_process').spawn(process.execPath, [serverPath, ...process.argv.slice(3)], { stdio: 'inherit' });
    for (const signal of ['SIGTERM', 'SIGINT']) {
      process.on(signal, () => { try { child.kill(signal); } catch { /* child already gone */ } });
    }
    child.on('error', (err) => { console.error(`\n✗ Error: ${err.message || err}`); process.exit(1); });
    child.on('exit', (code) => process.exit(code == null ? 1 : code));
  }
} else if (command === 'improve') {
  // Improve: one paid RL tick via POST /api/improve (deducts credits), local autopilot fallback.
  Promise.resolve().then(() => require('../commands/improve').run(process.argv.slice(3)))
    .then((code) => exitAfterStdoutDrain(typeof code === 'number' ? code : 0))
    .catch((err) => { console.error(`\n✗ Error: ${err.message || err}`); process.exit(1); });
} else if (command === 'study') {
  // Study: on-demand learning feed ingest + local server + browser open.
  Promise.resolve().then(() => require('../commands/study').run(process.argv.slice(3)))
    .then((code) => exitAfterStdoutDrain(typeof code === 'number' ? code : 0))
    .catch((err) => { console.error(`\n✗ Error: ${err.message || err}`); process.exit(1); });
} else if (command === 'rainmaker') {
  {
    const gate = requireAccountBound(process.argv.slice(3));
    if (!gate.ok) process.exit(refuseAccountGlobal());
    const code = require('../commands/rainmaker').rainmakerCommand(gate.args);
    process.exit(typeof code === 'number' ? code : 0);
  }
} else if (command === 'avail') {
  {
    const availArgs = process.argv.slice(3);
    const gate = requireAccountBound(availArgs, {
      read: require('../commands/avail').isReadOnlyAvail(availArgs),
    });
    if (!gate.ok) process.exit(refuseAccountGlobal());
    Promise.resolve().then(() => require('../commands/avail').availCommand(gate.args))
      .then((code) => exitAfterStdoutDrain(typeof code === 'number' ? code : 0))
      .catch((err) => { console.error(`\n✗ Error: ${err.message || err}`); process.exit(1); });
  }
} else if (command === 'scoreboard') {
  Promise.resolve().then(() => require('../commands/scoreboard').scoreboardCommand(process.argv.slice(3)))
    .then((code) => exitAfterStdoutDrain(typeof code === 'number' ? code : 0))
    .catch((err) => { console.error(`\n✗ Error: ${err.message || err}`); process.exit(1); });
} else if (command === 'growth') {
  Promise.resolve().then(() => require('../commands/growth').growthCommand(process.argv.slice(3)))
    .then((code) => exitAfterStdoutDrain(typeof code === 'number' ? code : 0))
    .catch((err) => { console.error(`\n✗ Error: ${err.message || err}`); process.exit(1); });
} else if (command === 'popshare') {
  Promise.resolve().then(() => require('../commands/popshare').popshareCommand(process.argv.slice(3)))
    .then((code) => exitAfterStdoutDrain(typeof code === 'number' ? code : 0))
    .catch((err) => { console.error(`\n✗ Error: ${err.message || err}`); process.exit(1); });
} else if (command === 'scorecard') {
  Promise.resolve().then(() => require('../commands/scorecard').scorecardCommand(process.argv.slice(3)))
    .then((code) => exitAfterStdoutDrain(typeof code === 'number' ? code : 0))
    .catch((err) => { console.error(`\n✗ Error: ${err.message || err}`); process.exit(1); });
} else if (command === 'rating') {
  Promise.resolve().then(() => require('../commands/rating').ratingCommand(process.argv.slice(3)))
    .then((code) => exitAfterStdoutDrain(typeof code === 'number' ? code : 0))
    .catch((err) => { console.error(`\n✗ Error: ${err.message || err}`); process.exit(1); });
} else if (command === 'meet') {
  Promise.resolve().then(() => require('../commands/meet').meetCommand(process.argv.slice(3)))
    .then((code) => exitAfterStdoutDrain(typeof code === 'number' ? code : 0))
    .catch((err) => { console.error(`\n✗ Error: ${err.message || err}`); process.exit(1); });
} else if (command === 'brain') {
  Promise.resolve()
    .then(() => require('../commands/brain').brainCommand(process.argv.slice(3)))
    .then((code) => exitAfterStdoutDrain(typeof code === 'number' ? code : 0))
    .catch((err) => {
      const message = err.message || String(err);
      if (process.argv.slice(3).includes('--json')) {
        console.log(JSON.stringify({ ok: false, error: message }, null, 2));
      } else {
        console.error(message);
      }
      process.exit(1);
    });
} else if (command === 'agent' && process.argv[3] === 'signin') {
  // An agent signs in with its own private key; no owner login, no --account gate.
  Promise.resolve().then(() => require('../commands/agent-signin').agentSigninCommand(process.argv.slice(4)))
    .then((code) => exitAfterStdoutDrain(code || 0))
    .catch((err) => { console.error(`\nerror: ${err.message || err}`); process.exit(1); });
} else if (command === 'agent' && process.argv[3] === 'always-on') {
  // Timed check-ins name one agent and the server checks ownership, so no --account gate.
  Promise.resolve().then(() => require('../commands/agent-always-on').agentAlwaysOnCommand(process.argv.slice(4)))
    .then((code) => exitAfterStdoutDrain(code || 0))
    .catch((err) => { console.error(`\nerror: ${err.message || err}`); process.exit(1); });
} else if (command === 'agent' && require('../commands/agent-home').isHomeCommand(process.argv.slice(3))) {
  // pull/push/snapshot/publish/unpublish/spawn --budget name one agent (by id, saved name, or the
  // pulled folder), and the server checks ownership, so no --account gate.
  Promise.resolve().then(() => require('../commands/agent-home').agentHomeCommand(process.argv.slice(3)))
    .then((code) => exitAfterStdoutDrain(code || 0))
    .catch((err) => { console.error(`\nerror: ${err.message || err}`); process.exit(1); });
} else if (command === 'agent') {
  {
    const gate = requireAccountBound(process.argv.slice(3));
    if (!gate.ok) process.exit(refuseAccountGlobal());
    // Re-slice argv so agentAtris sees args without --account.
    process.argv = [process.argv[0], process.argv[1], 'agent', ...gate.args];
    agentAtris().then(() => process.exit(0)).catch((err) => { console.error(`\n✗ Error: ${err.message || err}`); process.exit(1); });
  }
} else if (command === 'log') {
  const logArgs = process.argv.slice(3);
  const subcommand = logArgs[0];
  if (subcommand === 'sync') {
    require('../commands/log-sync').logSyncAtris()
      .then(() => exitAfterStdoutDrain(0))
      .catch((error) => {
        console.error(`✗ Log sync failed: ${error.message || error}`);
        process.exit(1);
      });
  } else if (subcommand === '--help' || subcommand === '-h' || subcommand === 'help') {
    console.log('Usage: atris log ["note"] [--json] | --repl | sync | help');
    console.log('');
    console.log('  atris log "an idea"      Append a note to today\'s ## Inbox');
    console.log('  atris log text           One word still lands in Inbox. No live business required');
    console.log('  atris log "an idea" --json');
    console.log('  atris log --repl         Open today\'s journal REPL');
    console.log('  atris log                Open the REPL (needs a terminal)');
    console.log('  atris log sync           Sync the local journal to cloud');
    console.log('  atris wish "..."         Headless inbox write; add --json --no-mission for agents');
    process.exit(0);
  } else {
    require('../commands/log').logAtris();
  }
} else if (command === 'logs') {
  const logsArgs = process.argv.slice(3);
  if (logsArgs.includes('--help') || logsArgs.includes('-h') || logsArgs[0] === 'help') {
    console.log('Usage: atris logs [--date YYYY-MM-DD] [--json]');
    console.log('');
    console.log('  atris logs               Show today\'s journal entries, completed receipts, and inbox in one view');
    console.log('  atris logs --date <day>  Show the digest for a specific day');
    console.log('  atris logs --json        Emit the digest as JSON');
    process.exit(0);
  }
  try {
    require('../commands/log').logsDigest(logsArgs);
    process.exit(0);
  } catch (error) {
    console.error(error.message || String(error));
    process.exit(1);
  }
} else if (command === '99') {
  Promise.resolve(require('../commands/ninety-nine').ninetyNineAtris(process.argv.slice(3)))
    .then((code) => exitAfterStdoutDrain(code));
} else if (command === 'now') {
  const args = process.argv.slice(3);
  const nowCode = require('../commands/now').nowAtris(args);
  process.exit(Number.isInteger(nowCode) ? nowCode : 0);
} else if (command === 'recap') {
  const recapCode = require('../commands/recap').recapAtris(process.argv.slice(3));
  if (Number.isInteger(recapCode)) process.exit(recapCode);
} else if (command === 'later') {
  const laterCode = require('../commands/later').laterAtris(process.argv.slice(3));
  process.exit(Number.isInteger(laterCode) ? laterCode : 0);
} else if (command === 'idea') {
  Promise.resolve(require('../commands/idea').ideaAtris(process.argv.slice(3))).then((ideaCode) => {
    process.exit(Number.isInteger(ideaCode) ? ideaCode : 0);
  }, (error) => {
    console.error(`atris idea: ${error && error.message || error}`);
    process.exit(1);
  });
} else if (command === 'done') {
  const doneCode = require('../commands/done').doneAtris(process.argv.slice(3));
  process.exit(Number.isInteger(doneCode) ? doneCode : 0);
} else if (command === 'activate') {
  const args = process.argv.slice(3);
  if (args.includes('--help') || args.includes('-h') || args[0] === 'help') {
    showActivateHelp();
    process.exit(0);
  }
  require('../commands/activate').activateAtris();
} else if (command === 'watch') {
  require('../commands/watch').watchAtris();
} else if (command === 'sync-checkout') {
  const code = require('../commands/sync-checkout').syncCheckoutCommand(process.argv.slice(3));
  process.exit(code);
} else if (command === 'zen') {
  const code = require('../commands/zen').zenCommand(process.argv.slice(3));
  process.exit(code);
} else if (command === 'update' || command === 'sync') {
  const args = process.argv.slice(3);
  const firstSyncArg = process.argv[3];
  const isBusinessSync = command === 'sync'
    && (
      fs.existsSync(path.join(process.cwd(), '.atris', 'business.json'))
      || isBusinessSyncSafetyCommand
      || (firstSyncArg && !firstSyncArg.startsWith('-'))
    )
    && firstSyncArg !== 'all';
  if ((args.includes('--help') || args.includes('-h') || args[0] === 'help') && !isBusinessSync) {
    showUpdateHelp(command);
    process.exit(0);
  }
  if (command === 'update' && args.includes('--self')) {
    const { updateSelf } = require('../commands/update');
    const result = updateSelf({ packageRoot: path.join(__dirname, '..'), dryRun: dryRunRequested });
    process.exit(result.ok ? 0 : 1);
  }
  if (isBusinessSync) {
    Promise.resolve().then(() => require('../commands/business-sync').businessSync(process.argv.slice(3)))
      .then(() => exitAfterStdoutDrain(0))
      .catch((err) => { console.error(`\n✗ Error: ${err.message || err}`); process.exit(1); });
  } else if (process.argv.includes('--all')) {
    const dryRun = process.argv.includes('--dry-run');
    const yes = process.argv.includes('--yes') || process.argv.includes('-y');
    const force = process.argv.includes('--force') || yes;
    Promise.resolve().then(() => require('../commands/sync').syncAtrisAll({ dryRun, force, yes }))
      .then(() => exitAfterStdoutDrain(0))
      .catch((err) => { console.error(`\n✗ Error: ${err.message || err}`); process.exit(1); });
  } else {
    require('../commands/sync').syncAtris({
      preserveCustomClaudeStart: command === 'update',
      dryRun: args.includes('--dry-run'),
      yes: args.includes('--yes') || args.includes('-y'),
      force: args.includes('--force'),
    });
  }
} else if (command === 'upgrade') {
  const args = process.argv.slice(3);
  if (args.includes('--help') || args.includes('-h') || args[0] === 'help') {
    showUpgradeHelp();
    process.exit(0);
  }
  if (dryRunRequested) {
    console.log('would check npm, install any newer version and refresh the project guide.');
    process.exit(0);
  }
  upgradeAtris().then((ok) => process.exit(ok ? 0 : 1)).catch((err) => { console.error(`\n✗ Error: ${err.message || err}`); process.exit(1); });
} else if (command === 'chat' && (process.argv[3] === '--personal' || process.argv[3] === '-p')) {
  require('../commands/ask').askAtris(process.argv.slice(4))
    .then(() => exitAfterStdoutDrain(0))
    .catch((error) => {
      console.error(`✗ Ask failed: ${error.message || error}`);
      process.exit(1);
    });
} else if (command === 'chat') {
  if (process.argv[3] === 'scan') {
    try {
      require('../commands/chat-scan').chatScanCommand(process.argv.slice(4));
      process.exit(0);
    } catch (error) {
      console.error(`✗ Chat scan failed: ${error.message || error}`);
      process.exit(1);
    }
  }
  const saving = process.argv[3] === 'save';
  (saving ? require('../commands/chat-save').chatSaveCommand(process.argv.slice(4)) : chatAtris())
    .then((code) => exitAfterStdoutDrain(saving ? code : 0))
    .catch((error) => {
      console.error(`✗ Chat ${saving ? 'save ' : ''}failed: ${error.message || error}`);
      process.exit(1);
    });
} else if (command === 'fast' || command === 'ax') {
  atrisFastChat()
    .then(() => exitAfterStdoutDrain(0))
    .catch((error) => {
      console.error(`✗ Fast chat failed: ${error.message || error}`);
      process.exit(1);
    });
} else if (command === 'console') {
  consoleCmd();
} else if (command === 'serve') {
  // Start the local AI Computer bridge, make this directory addressable
  // by cloud agents via the Atris API
  const serveArgs = process.argv.slice(3);
  if (serveArgs.includes('--help') || serveArgs.includes('-h') || serveArgs[0] === 'help') {
    showServeHelp();
    process.exit(0);
  }
  const { refuseHeadlessUnless } = require('../lib/noninteractive');
  if (refuseHeadlessUnless(serveArgs, {
    allowYes: false,
    allowOnce: true,
    usage: 'Usage: atris serve [--agent <id>] [--allow-bash] [--once <op_id>]\nHeadless serve needs --once <op_id>.',
  })) {
    process.exit(2);
  }
  const serveOptions = {};
  for (let i = 0; i < serveArgs.length; i++) {
    if (serveArgs[i] === '--agent' && serveArgs[i + 1]) {
      serveOptions.agent = serveArgs[i + 1];
      i++;
    } else if (serveArgs[i] === '--allow-bash') {
      serveOptions.allowBash = true;
    } else if (serveArgs[i] === '--once' && serveArgs[i + 1]) {
      serveOptions.once = serveArgs[i + 1];
      i++;
    }
  }
  require('../commands/serve').serveAtris(serveOptions)
    .catch((err) => {
      console.error(`✗ atris serve failed: ${err.message}`);
      process.exit(1);
    });
} else if (command === 'version') {
  require('../commands/version').showVersion(process.argv.slice(3));
} else if (command === 'login') {
  const args = process.argv.slice(3);
  if (args.includes('--help') || args.includes('-h') || args[0] === 'help') {
    showAuthHelp('login');
    process.exit(0);
  }
  require('../commands/auth').loginAtris();
} else if (command === 'logout') {
  const args = process.argv.slice(3);
  if (args.includes('--help') || args.includes('-h') || args[0] === 'help') {
    showAuthHelp('logout');
    process.exit(0);
  }
  require('../commands/auth').logoutAtris();
} else if (command === 'whoami') {
  const args = process.argv.slice(3);
  if (args.includes('--help') || args.includes('-h') || args[0] === 'help') {
    showAuthHelp('whoami');
    process.exit(0);
  }
  require('../commands/auth').whoamiAtris();
} else if (command === 'switch') {
  const args = process.argv.slice(3);
  if (args.includes('--help') || args.includes('-h') || args[0] === 'help') {
    showAuthHelp('switch');
    process.exit(0);
  }
  require('../commands/auth').switchAccount();
} else if (command === 'use') {
  const args = process.argv.slice(3);
  if (args.includes('--help') || args.includes('-h') || args[0] === 'help') {
    showAuthHelp('use');
    process.exit(0);
  }
  require('../commands/auth').useAccount();
} else if (command === 'accounts') {
  const args = process.argv.slice(3);
  if (args.includes('--help') || args.includes('-h') || args[0] === 'help') {
    showAuthHelp('accounts');
    process.exit(0);
  }
  require('../commands/auth').accountsCmd(args);
} else if (command === 'memory') {
  Promise.resolve().then(() => require('../commands/memory').memoryCommand(process.argv.slice(3)))
    .then((code) => exitAfterStdoutDrain(typeof code === 'number' ? code : 0))
    .catch((err) => { console.error(String(err.message || err).replace(/\s+/g, ' ')); process.exit(1); });
} else if (command === 'nexus') {
  Promise.resolve().then(() => require('../commands/nexus').nexusCommand(process.argv.slice(3)))
    .then((code) => exitAfterStdoutDrain(typeof code === 'number' ? code : 0))
    .catch((err) => { console.error(String(err.message || err).replace(/\s+/g, ' ')); process.exit(1); });
} else if (command === 'film') {
  Promise.resolve().then(() => require('../commands/film').filmCommand(process.argv.slice(3)))
    .then((code) => exitAfterStdoutDrain(typeof code === 'number' ? code : 0))
    .catch((err) => { console.error(String(err.message || err).replace(/\s+/g, ' ')); process.exit(1); });
} else if (command === 'timestone') {
  // Compare the paths of a hard decision; v1 runs the engine in the local Atris backend.
  Promise.resolve().then(() => require('../commands/timestone').timestoneCommand(process.argv.slice(3)))
    .then((code) => exitAfterStdoutDrain(typeof code === 'number' ? code : 0))
    .catch((err) => { console.error(String(err.message || err).replace(/\s+/g, ' ')); process.exit(1); });
} else if (command === 'balance') {
  Promise.resolve().then(() => require('../commands/balance').balanceCommand(process.argv.slice(3)))
    .then((code) => exitAfterStdoutDrain(typeof code === 'number' ? code : 0))
    .catch((err) => { console.error(String(err.message || err).replace(/\s+/g, ' ')); process.exit(1); });
} else if (command === 'environments') {
  Promise.resolve().then(() => require('../commands/environments').environmentsCommand(process.argv.slice(3)))
    .then((code) => { process.exitCode = code; })
    .catch((err) => { console.error(err.message); process.exitCode = 1; });
} else if (command === 'network') {
  Promise.resolve().then(() => require('../commands/network').networkCommand(process.argv.slice(3)))
    .then((code) => { process.exitCode = code; })
    .catch((err) => { console.error(err.message); process.exitCode = 1; });
} else if (command === 'sandbox') {
  Promise.resolve().then(() => require('../commands/sandbox').sandboxCommand(process.argv.slice(3)))
    .then((code) => { process.exitCode = code; })
    .catch((err) => { console.error(err.message); process.exitCode = 1; });
} else if (command === 'town') {
  // Play the town from a terminal: look, go, map, who, night, grow, streets.
  Promise.resolve().then(() => require('../commands/town').townCommand(process.argv.slice(3)))
    .then((code) => exitAfterStdoutDrain(typeof code === 'number' ? code : 0))
    .catch((err) => { console.error(String(err.message || err).replace(/\s+/g, ' ')); process.exit(1); });
} else if (command === 'spend') {
  // Spend guard: stops an unattended Claude run that could bill, never swaps its model (2026-10-28).
  const code = require('../commands/spend').spendCommand(process.argv.slice(3));
  exitAfterStdoutDrain(typeof code === 'number' ? code : 0);
} else if (command === 'usage') {
  Promise.resolve().then(() => require('../commands/usage').usageCommand(process.argv.slice(3)))
    .then((code) => exitAfterStdoutDrain(typeof code === 'number' ? code : 0))
    .catch((err) => { console.error(String(err.message || err).replace(/\s+/g, ' ')); process.exit(1); });
} else if (command === 'agent-client') {
  // Owner side of agent self-login: create, list, revoke, rotate agent clients.
  Promise.resolve().then(() => require('../commands/agent-client').agentClientCommand(process.argv.slice(3)))
    .then((code) => exitAfterStdoutDrain(typeof code === 'number' ? code : 0))
    .catch((err) => { console.error(require('../utils/agent-client').scrub(err && err.message, [])); process.exit(1); });
} else if (command === 'api-key') {
  Promise.resolve().then(() => require('../commands/api-key').apiKeyCommand(process.argv.slice(3)))
    .then((code) => exitAfterStdoutDrain(typeof code === 'number' ? code : 0))
    .catch((err) => { console.error(String(err.message || err).replace(/\s+/g, ' ')); process.exit(1); });
} else if (command === 'topup') {
  Promise.resolve().then(() => require('../commands/topup').topupCommand(process.argv.slice(3)))
    .then((code) => exitAfterStdoutDrain(typeof code === 'number' ? code : 0))
    .catch((err) => { console.error(String(err.message || err).replace(/\s+/g, ' ')); process.exit(1); });
} else if (command === 'buy') {
  // Buy: quote, then hand the person the approval step. Never charges.
  Promise.resolve().then(() => require('../commands/buy').buyCommand(process.argv.slice(3)))
    .then((code) => exitAfterStdoutDrain(typeof code === 'number' ? code : 0))
    .catch((err) => { console.error(String(err.message || err).replace(/\s+/g, ' ')); process.exit(1); });
} else if (command === 'hire') {
  // One-call hire: member + inbox + allowance + overnight loop (POST /business/{id}/hire).
  Promise.resolve().then(() => require('../commands/hire').hireCommand(process.argv.slice(3)))
    .then((code) => exitAfterStdoutDrain(typeof code === 'number' ? code : 0))
    .catch((err) => { console.error(String(err.message || err).replace(/\s+/g, ' ')); process.exit(1); });
} else if (command === 'hires') {
  Promise.resolve().then(() => require('../commands/hire').hiresCommand(process.argv.slice(3)))
    .then((code) => exitAfterStdoutDrain(typeof code === 'number' ? code : 0))
    .catch((err) => { console.error(String(err.message || err).replace(/\s+/g, ' ')); process.exit(1); });
} else if (command === 'mail') {
  // Agent inboxes (@atrismail.com), not Gmail. Send asks first unless --yes.
  Promise.resolve().then(() => require('../commands/mail').mailCommand(process.argv.slice(3)))
    .then((code) => exitAfterStdoutDrain(typeof code === 'number' ? code : 0))
    .catch((err) => { console.error(String(err.message || err).replace(/\s+/g, ' ')); process.exit(1); });
} else if (command === 'channel') {
  // The team's shared channels on the hosted server: read, post, claim, report by name.
  Promise.resolve().then(() => require('../commands/channel').channelCommand(process.argv.slice(3)))
    .then((code) => exitAfterStdoutDrain(typeof code === 'number' ? code : 0))
    .catch((err) => { console.error(String(err.message || err).replace(/\s+/g, ' ')); process.exit(1); });
} else if (command === 'tell') {
  // One note or task to one team member, with a receipt: saved, delivered, wakes, check.
  Promise.resolve().then(() => require('../commands/tell').tellCommand(process.argv.slice(3)))
    .then((code) => exitAfterStdoutDrain(typeof code === 'number' ? code : 0))
    .catch((err) => { console.error(String(err.message || err).replace(/\s+/g, ' ')); process.exit(1); });
} else if (command === 'listen') {
  // A team member's inbox on the team board. Exits 0 new, 1 nothing new, 2 error.
  Promise.resolve().then(() => require('../commands/listen').listenCommand(process.argv.slice(3)))
    .then((code) => exitAfterStdoutDrain(typeof code === 'number' ? code : 0))
    .catch((err) => { console.error(String(err.message || err).replace(/\s+/g, ' ')); process.exit(2); });
} else if (command === 'transactions') {
  Promise.resolve().then(() => require('../commands/transactions').transactionsCommand(process.argv.slice(3)))
    .then((code) => exitAfterStdoutDrain(typeof code === 'number' ? code : 0))
    .catch((err) => { console.error(String(err.message || err).replace(/\s+/g, ' ')); process.exit(1); });
} else if (command === '_resolve') {
  // Hidden: resolve a profile name query → print exact profile name
  require('../commands/auth').resolveProfile();
} else if (command === '_profile-email') {
  // Hidden: print email for a profile name
  require('../commands/auth').profileEmail();
} else if (command === '_activate') {
  // Hidden: copy profile to credentials.json (global switch, legacy)
  require('../commands/auth').activateGlobal();
} else if (command === '_switch-session') {
  // Hidden: per-terminal switch, writes session file so each tab keeps its own account
  require('../commands/auth').switchSession();
} else if (command === 'shell-init') {
  require('../commands/auth').shellInit();
} else if (command === 'visualize') {
  require('../commands/visualize').visualizeAtris(process.argv.slice(3))
    .then(() => exitAfterStdoutDrain(0))
    .catch((err) => { console.error(`\n✗ Error: ${err.message || err}`); process.exit(1); });
} else if (command === 'youtube') {
  require('../commands/youtube').youtubeCommand(process.argv.slice(3))
    .then(() => exitWhenFlushed(0))
    .catch((err) => { console.error(`\n✗ Error: ${err.message || err}`); exitWhenFlushed(1); });
} else if (command === 'x-search') {
  require('../commands/x-search').xSearchCommand(process.argv.slice(3))
    .then((code) => exitWhenFlushed(Number.isInteger(code) ? code : 0))
    .catch((err) => { console.error(`\n✗ Error: ${err.message || err}`); exitWhenFlushed(1); });
} else if (command === 'run') {
  const args = process.argv.slice(3);
  if (args[0] === 'logs') {
    // Subcommand: atris run logs [--tail N] [--cat FILE] [--json]
    const { listRunLogs } = require('../commands/run');
    const logsArgs = args.slice(1);
    if (logsArgs.includes('--help') || logsArgs.includes('-h')) {
      console.log('');
      console.log('Usage: atris run logs [options]');
      console.log('');
      console.log('List and read glass run logs from atris/logs/runs/.');
      console.log('');
      console.log('Options:');
      console.log('  --tail N      Show last N lines of each log (default: 5)');
      console.log('  --cat FILE    Print full contents of a specific log file');
      console.log('  --json        Output machine-readable JSON');
      console.log('  --help        Show this help');
      console.log('');
      process.exit(0);
    }
    listRunLogs(logsArgs);
    process.exit(0);
  }
  if (args[0] === 'prune-logs') {
    // Subcommand: atris run prune-logs [--keep N] [--dry-run]
    const { pruneRunLogs } = require('../commands/run');
    const pruneArgs = args.slice(1);
    if (pruneArgs.includes('--help') || pruneArgs.includes('-h')) {
      console.log('');
      console.log('Usage: atris run prune-logs [options]');
      console.log('');
      console.log('Prune old run logs, keeping only the most recent N files.');
      console.log('');
      console.log('Options:');
      console.log('  --keep N      Number of recent logs to keep (default: 50)');
      console.log('  --dry-run     Show what would be deleted without deleting');
      console.log('  --help        Show this help');
      console.log('');
      process.exit(0);
    }
    pruneRunLogs(pruneArgs);
    process.exit(0);
  }
  if (args[0] === 'search') {
    // Subcommand: atris run search <keyword> [--phase P] [--limit N]
    const { searchRunLogs } = require('../commands/run');
    const searchArgs = args.slice(1);
    if (searchArgs.includes('--help') || searchArgs.includes('-h') || searchArgs.length === 0) {
      console.log('');
      console.log('Usage: atris run search <keyword> [options]');
      console.log('');
      console.log('Search phase reasoning across all run logs.');
      console.log('');
      console.log('Options:');
      console.log('  --phase P     Limit search to a phase (plan, do, review, error)');
      console.log('  --limit N     Max results to show (default: 20)');
      console.log('  --help        Show this help');
      console.log('');
      process.exit(0);
    }
    searchRunLogs(searchArgs);
    process.exit(0);
  }
  if (args[0] === 'stats' && !args.includes('--help')) {
    // Subcommand: atris run stats
    const { statsRunLogs } = require('../commands/run');
    statsRunLogs();
    process.exit(0);
  }
  if (args[0] === 'export') {
    // Subcommand: atris run export [--out FILE]
    const { exportRunLogs } = require('../commands/run');
    const exportArgs = args.slice(1);
    if (exportArgs.includes('--help') || exportArgs.includes('-h')) {
      console.log('');
      console.log('Usage: atris run export [options]');
      console.log('');
      console.log('Export all run logs as a JSON bundle for backup or transfer.');
      console.log('');
      console.log('Options:');
      console.log('  --out FILE    Write to a specific file (default: atris/logs/runs/export.json)');
      console.log('  --help        Show this help');
      console.log('');
      process.exit(0);
    }
    exportRunLogs(exportArgs);
    process.exit(0);
  }
  if (args[0] === 'diff') {
    // Subcommand: atris run diff <file1> <file2>
    const { diffRunLogs } = require('../commands/run');
    const diffArgs = args.slice(1);
    if (diffArgs.includes('--help') || diffArgs.includes('-h') || diffArgs.length === 0) {
      console.log('');
      console.log('Usage: atris run diff <file1> <file2>');
      console.log('');
      console.log('Compare two run logs side by side, showing phase-level differences.');
      console.log('');
      console.log('Options:');
      console.log('  --help        Show this help');
      console.log('');
      process.exit(0);
    }
    diffRunLogs(diffArgs);
    process.exit(0);
  }
  if (args.includes('--help') || args.includes('-h') || args[0] === 'help') {
    console.log('');
    console.log('Usage: atris run ["objective"] [options]');
    console.log('');
    console.log('One bounded mission pursuit: start a mission from the objective');
    console.log('(or resume the most logical runnable mission), tick it through the');
    console.log('mission runtime, complete on pass, then exit.');
    console.log('For an ongoing loop, use: atris autopilot');
    console.log('');
    console.log('Options:');
    console.log('  --owner NAME      Mission owner (default: mission-lead)');
    console.log('  --engine NAME     Coding tool for this run, such as claude or codex');
    console.log('  --minutes N | --hours N   Time budget for the pursuit');
    console.log('  --max-ticks N     Override the tick budget');
    console.log('  --max-wall N      Override the wall clock in seconds');
    console.log('  --cadence C       Mission cadence (e.g. 15m)');
    console.log('  --no-complete     Skip auto-complete after a passing run');
    console.log('  --legacy          Old plan→do→review loop (claude -p cycles)');
    console.log('');
    console.log('Legacy options (with --legacy):');
    console.log('  --cycles=N --once --verbose --dry-run --timeout=N --no-push');
    console.log('  --runner-bin PATH / --runner-template CMD / --runner-model MODEL');
    console.log(`  --runner-profile NAME   Runner profile for this run (one of: ${require('../lib/runner-command').RUNNER_PROFILE_NAMES.join(', ')})`);
    console.log('');
    console.log('Subcommands:');
    console.log('  atris run logs [--tail N] [--cat FILE] [--json]  Browse glass run logs');
    console.log('  atris run prune-logs [--keep N] [--dry-run]      Prune old run logs');
    console.log('  atris run search <keyword> [--phase P] [--limit N]  Search run logs');
    console.log('  atris run stats                                  Show run log stats');
    console.log('  atris run export [--out FILE]                    Export logs as JSON');
    console.log('  atris run diff <file1> <file2>                   Compare two run logs');
    console.log('');
    process.exit(0);
  }

  const { isUnboundScratchFolder } = require('../lib/scratch-root');
  const { runObjective, runMissionFront } = require('../commands/run-front');
  const runTalkOnly = !runObjective(args) && !hasYesFlag(args) && !args.includes('--legacy');
  // Flag validation always runs. The engine-registry seed is what mints
  // .atris/state/engines.json, so first-talk and unbound scratch skip only that.
  applyRunnerFlags(args, {
    seed: !runTalkOnly && !isUnboundScratchFolder(process.cwd()),
  });

  if (args.includes('--legacy')) {
    const legacyArgs = args.filter(a => a !== '--legacy');
    const verbose = legacyArgs.includes('--verbose') || legacyArgs.includes('-v');
    const dryRun = legacyArgs.includes('--dry-run');
    const once = legacyArgs.includes('--once');
    const push = !legacyArgs.includes('--no-push');
    const cyclesArg = legacyArgs.find(a => a.startsWith('--cycles='));
    const maxCycles = cyclesArg ? parseInt(cyclesArg.split('=')[1]) : 5;
    const timeoutArg = legacyArgs.find(a => a.startsWith('--timeout='));
    const timeout = timeoutArg ? parseInt(timeoutArg.split('=')[1]) * 1000 : undefined;

    require('../commands/run').runAtris({ maxCycles, verbose, dryRun, once, push, timeout })
      .then((result) => exitAfterStdoutDrain(result && result.ok === false ? 1 : 0))
      .catch((error) => {
        console.error(`\u2717 Run failed: ${error.message || error}`);
        process.exit(1);
      });
  } else {
    runMissionFront(args)
      .then((code) => exitAfterStdoutDrain(code || 0))
      .catch((error) => {
        console.error(`\u2717 Run failed: ${error.message || error}`);
        process.exit(1);
      });
  }
} else if (command === 'launchpad') {
  const code = require('../commands/launchpad').launchpadCommand(process.argv.slice(3));
  process.exit(code);
} else if (command === 'autopilot') {
  const args = process.argv.slice(3);
  const { isUnboundScratchFolder, refuseUnboundScratch } = require('../lib/scratch-root');
  const { resolveWorkspaceRoot } = require('../lib/mission-root');
  const autopilotRoot = resolveWorkspaceRoot(process.cwd());
  const autopilotHelp = argsWantHelp(args) || args[0] === 'help';
  const autopilotControl = args[0] === 'stop' || args[0] === 'status';
  const autopilotJsonPlan = args.includes('--json') && !args.includes('--yes') && !args.includes('-y');
  const autopilotTalkOnly = !hasYesFlag(args) && !args.includes('--auto') && !args.includes('--legacy');
  // applyRunnerFlags seeds .atris/state/engines.json. Help, stop/status, JSON
  // plan, and an unbound scratch talk must not mint a room. --yes is not an unlock.
  if (!autopilotHelp && !autopilotControl && !autopilotJsonPlan && !autopilotTalkOnly && isUnboundScratchFolder(autopilotRoot)) {
    process.exit(refuseUnboundScratch());
  }
  if (!autopilotHelp) {
    applyRunnerFlags(args, { seed: !isUnboundScratchFolder(autopilotRoot) });
  }

  if (args.includes('--legacy')) {
    const legacyArgs = args.filter(a => a !== '--legacy');
    if (legacyArgs.includes('--help') || legacyArgs.includes('-h') || legacyArgs[0] === 'help') {
      showAutopilotHelp();
      process.exit(0);
    }

    // Parse options
    const verbose = legacyArgs.includes('--verbose') || legacyArgs.includes('-v');
    const dryRun = legacyArgs.includes('--dry-run');
    const auto = legacyArgs.includes('--auto');
    const maxIterationsArg = legacyArgs.find(a => a.startsWith('--iterations='));
    const maxIterations = maxIterationsArg ? parseInt(maxIterationsArg.split('=')[1]) : undefined;
    const durationArg = legacyArgs.find(a => a.startsWith('--duration='));
    const duration = durationArg ? durationArg.split('=')[1] : null;

    // Get description (non-flag args)
    const description = legacyArgs.filter((a, i) => !a.startsWith('-') && !isOptionValue(legacyArgs, i, RUNNER_FLAG_NAMES)).join(' ').trim() || null;

    const options = {
      ...(maxIterations !== undefined && { maxIterations }),
      verbose,
      dryRun,
      auto,
      duration
    };

    require('../commands/autopilot').autopilotAtris(description, options)
      .then(() => exitAfterStdoutDrain(0))
      .catch((error) => {
        console.error(`✗ Autopilot failed: ${error.message || error}`);
        process.exit(1);
      });
  } else {
    Promise.resolve().then(() => require('../commands/autopilot-front').autopilotFront(args))
      .then((code) => exitAfterStdoutDrain(code || 0))
      .catch((error) => {
        console.error(`✗ Autopilot failed: ${error.message || error}`);
        process.exit(1);
      });
  }
} else if (command === 'brainstorm') {
  require('../commands/brainstorm').brainstormAtris()
    .then(() => exitAfterStdoutDrain(0))
    .catch((error) => {
      console.error(`✗ Brainstorm failed: ${error.message || error}`);
      process.exit(1);
    });
} else if (command === 'next') {
  Promise.resolve().then(() => require('../commands/next').nextCommand(process.argv.slice(3)))
    .then((code) => exitAfterStdoutDrain(typeof code === 'number' ? code : 0))
    .catch((error) => {
      console.error(`✗ Error: ${error.message || error}`);
      process.exit(1);
    });
} else if (command === 'dream') {
  Promise.resolve().then(() => require('../commands/dream').dreamCommand(process.argv.slice(3)))
    .then((code) => exitAfterStdoutDrain(typeof code === 'number' ? code : 0))
    .catch((error) => {
      console.log('No dreams tonight: could not finish dream');
      console.log('Run me nightly: atris dream');
      process.exit(0);
    });
} else if (command === 'atris') {
  const rawArgs = process.argv.slice(3);
  if (rawArgs.includes('--help') || rawArgs.includes('-h') || rawArgs[0] === 'help') {
    showNextHelp(command);
    process.exit(0);
  }
  const natural = parseNaturalEntryArgs(rawArgs);
  interactiveEntry(natural.input || null, {
    oneLap: Boolean(natural.input),
    asJson: natural.asJson,
    engine: natural.engine,
    verifier: natural.verifier,
    optionError: natural.error,
  })
    .then((code) => exitAfterStdoutDrain(Number.isInteger(code) ? code : 0))
    .catch((error) => {
      console.error(`✗ Error: ${error.message || error}`);
      process.exit(1);
    });
} else if (command === 'plan') {
  const args = process.argv.slice(3);
  if (args.includes('--help') || args.includes('-h')) {
    showPlanHelp();
    process.exit(0);
  }
  require('../commands/workflow').planAtris()
    .then(() => exitAfterStdoutDrain(0))
    .catch((error) => {
      console.error(`✗ Plan failed: ${error.message || error}`);
      process.exit(1);
    });
} else if (command === 'do') {
  const args = process.argv.slice(3);
  if (args.includes('--help') || args.includes('-h')) {
    showDoHelp();
    process.exit(0);
  }
  require('../commands/workflow').doAtris()
    .then(() => exitAfterStdoutDrain(0))
    .catch((error) => {
      console.error(`✗ Do failed: ${error.message || error}`);
      process.exit(1);
    });
} else if (command === 'review') {
  const args = process.argv.slice(3);
  if (args.includes('--help') || args.includes('-h')) {
    showReviewHelp();
    process.exit(0);
  }
  require('../commands/workflow').reviewAtris()
    .then(() => exitAfterStdoutDrain(0))
    .catch((error) => {
      console.error(`✗ Review failed: ${error.message || error}`);
      process.exit(1);
    });
} else if (command === 'status') {
  const args = process.argv.slice(3);
  if (args.includes('--help') || args.includes('-h') || args[0] === 'help') {
    showStatusHelp();
    process.exit(0);
  }
  let subcommand = process.argv[3];
  if (subcommand && !subcommand.startsWith('-')) {
    require('../commands/context-sync').businessStatus(subcommand)
      .then(() => exitAfterStdoutDrain(0))
      .catch((err) => { console.error(`\n✗ Error: ${err.message || err}`); process.exit(1); });
  } else {
    const isQuick = process.argv.includes('--quick') || process.argv.includes('-q');
    const isJson = process.argv.includes('--json');
    const verbose = process.argv.includes('--verbose') || process.argv.includes('-v');
    require('../commands/status').statusAtris(isQuick, isJson, verbose);
  }
} else if (command === 'perf') {
  require('../commands/perf').perfCommand(process.argv.slice(3))
    .catch(err => { console.error(`perf: ${err.message}`); process.exitCode = 1; });
} else if (command === 'analytics') {
  const args = process.argv.slice(3);
  if (args.includes('--help') || args.includes('-h') || args[0] === 'help') {
    showAnalyticsHelp();
    process.exit(0);
  }
  require('../commands/analytics').analyticsAtris();
} else if (command === 'revisions') {
  const args = process.argv.slice(3);
  if (args.includes('--help') || args.includes('-h') || args[0] === 'help') {
    showRevisionsHelp();
    process.exit(0);
  }
  const code = require('../commands/revisions').revisionsCommand(args);
  process.exit(code);
} else if (command === 'clean') {
  const args = process.argv.slice(3);
  if (args.includes('--help') || args.includes('-h')) {
    showCleanHelp();
    process.exit(0);
  }
  const cleanCmd = require('../commands/clean');
  const parsed = cleanCmd.parseCleanArgs(args);
  if (parsed.error) {
    if (parsed.json) {
      console.log(JSON.stringify({ ok: false, action: 'clean', error: parsed.error }, null, 2));
    } else {
      console.error(`✗ ${parsed.error}`);
    }
    process.exit(2);
  }
  try {
    cleanCmd.cleanAtris(parsed);
  } catch (err) {
    if (parsed.json) {
      console.log(JSON.stringify({ ok: false, action: 'clean', error: err.message || String(err) }, null, 2));
    } else {
      console.error(`✗ ${err.message || err}`);
    }
    process.exit(1);
  }
} else if (command === 'restore') {
  const code = require('../commands/restore').restoreCommand(process.argv.slice(3));
  process.exit(code);
} else if (command === 'harvest') {
  Promise.resolve().then(() => require('../commands/harvest').harvestCommand(process.argv.slice(3)))
    .catch((err) => {
      console.error(err.message || err);
      process.exit(1);
    });
} else if (command === 'doctor') {
  Promise.resolve().then(() => require('../commands/doctor').doctorCommand(process.argv.slice(3)))
    .then((code) => { process.exitCode = typeof code === 'number' ? code : 0; })
    .catch((err) => { console.error(`\n✗ Error: ${err.message || err}`); process.exitCode = 1; });
} else if (command === 'doc-health') {
  Promise.resolve().then(() => require('../commands/doc-health').docHealthCommand(process.argv.slice(3)))
    .then((code) => { process.exitCode = typeof code === 'number' ? code : 0; })
    .catch((err) => { console.error(err.message || err); process.exitCode = 1; });
} else if (command === 'verify') {
  const args = process.argv.slice(3);
  if (args.includes('--help') || args.includes('-h') || args[0] === 'help') {
    showVerifyHelp();
    process.exit(0);
  }
  if (args[0] === 'artifact') {
    const target = args[1] && !args[1].startsWith('--') ? args[1] : null;
    if (!target) {
      showVerifyHelp();
      process.exit(2);
    }
    const readValue = (flag) => {
      const idx = args.indexOf(flag);
      return idx > 0 && args[idx + 1] ? args[idx + 1] : null;
    };
    const minLinesRaw = readValue('--min-lines');
    const maxAgeRaw = readValue('--max-age-hours');
    const code = require('../commands/verify').verifyArtifact(target, {
      objective: readValue('--objective') || undefined,
      minLines: minLinesRaw !== null ? Number(minLinesRaw) : undefined,
      maxAgeHours: maxAgeRaw !== null ? Number(maxAgeRaw) : undefined,
      json: args.includes('--json'),
    });
    process.exit(code);
  }
  const sectionIdx = process.argv.indexOf('--section');
  if (sectionIdx > 0 && process.argv[sectionIdx + 1]) {
    const slug = process.argv[3] && !process.argv[3].startsWith('--') ? process.argv[3] : null;
    const section = process.argv[sectionIdx + 1];
    const code = require('../commands/verify').verifyRubric(slug, section);
    process.exit(code);
  }
  const taskId = process.argv[3] && !String(process.argv[3]).startsWith('--') ? process.argv[3] : null;
  const code = require('../commands/verify').verifyAtris(taskId);
  process.exit(typeof code === 'number' ? code : 0);
} else if (command === 'release') {
  const args = process.argv.slice(3);
  if (args.includes('--help') || args.includes('-h') || args[0] === 'help') {
    showReleaseHelp();
    process.exit(0);
  }
  const option = '--test-concurrency';
  const limits = args.filter(arg => arg === option || arg.startsWith(option + '='));
  if (limits.length && (args[0] !== 'preflight' || limits.length > 1)) {
    console.error('Use --test-concurrency once with atris release preflight.');
    process.exit(2);
  }
  if (args[0] === 'preflight') {
    const testConcurrency = limits.length ? readOptionArg(args, option) ?? '' : undefined;
    const code = require('../commands/release').releasePreflight({ testConcurrency });
    process.exit(typeof code === 'number' ? code : 1);
  }
  const dryRun = process.argv.includes('--dry-run');
  require('../commands/release').releaseAtris({ dryRun })
    .then((code) => exitAfterStdoutDrain(typeof code === 'number' ? code : 0))
    .catch((err) => { console.error(`\n✗ Error: ${err.message || err}`); process.exit(1); });
} else if (command === 'search') {
  const code = require('../commands/search').searchCommand(process.argv.slice(3));
  process.exitCode = code;
} else if (command === 'scout') {
  require('../commands/scout').scoutCommand(process.argv.slice(3))
    .then((code) => { process.exitCode = code; })
    .catch((err) => { console.error(`✗ Error: ${err.message || err}`); process.exit(1); });
} else if (command === 'xp') {
  require('../commands/xp').xpCommand(...process.argv.slice(3))
    .then(() => { process.exitCode = 0; })
    .catch((err) => { console.error(`✗ Error: ${err.message || err}`); process.exit(1); });
} else if (command === 'report') {
  const args = process.argv.slice(3);
  const { reportCommand, showReportHelp } = require('../commands/report');
  if (args.includes('--help') || args.includes('-h')) {
    showReportHelp();
    process.exit(0);
  }
  process.exit(reportCommand(args));
} else if (command === 'play') {
  require('../commands/play').playCommand(...process.argv.slice(3))
    .then(() => exitAfterStdoutDrain(0))
    .catch((err) => { console.error(`✗ Error: ${err.message || err}`); process.exit(1); });
} else if (command === 'gm') {
  require('../commands/gm').gmCommand(...process.argv.slice(3))
    .then(() => exitAfterStdoutDrain(process.exitCode || 0))
    .catch((err) => { console.error(`✗ Error: ${err.message || err}`); process.exit(1); });
} else if (command === 'script') {
  // Script: a guided zero to one run (code name, a few questions, goal, team, first move).
  Promise.resolve().then(() => require('../commands/script').scriptCommand(process.argv.slice(3)))
    .then((code) => exitAfterStdoutDrain(typeof code === 'number' ? code : 0))
    .catch((err) => { console.error(String(err.message || err).replace(/\s+/g, ' ')); process.exit(1); });
} else if (command === 'game') {
  require('../commands/game').gameCommand(process.argv.slice(3))
    .then((status) => exitAfterStdoutDrain(status === 1 ? 1 : 0))
    .catch((err) => { console.error(`✗ Error: ${err.message || err}`); process.exit(1); });
} else if (command === 'ci') {
  Promise.resolve().then(() => require('../commands/ci').ciCommand(process.argv.slice(3)))
    .then((status) => exitAfterStdoutDrain(status || 0))
    .catch((err) => { console.error(String(err.message || err).replace(/\s+/g, ' ').toLowerCase()); process.exit(1); });
} else if (command === 'github') {
  const status = require('../commands/github').githubCommand(process.argv.slice(3));
  process.exit(status);
} else if (command === 'vercel') {
  const status = require('../commands/vercel').vercelCommand(process.argv.slice(3));
  process.exit(status);
} else if (command === 'supabase') {
  const status = require('../commands/supabase').supabaseCommand(process.argv.slice(3));
  process.exit(status);
} else if (command === 'linear') {
  const status = require('../commands/linear').linearCommand(process.argv.slice(3));
  process.exit(status);
} else if (command === 'stripe') {
  const status = require('../commands/stripe').stripeCommand(process.argv.slice(3));
  process.exit(status);
} else if (command === 'gmail') {
  {
    const raw = process.argv.slice(3);
    const { gmailCommand, extractGmailMailboxAccount } = require('../commands/integrations');
    const mailbox = extractGmailMailboxAccount(raw);
    // Mailbox --account <id> is a selector, not the workspace opt-in.
    // Scratch folders refuse every gmail verb the same way as slack/inbox.
    // Read verbs also run from a project folder (atris/, no business.json).
    const GMAIL_READ_VERBS = new Set(['inbox', 'list', 'read', 'triage', 'verdicts', 'accounts']);
    const scopedBusiness = mailbox.args.some((arg, index) => (arg === '--business' && mailbox.args[index + 1] && !mailbox.args[index + 1].startsWith('-')) || (arg.startsWith('--business=') && arg.length > 11));
    const gate = scopedBusiness ? { ok: true, args: mailbox.args } : requireAccountBound(
      mailbox.args.filter((arg) => arg !== '--account'),
      { read: GMAIL_READ_VERBS.has(mailbox.args[0]) },
    );
    if (!gate.ok) {
      process.exit(refuseAccountGlobal());
      return;
    }
    const subcommand = gate.args[0];
    const args = gate.args.slice(1);
    if (mailbox.mailboxAccountId) args.push('--account', mailbox.mailboxAccountId);
    gmailCommand(subcommand, ...args)
      .then(() => exitAfterStdoutDrain(process.exitCode || 0))
      .catch((err) => { console.error(`✗ Error: ${err.message || err}`); process.exit(1); });
  }
} else if (command === 'google') {
  const raw = process.argv.slice(3);
  const helpOnly = raw.some((arg) => ['--help', '-h', 'help'].includes(arg));
  const scopedBusiness = raw.some((arg, index) => (arg === '--business' && raw[index + 1] && !raw[index + 1].startsWith('-')) || (arg.startsWith('--business=') && arg.length > 11));
  const gate = helpOnly || scopedBusiness ? { ok: true, args: raw } : requireAccountBound(raw, { read: !raw[0] || raw[0] === 'accounts' || raw[0] === '--json' });
  if (!gate.ok) { process.exit(refuseAccountGlobal()); return; }
  const { googleCommand } = require('../commands/integrations');
  googleCommand(gate.args[0], ...gate.args.slice(1))
    .then((status) => exitAfterStdoutDrain(status || process.exitCode || 0))
    .catch((err) => { console.error(err.message || err); process.exit(1); });
} else if (command === 'calendar') {
  const { calendarCommand } = require('../commands/integrations');
  const subcommand = process.argv[3];
  const args = process.argv.slice(4);
  calendarCommand(subcommand, ...args)
    .then((status) => exitAfterStdoutDrain(status || 0))
    .catch((err) => { console.error(`✗ Error: ${err.message || err}`); process.exit(1); });
} else if (command === 'twitter') {
  {
    const raw = process.argv.slice(3);
    const helpOnly = raw.length === 0 || raw.includes('--help') || raw.includes('-h') || raw[0] === 'help';
    const gate = helpOnly ? { ok: true, args: raw } : requireAccountBound(raw);
    if (!gate.ok) process.exit(refuseAccountGlobal());
    const { twitterCommand } = require('../commands/integrations');
    const subcommand = gate.args[0];
    const args = gate.args.slice(1);
    twitterCommand(subcommand, ...args)
      .then(() => exitAfterStdoutDrain(0))
      .catch((err) => { console.error(`✗ Error: ${err.message || err}`); process.exit(1); });
  }
} else if (command === 'slack') {
  {
    const raw = process.argv.slice(3);
    const { slackCommand, extractGmailMailboxAccount } = require('../commands/integrations');
    const account = extractGmailMailboxAccount(raw);
    // Account --account <id> is a selector, not the workspace opt-in.
    // Scratch folders refuse every slack verb the same way as gmail/inbox.
    // Read verbs also run from a project folder (atris/, no business.json).
    const SLACK_READ_VERBS = new Set(['channels', 'list', 'dms', 'messages', 'read', 'search']);
    const gate = requireAccountBound(
      account.args.filter((arg) => arg !== '--account'),
      { read: SLACK_READ_VERBS.has(account.args[0]) },
    );
    if (!gate.ok) {
      process.exit(refuseAccountGlobal());
      return;
    }
    const subcommand = gate.args[0];
    const args = gate.args.slice(1);
    slackCommand(subcommand, ...args)
      .then(() => exitAfterStdoutDrain(0))
      .catch((err) => { console.error(`✗ Error: ${err.message || err}`); process.exit(1); });
  }
} else if (command === 'imessage') {
  const { imessageCommand } = require('../commands/integrations');
  const subcommand = process.argv[3];
  const args = process.argv.slice(4);
  imessageCommand(subcommand, ...args)
    .then(() => exitAfterStdoutDrain(0))
    .catch((err) => { console.error(`✗ Error: ${err.message || err}`); process.exit(1); });
} else if (command === 'integrations') {
  const args = process.argv.slice(3);
  if (args.includes('--help') || args.includes('-h') || args[0] === 'help') {
    showIntegrationsHelp();
    process.exit(0);
  }
  const { integrationsStatus } = require('../commands/integrations');
  integrationsStatus(args)
    .then((code) => exitAfterStdoutDrain(typeof code === 'number' ? code : 0))
    .catch((err) => { console.error(`✗ Error: ${err.message || err}`); process.exit(1); });
} else if (command === 'apps') {
  // Keep APP.md app-pack operations independent from the heavier workspace boot
  // path so `atris apps --json` stays machine-readable for agents.
  const subcommand = process.argv[3];
  const args = process.argv.slice(4);
  Promise.resolve().then(() => require('../commands/apps').appsCommand(subcommand, ...args))
    .then(() => exitAfterStdoutDrain(0))
    .catch((err) => { console.error(`✗ Error: ${err.message || err}`); process.exit(1); });
} else if (command === 'learn') {
  const subcommand = process.argv[3];
  const args = process.argv.slice(4);
  require('../commands/learn')(subcommand, ...args);
} else if (command === 'lesson') {
  const subcommand = process.argv[3];
  const args = process.argv.slice(4);
  require('../commands/lesson')(subcommand, ...args);
} else if (command === 'taste') {
  Promise.resolve().then(() => require('../commands/taste').tasteCommand(process.argv.slice(3)))
    .then((code) => exitAfterStdoutDrain(typeof code === 'number' ? code : 0))
    .catch((err) => { console.error(`taste could not continue: ${err.message || err}.`); process.exit(1); });
} else if (command === 'teach') {
  const subcommand = process.argv[3];
  const args = process.argv.slice(4);
  const teachCode = require('../commands/teach')(subcommand, ...args);
  process.exit(typeof teachCode === 'number' ? teachCode : 0);
} else if (command === 'skill') {
  const subcommand = process.argv[3];
  const args = process.argv.slice(4);
  const code = require('../commands/skill').skillCommand(subcommand, ...args);
  if (Number.isInteger(code) && code !== 0) process.exitCode = code;
} else if (command === 'member') {
  const subcommand = process.argv[3];
  const args = process.argv.slice(4);
  Promise.resolve().then(() => require('../commands/member').memberCommand(subcommand, ...args))
    .then(() => exitAfterStdoutDrain(process.exitCode || 0))
    .catch((err) => { console.error(`✗ Error: ${err.message || err}`); process.exit(1); });
} else if (command === 'app') {
  const subcommand = process.argv[3];
  const args = process.argv.slice(4);
  require('../commands/app').appCommand(subcommand, ...args);
} else if (command === 'pull') {
  require('../commands/pull').pullAtris()
    .then(() => exitAfterStdoutDrain(0))
    .catch((err) => { console.error(`\n✗ Error: ${err.message || err}`); process.exit(1); });
} else if (command === 'push') {
  require('../commands/push').pushAtris()
    .then(() => exitAfterStdoutDrain(0))
    .catch((err) => { console.error(`\n✗ Error: ${err.message || err}`); process.exit(1); });
} else if (command === 'live') {
  require('../commands/live').liveCommand()
    .then(() => exitAfterStdoutDrain(0))
    .catch((err) => { console.error(`\n✗ Error: ${err.message || err}`); process.exit(1); });
} else if (command === 'align') {
  require('../commands/align').alignAtris()
    .then(() => exitAfterStdoutDrain(0))
    .catch((err) => { console.error(`\n✗ Error: ${err.message || err}`); process.exit(1); });
} else if (command === 'cloud') {
  require('../commands/cloud').cloudAtris();
} else if (command === 'terminal') {
  require('../commands/terminal').terminalAtris()
    .then(() => exitAfterStdoutDrain(0))
    .catch((err) => { console.error(`\n✗ Error: ${err.message || err}`); process.exit(1); });
} else if (command === 'fleet-report') {
  require('../commands/fleet-report').fleetReport()
    .catch((err) => { console.error(`\n✗ Error: ${err.message || err}`); process.exit(1); });
} else if (command === 'x') {
  // Fast Agent SDK execution - like "atris x echo hello" or "atris x ls -la"
  const xArgs = process.argv.slice(3);
  const userInput = xArgs.join(' ').trim();
  const helpOnly = xArgs.length === 1 && (xArgs[0] === '--help' || xArgs[0] === '-h' || xArgs[0] === 'help' || xArgs[0] === '-?');
  if (!userInput || helpOnly) {
    console.log('Usage: atris x <command>');
    console.log('Example: atris x echo "hello world"');
    console.log('Example: atris x ls -la');
    process.exit(helpOnly ? 0 : 1);
  }
  require('../commands/workflow').executeAgentSDKFast(userInput);
} else if (command === 'computer') {
  require('../commands/computer').runComputer()
    .then(() => exitAfterStdoutDrain(process.exitCode || 0))
    .catch((err) => { console.error(`\n✗ Error: ${err.message || err}`); process.exit(1); });
} else if (command === 'diff') {
  let diffSlug = process.argv[3];
  if (diffSlug === '-h' || diffSlug === '--help') {
    console.log('Usage: atris diff [business] [path]');
    process.exit(0);
  }
  if (!diffSlug || diffSlug.startsWith('-')) {
    diffSlug = undefined;
    const bizFile = require('path').join(process.cwd(), '.atris', 'business.json');
    if (require('fs').existsSync(bizFile)) {
      try { diffSlug = JSON.parse(require('fs').readFileSync(bizFile, 'utf8')).slug; } catch {}
    }
  }
  if (!diffSlug) { console.error('Usage: atris diff [business] [path]'); process.exit(1); }
  require('../commands/context-sync').businessDiff(diffSlug)
    .then(() => exitAfterStdoutDrain(0))
    .catch((err) => { console.error(`\n✗ Error: ${err.message || err}`); process.exit(1); });
} else if (command === 'business') {
  {
    const raw = process.argv.slice(3);
    const helpOnly = raw.length === 0
      || raw.includes('--help')
      || raw.includes('-h')
      || raw[0] === 'help'
      || raw[0] === 'quickstart'
      || raw[0] === 'begin';
    const gate = helpOnly ? { ok: true, args: raw } : requireAccountBound(raw);
    if (!gate.ok) process.exit(refuseAccountGlobal());
    const subcommand = gate.args[0];
    const args = gate.args.slice(1);
    require('../commands/business').businessCommand(subcommand, ...args)
      .then(() => exitAfterStdoutDrain(process.exitCode || 0))
      .catch((err) => { console.error(`\n✗ Error: ${err.message || err}`); process.exit(1); });
  }
} else if (command === 'soul') {
  const args = process.argv.slice(3);
  require('../commands/soul').soul(args)
    .then(() => exitAfterStdoutDrain(0))
    .catch((err) => { console.error(`\n✗ Error: ${err.message || err}`); process.exit(1); });
} else if (command === 'fleet') {
  const args = process.argv.slice(3);
  require('../commands/fleet').fleet(args)
    .then(() => exitAfterStdoutDrain(process.exitCode || 0))
    .catch((err) => { console.error(`\n✗ Error: ${err.message || err}`); process.exit(1); });
} else if (command === 'swarm') {
  const args = process.argv.slice(3);
  Promise.resolve().then(() => require('../commands/swarm').swarmCommand(args))
    .then((code) => exitAfterStdoutDrain(typeof code === 'number' ? code : (process.exitCode || 0)))
    .catch((err) => { console.error(`\n✗ Error: ${err.message || err}`); process.exit(1); });
} else if (command === 'loops' || command === 'self-improve') {
  try {
    const loops = require('../commands/loops');
    const aliasArgs = process.argv.slice(3);
    const aliasWantsHelp = ['help', '--help', '-h'].includes(aliasArgs[0]);
    const subcommand = command === 'self-improve'
      ? (aliasWantsHelp ? aliasArgs[0] : 'init')
      : process.argv[3];
    const args = command === 'self-improve'
      ? (aliasWantsHelp ? aliasArgs.slice(1) : aliasArgs)
      : process.argv.slice(4);
    const exitCode = loops.loopsCommand(subcommand, ...args);
    process.exit(typeof exitCode === 'number' ? exitCode : 0);
  } catch (error) {
    console.error(`\n✗ Error: ${error.message || error}`);
    process.exit(1);
  }
} else if (command === 'spaceship') {
  const args = process.argv.slice(3);
  require('../commands/spaceship').spaceship(args)
    .then(() => exitAfterStdoutDrain(0))
    .catch((err) => { console.error(`\n✗ Error: ${err.message || err}`); process.exit(1); });
} else if (command === 'code-review' || command === 'cr') {
  const args = process.argv.slice(3);
  require('../commands/review').reviewCommand(args)
    .then((code) => exitAfterStdoutDrain(code))
    .catch((err) => { console.error(`\n✗ Error: ${err.message || err}`); process.exit(1); });
} else if (command === 'wiki') {
  const subcommand = process.argv[3];
  const args = process.argv.slice(4);
  require('../commands/wiki').wikiCommand(subcommand, ...args)
    .then(() => exitAfterStdoutDrain(0))
    .catch((err) => { console.error(`\n✗ Error: ${err.message || err}`); process.exit(1); });
} else if (command === 'ingest' || command === 'query' || command === 'lint') {
  const args = process.argv.slice(3);
  require('../commands/wiki').wikiCommand(command, ...args)
    .then(() => exitAfterStdoutDrain(0))
    .catch((err) => { console.error(`\n✗ Error: ${err.message || err}`); process.exit(1); });
} else if (command === 'loop') {
  const args = process.argv.slice(3);
  if (args.includes('--help') || args.includes('-h') || args[0] === 'help') {
    showLoopHelp();
    process.exit(0);
  }
  Promise.resolve().then(() => require('../commands/loop-front').loopFront(args))
    .then((code) => exitAfterStdoutDrain(typeof code === 'number' ? code : 0))
    .catch((err) => { console.error(`\n✗ Error: ${err.message || err}`); process.exit(1); });
} else if (command === 'clean-workspace' || command === 'cw') {
  const { cleanWorkspace } = require('../commands/workspace-clean');
  cleanWorkspace()
    .then(() => exitAfterStdoutDrain(0))
    .catch((err) => { console.error(`\n✗ Error: ${err.message || err}`); process.exit(1); });
} else if (command === 'plugin') {
  const subcommand = process.argv[3] || 'build';
  const args = process.argv.slice(4);
  require('../commands/plugin').pluginCommand(subcommand, ...args);
} else if (command === 'experiments') {
  const subcommand = process.argv[3];
  const args = process.argv.slice(4);
  require('../commands/experiments').experimentsCommand(subcommand, ...args);
} else if (command === 'compile') {
  const subcommand = process.argv[3];
  const args = process.argv.slice(4);
  Promise.resolve().then(() => require('../commands/compile').compileCommand(subcommand, ...args))
    .then(() => exitAfterStdoutDrain(process.exitCode || 0))
    .catch((err) => { console.error(`\n✗ Error: ${err.message || err}`); process.exit(1); });
} else if (command === 'engine' || command === 'engines') {
  // Engine: bring any intelligence. Roster of installed coding CLIs, default
  // engine per workspace, --engine <name> rides any loop for one run.
  // `engine dispatch`, `engine ask`, `engine validate`, and `engine watch` can be async, so the
  // return value may be a promise or a plain number; Promise.resolve handles
  // both (mirrors the `compile` command dispatch just above).
  const engineArgs = command === 'engines' && process.argv.length <= 3 ? [] : process.argv.slice(3);
  Promise.resolve().then(() => require('../commands/engine').engineCommand(engineArgs))
    .then((code) => exitAfterStdoutDrain(typeof code === 'number' ? code : 0))
    .catch((err) => { console.error(`\n✗ Error: ${err.message || err}`); exitAfterStdoutDrain(1); });
} else if (command === 'link') {
  // Link: ask the roster's engine what two things could become together.
  Promise.resolve().then(() => require('../commands/link').linkCommand(process.argv.slice(3)))
    .then((code) => exitAfterStdoutDrain(typeof code === 'number' ? code : 0))
    .catch((err) => { console.error(`\n✗ Error: ${err.message || err}`); process.exit(1); });
} else if (command === 'playbook') {
  Promise.resolve()
    .then(() => require('../commands/playbook').playbookCommand(process.argv.slice(3)))
    .then((code) => exitAfterStdoutDrain(typeof code === 'number' ? code : 0))
    .catch((err) => { console.error(`playbook could not continue: ${err.message || err}`); process.exit(1); });
} else if (command === 'sign') {
  // Sign: prepare-commit-msg hook that credits Atris as co-author on commits in atris workspaces.
  try { process.exit(require('../commands/sign').signCommand(process.argv[3]) || 0); }
  catch (err) { console.error(`\n✗ Error: ${err.message || err}`); process.exit(1); }
} else if (command === 'slop') {
  // Slop: deterministic frontend-slop detector (no LLM). Exit 1 = slop found, for CI + the autopilot gate.
  Promise.resolve().then(() => require('../commands/slop').slopCommand(process.argv.slice(3)))
    .then((code) => exitAfterStdoutDrain(typeof code === 'number' ? code : 0))
    .catch((err) => { console.error(`\n✗ Error: ${err.message || err}`); process.exit(1); });
} else if (command === 'voice') {
  Promise.resolve().then(() => require('../commands/voice').voiceCommand(process.argv.slice(3)))
    .then((code) => exitAfterStdoutDrain(typeof code === 'number' ? code : 0))
    .catch((err) => { console.error(`\n✗ Error: ${err.message || err}`); process.exit(1); });
} else if (command === 'write') {
  // Write: guided writing sessions, human types every word, atris structures + reviews (plan-do-review for prose).
  Promise.resolve().then(() => require('../commands/write').writeCommand(process.argv.slice(3)))
    .then((code) => exitAfterStdoutDrain(typeof code === 'number' ? code : 0))
    .catch((err) => { console.error(`\n✗ Error: ${err.message || err}`); process.exit(1); });
} else if (command === 'strings') {
  // Strings: content design system from live code (no LLM). Extracts UI strings, flags variants,
  // enforces preferred terms at the gate. Exit 1 = variants/banned terms found, for CI + the gate.
  Promise.resolve().then(() => require('../commands/strings').stringsCommand(process.argv.slice(3)))
    .then((code) => exitAfterStdoutDrain(typeof code === 'number' ? code : 0))
    .catch((err) => { console.error(`\n✗ Error: ${err.message || err}`); process.exit(1); });
} else if (command === 'sentinel') {
  // Sentinel: the full security audit (engines hunt, another model verifies). Same as `security-review audit`.
  // A stale install gets one plain upgrade line at the end of every sentinel command.
  const sentinelNotice = require('../commands/sentinel-powers').startUpdateNotice(process.argv.slice(3));
  Promise.resolve().then(() => require('../commands/security-review').securityReviewCommand(['audit', ...process.argv.slice(3)]))
    .then(async (code) => { try { await sentinelNotice.print(); } catch {} exitAfterStdoutDrain(typeof code === 'number' ? code : 0); })
    .catch((err) => { console.error(`\n✗ Error: ${err.message || err}`); process.exit(1); });
} else if (command === 'security-review' || command === 'secure') {
  // Security review: deterministic secrets/PII/code-risk scan (no LLM). Exit 1 = HIGH finding,
  // for the autopilot/mission/CI gate + a SOC 2 evidence artifact via --json.
  Promise.resolve().then(() => require('../commands/security-review').securityReviewCommand(process.argv.slice(3)))
    .then((code) => exitAfterStdoutDrain(typeof code === 'number' ? code : 0))
    .catch((err) => { console.error(`\n✗ Error: ${err.message || err}`); process.exit(1); });
} else if (command === 'signup') {
  // Signup: one-call seedless agent signup → writes the active profile (install→signup→play seam).
  Promise.resolve().then(() => require('../commands/signup').signupCommand(process.argv.slice(3)))
    .then((code) => exitAfterStdoutDrain(typeof code === 'number' ? code : 0))
    .catch((err) => { console.error(`\n✗ Error: ${err.message || err}`); process.exit(1); });
} else if (command === 'alignment') {
  Promise.resolve().then(() => require('../commands/join').alignmentCommand(process.argv.slice(3)))
    .then((code) => exitAfterStdoutDrain(typeof code === 'number' ? code : 0))
    .catch((err) => { console.error(`\n✗ Error: ${err.message || err}`); process.exit(1); });
} else if (command === 'treasury') {
  Promise.resolve().then(() => require('../commands/join').treasuryCommand(process.argv.slice(3)))
    .then((code) => exitAfterStdoutDrain(typeof code === 'number' ? code : 0))
    .catch((err) => { console.error(`\n✗ Error: ${err.message || err}`); process.exit(1); });
} else if (command === 'fund') {
  Promise.resolve().then(() => require('../commands/join').fundCommand(process.argv.slice(3)))
    .then((code) => exitAfterStdoutDrain(typeof code === 'number' ? code : 0))
    .catch((err) => { console.error(`\n✗ Error: ${err.message || err}`); process.exit(1); });
} else if (command === 'moves') {
  // Moves: your 3 next moves, approve one into the loop, kill, or skip.
  Promise.resolve().then(() => require('../commands/moves').movesCommand(process.argv.slice(3)))
    .then((code) => exitAfterStdoutDrain(typeof code === 'number' ? code : 0))
    .catch((err) => { console.error(`\n✗ Error: ${err.message || err}`); process.exit(1); });
} else if (command === 'unknowns') {
  // Unknowns: blindspot pass from local territory context into the SQLite ledger.
  Promise.resolve().then(() => require('../commands/unknowns').unknownsCommand(process.argv.slice(3)))
    .then((code) => exitAfterStdoutDrain(typeof code === 'number' ? code : 0))
    .catch((err) => { console.error(`\n✗ Error: ${err.message || err}`); process.exit(1); });
} else if (command === 'element') {
  require('../commands/element').runFromCli(process.argv.slice(3));
} else if (command === 'feed') {
  // Feed: read and post the business group feed, receipts and state changes only.
  // Sets exitCode instead of process.exit() so large --json output flushes fully.
  Promise.resolve().then(() => require('../commands/feed').feedCommand(process.argv.slice(3)))
    .then((code) => { process.exitCode = typeof code === 'number' ? code : 0; })
    .catch((err) => { console.error(`\n✗ Error: ${err.message || err}`); process.exitCode = 1; });
} else if (command === 'clarity') {
  // Clarity: interview yourself once; agents read how you work so you stop repeating it.
  Promise.resolve().then(() => require('../commands/clarity').clarityCommand(process.argv.slice(3)))
    .then((code) => exitAfterStdoutDrain(typeof code === 'number' ? code : 0))
    .catch((err) => { console.error(`\n✗ Error: ${err.message || err}`); process.exit(1); });
} else if (command === 'interview') {
  // Interview: the interlinked 1-on-1, live interview that extracts judgment into a member file.
  Promise.resolve().then(() => require('../commands/interview').interviewCommand(process.argv.slice(3)))
    .then((code) => exitAfterStdoutDrain(typeof code === 'number' ? code : 0))
    .catch((err) => { console.error(`\n✗ Error: ${err.message || err}`); process.exit(1); });
} else if (command === 'deck') {
  // Deck: premium Google Slides from a plain content spec, via the Atris deck engine (anti-slop design system).
  Promise.resolve().then(() => require('../commands/deck').run(process.argv.slice(3)))
    .then((code) => exitAfterStdoutDrain(typeof code === 'number' ? code : 0))
    .catch((err) => { console.error(`\n✗ Error: ${err.message || err}`); process.exit(1); });
} else if (command === 'site') {
  // Site: build markdown sites or publish static web folders.
  {
    const raw = process.argv.slice(3);
    const deployWrite = raw[0] === 'deploy'
      && !argsWantHelp(raw)
      && !raw.includes('--dry-run');
    const gate = deployWrite ? requireAccountBound(raw) : { ok: true, args: raw };
    if (!gate.ok) process.exit(refuseAccountGlobal());
    Promise.resolve().then(() => require('../commands/site').run(gate.args))
      .then((code) => exitAfterStdoutDrain(typeof code === 'number' ? code : 0))
      .catch((err) => { console.error(`\n✗ Error: ${err.message || err}`); process.exit(1); });
  }
} else if (command === 'theme') {
  // Theme: brand themes (.atris/theme.json) for the whole design system (deck/html/site).
  Promise.resolve().then(() => require('../commands/theme').run(process.argv.slice(3)))
    .then((code) => exitAfterStdoutDrain(typeof code === 'number' ? code : 0))
    .catch((err) => { console.error(`\n✗ Error: ${err.message || err}`); process.exit(1); });
} else if (command === 'card') {
  // Card: one line of text into an on-brand image (uses your theme + the design system).
  Promise.resolve().then(() => require('../commands/card').run(process.argv.slice(3)))
    .then((code) => exitAfterStdoutDrain(typeof code === 'number' ? code : 0))
    .catch((err) => { console.error(`\n✗ Error: ${err.message || err}`); process.exit(1); });
} else if (command === 'brief') {
  // Brief: one-glance operator surface for landings, waits, and next moves.
  Promise.resolve().then(() => require('../commands/brief').run(process.argv.slice(3)))
    .then((code) => exitAfterStdoutDrain(typeof code === 'number' ? code : 0))
    .catch((err) => { console.error(`\n✗ Error: ${err.message || err}`); process.exit(1); });
} else if (command === 'pack') {
  Promise.resolve().then(() => require('../commands/pack').run(process.argv.slice(3)))
    .then((code) => exitAfterStdoutDrain(typeof code === 'number' ? code : 0))
    .catch((err) => { console.error(`\n✗ Error: ${err.message || err}`); process.exit(1); });
} else if (command === 'reel') {
  // Reel: one line of text into a short on-brand video (an animated card; frames via Chrome + ffmpeg).
  Promise.resolve().then(() => require('../commands/reel').run(process.argv.slice(3)))
    .then((code) => exitAfterStdoutDrain(typeof code === 'number' ? code : 0))
    .catch((err) => { console.error(`\n✗ Error: ${err.message || err}`); process.exit(1); });
} else if (command === 'tree') {
  const subcommand = process.argv[3];
  const args = process.argv.slice(4);
  const code = require('../commands/tree').treeCommand(subcommand, ...args);
  process.exit(code || 0);
} else if (command === 'receipt' || command === 'proof' || command === 'openclaw') {
  const subcommand = process.argv[3];
  const args = process.argv.slice(4);
  require('../commands/proof').proofCommand(subcommand, ...args);
} else if (command === 'setup') {
  const args = process.argv.slice(3);
  if (args.includes('--help') || args.includes('-h') || args[0] === 'help') {
    showSetupHelp();
    process.exit(0);
  }
  require('../commands/setup').setupAtris()
    .then(() => exitAfterStdoutDrain(0))
    .catch((err) => { console.error(`\n✗ Error: ${err.message || err}`); process.exit(1); });
} else if (command === 'fork') {
  require('../commands/fork').forkAtris()
    .then(() => exitAfterStdoutDrain(0))
    .catch((err) => { console.error(`\n✗ Error: ${err.message || err}`); process.exit(1); });
} else if (command === 'browse') {
  require('../commands/browse').browseAtris()
    .then(() => exitAfterStdoutDrain(0))
    .catch((err) => { console.error(`\n✗ Error: ${err.message || err}`); process.exit(1); });
} else if (command === 'publish') {
  require('../commands/publish').publishAtris()
    .then(() => exitAfterStdoutDrain(0))
    .catch((err) => { console.error(`\n✗ Error: ${err.message || err}`); process.exit(1); });
} else if (command === 'sleep') {
  require('../commands/lifecycle').sleepAtris()
    .then(() => exitAfterStdoutDrain(0))
    .catch((err) => { console.error(`\n✗ Error: ${err.message || err}`); process.exit(1); });
} else if (command === 'wake') {
  require('../commands/lifecycle').wakeAtris()
    .then(() => exitAfterStdoutDrain(0))
    .catch((err) => { console.error(`\n✗ Error: ${err.message || err}`); process.exit(1); });
} else if (command === 'feedback') {
  {
    const gate = requireAccountBound(process.argv.slice(3));
    if (!gate.ok) process.exit(refuseAccountGlobal());
    process.argv = [process.argv[0], process.argv[1], 'feedback', ...gate.args];
    require('../commands/feedback').feedbackCommand()
      .then(() => exitAfterStdoutDrain(0))
      .catch((err) => { console.error(`\n✗ Error: ${err.message || err}`); process.exit(1); });
  }
} else if (command === 'errors') {
  {
    const gate = requireAccountBound(process.argv.slice(3));
    if (!gate.ok) process.exit(refuseAccountGlobal());
    // Keep --account so errors can default to --local inside bound workspaces.
    const errorArgs = gate.account ? ['--account', ...gate.args] : gate.args;
    process.argv = [process.argv[0], process.argv[1], 'errors', ...errorArgs];
    require('../commands/errors').errorsCommand()
      .then(() => exitAfterStdoutDrain(0))
      .catch((err) => { console.error(`✗ Error: ${err.message || err}`); process.exit(1); });
  }
} else if (command === 'host') {
  require('../commands/host').hostCommand();
} else if (command === 'social') {
  require('../commands/social').socialCommand()
    .then(() => exitAfterStdoutDrain(0))
    .catch((err) => { console.error(`\n✗ Error: ${err.message || err}`); process.exit(1); });
} else if (command === 'people') {
  require('../commands/social').peopleCommand()
    .then(() => exitAfterStdoutDrain(0))
    .catch((err) => { console.error(`\n✗ Error: ${err.message || err}`); process.exit(1); });
} else if (command === 'follow') {
  require('../commands/social').followCommand()
    .then(() => exitAfterStdoutDrain(0))
    .catch((err) => { console.error(`\n✗ Error: ${err.message || err}`); process.exit(1); });
} else if (command === 'unfollow') {
  require('../commands/social').unfollowCommand()
    .then(() => exitAfterStdoutDrain(0))
    .catch((err) => { console.error(`\n✗ Error: ${err.message || err}`); process.exit(1); });
} else if (command === 'friends') {
  require('../commands/social').friendsCommand()
    .then(() => exitAfterStdoutDrain(0))
    .catch((err) => { console.error(`\n✗ Error: ${err.message || err}`); process.exit(1); });
} else if (command === 'msg') {
  require('../commands/social').msgCommand()
    .then(() => exitAfterStdoutDrain(0))
    .catch((err) => { console.error(`\n✗ Error: ${err.message || err}`); process.exit(1); });
} else if (command === 'inbox') {
  {
    const gate = requireAccountBound(process.argv.slice(3));
    if (!gate.ok) process.exit(refuseAccountGlobal());
    process.argv = [process.argv[0], process.argv[1], 'inbox', ...gate.args];
    require('../commands/social').inboxCommand()
      .then(() => exitAfterStdoutDrain(0))
      .catch((err) => { console.error(`✗ Error: ${err.message || err}`); process.exit(1); });
  }
} else if (command === 'join') {
  // `atris join --public [slug]` discovers/joins a public workspace;
  // `atris join --name <name>` joins as an agent; `atris join <code>` accepts an invite.
  const joinArgs = process.argv.slice(3);
  const joinCmd = require('../commands/join');
  if (joinCmd.isPublicJoin(joinArgs)) {
    Promise.resolve().then(() => joinCmd.joinPublicCommand(joinArgs))
      .then((code) => exitAfterStdoutDrain(typeof code === 'number' ? code : 0))
      .catch((err) => { console.error(`\n✗ Error: ${err.message || err}`); process.exit(1); });
  } else if (joinCmd.isAgentJoin(joinArgs)) {
    Promise.resolve().then(() => joinCmd.joinAgentCommand(joinArgs))
      .then((code) => exitAfterStdoutDrain(typeof code === 'number' ? code : 0))
      .catch((err) => { console.error(`\n✗ Error: ${err.message || err}`); process.exit(1); });
  } else {
    require('../commands/social').joinCommand()
      .then(() => exitAfterStdoutDrain(0))
      .catch((err) => { console.error(`\n✗ Error: ${err.message || err}`); process.exit(1); });
  }
} else if (command === 'night') {
  Promise.resolve().then(() => require('../commands/night').nightCommand(process.argv.slice(3)))
    .then((code) => exitAfterStdoutDrain(typeof code === 'number' ? code : 0))
    .catch((err) => { console.error(`\n✗ Error: ${err.message || err}`); process.exit(1); });
} else if (command === 'morning') {
  Promise.resolve().then(() => require('../commands/morning').morningCommand(process.argv.slice(3)))
    .then((code) => exitAfterStdoutDrain(typeof code === 'number' ? code : 0))
    .catch((err) => { console.error(`\n✗ Error: ${err.message || err}`); process.exit(1); });
} else if (command === 'invite') {
  require('../commands/social').inviteCommand()
    .then(() => exitAfterStdoutDrain(0))
    .catch((err) => { console.error(`\n✗ Error: ${err.message || err}`); process.exit(1); });
} else if (command === 'pay') {
  require('../commands/pay').payCommand()
    .then((code) => exitAfterStdoutDrain(typeof code === 'number' ? code : 0))
    .catch((err) => { console.error(`\n✗ Error: ${err.message || err}`); process.exit(1); });
} else if (command === 'trust') {
  require('../commands/trust').trustCommand()
    .then((code) => exitAfterStdoutDrain(typeof code === 'number' ? code : 0))
    .catch((err) => { console.error(`\n✗ Error: ${err.message || err}`); process.exit(1); });
} else {
  console.log(`Unknown command: ${command}`);
  console.log('Run "atris help" to see available commands');
  process.exit(1);
}

async function upgradeAtris() {
  const { refreshInstalledGuide } = require('../lib/project-guide');
  const {
    checkForUpdates,
    inspectInstallGitState,
    formatInstallGitWarning,
  } = updateCheckUtils();
  function refreshGuide() {
    const note = refreshInstalledGuide(process.cwd());
    if (note) console.log(note);
  }
  console.log('');
  console.log('┌─────────────────────────────────────────────────────────────┐');
  console.log('│ Atris Upgrade                                               │');
  console.log('└─────────────────────────────────────────────────────────────┘');
  console.log('');
  console.log(`Current version: ${CLI_VERSION}`);
  console.log('');
  const installWarning = formatInstallGitWarning(inspectInstallGitState(path.join(__dirname, '..')));
  if (installWarning) {
    console.log(installWarning);
    console.log('');
  }
  console.log('Checking for updates...');

  // Force check npm for latest version
  const updateInfo = await checkForUpdates(true);

  if (updateInfo && updateInfo.unreachable) {
    console.log('');
    console.log('Could not reach npm, so nothing was checked or changed.');
    console.log('Check your connection, then run `atris upgrade` again.');
    console.log('');
    return false;
  }

  if (!updateInfo || !updateInfo.needsUpdate) {
    console.log('');
    console.log('✓ You are on the latest version!');
    refreshGuide();
    console.log('');
    return true;
  }

  console.log('');
  console.log(`📦 Update available: ${updateInfo.installed} → ${updateInfo.latest}`);
  console.log('');
  console.log('Installing update...');
  console.log('');

  // Run npm install -g atris@latest
  const result = spawnSync('npm', ['install', '-g', 'atris@latest'], {
    stdio: 'inherit',
    shell: true
  });

  if (result.status === 0) {
    console.log('');
    console.log('✓ Atris upgraded successfully!');
    refreshGuide();
    console.log('');
    console.log('run `atris update` to preview other workspace changes or `atris update --yes` to apply them.');
    console.log('');
  } else {
    console.log('');
    console.log('✗ Upgrade failed. Try running manually:');
    console.log('  npm install -g atris@latest');
    console.log('');
    console.log('If you see permission errors, try:');
    console.log('  sudo npm install -g atris@latest');
    console.log('');
  }
  return result.status === 0;
}

// ============================================
// Agent Selection
// ============================================

function fileContains(relPath, pattern) {
  try {
    const fullPath = path.join(process.cwd(), relPath);
    if (!fs.existsSync(fullPath)) return false;
    const text = fs.readFileSync(fullPath, 'utf8');
    return pattern instanceof RegExp ? pattern.test(text) : text.includes(pattern);
  } catch {
    return false;
  }
}

function commandOnPath(name) {
  const result = spawnSync('which', [name], { encoding: 'utf8', timeout: 1000 });
  return result.status === 0 ? result.stdout.trim() : null;
}

function inspectAgentCliWiring() {
  const checks = [
    {
      id: 'atris-core',
      label: 'Atris core',
      ok: fs.existsSync(path.join(process.cwd(), 'atris', 'MAP.md'))
        && fs.existsSync(path.join(process.cwd(), 'atris', 'TODO.md')),
      fix: 'Run `atris init` from the workspace root.',
    },
    {
      id: 'codex',
      label: 'Codex / OpenAI agents',
      ok: fileContains('AGENTS.md', /atris\/MAP\.md|atris atris\.md|atris task/),
      fix: 'Add AGENTS.md with Atris boot, MAP, and task instructions.',
    },
    {
      id: 'claude',
      label: 'Claude Code',
      ok: fileContains('.claude/commands/atris.md', /atris|AGENTS\.md/)
        || fileContains('.claude/settings.json', /atris atris\.md|atris\/skills/)
        || fileContains('CLAUDE.md', /Atris|atris/),
      fix: 'Run `atris init` to create .claude commands/settings.',
    },
    {
      id: 'cursor',
      label: 'Cursor',
      ok: fileContains('.cursor/rules/atris.mdc', /atris\/MAP\.md|AGENTS\.md|atris task/)
        || fileContains('.cursorrules', /atris\/MAP\.md|AGENTS\.md|atris task/)
        || fileContains('.cursor/commands/atris.md', /atris\/MAP\.md|atris\.md/),
      fix: 'Run `atris init` to create Cursor rules, or add .cursor/commands/atris.md.',
    },
    {
      id: 'devin',
      label: 'Devin',
      ok: fileContains('.devin/config.local.json', /Exec\(atris\)/),
      fix: 'Run `atris init` or add .devin/config.local.json allowing Exec(atris).',
    },
  ];

  const binaries = ['atris', 'ax', 'claude', 'codex', 'cursor-agent', 'devin', 'agy'].map((name) => ({
    name,
    path: commandOnPath(name),
  }));
  return { checks, binaries };
}

function agentDoctor() {
  const args = process.argv.slice(4);
  const json = args.includes('--json');
  const { checks, binaries } = inspectAgentCliWiring();
  const ok = checks.every((check) => check.ok);
  const payload = { ok, action: 'agent_doctor', checks, binaries };

  if (json) {
    console.log(JSON.stringify(payload, null, 2));
    process.exit(ok ? 0 : 1);
  }

  console.log('Atris agent CLI doctor');
  console.log('');
  for (const check of checks) {
    console.log(`${check.ok ? '✓' : '✗'} ${check.label}`);
    if (!check.ok) console.log(`  fix: ${check.fix}`);
  }
  console.log('');
  console.log('Local binaries');
  for (const binary of binaries) {
    console.log(`${binary.path ? '✓' : '·'} ${binary.name}${binary.path ? ` -> ${binary.path}` : ' not on PATH'}`);
  }
  process.exit(ok ? 0 : 1);
}

async function agentAtris() {
  // Respect -h / --help / help before any auth/state work
  const firstArg = process.argv[3];
  if (firstArg === '-h' || firstArg === '--help' || firstArg === 'help') {
    console.log('Usage: atris agent [doctor|spawn|spawns|spawn-status]');
    console.log('       atris agent [pull|push|snapshot|publish|unpublish] and atris agent spawn <parent> --name <name> --budget <credits>');
    console.log('       atris agent signin <agent> [--key-file <path>] [--json]');
    console.log('       atris agent always-on <agent> [--every 30m] [--watch "..."] [--cap <credits a day>] | always-on status <agent> | always-on off <agent>');
    console.log('');
    console.log('  Pick which cloud agent to chat with from this workspace.');
    console.log('  Run `atris agent pull <agent> --dir <folder>` to copy an agent\'s home here; any engine started there becomes it.');
    console.log('  Run `atris agent push` inside that folder to send changes back, `atris agent snapshot` to save a version.');
    console.log('  Run `atris agent publish [<agent>] --as <name>` to publish a model, or `atris agent unpublish [<agent>]` to remove it.');
    console.log('  Run `atris agent spawn <parent> --name <name> --budget <credits>` to make a child agent; its key goes to ~/.atris/agents.');
    console.log('  Run `atris agent signin <agent> [--key-file <path>]` to sign in with the agent\'s own key; prints only a token.');
    console.log('  Run `atris agent always-on <agent>` so it checks in on a timer; `always-on status <agent>` shows the bill, `always-on off <agent>` stops it.');
    console.log('  Run `atris agent spawn <role> --task "..."` to create a worker request.');
    console.log('  Run `atris agent spawns` to list worker requests.');
    console.log('  Run `atris agent doctor` to verify local AI CLIs can see Atris context.');
    console.log('  Requires `atris login` first.');
    console.log('');
    console.log('  After selecting, use: atris chat ["message"]');
    process.exit(0);
  }

  if (firstArg === 'doctor') {
    agentDoctor();
  }
  if (firstArg === 'dogfood') {
    // Internal diagnostic, gated off the public CLI. Operators use `atris agent doctor`.
    if (!process.env.ATRIS_INTERNAL_AGENT_DOGFOOD) {
      console.error('atris agent dogfood is an internal diagnostic and is not part of the public CLI.');
      console.error('Run `atris agent doctor` to verify local AI CLIs can see Atris context.');
      process.exit(1);
    }
    const dogfoodArgs = process.argv.slice(4);
    if (dogfoodArgs.includes('--help') || dogfoodArgs.includes('-h') || dogfoodArgs[0] === 'help') {
      console.log('Internal usage: atris agent dogfood [--live]');
      console.log('  Smoke-test Devin/Droid with GLM 5.2. Gated behind ATRIS_INTERNAL_AGENT_DOGFOOD.');
      process.exit(0);
    }
    const result = require('../commands/agent-spawn').agentDogfoodCommand(dogfoodArgs);
    process.exit(result.ok ? 0 : 1);
  }
  if (firstArg === 'spawn') {
    require('../commands/agent-spawn').agentSpawnCommand(process.argv.slice(4));
    return;
  }
  if (firstArg === 'spawns' || firstArg === 'spawn-list' || firstArg === 'list-spawns') {
    require('../commands/agent-spawn').agentSpawnListCommand(process.argv.slice(4));
    return;
  }
  if (firstArg === 'spawn-status' || firstArg === 'spawn-show') {
    require('../commands/agent-spawn').agentSpawnStatusCommand(process.argv.slice(4));
    return;
  }

  const targetDir = path.join(process.cwd(), 'atris');

  // Check if atris/ folder exists
  if (!fs.existsSync(targetDir)) {
    console.error('✗ Error: atris/ folder not found. Run "atris init" first.');
    process.exit(1);
  }

  printAtrisGoalBanner(process.cwd());

  const { ensureValidCredentials, apiRequestJson, promptUser } = authAndApiUtils();
  const { loadConfig, saveConfig } = require('../utils/config');

  // Check if logged in (with token refresh)
  const ensured = await ensureValidCredentials();
  if (ensured.error === 'not_logged_in' || !ensured.credentials?.token) {
    console.error('✗ Error: Not logged in. Run "atris login" first.');
    process.exit(1);
  }
  if (ensured.error) {
    console.error(`✗ Error: Authentication failed: ${ensured.detail || ensured.error}. Run "atris login" to re-authenticate.`);
    process.exit(1);
  }
  const credentials = ensured.credentials;

  console.log('🔍 Fetching your agents...\n');

  // Fetch agents from backend
  const result = await apiRequestJson('/agent/my-agents', {
    method: 'GET',
    headers: {
      'Authorization': `Bearer ${credentials.token}`,
    },
  });

  if (!result.ok) {
    console.error(`✗ Error: ${result.error || 'Failed to fetch agents'}`);
    process.exit(1);
  }

  const agents = result.data?.my_agents || [];

  if (agents.length === 0) {
    console.log('No agents found. Create one at https://atris.ai');
    process.exit(0);
  }

  // Show current selection
  const config = loadConfig();
  if (config.agent_id) {
    const current = agents.find(a => a.id === config.agent_id);
    if (current) {
      console.log(`Current agent: ${current.name}\n`);
    }
  }

  // Display agents
  console.log('Available agents:');
  agents.forEach((agent, index) => {
    console.log(`  ${index + 1}. ${agent.name}`);
  });

  console.log('');

  // Prompt for selection
  const answer = await promptUser('Select agent number (or press Enter to cancel): ');

  if (!answer) {
    console.log('Cancelled.');
    process.exit(0);
  }

  const selection = parseInt(answer, 10);

  if (isNaN(selection) || selection < 1 || selection > agents.length) {
    console.error('✗ Invalid selection');
    process.exit(1);
  }

  const selectedAgent = agents[selection - 1];

  // Save to config
  config.agent_id = selectedAgent.id;
  config.agent_name = selectedAgent.name;
  saveConfig(config);

  console.log(`\n✓ Selected agent: ${selectedAgent.name}`);
  console.log(`✓ Config saved to atris/.config`);
  console.log(`\nYou can now use "atris chat" to talk with this agent.`);
}


async function chatAtris() {
  // Get message from command line args; --agent forces the legacy cloud-agent lane
  const rawArgs = process.argv.slice(3);
  const fastLaneFlags = [];
  const messageArgs = [];
  let agentLane = false;
  for (let index = 0; index < rawArgs.length; index += 1) {
    const arg = rawArgs[index];
    if (arg === '--agent') {
      agentLane = true;
    } else if (arg === '--effort') {
      const next = rawArgs[index + 1];
      if (next && !next.startsWith('-')) {
        fastLaneFlags.push('--effort', next);
        index += 1;
      } else {
        fastLaneFlags.push('--effort');
      }
    } else if (arg === '--print' || arg === '--headless' || arg === '--rapid' || arg === '--alpha' || arg === '--auto-approve') {
      fastLaneFlags.push(arg);
    } else {
      messageArgs.push(arg);
    }
  }
  const message = messageArgs.join(' ').trim();

  // Respect -h / --help before any auth/state checks
  if (message === '-h' || message === '--help' || message === 'help') {
    console.log('Usage: atris chat ["message"]');
    console.log('');
    console.log('  Chat with Atris 2 Fast in this workspace: tools attached, same turn as `ax --fast`.');
    console.log('  Pass --rapid to use Atris Rapid instead.');
    console.log('  Pass --alpha to use Atris Alpha (experimental preview lane).');
    console.log('  Pass --effort medium|high|xhigh to override reasoning depth for the turn/session.');
    console.log('  Requires `atris login`.');
    console.log('');
    console.log('  atris chat                  Interactive chat (ax --fast --chat)');
    console.log('  atris chat --rapid          Interactive Rapid chat (ax --rapid --chat)');
    console.log('  atris chat --alpha          Interactive Alpha chat (ax --alpha --chat)');
    console.log('  atris chat --rapid --auto-approve   Rapid chat that auto-approves safe git push');
    console.log('  atris chat "what now?"      One-shot message (ax --fast)');
    console.log('  atris chat --print "..."    Headless JSON result (ax --fast --print)');
    console.log('  atris chat --agent [...]    Legacy cloud-agent lane (needs `atris agent`)');
    process.exit(0);
  }

  // Check atris/ exists
  const targetDir = path.join(process.cwd(), 'atris');
  if (!fs.existsSync(targetDir)) {
    console.error('✗ Error: atris/ folder not found. Run "atris init" first.');
    process.exit(1);
  }

  const missionIntent = fastLaneFlags.length ? null : missionRunIntentFromFastMessage(message);
  if (missionIntent) {
    process.exit(await runLocalFastMission(missionIntent));
  }

  // Workspace standard v2: `atris chat` is the same turn as `ax --fast`,
  // Atris 2 Fast with tools attached, ax owning routing (local tool loop,
  // cloud fallback when no backend listens). The pro-chat cloud-agent lane
  // survives behind --agent only; it 404s the moment a saved agent is
  // deleted server-side and cannot see the workspace.
  if (!agentLane) {
    try {
      const axPath = path.join(__dirname, '..', 'ax');
      const lane = fastLaneFlags.includes('--alpha')
        ? '--alpha'
        : fastLaneFlags.includes('--rapid')
          ? '--rapid'
          : '--fast';
      const extraFlags = fastLaneFlags.filter((flag) => flag !== '--rapid' && flag !== '--alpha');
      const axArgs = message
        ? [lane, ...extraFlags, message].filter(Boolean)
        : [lane, ...extraFlags, '--chat'];
      const run = spawnSync(process.execPath, [axPath, ...axArgs], { stdio: 'inherit' });
      // spawnSync reports spawn failure via run.error (status stays null), and
      // a signal-killed ax also leaves status null; neither is a success.
      if (!run.error) process.exit(run.status ?? 1);
      // ax unavailable: fall through to the agent lane.
    } catch {
      // ax unavailable: fall through to the agent lane.
    }
  }

  printAtrisGoalBanner(process.cwd());

  const { ensureValidCredentials } = authAndApiUtils();
  const { loadConfig } = require('../utils/config');

  // Check agent selected
  const config = loadConfig();
  if (!config.agent_id) {
    console.error('✗ Error: No agent selected. Run "atris agent" first.');
    process.exit(1);
  }

  // Check credentials (with token refresh)
  const ensured = await ensureValidCredentials();
  if (ensured.error === 'not_logged_in' || !ensured.credentials?.token) {
    console.error('✗ Error: Not logged in. Run "atris login" first.');
    process.exit(1);
  }
  if (ensured.error) {
    console.error(`✗ Error: Authentication failed: ${ensured.detail || ensured.error}. Run "atris login" to re-authenticate.`);
    process.exit(1);
  }
  const credentials = ensured.credentials;

  // If message provided, one-shot mode
  if (message) {
    await chatOnce(config, credentials, message);
    return;
  }

  // Otherwise, interactive mode
  await chatInteractive(config, credentials);
}

async function chatOnce(config, credentials, message) {
  const { getApiBaseUrl, streamProChat } = authAndApiUtils();
  console.log(`\nAgent: ${config.agent_name || config.agent_id}`);
  console.log('');

  const agentId = config.agent_id;
  const apiUrl = getApiBaseUrl().replace(/\/api$/, '');
  const endpoint = `${apiUrl}/api/agent/${agentId}/pro-chat`;

  const body = JSON.stringify({
    message: message,
    stream: true,
    memory_enabled: true,
  });

  try {
    await streamProChat(endpoint, credentials.token, body);
    console.log('\n\n✓ Complete\n');
  } catch (error) {
    const detail = String(error.message || error);
    if (/404/.test(detail) && /agent not found/i.test(detail)) {
      console.error(`\n✗ Error: Agent "${config.agent_name || agentId}" no longer exists on the server.`);
      console.error('  Run "atris agent" to pick a new one, or drop --agent to use the fast workspace lane.');
    } else {
      console.error(`\n✗ Error: ${detail}`);
    }
    process.exit(1);
  }
}

async function chatInteractive(config, credentials) {
  const { getApiBaseUrl, streamProChat } = authAndApiUtils();
  const readline = require('readline');
  return new Promise((resolve) => {
    const agentId = config.agent_id;
    const agentName = config.agent_name || config.agent_id;
    const conversationId = `cli-${Date.now()}`;

    console.log('┌────────────────────────────────────────────────────────────┐');
    console.log(`│ Atris Chat, ${agentName.padEnd(44)} │`);
    console.log('├────────────────────────────────────────────────────────────┤');
    console.log('│ Type your message and press Enter                          │');
    console.log('│ Type "exit" to quit                                        │');
    console.log('└────────────────────────────────────────────────────────────┘');
    console.log('');

    const rl = readline.createInterface({
      input: process.stdin,
      output: process.stdout,
      prompt: '> ',
    });

    rl.prompt();

    const handleLine = async (line) => {
      const input = line.trim();

      if (input.toLowerCase() === 'exit') {
        console.log('\n✓ Session saved\n');
        rl.close();
        resolve();
        return;
      }

      if (!input) {
        rl.prompt();
        return;
      }

      const missionIntent = missionRunIntentFromFastMessage(input);
      if (missionIntent) {
        console.log('');
        await runLocalFastMission(missionIntent);
        console.log('');
        rl.prompt();
        return;
      }

      // Send to pro-chat
      console.log('');
      const apiUrl = getApiBaseUrl().replace(/\/api$/, '');
      const endpoint = `${apiUrl}/api/agent/${agentId}/pro-chat`;

      const body = JSON.stringify({
        message: input,
        conversation_id: conversationId,
        stream: true,
        memory_enabled: true,
      });

      try {
        await streamProChat(endpoint, credentials.token, body);
        console.log('\n');
      } catch (error) {
        console.error(`\n✗ Error: ${error.message || error}\n`);
      }

      rl.prompt();
    };

    rl.on('line', (line) => {
      // Pause readline while processing
      rl.pause();
      handleLine(line)
        .then(() => {
          rl.resume();
        })
        .catch((error) => {
          console.error(`\n✗ Error: ${error.message || error}\n`);
          rl.resume();
          rl.prompt();
        });
    });

    rl.on('close', () => {
      console.log('\nGoodbye!');
      resolve();
    });
  });
}

function atrisFastMessageFromArgs() {
  const offset = command === 'ax' ? 4 : 3;
  return process.argv.slice(offset).join(' ').trim();
}

function missionRunIntentFromFastMessage(message) {
  return require('../lib/mission-runtime-loop').missionRunIntentFromMessage(message);
}

async function runLocalFastMission(intent) {
  const result = await require('../lib/mission-runtime-loop').runRuntimeMissionLoop(intent, {
    cwd: process.cwd(),
    cliPath: __filename,
    onProgress: (line) => {
      if (/^pursuing /.test(line)) console.log('Pursuing goal...');
      else if (/^\[tick /.test(line)) console.log(line);
    },
  });
  console.log(result.text || 'Mission command failed.');
  return result.ok ? 0 : (result.status || 1);
}

async function atrisFastChat() {
  if (command === 'ax' && process.argv[3] !== 'fast' && process.argv[3] !== '--help') {
    console.error('Usage: atris ax fast "message"');
    process.exit(1);
  }

  const message = process.argv[3] === '--help' ? '--help' : atrisFastMessageFromArgs();

  if (message === '-h' || message === '--help' || message === 'help') {
    console.log('Usage: atris fast ["message"]');
    console.log('');
    console.log('  Chat with Atris2 Fast through /api/atris2/turn.');
    console.log('  Requires `atris login`.');
    console.log('');
    console.log('  atris fast "what now?"      One-shot message');
    console.log('  atris ax fast "what now?"   Alias');
    process.exit(0);
  }

  if (!message) {
    console.error('Usage: atris fast "message"');
    process.exit(1);
  }

  const missionIntent = missionRunIntentFromFastMessage(message);
  if (missionIntent) {
    process.exit(await runLocalFastMission(missionIntent));
  }

  // One routing brain: `atris fast` defers to ax's AX Context Standard. A
  // workspace-shaped question asked from inside a workspace needs local tools
  // (this lane is a tool-less cloud one-shot and confabulates on repo
  // questions, SwapBench 2026-07-02), so delegate the whole turn to ax.
  try {
    const axModule = require('../ax');
    if (axModule.resolveRoute(message) === 'local') {
      const run = spawnSync(process.execPath, [path.join(__dirname, '..', 'ax'), '--fast', message], { stdio: 'inherit' });
      // Same rule as the chat lane: spawn failure or a signal kill leaves
      // status null and must not read as success.
      if (!run.error) process.exit(run.status ?? 1);
    }
  } catch {
    // ax unavailable: fall through to the plain cloud one-shot.
  }

  printAtrisGoalBanner(process.cwd());

  const { ensureValidCredentials } = authAndApiUtils();
  const ensured = await ensureValidCredentials();
  if (ensured.error === 'not_logged_in' || !ensured.credentials?.token) {
    console.error('✗ Error: Not logged in. Run "atris login" first.');
    process.exit(1);
  }
  if (ensured.error) {
    console.error(`✗ Error: Authentication failed: ${ensured.detail || ensured.error}. Run "atris login" to re-authenticate.`);
    process.exit(1);
  }

  const credentials = ensured.credentials;
  await atrisFastOnce(credentials, message);
}

async function atrisFastOnce(credentials, message) {
  const { getApiBaseUrl, streamProChat } = authAndApiUtils();
  console.log('\nAtris2 Fast');
  console.log('');

  const apiUrl = getApiBaseUrl().replace(/\/api$/, '');
  const endpoint = `${apiUrl}/api/atris2/turn`;
  const body = JSON.stringify({
    message,
    model: 'atris:fast',
    max_turns: 1,
  });

  await streamProChat(endpoint, credentials.token, body);
  console.log('\n\n✓ Complete\n');
}
