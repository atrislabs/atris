'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawnSync } = require('child_process');
const { localDay } = require('../lib/local-day');

const autoland = require('../lib/autoland');
const toolPath = require('../lib/tool-path');
const { gateForHuman, plainLandingReason } = require('../lib/voice-gate');
const { evaluateAutoAccept } = require('../lib/auto-accept-certified');
const { sweepEngineAskReceipts, sweepFleetReceipts } = require('../lib/engine-receipt-sweep');
const { acquireFileLock } = require('../lib/file-lock');
const { readSshAgents, findLeakedSshAgents, findAgentStartLines, agentStartLineText, stopLeakedSshAgents, closeLostRuns, readResourceHistory, errorReason, leakGrowthNote } = require('../lib/engine-resource');
const { validateRecentAskReceipts } = require('../lib/engine-validate');
const { operatorReady, hasAgentJargon, explainResult } = autoland;
const MISSION_AUTO_VERIFY_STATUSES = new Set(['planning', 'paused', 'ready']);
const CLOSED_TASK_STATUSES = new Set(['done', 'archived']);
const MAX_MISSION_AUTO_VERIFY_PER_TICK = 3;

function repoRoot(cwd = process.cwd()) {
  const result = spawnSync('git', ['rev-parse', '--show-toplevel'], { cwd, encoding: 'utf8' });
  if (result.status !== 0) return cwd;
  return result.stdout.trim() || cwd;
}

function projectName(root) {
  return path.basename(root);
}

function missionReasonBreakdown(rows, fallback = 'stale') {
  const tally = {};
  for (const row of rows || []) {
    const reason = String(row?.reason || row?.pause_reason || fallback).trim() || fallback;
    tally[reason] = (tally[reason] || 0) + 1;
  }
  return tally;
}

function mergeReasonBreakdown(left = {}, right = {}) {
  const merged = { ...(left && typeof left === 'object' ? left : {}) };
  for (const [reason, count] of Object.entries(right || {})) {
    merged[reason] = (Number(merged[reason]) || 0) + (Number(count) || 0);
  }
  return merged;
}

function mergeHeldMissions(left = {}, held = []) {
  const merged = { ...(left && typeof left === 'object' ? left : {}) };
  for (const row of held || []) {
    if (!row || !row.id) continue;
    merged[row.id] = {
      id: row.id,
      owner: row.owner || null,
      objective: row.objective || '',
      reason: row.reason || 'operator-required',
      resume_command: row.resume_command || `atris mission run ${row.id}`,
    };
  }
  return merged;
}

function recordJanitorState(state, { stopped = [], held = [], worktrees = 0 } = {}) {
  const stoppedCount = Array.isArray(stopped) ? stopped.length : Number(stopped) || 0;
  const heldRows = Array.isArray(held) ? held : [];
  const worktreeCount = Number(worktrees) || 0;
  if (!stoppedCount && !heldRows.length && !worktreeCount) return;
  const prior = state.janitor && typeof state.janitor === 'object' ? state.janitor : {};
  const missionHolds = mergeHeldMissions(prior.mission_holds, heldRows);
  const missionStopReasons = mergeReasonBreakdown(prior.mission_stop_reasons, missionReasonBreakdown(stopped, 'stale'));
  state.janitor = {
    ...prior,
    missions_stopped: (Number(prior.missions_stopped) || 0) + stoppedCount,
    worktrees_reaped: (Number(prior.worktrees_reaped) || 0) + worktreeCount,
    ...(Object.keys(missionStopReasons).length ? { mission_stop_reasons: missionStopReasons } : {}),
    ...(Object.keys(missionHolds).length ? { mission_holds: missionHolds, missions_held: Object.keys(missionHolds).length } : {}),
  };
}

// The digest's "next, if you agree" section: top candidate moves from Atris
// state, each with the member best suited to own it. Moves that can't explain
// themselves are counted, not shown. Never blocks the digest.
function missionHasBudgetRemaining(mission, nowMs = Date.now()) {
  if (mission?.budget_contract?.policy !== 'spend_full_budget') return false;
  const seconds = Number(mission?.budget_contract?.requested_seconds || mission?.max_wall_seconds || 0);
  const startedMs = Date.parse(mission?.started_at || mission?.created_at || mission?.updated_at || '');
  return Number.isFinite(seconds) && seconds > 0
    && Number.isFinite(startedMs) && startedMs + seconds * 1000 > nowMs;
}

function normalizedMissionObjective(mission) {
  return String(mission?.objective || '').trim().toLowerCase().replace(/\s+/g, ' ');
}

function digestNextMoves(root) {
  try {
    const { nextMoves } = require('../lib/next-moves');
    const { resolveFunctionalOwner } = require('../lib/functional-owner');
    const { listMissions } = require('./mission');
    const missionRows = listMissions(root) || [];
    const missions = new Map(missionRows.map((mission) => [mission.id, mission]));
    const activeBudgetObjectives = new Set(missionRows
      .filter((mission) => missionHasBudgetRemaining(mission))
      .map(normalizedMissionObjective)
      .filter(Boolean));
    const all = (nextMoves(root, 5) || [])
      .filter((move) => move && move.title)
      .filter((move) => {
        if (move.kind !== 'mission_ready') return true;
        const mission = missions.get(move.ref);
        return !missionHasBudgetRemaining(mission)
          && !activeBudgetObjectives.has(normalizedMissionObjective(mission));
      });
    const explainable = all.filter((move) => move.kind === 'mission_ready' || operatorReady(move.title));
    const ready = explainable.slice(0, 3).map((move) => {
      let owner = null;
      const mission = move.kind === 'mission_ready' ? missions.get(move.ref) : null;
      if (mission?.owner) owner = mission.owner;
      else {
        try { owner = resolveFunctionalOwner({ title: move.title, root })?.owner || null; } catch {}
      }
      return { title: move.title, owner, kind: move.kind || null, label: move.label || null };
    });
    return { moves: ready, unexplained: all.length - explainable.length };
  } catch {
    return { moves: [], unexplained: 0 };
  }
}

function flag(args, name, fallback = '') {
  const idx = args.indexOf(name);
  if (idx !== -1) return args[idx + 1] || fallback;
  const prefix = `${name}=`;
  const inline = args.find((arg) => typeof arg === 'string' && arg.startsWith(prefix));
  if (inline !== undefined) return inline.slice(prefix.length) || fallback;
  return fallback;
}

function hasFlagOption(args, name) {
  const prefix = `${name}=`;
  return args.some((arg) => arg === name || (typeof arg === 'string' && arg.startsWith(prefix)));
}

function runOwnCli(root, cliArgs, timeoutMs = 300000) {
  // Always spawn the bin this module shipped with. Resolving through the
  // target root or a global `atris` breaks whenever the tick runs a project
  // that isn't the CLI repo on a machine without a global install (CI, cron).
  const bin = path.resolve(__dirname, '..', 'bin', 'atris.js');
  return spawnCapture([bin, ...cliArgs], { cwd: root, timeoutMs });
}

// spawnSync keeps 1 MB of stdout by default and kills the child past it
// (ENOBUFS). A certify-and-land sweep over 150+ review rows prints more than
// that, so the accept step read as unreadable on most ticks. Allow 64 MB.
const OWN_CLI_MAX_BUFFER = 64 * 1024 * 1024;

function spawnCapture(nodeArgs, { cwd, timeoutMs = 300000 } = {}) {
  const result = spawnSync(process.execPath, nodeArgs, { cwd, encoding: 'utf8', timeout: timeoutMs, maxBuffer: OWN_CLI_MAX_BUFFER });
  return {
    status: result.status,
    stdout: String(result.stdout || ''),
    stderr: String(result.stderr || ''),
    error_code: result.error && result.error.code ? result.error.code : null,
    signal: result.signal || null,
    timeout_ms: timeoutMs,
  };
}

// The accept sweep walks every pending-review row under --all, so a fixed
// 300s child timeout kills a real backlog mid-accept. Size the window from
// the queue: roughly 8s a row on top of a 60s floor, never under the old
// 300s default, capped at 25min.
function acceptSweepTimeoutMs(pendingRows) {
  return Math.min(1500000, Math.max(300000, 60000 + pendingRows * 8000));
}

// A killed child truncates stdout and often leaves stderr empty, so the
// spawn failure itself is the first thing to name. Without this a timed-out
// sweep reports "output unreadable" forever.
function describeAcceptKillCause(accept) {
  if (accept.error_code === 'ETIMEDOUT') return `auto-accept timed out at ${accept.timeout_ms}ms`;
  if (accept.error_code) return `auto-accept spawn failed: ${accept.error_code}`;
  if (accept.signal) return `auto-accept killed by ${accept.signal}`;
  return null;
}

function readProjection(root) {
  try {
    const raw = fs.readFileSync(path.join(root, '.atris', 'state', 'tasks.projection.json'), 'utf8');
    const projection = JSON.parse(raw);
    return Array.isArray(projection.tasks) ? projection.tasks : [];
  } catch (err) {
    return [];
  }
}

function readAcceptedTaskHistory(root, fallbackTasks = [], dbPath = undefined) {
  try {
    const taskDb = require('../lib/task-db');
    const db = taskDb.open(dbPath);
    const rows = taskDb.listTasks(db, { workspaceRoot: root });
    return taskDb.withTaskDisplayRefs(rows);
  } catch {
    return fallbackTasks;
  }
}

function digestStoryRows(accepted, acceptedTasks) {
  const byRef = new Map((acceptedTasks || []).map((task) => [task.display_id || task.legacy_ref || task.id, task]));
  return (accepted?.auto || []).map((item) => {
    const summary = autoland.digestLine(item);
    if (!summary || !operatorReady(summary)) return null;
    const task = byRef.get(item.ref);
    const candidates = [
      task?.review?.landing?.happened || task?.metadata?.landing_happened || '',
      item.result,
      item.happened,
      autoland.clarify(item.title, 160),
      summary,
    ].map((candidate) => autoland.historicalLandingText(candidate, 160));
    return { item, story: candidates.find((candidate) => operatorReady(candidate)) || summary };
  }).filter(Boolean);
}

function compactId(value) {
  return String(value || '').trim();
}

function taskIdentityRefs(task) {
  return [
    task?.id,
    task?.display_id,
    task?.legacy_ref,
    task?.ref,
    task?.task_id,
    task?.metadata?.task_id,
    task?.metadata?.display_id,
    task?.metadata?.ref,
  ].map(compactId).filter(Boolean);
}

function taskGoalRefs(task) {
  return [
    task?.goal_id,
    task?.goalId,
    task?.mission_id,
    task?.missionId,
    task?.metadata?.goal_id,
    task?.metadata?.goalId,
    task?.metadata?.mission_id,
    task?.metadata?.missionId,
    task?.metadata?.goal?.id,
  ].map(compactId).filter(Boolean);
}

function missionTaskRefs(mission) {
  return [
    ...(Array.isArray(mission?.task_ids) ? mission.task_ids : []),
    mission?.task_id,
    mission?.current_task_id,
    mission?.task_ref,
    mission?.xp_task?.task_id,
    mission?.xp_task?.ref,
  ].map(compactId).filter(Boolean);
}

function attachedTasksForMission(mission, tasks) {
  const missionId = compactId(mission?.id);
  const taskRefs = new Set(missionTaskRefs(mission));
  return (tasks || []).filter((task) => {
    if (missionId && taskGoalRefs(task).includes(missionId)) return true;
    if (taskRefs.size === 0) return false;
    return taskIdentityRefs(task).some((ref) => taskRefs.has(ref));
  });
}

function taskIsClosed(task) {
  return CLOSED_TASK_STATUSES.has(String(task?.status || '').trim().toLowerCase());
}

function missionHasVerifier(mission) {
  return Boolean(String(mission?.verifier || mission?.effective_verifier || '').trim());
}

function missionReadyForClosedTaskVerify(mission, tasks) {
  const status = String(mission?.status || '').trim().toLowerCase();
  if (!MISSION_AUTO_VERIFY_STATUSES.has(status)) return false;
  if (!missionHasVerifier(mission)) return false;
  if (mission?.verifier_result?.passed === true) return false;
  const attached = attachedTasksForMission(mission, tasks);
  return attached.length > 0 && attached.every(taskIsClosed);
}

function parseMissionVerifyResult(id, result) {
  let payload = null;
  try {
    payload = JSON.parse(result.stdout || '{}');
  } catch {}
  const verifier = payload?.verifier_result || null;
  const passed = verifier ? verifier.passed === true : null;
  return {
    id,
    result: passed === true ? 'passed' : passed === false ? 'failed' : (payload?.action || (result.status === 0 ? 'tick_recorded' : 'tick_failed')),
    status: payload?.mission?.status || null,
    receipt_path: payload?.receipt_path || null,
    exit_status: result.status,
  };
}

function verifyClosedTaskMissions(root, tasks, { limit = MAX_MISSION_AUTO_VERIFY_PER_TICK } = {}) {
  const verified = [];
  const errors = [];
  let candidates = [];
  try {
    const { listMissions } = require('./mission');
    candidates = listMissions(root).filter((mission) => missionReadyForClosedTaskVerify(mission, tasks)).slice(0, limit);
  } catch (err) {
    return {
      verified,
      errors: [{ error: String((err && err.message) || err).slice(0, 200) }],
    };
  }

  for (const mission of candidates) {
    const result = runOwnCli(root, [
      'mission',
      'tick',
      mission.id,
      '--verify',
      '--yes',
      '--full',
      '--summary',
      'The linked repair tasks are closed, so the mission check ran again.',
      '--json',
    ]);
    const outcome = parseMissionVerifyResult(mission.id, result);
    verified.push(outcome);
    if (result.status !== 0 || outcome.result === 'failed' || outcome.result === 'tick_failed') {
      errors.push({
        id: mission.id,
        result: outcome.result,
        status: result.status,
        stderr: String(result.stderr || '').slice(0, 200),
        stdout: String(result.stdout || '').slice(-500),
      });
    }
  }
  return { verified, errors };
}

function landSummarySafe(root) {
  try {
    return require('./land').landSummary(root);
  } catch (err) {
    return null;
  }
}

function refreshLandingRefs(root) {
  const remotes = spawnSync('git', ['remote'], { cwd: root, encoding: 'utf8', timeout: 10000 });
  if (remotes.status !== 0 || !remotes.stdout.split(/\r?\n/).includes('origin')) return;
  // One round-trip for both; a missing branch doesn't fail the other with a
  // multi-ref fetch on any git that supports it, and fetch errors are ignored
  // here anyway.
  const both = spawnSync('git', ['fetch', 'origin', 'master', 'main'], { cwd: root, encoding: 'utf8', timeout: 30000 });
  if (both.status === 0) return;
  for (const branch of ['master', 'main']) {
    spawnSync('git', ['fetch', 'origin', branch], { cwd: root, encoding: 'utf8', timeout: 30000 });
  }
}

function sweepLanding(root, { ttlDays, staleHours, now = Date.now(), refresh = true } = {}) {
  if (refresh) refreshLandingRefs(root);
  const { collectBoard, reap } = require('./land');
  // The summary needs only branch staleness. Reap checks each eligible copy
  // for local changes before bundling and again before removal.
  const beforeBoard = collectBoard(root, { ttlDays, staleHours, now, light: true });
  const stale = beforeBoard.branches
    .filter((b) => b.state === 'active' && b.stale)
    .sort((a, b) => b.activityHours - a.activityHours)
    .map((b) => ({
      name: b.name,
      ahead: b.ahead,
      ageHours: b.ageHours,
      activityHours: b.activityHours,
    }));
  const reaped = reap(root, {
    ttlDays,
    staleHours,
    remote: false,
    includeDetached: false,
    automatic: true,
    now,
    by: 'atris autoland',
  });
  const afterBoard = collectBoard(root, { ttlDays, staleHours, now, light: true });
  const human = [];
  for (const kept of reaped.keptWorktrees || []) {
    if (String(kept).includes('(fresh_worktree_grace)')) continue;
    if (String(kept).includes('(current_checkout)')) continue;
    human.push(String(kept));
  }
  for (const moved of reaped.keptMovedBranches || []) human.push(`${moved} moved during cleanup`);
  if (reaped.bundleError) human.push(`backup failed: ${reaped.bundleError}`);
  return {
    at: new Date(now).toISOString(),
    before: beforeBoard.summary,
    after: afterBoard.summary,
    stale,
    human,
    reaped: {
      branches: reaped.deletedBranches.length,
      worktrees: reaped.removedWorktrees.length,
      bundle: reaped.bundle,
      patches: reaped.patches.length,
      untracked: (reaped.untracked || []).length,
      bundleError: reaped.bundleError || null,
      keptWorktrees: reaped.keptWorktrees || [],
      keptMovedBranches: reaped.keptMovedBranches || [],
    },
  };
}

function recordLandingSweepState(state, sweep, { error = null } = {}) {
  const at = sweep?.at || new Date().toISOString();
  const today = at.slice(0, 10);
  state.last_reap_date = today;
  state.last_reap_at = at;
  if (error) {
    state.last_reap_error = { date: today, error };
    delete state.landing_sweep;
    return;
  }
  delete state.last_reap_error;
  state.landing_sweep = {
    at,
    before: sweep.before,
    after: sweep.after,
    reaped: sweep.reaped,
    stale_count: sweep.stale.length,
    stale: sweep.stale.slice(0, 10),
    human_count: sweep.human.length,
    human: sweep.human.slice(0, 10),
  };
}

function wishSweepSummaryLine(summary, error = null) {
  if (error) return `wishes: sweep failed (${error})`;
  const dispatched = Number(summary?.dispatched) || 0;
  const fulfilled = Number(summary?.fulfilled) || 0;
  const waiting = Number(summary?.waiting_on_operator) || 0;
  const noExecutor = Number(summary?.skipped_no_executor) || 0;
  const capped = Number(summary?.capped) || 0;
  let line = `wishes: ${dispatched} dispatched, ${waiting} waiting on operator, ${fulfilled} fulfilled`;
  const notes = [];
  if (noExecutor > 0) notes.push(`${noExecutor} need a working builder`);
  if (capped > 0) notes.push(`${capped} held for the next tick`);
  if (notes.length) line += ` (${notes.join(', ')})`;
  return line;
}

function evaluateQueue(root, { strictVerify, acceptAll, includeProtected }) {
  return readProjection(root)
    .filter((task) => task && task.status === 'review')
    .filter((task) => String(task.review?.approval_status || task.metadata?.approval_status || 'pending') === 'pending')
    .sort((a, b) => Number(b.updated_at || 0) - Number(a.updated_at || 0))
    .slice(0, 50)
    .map((task) => {
      const evaluation = evaluateAutoAccept(
        { ...task, workspace_root: root },
        { strictVerify, acceptAll, includeProtected, executeVerify: false },
      );
      return {
        ...evaluation,
        action: evaluation.eligible ? 'would_accept' : 'skipped',
      };
    });
}

function protectedReviewWaiting(root, policy = {}, waiting = []) {
  const alreadyWaiting = new Set((waiting || []).map((row) => row.ref));
  return evaluateQueue(root, {
    strictVerify: policy.strict_verify !== false,
    acceptAll: Boolean(policy.accept_all),
    includeProtected: Boolean(policy.accept_protected),
  })
    .filter((row) => /^denied_tag_/.test(String(row.reason || '')))
    .filter((row) => !alreadyWaiting.has(row.ref));
}

// One reason table for every human-facing landing refusal lives in
// lib/voice-gate.js (plainLandingReason); this alias keeps call sites short.
const plainReason = plainLandingReason;

function showStatus(root, args, deps = {}) {
  const json = args.includes('--json');
  const policy = autoland.readPolicy(root);
  const enabled = Boolean(policy && policy.enabled);
  const strictVerify = policy ? policy.strict_verify !== false : true;
  const acceptAll = Boolean(policy && policy.accept_all);
  const includeProtected = Boolean(policy && policy.accept_protected);
  const results = evaluateQueue(root, { strictVerify, acceptAll, includeProtected })
    .filter((r) => r.reason !== 'not_in_review');
  const readyForRecheck = results.filter((r) => r.action === 'would_accept');
  const wouldLand = readyForRecheck.filter((r) => r.verification_pending !== true);
  const blocked = results.filter((r) => r.action !== 'would_accept');
  const tasks = readProjection(root);
  const waiting = autoland.waitingOnHuman(tasks);
  // Ask the scheduler, not the policy file: on a Mac the LaunchAgent and
  // launchctl, otherwise the crontab. A flag cached at `autoland on` time
  // reports "unknown" for a job that has run hourly for weeks, and keeps
  // reporting "running" for one someone deleted. A loop that cannot confirm
  // its own liveness from evidence cannot be trusted to say it is healthy.
  const schedule = autoland.schedulerState(root, deps.scheduler);
  const heartbeatInstalled = schedule.installed;
  const heartbeatLive = autoland.heartbeatIsLive(root);

  if (json) {
    console.log(JSON.stringify({
      enabled,
      policy,
      heartbeat_installed: heartbeatInstalled,
      would_land: wouldLand,
      ready_for_recheck: readyForRecheck,
      blocked,
      waiting_on_human: waiting,
    }, null, 2));
    return 0;
  }

  console.log('');
  console.log(`autoland: ${autoland.certifiedWorkLandsPhrase(root)}; you keep the irreversible calls`);
  console.log('');
  const policyOwner = String(policy?.enabled_by || 'unknown').trim() || 'unknown';
  const policyText = enabled
    ? (policy.default
      ? `on by default for this workspace (no policy set; would accept as ${policyOwner}). set it: atris autoland on`
      : `on (flipped by ${policyOwner}${policy.enabled_at ? ` on ${String(policy.enabled_at).slice(0, 10)}` : ''})`)
    : 'off - everything waits for you';
  console.log(`  policy: ${policyText}`);
  if (enabled && includeProtected) console.log('  bar: protected work (money, deploys, security, customer, outward) also lands itself; sends and payments still need you.');
  else if (enabled && acceptAll) console.log('  bar: everything lands except the protected lanes (money, deploys, security, customer, outward)');
  console.log(`  heartbeat: ${autoland.heartbeatStatusText(root, schedule)}`);
  if (policy && policy.imessage_to) console.log(`  daily message: ${policy.imessage_to} at ${policy.digest_hour ?? autoland.DEFAULT_DIGEST_HOUR}:00`);
  const reapTrouble = autoland.readState(root).last_reap_error;
  if (reapTrouble) console.log(`  cleanup trouble: landing sweep failed on ${reapTrouble.date} (${reapTrouble.error}) - run: atris land --reap`);
  const lost = readResourceHistory(root);
  if (lost.read_error) console.log(`  engine run log: could not read it (${lost.read_error}), so lost, killed, and failed runs in the last day are unknown`);
  if (lost.lost_closed_day) {
    const newest = lost.last_lost_closed;
    const when = `${String(newest.at || '').slice(0, 16).replace('T', ' ')} UTC`;
    console.log(`  engine runs closed after their parent died in the last day: ${lost.lost_closed_day}, newest ${newest.engine || 'unknown engine'} on ${newest.task || 'no task'} at ${when}`);
  }
  if (lost.kills_day) {
    // Timeouts are counted apart, and the newest kill named is the newest one
    // that was not a timeout, so a night of timeouts cannot hide a crash.
    const timeLimit = lost.time_limit_kills_day;
    const counts = timeLimit === lost.kills_day
      ? 'all at their time limit'
      : `${timeLimit ? `${timeLimit} at their time limit, ` : ''}${lost.low_memory_kills_day} with machine memory low`;
    const kill = lost.last_day_other_kill || lost.last_kill;
    const label = timeLimit && lost.last_day_other_kill ? 'newest not at a time limit:' : 'newest';
    const when = `${String(kill.at || '').slice(0, 16).replace('T', ' ')} UTC`;
    const free = Number.isFinite(kill.free_pct) ? `, ${kill.free_pct}% memory free` : '';
    console.log(`  engine runs force-killed in the last day: ${lost.kills_day}, ${counts}; ${label} ${kill.engine || 'unknown engine'} on ${kill.task || 'no task'} at ${when}, ${kill.cause || 'cause unknown'}${free}`);
  }
  if (lost.errors_day) {
    // Runs that failed with a message and were not killed, such as an engine
    // that could not start; kills are counted on the line above.
    const failed = lost.last_day_error;
    const when = `${String(failed.at || '').slice(0, 16).replace('T', ' ')} UTC`;
    console.log(`  engine runs that ended in an error in the last day: ${lost.errors_day}, newest ${failed.engine || 'unknown engine'} on ${failed.task || 'no task'} at ${when}: ${errorReason(failed)}`);
  }
  const { leaked: leakedAgents, unread: unreadAgents } = countLeakedSshAgents(deps);
  const unchecked = unreadAgents.length ? `could not read the ${unreadAgents.join(' or the ')}, so some ssh-agents went unchecked` : '';
  if (leakedAgents) {
    const stop = heartbeatLive ? 'the next hourly pass stops them' : 'stop them now: atris engine sweep --apply';
    console.log(`  leaked ssh-agents on this machine: ${unchecked ? 'at least ' : ''}${leakedAgents}${leakGrowthNote(lost.first_day_leak_reading, leakedAgents)}; ${stop}${unchecked ? `; ${unchecked}` : ''}`);
    // A test run reads only the home it was handed, never the real one.
    if (deps.home || !process.env.NODE_TEST_CONTEXT) {
      for (const found of findAgentStartLines(deps.home ? { home: deps.home } : {})) console.log(`    ${agentStartLineText(found)}`);
    }
  } else if (unchecked) {
    console.log(`  leaked ssh-agents on this machine: unknown, ${unchecked}`);
  }
  console.log('');
  const humanOnly = blocked.filter((r) => String(r.reason || '').startsWith('denied_tag_'));
  const needsWork = blocked.filter((r) => !String(r.reason || '').startsWith('denied_tag_'));
  if (humanOnly.length > 0) {
    console.log(`  yours to decide first: ${humanOnly.length} protected ${humanOnly.length === 1 ? 'review' : 'reviews'}.`);
    for (const r of humanOnly.slice(0, 10)) console.log(`    ${r.ref} waits for you; ${plainReason(r.reason)}.`);
  }
  if (readyForRecheck.length > 0) {
    if (heartbeatLive) {
      console.log(`  landing on their own after the hourly recheck: ${readyForRecheck.length}.`);
      for (const r of readyForRecheck.slice(0, 10)) console.log(`    ${r.ref} passes the recheck, then lands itself.`);
    } else {
      console.log(`  ready to land ${autoland.STALE_HEARTBEAT_LANDING}: ${readyForRecheck.length}.`);
      for (const r of readyForRecheck.slice(0, 10)) {
        console.log(`    ${r.ref} passes the recheck, then lands ${autoland.STALE_HEARTBEAT_LANDING}.`);
      }
    }
  } else {
    console.log('  nothing is ready to land on its own right now.');
  }
  if (needsWork.length > 0) {
    console.log(`  still needs work before it can land: ${needsWork.length}.`);
    for (const r of needsWork.slice(0, 10)) console.log(`    ${r.ref} stays put; ${plainReason(String(r.reason || ''))}.`);
  }
  if (waiting.length > 0) {
    console.log('');
    console.log(`  waiting on a human right now: ${waiting.length}, oldest ${waiting[0].hours}h`);
  }
  // What the next tick's idle sweep will do, read-only (no check runs here).
  if (enabled && policy.janitor !== false && policy.idle_sweep !== false) {
    try {
      const idle = require('../lib/idle-review-sweep').sweepIdleReviews(root, { tasks, policy, dryRun: true });
      const days = Number(policy.idle_close_days) > 0 ? Number(policy.idle_close_days) : 7;
      if (idle.closed.length) {
        console.log(`  closing on the next tick: ${idle.closed.length} idle over ${days} days that can never land on their own, each with a plain reason.`);
      }
      if (idle.human_waiting.length) {
        console.log(`  staying with you: ${idle.human_waiting.length} in money, deploys, security, or customer work; idle time never closes these.`);
      }
    } catch {
      // Preview only.
    }
  }
  console.log('');
  if (!enabled) console.log("  flip it on: atris autoland on   (one decision; everything after is receipts)");
  console.log('');
  return 0;
}

// The policy file as written, without the inferred default a missing file
// reads as.
function savedPolicy(root) {
  try {
    const saved = JSON.parse(fs.readFileSync(autoland.policyPath(root), 'utf8'));
    return saved && typeof saved === 'object' && !Array.isArray(saved) ? saved : {};
  } catch {
    return {};
  }
}

function heartbeatLines(installed) {
  if (installed.fallback) {
    const cron = installed.ok
      ? (installed.kept_cron_line ? 'kept the cron line already there' : 'set up the cron line instead')
      : 'could not set up the cron line either; run atris autoland tick yourself';
    return [`  heartbeat: could not set up the job inside your Mac login (${installed.launchd_error || 'no answer'}); ${cron}. cron cannot use the GitHub sign-in, so run atris autoland on again once that is fixed.`];
  }
  if (installed.kind === 'cron') {
    return [`  heartbeat: ${installed.ok ? 'installed, runs hourly' : 'could not install cron; run atris autoland tick yourself'}`];
  }
  if (!installed.ok) {
    return [`  heartbeat: could not set up the hourly job on this Mac (${installed.error || 'no answer'}); run atris autoland tick yourself`];
  }
  const lines = [];
  if (installed.repaired) lines.push(`  heartbeat: the hourly job ran a program that is gone (${installed.repaired}); rewrote it with the current one and kept its timing.`);
  else if (installed.path_repaired) lines.push('  heartbeat: kept the hourly job already set up on this Mac, gave it a PATH that finds gh and reloaded it; its timing and command are unchanged.');
  else if (installed.path_repair_waiting) lines.push(`  heartbeat: kept the hourly job already set up on this Mac; its PATH cannot find gh and ${installed.path_repair_waiting}.`);
  else if (installed.kept_existing) lines.push('  heartbeat: kept the hourly job already set up on this Mac exactly as it is, since its timing and command may be tuned by hand.');
  else lines.push('  heartbeat: installed as an hourly job inside your Mac login, so scheduled runs can use your GitHub sign-in.');
  if (installed.shared_name) lines.push(`  another project already uses the job name ${installed.shared_name}, so this one got its own: ${installed.label}.`);
  if (installed.removed_cron_lines) lines.push('  removed the old cron line for this project, so the pass runs once an hour, not twice.');
  if (installed.cron_error) lines.push(`  could not check the crontab for an old line (${installed.cron_error}); look with crontab -l.`);
  return lines;
}

function turnOn(root, args, deps = {}) {
  // Every key this command does not set stays as the owner left it: the
  // green landing pause switch, the verify command, the hold labels, the
  // janitor and the rest.
  // `default` is what a missing file reads as and `disabled_at` belongs to
  // off; neither survives turning it on.
  const { default: _inferred, disabled_at: _disabledAt, ...previous } = savedPolicy(root);
  const hasAs = hasFlagOption(args, '--as');
  const hasTo = hasFlagOption(args, '--to');
  const hasDigestHour = hasFlagOption(args, '--digest-hour');
  const hasAlarmHours = hasFlagOption(args, '--alarm-hours');
  const owner = hasAs ? flag(args, '--as', os.userInfo().username) : (previous.enabled_by || os.userInfo().username);
  const to = hasTo ? (flag(args, '--to', '') || null) : (previous.imessage_to ?? null);
  const prevDigestHour = previous.digest_hour !== undefined && previous.digest_hour !== null && Number.isFinite(Number(previous.digest_hour))
    ? Number(previous.digest_hour)
    : autoland.DEFAULT_DIGEST_HOUR;
  const parsedDigestHour = Number(flag(args, '--digest-hour', autoland.DEFAULT_DIGEST_HOUR));
  if (hasDigestHour && !(Number.isInteger(parsedDigestHour) && parsedDigestHour >= 0 && parsedDigestHour <= 23)) {
    console.error('--digest-hour takes an hour from 0 to 23. nothing was changed.');
    return 2;
  }
  const digestHour = hasDigestHour ? parsedDigestHour : prevDigestHour;
  const prevAlarmHours = previous.alarm_hours !== undefined && previous.alarm_hours !== null && Number.isFinite(Number(previous.alarm_hours)) && Number(previous.alarm_hours) > 0
    ? Number(previous.alarm_hours)
    : autoland.DEFAULT_ALARM_HOURS;
  const parsedAlarmHours = Number(flag(args, '--alarm-hours', autoland.DEFAULT_ALARM_HOURS));
  if (hasAlarmHours && !(parsedAlarmHours > 0 && Number.isFinite(parsedAlarmHours))) {
    console.error('--alarm-hours takes a number of hours above 0. nothing was changed.');
    return 2;
  }
  const alarmHours = hasAlarmHours ? parsedAlarmHours : prevAlarmHours;
  const strictVerify = args.includes('--no-strict-verify')
    ? false
    : (args.includes('--strict-verify') ? true : (previous.strict_verify !== undefined ? Boolean(previous.strict_verify) : true));
  const acceptAll = args.includes('--all')
    ? true
    : (args.includes('--no-all') ? false : Boolean(previous.accept_all));
  const wasDisabled = previous.enabled === false || Boolean(_disabledAt);
  const acceptProtected = args.includes('--include-protected')
    ? true
    : (args.includes('--no-include-protected') || wasDisabled ? false : Boolean(previous.accept_protected));
  const policy = autoland.writePolicy(root, {
    ...previous,
    enabled: true,
    enabled_by: owner,
    enabled_at: new Date().toISOString(),
    imessage_to: to,
    digest_hour: digestHour,
    alarm_hours: alarmHours,
    strict_verify: strictVerify,
    accept_all: acceptAll,
    accept_protected: acceptProtected,
    daily_experiment: previous.daily_experiment !== false,
  });
  const installed = autoland.installSchedule(root, deps.scheduler);
  autoland.writePolicy(root, {
    ...policy,
    heartbeat_installed: installed.ok,
    heartbeat_checked_at: new Date().toISOString(),
  });
  console.log('');
  console.log('autoland is on.');
  if (policy.accept_all && policy.accept_protected) console.log(`  everything in review now lands itself, accepted as ${owner}.`);
  else if (policy.accept_all) console.log(`  everything in review now lands itself, accepted as ${owner}; only the protected lanes wait.`);
  else console.log(`  certified, verified, reversible work now lands itself, accepted as ${owner}.`);
  if (policy.accept_protected) console.log('  protected work (money, deploys, security, customer, outward) also lands itself; sends and payments still need you.');
  else console.log('  protected lanes (money, deploys, security, customer, outward) still wait for you.');
  for (const line of heartbeatLines(installed)) console.log(line);
  if (policy.imessage_to) {
    console.log(`  daily message to ${policy.imessage_to} at ${policy.digest_hour}:00; anything waiting on you past ${policy.alarm_hours}h pings you.`);
  } else {
    console.log('  no phone number set; digest goes to the log only. add one: atris autoland on --to <your number>');
  }
  console.log('  turn it off any time: atris autoland off');
  console.log('');
  return 0;
}

function turnOff(root, deps = {}) {
  const { default: _inferred, ...policy } = savedPolicy(root);
  const disabledPolicy = autoland.writePolicy(root, {
    ...policy,
    enabled: false,
    disabled_at: new Date().toISOString(),
  });
  const removed = autoland.uninstallSchedule(root, deps.scheduler);
  autoland.writePolicy(root, {
    ...disabledPolicy,
    heartbeat_installed: removed.ok ? false : null,
    heartbeat_checked_at: new Date().toISOString(),
  });
  console.log('');
  console.log('autoland is off. everything waits for your accept again.');
  if (removed.kind === 'cron') console.log(`  heartbeat ${removed.ok ? 'removed' : 'removal failed; check crontab -l'}.`);
  else console.log(`  heartbeat ${removed.ok ? 'removed from this Mac' : `removal failed: ${removed.error || 'no answer'}`}.`);
  console.log('');
  return 0;
}

function runDigest(root, args, { forceSend = false } = {}) {
  const policy = autoland.readPolicy(root) || {};
  const tasks = readProjection(root);
  const acceptedTasks = readAcceptedTaskHistory(root, tasks);
  const accepted = autoland.acceptedInLastDay(acceptedTasks);
  const state = autoland.readState(root);
  let waitingWishes = [];
  try {
    waitingWishes = require('./wish').waitingOperatorWishes(root);
  } catch {}
  const waiting = autoland.waitingOnHuman(tasks);
  const text = autoland.composeDigest({
    accepted,
    waiting,
    protectedWaiting: protectedReviewWaiting(root, policy, waiting),
    checkedProtected: state.checked_protected?.rows || [],
    waitingWishes,
    landed: landSummarySafe(root),
    project: projectName(root),
    nextMoves: digestNextMoves(root),
    acceptAll: Boolean(policy.accept_all),
    reapError: state.last_reap_error?.error || null,
    landingSweep: state.landing_sweep || null,
    fullStory: true,
    root,
  });
  console.log(text);
  // the full story: what each piece actually was, in its own words
  const storied = digestStoryRows(accepted, acceptedTasks).slice(3);
  if (storied.length > 0) {
    let printedStoryHeader = false;
    for (const { item, story } of storied) {
      if (!printedStoryHeader) {
        console.log('');
        printedStoryHeader = true;
      }
      console.log(`  - ${story}`);
    }
  }
  const shouldSend = (forceSend || args.includes('--send')) && policy.imessage_to;
  if (shouldSend) {
    const sent = autoland.sendImessage(root, policy.imessage_to, text);
    console.log(sent.ok ? `(sent to ${policy.imessage_to})` : `(send failed: ${sent.output})`);
    return sent.ok ? 0 : 1;
  }
  return 0;
}

// held-pull-requests says this when gh will not start or a shim exits 127.
const GH_MISSING = /\bgh is not installed\b/;

// gh only matters where pull requests live on GitHub.
function tickMissingTools(root, env = process.env) {
  const remote = spawnSync('git', ['remote', 'get-url', 'origin'], { cwd: root, encoding: 'utf8', env, timeout: 10000 });
  const needs = remote.status === 0 && /github\.com[:/]/i.test(String(remote.stdout || '')) ? ['gh'] : [];
  return toolPath.missingTools(needs, env);
}

async function runTick(root, args) {
  const json = args.includes('--json');
  const policy = autoland.readPolicy(root);
  const receipt = { at: new Date().toISOString(), landed: [], alarms: 0, digest_due: false, digest_sent: false, enabled: Boolean(policy && policy.enabled) };
  // The clock starts before the off and lock checks. Every receipt this
  // command prints carries step_ms, total_ms and ended_at, including the ones
  // where nothing ran (step_ms is empty there).
  const timer = createTickTimer(receipt);
  if (!policy || policy.enabled !== true) {
    timer.finish();
    if (json) console.log(JSON.stringify(receipt));
    else console.log('autoland is off; tick did nothing.');
    return 0;
  }
  if (args.includes('--dry-run')) return runTickPreview(root, { json, receipt, timer });

  // One live tick at a time: verify re-runs can take minutes each, and a
  // second hourly cron firing into the same snapshot double-accepts,
  // double-alarms, and double-digests. A stale lock (dead pid or >55min)
  // never wedges the loop.
  const lockPath = path.join(root, '.atris', 'state', 'autoland.tick.lock');
  let lock;
  try {
    lock = acquireFileLock(lockPath, { staleAfterMs: 55 * 60 * 1000 });
  } catch {
    lock = null;
  }
  if (lock && !lock.ok) {
    receipt.skipped_reason = 'tick_already_running';
    timer.finish();
    if (json) console.log(JSON.stringify(receipt));
    else console.log('autoland tick: another tick is still running; skipped.');
    return 0;
  }
  // A tool the tick needs and cannot find fails the run out loud: one line
  // and a non-zero exit, never a quiet "0 landed".
  const missing = tickMissingTools(root);
  if (missing.length) {
    receipt.tools_missing = missing;
    console.error(toolPath.missingToolLine(missing));
  }
  try {
    const code = await runTickBody(root, { json, policy, receipt, timer });
    if (!missing.includes('gh') && GH_MISSING.test(String(receipt.merged_close?.github_outage || ''))) {
      receipt.tools_missing = [...missing, 'gh'];
      console.error(toolPath.missingToolLine(['gh']));
    }
    return receipt.tools_missing?.length ? 1 : code;
  } finally {
    // Only removes the lock while it is still this tick's.
    if (lock) lock.release();
  }
}

// `atris autoland tick --dry-run`: what the hourly pass would close, send
// back, and check, read only. No lock, no receipt, no GitHub writes, no job
// changes, no fetch.
function runTickPreview(root, { json, receipt, timer }) {
  receipt.dry_run = true;
  runCheckReroute(root, receipt, { dryRun: true });
  runCheckedMergedDone(root, receipt, { dryRun: true });
  runMergedWorkClose(root, receipt, { dryRun: true });
  // The second check's next turn, in the order it would take the jobs.
  try {
    const taskDb = require('../lib/task-db');
    const workspaceRoot = taskDb.workspaceRoot(mainCheckoutRoot(root) || root);
    const certify = require('./task').cmdCertifyVerified([], { preview: true, silent: true, workspaceRoot });
    receipt.second_check = {
      would_check: certify.results.filter((r) => r.action === 'would_certify').map((r) => ({ ref: r.ref, verify: r.verify })),
      skipped: certify.results.filter((r) => r.action === 'skipped').map((r) => ({ ref: r.ref, reason: r.reason })),
    };
  } catch (err) {
    receipt.second_check_error = String((err && err.message) || err).slice(0, 200);
  }
  if (timer) timer.finish();
  if (json) {
    console.log(JSON.stringify(receipt));
    return 0;
  }
  const checked = receipt.checked_merged || {};
  const wouldDone = checked.would_done || [];
  console.log(`autoland tick (dry run): would mark ${wouldDone.length} checked merged job${wouldDone.length === 1 ? '' : 's'} done`);
  for (const row of wouldDone) console.log(`  done ${row.ref}: checked twice and on ${checked.base}; undo: ${row.undo}`);
  for (const row of checked.protected || []) console.log(`  yours ${row.ref}: checked twice, ${row.undone ? 'waits because' : `${row.merged ? 'merged' : 'not merged yet'}, waits because`} ${row.why}`);
  if (receipt.checked_merged_error) console.log(`  could not check checked merged work: ${receipt.checked_merged_error}`);
  const reroute = receipt.check_reroute || {};
  for (const row of reroute.rerouted || []) console.log(`  rewrite ${row.ref}'s check: ${row.from} -> ${row.to}`);
  for (const row of reroute.sent_back || []) console.log(`  send ${row.ref} back to its builder: its check ${row.command} may not run alone`);
  const close = receipt.merged_close || {};
  console.log(`autoland tick (dry run): would close ${(close.would_close || []).length} merged job${(close.would_close || []).length === 1 ? '' : 's'}, would send ${(close.would_send_back || []).length} job${(close.would_send_back || []).length === 1 ? '' : 's'} back`);
  const prLine = (row) => (row.action === 'merged_earlier'
    ? `merged earlier, closed without counting it as a new landing: its own pull request #${row.number} merged over a day ago`
    : `its own pull request #${row.number} merged`);
  for (const row of close.would_close || []) console.log(`  close ${row.ref || row.id}: ${row.proof || prLine(row)}`);
  for (const row of close.would_send_back || []) console.log(`  send back ${row.ref || row.id}: ${row.reason || `pull request #${row.number} clashes`}`);
  for (const line of close.merge_line || []) console.log(`  ${line}`);
  if (receipt.merged_close_error) console.log(`  could not check merged work: ${receipt.merged_close_error}`);
  const check = receipt.second_check || { would_check: [], skipped: [] };
  console.log(`second check: would check ${check.would_check.length} job${check.would_check.length === 1 ? '' : 's'} next, ${check.skipped.length} skipped`);
  for (const row of check.would_check) console.log(`  check ${row.ref}: ${row.verify}`);
  if (receipt.second_check_error) console.log(`  could not preview the second check: ${receipt.second_check_error}`);
  return 0;
}

function persistTickReceipt(root, receipt) {
  const runsDir = path.join(root, 'atris', 'runs');
  fs.mkdirSync(runsDir, { recursive: true });
  const safeTime = String(receipt.at || new Date().toISOString()).replace(/[:.]/g, '-');
  const receiptPath = path.join(runsDir, `autoland-tick-${safeTime}.json`);
  receipt.receipt_path = path.relative(root, receiptPath);
  fs.writeFileSync(receiptPath, `${JSON.stringify(receipt, null, 2)}\n`, 'utf8');
  return receipt.receipt_path;
}

// A tick that scans a backlog, lands none of it, and prints only zeros is
// indistinguishable from a tick with no work. Say the standing numbers out
// loud, and call out the two states that mean the loop is wedged rather than
// idle: work blocked behind a check the harness could not execute, and work
// that passed every gate and still did not land.
// Heartbeat liveness helpers live in lib/autoland.js so task ready copy and
// status share one gate (recent tick receipt within two hours).

function acceptedNotLandedNote(receipt) {
  const rows = Array.isArray(receipt.accepted_not_landed) ? receipt.accepted_not_landed : [];
  if (!rows.length) return '';
  return `, ${rows.length} accepted but not proven landed (${rows.map((r) => `${r.ref} ${r.status}`).join(', ')})`;
}

// Every job a run leaves waiting keeps its reason. Counts alone hid one cause
// holding every finished job for five days: the record said "8 skipped" and
// nothing on disk said why.
const ACCEPT_WAITING_ACTIONS = new Set(['skipped', 'accept_failed', 'revise_failed', 'deferred']);
const CERT_WAITING_ACTIONS = new Set(['verify_failed', 'certify_failed', 'deferred']);

// Jobs held at the certification step never reach the accept step, so the
// hourly record lists both, one row per job.
function waitingReasonRows(results, certificationResults = []) {
  const acceptRows = (Array.isArray(results) ? results : []).filter((row) => row && row.ref);
  const seenAcceptRefs = new Set(acceptRows.map((row) => String(row.ref)));
  const rows = acceptRows
    .filter((row) => ACCEPT_WAITING_ACTIONS.has(row.action))
    .map((row) => ({ ref: String(row.ref), reason: String(row.reason || 'unknown') }));
  const seenCertRefs = new Set();
  for (const row of Array.isArray(certificationResults) ? certificationResults : []) {
    if (!row || !row.ref) continue;
    const ref = String(row.ref);
    if (seenAcceptRefs.has(ref) || seenCertRefs.has(ref)) continue;
    const waiting = (row.action === 'skipped' && row.reason !== 'already_landable') || CERT_WAITING_ACTIONS.has(row.action);
    if (!waiting) continue;
    rows.push({ ref, reason: String(row.reason || 'unknown'), stage: 'certification' });
    seenCertRefs.add(ref);
  }
  return rows;
}

function waitingReasonSummary(receipt) {
  const rows = Array.isArray(receipt.waiting_reasons) ? receipt.waiting_reasons : [];
  const counts = new Map();
  for (const row of rows) counts.set(row.reason, (counts.get(row.reason) || 0) + 1);
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([reason, count]) => `${count} ${reason}`)
    .join(', ');
}

function stuckBacklogNote(receipt) {
  const parts = [];
  const scanned = Number(receipt.scanned || 0);
  const certified = Number(receipt.certified || 0);
  // Stuck means nothing cleared review. Accepted-but-unproven work is named
  // separately (accepted_not_landed), not misread as a wedged queue.
  const accepted = Array.isArray(receipt.accepted) ? receipt.accepted.length : receipt.landed.length;
  if (scanned > 0 && accepted === 0) {
    const why = waitingReasonSummary(receipt);
    parts.push(`${certified}/${scanned} certified in review, none landed${why ? ` (${why})` : ''}`);
  } else if (scanned === 0 && accepted === 0 && Array.isArray(receipt.waiting_reasons) && receipt.waiting_reasons.length) {
    const why = waitingReasonSummary(receipt);
    if (why) parts.push(`none certified to land (${why})`);
  }
  const unrunnable = Array.isArray(receipt.unrunnable_verifiers) ? receipt.unrunnable_verifiers.length : 0;
  if (unrunnable > 0) {
    parts.push(`${unrunnable} blocked by a check this machine could not run`);
  }
  const deferred = Number(receipt.accept_deferred || 0);
  if (deferred > 0) parts.push(`${deferred} left for the next hour when time ran out`);
  return parts.length ? `, ${parts.join(', ')}` : '';
}

function digestTickStatus(receipt) {
  if (receipt.digest_sent) return 'sent';
  if (receipt.digest_due) return 'saved';
  return 'not due';
}

function engineReceiptSweepNote(receipt) {
  const finalized = Number(receipt.engine_receipt_sweep?.finalized) || 0;
  const flights = Number(receipt.fleet_receipt_sweep?.finalized) || 0;
  const engineNote = finalized ? `, finalized ${finalized} stale engine receipt${finalized === 1 ? '' : 's'} as presumed dead` : '';
  const fleetNote = flights ? `, marked ${flights} crashed flight${flights === 1 ? '' : 's'} presumed dead` : '';
  return engineNote + fleetNote;
}

// Read only: how many ssh-agents look leaked right now, and which readers
// failed, since then the count is only a floor. A test run never reads the
// real machine, and a thrown read counts as none.
function countLeakedSshAgents(deps = {}) {
  const none = { leaked: 0, unread: [] };
  try {
    const read = deps.readSshAgents;
    if (!read && process.env.NODE_TEST_CONTEXT) return none;
    const uid = deps.uid !== undefined ? deps.uid : (typeof process.getuid === 'function' ? process.getuid() : null);
    if (uid === null) return none;
    const { agents, referenced, unread = [] } = (read || readSshAgents)();
    return { leaked: findLeakedSshAgents(agents, { referenced, uid }).length, unread };
  } catch {
    return none;
  }
}

// Shell startup files that start an ssh-agent per shell leave one behind
// for every engine shell. Each pass stops the ones a fresh recheck still
// calls leaked, and never lets a failed read break the pass.
function runSshAgentSweep(root, receipt, deps = {}) {
  try {
    const read = deps.read || readSshAgents;
    const uid = deps.uid !== undefined ? deps.uid : (typeof process.getuid === 'function' ? process.getuid() : null);
    const empty = { stopped: [], failed: [], skipped: [] };
    // A test run must never stop real agents on the machine running it.
    if (uid === null || (!deps.read && process.env.NODE_TEST_CONTEXT)) {
      receipt.ssh_agent_sweep = empty;
      return receipt.ssh_agent_sweep;
    }
    const { agents, referenced, unread = [] } = read();
    const leaked = findLeakedSshAgents(agents, { referenced, uid });
    const result = leaked.length
      ? stopLeakedSshAgents(root, leaked, { read, uid, ...(deps.kill ? { kill: deps.kill } : {}) })
      : empty;
    // A reading that failed on either scan is kept, so the summary can say
    // some agents went unchecked instead of reading as a clean machine.
    const missed = [...new Set([...unread, ...(result.unread || [])])];
    receipt.ssh_agent_sweep = missed.length ? { ...result, unread: missed } : result;
  } catch (err) {
    receipt.ssh_agent_sweep_error = String((err && err.message) || err).slice(0, 200);
  }
  return receipt.ssh_agent_sweep || null;
}

function sshAgentSweepNote(receipt) {
  const stopped = (receipt.ssh_agent_sweep?.stopped || []).length;
  const failed = (receipt.ssh_agent_sweep?.failed || []).length;
  const replaced = (receipt.ssh_agent_sweep?.replaced || []).length;
  const unread = receipt.ssh_agent_sweep?.unread || [];
  const stoppedNote = stopped ? `, stopped ${stopped} leaked ssh-agent${stopped === 1 ? '' : 's'}` : '';
  const failedNote = failed ? `, could not stop ${failed} leaked ssh-agent${failed === 1 ? '' : 's'}` : '';
  const replacedNote = replaced ? `, left ${replaced} younger replacement ssh-agent${replaced === 1 ? '' : 's'} alone` : '';
  const unreadNote = unread.length ? `, could not read the ${unread.join(' or the ')}, so some ssh-agents went unchecked` : '';
  const scanErrorNote = receipt.ssh_agent_sweep_error ? ', could not scan ssh-agents, so leaked agents may remain' : '';
  return stoppedNote + failedNote + replacedNote + unreadNote + scanErrorNote;
}

// An engine run whose dispatching process died never writes its own end.
// Each pass writes a "parent gone" end for those, so the log stops carrying
// them as open, and never lets a failed read break the pass.
function runLostRunSweep(root, receipt, deps = {}) {
  try {
    const close = deps.close || closeLostRuns;
    const closed = close(root, deps.now ? { now: deps.now } : {});
    receipt.lost_run_sweep = { closed: closed.map((end) => end.run_id) };
  } catch (err) {
    receipt.lost_run_sweep_error = String((err && err.message) || err).slice(0, 200);
  }
  return receipt.lost_run_sweep || null;
}

function lostRunSweepNote(receipt) {
  const closed = (receipt.lost_run_sweep?.closed || []).length;
  const closedNote = closed ? `, closed ${closed} lost engine run${closed === 1 ? '' : 's'}` : '';
  const errorNote = receipt.lost_run_sweep_error ? ', could not close lost engine runs, so unfinished records may remain' : '';
  return closedNote + errorNote;
}

async function runEngineAnswerValidation(root, receipt, deps = {}) {
  try {
    receipt.engine_answer_validation = await validateRecentAskReceipts(root, deps);
  } catch (err) {
    receipt.engine_answer_validation_error = String((err && err.message) || err).slice(0, 200);
  }
  return receipt.engine_answer_validation || null;
}

function engineAnswerValidationLine(receipt) {
  const graded = Number(receipt.engine_answer_validation?.graded_answers) || 0;
  if (!graded) return '';
  return `graded ${graded} engine answer${graded === 1 ? '' : 's'}, scoreboard updated`;
}

// Merged work closes its jobs; clashing work goes back on the list. Until
// 2026-10-22 this ran only inside the team wake loop, which last swept on
// 2026-10-15, so four merged jobs waited a week. Two sources: the autoland
// list (pull requests GitHub merged at the member's own commit, through the
// team loop's shared five-minute pass), then git itself and each job's own
// recorded pull request on GitHub (lib/merged-review-close.js) for jobs that
// left the list or never were on it. dryRun reads and reports, and writes nothing.
function runMergedWorkClose(root, receipt, { dryRun = false, now = Date.now() } = {}) {
  const out = dryRun
    ? { would_close: [], would_send_back: [], merge_line: [] }
    : { closed: [], sent_back: [], merge_line: [] };
  const closedList = dryRun ? out.would_close : out.closed;
  const sentList = dryRun ? out.would_send_back : out.sent_back;
  try {
    const memberAutoland = require('../lib/member-autoland');
    const queue = dryRun
      ? memberAutoland.requeueDroppedAutolands({ cwd: root, now, dryRun: true })
      : memberAutoland.sweepAfterMissionRun({ cwd: root, now });
    for (const r of (queue && queue.results) || []) {
      if (r.line) out.merge_line.push(r.line);
      for (const id of r.closed || []) closedList.push({ id, how: 'pull_request', number: r.number, action: r.stale ? 'merged_earlier' : 'merged' });
      for (const id of r.sent_back || []) sentList.push({ id, number: r.number });
    }
    const taskDb = require('../lib/task-db');
    const db = taskDb.open();
    const workspace = taskDb.workspaceRoot(mainCheckoutRoot(root) || root);
    const tasks = taskDb.listTasks(db, { workspaceRoot: workspace, status: 'review' })
      .filter((t) => !closedList.some((c) => c.id === t.id));
    const scan = require('../lib/merged-review-close').closeMergedReviewJobs({ root, tasks, now, dryRun });
    for (const row of dryRun ? scan.matched : scan.closed) closedList.push(row);
    for (const row of (dryRun ? scan.would_send_back : scan.sent_back) || []) sentList.push(row);
    out.checked = scan.checked;
    out.pull_requests_asked = scan.pull_requests_asked || 0;
    if (scan.github_outage) out.github_outage = scan.github_outage;
  } catch (err) {
    receipt.merged_close_error = String((err && err.message) || err).slice(0, 200);
  }
  receipt.merged_close = out;
  return out;
}

// Review rows for this workspace straight from the job database, with their
// display refs, so a pass never reads a stale projection file.
function reviewRowsFromDb(root) {
  const taskDb = require('../lib/task-db');
  const db = taskDb.open();
  const workspace = taskDb.workspaceRoot(mainCheckoutRoot(root) || root);
  const all = taskDb.withTaskDisplayRefs(taskDb.listTasks(db, { workspaceRoot: workspace }));
  return all.filter((t) => t && t.status === 'review');
}

// 2026-11-16: five web jobs passed both checks, were merged, and still sat
// in review for a person's accept while the accept step re-ran every check
// and ran out of time. Before that step, every hour, checked work already on
// the main branch is marked done when its lane is quiet; protected lanes
// (sign-in, money, security, release and the rest) go on the morning list.
// Off by policy: checked_merged_done:false.
function runCheckedMergedDone(root, receipt, { dryRun = false } = {}) {
  try {
    const { closeCheckedMergedJobs } = require('../lib/checked-merged-done');
    const out = closeCheckedMergedJobs({ root, tasks: reviewRowsFromDb(root), dryRun });
    receipt.checked_merged = {
      base: out.base,
      checked: out.checked,
      ...(dryRun ? { would_done: out.would_done } : { done: out.done }),
      protected: out.protected,
      skipped: out.skipped,
      ...(out.error ? { error: out.error } : {}),
    };
    if (!dryRun && out.done.length) {
      try { require('./task').refreshKeptTaskList(root); } catch {}
    }
    return out;
  } catch (err) {
    receipt.checked_merged_error = String((err && err.message) || err).slice(0, 200);
    return null;
  }
}

// A job whose recorded check this machine may not run alone gets its check
// rewritten to the allowed shape, so the second check runs it in this same
// pass, or goes back to its builder with a note. Never waits a second hour.
function runCheckReroute(root, receipt, { dryRun = false } = {}) {
  try {
    const { rerouteDisallowedChecks } = require('../lib/check-shape-reroute');
    const workspace = mainCheckoutRoot(root) || root;
    const out = rerouteDisallowedChecks({ root: workspace, tasks: reviewRowsFromDb(root), dryRun });
    if (out.rerouted.length || out.sent_back.length || out.held.length) receipt.check_reroute = out;
    if (!dryRun && out.sent_back.length) {
      try { require('./task').refreshKeptTaskList(root); } catch {}
    }
    return out;
  } catch (err) {
    receipt.check_reroute_error = String((err && err.message) || err).slice(0, 200);
    return null;
  }
}

function checkedProtectedRows(rows = []) {
  return (rows || []).map((r) => ({ ref: r.ref, title: r.title, lane: r.lane, why: r.why, merged: r.merged === true, ...(r.undone ? { undone: true } : {}) }));
}

function checkedMergedNote(receipt) {
  const done = (receipt.checked_merged?.done || []).length;
  const yours = (receipt.checked_merged?.protected || []).length;
  const rerouted = (receipt.check_reroute?.rerouted || []).length;
  const sentBack = (receipt.check_reroute?.sent_back || []).length;
  return (done ? `, marked ${done} checked merged job${done === 1 ? '' : 's'} done` : '')
    + (yours ? `, ${yours} checked protected job${yours === 1 ? '' : 's'} on your morning list` : '')
    + (rerouted ? `, rewrote ${rerouted} check${rerouted === 1 ? '' : 's'} to the allowed shape` : '')
    + (sentBack ? `, sent ${sentBack} job${sentBack === 1 ? '' : 's'} with a refused check back to the builder` : '')
    + (receipt.checked_merged_error ? ', could not check which checked jobs are merged' : '');
}

function mainCheckoutRoot(root) {
  const result = spawnSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd: root, encoding: 'utf8' });
  if (result.status !== 0 || !result.stdout.trim()) return null;
  return path.dirname(result.stdout.trim());
}

function mergedCloseNote(receipt) {
  const closed = (receipt.merged_close?.closed || []).length;
  const sentRows = receipt.merged_close?.sent_back || [];
  const dropped = sentRows.filter((r) => r && r.how === 'pull_request').length;
  const sent = sentRows.length - dropped;
  return (closed ? `, closed ${closed} merged job${closed === 1 ? '' : 's'}` : '')
    + (sent ? `, sent ${sent} clashing job${sent === 1 ? '' : 's'} back on the list` : '')
    + (dropped ? `, sent ${dropped} job${dropped === 1 ? '' : 's'} whose pull request closed unmerged back on the list` : '')
    + (receipt.merged_close_error ? ', could not check which jobs already merged' : '')
    + (receipt.merged_close?.github_outage ? ', github could not be reached for pull requests' : '');
}

// The digest goes out once per local day. A stamp written before the switch
// to local days is the UTC day of a send at this same local hour, today or
// yesterday. Across a clock change both can be the same UTC day; that stamp
// cannot say which, so the digest goes out rather than go quiet.
function digestSentToday(state, now = new Date()) {
  if (!state || !state.last_digest_date) return false;
  if (state.last_digest_local) return state.last_digest_date === localDay(now);
  const utcDay = (d) => d.toISOString().slice(0, 10);
  const yesterday = new Date(now);
  yesterday.setDate(yesterday.getDate() - 1);
  return state.last_digest_date === utcDay(now) && state.last_digest_date !== utcDay(yesterday);
}

// The configured hour, or later the same day once a daily digest has gone out
// before: a computer asleep at that hour sends it when it wakes, not tomorrow.
function digestHourDue(state, digestHour, now = new Date()) {
  const hour = now.getHours();
  return hour === digestHour || (hour > digestHour && Boolean(state && state.last_digest_date));
}

// The accept step is told its own time limit, less room to write the job
// list and print its answer, so it stops starting checks in time and the
// rest wait for the next hour instead of the whole run being killed.
const ACCEPT_REPORT_RESERVE_MS = 60 * 1000;

function acceptCommandArgs(policy, timeoutMs = 0) {
  const args = ['task', 'auto-accept-certified', '--json', '--certify-first'];
  if (timeoutMs > ACCEPT_REPORT_RESERVE_MS) args.push('--budget-ms', String(timeoutMs - ACCEPT_REPORT_RESERVE_MS));
  if (policy.accept_protected) args.push('--include-protected');
  if (policy.accept_all) args.push('--all');
  else if (policy.strict_verify === false) args.push('--no-strict-verify');
  return args;
}

// A tick that ran past five minutes left a receipt with no timing at all, so
// nobody could say which step ate the time. The timer writes receipt.step_ms
// (whole milliseconds per step), receipt.total_ms and receipt.ended_at.
// A step that is switched off by policy is absent from step_ms, not zero: a
// zero would read as "ran and was instant". A step that returns early or
// throws still records its time. The clock is monotonic whole milliseconds:
// the steps can never add up to more than the total.
const SLOW_STEP_MS = 60 * 1000;

function monotonicMs() {
  return Number(process.hrtime.bigint() / 1000000n);
}

function createTickTimer(receipt, now = monotonicMs) {
  const started = now();
  const stepMs = {};
  receipt.step_ms = stepMs;
  const since = (from) => Math.max(0, Math.round(now() - from));
  const timed = (name, fn) => {
    const from = now();
    // Added, not assigned: a step name used twice keeps both runs.
    const record = () => { stepMs[name] = (stepMs[name] || 0) + since(from); };
    let out;
    try {
      out = fn();
    } catch (err) {
      record();
      throw err;
    }
    if (out && typeof out.then === 'function') {
      return out.then((value) => { record(); return value; }, (err) => { record(); throw err; });
    }
    record();
    return out;
  };
  const finish = () => {
    receipt.total_ms = since(started);
    receipt.ended_at = new Date().toISOString();
  };
  return { timed, finish };
}

function tookSeconds(ms) {
  const tenths = Math.round(Math.max(0, Number(ms) || 0) / 100) / 10;
  return `${tenths < 10 ? tenths.toFixed(1) : Math.round(tenths)}s`;
}

// The longest single step over the line, or null. One step is named so the
// line stays one line however many ran long.
function slowestStep(receipt, thresholdMs = SLOW_STEP_MS) {
  let slow = null;
  for (const [name, ms] of Object.entries((receipt && receipt.step_ms) || {})) {
    if (Number.isFinite(ms) && ms > thresholdMs && (!slow || ms > slow.ms)) slow = { name, ms };
  }
  return slow;
}

function tickTimingNote(receipt) {
  return Number.isFinite(receipt.total_ms) ? `, took ${tookSeconds(receipt.total_ms)}` : '';
}

function slowStepLine(receipt, thresholdMs = SLOW_STEP_MS) {
  const slow = slowestStep(receipt, thresholdMs);
  return slow ? `slow step: ${slow.name} took ${tookSeconds(slow.ms)}` : '';
}

// One row of the receipt's green landing list. duration_ms is how long the
// full verify took; 0 is a real value, a missing one stays missing.
function greenVerdictRow(v) {
  const row = { branch: v.branch, action: v.action, reason: v.reason || null, detail: v.detail || null, failing: v.verify ? v.verify.failing : undefined };
  // Not checked this run: what it was the last time it was.
  if (v.was) row.was = v.was;
  if (v.verify && Number.isFinite(v.verify.duration_ms)) row.duration_ms = v.verify.duration_ms;
  // A failed check keeps its exit code and the line that says what broke,
  // so a red or could-not-tell row is never just a word.
  if (v.verify && v.verify.status !== 0 && v.verify.status !== undefined) {
    row.exit_code = v.verify.status;
    if (v.verify.error_line) row.error_line = v.verify.error_line;
  }
  if (v.pr) row.pr = v.pr;
  if (v.url) row.url = v.url;
  if (v.hand_back) row.hand_back = v.hand_back;
  if (v.regenerated) row.regenerated = v.regenerated;
  if (v.known_red) row.known_red = v.known_red;
  // A green second run keeps the first red in the receipt.
  if (v.verify && v.verify.rerun_of) row.rerun_of = v.verify.rerun_of;
  if (v.local_check) row.local_check = v.local_check;
  // Where the change's check receipt came from, and the lander's own check time.
  if (v.check_receipt) row.check_receipt = v.check_receipt;
  if (v.check_seconds !== undefined) row.check_seconds = v.check_seconds;
  // How long the row waited for a busy machine, in words.
  if (v.waited) {
    row.waited = v.waited;
    row.waited_ms = v.waited_ms;
  }
  return row;
}

async function runTickBody(root, { json, policy, receipt, engineValidationDeps = {}, clock, timer }) {
  // runTick hands in the timer it started before the lock check. The total
  // covers the wait for the lock too. Called alone, the body starts its own.
  const { timed, finish } = timer || createTickTimer(receipt, clock);

  timed('engine_receipt_sweep', () => {
    try {
      receipt.engine_receipt_sweep = sweepEngineAskReceipts(root);
    } catch (err) {
      receipt.engine_receipt_sweep_error = String((err && err.message) || err).slice(0, 200);
    }
  });
  timed('fleet_receipt_sweep', () => {
    try {
      const fleetSweep = sweepFleetReceipts(root);
      if (fleetSweep.scanned > 0) receipt.fleet_receipt_sweep = fleetSweep;
    } catch (err) {
      receipt.fleet_receipt_sweep_error = String((err && err.message) || err).slice(0, 200);
    }
  });

  timed('ssh_agent_sweep', () => runSshAgentSweep(root, receipt));
  timed('lost_run_sweep', () => runLostRunSweep(root, receipt));

  await timed('engine_answer_validation', () => runEngineAnswerValidation(root, receipt, engineValidationDeps));

  // 1. certify and land in one task process. Keeping both phases together lets
  // the landing gate reuse the live certification verifier result without
  // persisting trust across heartbeats. Denied lanes and check-less proofs wait.
  // No hardcoded --limit here: a fixed low cap (this used to be 12) silently
  // undercounts a real backlog every single tick: 12/hour forever even with
  // 78 certified rows waiting. Let `atris task auto-accept-certified` apply
  // its own default (12 without --all, a high safety cap under --all) so a
  // policy with accept_all:true actually drains the full certified set.
  // Refresh origin once, before anything is accepted: the landing proof reads
  // origin's target, and a stale ref would call landed work unlanded.
  timed('origin_refresh', () => refreshLandingRefs(root));
  // 0a. a refused check is rewritten or sent back before the second check
  // runs, so a rewritten one is checked in this same pass.
  if (policy.check_reroute !== false) timed('check_reroute', () => runCheckReroute(root, receipt));
  // 0b. checked work already merged is done without re-running its checks.
  if (policy.checked_merged_done !== false) timed('checked_merged_done', () => runCheckedMergedDone(root, receipt));
  const pendingReviewRows = readProjection(root)
    .filter((task) => task && task.status === 'review')
    .filter((task) => String(task.review?.approval_status || task.metadata?.approval_status || 'pending') === 'pending')
    .length;
  const acceptTimeoutMs = acceptSweepTimeoutMs(pendingReviewRows);
  const cliArgs = acceptCommandArgs(policy, acceptTimeoutMs);
  const accept = timed('accept_certify', () => runOwnCli(root, cliArgs, acceptTimeoutMs));
  let acceptResults = [];
  try {
    const parsed = JSON.parse(accept.stdout);
    const results = Array.isArray(parsed.results) ? parsed.results : [];
    acceptResults = results;
    // A refused sweep (ok:false, a guard tripped, policy race) carries no
    // summary fields. Name the reason instead of leaving nulls that read as
    // "no work": a blind heartbeat must say WHY it is blind.
    if (parsed.ok === false) {
      receipt.accept_error = String(parsed.reason || 'auto-accept refused');
    }
    receipt.reviews_certified = parsed.certification?.certified ?? 0;
    if (parsed.certification && parsed.certification.ok !== true) {
      receipt.certify_error = 'certify-verified failed';
    }
    // Accepted is a review verdict; landed is a git fact. Only work whose
    // landing proof passed (lib/landing-proof.js) may be called landed. The
    // rest is named with the reason, so an accept over an empty or unpushed
    // commit reads as what it is instead of padding the landed count.
    const acceptedRows = results.filter((r) => r.action === 'accepted');
    receipt.accepted = acceptedRows.map((r) => r.ref);
    receipt.landed = acceptedRows.filter((r) => r.landing && r.landing.status === 'landed').map((r) => r.ref);
    const notLanded = acceptedRows
      .filter((r) => !r.landing || r.landing.status !== 'landed')
      .map((r) => ({
        ref: r.ref,
        status: (r.landing && r.landing.status) || 'unverified',
        reason: (r.landing && r.landing.reason) || 'no_landing_proof',
      }));
    if (notLanded.length) receipt.accepted_not_landed = notLanded;
    const citationBlocks = results
      .filter((r) => r.action === 'skipped' && r.proof_state === 'suite_green_citation_required')
      .map((r) => ({ ref: r.ref, reason: r.reason }));
    if (citationBlocks.length) receipt.citation_blocks = citationBlocks;
    // A verifier the machine cannot execute is a broken harness, not a verdict
    // on the diff. It must never sit quietly in the skipped pile: surface it
    // as an alarm so a wedged loop is visible on the first tick, not the 480th.
    // Not filtered by action: an unrunnable check surfaces as `skipped` from
    // the eligibility gate and as `revised`/`revise_failed` from the landing
    // gate. The reason is the signal, not the lane it came through.
    const unrunnable = results
      .filter((r) => r && r.action !== 'accepted' && r.reason === 'verify_unrunnable')
      .map((r) => ({
        ref: r.ref,
        cause: r.unrunnable_cause || 'unknown',
        command: r.command || r.verify || null,
      }));
    if (unrunnable.length) {
      receipt.unrunnable_verifiers = unrunnable;
      receipt.alarms = Number(receipt.alarms || 0) + unrunnable.length;
    }
    receipt.certified = parsed.certified ?? null;
    receipt.scanned = parsed.scanned ?? null;
    receipt.revised = parsed.revised ?? null;
    receipt.skipped = parsed.skipped ?? null;
    const waiting = waitingReasonRows(results, parsed.certification?.results);
    if (waiting.length) receipt.waiting_reasons = waiting;
    receipt.undercounted = Boolean(parsed.undercounted);
    // Left for the next hour because the time ran out, not refused.
    const deferred = Number(parsed.deferred || 0) + Number(parsed.certification?.deferred || 0);
    if (deferred) receipt.accept_deferred = deferred;
  } catch (err) {
    receipt.accept_error = describeAcceptKillCause(accept) || accept.stderr.slice(0, 200) || 'auto-accept output unreadable';
  }

  // Checked work marked done above is on the main branch: it landed.
  for (const row of receipt.checked_merged?.done || []) {
    if (!receipt.landed.includes(row.ref)) receipt.landed.push(row.ref);
  }

  // 2a. merged work closes its jobs and clashing work goes back on the list,
  // every hour, whether or not a team loop is running. After the accept step,
  // so work that can be checked and landed the normal way is landed first.
  const mergedClose = timed('merged_close', () => runMergedWorkClose(root, receipt));
  if ((mergedClose.closed || []).length + (mergedClose.sent_back || []).length > 0) {
    try { require('./task').refreshKeptTaskList(root); } catch {}
  }

  // 2b. tell the operator the moment something lands: one text, one landing
  // sentence per piece (the day-one PM sentence written at finish time),
  // capped at three with the rest counted. Off with live_updates: false.
  const tasksForLive = readProjection(root);
  if (receipt.landed.length > 0 && policy.imessage_to && policy.live_updates !== false) timed('live_update', () => {
    const text = autoland.composeLiveUpdate({
      landedRefs: receipt.landed,
      tasks: tasksForLive,
      project: projectName(root),
      root,
    });
    if (text) {
      // Keep the exact operator surface beside the delivery result. The next
      // linguist pass must audit what was sent, not reconstruct today's code.
      receipt.live_update_text = text;
      const sent = autoland.sendImessage(root, policy.imessage_to, text);
      receipt.live_update_sent = sent.ok;
    }
  });

  // 3. alarm on anything waiting on a human past the line
  const state = autoland.readState(root);
  // The morning list: protected work that passed both checks, kept fresh
  // every hour so the digest shows what waits on one tap today.
  if (receipt.checked_merged && !receipt.checked_merged.error) {
    state.checked_protected = { at: receipt.at, rows: checkedProtectedRows(receipt.checked_merged.protected) };
  }
  const tasks = readProjection(root);
  const waiting = autoland.waitingOnHuman(tasks);
  const protectedWaiting = protectedReviewWaiting(root, policy, waiting);
  const alarmHours = Number(policy.alarm_hours) || autoland.DEFAULT_ALARM_HOURS;
  const due = autoland.dueForAlarm(waiting, state, { alarmHours });
  if (due.length > 0 && policy.imessage_to) timed('alarm', () => {
    const text = autoland.composeAlarm({ waiting: due, project: projectName(root), alarmHours });
    const sent = autoland.sendImessage(root, policy.imessage_to, text);
    if (sent.ok) {
      autoland.markAlerted(state, due);
      receipt.alarms = Number(receipt.alarms || 0) + due.length;
    }
  });

  // 3b. janitor, every tick: a mission left paused past 48h and a worktree
  // already merged into base are the same rot pattern as an unlanded branch,
  // left alone they accumulate until a human runs `mission stop` and
  // `worktree cleanup --apply` by hand, which is exactly the chore autoland
  // exists to remove. Off switch: policy.janitor === false (default on, the
  // same absent-means-on convention as live_updates/strict_verify). Counts
  // accumulate in state so the daily digest reports the day's total, not
  // just the last tick's.
  receipt.missions_stopped = 0;
  receipt.missions_held = 0;
  receipt.worktrees_reaped = 0;
  if (policy.janitor !== false) timed('janitor', () => {
    let stoppedMissions = [];
    let heldMissions = [];
    try {
      const { reapPausedMissions } = require('./mission');
      stoppedMissions = reapPausedMissions(root);
      heldMissions = Array.isArray(stoppedMissions.held) ? stoppedMissions.held : [];
      receipt.missions_stopped = stoppedMissions.length;
      if (stoppedMissions.length > 0) receipt.missions_stopped_refs = stoppedMissions.map((m) => m.id);
      if (stoppedMissions.length > 0) receipt.missions_stopped_reasons = missionReasonBreakdown(stoppedMissions, 'stale');
      receipt.missions_held = heldMissions.length;
      if (heldMissions.length > 0) {
        receipt.missions_held_refs = heldMissions.map((m) => m.id);
        receipt.missions_held_reasons = missionReasonBreakdown(heldMissions, 'operator-required');
      }
    } catch (err) {
      receipt.janitor_mission_error = String((err && err.message) || err).slice(0, 200);
    }
    try {
      const { cleanupWorktrees } = require('./worktree');
      const cleaned = cleanupWorktrees({ root, apply: true, by: 'atris autoland' });
      receipt.worktrees_reaped = cleaned.removed.length;
      if (cleaned.removed.length > 0) receipt.worktrees_reaped_paths = cleaned.removed.map((w) => w.path);
    } catch (err) {
      receipt.janitor_worktree_error = String((err && err.message) || err).slice(0, 200);
    }
    recordJanitorState(state, { stopped: stoppedMissions, held: heldMissions, worktrees: receipt.worktrees_reaped });
  });

  // 3b2. green landing, every tick: up to five stale branches, one at a
  // time, are caught up with base in a scratch checkout. On GitHub each goes
  // through a pull request and the merge queue; base is never pushed. When
  // the base requires hosted checks they are the gate and no local suite
  // runs; otherwise the full verify runs in the scratch checkout and a red
  // branch opens a close flag. A local check that runs out of time is could
  // not tell, never red. Pull requests queued earlier are read back first:
  // merged is done, failed hosted checks go back to a builder as a job. A
  // clash outside the map goes back to a builder as a job. Off by policy:
  // green_landing:false. green_landing_local_check: true or false overrides
  // the base's rules. The local check starts one suite per run
  // (green_landing_local_suites raises it), one at a time across the machine,
  // and none when the load is above twice the cores. A busy machine is waited
  // for, at most 15 minutes a run (green_landing_wait_minutes). A branch whose pull
  // request was closed, is held for a person (green_landing_hold_labels names
  // the label words) or cannot be read is left alone; one merged at its tip
  // counts as landed. Scratch copies live under ~/.atris/land-green-scratch
  // (green_landing_scratch_dir names another parent), and copies a killed run
  // left are swept at the start of each run.
  if (policy.green_landing !== false) timed('green_landing', () => {
    try {
      const { landStaleGreenBranches, summaryLine, DEFAULT_LIMIT, localCheckSetting, holdLabelSetting, machineWaitSetting, scratchDirSetting } = require('../lib/land-green');
      const { receiptGateSetting, checkSecondsSetting } = require('../lib/land-receipt-gate');
      const green = landStaleGreenBranches(root, {
        receipts: receiptGateSetting(policy),
        checkSeconds: checkSecondsSetting(policy),
        verifyCommand: policy.verify_command || undefined,
        limit: Number(policy.green_landing_limit) > 0 ? Number(policy.green_landing_limit) : DEFAULT_LIMIT,
        localCheck: localCheckSetting(policy),
        localSuites: Number(policy.green_landing_local_suites) > 0 ? Number(policy.green_landing_local_suites) : undefined,
        holdLabels: holdLabelSetting(policy),
        waitMinutes: machineWaitSetting(policy),
        scratchDir: scratchDirSetting(policy),
        machine: true,
      });
      receipt.green_landing = {
        candidates: green.candidates.length,
        merge_path: green.merge_path,
        local_check: green.local_check,
        receipt_gate: green.receipt_gate,
        local_suites: green.local_suites,
        machine_wait: green.machine_wait,
        scratch_sweep: green.scratch_sweep,
        followed: (green.followed || []).map((r) => ({ branch: r.branch, number: r.number, state: r.state, checks: r.checks, hand_back: r.hand_back })),
        merged_by_pull_request: green.merged_by_pull_request,
        landed: green.landed,
        queued: green.queued,
        handed_back: green.handed_back,
        red: green.red,
        could_not_tell: green.could_not_tell,
        not_rechecked: green.not_rechecked,
        verdicts: green.verdicts.map(greenVerdictRow),
        summary: summaryLine(green),
        waiting: green.waiting_pile ? green.waiting_pile.line : null,
      };
      state.green_landing = { at: green.at, ...receipt.green_landing };
    } catch (err) {
      receipt.green_landing_error = String((err && err.message) || err).slice(0, 200);
    }
  });

  // 3c. landing sweep, every tick: merged branch residue is cleared,
  // TTL-expired work is salvaged before deletion, and 48h-stale active work
  // is carried into the digest instead of silently aging forever.
  timed('landing_sweep', () => {
    try {
      const landingSweep = sweepLanding(root, { refresh: false });
      receipt.reaped = landingSweep.reaped;
      receipt.landing_sweep = {
        before: landingSweep.before,
        after: landingSweep.after,
        stale: landingSweep.stale.length,
        human: landingSweep.human.length,
      };
      if (landingSweep.reaped.bundleError) {
        receipt.reap_error = `backup failed, unlanded work kept in place: ${landingSweep.reaped.bundleError}`;
      }
      recordLandingSweepState(state, landingSweep);
    } catch (err) {
      receipt.reap_error = String((err && err.message) || err).slice(0, 200);
      recordLandingSweepState(state, null, { error: receipt.reap_error });
    }
  });

  // 3c2. idle work resolves itself, every tick. Finished work that sat still
  // past the grace period (policy.idle_close_days, default 7) and can never
  // land on its own is closed with a plain reason; done and long-idle rows
  // leave the list. This used to run only when someone opened a session, so
  // nights and trips piled up work nobody would ever land. Protected lanes
  // (money, deploys, security, customer, outward) are never closed by idle
  // time. Off switch: policy.idle_sweep === false or policy.janitor === false.
  if (policy.janitor !== false && policy.idle_sweep !== false) timed('idle_sweep', () => {
    try {
      const liveReasons = new Map(acceptResults
        .filter((r) => r && r.ref && r.reason && r.action !== 'accepted')
        .map((r) => [r.ref, r.reason]));
      const kept = require('../lib/task-list-keeper').keepWorkspaceTaskList(root, { actor: 'autoland', includeDone: false });
      const idle = require('../lib/idle-review-sweep').sweepIdleReviews(root, {
        tasks: readProjection(root),
        policy,
        liveReasons,
      });
      const putAway = (kept.put_away || []).length + (kept.reaped || []).length;
      if (putAway + idle.closed.length > 0) require('./task').refreshKeptTaskList(root);
      receipt.idle_sweep = {
        closed: idle.closed.map((c) => ({ ref: c.ref, reason: c.reason })),
        put_away: putAway,
        human_waiting: idle.human_waiting.length,
      };
    } catch (err) {
      receipt.idle_sweep_error = String((err && err.message) || err).slice(0, 200);
    }
  });
  try {
    const { appendOvernightNote, tickSummaryLine } = require('../lib/cleanup-summary');
    const line = tickSummaryLine({
      landed: (receipt.landed || []).length,
      closed: receipt.idle_sweep ? receipt.idle_sweep.closed.length : 0,
      putAway: receipt.idle_sweep ? receipt.idle_sweep.put_away : 0,
      needYou: receipt.idle_sweep ? receipt.idle_sweep.human_waiting : protectedWaiting.length,
    });
    if (line) {
      appendOvernightNote(root, line);
      receipt.summary_line = line;
    }
  } catch {
    // The journal line is a courtesy; it never fails the tick.
  }

  // 3d. wish sweep: queued wishes are allowed to wake a mission without a
  // foreground `atris wish` session, but they must never endanger landing.
  timed('wish_dispatch', () => {
    try {
      const wishDispatch = require('./wish').sweepWishes(root);
      receipt.wish_dispatch = wishDispatch;
    } catch (err) {
      receipt.wish_dispatch_error = String((err && err.message) || err).slice(0, 200);
    }
  });

  // 3e. map fold, once an hour: map notes member changes saved as their own
  // files under atris/refs/map-notes.d/ are folded into the shared map notes
  // on main and removed, in one pushed commit. Off by policy: map_fold:false.
  if (policy.map_fold !== false) timed('map_fold', () => {
    try {
      const { foldDue, foldMapNotesOnMain } = require('../lib/member-map-fold');
      if (foldDue(state.last_map_fold_at)) {
        const fold = foldMapNotesOnMain(root);
        receipt.map_fold = { folded: fold.folded, added: fold.added || 0, reason: fold.reason || null };
        if (fold.reason !== 'main_unreadable') state.last_map_fold_at = new Date().toISOString();
      }
    } catch (err) {
      receipt.map_fold_error = String((err && err.message) || err).slice(0, 200);
    }
  });

  // 4. daily digest at the configured hour
  const today = localDay();
  const digestHour = Number(policy.digest_hour ?? autoland.DEFAULT_DIGEST_HOUR);
  if (digestHourDue(state, digestHour) && !digestSentToday(state)) timed('daily_digest', () => {
    receipt.digest_due = true;
    let waitingWishes = [];
    try {
      waitingWishes = require('./wish').waitingOperatorWishes(root);
    } catch {}
    const text = autoland.composeDigest({
      accepted: autoland.acceptedInLastDay(readAcceptedTaskHistory(root, tasks)),
      waiting,
      protectedWaiting,
      checkedProtected: state.checked_protected?.rows || [],
      waitingWishes,
      landed: landSummarySafe(root),
      project: projectName(root),
      nextMoves: digestNextMoves(root),
      acceptAll: Boolean(policy.accept_all),
      reapError: state.last_reap_error?.error || null,
      janitor: state.janitor || null,
      landingSweep: state.landing_sweep || null,
      root,
    });
    if (policy.imessage_to) {
      const sent = autoland.sendImessage(root, policy.imessage_to, text);
      receipt.digest_sent = sent.ok;
    }
    receipt.digest_text = text;
    state.last_digest_date = today;
    state.last_digest_local = true;
    delete state.janitor;

    // 5. once a day, keep the receipt shelf lean: compress old run receipts
    // into the manifest and drop unreferenced clutter, newest 200 kept.
    const prune = runOwnCli(root, ['mission', 'prune-runs', '--apply', '--days', '14', '--keep-newest', '200', '--json']);
    try {
      const pruned = JSON.parse(prune.stdout);
      receipt.receipts_pruned = pruned.pruned_count ?? pruned.pruned ?? pruned.removed ?? 0;
    } catch {
      receipt.receipts_pruned = null;
    }
  });

  // 5b. daily keep/revert experiment, self-gated inside experiments daily;
  // hourly ticks are harmless no-ops after the first run each day.
  if (policy.daily_experiment !== false) {
    timed('daily_experiment', () => {
      const daily = runOwnCli(root, ['experiments', 'daily', '--json']);
      receipt.daily_experiment = {
        status: daily.status,
        stdout: daily.stdout.trim(),
        stderr: daily.stderr.slice(0, 200) || null,
      };
      try {
        receipt.daily_experiment.result = JSON.parse(daily.stdout.trim());
      } catch {
        receipt.daily_experiment.result = null;
      }
    });
  } else {
    receipt.daily_experiment_skipped = true;
  }

  // 6. once a day, do slower mission cleanup. Landing cleanup runs hourly
  // above, outside this date gate, so limbo cannot silently accumulate.
  if (state.last_mission_cleanup_date !== today) timed('mission_cleanup', () => {
    // Missions rot the same way branches do: paused/planning/ready and
    // untouched for a week means abandoned. Age them out under the same
    // daily gate so `mission list` shows work, not archaeology.
    try {
      const { expireStaleMissions } = require('./mission');
      const expiredMissions = expireStaleMissions(root);
      const heldMissions = Array.isArray(expiredMissions.held) ? expiredMissions.held : [];
      if (expiredMissions.length > 0) receipt.expired_missions = expiredMissions.length;
      if (expiredMissions.length > 0) receipt.expired_mission_reasons = missionReasonBreakdown(expiredMissions, 'stale');
      if (expiredMissions.length > 0) recordJanitorState(state, { stopped: expiredMissions });
      if (heldMissions.length > 0) {
        receipt.expired_missions_held = heldMissions.length;
        receipt.expired_missions_held_refs = heldMissions.map((m) => m.id);
        receipt.expired_missions_held_reasons = missionReasonBreakdown(heldMissions, 'operator-required');
        recordJanitorState(state, { held: heldMissions });
      }
    } catch (err) {
      receipt.mission_expiry_error = String((err && err.message) || err).slice(0, 200);
    }
    try {
      const missionVerify = verifyClosedTaskMissions(root, readProjection(root));
      if (missionVerify.verified.length > 0) receipt.verified_missions = missionVerify.verified;
      if (missionVerify.errors.length > 0) receipt.mission_verify_errors = missionVerify.errors;
    } catch (err) {
      receipt.mission_verify_errors = [{ error: String((err && err.message) || err).slice(0, 200) }];
    }
    state.last_mission_cleanup_date = today;
  });

  // 7. once a day, prune old run records: the newest 200 and the last 14 days
  // stay, and so does every record a job names, the newest of each kind and
  // every file git tracks. Off by policy: runs_prune:false.
  if (policy.runs_prune !== false && state.last_runs_prune_date !== today) timed('runs_prune', () => {
    try {
      const { autoPruneRuns } = require('../lib/runs-prune');
      receipt.runs_prune = autoPruneRuns(root, { apply: true });
    } catch (err) {
      receipt.runs_prune_error = String((err && err.message) || err).slice(0, 200);
    }
    state.last_runs_prune_date = today;
  });
  autoland.writeState(root, state);

  // Stamped last. The total covers every step and the state write.
  finish();
  try {
    persistTickReceipt(root, receipt);
  } catch (err) {
    receipt.receipt_error = String((err && err.message) || err).slice(0, 200);
  }

  if (json) console.log(JSON.stringify(receipt));
  else {
    const reapedTotal = Number(receipt.reaped?.branches || 0) + Number(receipt.reaped?.worktrees || 0);
    const reapNote = reapedTotal > 0 ? `, reaped ${receipt.reaped.branches} landed/overdue branches` : '';
    const janitorNote = `, janitor stopped ${receipt.missions_stopped} mission${receipt.missions_stopped === 1 ? '' : 's'} + reaped ${receipt.worktrees_reaped} worktree${receipt.worktrees_reaped === 1 ? '' : 's'}`;
    const heldNote = receipt.missions_held ? `, held ${receipt.missions_held} human-blocked mission${receipt.missions_held === 1 ? '' : 's'}` : '';
    const wishNote = `, ${wishSweepSummaryLine(receipt.wish_dispatch, receipt.wish_dispatch_error)}`;
    const engineSweepNote = engineReceiptSweepNote(receipt);
    const receiptNote = receipt.receipt_path ? `, receipt ${receipt.receipt_path}` : '';
    // Deltas alone ("0 certified, 0 landed") are true and useless: they read
    // as "nothing to do" whether the queue is empty or 19-deep and wedged.
    // Always print the standing backlog, and name work that cleared every
    // gate and still did not land. That is the shape of a stuck loop.
    const stuckNote = stuckBacklogNote(receipt);
    const summary = `autoland tick: ${receipt.reviews_certified ?? 0} reviews certified, ${receipt.landed.length} landed${receipt.landed.length ? ` (${receipt.landed.join(', ')})` : ''}${acceptedNotLandedNote(receipt)}${checkedMergedNote(receipt)}${mergedCloseNote(receipt)}, ${receipt.alarms} alarms${stuckNote}, digest ${digestTickStatus(receipt)}${reapNote}${janitorNote}${heldNote}${wishNote}${engineSweepNote}${sshAgentSweepNote(receipt)}${lostRunSweepNote(receipt)}${tickTimingNote(receipt)}${receiptNote}`;
    const validationLine = engineAnswerValidationLine(receipt);
    if (validationLine) console.log(validationLine);
    console.log(gateForHuman(summary).text);
    const slowLine = slowStepLine(receipt);
    if (slowLine) console.log(slowLine);
    for (const fulfilled of receipt.wish_dispatch?.fulfilled_results || []) {
      if (fulfilled.review_ask) console.log(fulfilled.review_ask);
    }
  }
  return 0;
}

function showHelp() {
  console.log('');
  console.log(`atris autoland: you approve the policy once; ${autoland.certifiedWorkLandsPhrase(process.cwd())}`);
  console.log('');
  console.log('finished work that passed its checks and two independent reviews lands');
  console.log('automatically with a receipt. money, deploys, security, customer, and');
  console.log('outward-facing work waits for you unless you include protected work.');
  console.log('');
  console.log('recommended agent flight checks:');
  console.log('  fast suite: npm run test:fast');
  console.log('  focused: node --test <focused files>');
  console.log('record one runnable verifier; autoland reruns the recorded check.');
  console.log('');
  console.log('  atris autoland                     what would land, what waits for you');
  console.log('  atris autoland on [--to <phone>]   flip it on: hourly heartbeat, daily');
  console.log('                                     message, ping when something waits');
  console.log('                                     on you past 24h');
  console.log('  atris autoland on --all            lower the bar: everything lands except');
  console.log('                                     the protected lanes; a failing recorded');
  console.log('                                     check still blocks');
  console.log('  atris autoland on --include-protected  include protected work in the policy');
  console.log('  atris autoland off                 back to approving every item');
  console.log('  atris autoland digest [--send]     the daily message, now');
  console.log('  atris autoland tick [--json]       one heartbeat (what the hourly cron runs)');
  console.log('  atris autoland tick --dry-run      what the heartbeat would close, send back,');
  console.log('                                     and check, without changing anything');
  console.log('');
  console.log('help is always read-only: atris autoland tick --help never lands work.');
  console.log('');
  return 0;
}

function wantsHelp(args = []) {
  return args.some((arg) => arg === 'help' || arg === '--help' || arg === '-h');
}

function autolandCommand(args = []) {
  const [sub, ...rest] = args;
  if (wantsHelp(args)) return showHelp();
  if (!sub || sub.startsWith('--')) return showStatus(repoRoot(), args);
  // The hourly tick starts under cron's PATH, where the first git may not
  // start at all; move a working one first before any git runs.
  // gh and npm live in the package folders cron and launchd leave off PATH.
  if (sub === 'tick') toolPath.ensureToolPath();
  if (sub === 'tick') require('../lib/git-spawn').ensureWorkingGit();
  const root = repoRoot();
  if (sub === 'on') return turnOn(root, rest);
  if (sub === 'off') return turnOff(root);
  if (sub === 'tick') return runTick(root, rest);
  if (sub === 'digest') return runDigest(root, rest);
  if (sub === 'status') return showStatus(root, rest);
  console.error(`atris autoland: unknown subcommand '${sub}' (try: atris autoland help)`);
  return 1;
}

module.exports = {
  autolandCommand,
  digestHourDue,
  digestSentToday,
  digestNextMoves,
  acceptSweepTimeoutMs,
  describeAcceptKillCause,
  spawnCapture,
  digestStoryRows,
  digestTickStatus,
  engineAnswerValidationLine,
  explainResult,
  operatorReady,
  readAcceptedTaskHistory,
  hasAgentJargon,
  runEngineAnswerValidation,
  runTickBody,
  createTickTimer,
  greenVerdictRow,
  slowStepLine,
  tickTimingNote,
  stuckBacklogNote,
  waitingReasonRows,
  acceptCommandArgs,
  runSshAgentSweep,
  sshAgentSweepNote,
  showStatus,
  turnOn,
  turnOff,
  runLostRunSweep,
  lostRunSweepNote,
  sweepLanding,
  verifyClosedTaskMissions,
};
