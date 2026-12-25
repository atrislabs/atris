'use strict';

// Pulse: the durable overnight self-improvement heartbeat for atris-cli itself.
//
// The /loop skill schedules a heartbeat via Claude Code's CronCreate, but that
// only fires while Claude Code is open and idle and dies with the session. The
// proven overnight pattern is an OS cron (see the commander tick.sh template),
// it fires regardless of whether Claude Code is running. `atris pulse` brings
// that pattern home: one OS-cron tick that runs the existing mission engine,
// verifies, and writes BOTH a pulse receipt (revives the Pulse AGI loop-health
// channel brain.js watches) and a reward scorecard (revives the feedback signal
// that policy-lessons mines). This module holds the pure, testable core; the
// command (commands/pulse.js) wires it to the engine and the cron shell.

const fs = require('fs');
const crypto = require('crypto');
const path = require('path');
const { stateHome: userStateHome } = require('./state-home');
const { DEFAULT_CLAUDE_RUNNER_MODEL } = require('./runner-command');
const { readOrbScorecard } = require('./orb-scorecard');

const PULSE_RECEIPT_SCHEMA = 'atris.pulse_tick.v1';
// Reuse the improve-tick scorecard schema so the brain + policy-lessons see
// pulse reward as fresh feedback signal (source:'pulse' keeps it attributable).
const SCORECARD_SCHEMA = 'atris.improve_tick.v1';
const PULSE_MARKER = 'ATRIS_PULSE_SELF_IMPROVE';
const LEGACY_STATE_DIRNAME = 'atris-cli-self-improve';
// Hourly at an off-clock minute (avoid :00/:30 fleet sync). Each tick spawns a
// real worker + full verify, so default conservative; raise with --cadence.
const DEFAULT_CADENCE_CRON = '23 * * * *';
// Lock-steal timeout: a tick still holding the lock after 30m is hung → steal it.
const STALE_TICK_MS = 30 * 60 * 1000;
// Liveness timeout: how long since the last finished tick before the loop reads
// as "stale" (stopped firing). Must exceed the cadence or it flaps stale between
// every tick, default cadence is hourly, so allow ~2 missed ticks before alarm.
const LIVENESS_STALE_MS = 150 * 60 * 1000;

function stateDir(root) {
  return path.join(root, '.atris', 'state');
}
function pulseReceiptsPath(root) {
  return path.join(stateDir(root), 'pulse_agi_loop_receipts.jsonl');
}
function scorecardsPath(root) {
  return path.join(stateDir(root), 'scorecards.jsonl');
}
function pulseCounterPath(root) {
  return path.join(stateDir(root), 'pulse.tick-count');
}
function pulseLockDir(root) {
  return path.join(stateDir(root), 'pulse.lock');
}

// --- install slot identity ---

function safeSlugPart(value) {
  const cleaned = String(value || '')
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '');
  return cleaned || 'repo';
}

function pulseRepoSlug(root) {
  const absoluteRoot = path.resolve(root || process.cwd());
  const base = safeSlugPart(path.basename(absoluteRoot));
  const hash = crypto.createHash('sha256').update(absoluteRoot).digest('hex').slice(0, 6);
  return `${base}-${hash}`;
}

function pulseStateHome(root, homeDir = userStateHome()) {
  return path.join(homeDir, '.atris', 'overnight', `pulse-${pulseRepoSlug(root)}`);
}

function pulseMarker(root) {
  return `ATRIS_PULSE_${pulseRepoSlug(root).toUpperCase().replace(/[^A-Z0-9]+/g, '_')}`;
}

function legacyPulseStateHome(homeDir = userStateHome()) {
  return path.join(homeDir, '.atris', 'overnight', LEGACY_STATE_DIRNAME);
}

function readTickScriptRoot(stateHome) {
  try {
    const script = fs.readFileSync(path.join(stateHome, 'tick.sh'), 'utf8');
    const match = script.match(/^ROOT=(?:"([^"\n]*)"|'([^'\n]*)'|([^\s\n]+))/m);
    if (!match) return null;
    return match[1] || match[2] || match[3] || null;
  } catch {
    return null;
  }
}

function legacyPulseStateMatchesRoot(root, homeDir = userStateHome()) {
  const legacyStateHome = legacyPulseStateHome(homeDir);
  const scriptRoot = readTickScriptRoot(legacyStateHome);
  if (!scriptRoot) return false;
  return path.resolve(scriptRoot) === path.resolve(root || process.cwd());
}

function resolvePulseSlot(root, options = {}) {
  const homeDir = options.homeDir || userStateHome();
  const stateHome = pulseStateHome(root, homeDir);
  const marker = pulseMarker(root);
  const legacyStateHome = legacyPulseStateHome(homeDir);
  const legacyMatches = legacyPulseStateMatchesRoot(root, homeDir);
  const hasStateHome = fs.existsSync(stateHome);
  const activeStateHome = legacyMatches && !hasStateHome ? legacyStateHome : stateHome;
  const activeMarker = legacyMatches && !hasStateHome ? PULSE_MARKER : marker;
  const markers = legacyMatches ? [marker, PULSE_MARKER] : [marker];
  return {
    slug: pulseRepoSlug(root),
    stateHome,
    marker,
    activeStateHome,
    activeMarker,
    legacyStateHome,
    legacyMarker: PULSE_MARKER,
    legacyMatches,
    markers,
  };
}

// --- receipt + scorecard building (pure) ---

function buildPulseReceipt(input = {}) {
  return {
    schema: PULSE_RECEIPT_SCHEMA,
    ts: input.ts || new Date().toISOString(),
    tick_index: input.tickIndex != null ? input.tickIndex : null,
    phase: input.phase || 'finished', // 'started' | 'finished'
    ...(Number(process.env.ATRIS_PULSE_EVERY_S) > 0 ? { every_s: Number(process.env.ATRIS_PULSE_EVERY_S) } : {}),
    ...(input.phase === 'started' ? { pid: process.pid } : {}),
    actor: input.actor || null, // 'mission_run_due' | 'noop' | ...
    actor_ok: input.actorOk != null ? input.actorOk : null,
    actor_reason: input.actorReason || null, // 'completed' | 'no_due_mission' | 'error'
    verify_cmd: input.verifyCmd || null,
    verify_passed: input.verifyPassed != null ? input.verifyPassed : null,
    changed_files: Array.isArray(input.changedFiles) ? input.changedFiles : [],
    what: input.what || null,
    elapsed_ms: input.elapsedMs != null ? input.elapsedMs : null,
    prev_tick_stale: input.prevTickStale != null ? input.prevTickStale : false,
    reward: input.reward != null ? input.reward : null,
    orb_scorecard: input.orbScorecard || null,
    improvement_candidates: Array.isArray(input.improvementCandidates) ? input.improvementCandidates : [],
    orb_ingest_error: input.orbIngestError || null,
  };
}

function buildPulseScorecardRow(input = {}) {
  return {
    schema: SCORECARD_SCHEMA,
    ts: input.ts || new Date().toISOString(),
    source: 'pulse',
    member: 'pulse',
    mode: input.mode || 'tick',
    reward: input.reward != null ? input.reward : 0,
    verify_passed: input.verifyPassed != null ? input.verifyPassed : null,
    credits_deducted: 0,
    what_shipped: input.what || null,
    files_written: Array.isArray(input.changedFiles) ? input.changedFiles : [],
    model_used: input.model || null,
    task_id: input.taskId || null,
    elapsed_ms: input.elapsedMs != null ? input.elapsedMs : null,
    orb_scorecard: input.orbScorecard || null,
    improvement_candidates: Array.isArray(input.improvementCandidates) ? input.improvementCandidates : [],
  };
}

function orbRunKey(run = {}) {
  return [run.ts, run.logPath, run.engine, run.label].map((value) => String(value || '')).join('|');
}

function orbFailureCandidate(run = {}, mode = 'orb_failure') {
  const label = String(run.label || 'unlabelled orb job');
  const engine = String(run.engine || 'unknown engine');
  const exitCode = Number.isFinite(Number(run.exitCode)) ? Number(run.exitCode) : 1;
  const logPath = String(run.logPath || '.atris/state/orb-runs/index.jsonl');
  const orphaned = mode === 'orb_orphan';
  return {
    source: 'orb',
    label,
    engine,
    exit_code: exitCode,
    log_path: logPath,
    next_task: orphaned
      ? `investigate orphaned orb job "${label}" from ${engine}; open ${logPath}`
      : `investigate failed orb job "${label}" from ${engine} exit ${exitCode}; open ${logPath}`,
  };
}

function buildOrbFailureScorecardRow(run = {}, mode = 'orb_failure') {
  const candidate = orbFailureCandidate(run, mode);
  const orphaned = mode === 'orb_orphan';
  const parsedTs = Date.parse(String(run.ts || ''));
  return {
    schema: SCORECARD_SCHEMA,
    ts: Number.isFinite(parsedTs) ? new Date(parsedTs).toISOString() : new Date().toISOString(),
    source: 'orb',
    member: 'pulse',
    mode,
    reward: -1,
    verify_passed: false,
    credits_deducted: 0,
    what_shipped: `orb job ${orphaned ? 'orphaned' : 'failed'}: ${candidate.label}`,
    files_written: [],
    model_used: candidate.engine,
    task_id: null,
    elapsed_ms: Number.isFinite(Number(run.durationMs)) ? Number(run.durationMs) : null,
    next_task_suggestion: candidate.next_task,
    orb_run_key: orbRunKey(run),
    orb_kind: run.kind || 'unknown',
    orb_engine: candidate.engine,
    orb_exit_code: candidate.exit_code,
    orb_log_path: candidate.log_path,
    orb_error: run.error || null,
  };
}

function orbSummaryForRail(scorecard) {
  return {
    days: scorecard.days,
    picks: scorecard.picks,
    dispatches: scorecard.dispatches,
    dispatches_by_kind: scorecard.dispatches_by_kind,
    dispatches_by_engine: scorecard.dispatches_by_engine,
    ok: scorecard.ok,
    fail: scorecard.fail,
    orphaned: scorecard.orphaned,
    completion_rate: scorecard.completion_rate,
    median_duration_ms: scorecard.median_duration_ms,
  };
}

function ingestOrbScorecard(root, options = {}) {
  const scorecard = readOrbScorecard(root, options);
  const existing = readJsonl(scorecardsPath(root));
  const seen = new Set(existing.filter((row) => row && row.orb_run_key).map((row) => row.orb_run_key));
  const written = [];
  const actionableRuns = [
    ...scorecard.failures.map((run) => ({ run, mode: 'orb_failure' })),
    ...scorecard.orphans.map((run) => ({ run, mode: 'orb_orphan' })),
  ];
  for (const { run, mode } of actionableRuns) {
    const row = buildOrbFailureScorecardRow(run, mode);
    if (seen.has(row.orb_run_key)) continue;
    appendScorecard(root, row);
    seen.add(row.orb_run_key);
    written.push(row);
  }
  return {
    summary: orbSummaryForRail(scorecard),
    improvement_candidates: actionableRuns.map(({ run, mode }) => orbFailureCandidate(run, mode)),
    scorecards_written: written.length,
    written,
    historical_failures: existing.filter((row) => row && row.source === 'orb' && ['orb_failure', 'orb_orphan'].includes(row.mode)).length + written.length,
  };
}

function buildInterruptedPulseReceipt(input = {}) {
  const signal = input.signal || 'signal';
  return buildPulseReceipt({
    tickIndex: input.tickIndex,
    phase: 'finished',
    actor: 'pulse_signal',
    actorOk: false,
    actorReason: String(signal).toLowerCase(),
    what: `tick interrupted by ${signal}`,
    elapsedMs: input.startedAt ? Date.now() - input.startedAt : input.elapsedMs,
    prevTickStale: input.prevTickStale,
    reward: -1,
  });
}

// The heartbeat's full composition (mirrors the /loop skill): run the due
// mission to continue an existing goal; if none is due, fall back to an
// autopilot tick, that path is where proposeCandidateHorizons AUTHORS a new
// goal at an endgame boundary. The fallback needs a worker, so skip it under
// --no-claude (goal-authoring can't happen without the model in the loop).
function shouldFallbackToAutopilot({ missionReason, autopilotFallback = true, noClaude = false } = {}) {
  if (!autopilotFallback) return false;
  if (noClaude) return false;
  return missionReason === 'no_due_mission';
}

// Reward gating mirrors the improve.js tick-5 lesson: only verified,
// work-producing ticks earn positive reward; verify failure is punished;
// a tick that produced no work scores 0. `producedWork` MUST be the tick's
// actual delta (new commit or newly-dirtied files), never the whole dirty tree.
// crediting pre-existing dirt re-rewards the same change every tick (the reward
// inflation bug). The caller computes producedWork from a before/after snapshot.
//
// A crashed engine must also score -1. Before this, a hard `mission error` tick
// produced no work and ran no verifier, so it scored 0, indistinguishable from
// a healthy idle tick. The 2026-07-16 heartbeat death proved the cost: 25
// consecutive error ticks left reward_sum flat, nothing escalated, and the loop
// stopped with a ledger that still read green. `actorReason: 'error'` is a
// failure, not a rest.
function scoreTick({ verifyPassed, producedWork, actorOk, actorReason } = {}) {
  if (verifyPassed === false) return -1;
  if (actorOk === false && actorReason === 'error') return -1;
  if (!producedWork) return 0;
  return verifyPassed === true ? 1 : 0;
}

// Only write a scorecard when there is signal. A pure no-op tick still leaves a
// pulse receipt (for liveness) but must not spam the reward channel with noise.
function shouldWriteScorecard({ reward } = {}) {
  return reward !== 0;
}

// --- non-git work detection ---
//
// A workspace without .git made producedWork permanently false (git snapshots
// return an empty delta), so every tick scored 0 regardless of what the engine
// wrote, the loop was blind, not idle. When git is absent, pulse falls back to
// a filesystem snapshot: path → mtime+size, excluding churn dirs.

const FS_SNAPSHOT_SKIP = new Set(['.git', 'node_modules', '.atris']);
const FS_SNAPSHOT_MAX_ENTRIES = 20000;

function fsSnapshot(root) {
  const entries = new Map();
  const walk = (dir, rel) => {
    if (entries.size >= FS_SNAPSHOT_MAX_ENTRIES) return;
    let names;
    try {
      names = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const d of names) {
      if (entries.size >= FS_SNAPSHOT_MAX_ENTRIES) return;
      if (FS_SNAPSHOT_SKIP.has(d.name)) continue;
      const abs = path.join(dir, d.name);
      const r = rel ? `${rel}/${d.name}` : d.name;
      if (d.isDirectory()) walk(abs, r);
      else if (d.isFile()) {
        try {
          const st = fs.statSync(abs);
          entries.set(r, `${st.mtimeMs}:${st.size}`);
        } catch {}
      }
    }
  };
  walk(root, '');
  return entries;
}

// New or modified files between two fsSnapshots. Deletions are ignored, the
// signal we need is "did the tick author anything", not a full diff.
function diffFsSnapshots(before, after) {
  const changed = [];
  for (const [rel, sig] of after) {
    if (before.get(rel) !== sig) changed.push(rel);
  }
  return changed.sort();
}

// The verify default must match the workspace. Defaulting to `npm test` in a
// root with no package.json guaranteed -1 on any productive tick; a package.json
// with no "test" script did the same (18 straight -1 ticks in atrisos-backend).
function defaultVerifyCmd(root) {
  const pkgPath = path.join(root, 'package.json');
  if (!fs.existsSync(pkgPath)) return null;
  try {
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    return pkg && pkg.scripts && typeof pkg.scripts.test === 'string' ? 'npm test' : null;
  } catch {
    return null;
  }
}

// --- ghost / stale detection (pure) ---

// A tick can take most of an hour (a campaign push gets 50 minutes), so one
// that has not finished is only a ghost once its process is gone. This process
// asks before its own tick starts, so its own number is an old one used again.
function pidRuns(pid) {
  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) return false;
  try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; }
}

function tickRunning(receipt, now = Date.now()) {
  return receipt.phase === 'started' && now - Date.parse(receipt.ts) < LIVENESS_STALE_MS && pidRuns(receipt.pid);
}

// Pair started+finished by tick_index; any 'started' with no 'finished' partner
// is a tick that crashed mid-run, exactly the silent-runner-death failure mode.
function findOrphanStarts(receipts) {
  if (!Array.isArray(receipts)) return [];
  const finished = new Set();
  for (const r of receipts) {
    if (r && r.phase === 'finished' && r.tick_index != null) finished.add(r.tick_index);
  }
  const orphans = [];
  for (const r of receipts) {
    if (r && r.phase === 'started' && r.tick_index != null && !finished.has(r.tick_index) && !tickRunning(r)) {
      orphans.push(r.tick_index);
    }
  }
  return orphans;
}

// Liveness reflects the LATEST tick only. A historical orphan (a crash that was
// later recovered by a finished tick) is surfaced in the feed via
// findOrphanStarts, but must NOT make a recovered loop read as dead forever.
function detectStaleTick(receipts, now = Date.now(), staleMs = LIVENESS_STALE_MS) {
  if (!Array.isArray(receipts) || receipts.length === 0) {
    return { stale: false, reason: 'no_receipts' };
  }
  const last = receipts[receipts.length - 1];
  if (last && tickRunning(last, now)) return { stale: false, reason: 'running' };
  if (last && last.phase === 'started') {
    // the most recent thing we did was start a tick that never finished
    return { stale: true, reason: 'started_without_finish', tick_index: last.tick_index };
  }
  const lastMs = Date.parse(last && last.ts ? last.ts : '');
  // A heartbeat set to every few hours or once a day is late only by its own pace.
  if (Number.isFinite(lastMs) && now - lastMs > Math.max(staleMs, (Number(last.every_s) || 0) * 2500)) {
    return { stale: true, reason: 'last_tick_too_old', age_ms: now - lastMs };
  }
  return { stale: false, reason: 'fresh' };
}

// --- summarize (pure) ---

function summarizePulse(receipts, now = Date.now()) {
  const all = Array.isArray(receipts) ? receipts : [];
  const finished = all.filter((r) => r && r.phase === 'finished');
  const rewardSum = finished.reduce((a, r) => a + (Number(r.reward) || 0), 0);
  const last = finished.length ? finished[finished.length - 1] : null;
  return {
    total_ticks: finished.length,
    reward_sum: rewardSum,
    verify_pass: finished.filter((r) => r.verify_passed === true).length,
    verify_fail: finished.filter((r) => r.verify_passed === false).length,
    last_tick_ts: last ? last.ts : null,
    last_verify_passed: last ? last.verify_passed : null,
    orphan_ticks: findOrphanStarts(all),
    stale: detectStaleTick(all, now),
  };
}

// --- IO helpers ---

function appendJsonl(file, row) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, `${JSON.stringify(row)}\n`, 'utf8');
  return file;
}

function readJsonl(file) {
  if (!fs.existsSync(file)) return [];
  const out = [];
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      out.push(JSON.parse(trimmed));
    } catch {
      // skip foreign / partial rows
    }
  }
  return out;
}

function shellSingleQuote(value) {
  return `'${String(value || '').replace(/'/g, "'\\''")}'`;
}

function normalizeCronCadence(value = DEFAULT_CADENCE_CRON) {
  const raw = String(value || DEFAULT_CADENCE_CRON).trim();
  if (!raw) return DEFAULT_CADENCE_CRON;
  if (raw.toLowerCase() === 'hourly') return DEFAULT_CADENCE_CRON;
  if (raw.toLowerCase() === 'daily') return '23 2 * * *';
  if (raw.split(/\s+/).length === 5) return raw;

  const minutes = raw.match(/^(\d+)\s*(m|min|mins|minute|minutes)$/i);
  if (minutes) {
    const n = Number(minutes[1]);
    if (Number.isInteger(n) && n >= 1 && n <= 59) return `*/${n} * * * *`;
    throw new Error(`invalid cadence "${raw}": minute cadence must be 1m-59m or a 5-field cron`);
  }

  const hours = raw.match(/^(\d+)\s*(h|hr|hrs|hour|hours)$/i);
  if (hours) {
    const n = Number(hours[1]);
    if (Number.isInteger(n) && n >= 1 && n <= 23) return `23 */${n} * * *`;
    if (n === 24) return '23 0 * * *';
    throw new Error(`invalid cadence "${raw}": hour cadence must be 1h-24h or a 5-field cron`);
  }

  throw new Error(`invalid cadence "${raw}": use 13m, 2h, hourly, daily, or a 5-field cron`);
}

function normalizeExpiryDuration(input = {}) {
  const hasHours = input.hours !== undefined && input.hours !== null && String(input.hours).trim() !== '';
  if (hasHours) {
    const hours = Number(input.hours);
    if (Number.isFinite(hours) && hours > 0) {
      return {
        source: 'hours',
        hours,
        days: null,
        seconds: Math.ceil(hours * 60 * 60),
      };
    }
    throw new Error(`invalid hours "${input.hours}": use a positive number of hours`);
  }

  const rawDays = input.days === undefined || input.days === null || String(input.days).trim() === ''
    ? 7
    : input.days;
  const days = Number(rawDays);
  if (Number.isFinite(days) && days > 0) {
    return {
      source: 'days',
      hours: null,
      days,
      seconds: Math.ceil(days * 24 * 60 * 60),
    };
  }
  throw new Error(`invalid days "${rawDays}": use a positive number of days`);
}

function runnerEnvAliasExport({ genericName, legacyName, value }) {
  if (!value) return '';
  return [
    `if [ -z "\${${genericName}:-}" ]; then`,
    `  if [ -n "\${${legacyName}:-}" ]; then`,
    `    export ${genericName}="\${${legacyName}}"`,
    '  else',
    `    export ${genericName}=${shellSingleQuote(value)}`,
    '  fi',
    'fi',
    `[ -n "\${${legacyName}:-}" ] || export ${legacyName}="\${${genericName}}"`,
  ].join('\n');
}

function readPulseReceipts(root) {
  return readJsonl(pulseReceiptsPath(root));
}
function appendPulseReceipt(root, receipt) {
  return appendJsonl(pulseReceiptsPath(root), receipt);
}
function appendScorecard(root, row) {
  return appendJsonl(scorecardsPath(root), row);
}

function nextTickIndex(root) {
  const file = pulseCounterPath(root);
  let n = 0;
  try {
    n = parseInt(fs.readFileSync(file, 'utf8').trim(), 10) || 0;
  } catch {}
  n += 1;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, String(n), 'utf8');
  } catch {}
  return n;
}

// Lock prevents overlapping ticks. A lock older than staleMs is stolen (and the
// theft is reported so the orphaned tick surfaces instead of blocking forever),
// unless its tick is still working; one whose process died is taken at once.
function acquireLock(root, now = Date.now(), staleMs = STALE_TICK_MS) {
  const dir = pulseLockDir(root);
  // The lock dir itself is created non-recursively (atomic), but its parent
  // (.atris/state) must exist first or a fresh workspace can never acquire it.
  try { fs.mkdirSync(path.dirname(dir), { recursive: true }); } catch {}
  try {
    fs.mkdirSync(dir, { recursive: false });
    try {
      fs.writeFileSync(path.join(dir, 'pid'), String(process.pid), 'utf8');
    } catch {}
    return { acquired: true, stale: false };
  } catch {
    let ageMs = Infinity;
    try {
      ageMs = now - fs.statSync(dir).mtimeMs;
    } catch {}
    let owner = 0;
    try { owner = Number(fs.readFileSync(path.join(dir, 'pid'), 'utf8')); } catch {}
    const died = owner > 0 && owner !== process.pid && !pidRuns(owner);
    const limit = pidRuns(owner) ? LIVENESS_STALE_MS : staleMs;
    if (died || ageMs > limit) {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
        fs.mkdirSync(dir, { recursive: false });
        fs.writeFileSync(path.join(dir, 'pid'), String(process.pid), 'utf8');
        return { acquired: true, stale: true, ageMs };
      } catch {}
    }
    return { acquired: false, stale: false, ageMs };
  }
}

function releaseLock(root) {
  try {
    fs.rmSync(pulseLockDir(root), { recursive: true, force: true });
  } catch {}
}

// --- scheduled tick script + launchd plist (pure string generation) ---

// Minimal shell wrapper modeled on the proven commander tick.sh: deadline
// self-removal, then hand off to `atris pulse tick` (all real logic lives in JS,
// testable, not duplicated in shell). The wrapper only owns scheduling concerns.
function buildTickScript(opts = {}) {
  const {
    root,
    atrisBin = 'atris',
    stateHome,
    deadlineEpoch,
    marker = PULSE_MARKER,
    model = DEFAULT_CLAUDE_RUNNER_MODEL,
    runnerProfile = '',
    runnerBin = '',
    runnerCommandTemplate = '',
    verifyCmd = 'npm test',
    pathDirs = [],
    launchLabel = '',
    launchPlistPath = '',
    tickFlags = [],
    everySeconds = 3600,
  } = opts;
  if (!root) throw new Error('buildTickScript: root is required');
  if (!stateHome) throw new Error('buildTickScript: stateHome is required');
  if (!deadlineEpoch) throw new Error('buildTickScript: deadlineEpoch is required');
  // A null verifyCmd (e.g. non-npm workspace) omits --verify so the tick
  // resolves the workspace-appropriate default at run time.
  const safeVerify = verifyCmd == null ? null : String(verifyCmd).replace(/'/g, "'\\''");
  const runnerModelExport = runnerEnvAliasExport({
    genericName: 'ATRIS_RUNNER_MODEL',
    legacyName: 'ATRIS_CLAUDE_MODEL',
    value: model,
  });
  const runnerProfileExport = runnerProfile
    ? `[ -n "\${ATRIS_RUNNER_PROFILE:-}" ] || export ATRIS_RUNNER_PROFILE=${shellSingleQuote(runnerProfile)}`
    : '';
  const runnerBinExport = runnerEnvAliasExport({
    genericName: 'ATRIS_RUNNER_BIN',
    legacyName: 'ATRIS_CLAUDE_BIN',
    value: runnerBin,
  });
  const runnerCommandTemplateExport = runnerEnvAliasExport({
    genericName: 'ATRIS_RUNNER_COMMAND_TEMPLATE',
    legacyName: 'ATRIS_CLAUDE_COMMAND_TEMPLATE',
    value: runnerCommandTemplate,
  });
  // Cron runs with a minimal PATH. The engine spawns `claude`/`node`/`git` by
  // bare name, so we must prepend their real locations or every tick silently
  // fails to spawn the worker (looks alive, never improves). pathDirs are the
  // resolved bin dirs (claude, node, atris, homebrew) discovered at install.
  const dirs = Array.from(new Set([
    ...pathDirs.filter(Boolean),
    '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin',
  ]));
  const pathExport = `export PATH="${dirs.join(':')}:$PATH"`;
  return `#!/bin/bash
set -u

ROOT="${root}"
ATRIS="${atrisBin}"
STATE="${stateHome}"
LOG_DIR="$STATE/logs"
DEADLINE_EPOCH="${deadlineEpoch}"
MARKER="${marker}"
LAUNCH_LABEL="${launchLabel}"
LAUNCH_PLIST="${launchPlistPath}"

# Claude Max subscription auth comes from the macOS keychain. An API key would
# override it and route autonomous work onto metered API billing.
unset ANTHROPIC_API_KEY

# launchd has a minimal PATH; restore the dirs the engine's bare-name spawns need.
${pathExport}

mkdir -p "$LOG_DIR"

now="$(date +%s)"
if [ "$now" -ge "$DEADLINE_EPOCH" ]; then
  if [ -n "$LAUNCH_LABEL" ]; then
    launchctl bootout "gui/$(id -u)/$LAUNCH_LABEL" 2>/dev/null || true
    [ -n "$LAUNCH_PLIST" ] && rm -f "$LAUNCH_PLIST"
  fi
  # Only a table that was read is written back: a failed read must not empty it.
  table="$(crontab -l 2>/dev/null)" && printf '%s\\n' "$table" | grep -v "$MARKER" | crontab - 2>/dev/null || true
  echo "$(date -Iseconds) pulse expired; removed scheduler" >> "$LOG_DIR/control.log"
  expired_at="$(date -Iseconds)"
  journal_year="$(date +%Y)"
  journal_day="$(date +%F)"
  journal_file="$ROOT/atris/logs/$journal_year/$journal_day.md"
  mkdir -p "$ROOT/atris/logs/$journal_year" || true
  printf '%s pulse heartbeat expired; renew with: atris pulse install\\n' "$expired_at" >> "$journal_file" || true
  mkdir -p "$ROOT/.atris/state" || true
  printf '{"expired_at":"%s","state_home":"%s","renew_command":"atris pulse install"}\\n' "$expired_at" "$STATE" >> "$ROOT/.atris/state/pulse-expired.json" || true
  exit 0
fi

stamp="$(date +"%Y%m%d-%H%M%S")"
log="$LOG_DIR/$stamp.log"

cd "$ROOT" || { echo "$(date -Iseconds) ROOT missing" >> "$LOG_DIR/control.log"; exit 1; }

# Autonomous ticks use the pinned default unless the installer supplied a model.
# Operators can still override per install with --model or env.
${runnerModelExport}
${runnerProfileExport}
${runnerBinExport}
${runnerCommandTemplateExport}
export ATRIS_SKIP_UPDATE_CHECK=1
export ATRIS_PULSE_EVERY_S=${everySeconds}

"$ATRIS" pulse tick --json${tickFlags.filter((f) => /^--[a-z-]+$/.test(f)).map((f) => ` ${f}`).join('')}${safeVerify == null ? '' : ` --verify '${safeVerify}'`} >> "$log" 2>&1
tick_status=$?

# runDaily no-ops via last_run_date after the first daily run.
# hourly invocation is safe because repeated calls do no work.
"$ATRIS" experiments daily >> "$log" 2>&1 || true
echo "done: $(date -Iseconds) exit=$tick_status" >> "$log"

# Ticks commit locally but nothing reaches the remote without this: push any
# commits the loop has landed since the last successful push.
if [ -e "$ROOT/.git" ]; then
  branch="$(git -C "$ROOT" rev-parse --abbrev-ref HEAD 2>/dev/null)"
  if [ -n "$branch" ] && [ "$branch" != "HEAD" ]; then
    ahead="$(git -C "$ROOT" rev-list --count "origin/$branch..$branch" 2>/dev/null || echo 0)"
    if [ "$ahead" -gt 0 ]; then
      git -C "$ROOT" push origin "$branch" >> "$log" 2>&1
      echo "pushed $ahead commit(s) to origin/$branch: $(date -Iseconds)" >> "$log"
    fi
  fi
fi
`;
}

function xmlEscape(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function launchIntervalFromCadence({ cadenceMinutes, cron } = {}) {
  const minutes = Number(cadenceMinutes);
  if (Number.isInteger(minutes) && minutes > 0) return { seconds: minutes * 60, fallback: false };
  const normalized = normalizeCronCadence(cron || DEFAULT_CADENCE_CRON);
  const everyMinutes = normalized.match(/^\*\/(\d+) \* \* \* \*$/);
  if (everyMinutes) return { seconds: Number(everyMinutes[1]) * 60, fallback: false };
  if (/^\d+ \* \* \* \*$/.test(normalized)) return { seconds: 3600, fallback: false };
  // Every few hours, or once a day: launchd takes the clock times themselves.
  const [, minute, step, hour] = normalized.match(/^([0-5]?\d) (?:\*\/([1-9]\d?)|([01]?\d|2[0-3])) \* \* \*$/) || [];
  if (minute) {
    const hours = hour ? [Number(hour)] : Array.from({ length: Math.ceil(24 / step) }, (_, i) => i * step);
    return { seconds: hour ? 86400 : step * 3600, fallback: false, at: hours.map((h) => ({ hour: h, minute: Number(minute) })) };
  }
  return { seconds: 3600, fallback: true };
}

function buildLaunchAgentPlist(opts = {}) {
  const { label, scriptPath, stateHome } = opts;
  if (!label) throw new Error('buildLaunchAgentPlist: label is required');
  if (!scriptPath) throw new Error('buildLaunchAgentPlist: scriptPath is required');
  if (!stateHome) throw new Error('buildLaunchAgentPlist: stateHome is required');
  const { seconds, at } = launchIntervalFromCadence(opts);
  const when = at
    ? `<key>StartCalendarInterval</key>\n  <array>${at.map((t) => `<dict><key>Hour</key><integer>${t.hour}</integer><key>Minute</key><integer>${t.minute}</integer></dict>`).join('')}</array>`
    : `<key>StartInterval</key><integer>${seconds}</integer>`;
  const logPath = path.join(stateHome, 'logs', 'launchd.log');
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${xmlEscape(label)}</string>
  <key>ProgramArguments</key>
  <array><string>/bin/bash</string><string>${xmlEscape(scriptPath)}</string></array>
  ${when}
  <key>AbandonProcessGroup</key><true/>
  <key>StandardOutPath</key><string>${xmlEscape(logPath)}</string>
  <key>StandardErrorPath</key><string>${xmlEscape(logPath)}</string>
</dict>
</plist>
`;
}

function buildCrontabLine(opts = {}) {
  const { cron = DEFAULT_CADENCE_CRON, scriptPath, marker = PULSE_MARKER } = opts;
  if (!scriptPath) throw new Error('buildCrontabLine: scriptPath is required');
  return `${normalizeCronCadence(cron)} ${scriptPath} # ${marker}`;
}

module.exports = {
  PULSE_RECEIPT_SCHEMA,
  SCORECARD_SCHEMA,
  PULSE_MARKER,
  DEFAULT_CADENCE_CRON,
  STALE_TICK_MS,
  stateDir,
  legacyPulseStateHome,
  resolvePulseSlot,
  pulseReceiptsPath,
  scorecardsPath,
  buildPulseReceipt,
  buildPulseScorecardRow,
  buildInterruptedPulseReceipt,
  ingestOrbScorecard,
  scoreTick,
  fsSnapshot,
  diffFsSnapshots,
  defaultVerifyCmd,
  normalizeExpiryDuration,
  shouldWriteScorecard,
  shouldFallbackToAutopilot,
  findOrphanStarts,
  detectStaleTick,
  summarizePulse,
  appendJsonl,
  readJsonl,
  readPulseReceipts,
  appendPulseReceipt,
  appendScorecard,
  nextTickIndex,
  acquireLock,
  releaseLock,
  buildTickScript,
  buildLaunchAgentPlist,
  launchIntervalFromCadence,
  buildCrontabLine,
  normalizeCronCadence,
};
