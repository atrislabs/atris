'use strict';

// Both the automatic sweep and read-only views must check every task
// against the current attempt, including when the primary task changed.
function provenLinks(root, db, scope, wish, link) {
  const { missionLinkedTaskGate, linkedScope } = require('./mission-task-gate');
  if (!link || link.cloud || !scope.visible(link) || !scope.visible(wish)) return false;
  const gate = missionLinkedTaskGate(link, root, { db });
  if (!gate.ok || !gate.tasks.length) return false;
  if (wish.task_id && !gate.tasks.some(row => row.task_id === wish.task_id && row.state === 'accepted')) return false;
  const taskDb = require('./task-db');
  const linked = gate.tasks.map(row => taskDb.getTask(db, row.task_id));
  return linked.every(scope.visible) && Boolean(linkedScope([wish, link, ...linked]));
}

// Only claimed completions have an entry. A failed lookup must not turn
// into an approval, or create an empty task store just to print the list.
function wishOutcomes(root, wishes) {
  const outcomes = new Map();
  const moves = require('./next-moves');
  const { invalidTaskLinks, linkedTaskRefs } = require('./mission-task-gate');
  const scope = require('./element-loop-scope').loopScope(root);
  let incomplete = false;
  const missions = wishes.some(w => w.mission_id)
    ? moves.latestMissionRecords(root, moves.readMissionRecords(root, () => { incomplete = true; })) : new Map();
  let db;
  try {
    for (const wish of wishes) {
      const mission = missions.get(wish.mission_id);
      const reported = ['complete', 'completed', 'fulfilled'].includes(wish.status)
        || ['verified', 'passed', 'success'].includes(wish.verify_status)
        || (['delegated', 'decomposed'].includes(wish.status) && mission?.status === 'complete');
      if (!reported) continue;
      outcomes.set(wish.id, 'stuck');
      if (wish.cloud || wish.cloud_scope || !scope.visible(wish) || invalidTaskLinks(wish)) continue;
      if (wish.mission_id && (incomplete || !mission || mission.cloud || !scope.visible(mission))) continue;
      const link = mission || wish;
      if (invalidTaskLinks(link)) continue;
      if (wish.task_id || linkedTaskRefs(link).length) {
        try {
          if (!db) {
            const { DatabaseSync } = require('node:sqlite');
            db = new DatabaseSync(require('./task-db').getDbPath(), { readOnly: true });
            db.exec('BEGIN');
          }
          if (!provenLinks(root, db, scope, wish, link)) continue;
        } catch { continue; }
      } else if (wish.status === 'fulfilled') continue;
      outcomes.set(wish.id, 'done');
    }
  } finally {
    if (db) db.close();
  }
  return outcomes;
}

module.exports = { provenLinks, wishOutcomes };
