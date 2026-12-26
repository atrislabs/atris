'use strict';

const { linkedScope, savedAttempt, taskEvidence } = require('./mission-task-gate');

// The task can be completed before a PR merges or recorded by a later
// sweep. Only a usable merge timestamp can date the change on its own.
function mergeTime(task) {
  return isoTime(task.metadata?.pull_request?.merged_at);
}

function isoTime(stamp) {
  // Date.parse accepts placeholders like "0" as calendar dates.
  if (typeof stamp !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})$/i.test(stamp)) return null;
  // Reject impossible dates that JavaScript rolls into the next month.
  const day = stamp.slice(0, 10);
  const midnight = new Date(day + 'T00:00:00Z');
  if (!Number.isFinite(midnight.getTime()) || !midnight.toISOString().startsWith(day)) return null;
  const time = Date.parse(stamp);
  return Number.isFinite(time) ? time : null;
}

function pendingMerge(task) {
  const pr = task.metadata?.pull_request;
  if (!pr || typeof pr !== 'object' || pr.state === 'merged') return false;
  const commit = typeof pr.merge_commit === 'string' && /^[a-f0-9]{7,64}$/i.test(pr.merge_commit);
  return !commit && mergeTime(task) === null;
}

function taskTime(value) {
  if (typeof value === 'string' && !/^\d+$/.test(value)) return isoTime(value);
  if (!['number', 'string'].includes(typeof value)) return null;
  const time = Number(value);
  return Number.isSafeInteger(time) && time > 0 ? time : null;
}

// A hand-in can come from someone other than the claimant. Keep the
// original agent: prefix when the normalized stamp represents that claimant.
function completedBy(task, db) {
  const builder = task.metadata?.built_by;
  const claimant = task.claimed_by || null;
  if (typeof builder !== 'string' || !builder.trim()) return claimant;
  const { normalizeActor } = require('./review-integrity');
  // Both agent:scout and agent-scout stamp as agent-scout. Only the
  // hand-in event keeps the original spelling after later review passes.
  if (builder !== claimant || builder.startsWith('agent-')) {
    const events = db ? require('./task-db').listTaskEvents(db, { taskId: task.id, order: 'version_desc' })
      : savedAttempt(task);
    const entry = events.find(e => e.event_type === 'proof_ready' && e.payload?.handed_in_by);
    if (entry?.payload.handed_in_by === builder && normalizeActor(entry.actor) === builder) return entry.actor;
  }
  if (claimant && normalizeActor(claimant) === builder) return claimant;
  // A normalized stamp alone may have stripped a credential delimiter.
  // Without the original name we cannot safely display or match a handoff.
  return null;
}

// A member may run jobs in several businesses at once. A linked run
// inherits missing tags from its task. Conflicts cannot establish history.
function historyKey(owner, task, run) {
  const slug = String(owner || '').replace(/^agent:/, '');
  if (!slug) return null;
  const scope = linkedScope([task, run]);
  return scope && JSON.stringify([slug, ...scope]);
}

function lastChanges(tasks, db, evidence, wanted = null) {
  const last = new Map();
  const finished = tasks.filter(t => t && !pendingMerge(t) &&
    (t.status === 'done' || (t.status === 'archived' && t.metadata?.archived_from === 'done')));
  // A sweep can record an older merge after a newer one. Date each
  // landing once, falling back to the completion time for ordinary tasks
  // and legacy records without a usable merge timestamp.
  const dated = finished.map(task => {
    const completed = taskTime(task.done_at) ?? taskTime(task.updated_at) ?? 0;
    return { task, completed, landed: mergeTime(task) ?? completed };
  });
  dated.sort((a, b) => b.landed - a.landed || b.completed - a.completed);
  for (const { task } of dated) {
    if (wanted && last.size === wanted.size) break;
    const key = historyKey(completedBy(task, db), task);
    if (!key || last.has(key) || (wanted && !wanted.has(key))) continue;
    const history = evidence(task);
    if (history) {
      if (!history.accepted || !history.hasReceipt) continue;
    } else {
      const approval = task.metadata?.approval_status;
      if (task.status !== 'done' || (approval && approval !== 'accepted')) continue;
    }
    last.set(key, task);
  }
  return last;
}

// A compact board can omit the most recent work of a quieter member.
// Keep one last result per active owner and scope, plus unfinished merges.
function workerHistoryIds(tasks, db, root) {
  const wanted = new Set();
  const ids = new Set();
  const evidence = task => task.metadata?.approval_status === 'accepted' || task.metadata?.archived_from === 'done'
    ? taskEvidence(require('./task-db'), db, task) : null;
  for (const task of tasks) {
    if (['claimed', 'review', 'failed', 'blocked'].includes(task.status)
        || (task.status === 'open' && task.metadata?.approval_status === 'revise')) {
      const key = historyKey(task.claimed_by, task);
      if (key) wanted.add(key);
    } else if (pendingMerge(task) && (task.status === 'done' || (task.status === 'archived' && evidence(task)?.accepted))) {
      ids.add(task.id);
    }
  }
  // Helpers need not own a claim. Keep the linked row while a job is
  // finishing, including its scope, even if it already left the board.
  const { localRuns, pidAlive } = require('./feed-run-state');
  const runs = root ? localRuns(root) : [];
  const byId = runs.length ? new Map(tasks.map(task => [task.id, task])) : null;
  for (const run of runs) {
    if (run?.status !== 'queued' && !(run?.status === 'running' && pidAlive(run.pid))) continue;
    const task = byId.get(run.task_id);
    if (task) ids.add(task.id);
    const owner = run.member || task?.claimed_by;
    if (typeof owner !== 'string') continue;
    const key = historyKey(owner, task, run);
    if (key) wanted.add(key);
  }
  if (wanted.size) {
    for (const task of lastChanges(tasks, db, evidence, wanted).values()) ids.add(task.id);
  }
  return ids;
}

module.exports = { pendingMerge, mergeTime, taskTime, historyKey, lastChanges, completedBy, workerHistoryIds };
