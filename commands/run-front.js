// atris run: thin front door over the mission runtime loop.
// One bounded pursuit: start a mission from the objective (or resume the most
// logical runnable mission after --yes), then exit.
// A hours / keep-working mission is never started from a bare invoke.
// The old plan→do→review loop lives on behind `atris run --legacy`.
const path = require('path');
const { spawnSync } = require('child_process');
const { hasYesFlag, wantsJson } = require('../lib/noninteractive');
const { speakFirstMinute } = require('../lib/first-minute');

const CLI_PATH = path.join(__dirname, '..', 'bin', 'atris.js');

const RUN_VALUE_FLAGS = new Set([
  '--owner',
  '--cadence',
  '--minutes',
  '--hours',
  '--max-ticks',
  '--max-wall',
  '--runner',
  '--runner-bin',
  '--runner-template',
  '--runner-model',
  '--runner-profile',
]);

function readValueFlag(args, name) {
  const index = args.indexOf(name);
  if (index >= 0) return index + 1 < args.length ? args[index + 1] : null;
  const inline = args.find((arg) => String(arg).startsWith(`${name}=`));
  return inline ? inline.slice(name.length + 1) : null;
}

function positiveNumber(value) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

function runBudgetSeconds(args = []) {
  const hours = positiveNumber(readValueFlag(args, '--hours'));
  if (hours) return Math.round(hours * 3600);
  const minutes = positiveNumber(readValueFlag(args, '--minutes'));
  if (minutes) return Math.round(minutes * 60);
  return null;
}

// A time limit that cannot be read must stop the start. Taken as no limit, a
// typo would leave autopilot working, and spending, until someone noticed.
function budgetProblem(args = []) {
  const bad = ['--hours', '--minutes'].find((name) => args.some((arg) => arg === name || String(arg).startsWith(`${name}=`))
    && !positiveNumber(readValueFlag(args, name)));
  return bad ? `${bad} needs a number above zero, like ${bad} ${bad === '--hours' ? 2 : 30}. nothing was started.` : '';
}

function runObjective(args = []) {
  const words = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (RUN_VALUE_FLAGS.has(arg)) { i++; continue; }
    if (arg.startsWith('-')) continue;
    words.push(arg);
  }
  return words.join(' ').trim();
}

// Runners a spawned `mission run` can drive unattended.
const HEADLESS_DRIVABLE_RUNNERS = new Set(['claude', 'atris2']);
const CALLER_SESSION_RUNNERS = new Set(['codex_goal', 'caller_session', 'current_agent']);

function liveCodexSession(env = process.env) {
  return Boolean(String(env.CODEX_THREAD_ID || '').trim());
}

function runnerDrivableForFrontDoor(runner, options = {}) {
  const normalized = String(runner || '').trim().toLowerCase();
  if (HEADLESS_DRIVABLE_RUNNERS.has(normalized)) return true;
  if (options.allowCallerSessionRunners && CALLER_SESSION_RUNNERS.has(normalized)) return true;
  return false;
}

// Most logical mission: a moving one beats a planned one, ready waits for a
// resume when nothing else is moving, and newer beats older.
function pickRunnableMission(root = process.cwd(), missionMap = null, options = {}) {
  let map = missionMap;
  if (!map) {
    try { map = require('./mission').loadMissionMap(root); } catch { return null; }
  }
  const rank = (status) => {
    if (status === 'running') return 0;
    if (status === 'planning') return 1;
    if (status === 'ready') return 2;
    return 9;
  };
  const candidates = Array.from(map.values())
    .filter((mission) => mission && (mission.status === 'running' || mission.status === 'planning' || mission.status === 'ready'))
    .filter((mission) => runnerDrivableForFrontDoor(mission?.runner, options))
    .filter((mission) => !/^decide and start the next useful mission after:/i.test(String(mission?.objective || '')))
    .sort((a, b) => {
      const ra = rank(a.status);
      const rb = rank(b.status);
      if (ra !== rb) return ra - rb;
      return String(b.updated_at || b.created_at || '').localeCompare(String(a.updated_at || a.created_at || ''));
    });
  return candidates[0] || null;
}

function isHoursMission(mission) {
  if (!mission) return false;
  if (mission.overnight_loop) return true;
  const text = `${mission.objective || ''} ${mission.stop_condition || ''}`;
  if (/\b(overnight|nonstop|forever|goal\s+after\s+goal|self[-\s]?improve)\b/i.test(text)) return true;
  return /\bhours?\b/i.test(text);
}

function runTickBudget(args, budgetSeconds) {
  const explicit = positiveNumber(readValueFlag(args, '--max-ticks'));
  if (explicit) return Math.floor(explicit);
  // A timed run is a loop contract: keep picking the next useful move until
  // the wall clock spends the budget (same rule as member run).
  // The time is the limit; the round cap is only a runaway guard, one round a minute.
  // Seen 2026-11-17: a cap of one round per 5 minutes ended 3-hour runs after 1.5 hours,
  // since real rounds took about 2.5 minutes.
  return budgetSeconds ? Math.max(4, Math.ceil(budgetSeconds / 60)) : 4;
}

async function runMissionFront(args = []) {
  const problem = budgetProblem(args);
  if (problem) { console.error(problem); return 2; }
  const objective = runObjective(args);
  const budgetSeconds = runBudgetSeconds(args);
  const maxTicks = runTickBudget(args, budgetSeconds);
  const maxWallSeconds = positiveNumber(readValueFlag(args, '--max-wall')) || budgetSeconds || 1200;

  if (objective) {
    const { runRuntimeMissionLoop } = require('../lib/mission-runtime-loop');
    const result = await runRuntimeMissionLoop({
      objective,
      owner: readValueFlag(args, '--owner') || 'mission-lead',
      cadence: readValueFlag(args, '--cadence') || '',
      maxTicks,
      maxWallSeconds,
      noComplete: args.includes('--no-complete'),
    }, {
      cliPath: CLI_PATH,
      onProgress: (line) => console.log(`  ${line}`),
    });
    console.log(result.text || '');
    return result.ok ? 0 : 1;
  }

  // Bare `atris run` talks like the desk. A long keep-working mission
  // needs an objective or an explicit --yes. Headless never prompts.
  if (!hasYesFlag(args)) {
    return speakFirstMinute({ asJson: wantsJson(args) });
  }

  const mission = pickRunnableMission(process.cwd(), null, {
    allowCallerSessionRunners: liveCodexSession(),
  });
  if (!mission) {
    return speakFirstMinute({ asJson: wantsJson(args) });
  }
  console.log(`Resuming mission ${mission.id} (${mission.status}): ${mission.objective}`);
  const result = spawnSync(process.execPath, [
    CLI_PATH, 'mission', 'run', mission.id,
    '--max-ticks', String(maxTicks),
    '--max-wall', String(maxWallSeconds),
    '--complete-on-pass',
  ], { cwd: process.cwd(), stdio: 'inherit' });
  return result.status || 0;
}

module.exports = {
  runMissionFront,
  pickRunnableMission,
  isHoursMission,
  runObjective,
  budgetProblem,
  runBudgetSeconds,
  runTickBudget,
};
