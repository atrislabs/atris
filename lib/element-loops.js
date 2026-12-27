'use strict';

// The roadmap, mission log, task projection and dispatch queue have different
// lifetimes. Join by stable ids only. Never infer completion from a claim.
const { pendingMerge, completedBy, historyKey, lastChanges } = require('./task-landing');
const fs = require('node:fs');
const path = require('node:path');
const moves = require('./next-moves');
const { closedWithoutApproval, invalidTaskLinks, linkedTaskRefs, linkedScope, taskEvidence, savedTaskEvidence } = require('./mission-task-gate');
const feed = require('./feed-core');
const { slugOf } = feed._internal;
const { localRuns, pidAlive } = require('./feed-run-state');
const { verifiedMissionChange, failedCheck, missionReceiptHealth, hasIsolatedReview, isolatedReviewGate } = require('./receipt-evidence');

// Only screen display text. Task identity and receipt checks use the original records.
function displayText(value, fallback) {
  if (value == null) return value;
  if (typeof value !== 'string') return fallback;
  const { holdsKey } = require('./feed-plain-words');
  const clean = value.replace(/[\p{Cc}\p{Bidi_Control}]/gu, ' ');
  return holdsKey(value) || (clean !== value && holdsKey(clean)) ? fallback : clean;
}

function linkBlocker(issue) {
  if (issue === 'ambiguous') return 'a link matching multiple tasks. Use the full task ID from atris task list --json.';
  if (issue === 'invalid') return 'a malformed task link. Repair it using IDs from atris task list.';
  if (issue === 'missing') return 'a missing task link. Check atris task list.';
  if (issue === 'unavailable') return 'an unreadable task list. Restore access and retry.';
  if (issue === 'scope_conflict') return 'Conflicting business or workspace tags. Check the linked tasks.';
  if (issue === 'outside_workspace') return 'a task outside this project. Replace the link.';
  return null;
}

function missionBlocker(mission) {
  const stalled = ['blocked', 'paused', 'failed'].includes(String(mission.status).trim().toLowerCase());
  if (!stalled && moves.missionCheck(mission) !== false) return null;
  const check = mission.verifier_result;
  // A passing command can be followed by a refused review. Its exit code
  // does not describe that refusal, and the review output can be private.
  const review = check?.referee || (check?.mode === 'engine' || check?.mode === 'engine-unavailable' ? check : null);
  if (failedCheck(review)) {
    if (review.reason === 'independent model family could not be confirmed') {
      return 'unconfirmed reviewer independence. Choose a different model family.';
    }
    if (review.reason === 'code changed during review') return 'changes made during review. Review the updated code.';
    if (review.timed_out || review.timedOut) return 'a review timeout';
    if (review.mode === 'engine-unavailable') return 'an unavailable reviewer';
    return 'a failed review';
  }
  const reason = stalled && (mission.blocker?.reason || mission.stop_reason || check?.reason);
  if (reason) return reason;
  // Verifier output can contain credentials. Only surface the exit condition.
  if (failedCheck(check)) {
    if (check.timed_out || check.timedOut) return 'Verifier timed out';
    if (check.signal) return 'Verifier interrupted';
    return Number.isInteger(check.status) ? `Verifier failed (exit ${check.status})` : 'Verifier failed';
  }
  return moves.missionCheck(mission) === false ? 'Verifier failed' : mission.next_action || null;
}

// Review history survives a new submission. Show the note only while
// the owner is still waiting for the requested correction.
function revisionRequest(task) {
  if (task?.metadata?.approval_status !== 'revise' || !['claimed', 'open'].includes(task.status)) return {};
  const raw = task.metadata.human_revision_note;
  const note = typeof raw === 'string' ? raw.replace(/[\p{Cc}\p{Bidi_Control}]/gu, ' ').trim() : '';
  return { revision_request: note && note.length <= 1000 && !require('./feed-plain-words').holdsKey(note)
    ? note : 'See the review note on the task.' };
}

function linkedBlocker(tasks) {
  const failed = tasks.find(task => task?.status === 'failed' || task?.status === 'blocked')
    || tasks.find(closedWithoutApproval);
  if (!failed) return null;
  const title = displayText(failed.title, 'Private task');
  if (closedWithoutApproval(failed)) {
    return 'Marked done without approval. Reopen for review' + (title ? ' · ' + title : '');
  }
  const label = failed.status === 'failed' ? 'A linked task failed' : 'A linked task is blocked';
  return title ? label + ' · ' + title : label;
}

function taskBlocker(task, run) {
  if (!task) return run?.reason || null;
  const reason = task.metadata?.blocked_reason || task.metadata?.blocker?.reason || run?.reason;
  if (task.status === 'failed') return reason || 'Reopen the task to try again.';
  if (task.status === 'blocked') return reason || 'Check the task for details.';
  const waiting = !pendingMerge(task) ? null
    : task.metadata.pull_request.state === 'closed' ? 'a pull request closed without merging' : 'Waiting for merge';
  if (task.status === 'done' || task.status === 'archived') return waiting;
  return reason || waiting;
}

// An old process can outlive its claim in the queue. Only attach its
// exit to a current, matching assignment backed by the live task list.
function stoppedClaimant(task, entry, runId) {
  if (task?.status !== 'claimed' || (entry.kind || 'task') !== 'task' || !sameOwner(task, entry)
      || !Number.isInteger(entry.pid) || entry.pid <= 0 || entry.pid > 0x7fffffff
      || !Number.isSafeInteger(task.claimed_at) || typeof entry.started_at !== 'string') return false;
  const scope = linkedScope([task]);
  const workerScope = linkedScope([entry]);
  if (!scope || !workerScope || scope.some((value, i) => value !== workerScope[i])
      || !feed._internal.matchesCardApproval(task, entry)) return false;
  if (runId || entry.approval_id != null) return !!runId && runId === entry.id;
  // Legacy workers without an approval must have started during this claim.
  const started = Date.parse(entry.started_at);
  return started >= task.claimed_at && started <= Date.now();
}

// The task identifies the work, not the person running it. Keep incomplete
// queue entries visible without borrowing the claimant's identity or history.
function workerName(run) {
  return typeof run.member === 'string' && slugOf(run.member).trim() ? run.member : null;
}

function sameOwner(task, run) {
  return task.claimed_by && workerName(run) && slugOf(run.member) === slugOf(task.claimed_by);
}

function memberRows(tasks, runs, evidence, db, root, reviewRoots) {
  const byTask = new Map();
  for (const run of runs) {
    if (!run.task_id) continue;
    if (!byTask.has(run.task_id)) byTask.set(run.task_id, []);
    byTask.get(run.task_id).push(run);
  }
  const last = lastChanges(tasks, db, evidence);
  const members = [];
  function add(task, run) {
    const owner = run ? workerName(run) : task.claimed_by || null;
    // Saved task paths can belong to a different machine.
    const sibling = run ? run.sibling_worktree : db && task.workspace_root !== root;
    const prior = last.get(historyKey(owner, task, run));
    const result = prior?.result || prior?.metadata?.result;
    members.push({
      id: task?.id || run.task_id || run.id,
      owner: run && !owner ? 'Unknown worker' : displayText(owner, 'Private member'),
      title: displayText(task?.title || run?.title || run?.kind, 'Private task'),
      status: run?.status || task.status, blocker: displayText(taskBlocker(task, run), 'See the task for details.'),
      ...revisionRequest(task),
      ...(prior ? { landed_task_id: prior.id } : {}),
      landed: displayText(typeof result === 'string' && result.trim() ? result : prior?.title || null, 'Private result'),
      ...(run ? { run_id: run.id } : {}),
      ...(db && task?.status === 'review' && !reviewRoots.has(task.workspace_root)
        ? { review_next: 'Review in the original checkout' } : {}),
      ...(sibling ? { sibling_worktree: true } : {}),
      ...(task && run && task.status !== 'claimed' ? { task_status: task.status } : {}),
    });
  }
  for (const task of tasks) {
    if (!task?.id) continue;
    const active = byTask.get(task.id) || [];
    // Queue entries can outlive the task. Keep the worker and the task's
    // current state together without reopening a finished task as a claim.
    if (['open', 'done', 'archived'].includes(task.status)) {
      byTask.delete(task.id);
      if (task.status === 'open' && !active.length && task.metadata?.approval_status === 'revise') add(task, null);
      for (const run of active) add(task, run);
      continue;
    }
    if (!['claimed', 'review', 'failed', 'blocked'].includes(task.status)) continue;
    byTask.delete(task.id);
    // A helper running alongside the claimant must not hide that claimant.
    if (!active.length || (task.claimed_by && !active.some(r => sameOwner(task, r)))) {
      add(task, null);
    }
    for (const run of active) add(task, run);
  }
  for (const run of runs) {
    if (!run.task_id || byTask.has(run.task_id)) add(null, run);
  }
  return members;
}

// A number alone is ambiguous across repositories. Match the host and
// repository locally, keeping the raw link and any query parameters private.
function pullRequestKey(task) {
  const url = task.metadata?.pull_request?.url;
  if (typeof url !== 'string') return null;
  const named = require('./pull-request-link').pullRequestOfLink(url);
  if (!named) return null;
  try { return [new URL(named.repoLink).host, named.repo, named.number]; }
  catch { return null; }
}

// Suggestions only. Preserve word order, qualifiers and numbers. Never
// substitute this key for a task ID or use it to decide what to run.
function comparableWords(value) {
  if (typeof value !== 'string' || value.length > 512 || /https?:\/\//i.test(value) || !displayText(value, '')) return '';
  return value.trim().toLowerCase().replace(/\s+/g, ' ').replace(/[.!]$/, '');
}

function wordingKey(title) {
  const words = title.replace(/^(?:fix|repair) /, 'fix ').replace(/^(?:check|verify) /, 'check ')
    .replace(/^(\p{L}+) (?:the|an|a) /u, '$1 ');
  return words.length >= 12 && words.split(' ').length >= 3 ? words : '';
}

function themeMatches(active) {
  const { normalizeTaskTitle } = require('./task-db');
  const { explicitDoneLooksLike } = require('./task-explanation');
  const groups = new Map();
  function add(reason, scope, key, task) {
    if (!key) return;
    const id = JSON.stringify([reason, scope, key]);
    if (!groups.has(id)) groups.set(id, { reason, tasks: [] });
    groups.get(id).tasks.push(task);
  }
  for (const task of active.values()) {
    const scope = linkedScope([task]);
    const title = comparableWords(task.title);
    if (!scope || !title) continue;
    const meta = task.metadata;
    const nested = meta?.explanation;
    const outcome = comparableWords(explicitDoneLooksLike({
      done_looks_like: typeof meta?.done_looks_like === 'string' ? meta.done_looks_like : '',
      explanation: typeof nested?.done_looks_like === 'string'
        ? { done_looks_like: nested.done_looks_like, sources: nested.sources } : null,
    }));
    if (outcome.length >= 24 && outcome.split(' ').length >= 5) add('same_outcome', scope, outcome, task);
    add('similar_title', scope, wordingKey(title), task);
  }
  const matches = new Map();
  for (const { reason, tasks } of groups.values()) {
    if (tasks.length < 2) continue;
    const titles = new Set(tasks.map(t => normalizeTaskTitle(t.title)));
    if (titles.size === 1) continue;
    const task_ids = tasks.map(t => t.id);
    // The same tasks can share both signals. Prefer the author's result.
    const key = JSON.stringify(task_ids);
    if (!matches.has(key) || reason === 'same_outcome') {
      matches.set(key, { reason, in_review: tasks.some(t => t.status === 'review'), task_ids });
    }
  }
  return [...matches.values()];
}

// Compare filings before joining workers. Sharing a title never joins task histories.
// A group moves to review once, when its first task does. Missing scope tags
// cannot stand in for a known business or workspace.
function taskSummary(tasks, source) {
  if (source !== 'live' && source !== 'saved') return { reviews: null, queue_matches: null, theme_matches: null, queue_tasks: [] };
  const { normalizeTaskTitle } = require('./task-db');
  const active = new Map();
  for (const t of tasks) {
    if (t?.id && ['open', 'claimed', 'review'].includes(t.status)) active.set(t.id, t);
  }
  const reviews = { count: 0, repeated_titles: [], shared_pull_requests: [] };
  const queue_matches = { repeated_titles: [], shared_pull_requests: [] };
  const groups = new Map();
  function add(key, task, number) {
    if (!groups.has(key)) groups.set(key, { number, tasks: [] });
    groups.get(key).tasks.push(task);
  }
  for (const task of active.values()) {
    if (task.status === 'review') reviews.count++;
    const scope = linkedScope([task]);
    if (!scope) continue;
    const title = normalizeTaskTitle(task.title);
    if (title) add(JSON.stringify([scope, title]), task);
    const pr = pullRequestKey(task);
    if (pr) add(JSON.stringify([scope, pr]), task, pr[2]);
  }
  for (const group of groups.values()) {
    if (group.tasks.length < 2) continue;
    const review = group.tasks.find(task => task.status === 'review');
    const target = review ? reviews : queue_matches;
    const task_ids = group.tasks.map(task => task.id);
    if (group.number) target.shared_pull_requests.push({ number: group.number, task_ids });
    else target.repeated_titles.push({ title: displayText((review || group.tasks[0]).title, 'Private task'), task_ids });
  }
  // A task may share a title with one job and a pull request with another.
  // Show it once, without exposing the raw link or any unrelated open work.
  const matched = new Set(queue_matches.repeated_titles.flatMap(group => group.task_ids));
  const numbers = new Map();
  for (const group of queue_matches.shared_pull_requests) {
    for (const id of group.task_ids) {
      matched.add(id);
      numbers.set(id, group.number);
    }
  }
  const theme_matches = themeMatches(active);
  for (const group of theme_matches) {
    for (const id of group.task_ids) matched.add(id);
  }
  const queue_tasks = [...matched].map(id => {
    const task = active.get(id);
    return { id, title: displayText(task.title, 'Private task'), status: task.status,
      owner: displayText(task.claimed_by || task.metadata?.assigned_to || null, 'Private member'),
      pull_request: numbers.get(id) || null };
  });
  return { reviews, queue_matches, theme_matches, queue_tasks };
}

function loopSnapshot(root, env = process.env, options) {
  const warnings = [];
  const siblings = [...siblingCheckouts(root, warnings)];
  const scopes = new Map(siblings.map(({ other, scope }) => [other, scope]));
  function readRows(db) {
    const rows = require('./task-db').listCheckoutTasks(db, [root, ...scopes.keys()]);
    return rows.filter(task => {
      if (task.workspace_root === root) return true;
      const scope = scopes.get(task.workspace_root);
      const tags = linkedScope([task]);
      return tags && (!tags[0] || tags[0] === scope?.business_id) && (!tags[1] || tags[1] === scope?.workspace_id);
    });
  }
  let readingRows = true;
  try {
    return moves.withWorkspaceTasks(root, env, (snapshot, db) => {
      readingRows = false;
      return buildSnapshot(root, snapshot, db, siblings, warnings, env);
    }, { ...options, readRows });
  } catch (error) {
    if (!readingRows) throw error;
    return buildSnapshot(root, { tasks: [], source: 'unreadable' }, null, siblings, warnings, env);
  }
}

function buildSnapshot(root, { tasks, source }, db, siblings, warnings, env) {
  // Apply to saved snapshots too. A hidden task's run would otherwise
  // reappear as an unnamed worker after switching businesses.
  const scope = require('./element-loop-scope').loopScope(root);
  const hidden = new Set();
  const inputs = moves.loopInputs(root, { tasks, source });
  let damaged = !scope.key;
  tasks = tasks.filter(task => {
    if (task?.metadata_unreadable || (task?.metadata != null &&
        (typeof task.metadata !== 'object' || Array.isArray(task.metadata)))) damaged = true;
    if (scope.visible(task) && (task.metadata?.feed?.gate !== 'before_start' ||
        !feed._internal.businessRefusal(root, task))) return true;
    if (task?.id) hidden.add(task.id);
    return false;
  });
  const progress = require('./roadmap-queue').progress(root);
  for (const items of Object.values(progress.roadmap)) {
    for (const [i, title] of items.entries()) items[i] = displayText(title, 'Private roadmap item');
  }
  const history = new Map();
  function evidence(task) {
    if (!db || !task || !(task.metadata?.approval_status === 'accepted' || task.metadata?.archived_from === 'done')) return null;
    if (!history.has(task.id)) history.set(task.id, taskEvidence(require('./task-db'), db, task));
    return history.get(task.id);
  }
  const notices = require('./roadmap-queue').matchNotices(progress.roadmap_matches);
  if (source === 'saved') notices.push('Using a saved task list. Recent changes may be missing.');
  if (damaged) notices.push('Some work is hidden because its ownership could not be read.');
  if (inputs.reason) notices.push('Automatic selection paused. ' + inputs.message);
  const { reviews, queue_matches, theme_matches, queue_tasks } = taskSummary(tasks, source);
  for (const [index, group] of (theme_matches || []).slice(0, 3).entries()) {
    const reason = group.reason === 'same_outcome' ? 'describe the same requested result' : 'use similar wording';
    notices.push('Group ' + (index + 1) + ' · ' + group.task_ids.length + ' tasks ' + reason +
      (group.in_review ? '. Compare before accepting.' : '. Compare before starting.'));
  }
  if (theme_matches?.length > 3) notices.push('See all ' + theme_matches.length + ' possible overlaps in atris element loops --json.');
  for (const group of queue_matches?.repeated_titles.slice(0, 3) || []) {
    notices.push(group.task_ids.length + ' tasks share a title before review. Compare “' +
      String(group.title).trim().replace(/\s+/g, ' ').slice(0, 100) + '”.');
  }
  for (const group of queue_matches?.shared_pull_requests.slice(0, 3) || []) {
    notices.push(group.task_ids.length + ' tasks point to PR #' + group.number + ' before review. Compare their scope.');
  }
  for (const group of reviews?.repeated_titles.slice(0, 3) || []) {
    notices.push(group.task_ids.length + ' active tasks share a title in review. Compare “' +
      String(group.title).trim().replace(/\s+/g, ' ').slice(0, 100) + '”.');
  }
  if (reviews?.repeated_titles.length > 3) notices.push('See all matching titles in atris element loops --json.');
  for (const group of reviews?.shared_pull_requests.slice(0, 3) || []) {
    notices.push(group.task_ids.length + ' active tasks point to PR #' + group.number + '. Compare their scope before accepting.');
  }
  if (reviews?.shared_pull_requests.length) notices.push('See linked task IDs in atris element loops --json.');
  const tasksById = new Map(tasks.filter(t => t?.id).map(t => [t.id, t]));
  notices.push(...warnings);
  const entries = localRuns(root, () => notices.push('Could not read the run queue.'))
    .filter(run => scope.visible(run) && !hidden.has(run.task_id));
  let unscoped = false;
  const ids = new Set(entries.map(e => e?.id).filter(Boolean));
  for (const { other, scope } of siblings) {
    const unreadable = () => notices.push('Could not read a run queue in another checkout.');
    for (const run of localRuns(other, unreadable)) {
      if (!run || hidden.has(run.task_id) || !['running', 'queued'].includes(run.status) || ids.has(run.id)) continue;
      const tags = linkedScope([run, tasksById.get(run.task_id)]);
      if (tags && ((!tags[0] && scope?.business_id) || (!tags[1] && scope?.workspace_id))) unscoped = true;
      if (!tags || tags[0] !== (scope?.business_id || null) || tags[1] !== (scope?.workspace_id || null)) continue;
      if (run.id) ids.add(run.id);
      entries.push({ ...run, sibling_worktree: true });
    }
  }
  if (unscoped) notices.push('Some workers could not be matched to this workspace. Check their original checkout.');
  const runs = [];
  const conflicts = [];
  let stopped = 0;
  const stoppedClaims = new Set();
  // Compare live and stopped entries with the same claim event. An old
  // run can still be alive when its owner takes the same task again.
  const claimRuns = new Map();
  function claimRun(id) {
    if (!claimRuns.has(id)) claimRuns.set(id, require('./task-db').latestClaimRun(db, id));
    return claimRuns.get(id);
  }
  for (const entry of entries) {
    if (entry?.status !== 'running' && entry?.status !== 'queued') continue;
    const task = tasksById.get(entry.task_id);
    const runId = source === 'live' && task?.status === 'claimed' && sameOwner(task, entry)
      ? claimRun(task.id) : null;
    if (entry.status === 'running' && !pidAlive(entry.pid)) {
      stopped++;
      if (source === 'live' && stoppedClaimant(task, entry, runId)) {
        stoppedClaims.add(entry.task_id);
      }
    } else {
      // A reused task ID cannot join workers across businesses. Keep the
      // run visible without replacing the claimant or hiding a pending PR.
      if (task && !linkedScope([entry, task])) conflicts.push({ run: entry, blocker: linkBlocker('scope_conflict') });
      else if (task && !feed._internal.matchesCardApproval(task, entry)) {
        conflicts.push({ run: entry, blocker: 'Worker does not match the current approval. Check the queue.' });
      } else if (runId && runId !== entry.id) {
        conflicts.push({ run: entry, blocker: 'Worker does not match the current claim. Check the task history.' });
      } else runs.push(entry);
    }
  }
  if (stopped) notices.push(stopped === 1 ? 'One recorded worker is no longer running.'
    : stopped + ' recorded workers are no longer running.');
  const reviewRoots = new Set(feed._internal.viewRoots(root));
  // Saved receipts describe worker history only. Mission checks below
  // still use live evidence and never advance from a projection.
  function workerEvidence(task) {
    if (source !== 'saved') return evidence(task);
    return task.status === 'archived' || task.metadata?.approval_status === 'accepted'
      ? savedTaskEvidence(task) : null;
  }
  const members = memberRows(tasks, runs, workerEvidence, db, root, reviewRoots);
  // memberRows emits a separate claim only if this owner has no active
  // or queued replacement. A different member helping does not hide it.
  for (const member of members) {
    if (member.status !== 'claimed' || !stoppedClaims.has(member.id)) continue;
    member.worker_status = 'stopped';
    member.review_next = 'Check the task history before assigning it again.';
  }
  for (const { run, blocker } of conflicts) {
    members.push({
      id: run.id, run_id: run.id, owner: workerName(run) ? displayText(run.member, 'Private member') : 'Unknown worker',
      title: 'Unlinked worker', status: run.status, blocker, landed: null,
    });
  }
  // The worker row already carries the merge blocker until the run exits.
  // Keep completed changes visible beyond the daily activity window.
  const working = new Set(runs.map(run => run.task_id));
  const pending_merges = [];
  for (const task of tasks) {
    if (!task?.id || working.has(task.id) || !pendingMerge(task)) continue;
    if (task.status !== 'done' && !(task.status === 'archived' && workerEvidence(task)?.accepted)) continue;
    const number = task.metadata.pull_request.number;
    pending_merges.push({
      id: task.id, owner: displayText(completedBy(task, db), 'Private member'),
      title: displayText(task.title, 'Private task'),
      status: Number.isSafeInteger(number) && number > 0 ? 'PR #' + number : 'Pull request',
      blocker: taskBlocker(task),
    });
  }
  const missions = [];
  const completion_reviews = [];
  let incomplete = false;
  const journal = moves.readMissionRecords(root, () => { incomplete = true; });
  if (incomplete) notices.push('Some mission records could not be read.');
  const cloud = require('./element-cloud-loops').snapshot(root, journal, displayText);
  if (cloud.cloud_journal_incomplete) notices.push('Some wish records could not be read.');
  if (incomplete) cloud.cloud_journal_incomplete = true;
  if (cloud.cloud_unchecked) notices.push('Cloud status unavailable for ' + cloud.cloud_unchecked +
    (cloud.cloud_unchecked === 1 ? ' mission.' : ' missions.') + ' Check login and run atris element loops --cloud.');
  const rows = journal.filter(row => row?.cloud !== true);
  const visibleMission = row => scope.visible(row) && !linkedTaskRefs(row).some(ref => hidden.has(ref));
  const context = { tasksById, source, evidence, missions, completion_reviews, reviewRoots, visibleMission };
  const selectionPause = inputs.message || require('./roadmap-queue').selectionIssue(root, progress.roadmap_source)?.message;
  const seen = appendMissionRows(root, rows, context, selectionPause);
  appendSiblingMissions(siblings, seen, context, notices);
  const business_watches = require('./element-watch').activeWatches(root, env, notices);
  return { ...progress, ...cloud, business_watches, missions, completion_reviews, members, pending_merges, task_source: source, reviews, queue_matches, theme_matches, queue_tasks, notices,
    checks: require('./element-check').latest(root) };
}

// Only Git can identify another checkout. Never follow a path recorded by
// a mission or mix a sibling's cloud queue into this viewer's observations.
function* siblingCheckouts(root, notices) {
  if (!fs.existsSync(path.join(root, '.git'))) return;
  const { checkoutScope, sameCheckoutScope } = require('./workspace-root');
  const binding = checkoutScope(root);
  if (!binding) return;
  let entries, here;
  try {
    here = fs.realpathSync(root);
    entries = require('./worktree-core').listWorktrees(root);
  } catch {
    notices.push('Could not check other Git checkouts.');
    return;
  }
  for (const entry of entries) {
    let other;
    try { other = fs.realpathSync(entry.path); } catch { continue; }
    if (other === here || !fs.existsSync(path.join(other, '.git'))) continue;
    const scope = checkoutScope(other);
    if (!sameCheckoutScope(scope, binding)) continue;
    yield { other, scope };
  }
}

// A linked state directory could lead outside the registered checkout.
function localFile(file, onInvalid) {
  try {
    if (!fs.existsSync(file)) return false;
    if (fs.realpathSync(file) === file && fs.statSync(file).isFile()) return true;
  } catch { /* report an unreadable file below */ }
  onInvalid();
  return false;
}

function reportedComplete(mission) {
  return /^(complete|completed|done)$/i.test(String(mission.status).trim());
}

function appendSiblingMissions(siblings, seen, context, notices) {
  const { sameMissionWorkspace } = require('./mission-core');
  let incomplete = false;
  for (const { other, scope: binding } of siblings) {
    if (!localFile(path.join(other, '.atris/state/missions.jsonl'), () => { incomplete = true; })) continue;
    const rows = moves.readMissionRecords(other, () => { incomplete = true; }).filter(row => !row.cloud);
    const current = moves.latestMissionRecords(other, rows);
    const allowed = new Set();
    let active = false;
    for (const [id, mission] of current) {
      if (seen.has(id)) continue;
      seen.add(id);
      if (!sameMissionWorkspace(mission, binding)) continue;
      if (moves.missionEnded(mission)) {
        if (!reportedComplete(mission) || context.source !== 'live' ||
            !linkedTaskRefs(mission).some(ref => context.tasksById.has(ref))) continue;
      } else active = true;
      allowed.add(id);
    }
    if (!allowed.size) continue;
    const scoped = rows.filter(row => allowed.has(String(row.id || row.mission_id).trim()) && sameMissionWorkspace(row, binding));
    const pause = active && (moves.loopInputs(other, { tasks: [...context.tasksById.values()], source: context.source }).message
      || require('./roadmap-queue').selectionIssue(other)?.message);
    appendMissionRows(other, scoped, context, pause, true);
  }
  if (incomplete) notices.push('Some mission records in other checkouts could not be read.');
}

function appendMissionRows(root, rows, { tasksById, source, evidence, missions, completion_reviews, reviewRoots, visibleMission }, selectionPause, sibling = false) {
  const current = moves.latestMissionRecords(root, rows);
  const landed = new Map();
  const waiting = new Map();
  // Judge each receipt against its own links. A newer hand-in awaiting
  // approval must not displace an earlier, independently accepted change.
  function pendingDecision(row, includeMerge = true) {
    const refs = linkedTaskRefs(row);
    if (!refs.length) return null;
    if (source !== 'live') return 'Check the live task list for acceptance';
    // A later failed task must not look ready for approval because an
    // earlier link is waiting for a decision or a merge.
    const failure = linkedBlocker(refs.map(ref => tasksById.get(ref)));
    if (failure) return failure;
    let accepted = false;
    for (const ref of refs) {
      const task = tasksById.get(ref);
      if (!task) return 'Check the linked task before counting this change';
      const proof = evidence(task);
      if (task.status === 'archived' && !proof?.accepted) continue;
      if (!proof?.accepted) return 'Waiting for task acceptance';
      if (!proof.hasReceipt) return 'a missing receipt for the current attempt';
      if (includeMerge && pendingMerge(task)) return taskBlocker(task);
      accepted = true;
    }
    return accepted ? null : 'archived tasks with no record of being accepted';
  }
  const seen = new Set();
  // A blocked retry can supersede a passing receipt. Use the newest record
  // for each receipt so earlier snapshots cannot undo a forced override.
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i];
    const id = String(row?.id || row?.mission_id || '').trim();
    if (!id || !row.receipt_path || landed.has(id)) continue;
    if (moves.missionEnded(current.get(id))) continue;
    const key = JSON.stringify([id, row.receipt_path]);
    if (seen.has(key)) continue;
    seen.add(key);
    if (!visibleMission(row) || !visibleMission(current.get(id))) continue;
    if (row.completion_gate?.forced || row.task_link_issue || invalidTaskLinks(row)) continue;
    const change = verifiedMissionChange(root, id, row, current.get(id));
    if (!change) continue;
    const linked = linkedTaskRefs(row).map(ref => tasksById.get(ref));
    if (!linkedScope([current.get(id), row, ...linked])) continue;
    const pending = pendingDecision(row);
    if (!pending) landed.set(id, change);
    else if (row.receipt_path === current.get(id)?.receipt_path) waiting.set(id, pending);
  }
  const { readBusinessBinding, sameMissionWorkspace, FOLLOW_UP_SCOPE_MESSAGE } = require('./mission-core');
  const binding = readBusinessBinding(root);
  for (const [id, m] of current) {
    if (moves.missionEnded(m)) {
      // Reopening a task does not restart its worker. Only flag a mismatch
      // with live, visible work here. Pending merges have their own section.
      if (source === 'live' && reportedComplete(m)
          && !m.task_link_issue && !invalidTaskLinks(m) && visibleMission(m) && sameMissionWorkspace(m, binding)) {
        const linked = linkedTaskRefs(m).map(ref => tasksById.get(ref));
        if (linked.some(Boolean) && linkedScope([m, ...linked])) {
          const blocker = pendingDecision(m, false);
          if (blocker) completion_reviews.push({ id, owner: displayText(m.owner, 'Private member'),
            title: displayText(moves.missionVisibleTitle(m), 'Private mission'), status: 'check completion', blocker,
            ...(sibling ? { sibling_worktree: true } : {}) });
        }
      }
      continue;
    }
    // Older journals predate current_task_id. Only an unambiguous exact
    // ID in this workspace can restore the link. A stale explicit pointer
    // never falls back to a prior job, display reference or matching title.
    const invalidRefs = invalidTaskLinks(m);
    const refs = invalidRefs ? [] : linkedTaskRefs(m);
    const linked = refs.map(ref => tasksById.get(ref));
    const conflict = refs.length && !linkedScope([m, ...linked]);
    const task = conflict ? null : tasksById.get(m.current_task_id || (refs.length === 1 ? refs[0] : null));
    const currentId = typeof m.current_task_id === 'string' && m.current_task_id || task?.id;
    // The journal can outlive its tasks. A failed lookup in this view
    // cannot establish that the task was deleted or that the mission failed.
    const selecting = m.status === 'planning' && m.started_from === 'mission_run_continuation'
      && m.continuation_policy === 'choose_next_mission';
    const scopeChanged = selecting && !sameMissionWorkspace(m, binding);
    if (!visibleMission(m)) {
      // Keep the return path for a pending follow-up without disclosing its
      // objective, worker, receipt, task references or review controls.
      if (scopeChanged) missions.push({ id, title: 'Paused follow-up', status: m.status,
        blocker: FOLLOW_UP_SCOPE_MESSAGE, landed: null });
      continue;
    }
    let reviewIssue;
    if (m.status === 'ready') {
      if (hasIsolatedReview(m)) reviewIssue = isolatedReviewGate(m, root).reason;
      else if (m.verifier_result?.passed && !missionReceiptHealth(m, root).ok) {
        reviewIssue = 'the current receipt does not confirm a pass. run the check again';
      }
    }
    const reason = reviewIssue || missionBlocker(m) || (scopeChanged ? FOLLOW_UP_SCOPE_MESSAGE : selecting ? selectionPause : null);
    const issue = linkBlocker(invalidRefs ? 'invalid' : conflict ? 'scope_conflict' : m.task_link_issue);
    const unmatched = invalidRefs || linked.some(t => !t) || (m.current_task_id && !task);
    const notice = issue ? (reason ? issue : null) : !unmatched ? null
      : source === 'live' ? 'could not match a task link. check atris task list.'
        : 'could not verify a task link. check the live task list.';
    // Several results can await a decision while the owner works on a
    // different task. Keep those links separate from the current pointer.
    const reviewIds = source === 'live' && !reviewIssue && !issue && !unmatched
      ? linked.filter(t => t?.status === 'review').map(t => t.id) : [];
    const outside = reviewIds.filter(ref => !reviewRoots.has(tasksById.get(ref).workspace_root)).length;
    const failure = !issue && !unmatched && source === 'live' && linkedBlocker(linked);
    const missingReceipt = linked.some(t => {
      const proof = evidence(t);
      return proof?.accepted && !proof.hasReceipt;
    });
    const abandoned = source === 'live' && linked.length > 0 &&
      linked.every(t => t?.status === 'archived' && !evidence(t)?.accepted);
    // A session may stay running between ticks without a local worker.
    // Keep the journal status and only describe a recorded process.
    const driver = m.cloud !== true && m.status === 'running'
      ? require('./mission-driver-health').missionDriverHealth({ id }, root, current) : null;
    const workerStatus = !driver?.pid ? null : !driver.alive ? 'stopped'
      : driver.source === 'mission_parent' ? 'finishing' : 'active';
    missions.push({ id, owner: displayText(m.owner, 'Private member'), title: displayText(moves.missionVisibleTitle(m), 'Private mission'), status: m.status,
      ...(workerStatus ? { worker_status: workerStatus } : {}),
      ...(sibling ? { sibling_worktree: true } : {}),
      ...(currentId ? { current_task_id: currentId } : {}),
      ...(task ? { task_status: task.status } : {}),
      ...(workerStatus === 'stopped' && !reviewIds.length
        ? { review_next: 'Check the mission history before resuming.' } : {}),
      ...(reviewIds.length ? {
        review_task_ids: reviewIds,
        review_next: 'Review ' + reviewIds.length + ' linked result' + (reviewIds.length === 1 ? '' : 's')
          + (!outside ? '' : outside === reviewIds.length ? ' in the original checkout'
            : ' · ' + outside + ' in the original checkout'),
      } : {}),
      ...revisionRequest(task),
      ...(notice ? { task_link_notice: notice } : {}),
      blocker: displayText(reason || issue || failure || taskBlocker(task) ||
        (missingReceipt ? 'a missing receipt for the current attempt' :
          abandoned ? 'archived tasks with no record of being accepted' : waiting.get(id) || null), 'See the mission for details.'),
      landed: displayText(landed.get(id) || null, 'Private result') });
  }
  return new Set(current.keys());
}

function loopLines(snapshot) {
  const lines = [...snapshot.notices];
  if (snapshot.theme_matches?.length) {
    const byId = new Map(snapshot.queue_tasks.map(task => [task.id, task]));
    for (const [index, group] of snapshot.theme_matches.slice(0, 3).entries()) {
      for (const id of group.task_ids.slice(0, 3)) {
        const task = byId.get(id);
        lines.push('  Group ' + (index + 1) + ' · ' + (task.owner || 'Unassigned') + ' · ' + task.status + ' · ' + task.title.slice(0, 100));
      }
    }
  }
  if (snapshot.queue_tasks?.length) lines.push('See matching queue task IDs in atris element loops --json.');
  if (snapshot.roadmap_notice) lines.push(snapshot.roadmap_notice);
  else if (snapshot.roadmap_summary) lines.push('Roadmap · ' + snapshot.roadmap_summary);
  for (const [heading, rows] of [['Missions', snapshot.missions], ['Check completed missions', snapshot.completion_reviews || []],
    ['Cloud wishes', snapshot.cloud_wishes || []],
    ['Cloud missions · ' + snapshot.cloud_checked_at, snapshot.cloud_missions || []], ['Business watches', snapshot.business_watches || []], ['Team work', snapshot.members], ['Unmerged changes', snapshot.pending_merges || []]]) {
    if (!rows.length) continue;
    lines.push(heading);
    for (const row of rows) {
      const state = (row.task_sha256 ? row.task_sha256.slice(0, 8) + ' · ' : '') + (row.worker_status === 'stopped' && row.status === 'running' ? 'mission open' : row.status)
        + (row.worker_status ? ' · worker ' + row.worker_status : '') + (row.task_status ? ' · task ' + row.task_status : '');
      lines.push('  ' + (row.owner || 'Unassigned') + ' · ' + state + (row.sibling_worktree ? ' · other checkout' : '') + ' · ' + row.title);
      if (row.blocker) lines.push('    ' + (String(row.blocker).startsWith('Waiting for ') ? row.blocker : 'Blocked · ' + row.blocker));
      if (row.task_link_notice) lines.push('    ' + row.task_link_notice);
      if (row.revision_request) lines.push('    Changes requested · ' + row.revision_request);
      if (row.landed) lines.push('    Last change · ' + row.landed);
      if (row.review_next) lines.push('    Next · ' + row.review_next);
    }
  }
  if (!snapshot.missions.length && !snapshot.completion_reviews?.length && !snapshot.cloud_wishes?.length && !snapshot.cloud_missions?.length && !snapshot.business_watches?.length && !snapshot.members.length && !snapshot.pending_merges?.length && !snapshot.notices.length) lines.push('No active loops.');
  if (snapshot.checks?.length) lines.push('Latest checks');
  for (const check of snapshot.checks || []) {
    const status = check.pending ? check.pending + (check.pending === 1 ? ' run pending' : ' runs pending') : check.verdict === 'failed' ? 'target not met' : check.verdict;
    const score = check.name === 'networks' && check.detail && check.observed_at ? check.observed_at :
      check.observed_at ? check.value + (check.goal === 0 ? ' · goal ' : ' of ') + check.goal + ' · ' + check.observed_at : 'Source unavailable';
    lines.push('  ' + check.label + ' · ' + check.target + ' · ' + status + ' · ' + score + (check.detail ? ' · ' + check.detail : ''));
  }
  return lines.map(line => line.replace(/[\p{Cc}\p{Bidi_Control}]/gu, ' '));
}

module.exports = { loopSnapshot, loopLines };
