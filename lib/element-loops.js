'use strict';

// The roadmap, mission log, task projection and dispatch queue have different
// lifetimes. Join by stable ids only. Never infer completion from a claim.
const fs = require('node:fs');
const path = require('node:path');
const { pendingMerge } = require('./task-landing');
const moves = require('./next-moves');
const feed = require('./feed-core');
const { slugOf, pidAlive } = feed._internal;
const { missionReceiptProblem } = require('./receipt-evidence');

function verifiedChange(root, id, mission, current) {
  if (!mission.receipt_path) return null;
  try {
    const base = fs.realpathSync(root);
    const file = fs.realpathSync(path.resolve(base, mission.receipt_path));
    if (!file.startsWith(base + path.sep) || !fs.statSync(file).isFile()) return null;
    const receipt = JSON.parse(fs.readFileSync(file, 'utf8'));
    // Keep the landing's own tick and outcome across retries, but evaluate
    // its evidence under the active verifier, even after switching back.
    if (receipt.mission_id !== id || missionReceiptProblem(receipt, {
      ...mission,
      verifier: current?.verifier ?? mission.verifier,
      verifier_changed_at: current?.verifier_changed_at ?? mission.verifier_changed_at,
    })) return null;
    const change = receipt.result?.landing?.changed;
    return typeof change === 'string' && change.trim() ? change : null;
  } catch { return null; }
}

function missionBlocker(mission) {
  if (!['blocked', 'paused', 'failed'].includes(mission.status)) return null;
  const check = mission.verifier_result;
  const reason = mission.blocker?.reason || mission.stop_reason || check?.reason;
  if (reason) return reason;
  // Verifier output can contain credentials. Only surface the exit condition.
  if (check?.passed === false) {
    if (check.timed_out) return 'Verifier timed out';
    if (check.signal) return 'Verifier interrupted';
    return Number.isInteger(check.status) ? `Verifier failed (exit ${check.status})` : 'Verifier failed';
  }
  return mission.next_action || null;
}

// Use the same workspace boundaries as task list. The projection is a
// fallback for an offline copy. It can be older than a released claim.
function memberTasks(root, env) {
  const db = feed._internal.openReadOnly(env);
  if (db) {
    try {
      const tasks = require('./task-db').listTasks(db, { workspaceRoot: root });
      if (tasks.length) return { tasks, source: 'live' };
    } finally { db.close(); }
  }
  const saved = moves.readTasksProjection(root, null);
  if (saved) return { tasks: saved, source: 'saved' };
  const unreadable = fs.existsSync(path.join(root, '.atris', 'state', 'tasks.projection.json'));
  return { tasks: [], source: unreadable ? 'unreadable' : 'empty' };
}

function memberRows(tasks, runs) {
  const byTask = new Map();
  for (const run of runs) {
    if (!run.task_id) continue;
    if (!byTask.has(run.task_id)) byTask.set(run.task_id, []);
    byTask.get(run.task_id).push(run);
  }
  const last = new Map();
  for (const task of tasks) {
    if (task?.status !== 'done' || !task.claimed_by || pendingMerge(task)) continue;
    const approval = task.metadata?.approval_status;
    if (approval && approval !== 'accepted') continue;
    const key = slugOf(task.claimed_by);
    const prev = last.get(key);
    if (!prev || (task.done_at || task.updated_at || 0) > (prev.done_at || prev.updated_at || 0)) {
      last.set(key, task);
    }
  }
  const members = [];
  function add(task, run) {
    const owner = run?.member || task?.claimed_by || null;
    const prior = last.get(slugOf(owner));
    const result = prior?.result || prior?.metadata?.result;
    const reason = task?.metadata?.blocked_reason || task?.metadata?.blocker?.reason || run?.reason ||
      (task && pendingMerge(task) ? 'Waiting for merge' : null);
    members.push({
      id: task?.id || run.task_id || run.id, owner,
      title: task?.title || run?.title || run?.kind,
      status: run?.status || task.status, blocker: reason || null,
      landed: typeof result === 'string' && result.trim() ? result : prior?.title || null,
      ...(run ? { run_id: run.id } : {}),
      ...(task && run && task.status !== 'claimed' ? { task_status: task.status } : {}),
    });
  }
  for (const task of tasks) {
    if (!task?.id || !['claimed', 'review', 'failed', 'blocked'].includes(task.status)) continue;
    const active = byTask.get(task.id) || [];
    byTask.delete(task.id);
    // A helper running alongside the claimant must not hide that claimant.
    if (!active.length || (task.claimed_by && active.every(r => r.member && slugOf(r.member) !== slugOf(task.claimed_by)))) {
      add(task, null);
    }
    for (const run of active) add(task, run);
  }
  for (const run of runs) {
    if (!run.task_id || byTask.has(run.task_id)) add(null, run);
  }
  return members;
}

function loopSnapshot(root, env = process.env) {
  const roadmap = moves.roadmapItemsByState(root);
  const { tasks, source } = memberTasks(root, env);
  const notices = [];
  if (source === 'saved') notices.push('Using a saved task list. Recent changes may be missing.');
  if (source === 'unreadable') notices.push('Could not read the task list.');
  const entries = feed.readRuns(root, () => notices.push('Could not read the run queue.'));
  const runs = [];
  let stopped = 0;
  for (const entry of entries) {
    if (entry?.status === 'running' && !pidAlive(entry.pid)) stopped++;
    else if (entry?.status === 'running' || entry?.status === 'queued') runs.push(entry);
  }
  if (stopped) notices.push(stopped === 1 ? 'One recorded worker is no longer running.'
    : stopped + ' recorded workers are no longer running.');
  const members = memberRows(tasks, runs);
  const missions = [];
  let incomplete = false;
  const rows = moves.readMissionRecords(root, () => { incomplete = true; });
  if (incomplete) notices.push('Some mission records could not be read.');
  const current = moves.latestMissionRecords(root, rows);
  const ended = new Set(['complete', 'completed', 'stopped', 'cancelled', 'done']);
  const landed = new Map();
  const seen = new Set();
  // A blocked retry can supersede a passing receipt. Use the newest record
  // for each receipt so earlier snapshots cannot undo a forced override.
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i];
    const id = String(row?.id || row?.mission_id || '').trim();
    if (!id || !row.receipt_path || landed.has(id)) continue;
    if (ended.has(current.get(id)?.status)) continue;
    const key = JSON.stringify([id, row.receipt_path]);
    if (seen.has(key)) continue;
    seen.add(key);
    if (row.completion_gate?.forced) continue;
    const change = verifiedChange(root, id, row, current.get(id));
    if (change) landed.set(id, change);
  }
  for (const [id, m] of current) {
    if (ended.has(m.status)) continue;
    missions.push({ id, owner: m.owner, title: moves.missionVisibleTitle(m), status: m.status,
      blocker: missionBlocker(m),
      landed: landed.get(id) || null });
  }
  return { roadmap, remaining: roadmap.open.length + roadmap.claimed.length, missions, members, task_source: source, notices,
    checks: require('./element-check').latest(root) };
}

function loopLines(snapshot) {
  const lines = [...snapshot.notices];
  const { roadmap, remaining } = snapshot;
  if (remaining || roadmap.done.length) lines.push('Roadmap · ' + remaining + ' left of ' + (remaining + roadmap.done.length));
  for (const [heading, rows] of [['Missions', snapshot.missions], ['Team work', snapshot.members]]) {
    if (!rows.length) continue;
    lines.push(heading);
    for (const row of rows) {
      const state = row.status + (row.task_status ? ' · task ' + row.task_status : '');
      lines.push('  ' + (row.owner || 'Unassigned') + ' · ' + state + ' · ' + row.title);
      if (row.blocker) lines.push('    Blocked by ' + row.blocker);
      if (row.landed) lines.push('    Last change · ' + row.landed);
    }
  }
  if (!snapshot.missions.length && !snapshot.members.length && !snapshot.notices.length) lines.push('No active loops.');
  if (snapshot.checks?.length) lines.push('Latest checks');
  for (const check of snapshot.checks || []) {
    const status = check.verdict === 'failed' ? 'target not met' : check.verdict;
    const score = check.observed_at ? check.value + ' of ' + check.goal + ' · ' + check.observed_at : 'Source unavailable';
    lines.push('  ' + check.label + ' · ' + check.target + ' · ' + status + ' · ' + score);
  }
  return lines.map(line => line.replace(/[\p{Cc}\p{Bidi_Control}]/gu, ' '));
}

module.exports = { loopSnapshot, loopLines };
