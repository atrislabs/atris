'use strict';

// The roadmap, mission log, task projection and dispatch queue have different
// lifetimes. Join by stable ids only. Never infer completion from a claim.
const fs = require('node:fs');
const path = require('node:path');
const moves = require('./next-moves');
const feed = require('./feed-core');

function lastChange(root, mission) {
  if (!mission.receipt_path) return null;
  try {
    const base = fs.realpathSync(root);
    const file = fs.realpathSync(path.resolve(base, mission.receipt_path));
    if (!file.startsWith(base + path.sep) || !fs.statSync(file).isFile()) return null;
    const receipt = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (receipt.mission_id && receipt.mission_id !== (mission.id || mission.mission_id)) return null;
    const change = receipt.result?.landing?.changed;
    return typeof change === 'string' ? change : null;
  } catch { return null; }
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
  for (const [id, m] of moves.latestMissionRecords(root)) {
    if (['complete','completed','stopped','cancelled','done'].includes(m.status)) continue;
    const blocked = ['blocked','paused','failed'].includes(m.status);
    missions.push({ id, owner: m.owner, title: moves.missionVisibleTitle(m), status: m.status,
      blocker: blocked ? m.blocker?.reason || m.stop_reason || m.verifier_result?.reason || m.next_action || null : null,
      landed: lastChange(root, m) });
  }
  return { roadmap, remaining: roadmap.open.length + roadmap.claimed.length, missions, members };
}

module.exports = { loopSnapshot };
