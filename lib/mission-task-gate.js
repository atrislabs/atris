'use strict';

// Done means an accepted task plus a receipt. A mission that is linked to
// task(s) may not complete just because its verifier passed: every linked task
// must be done + approval_status accepted, with proof on file. Missions with no
// linked task are not touched by this gate.
//
// Archived tasks: archiving a task wipes its approval (approval_status becomes
// 'archived'), so an archived task is never counted as accepted. The narrowest
// safe rule: an archived task does not block, so an abandoned side task cannot
// jam a mission whose real work was accepted, but a mission whose linked tasks
// are ALL archived has nothing accepted and is refused. Accepting at least one
// live linked task (or --force) is what lets it complete. One exception: a
// task that was done and accepted before the clear-done sweep archived it
// (archived_from 'done' plus an accepting review event) still counts as accepted.

// Validate the journal before collecting refs. The legacy collector coerces
// values for display, which can turn an array into a real ID or lose a list.
function invalidTaskLinks(mission) {
  const ids = mission?.task_ids;
  if (ids != null && (!Array.isArray(ids) || ids.some(id => typeof id !== 'string' || !id.trim()))) return true;
  return [mission?.task_id, mission?.current_task_id, mission?.xp_task?.task_id]
    .some(id => id != null && typeof id !== 'string');
}

function linkedTaskRefs(mission) {
  const refs = [
    ...(Array.isArray(mission?.task_ids) ? mission.task_ids : []),
    mission?.xp_task?.task_id,
    mission?.current_task_id,
    mission?.task_id,
  ];
  return Array.from(new Set(refs.map((ref) => String(ref || '').trim()).filter(Boolean)));
}

// Older local records lack tags. All explicit tags in one link set
// must agree, including tags stored in metadata.
function linkedScope(rows) {
  const parts = [];
  for (const key of ['business_id', 'workspace_id']) {
    let tag = null;
    for (const row of rows) {
      for (const value of [row?.[key], row?.metadata?.[key]]) {
        if (value == null || value === '') continue;
        if (typeof value !== 'string' || !value.trim() || (tag && tag !== value)) return null;
        tag = value;
      }
    }
    parts.push(tag);
  }
  return parts;
}

function normalizeRef(taskDb, value) {
  return taskDb.normalizeTaskRef
    ? taskDb.normalizeTaskRef(value)
    : String(value || '').replace(/[^a-zA-Z0-9]/g, '').toUpperCase();
}

const AMBIGUOUS = Symbol('ambiguous task link');

// Worktrees number tasks separately. A shared display prefix can make
// two different tasks match the same short ID, regardless of list order.
function uniqueShortRef(taskDb, rows, ref) {
  const wanted = normalizeRef(taskDb, ref);
  if (!wanted) return null;
  let hit = null;
  for (const row of rows) {
    if (normalizeRef(taskDb, row.display_id) !== wanted &&
        normalizeRef(taskDb, row.legacy_ref) !== wanted) continue;
    if (hit && hit.id !== row.id) return AMBIGUOUS;
    hit = row;
  }
  return hit;
}

function resolveLinkedTask(taskDb, db, ref, root, cache) {
  const exact = taskDb.getTask(db, ref);
  if (exact) return exact;
  if (!cache.rows) {
    const workspaceRoot = taskDb.workspaceRoot(root);
    cache.rows = taskDb.withTaskDisplayRefs(taskDb.listTasks(db, { workspaceRoot }));
  }
  const hit = uniqueShortRef(taskDb, cache.rows, ref);
  if (hit === AMBIGUOUS) return AMBIGUOUS;
  return hit ? taskDb.getTask(db, hit.id) : null;
}

// Never borrow a prior attempt’s receipt after a reset, including when a
// worker is asked to revise a previously accepted submission.
function* attemptEvents(taskDb, db, task, limit) {
  // A busy task can accumulate many notes after its hand-in. Page by the
  // task's version so notes cannot displace proof or move the boundary.
  let beforeVersion;
  for (;;) {
    const page = taskDb.listTaskEvents(db, { taskId: task.id, order: 'version_desc', limit, beforeVersion });
    const attempt = require('./task-attempt').currentAttempt(page, { newestFirst: true });
    yield* attempt.events;
    if (attempt.reset || page.length < limit) return;
    const oldest = page.at(-1)?.version;
    if (!Number.isSafeInteger(oldest) || (beforeVersion !== undefined && oldest >= beforeVersion)) return;
    beforeVersion = oldest;
  }
}

function taskReceipt(task, readAttempt) {
  const meta = task.metadata || {};
  const stored = String(meta.latest_agent_proof || '').trim();
  if (stored) return stored;
  for (const event of readAttempt(50)) {
    const proof = String(event?.payload?.proof || '').trim();
    if (proof) return proof;
  }
  return '';
}

// The short id the user types and `atris task` prints (T6V-2), not the long
// internal id. Falls back to the long id if the board cannot be read.
function shortTaskRef(taskDb, db, task, root) {
  try {
    // `atris task accept` looks a short id up in the current workspace, so a
    // linked worktree may use a different numbering scheme. Keep its full id.
    if (task.workspace_root && taskDb.workspaceRoot(root) !== task.workspace_root) return task.id;
    const rows = taskDb.withTaskDisplayRefs(taskDb.listTasks(db, { workspaceRoot: task.workspace_root || taskDb.workspaceRoot(root) }));
    const hit = rows.find((row) => row.id === task.id);
    if (hit?.display_id && uniqueShortRef(taskDb, rows, hit.display_id)?.id === task.id) return hit.display_id;
  } catch {
    // fall through to the long id
  }
  return task.display_id || task.id;
}

// The clear-done sweep archives finished tasks, accepted ones included, and
// archiving overwrites the approval. A task that was done when archived and
// has an accepting review on record (reward above zero) still counts as
// accepted; anything else archived does not.
function wasAcceptedBeforeArchive(task, readAttempt) {
  const meta = task.metadata || {};
  if (meta.archived_from !== 'done') return false;
  try {
    for (const event of readAttempt(200)) {
      const kind = event.event_type || event.eventType;
      // acceptTask completes the task before recording acceptance. Reviews
      // earned while still building cannot approve a subsequent completion.
      if (kind === 'completed') break;
      if (kind === 'reviewed' && Number(event.payload?.reward) > 0) return true;
    }
    return false;
  } catch {
    return false;
  }
}

function taskEvidence(taskDb, db, task) {
  return recordedEvidence(task, limit => attemptEvents(taskDb, db, task, limit));
}

function recordedEvidence(task, readAttempt) {
  const approval = task.metadata?.approval_status;
  const archived = task.status === 'archived' || approval === 'archived';
  const accepted = archived ? wasAcceptedBeforeArchive(task, readAttempt)
    : task.status === 'done' && approval === 'accepted';
  return { archived, accepted, hasReceipt: (!archived || accepted) && Boolean(taskReceipt(task, readAttempt)) };
}

// Display only. Compact projections retain a suffix of the task ledger.
// Never bridge a missing version, borrow another task's events or turn
// this offline record into permission for a mission to advance.
function savedAttempt(task) {
  const older = task.history?.receipt_events;
  if (!Array.isArray(task.events) || !task.events.length || (older !== undefined && !Array.isArray(older))) return [];
  const rows = older ? older.concat(task.events) : task.events;
  let version = task.current_version;
  if (!Number.isSafeInteger(version) || version < rows.length) return [];
  for (let i = rows.length - 1; i >= 0; i--) {
    const event = rows[i];
    if (event?.task_id !== task.id || event?.version !== version || typeof event.event_type !== 'string') return [];
    if (event.workspace_root && task.workspace_root && event.workspace_root !== task.workspace_root) return [];
    if (event.payload?.proof != null && typeof event.payload.proof !== 'string') return [];
    version--;
  }
  return require('./task-attempt').currentAttempt(rows).events;
}

function savedTaskEvidence(task) {
  const events = savedAttempt(task);
  const proof = task.metadata?.latest_agent_proof;
  if (!events.length || (proof != null && typeof proof !== 'string')) return { accepted: false, hasReceipt: false };
  return recordedEvidence(task, () => events);
}

// A closed row is not evidence of a human decision. Accept only works on
// live tasks. A new attempt must go through verification and review again.
function closedWithoutApproval(task) {
  return task?.status === 'done' && !['accepted', 'archived'].includes(task.metadata?.approval_status);
}

function acceptCommand(ref, hasStoredProof) {
  return hasStoredProof
    ? `atris task accept ${ref}`
    : `atris task accept ${ref} --proof "<receipt: what was checked>"`;
}

// A lost task link is not a mission with no links. Keep the work ready
// for review without exposing a foreign title, path or database error.
function taskLinkAction(issue) {
  if (issue === 'ambiguous') return 'Replace the short link with the full task ID from atris task list --json.';
  if (issue === 'invalid') return 'Repair the task links using IDs from atris task list.';
  if (issue === 'scope_conflict') return 'Check that every linked task belongs to the same business and workspace as the mission.';
  if (issue === 'outside_workspace') return 'Replace the linked task with one from this project.';
  if (issue === 'missing') return 'Check the missing task link against atris task list.';
  if (issue === 'unavailable') return 'Restore access to the task list and retry.';
  return null;
}

function unresolved(issue, tasks = []) {
  const reason = {
    ambiguous: 'a short link matches multiple tasks',
    invalid: 'a task link is malformed',
    scope_conflict: 'linked records disagree on the business or workspace',
    outside_workspace: 'a linked task is outside this project',
    missing: 'a linked task could not be found',
    unavailable: 'the linked task could not be checked',
  }[issue];
  return { ok: false, source: 'linked_task', task_link_issue: issue, reason, accept_command: null, tasks };
}

function missionLinkedTaskGate(mission, root = process.cwd(), deps = {}) {
  if (invalidTaskLinks(mission)) return unresolved('invalid');
  const refs = linkedTaskRefs(mission);
  if (!refs.length) return { ok: true, source: 'no_linked_task', tasks: [] };
  let taskDb;
  let db;
  try {
    taskDb = deps.taskDb || require('./task-db');
    db = deps.db || taskDb.open();
  } catch {
    return unresolved('unavailable');
  }
  const cache = {};
  const checked = [];
  const resolved = [];
  for (const ref of refs) {
    let task;
    try {
      task = resolveLinkedTask(taskDb, db, ref, root, cache);
      if (task === AMBIGUOUS) return unresolved('ambiguous', checked);
      if (!task) return unresolved('missing', checked);
      // Full IDs are global to the database. Apply the same workspace
      // boundary as the task list, including its linked worktrees.
      const workspace = taskDb.workspaceRoot(root);
      const local = taskDb.rowInWorkspace
        ? taskDb.rowInWorkspace(task, workspace)
        : Boolean(workspace && task.workspace_root === workspace);
      if (!local) return unresolved('outside_workspace', checked);
    } catch {
      return unresolved('unavailable', checked);
    }
    resolved.push(task);
  }
  // Validate all links before offering approval for even the first one.
  if (!linkedScope([mission, ...resolved])) return unresolved('scope_conflict');
  // Failed tasks cannot be accepted. Check them before suggesting approval
  // of an earlier link, after validating the scope of every linked task.
  const closed = resolved.find(task => task.status === 'failed') || resolved.find(closedWithoutApproval);
  if (closed) {
    const ref = shortTaskRef(taskDb, db, closed, root);
    return {
      ok: false, source: 'linked_task', task_id: closed.id, task_ref: ref,
      reason: closed.status === 'failed' ? `linked task ${ref} failed` : `linked task ${ref} is marked done without approval`, accept_command: null,
      reopen_command: `atris task reopen ${ref}`,
      tasks: [{ task_id: closed.id, task_ref: ref, state: closed.status, approval_status: closed.metadata?.approval_status || 'none',
        has_receipt: taskEvidence(taskDb, db, closed).hasReceipt }],
    };
  }
  for (const task of resolved) {
    const meta = task.metadata || {};
    const { archived, accepted, hasReceipt } = taskEvidence(taskDb, db, task);
    if (archived && !accepted) {
      checked.push({ task_id: task.id, task_ref: shortTaskRef(taskDb, db, task, root), state: 'archived', skipped: true });
      continue;
    }
    const shortRef = shortTaskRef(taskDb, db, task, root);
    const approval = meta.approval_status || 'none';
    const hasStoredProof = Boolean(String(meta.latest_agent_proof || '').trim());
    checked.push({ task_id: task.id, task_ref: shortRef, state: accepted ? 'accepted' : task.status, approval_status: approval, has_receipt: hasReceipt });
    if (accepted && hasReceipt) continue;
    const reason = accepted
      ? `linked task ${shortRef} is accepted but has no receipt on file`
      : `linked task ${shortRef} is ${task.status} (approval: ${approval}), not accepted`;
    return {
      ok: false,
      source: 'linked_task',
      task_id: task.id,
      task_ref: shortRef,
      reason,
      // An accepted task cannot be accepted again; only the operator override
      // (--force) can wave through one that carries no receipt at all.
      accept_command: accepted ? null : acceptCommand(shortRef, hasStoredProof),
      tasks: checked,
    };
  }
  // Every linked task we could see was archived: none was ever accepted.
  if (checked.length && checked.every((entry) => entry.state === 'archived')) {
    const names = checked.map((entry) => entry.task_ref).join(', ');
    return {
      ok: false,
      source: 'linked_task',
      task_id: checked[0].task_id,
      task_ref: checked[0].task_ref,
      reason: `every linked task (${names}) was archived and none was accepted`,
      // An archived task cannot be accepted; link a live task and accept it.
      accept_command: null,
      archived_only: true,
      tasks: checked,
    };
  }
  return { ok: true, source: 'linked_tasks_accepted', tasks: checked };
}

module.exports = { closedWithoutApproval, missionLinkedTaskGate, taskLinkAction, invalidTaskLinks, linkedTaskRefs, linkedScope, taskEvidence, savedAttempt, savedTaskEvidence };
