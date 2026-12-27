'use strict';

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { pendingMerge, mergeTime, mergeHistory } = require('./task-landing');
const { redacted } = require('./owner-brief');

function clean(value) {
  return redacted(String(value || '')).replace(/\b[A-Z][A-Z0-9]+-\d+\b/gi, '').replace(/\b[0-9a-f]{7,40}\b/gi, '').replace(/—/g, ',').replace(/\s+/g, ' ').replace(/^[\s,:;.-]+|[\s,:;.-]+$/g, '').trim();
}
function git(root, args) {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8', timeout: 3000, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}
// The inspector and command must agree with the task store even when a
// projection predates a revision. Never expand publication to live-only rows.
function activityTasks(root, env, forPublication, savedSchema) {
  const moves = require('./next-moves');
  const internal = require('./feed-core')._internal;
  const { matches } = moves.recommendationScope(root);
  function visible(task) {
    if (!task || typeof task !== 'object' || !matches(task)) return false;
    const feed = task.metadata?.feed;
    if (forPublication && (feed?.business_day || feed?.business_plan)) return false;
    if (feed?.gate !== 'before_start' && !feed?.business_day) return true;
    // Never follow another checkout path supplied by a saved task.
    if (task.workspace_root && task.workspace_root !== root) return false;
    return !internal.businessRefusal(root, { ...task, workspace_root: root });
  }
  try {
    return moves.withWorkspaceTasks(root, env, ({ tasks, source }, db) => {
      const rows = tasks.filter(visible);
      if (!forPublication && source === 'live') return { tasks: rows, source, history: mergeHistory(db, rows) };
      if (source !== 'live') return { tasks: rows, source };
      // Keep the saved recap's text, finish time and delivery key only for
      // work still finished on the same version in this project.
      const current = new Map(rows.map(task => [task.id, task]));
      const version = db.prepare('SELECT MAX(version) AS n FROM task_events WHERE task_id = ?');
      const saved = moves.readTasksProjection(root).filter(task => {
        if (!visible(task)) return false;
        const live = current.get(task.id);
        return live?.status === 'done' && live.title === task.title &&
          (task.current_version == null || task.current_version === version.get(live.id).n) &&
          (!live.metadata?.approval_status || live.metadata.approval_status === 'accepted') &&
          !pendingMerge(live);
      });
      return { tasks: saved, source };
    }, { savedSchema, readRows: db => require('./task-db').listCheckoutTasks(db, [root]) });
  } catch {
    return { tasks: [], source: 'unreadable' };
  }
}

function collectShippedBrief(root, options = {}) {
  const snapshot = activityTasks(root, options.env || process.env, options.forPublication);
  const records = options.checkReceipts && !options.forPublication ? [] : null;
  const brief = buildShippedBrief(root, snapshot, options, records);
  if (records) {
    brief.receipt_check = require('./merge-receipts').checkMergeReceipts(root, records);
    brief.ok = brief.receipt_check.items.length > 0 && brief.receipt_check.matched === brief.receipt_check.items.length;
  }
  return brief;
}

// One read keeps the Orb's next choice and its recap on the same task revision.
function collectOrbActivity(root, { env, now }) {
  const snapshot = activityTasks(root, env, false, 'atris.task_projection.v1');
  return { tasks: snapshot.tasks, shipped: buildShippedBrief(root, snapshot, { now, gitLog: [] }) };
}

function buildShippedBrief(root, { tasks, source, history }, { hours = 24, now = Date.now(), gitLog = null, distinctRefs = false, forPublication = false }, records) {
  hours = Number(hours);
  if (!Number.isFinite(hours) || hours <= 0) hours = 24;
  const cutoff = Number(now) - hours * 3600000;
  let commits = gitLog;
  if (!Array.isArray(commits)) {
    try { commits = git(root, ['log', '--no-merges', `--since=${new Date(cutoff).toISOString()}`, '--format=%H%x00%cI%x00%s']).split('\n').filter(Boolean).map(line => { const [sha, when, title] = line.split('\0'); return { sha, when, title }; }); } catch { commits = []; }
  }
  const landed = [];
  const seen = new Set();
  function add(item) {
    const key = distinctRefs && item.undo_ref ? item.source + ':' + item.undo_ref : item.title.toLowerCase();
    if (!item.title || seen.has(key)) return;
    seen.add(key); landed.push(item);
  }
  for (const c of commits) {
    const when = c.when || c.date || c.committed_at;
    const time = Date.parse(when);
    if (!Number.isFinite(time) || time < cutoff || time > Number(now)) continue;
    const ref = String(c.sha || c.hash || c.commit || '');
    add({ title: clean(c.title || c.subject || c.message), summary: clean(c.summary), when, source: 'git', reversible: /^[a-f0-9]{40}$/i.test(ref), undo_ref: ref });
  }
  const held = [];
  for (const t of tasks) {
    if (!t) continue;
    const status = String(t.status || '').toLowerCase();
    // Keep the external recap's previous timestamp selection and idempotency keys.
    const previous = t.completed_at || t.landed_at || t.updated_at || t.updatedAt;
    const merge = history?.get(t.id);
    const stamp = forPublication ? previous : merge?.when ?? mergeTime(t) ?? (t.completed_at || t.landed_at || t.done_at || previous);
    const when = !forPublication && typeof stamp === 'number'
      ? (Number.isFinite(new Date(stamp).getTime()) ? new Date(stamp).toISOString() : null)
      : stamp;
    const title = clean(t.title || t.summary);
    const approval = t.metadata?.approval_status;
    if (['done', 'landed'].includes(status) && ((approval && approval !== 'accepted') || pendingMerge(t))) {
      const reason = approval && approval !== 'accepted' ? 'approval outstanding' : 'merge unconfirmed';
      held.push({ title: title || 'a task', reason, when: when || null });
    } else if (['done', 'landed'].includes(status) && Date.parse(when) >= cutoff && Date.parse(when) <= Number(now)) {
      if (merge && records) records.push(merge.record);
      add({ title, ...(merge ? { merge_note: merge.note } : {}), summary: clean(t.summary || t.description), when, source: 'task', reversible: false, undo_ref: String(t.id || t.display_id || '') });
    } else if (['review', 'needs-human', 'needs_human', 'protected'].includes(status) || (t.protected && !['done', 'landed'].includes(status))) {
      held.push({ title: title || 'an item needs your review', reason: clean(t.reason || t.review_reason || 'waiting for your review'), when: when || null });
    }
  }
  landed.sort((a, b) => Date.parse(b.when) - Date.parse(a.when));
  landed.forEach((item, i) => { item.index = i + 1; });
  const summary_line = `${landed.length} ${landed.length === 1 ? 'change recorded' : 'changes recorded'} in the last ${hours}h.${held.length ? ` ${held.length} ${held.length === 1 ? 'item pending' : 'items pending'}.` : ''}`;
  const notice = source === 'saved' ? ' Using a saved task list. Recent changes may be missing.'
    : source === 'unreadable' ? ' Task history unavailable.' : '';
  return { hours, generated_at: new Date(now).toISOString(), task_source: source, landed, held, summary_line: summary_line + notice };
}
function renderShippedBrief(brief) {
  const lines = [brief.summary_line, '', 'Local activity'];
  if (brief.receipt_check) {
    const { items, matched } = brief.receipt_check;
    lines.push(items.length ? '  ' + matched + ' of ' + items.length + ' automatic merges match their local receipts.'
      : '  No automatic merge records to check in this window.');
    for (const item of items) lines.push('  PR #' + item.number + ' · ' + item.head.slice(0, 9) + ' · ' + item.status);
    lines.push('  Local comparisons only. Independent acceptance still required.', '');
  }
  if (!brief.landed.length) lines.push('  nothing recorded in this window.');
  for (const item of brief.landed) {
    lines.push(`${item.index}. ${item.source === 'git' ? 'Commit' : 'Task'} · ${item.title}${item.summary && item.summary !== item.title ? `: ${item.summary}` : ''}`);
    if (item.merge_note) lines.push('   ' + item.merge_note);
  }
  if (brief.held.length) { lines.push('', 'Pending items'); for (const item of brief.held) lines.push(`  ${item.title}: ${item.reason}`); }
  lines.push('', 'Undo a commit with atris element undo <n>  |  Open atris element inspect');
  return lines.join('\n');
}
function undoShippedItem(root, target, { env = process.env, dryRun = false, hours = 24, now = Date.now() } = {}) {
  const brief = collectShippedBrief(root, { env, hours, now });
  const input = String(target || '');
  let item = /^[1-9]\d*$/.test(input) ? brief.landed[Number(input) - 1] : brief.landed.find(x => x.source === 'git' && x.undo_ref.startsWith(input) && /^[a-f0-9]{7,40}$/i.test(input));
  if (!item && /^[a-f0-9]{7,40}$/i.test(input)) {
    try {
      const commit = git(root, ['rev-parse', '--verify', `${input}^{commit}`]);
      item = { undo_ref: commit, reversible: true, title: clean(git(root, ['show', '-s', '--format=%s', commit])) || 'the change' };
    } catch {}
  }
  if (!item || !item.reversible || !/^[a-f0-9]{40}$/i.test(item.undo_ref)) return { ok: false, error: 'no reversible change found.' };
  const commit = item.undo_ref;
  try {
    git(root, ['merge-base', '--is-ancestor', commit, 'HEAD']);
    if (git(root, ['rev-list', '--parents', '-n', '1', commit]).split(/\s+/).length !== 2) return { ok: false, error: 'no reversible change found.' };
    const gitPath = git(root, ['rev-parse', '--git-path', 'REVERT_HEAD']);
    if (fs.existsSync(path.resolve(root, gitPath))) return { ok: false, error: 'another revert is already in progress.' };
    if (git(root, ['status', '--porcelain'])) return { ok: false, error: 'working copy has uncommitted changes; stash or commit first before undoing.' };
  } catch { return { ok: false, error: 'could not verify the change safely.' }; }
  if (dryRun) return { ok: true, dry_run: true, title: item.title, commit, command: `git revert --no-edit ${commit}` };
  try { git(root, ['revert', '--no-edit', commit]); } catch {
    try { git(root, ['revert', '--abort']); } catch {}
    return { ok: false, error: 'revert had conflicts and was aborted cleanly.' };
  }
  const headSha = git(root, ['rev-parse', 'HEAD']);
  try { require('./element-ops').postIdempotent(root, { text: `undid ${item.title}.` }); } catch {}
  return { ok: true, undone: item.title, revert_commit: headSha };
}
module.exports = { collectOrbActivity, collectShippedBrief, renderShippedBrief, undoShippedItem };
