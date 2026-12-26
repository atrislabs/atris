'use strict';

// The roadmap, mission log, task projection and dispatch queue have different
// lifetimes. Join by stable ids only. Never infer completion from a claim.
const fs = require('node:fs');
const path = require('node:path');
const moves = require('./next-moves');
const feed = require('./feed-core');
const { receiptVerifierPassed } = require('./receipt-evidence');

function verifiedChange(root, id, mission) {
  if (!mission.receipt_path) return null;
  try {
    const base = fs.realpathSync(root);
    const file = fs.realpathSync(path.resolve(base, mission.receipt_path));
    if (!file.startsWith(base + path.sep) || !fs.statSync(file).isFile()) return null;
    const receipt = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (receipt.mission_id !== id || receiptVerifierPassed(receipt) !== true) return null;
    if (receipt.completion_gate?.forced || receipt.mission?.completion_gate?.forced) return null;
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

function loopSnapshot(root) {
  const roadmap = moves.roadmapItemsByState(root);
  const tasks = moves.readTasksProjection(root);
  const runs = feed.readRuns(root).filter(r => ['queued', 'running'].includes(r?.status));
  const byTask = new Map(runs.filter(r => r.task_id).map(r => [r.task_id, r]));
  const last = new Map();
  const members = [];
  for (const task of tasks) {
    if (task?.status !== 'done' || !task.claimed_by) continue;
    const prev = last.get(task.claimed_by);
    if (!prev || (task.done_at || task.updated_at) > (prev.done_at || prev.updated_at)) last.set(task.claimed_by, task);
  }
  function add(owner, title, status, reason, id) {
    const prior = last.get(owner);
    members.push({ id, owner, title, status, blocker: reason || null,
      landed: typeof prior?.result === 'string' && prior.result || prior?.title || null });
  }
  for (const task of tasks) {
    if (!['claimed', 'review', 'failed', 'blocked'].includes(task?.status)) continue;
    const run = byTask.get(task.id);
    byTask.delete(task.id);
    add(run?.member || task.claimed_by, task.title, run?.status || task.status,
      task.metadata?.blocked_reason || task.metadata?.blocker?.reason || run?.reason, task.id);
  }
  for (const run of runs) {
    if (!run.task_id || byTask.has(run.task_id)) {
      add(run.member, run.title || run.kind, run.status, run.reason, run.task_id || run.id);
    }
  }
  const missions = [];
  const rows = moves.readMissionRecords(root);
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
    const change = verifiedChange(root, id, row);
    if (change) landed.set(id, change);
  }
  for (const [id, m] of current) {
    if (ended.has(m.status)) continue;
    missions.push({ id, owner: m.owner, title: moves.missionVisibleTitle(m), status: m.status,
      blocker: missionBlocker(m),
      landed: landed.get(id) || null });
  }
  return { roadmap, remaining: roadmap.open.length + roadmap.claimed.length, missions, members };
}

module.exports = { loopSnapshot };
