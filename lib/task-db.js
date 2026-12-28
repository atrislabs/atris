// SQLite-backed task store. node:sqlite (built-in, v22+).
// Local state layer for `atris task`. TODO.md is a regenerated human-readable
// view; this store gives agents atomic claims plus an append-only event trail.
//
// Path: ~/.atris/tasks.db (gitignored, never blobbed). Per-workspace scope via
// workspace_root column. Rows survive across machines only when explicitly
// synced (out of scope for tick 1).

'use strict';

// node:sqlite emits an ExperimentalWarning. Suppress only that exact class by
// monkey-patching process.emit at this narrow filter, other warnings (and
// any pre-existing listeners installed by host code) are untouched.
{
  const originalEmit = process.emit;
  process.emit = function patchedEmit(name, data, ...args) {
    if (name === 'warning' && data && data.name === 'ExperimentalWarning'
        && /SQLite/i.test(data.message || '')) {
      return false;
    }
    return originalEmit.apply(process, [name, data, ...args]);
  };
}

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { DatabaseSync } = require('node:sqlite');
const reviewIntegrity = require('./review-integrity');
const { pullRequestOfLink } = require('./pull-request-link');
const { PROOF_NOT_SAVED, COULD_NOT_START, BUILD_STARTED } = require('./release-kind');
const dailyLog = require('./daily-log');
const { workspaceRoot } = require('./workspace-root');
const { isDecisionTask } = require('./task-decision');
const { parseVerifyCommand } = require('./auto-accept-certified');
const { explicitDoneLooksLike, taskExplanation } = require('./task-explanation');
const { treeHashFor } = require('./tree-hash');
const { sleepSync } = require('./sleep-sync');
const { atrisHome } = require('./state-home');
const { careerXpRoot } = require('./career-xp-root');
const { withCareerXpLock } = require('./career-xp-lock');

const TASK_EPISODES_FILE = path.join('.atris', 'state', 'task_episodes.jsonl');
const TODO_RENDER_DONE_LIMIT = 8;
const TODO_RENDER_FAILED_LIMIT = 12;
const PROJECTION_DONE_LIMIT = 8;
const PROJECTION_EVENT_LIMIT = 8;
const PROJECTION_MESSAGE_LIMIT = 6;
const PROJECTION_PAYLOAD_TEXT_LIMIT = 1000;
const AGENT_CERTIFICATION_REVIEW_PASSES = 2;
const OPEN_TASK_STATUSES = new Set(['open', 'claimed', 'review']);
const TERMINAL_MISSION_STATUSES = new Set(['complete', 'stopped']);
const TASK_REF_GENERIC_TOKENS = new Set(['app', 'atris', 'atrisos', 'project', 'repo', 'workspace']);
const TASK_PLAN_TAGS = new Set([
  'agent',
  'autopilot',
  'cron',
  'endgame',
  'execute',
  'explore',
  'feature',
  'goal',
  'goal-step',
  'loop',
  'plan',
  'planned',
  'schedule',
  'scheduled',
  'shape',
  'shaping',
  'ui',
  'ux',
]);

function taskMemberCandidates(row, actor) {
  const metadata = row && row.metadata && typeof row.metadata === 'object' ? row.metadata : {};
  return [
    metadata.assigned_to,
    metadata.stage_owner,
    metadata.planned_by,
    metadata.agent_certified_by,
    row && row.claimed_by,
    actor,
  ].map(value => String(value || '').trim())
    .filter(Boolean)
    .filter((value, index, list) => list.indexOf(value) === index);
}

function existingMemberSlug(workspaceRoot, row, actor) {
  for (const candidate of taskMemberCandidates(row, actor)) {
    const slug = dailyLog.memberSlug(workspaceRoot, candidate);
    if (slug) return slug;
  }
  return null;
}

function taskLogRef(db, row) {
  const allRows = listTasks(db, { workspaceRoot: row.workspace_root });
  return taskDisplayRefMap(allRows).get(row.id) || shortestUniqueTaskRef(row.id, allRows.map(task => task.id), 8) || row.id;
}

function appendTaskCompletionLogs(db, row, { status, actor, action, proof } = {}) {
  if (!row || !row.workspace_root || !fs.existsSync(path.join(row.workspace_root, 'atris'))) return {};
  const ref = taskLogRef(db, row);
  const metadata = row.metadata && typeof row.metadata === 'object' ? row.metadata : {};
  const proofText = dailyLog.compactLogText(proof || metadata.latest_agent_proof || metadata.verify || '', 500);
  const member = existingMemberSlug(row.workspace_root, row, actor);
  const title = status === 'archived' ? 'Task archived'
    : status === 'failed' ? 'Task failed'
    : action === 'accepted' ? 'Task accepted'
    : 'Task completed';
  const fields = {
    task: ref,
    title: row.title,
    status,
    action,
    tag: row.tag,
    member,
    actor,
    proof: proofText,
  };

  const projectLogPath = dailyLog.appendMasterDailyEntry(row.workspace_root, title, fields);
  const memberLogPath = member
    ? dailyLog.appendMemberDailyEntry(row.workspace_root, member, title, fields)
    : null;

  return {
    project_log_path: projectLogPath,
    member_log_path: memberLogPath,
    member,
  };
}

function appendTaskWorkLog(db, row, { actor, title, note } = {}) {
  if (!row || !row.workspace_root || !fs.existsSync(path.join(row.workspace_root, 'atris'))) return {};
  const member = existingMemberSlug(row.workspace_root, row, actor);
  const fields = {
    task: taskLogRef(db, row),
    title: row.title,
    tag: row.tag,
    actor,
    note: dailyLog.compactLogText(note, 500),
  };
  const memberLogPath = member
    ? dailyLog.appendMemberDailyEntry(row.workspace_root, member, title, fields)
    : null;
  const projectLogPath = dailyLog.MASTER_NOTE.test(String(note || ''))
    ? dailyLog.appendMasterDailyEntry(row.workspace_root, dailyLog.noteTitle(note), { ...fields, member })
    : null;
  return { project_log_path: projectLogPath, member_log_path: memberLogPath, member };
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS tasks (
  id              TEXT PRIMARY KEY,
  title           TEXT NOT NULL,
  status          TEXT NOT NULL DEFAULT 'open',
  tag             TEXT,
  workspace_root  TEXT NOT NULL,
  source_key      TEXT,
  claimed_by      TEXT,
  claimed_at      INTEGER,
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL,
  done_at         INTEGER,
  metadata        TEXT
);
CREATE TABLE IF NOT EXISTS task_events (
  event_id        TEXT PRIMARY KEY,
  task_id         TEXT NOT NULL,
  version         INTEGER NOT NULL,
  workspace_root  TEXT NOT NULL,
  actor           TEXT,
  event_type      TEXT NOT NULL,
  payload         TEXT,
  created_at      INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_tasks_status      ON tasks(status);
CREATE INDEX IF NOT EXISTS idx_tasks_workspace   ON tasks(workspace_root);
CREATE INDEX IF NOT EXISTS idx_tasks_workspace_status_updated ON tasks(workspace_root, status, updated_at);
CREATE INDEX IF NOT EXISTS idx_tasks_workspace_blocker ON tasks(workspace_root, tag)
  WHERE tag = 'mission-blocker';
CREATE INDEX IF NOT EXISTS idx_tasks_claimed_by  ON tasks(claimed_by);
CREATE INDEX IF NOT EXISTS idx_task_events_task  ON task_events(task_id, version);
CREATE INDEX IF NOT EXISTS idx_task_events_ws    ON task_events(workspace_root, created_at);
CREATE UNIQUE INDEX IF NOT EXISTS uq_tasks_source ON tasks(workspace_root, source_key)
  WHERE source_key IS NOT NULL;
`;

let _cachedDb = null;
let _cachedPath = null;

// Default is ~/.atris/tasks.db, resolved per call so a test run that forgets
// ATRIS_TASKS_DB lands in a throwaway db instead of the real one.
function getDbPath() {
  return process.env.ATRIS_TASKS_DB || path.join(atrisHome(), 'tasks.db');
}

// How many times each setup statement of a short-wait connection is tried while another process holds
// the write lock: with the connection's own busy wait left at nothing, about a second in all.
const SHORT_WAIT_TRIES = 7;

// shortWait is for a caller that must not hang behind other writers (the automatic held-job sweep). It
// gets a connection of its own, never the cached one, that the caller closes. The connection's own busy
// wait stays at nothing, so a store that stays locked is given up on after about a second, with the busy
// error (see isBusyError) for the caller to tell apart, and the handle is closed.
function open(dbPath, { shortWait = false } = {}) {
  const target = dbPath || getDbPath();
  if (!shortWait && _cachedDb && _cachedPath === target) return _cachedDb;
  const dir = path.dirname(target);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  const db = new DatabaseSync(target);
  const tries = shortWait ? SHORT_WAIT_TRIES : undefined;
  try {
    // Concurrency: WAL gives readers + one writer concurrency; busy_timeout
    // makes contended writers wait instead of returning SQLITE_BUSY at the
    // C library level. We additionally wrap the setup PRAGMAs + DDL in our
    // own retry, under heavy spawn-storm contention, node:sqlite leaks
    // SQLITE_BUSY past the busy_timeout for `db.exec()` calls.
    withBusyRetry(() => db.exec('PRAGMA journal_mode = WAL'), tries);
    if (!shortWait) withBusyRetry(() => db.exec('PRAGMA busy_timeout = 30000'));
    withBusyRetry(() => db.exec('PRAGMA foreign_keys = ON'), tries);
    withBusyRetry(() => db.exec(SCHEMA), tries);
    // Schema version. Bump at every additive migration. Future migrations
    // read this and apply diffs idempotently. SQLite writes user_version even
    // when it already holds this value, so an initialized store only reads it;
    // otherwise every CLI process took the write lock before a read-only query.
    // A shortWait connection keeps the write as its fail-fast lock probe.
    const userVersion = withBusyRetry(() => db.prepare('PRAGMA user_version').get()?.user_version, tries);
    if (shortWait || userVersion !== 2) withBusyRetry(() => db.exec('PRAGMA user_version = 2'), tries);
  } catch (err) {
    try { db.close(); } catch (_) {}
    throw err;
  }
  if (shortWait) return db;
  _cachedDb = db;
  _cachedPath = target;
  return db;
}

function close() {
  if (_cachedDb) {
    try { _cachedDb.close(); } catch (_) {}
    _cachedDb = null;
    _cachedPath = null;
  }
}

// 26-char ULID-ish (sortable by time prefix). Crockford-safe alphabet.
// Monotonic within one process, as the ULID spec's monotonic mode: a second
// id in the same millisecond is the previous one plus one, not a fresh
// random tail. Without this, two tasks made in the same millisecond (two
// members proposing at once) sorted by a coin flip, and "oldest first" lists
// put the newer one first about half the time.
const ULID_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
let lastIdMs = -1;
let lastTail = null;
function randomTail() {
  const rand = crypto.randomBytes(16);
  const tail = [];
  for (let i = 0; i < 16; i++) tail.push(rand[i] % 32);
  tail[0] %= 16; // room above, so the same millisecond can count up without running out
  return tail;
}
function newId() {
  const ts = Date.now();
  let head = '';
  let n = ts;
  for (let i = 0; i < 10; i++) {
    head = ULID_ALPHABET[n % 32] + head;
    n = Math.floor(n / 32);
  }
  let tail = null;
  if (ts === lastIdMs && lastTail) {
    tail = lastTail.slice();
    let i = tail.length - 1;
    while (i >= 0 && tail[i] === 31) { tail[i] = 0; i -= 1; }
    if (i >= 0) tail[i] += 1;
    else tail = null; // every digit was at the top: start a fresh tail
  }
  if (!tail) tail = randomTail();
  lastIdMs = ts;
  lastTail = tail;
  return head + tail.map((d) => ULID_ALPHABET[d]).join('');
}

function normalizeTitle(t) {
  return String(t || '').toLowerCase().trim().replace(/\s+/g, ' ').replace(/[^a-z0-9 ]/g, '');
}

function sourceKey(sourceFile, title) {
  if (!sourceFile) return null;
  // Realpath the source file so symlinked / relative imports collapse to the
  // same key. Falls back to input string when the path doesn't resolve.
  let canonical = sourceFile;
  try { canonical = fs.realpathSync(sourceFile); } catch {}
  const h = crypto.createHash('sha1');
  h.update(`${canonical}${normalizeTitle(title)}`);
  return h.digest('hex');
}

function normalizeTaskRef(value) {
  return String(value || '').replace(/[^a-zA-Z0-9]/g, '').toUpperCase();
}

function workspaceRefPrefix(ws) {
  const base = path.basename(String(ws || 'task')).toLowerCase();
  const parts = base.split(/[^a-z0-9]+/).filter(Boolean);
  const useful = parts.filter(p => !TASK_REF_GENERIC_TOKENS.has(p));
  if (useful.length > 1) {
    const leading = useful.slice(0, -1).map(p => p[0]).join('').toUpperCase();
    const last = useful[useful.length - 1].toUpperCase().replace(/[^A-Z0-9]/g, '');
    const lastKey = last[0] + last.slice(1).replace(/[AEIOU]/g, '');
    const combined = `${leading}${lastKey}`.replace(/[^A-Z0-9]/g, '');
    if (combined) return combined.slice(0, 3).padEnd(3, 'X');
  }
  const picked = useful.pop()
    || parts[parts.length - 1]
    || 'task';
  const token = picked.toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (!token) return 'TSK';
  if (token.length <= 3) return token.padEnd(3, 'X');
  const consonantKey = token[0] + token.slice(1).replace(/[AEIOU]/g, '');
  return (consonantKey.length >= 3 ? consonantKey : token).slice(0, 3);
}

function taskDisplayRef(row, index) {
  return `${workspaceRefPrefix(row && row.workspace_root)}-${Number(index) + 1}`;
}

function shortestUniqueTaskRef(id, ids, minLength = 8) {
  const normalized = normalizeTaskRef(id);
  if (!normalized) return '';
  const all = (Array.isArray(ids) ? ids : []).map(normalizeTaskRef).filter(Boolean);
  for (let length = Math.min(minLength, normalized.length); length <= normalized.length; length += 1) {
    const prefix = normalized.slice(0, length);
    const matches = all.filter(candidate => candidate.startsWith(prefix));
    if (matches.length <= 1) return prefix;
  }
  return normalized;
}

function commonPrefixLength(a, b) {
  let length = 0;
  while (length < a.length && a[length] === b[length]) length += 1;
  return length;
}

function legacyTaskRefs(ids) {
  const sorted = ids.map(normalizeTaskRef).filter(Boolean).sort();
  const refs = new Map();
  for (let i = 0; i < sorted.length; i += 1) {
    const id = sorted[i];
    // The longest shared prefix is with one of the two sorted neighbors.
    const shared = Math.max(
      commonPrefixLength(id, sorted[i - 1] || ''),
      commonPrefixLength(id, sorted[i + 1] || ''),
    );
    refs.set(id, id.slice(0, Math.max(8, shared + 1)));
  }
  return refs;
}

function withTaskDisplayRefs(rows, refRows = rows) {
  const list = Array.isArray(rows) ? rows : [];
  const referenceInput = Array.isArray(refRows) ? refRows : list;
  const referenceIds = new Set(referenceInput.map(row => row && row.id).filter(Boolean));
  const referenceList = [
    ...referenceInput,
    ...list.filter(row => row && row.id && !referenceIds.has(row.id) && !(row.metadata && row.metadata.markdown_source)),
  ];
  const byWorkspace = new Map();
  for (const row of referenceList) {
    const key = row && row.workspace_root || '';
    if (!byWorkspace.has(key)) byWorkspace.set(key, []);
    byWorkspace.get(key).push(row);
  }
  const refs = new Map();
  for (const group of byWorkspace.values()) {
    const sorted = [...group]
      .sort((a, b) => (Number(a.created_at || 0) - Number(b.created_at || 0)) || String(a.id || '').localeCompare(String(b.id || '')))
    const legacyRefs = legacyTaskRefs(sorted.map(row => row && row.id));
    sorted.forEach((row, index) => {
      refs.set(row.id, {
        display_id: row.display_id || taskDisplayRef(row, index),
        legacy_ref: row.legacy_ref || legacyRefs.get(normalizeTaskRef(row.id)) || '',
      });
    });
  }
  return list.map(row => ({ ...row, ...(refs.get(row.id) || {}) }));
}

function taskDisplayRefMap(rows) {
  const map = new Map();
  for (const row of withTaskDisplayRefs(rows)) {
    map.set(row.id, row.display_id);
  }
  return map;
}

// One chokepoint every production addTask caller passes through, so a task
// created by mission, play, business, gm, lesson, the context gatherer, the
// self-drive lane, the CLI, or the board API all carry the same plain-language
// first layer. Explicit fields from the caller are kept verbatim; the rest get
// an honest derived default recorded as such.
function taskCreationMetadata(metadata, { title, tag } = {}) {
  const next = metadata && typeof metadata === 'object' ? { ...metadata } : {};
  const verify = typeof next.verify === 'string' ? next.verify.trim() : '';
  if (!verify || verify.toLowerCase() === 'git diff --check') {
    next.verification_status = 'degraded';
    next.verification_degraded_reason = verify ? 'diff_only_verify' : 'missing_verify';
  }
  if (!next.explanation || typeof next.explanation !== 'object') {
    next.explanation = taskExplanation({ title, tag, metadata: next });
  }
  return next;
}

function addTask(db, { title, tag, workspaceRoot: ws, sourceKey: sk, metadata, status, claimedBy }) {
  if (!title || !String(title).trim()) throw new Error('title required');
  const now = Date.now();
  const id = newId();
  const taskStatus = ['open', 'claimed', 'review', 'done', 'failed'].includes(status) ? status : 'open';
  const initialClaimedBy = (taskStatus === 'claimed' || taskStatus === 'review') ? (claimedBy || null) : null;
  const claimedAt = initialClaimedBy ? now : null;
  // Idempotent on (workspace_root, source_key) when source_key supplied.
  if (sk) {
    const existing = db.prepare(
      'SELECT id FROM tasks WHERE workspace_root = ? AND source_key = ?'
    ).get(ws, sk);
    if (existing) return { id: existing.id, inserted: false };
  }
  const taskMetadata = taskCreationMetadata(metadata, { title: String(title).trim(), tag: tag || null });
  withBusyRetry(() => db.prepare(`
    INSERT INTO tasks (id, title, status, tag, workspace_root, source_key,
                       claimed_by, claimed_at, created_at, updated_at, metadata)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id,
    String(title).trim(),
    taskStatus,
    tag || null,
    ws,
    sk || null,
    initialClaimedBy,
    claimedAt,
    now,
    now,
    JSON.stringify(taskMetadata),
  ));
  appendTaskEvent(db, {
    taskId: id,
    workspaceRoot: ws,
    actor: claimedBy || null,
    eventType: taskStatus === 'claimed' ? 'claimed' : 'created',
    payload: {
      title: String(title).trim(),
      tag: tag || null,
      status: taskStatus,
      source_key: sk || null,
      metadata: taskMetadata,
    },
  });
  return { id, inserted: true };
}

// Same job = same title ignoring case and spacing. Only jobs not yet handed in
// (open or claimed) count, so a job in review, done, or failed can be filed again.
function normalizeTaskTitle(title) {
  return String(title || '').trim().replace(/\s+/g, ' ').toLowerCase();
}

function findUnfinishedTaskByTitle(db, { workspaceRoot: ws, title }) {
  const wanted = normalizeTaskTitle(title);
  if (!wanted) return null;
  const rows = db.prepare(
    "SELECT id, title FROM tasks WHERE workspace_root = ? AND status IN ('open', 'claimed') ORDER BY created_at ASC"
  ).all(ws);
  return rows.find((row) => normalizeTaskTitle(row.title) === wanted) || null;
}

// A main checkout's view also covers its linked git worktrees, whose tasks keep
// the worktree as workspace_root so checks run where the work lives. Only a
// main checkout with linked worktrees spawns git; any error means exact match.
// A git that does not answer in time is ended outright (SIGKILL, because the
// polite stop can be ignored), so no git can hold a command for good.
const LINKED_WORKTREE_LOOKUP_MS = 5000;
const linkedWorktreeCache = new Map();

// { roots, failed }: the checkouts linked to ws, and whether git could not say (it
// did not answer within timeoutMs, could not be run, or exited with an error), in
// which case roots is empty. The task list ignores the failure and shows the
// workspace alone; a caller that must know asks here. A failure is remembered for the
// process, except one under a limit the caller chose that is shorter than the usual
// one: the task list that comes next still gets its own full try.
function lookUpLinkedWorktrees(ws, { timeoutMs = LINKED_WORKTREE_LOOKUP_MS } = {}) {
  if (linkedWorktreeCache.has(ws)) return linkedWorktreeCache.get(ws);
  let looked = { roots: [], failed: false };
  try {
    if (fs.existsSync(path.join(ws, '.git', 'worktrees'))) {
      // A limit of 0 would mean no limit at all.
      if (!(timeoutMs > 0)) throw new Error('no time left to ask git');
      const out = require('child_process').execFileSync('git', ['worktree', 'list', '--porcelain'],
        { cwd: ws, encoding: 'utf8', timeout: timeoutMs, killSignal: 'SIGKILL', stdio: ['ignore', 'pipe', 'ignore'] });
      looked = {
        roots: out.split('\n').filter(l => l.startsWith('worktree '))
          .map(l => { const p = l.slice(9); try { return fs.realpathSync(p); } catch { return p; } })
          .filter(p => p !== ws),
        failed: false,
      };
    }
  } catch {
    looked = { roots: [], failed: true };
    if (timeoutMs < LINKED_WORKTREE_LOOKUP_MS) return looked;
  }
  linkedWorktreeCache.set(ws, looked);
  return looked;
}

function linkedWorktreeRoots(ws) {
  return lookUpLinkedWorktrees(ws).roots;
}

// The workspaces a workspace's task listing covers: the workspace itself and, for a main
// checkout, the git worktrees linked to it.
function workspaceViewRoots(ws) {
  return ws ? [ws, ...linkedWorktreeRoots(ws)] : [];
}

// Whether a task row sits inside a workspace, by the rule listTasks applies when it is given
// that workspace: the row's workspace_root is one of those roots, spelled exactly as stored
// (workspaceRoot(cwd) gives that spelling). A row with no workspace_root is in the listing of no
// workspace (only a listing of every workspace shows it), so it is inside none.
function rowInWorkspace(row, ws) {
  const rowRoot = row && typeof row.workspace_root === 'string' ? row.workspace_root : '';
  return Boolean(rowRoot) && workspaceViewRoots(ws).includes(rowRoot);
}

function normalizeSqlLimit(limit) {
  if (limit === null || limit === undefined || limit === '') return null;
  const n = Number(limit);
  if (!Number.isFinite(n)) return null;
  const floored = Math.floor(n);
  if (floored <= 0) return null;
  return floored;
}

function listTasks(db, options) {
  const ws = options.workspaceRoot;
  return queryTasks(db, ws ? workspaceViewRoots(ws) : null, options);
}

// Read only the named checkouts for the loop card. The ordinary task list
// and all write paths keep their existing workspace rules.
function listCheckoutTasks(db, roots) {
  if (!Array.isArray(roots) || !roots.length) return [];
  return queryTasks(db, roots, { flagUnreadable: true });
}

function queryTasks(db, roots, { status, claimedBy, limit, orderBy, flagUnreadable = false }) {
  const where = [];
  const args = [];
  if (roots) {
    where.push(`workspace_root IN (${roots.map(() => '?').join(', ')})`);
    args.push(...roots);
  }
  if (status) { where.push('status = ?'); args.push(status); }
  if (claimedBy) { where.push('claimed_by = ?'); args.push(claimedBy); }
  const sqlLimit = normalizeSqlLimit(limit);
  if (sqlLimit !== null) args.push(sqlLimit);
  const sql = `
    SELECT id, title, status, tag, workspace_root, source_key, claimed_by, claimed_at, created_at, updated_at, done_at, metadata
    FROM tasks
    ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
    ORDER BY
      ${orderBy === 'updated_at' ? 'updated_at DESC,' : ''}
      CASE status WHEN 'open' THEN 0 WHEN 'claimed' THEN 1 WHEN 'review' THEN 2 WHEN 'failed' THEN 3 WHEN 'done' THEN 4 WHEN 'archived' THEN 5 ELSE 6 END,
      CASE WHEN tag='endgame' THEN 0 ELSE 1 END,
      created_at DESC
    ${sqlLimit !== null ? 'LIMIT ?' : ''}
  `;
  return db.prepare(sql).all(...args).map(row => decodeTaskRow(row, flagUnreadable));
}

// Boot reads the same task list from several places (the TODO buckets and
// the status glance). Share one read per connection while nothing changed:
// PRAGMA data_version moves when another connection commits, and
// total_changes() moves when this connection writes. Callers must treat the
// rows as read-only.
const listTasksMemo = new WeakMap();

function listTasksCached(db, opts = {}) {
  let stamp;
  try {
    const version = db.prepare('PRAGMA data_version').get();
    const changes = db.prepare('SELECT total_changes() AS n').get();
    stamp = `${Object.values(version || {})[0]}:${changes && changes.n}`;
  } catch {
    return listTasks(db, opts);
  }
  const key = JSON.stringify([opts.workspaceRoot || '', opts.status || '', opts.claimedBy || '', opts.limit || 0, Boolean(opts.flagUnreadable)]);
  let byKey = listTasksMemo.get(db);
  if (!byKey) {
    byKey = new Map();
    listTasksMemo.set(db, byKey);
  }
  const hit = byKey.get(key);
  if (hit && hit.stamp === stamp) return hit.rows;
  const rows = listTasks(db, opts);
  byKey.set(key, { stamp, rows });
  return rows;
}

function getTask(db, id) {
  if (!id) throw new Error('id required');
  const row = db.prepare(`
    SELECT id, title, status, tag, workspace_root, source_key, claimed_by, claimed_at, created_at, updated_at, done_at, metadata
    FROM tasks
    WHERE id = ?
  `).get(id);
  return row ? decodeTaskRow(row) : null;
}

function decodeTaskRow(row, flagUnreadable = true) {
  const metadata = row.metadata ? safeJSON(row.metadata) : null;
  // Stored metadata that does not parse to an object is flagged, so readers
  // that must fail closed can tell it apart from no metadata at all.
  const unreadable = Boolean(row.metadata) && (!metadata || typeof metadata !== 'object' || Array.isArray(metadata));
  return { ...row, metadata, ...(flagUnreadable && unreadable ? { metadata_unreadable: true } : {}) };
}

// The commit a workspace sits on. Claim and ready stamp it so a landing can
// later be proven from the task's own change (lib/landing-proof.js) instead
// of whatever the checkout's HEAD happens to be at accept time.
function workspaceHead(workspaceRoot) {
  if (!workspaceRoot) return null;
  try {
    const result = require('child_process').spawnSync('git', ['rev-parse', 'HEAD'], {
      cwd: workspaceRoot, encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'],
    });
    const sha = String(result.stdout || '').trim();
    return result.status === 0 && /^[0-9a-f]{40}$/.test(sha) ? sha : null;
  } catch {
    return null;
  }
}

// What belongs to one attempt at a job and goes when the next attempt starts: the checkout,
// submission and merge evidence. A new attempt starts when a job is claimed from open (claimTask, and the
// claim a `do` stage makes), or when work is handed in on a job nobody holds (readyTask on an open
// job), or when a `do` stage takes over a job nobody owns. A job sent back for changes that the
// same builder still holds and fixes is the same attempt and keeps them, and so is a review pass.
// The sent-back note and the approval mark stay: the next builder needs to read them. (The review
// record, ATTEMPT_RECORD_KEYS, is a separate matter: a let-go claim and a reopen clear that.)
const NEW_ATTEMPT_KEYS = ['pull_request', 'merge_commit', 'work_commit', 'work_branch', 'work_root', 'work_dirty', 'work_check_unbound'];
// The same removal as one SQL expression over the metadata column, for a write that must not read the
// row first. Metadata without any of these keys comes through exactly as it was.
const NEW_ATTEMPT_PATHS = NEW_ATTEMPT_KEYS.map((key) => `'$.${key}'`);
const NEW_ATTEMPT_METADATA_SQL = `CASE WHEN json_valid(metadata) THEN CASE WHEN ${NEW_ATTEMPT_PATHS.map((jsonPath) => `json_type(metadata, ${jsonPath}) IS NOT NULL`).join(' OR ')} THEN json_remove(metadata, ${NEW_ATTEMPT_PATHS.join(', ')}) ELSE metadata END ELSE metadata END`;

// One row change and its history entry are one transaction: both are in the store or neither is, so nobody can see,
// or compare against, a job whose row says one thing and whose history says another, and a history write that fails
// takes the row change back with it. BEGIN IMMEDIATE takes the write lock first, so what the writer read is still
// true when it writes. A caller already inside a transaction of its own joins that one (db.isTransaction says so on
// the Node versions that have it; on the others SQLite refuses to begin inside one, and that refusal says the same).
function inWriteTransaction(db, write) {
  if (db.isTransaction) return write();
  try {
    withBusyRetry(() => db.exec('BEGIN IMMEDIATE'));
  } catch (err) {
    if (/within a transaction/i.test(String(err && err.message))) return write();
    throw err;
  }
  let result;
  try {
    result = write();
    db.exec('COMMIT');
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch { /* the transaction is already gone */ }
    throw err;
  }
  return result;
}

// The part of a write that holds it to one claim. The caller names a claim by its claimed event (bound twice, once
// for the NULL test, which leaves a write that names none as it always was). The write goes through only when that
// event is the job's latest claimed event and is no older than the row's own claim time, which is how an older CLI,
// that saves the row first and its event a moment later, shows a claim that is not here yet. It sits inside the
// write itself, one statement, so a claim that lands after the caller's last look is refused too, and it reads the
// claim by its event, not by a time, which two claims can share.
const NAMED_CLAIM_SQL = `AND (? IS NULL OR EXISTS (
  SELECT 1 FROM task_events e
   WHERE e.task_id = tasks.id
     AND e.event_type = 'claimed'
     AND e.event_id = ?
     AND (tasks.claimed_at IS NULL OR e.created_at >= tasks.claimed_at)
     AND e.version = (SELECT MAX(version) FROM task_events WHERE task_id = tasks.id AND event_type = 'claimed')))`;

// The job as it stands when a claim is made: its title and tags, saved on the claim itself. The builder picker
// (lib/builder-pick.js) gives a play the lane its job was in when the claim was made, and tagging or renaming a
// finished job later must not change that. Every way of claiming a job writes it (claimTask, and the claim that
// starting work on an open or unowned job makes); a claim made before this existed has none and is never rebuilt
// from the job's history.
function jobAtClaim(row, metadata) {
  const meta = metadata && typeof metadata === 'object' ? metadata : {};
  return {
    title: String(row.title == null ? '' : row.title),
    tag: row.tag || null,
    tags: Array.isArray(meta.tags) ? meta.tags : [],
    todo_tags: Array.isArray(meta.todo_tags) ? meta.todo_tags : [],
  };
}

// Atomic claim. Returns { claimed: true, row, event } only if THIS call won the row; event is the claimed event
// this claim wrote, the one name for it (see latestClaim). Race-safe via single UPDATE with WHERE status='open'
// guard. SQLite serializes writes; busy_timeout absorbs contention. Caller must check `.claimed`.
//
// The row and its claimed event are written in one transaction. Before, the row was claimed first and the event
// followed a git call later, and in that gap a late release naming the claim before could pass for the new one.
//
// refuseIf is a check the caller makes on the job as it stands when the claim is made: it is asked with the open job
// (as getTask shows it) inside the same transaction, with the write lock held, so nothing can change the job between
// the look and the claim. It answers with a reason to refuse, and the job is then not claimed and nothing is written
// ({ claimed: false, reason }); an empty answer lets the claim go on. A job that is not open is not asked about, and
// answers as it always did. A check that throws takes the claim with it: nothing is claimed.
function claimTask(db, { id, claimedBy, leaseMinutes, leasePid, refuseIf = null, feedRunId }) {
  if (!id) throw new Error('id required');
  if (!claimedBy) throw new Error('claimedBy required');
  const now = Date.now();
  // A claim from open starts a new attempt, and a new attempt starts with no pull request link and
  // no merge commit: they belong to the attempt that wrote them, and a hand-in that names no pull
  // request must not carry the last attempt's forward (see NEW_ATTEMPT_KEYS). The same single
  // write that takes the claim drops them, so no reader sees a claimed row with the old link.
  const stmt = db.prepare(`
    UPDATE tasks
       SET status = 'claimed',
           claimed_by = ?,
           claimed_at = ?,
           updated_at = ?,
           metadata = CASE WHEN ? IS NULL THEN ${NEW_ATTEMPT_METADATA_SQL}
                      ELSE json_set(COALESCE(${NEW_ATTEMPT_METADATA_SQL}, '{}'), '$.lease', json(?)) END
     WHERE id = ?
       AND status = 'open'
  `);
  const lease = leaseMinutes == null ? null : JSON.stringify({ until: new Date(now + leaseMinutes * 60000).toISOString(), minutes: leaseMinutes, holder: claimedBy, pid: leasePid });
  const won = inWriteTransaction(db, () => {
    if (refuseIf) {
      const current = getTask(db, id);
      const why = current && current.status === 'open' ? refuseIf(current) : '';
      if (why) return { refused: String(why) };
    }
    const result = withBusyRetry(() => stmt.run(claimedBy, now, now, lease, lease, id));
    if (result.changes !== 1) return null;
    let row = db.prepare('SELECT * FROM tasks WHERE id = ?').get(id);
    // The commit the workspace sits on is read here, with the write lock held, and only for a claim that won. A claim
    // that has to wait for the lock is made when it gets it, and a commit that landed in the checkout while it waited
    // is part of what was there before the job began: read earlier, the start would name a commit older than the claim,
    // and a job that made no commit could be credited with the one that landed (lib/landing-proof.js). A git that is
    // slow to answer holds the lock for no longer than workspaceHead lets it wait.
    const startCommit = workspaceHead(row.workspace_root);
    // First claim wins: a re-claim after a revision keeps the original start.
    const claimedMetadata = row.metadata ? safeJSON(row.metadata) || {} : {};
    if (startCommit && !claimedMetadata.start_commit) {
      claimedMetadata.start_commit = startCommit;
      withBusyRetry(() => db.prepare('UPDATE tasks SET metadata = ? WHERE id = ?').run(JSON.stringify(claimedMetadata), id));
      row = db.prepare('SELECT * FROM tasks WHERE id = ?').get(id);
    }
    const event = appendTaskEvent(db, {
      taskId: id,
      workspaceRoot: row.workspace_root,
      actor: claimedBy,
      eventType: 'claimed',
      payload: {
        ...(typeof feedRunId === 'string' && /^[a-f0-9]{12}$/.test(feedRunId) ? { feed_run_id: feedRunId } : {}),
        claimed_by: claimedBy,
        ...(startCommit ? { start_commit: startCommit } : {}),
        // Written in this transaction, so a claim never exists without it.
        job_at_claim: jobAtClaim(row, claimedMetadata),
      },
    });
    return { row, event };
  });
  if (won && won.refused) return { claimed: false, reason: won.refused };
  if (won) {
    const enriched = { ...won.row, metadata: won.row.metadata ? safeJSON(won.row.metadata) : null };
    // The work log is a note for people, written once the claim is saved. A note that cannot be written must not
    // turn a claim that landed into an error: the caller would not learn which claim is its own.
    try {
      appendTaskWorkLog(db, enriched, { actor: claimedBy, title: 'Task claimed' });
    } catch (err) {
      if (process.env.ATRIS_DEBUG) process.stderr.write(`claim log failed: ${String(err?.message ?? err).replace(/[\r\n]+/g, ' ')}\n`);
    }
    return { claimed: true, row: enriched, event: won.event };
  }
  // Either id doesn't exist or status != 'open'. Tell the caller which.
  const row = db.prepare('SELECT id, status, claimed_by FROM tasks WHERE id = ?').get(id);
  if (!row) return { claimed: false, reason: 'not_found' };
  return { claimed: false, reason: 'already_' + row.status, claimed_by: row.claimed_by };
}

// Lease updates are guarded by the holder and do not create activity events. A flight also names the claim it
// made (claimEventId, see NAMED_CLAIM_SQL): the lease is written, renewed, or cleared only while the job is
// still held under that claim, in the same statement, so a flight that lost its job cannot replace or clear the
// lease of the claim that came after it, even under the same builder name. One statement is one transaction,
// and a lease has no history entry, so there is nothing more to keep together.
function setLease(db, { id, holder, minutes = 60, pid = process.pid, now = Date.now(), claimEventId }) {
  const raw = db.prepare('SELECT metadata FROM tasks WHERE id = ?').get(id);
  const row = getTask(db, id);
  if (!row || row.metadata_unreadable || row.status !== 'claimed' || row.claimed_by !== holder) return false;
  const named = claimEventId ? String(claimEventId) : null;
  const metadata = { ...(row.metadata || {}), lease: { until: new Date(Number(now) + minutes * 60000).toISOString(), minutes, holder, pid } };
  return withBusyRetry(() => db.prepare(`UPDATE tasks SET metadata = ? WHERE id = ? AND status = 'claimed' AND claimed_by = ? AND metadata IS ? ${NAMED_CLAIM_SQL}`)
    .run(JSON.stringify(metadata), id, holder, raw.metadata, named, named)).changes === 1;
}

function renewLease(db, options) {
  const row = db.prepare('SELECT * FROM tasks WHERE id = ?').get(options.id);
  const metadata = row && row.metadata ? safeJSON(row.metadata) : null;
  const lease = metadata && metadata.lease;
  if (!row || row.status !== 'claimed' || row.claimed_by !== options.holder || !lease || lease.holder !== options.holder || (options.pid != null && lease.pid !== options.pid)) return false;
  const named = options.claimEventId ? String(options.claimEventId) : null;
  const minutes = options.minutes ?? lease.minutes;
  const now = options.now ?? Date.now();
  const updated = { ...metadata, lease: { until: new Date(Number(now) + minutes * 60000).toISOString(), minutes, holder: options.holder, pid: options.pid ?? lease.pid } };
  return withBusyRetry(() => db.prepare(`UPDATE tasks SET metadata = ? WHERE id = ? AND status = 'claimed' AND claimed_by = ? AND claimed_at IS ? AND metadata IS ? ${NAMED_CLAIM_SQL}`)
    .run(JSON.stringify(updated), row.id, row.claimed_by, row.claimed_at, row.metadata, named, named)).changes === 1;
}

function clearLease(db, { id, holder, claimEventId }) {
  const raw = db.prepare('SELECT metadata FROM tasks WHERE id = ?').get(id);
  const row = getTask(db, id);
  if (!row || !row.metadata || !row.metadata.lease || row.metadata.lease.holder !== holder) return false;
  const named = claimEventId ? String(claimEventId) : null;
  const metadata = { ...row.metadata };
  delete metadata.lease;
  return withBusyRetry(() => db.prepare(`UPDATE tasks SET metadata = ? WHERE id = ? AND metadata IS ? ${NAMED_CLAIM_SQL}`)
    .run(JSON.stringify(metadata), id, raw.metadata, named, named)).changes === 1;
}

function pidAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (err) { return err.code === 'EPERM'; }
}

// A claim made by hand (`atris task claim` with no --lease-minutes) has no lease, so before this nothing ever let
// it go: a session that died holding one kept the job off the board for good. Such a claim is let go once its job
// has seen no activity (no event of any kind) for this many days, whatever --stale-days says. It is measured by
// activity, not by a clock set at claim time, so a claim someone is still working on is never taken away, and it
// is long enough that the narrower --stale-days rule (fleet claims, or one named claimer) still decides first.
const UNLEASED_CLAIM_STALE_DAYS = 30;

function expireLeases(db, { now = Date.now(), staleDays, claimer, dryRun = false, isAlive = pidAlive } = {}) {
  const timestamp = now instanceof Date ? now.getTime() : typeof now === 'string' ? Date.parse(now) : Number(now);
  if (!Number.isFinite(timestamp)) throw new Error('invalid now');
  if (staleDays != null && (!Number.isFinite(Number(staleDays)) || Number(staleDays) < 0)) throw new Error('invalid stale days');
  const rows = db.prepare(`SELECT t.*, (SELECT MAX(created_at) FROM task_events e WHERE e.task_id = t.id) AS last_seen_at FROM tasks t WHERE t.status = 'claimed'`).all();
  const expired = [];
  for (const row of rows) {
    if (claimer && row.claimed_by !== claimer) continue;
    const metadata = row.metadata ? safeJSON(row.metadata) : null;
    const lease = metadata && metadata.lease;
    const until = lease && (typeof lease.until === 'number' ? lease.until : Date.parse(lease.until));
    let reason;
    let leaseUntil;
    if (lease && Number.isFinite(until) && until < timestamp) {
      if (timestamp - until <= 12 * 3600000 && isAlive(lease.pid)) continue;
      reason = `worker stopped without reporting back within ${lease.minutes ?? 60} minutes`;
      leaseUntil = lease.until;
    } else if (!lease && staleDays != null && row.last_seen_at != null && row.last_seen_at < timestamp - Number(staleDays) * 86400000 && (claimer ? row.claimed_by === claimer : String(row.claimed_by || '').startsWith('fleet-'))) {
      reason = `stranded with no activity for over ${staleDays} days`;
      leaseUntil = new Date(row.last_seen_at + 3600000).toISOString();
    } else if (!lease && row.last_seen_at != null && row.last_seen_at < timestamp - UNLEASED_CLAIM_STALE_DAYS * 86400000) {
      reason = `stranded with no activity for over ${UNLEASED_CLAIM_STALE_DAYS} days`;
      leaseUntil = new Date(row.last_seen_at + 3600000).toISOString();
    } else continue;
    const lastSeen = lease && Number.isFinite(until) && Number.isFinite(Number(lease.minutes))
      ? until - Number(lease.minutes) * 60000 : row.last_seen_at;
    const payload = { claimed_by: row.claimed_by, lease_until: leaseUntil, last_seen_at: lastSeen == null ? null : new Date(lastSeen).toISOString(), reason };
    const item = { id: row.id, title: row.title, ...payload };
    if (dryRun) { expired.push(item); continue; }
    withBusyRetry(() => db.exec('BEGIN IMMEDIATE'));
    try {
      const nextMetadata = metadata && typeof metadata === 'object' ? { ...metadata } : {};
      delete nextMetadata.lease;
      for (const key of LET_GO_RESET_KEYS) delete nextMetadata[key];
      const changed = db.prepare(`UPDATE tasks SET status = 'open', claimed_by = NULL, claimed_at = NULL, updated_at = ?, metadata = ? WHERE id = ? AND status = 'claimed' AND claimed_by = ? AND updated_at = ? AND metadata IS ? AND (SELECT MAX(created_at) FROM task_events WHERE task_id = tasks.id) IS ?`)
        .run(Date.now(), JSON.stringify(nextMetadata), row.id, row.claimed_by, row.updated_at, row.metadata, row.last_seen_at);
      if (changed.changes === 1) {
        appendTaskEvent(db, { taskId: row.id, workspaceRoot: row.workspace_root, actor: row.claimed_by, eventType: 'claim_expired', payload });
        expired.push(item);
      }
      db.exec('COMMIT');
    } catch (err) { db.exec('ROLLBACK'); throw err; }
  }
  return expired;
}

function previewExpiredLeases(options = {}) {
  const target = getDbPath();
  if (!fs.existsSync(target)) return [];
  const reader = new DatabaseSync(target, { readOnly: true, timeout: 3000 });
  try { return withBusyRetry(() => expireLeases(reader, { ...options, dryRun: true }), 4); } finally { reader.close(); }
}

// Avoid creating or rewriting an idle database just to check for expired work.
function sweepExpiredLeases() {
  try {
    const target = getDbPath();
    if (!fs.existsSync(target)) return [];
    const reader = new DatabaseSync(target, { readOnly: true, timeout: 3000 });
    let candidates;
    try { candidates = withBusyRetry(() => expireLeases(reader, { dryRun: true }), 4); } finally { reader.close(); }
    return candidates.length ? expireLeases(open(target)) : [];
  } catch (err) {
    if (process.env.ATRIS_DEBUG) process.stderr.write(`lease sweep failed: ${String(err?.message ?? err).replace(/[\r\n]+/g, ' ')}\n`);
    return [];
  }
}

// Why a claim was let go. The reason is for people: it is kept short and on one
// line. A release that must not read as a drop (the work is done and its pull
// request waits for a person, only the proof could not be saved) also carries a
// kind and that pull request as fields, so the rating never has to read words.
// Only the flights pass them, in their own process; `atris task release`
// takes neither, so a worker cannot excuse its own miss with a flag. The two go
// together or not at all; half a marker leaves the claim held. One kind goes
// alone: could_not_start, for a claim let go before the engine ran, takes no
// pull request and is refused with one.
const RELEASE_REASON_MAX = 300;

function releaseMarker(kind, pullRequest) {
  const named = kind !== undefined && kind !== null && String(kind).trim() !== '';
  if (!named && !pullRequest) return { marker: null };
  if (named && String(kind).trim() === COULD_NOT_START && !pullRequest) return { marker: { kind: COULD_NOT_START } };
  const open = cleanOpenPullRequest(pullRequest);
  if (!named || String(kind).trim() !== PROOF_NOT_SAVED || !open) return { invalid: true };
  return { marker: { kind: PROOF_NOT_SAVED, pull_request: open } };
}

// The feed starts the worker before it claims a job. Read the run ID
// from the newest claim, including claims made outside the feed.
function latestClaimRun(db, id) {
  const event = db.prepare("SELECT payload FROM task_events WHERE task_id = ? AND event_type = 'claimed' ORDER BY version DESC LIMIT 1").get(id);
  return event ? safeJSON(event.payload)?.feed_run_id || null : null;
}

// The claim a job is held under now: its latest claimed event. The event id names that one claim, so a
// flight that remembers it can tell later whether the job is still held under the claim it made, or was
// let go and claimed again, even under the same builder name.
function latestClaim(db, id) {
  return db.prepare("SELECT event_id, version, actor, created_at FROM task_events WHERE task_id = ? AND event_type = 'claimed' ORDER BY version DESC LIMIT 1").get(id) || null;
}

// A submission or a review pass can belong to the same queued work.
// A new claim, release, reopening or revision starts a different attempt.
const ATTEMPT_EVENTS = "event_type IN ('created','claimed','reopened','claim_released','claim_expired','revision_requested')";

function mergeAttempt(db, id, { firstOnly = false } = {}) {
  if (firstOnly && db.prepare(`SELECT 1 FROM task_events WHERE task_id = ?
    AND event_type IN ('reopened','claim_released','claim_expired','revision_requested') LIMIT 1`).get(id)) return null;
  return db.prepare(`SELECT event_id FROM task_events WHERE task_id = ?
    AND ${ATTEMPT_EVENTS}
    ORDER BY version DESC LIMIT 1`).get(id) || null;
}

// A feed approval may start one claim. Its release ends the approval's
// reach even if the next claim has the same owner and wall-clock time.
function feedAttemptMatches(db, id, approvedAttempt, runId) {
  const [current, previous] = db.prepare(`SELECT event_id, event_type, payload FROM task_events
    WHERE task_id = ? AND ${ATTEMPT_EVENTS} ORDER BY version DESC LIMIT 2`).all(id);
  if (!current || typeof approvedAttempt !== 'string') return false;
  if (current.event_id === approvedAttempt) return true;
  if (current.event_type !== 'claimed' || previous?.event_id !== approvedAttempt) return false;
  const claim = safeJSON(current.payload);
  return !!claim && (claim.feed_run_id == null || claim.feed_run_id === runId);
}

// True when the claim event the caller names is the claim the job is held under now. claimTask writes the row and
// its claimed event in one transaction, so here the two always agree. A claim saved by an older CLI wrote the row
// first and its event a moment later, and in that gap the latest event is still the claim before it: an event
// written before the row's own claim time is that older claim, not the one the row holds.
function claimIsCurrent(row, claim, claimEventId) {
  if (!claim || claim.event_id !== claimEventId) return false;
  return row.claimed_at == null || Number(claim.created_at) >= Number(row.claimed_at);
}

// A run's claim travels with it as ATRIS_CLAIM, the id of the claimed event it made: a flight sets it for its
// hand-in, member go for its whole run. Each claimed event is a generation. Every write on the job that claim names
// checks, inside the write's own transaction, that it is still the job's latest claim (appendTaskEvent and
// updateTaskMetadata call this). A claim that ended and was claimed again since, by anyone, even under the same
// name, is refused and nothing is written, so a run that slept through its lease never writes over the run that
// took the job. A claim that ended with nobody claiming after it still writes: it overwrites no one's work. A token
// for another job, or none, changes nothing.
//
// handInBy is the hand-in's check for a run with no token (someone at the command line): a name that once claimed
// the job may not hand in while someone else's later claim holds it.
function claimFence(db, taskId, { handInBy = '' } = {}) {
  const named = process.env.ATRIS_CLAIM || '';
  const own = named && db.prepare("SELECT 1 AS hit FROM task_events WHERE event_id = ? AND task_id = ? AND event_type = 'claimed'").get(named, taskId);
  if (!own && !handInBy) return;
  const latest = latestClaim(db, taskId);
  if (!latest || latest.event_id === named) return;
  if (!own) {
    if (latest.actor === handInBy) return;
    const row = db.prepare('SELECT claimed_by FROM tasks WHERE id = ?').get(taskId);
    if (!row || !row.claimed_by) return;
    if (!db.prepare("SELECT 1 AS hit FROM task_events WHERE task_id = ? AND event_type = 'claimed' AND actor = ? LIMIT 1").get(taskId, handInBy)) return;
  }
  const title = (db.prepare('SELECT title FROM tasks WHERE id = ?').get(taskId) || {}).title || taskId;
  const at = new Date(Number(latest.created_at)).toISOString().replace('T', ' ').slice(0, 16);
  const err = new Error(`another run claimed "${title}" as ${latest.actor} at ${at} UTC, after this run's claim ended, so nothing was written. Claim it again once it is free, or hand your work to ${latest.actor}.`);
  throw Object.assign(err, { code: 'claim_lost', claimed_by: latest.actor, task_id: taskId });
}

// True when the engine was asked on the job's current claim: a build_started event sits after its latest
// claimed event (see markBuildStarted).
function claimMarkedStarted(db, id) {
  const claim = latestClaim(db, id);
  return Boolean(claim) && Boolean(db.prepare('SELECT 1 AS hit FROM task_events WHERE task_id = ? AND event_type = ? AND version > ? LIMIT 1').get(id, BUILD_STARTED, claim.version));
}

// A flight writes this right before it asks the assigned engine, on the claim it made. It is what lets the
// store and the rating tell a claim let go before the engine ran from one let go after it: a release that
// says could_not_start on a marked claim is an ordinary release (see releaseTask). Only the holder can mark,
// and claimEventId, when given, names the one claim the caller made, so a run that lost its claim cannot mark
// the next run's. Marking twice adds nothing. A refusal writes nothing.
function markBuildStarted(db, { id, actor, claimEventId }) {
  if (!id) throw new Error('id required');
  if (!actor) throw new Error('actor required');
  withBusyRetry(() => db.exec('BEGIN IMMEDIATE'));
  try {
    const row = getTask(db, id);
    let result;
    if (!row) result = { marked: false, reason: 'not_found' };
    else if (row.status !== 'claimed') result = { marked: false, reason: `already_${row.status}`, claimed_by: row.claimed_by || null };
    else if (row.claimed_by !== actor) result = { marked: false, reason: 'held_by_other', claimed_by: row.claimed_by || null };
    else {
      const claim = latestClaim(db, id);
      if (!claim) result = { marked: false, reason: 'no_claim_event' };
      else if (claimEventId && !claimIsCurrent(row, claim, claimEventId)) result = { marked: false, reason: 'claim_changed', claimed_by: row.claimed_by || null };
      else if (claimMarkedStarted(db, id)) result = { marked: true, already: true };
      else {
        result = {
          marked: true,
          event: appendTaskEvent(db, {
            taskId: id,
            workspaceRoot: row.workspace_root,
            actor,
            eventType: BUILD_STARTED,
            payload: { claimed_by: actor, claim_event_id: claim.event_id },
          }),
        };
      }
    }
    db.exec('COMMIT');
    return result;
  } catch (err) { db.exec('ROLLBACK'); throw err; }
}

// claimEventId, when given, names the one claim the caller made (see latestClaim). A job that was let go
// and claimed again since, by anyone, is not the caller's to release: nothing is written. The check is part of
// the write itself, one statement (see NAMED_CLAIM_SQL), so a claim that lands between the caller's last look and
// the release is refused too, and it reads the claim by its event, not by a time, which two claims can share.
//
// The look, the row write, and the claim_released entry are one transaction (see inWriteTransaction): a history
// entry that cannot be written takes the release back with it, so a job is never left open with no record of how,
// and the check cannot pass against a claim whose own entry is not in the store yet.
//
// The could-not-start kind checks itself. It is taken only for a claim whose engine was never asked. On a
// claim marked started (see markBuildStarted) the release goes through as an ordinary release with no kind,
// and is not refused, so the claim is never left held.
function releaseTask(db, release) {
  return inWriteTransaction(db, () => releaseTaskInTransaction(db, release));
}

function releaseTaskInTransaction(db, { id, actor, expectedUpdatedAt, reason, kind, pullRequest, claimEventId }) {
  if (!id) throw new Error('id required');
  if (!actor) throw new Error('actor required');
  const { marker: asked, invalid } = releaseMarker(kind, pullRequest);
  if (invalid) return { released: false, reason: 'invalid_release_marker' };
  const row = getTask(db, id);
  if (!row) return { released: false, reason: 'not_found' };
  if (row.status !== 'claimed') {
    return { released: false, reason: `already_${row.status}`, claimed_by: row.claimed_by || null };
  }
  if (row.claimed_by !== actor) {
    return { released: false, reason: 'held_by_other', claimed_by: row.claimed_by || null };
  }
  const marker = asked && asked.kind === COULD_NOT_START && claimMarkedStarted(db, id) ? null : asked;
  const releaseReason = compactEpisodeText(reason, RELEASE_REASON_MAX);
  const now = Date.now();
  const named = claimEventId ? String(claimEventId) : null;
  // The lease, and the last attempt's record (see LET_GO_RESET_KEYS), are removed in the one write.
  const dropped = ['$.lease', ...LET_GO_RESET_KEYS.map((key) => `$.${key}`)];
  const result = withBusyRetry(() => db.prepare(`
    UPDATE tasks
       SET status = 'open',
           claimed_by = NULL,
           claimed_at = NULL,
           updated_at = ?,
           metadata = CASE WHEN json_valid(metadata) THEN json_remove(metadata, ${dropped.map(() => '?').join(', ')}) ELSE metadata END
     WHERE id = ?
       AND status = 'claimed'
       AND claimed_by = ?
       AND claimed_at IS ?
       AND (? IS NULL OR updated_at = ?)
       ${NAMED_CLAIM_SQL}
  `).run(now, ...dropped, id, actor, row.claimed_at ?? null, expectedUpdatedAt ?? null, expectedUpdatedAt ?? null, named, named));
  if (result.changes !== 1) {
    // The job changed between the look and the write. A caller that named its claim is told what the job is now.
    if (named) {
      const current = getTask(db, id);
      if (!current) return { released: false, reason: 'not_found' };
      if (current.status !== 'claimed') return { released: false, reason: `already_${current.status}`, claimed_by: current.claimed_by || null };
      if (current.claimed_by !== actor) return { released: false, reason: 'held_by_other', claimed_by: current.claimed_by || null };
      if (!claimIsCurrent(current, latestClaim(db, id), named)) return { released: false, reason: 'claim_changed', claimed_by: current.claimed_by || null };
    }
    return { released: false, reason: 'stale_task_state', claimed_by: row.claimed_by || null };
  }
  const updated = getTask(db, id);
  const event = appendTaskEvent(db, {
    taskId: id,
    workspaceRoot: updated.workspace_root,
    actor,
    eventType: 'claim_released',
    payload: {
      released_by: actor,
      previous_claimed_by: row.claimed_by || null,
      ...(releaseReason ? { reason: releaseReason } : {}),
      ...(marker || {}),
    },
  });
  return { released: true, row: updated, event };
}

// What a finished attempt leaves on a row: its builder, its review record, its certification, its
// accepted and archived marks. A job sent back to open starts its next attempt without them, so a
// pass the last builder earned never counts toward the next builder's certification, and the last
// builder's name is not the one the next builder's passes are judged against (a pass by anyone but
// the builder on file certifies, so a stale name lets the next builder certify its own work).
const SUBMISSION_RESULT_KEYS = [
  'result', 'result_by', 'result_at', 'result_reason',
  'landing_happened', 'landing_checked', 'landing_tested', 'landing_decision',
];
const ATTEMPT_RECORD_KEYS = [
  ...SUBMISSION_RESULT_KEYS,
  'accepted_at',
  'accepted_by',
  'agent_certification_policy',
  'agent_certified',
  'agent_certified_at',
  'agent_certified_by',
  'agent_review_actors',
  'agent_review_pass_count',
  'agent_reviewed_at',
  'agent_reviewed_by',
  'approval_status',
  'archived_at',
  'archived_by',
  'archived_from',
  'archived_reason',
  'built_by',
  'independent_review_by',
  'latest_agent_lesson',
  'latest_agent_next_task',
  'latest_agent_proof',
  'hand_in_receipt',
];

// A claim let go, by its holder or because its lease ran out, leaves the job open for the next
// builder, so the attempt's record goes too. The one mark kept is that a person sent the job back
// for changes, which the next builder needs to see; the sent-back job keeps its builder and review
// record only while the same builder holds it and fixes it.
const LET_GO_RESET_KEYS = ATTEMPT_RECORD_KEYS.filter((key) => key !== 'approval_status');

function reopenTask(db, { id, actor, reason, metadata: metadataPatch, fromReview = false } = {}) {
  if (!id) throw new Error('id required');
  const row = getTask(db, id);
  if (!row) return { reopened: false, reason: 'not_found' };
  // A job marked done and waiting to merge can be sent back only on request.
  const reviewReopen = fromReview && row.status === 'review';
  if (!reviewReopen && OPEN_TASK_STATUSES.has(row.status)) return { reopened: false, reason: `already_${row.status}`, row };
  if (!reviewReopen && !['done', 'failed', 'archived'].includes(row.status)) {
    return { reopened: false, reason: `not_reopenable_${row.status}` };
  }

  const now = Math.max(Date.now(), Number(row.updated_at || 0) + 1);
  const actorText = actor || process.env.ATRIS_AGENT_ID || process.env.USER || null;
  const reasonText = String(reason || 'reopened').trim();
  const metadata = {
    ...(row.metadata && typeof row.metadata === 'object' ? row.metadata : {}),
    ...(metadataPatch && typeof metadataPatch === 'object' ? metadataPatch : {}),
    reopened_at: new Date(now).toISOString(),
    reopened_by: actorText,
    reopened_from: row.status,
    reopen_reason: reasonText,
  };
  for (const key of [...ATTEMPT_RECORD_KEYS, 'pull_request']) delete metadata[key];

  const result = withBusyRetry(() => db.prepare(`
    UPDATE tasks
       SET status = 'open',
           claimed_by = NULL,
           claimed_at = NULL,
           done_at = NULL,
           updated_at = ?,
           metadata = ?
     WHERE id = ?
       AND status = ?
       AND updated_at = ?
  `).run(now, JSON.stringify(metadata), id, row.status, row.updated_at));
  if (result.changes !== 1) return { reopened: false, reason: 'stale_task_state' };
  const updated = getTask(db, id);
  const event = appendTaskEvent(db, {
    taskId: id,
    workspaceRoot: updated.workspace_root,
    actor: actorText,
    eventType: 'reopened',
    payload: { previous_status: row.status, reason: reasonText },
  });
  return { reopened: true, event, row: updated };
}

function doneTask(db, { id, status, actor, allowReview = false, action, proof, autoAccepted = false, deferLogs = false, canComplete, reviewMerge, landing } = {}) {
  if (!id) throw new Error('id required');
  const final = status || 'done';
  if (!['done', 'failed'].includes(final)) throw new Error('status must be done|failed');
  // 'archived' is a distinct terminal status written by archiveTask(), never
  // by this function, a bulk sweep of duplicate/off-roadmap tasks must not
  // read as a real failure. See archiveTask() below.
  const now = Date.now();
  const allowedStatuses = allowReview ? "'open', 'claimed', 'review'" : "'open', 'claimed'";
  const eventActor = actor || process.env.ATRIS_AGENT_ID || process.env.USER || null;
  // The status change and its event are one write: a crash between them used to leave a done job with no
  // completed event. The daily log is a file, written only after the write is saved.
  const row = inWriteTransaction(db, () => {
    // A delayed merge must check the current claim and any human holds
    // under the same write lock as the completion event.
    const current = canComplete || reviewMerge !== undefined ? getTask(db, id) : null;
    if (canComplete && canComplete(current) !== true) return null;
    let pullRequest;
    if (reviewMerge !== undefined) {
      const record = cleanMergeRecord(reviewMerge);
      const named = record?.url && pullRequestOfLink(record.url);
      if (current?.status !== 'review' || current.metadata_unreadable || final !== 'done' || !record?.merged_at || !named || named.number !== record.number) return null;
      // The preflight lookup happens outside the lock. Another job may
      // have taken this PR since then, including in another workspace.
      if (pullRequestTakenBy(db, { repo: named.repo, number: named.number, exceptId: id })) return null;
      pullRequest = { state: 'merged', ...record };
    }
    const autoland = landing && !pullRequest && eventActor === 'autoland' && autoAccepted && final === 'done'
      ? require('./task-landing').mergeEvidence(landing) : null;
    const metadata = pullRequest ? [JSON.stringify({ ...current.metadata, pull_request: pullRequest })] : [];
    const result = withBusyRetry(() => db.prepare(`
      UPDATE tasks
         SET status = ?, done_at = ?, updated_at = ?${pullRequest ? ', metadata = ?' : ''}
       WHERE id = ?
         AND status IN (${allowedStatuses})
    `).run(final, now, now, ...metadata, id));
    if (result.changes !== 1) return null;
    const updated = getTask(db, id);
    appendTaskEvent(db, {
      taskId: id,
      workspaceRoot: updated.workspace_root,
      actor: eventActor,
      eventType: final === 'done' ? 'completed' : 'blocked',
      payload: {
        status: final,
        action: action || final,
        // Reopening clears the row's link. Keep the original merge and
        // landing time in history so it cannot count a second time.
        ...(autoland ? { autoland, landed_at: autoland.merged_at } : {}),
        ...(pullRequest ? { pull_request: pullRequest, landed_at: pullRequest.merged_at } : {}),
        ...(autoAccepted ? { auto_accepted: true } : {}),
      },
    });
    return updated;
  });
  if (row) {
    const logInput = { status: final, actor: eventActor, action: action || final, proof };
    // A caller that holds its own transaction (acceptTask) writes the log once that is saved.
    if (deferLogs) return { updated: true, row, logInput };
    const logs = appendTaskCompletionLogs(db, row, logInput);
    return { updated: true, logs };
  }
  return { updated: false };
}

// The verifier runs outside the transaction. Compare its input again under
// the write lock, including metadata edits that do not append a task event.
function sameReviewedTask(db, id, expected) {
  const row = getTask(db, id);
  if (!expected || !row || row.metadata_unreadable) return false;
  const version = db.prepare('SELECT MAX(version) AS version FROM task_events WHERE task_id = ?').get(id).version || 0;
  if (version !== expected.current_version) return false;
  for (const key of ['id', 'workspace_root', 'title', 'status', 'claimed_by', 'tag', 'updated_at']) {
    if (row[key] !== expected[key]) return false;
  }
  // The landing check itself refreshes this cache without touching the task.
  const metadata = task => {
    const copy = { ...task.metadata };
    delete copy.verify_cache;
    return copy;
  };
  return require('node:util').isDeepStrictEqual(metadata(row), metadata(expected));
}

// Capture the checkout before showing a sample or running a stored verifier.
// Resolve worktrees outside the lock. Re-read the binding inside it so even
// untagged legacy work cannot be approved across a business switch.
function approvalScope(root = workspaceRoot()) {
  const { checkoutScope, sameCheckoutScope } = require('./workspace-root');
  const { loopScope } = require('./element-loop-scope');
  const { linkedScope } = require('./mission-task-gate');
  const binding = checkoutScope(root);
  const { visible } = loopScope(root, binding);
  const roots = new Set(workspaceViewRoots(root));
  const includes = task => {
    if (!binding || !roots.has(task?.workspace_root) || !visible(task)) return false;
    // Main can see a linked checkout's tasks even after that checkout
    // switches projects. Check its own binding at preview and write time.
    const owner = task.workspace_root;
    if (owner !== root && (!fs.existsSync(path.join(owner, '.git'))
      || !sameCheckoutScope(binding, checkoutScope(owner)))) return false;
    // Unlinked checkouts can display an overview, but cannot authorize tagged work.
    if (binding.business_id || binding.workspace_id || binding.slug) return true;
    const tags = linkedScope([task]);
    return !!tags && !tags.some(Boolean);
  };
  return { includes, current: task => includes(task) && sameCheckoutScope(binding, checkoutScope(root)) };
}

// Accepting a job is two writes, the job marked done and the review that records it as accepted with its
// reward. They are one transaction: a crash between them used to leave a done job with approval still
// pending, and nothing scans done jobs to finish the accept (autoland reads only review). The daily log
// is a file and is written once the transaction is saved.
function acceptTask(db, { id, expectedTask, approval, actor, proof, reward, lesson = '', nextTask = '', autoAccepted = false, careerXpEligible = true, clearedFields = [] } = {}) {
  if (!id) throw new Error('id required');
  const out = inWriteTransaction(db, () => {
    if (expectedTask !== undefined && !sameReviewedTask(db, id, expectedTask)) {
      return { updated: false, reason: 'task_changed' };
    }
    if (approval && !approval.current(getTask(db, id))) {
      return { updated: false, reason: 'workspace_changed' };
    }
    const done = doneTask(db, { id, status: 'done', actor, allowReview: true, action: 'accepted', proof, autoAccepted, deferLogs: true });
    if (!done.updated) return { updated: false };
    const reviewed = reviewTask(db, { id, actor, reward, lesson, nextTask, proof, careerXpEligible, clearedFields, autoAccepted });
    return { updated: true, reviewed, row: done.row, logInput: done.logInput };
  });
  if (!out.updated) return out;
  let logs = {};
  try {
    logs = appendTaskCompletionLogs(db, out.row, out.logInput);
  } catch (err) {
    if (process.env.ATRIS_DEBUG) process.stderr.write(`accept log failed: ${String(err?.message ?? err).replace(/[\r\n]+/g, ' ')}\n`);
  }
  return { updated: true, reviewed: out.reviewed, logs };
}

function reapMissionBlockerTasks(db, { workspaceRoot: ws, missions = [], actor, rows = null, skipLogs = false } = {}) {
  const missionById = new Map((Array.isArray(missions) ? missions : [])
    .filter(mission => mission && mission.id)
    .map(mission => [String(mission.id), mission]));
  const source = Array.isArray(rows) ? rows : listTasks(db, { workspaceRoot: ws || null, limit: null });
  const candidates = source
    .filter(row => OPEN_TASK_STATUSES.has(row.status))
    .filter(row => row.tag === 'mission-blocker')
    .filter(row => row.metadata && row.metadata.mission_id && row.metadata.mission_blocker_class)
    .map(row => ({ row, mission: missionById.get(String(row.metadata.mission_id)) }))
    .filter(({ mission }) => mission && TERMINAL_MISSION_STATUSES.has(String(mission.status || '').toLowerCase()));
  const closed = [];
  for (const { row, mission } of candidates) {
    const missionStatus = String(mission.status).toLowerCase();
    const reason = `mission ${mission.id} is ${missionStatus}`;
    const result = archiveTask(db, {
      id: row.id,
      actor,
      reason,
      skipLogs,
    });
    if (!result.archived) continue;
    closed.push({
      task_id: row.id,
      title: row.title,
      previous_status: row.status,
      mission_id: mission.id,
      mission_status: missionStatus,
      blocker_class: row.metadata.mission_blocker_class,
      reason,
    });
  }
  return { closed, count: closed.length };
}

// Distinct terminal status for housekeeping sweeps (duplicate loop-ticks,
// off-roadmap backlog resets, synthetic-test cleanup). Never conflate this
// with `failed`, 'failed' means the work itself did not succeed, 'archived'
// means the work was swept off the board for reasons unrelated to whether it
// succeeded. Reward/RSI signal readers must treat the two differently.
// `fromFailed: true` is an explicit opt-in for sanctioned historical cleanup
// (e.g. the 109 duplicate "Loop tick:" orphans fail-closed before 'archived'
// existed, cluster 1 of failed-tasks-analysis-2026-07-03). It permits the
// failed→archived transition and records the prior status in
// metadata.archived_from. Individual archive commands never archive 'done'
// rows. The clear-done sweep opts in through fromDone after selecting only the
// same 'done' rows counted by `atris status`.
function archiveTask(db, { id, actor, reason, fromFailed = false, fromDone = false, skipLogs = false } = {}) {
  if (!id) throw new Error('id required');
  const reasonText = String(reason || '').trim();
  if (!reasonText) throw new Error('reason required');
  const row = getTask(db, id);
  if (!row) return { archived: false, reason: 'not_found' };
  const allowedStatuses = ['open', 'claimed', 'review'];
  if (fromFailed) allowedStatuses.push('failed');
  if (fromDone) allowedStatuses.push('done');
  if (!allowedStatuses.includes(row.status)) {
    return { archived: false, reason: `already_${row.status}` };
  }
  const now = Date.now();
  const metadata = row.metadata && typeof row.metadata === 'object' ? { ...row.metadata } : {};
  metadata.archived_reason = reasonText;
  metadata.archived_at = new Date(now).toISOString();
  metadata.archived_by = actor || process.env.ATRIS_AGENT_ID || process.env.USER || null;
  metadata.approval_status = 'archived';
  if (row.status === 'failed' || row.status === 'done') metadata.archived_from = row.status;
  const terminalAt = row.status === 'done' && row.done_at ? row.done_at : now;
  const statusPlaceholders = allowedStatuses.map(() => '?').join(', ');
  const result = withBusyRetry(() => db.prepare(`
    UPDATE tasks
       SET status = 'archived',
           done_at = ?,
           updated_at = ?,
           metadata = ?
     WHERE id = ?
       AND status IN (${statusPlaceholders})
  `).run(terminalAt, now, JSON.stringify(metadata), id, ...allowedStatuses));
  if (result.changes !== 1) return { archived: false, reason: 'stale_task_state' };
  const updated = getTask(db, id);
  const event = appendTaskEvent(db, {
    taskId: id,
    workspaceRoot: updated.workspace_root,
    actor: metadata.archived_by,
    eventType: 'archived',
    payload: {
      reason: reasonText,
      ...(['failed', 'done'].includes(row.status) ? { previous_status: row.status } : {}),
    },
  });
  const logs = skipLogs ? null : appendTaskCompletionLogs(db, updated, {
    status: 'archived',
    actor: metadata.archived_by,
    action: 'archived',
    proof: reasonText,
  });
  return { archived: true, event, row: updated, logs };
}

// A person confirms that a job nobody finished did not need doing. The job is
// archived the way `task archive` does it, and the call is written down as its
// own event so the rating can stop counting the drop against the member. A job
// that is already archived keeps its status; only the note is added.
function archiveNotNeeded(db, { id, actor, reason, fromFailed = false } = {}) {
  if (!id) throw new Error('id required');
  const reasonText = String(reason || '').trim();
  if (!reasonText) throw new Error('reason required');
  const row = getTask(db, id);
  if (!row) return { archived: false, recorded: false, reason: 'not_found' };
  let archived = null;
  if (row.status !== 'archived') {
    archived = archiveTask(db, { id, actor, reason: reasonText, fromFailed });
    if (!archived.archived) return { archived: false, recorded: false, reason: archived.reason };
  }
  const event = appendTaskEvent(db, {
    taskId: id,
    workspaceRoot: row.workspace_root,
    actor: actor || process.env.ATRIS_AGENT_ID || process.env.USER || null,
    eventType: 'not_needed',
    payload: { reason: reasonText, previous_status: row.status },
  });
  return { archived: Boolean(archived), recorded: true, event, row: archived ? archived.row : row };
}

// Marks metadata written by the 2026-06-10 "first-principles backlog reset"
// (see atris/logs/2026/2026-06-10.md), a bulk pass that closed off-roadmap
// tasks, including certified/proof-backed done work, by writing status
// 'failed' because no distinct 'archived' status existed yet. This
// identifies exactly those rows so relabelArchivedTasks() can fix the label
// without touching any task that failed for a real reason.
function isJune10BacklogResetMarker(metadata) {
  const m = metadata && typeof metadata === 'object' ? metadata : {};
  if (!m.archived_at) return false;
  return /first-principles backlog reset 2026-06-10/i.test(String(m.archive_reason || ''));
}

// One-time migration (OBL-1622): relabel the June-10 mislabeled rows from
// 'failed' to 'archived'. Dry-run only counts/samples; --apply performs the
// same status write path as archiveTask() (direct projection UPDATE +
// appendTaskEvent), never a raw projection-JSON edit.
function relabelArchivedTasks(db, { workspaceRoot: ws, apply = false, actor, limit = 5000 } = {}) {
  const candidates = listTasks(db, { workspaceRoot: ws || null, status: 'failed', limit })
    .filter(row => isJune10BacklogResetMarker(row.metadata));
  const sample = candidates.slice(0, 10).map(row => ({ id: row.id, title: row.title }));
  if (!apply) {
    return { applied: false, count: candidates.length, sample };
  }
  const now = Date.now();
  const actorText = actor || process.env.ATRIS_AGENT_ID || process.env.USER || null;
  const relabeledIds = [];
  for (const row of candidates) {
    const metadata = row.metadata && typeof row.metadata === 'object' ? { ...row.metadata } : {};
    metadata.relabeled_from_status = 'failed';
    metadata.relabeled_at = new Date(now).toISOString();
    metadata.relabeled_by = actorText;
    metadata.relabel_reason = 'obl_1622_june_10_backlog_reset_relabel';
    const result = withBusyRetry(() => db.prepare(`
      UPDATE tasks
         SET status = 'archived',
             updated_at = ?,
             metadata = ?
       WHERE id = ?
         AND status = 'failed'
    `).run(now, JSON.stringify(metadata), row.id));
    if (result.changes === 1) {
      appendTaskEvent(db, {
        taskId: row.id,
        workspaceRoot: row.workspace_root,
        actor: actorText,
        eventType: 'relabeled_archived',
        payload: { previous_status: 'failed', reason: 'obl_1622_june_10_backlog_reset_relabel' },
      });
      relabeledIds.push(row.id);
    }
  }
  return { applied: true, count: relabeledIds.length, ids: relabeledIds, sample };
}

function cleanLandingText(value) {
  const text = String(value || '').replace(/\s+/g, ' ').trim();
  return text || null;
}

// Record who delivered this pass and answer whether certification is allowed: at least one
// recorded pass actor must be someone who never built the job. `authors` is everyone on file as
// having built it (authorsOfTask), and it is cumulative: sending the job back, letting the claim go
// or reopening it never takes a past builder out of it. `handIn` says the call is a builder's own
// hand-in (the job was open or claimed) and not a review pass (the job was in review); only the
// store, which knows the job's status at the moment of the call, can tell them apart.
//
// built_by names a builder and nobody else: whoever handed the work in, else whoever holds the
// claim, else the first author on file. A review pass never stamps its own actor, because the
// reviewer did not build the job, and a machine's name (reserved) is never stamped by a hand-in
// either, because it records passes and checks, not builds.
function recordReviewPassActor(metadata, claimedBy, rawActor, { authors = [], handIn = false } = {}) {
  const normalize = reviewIntegrity.normalizeActor;
  const actorNorm = normalize(rawActor || process.env.ATRIS_AGENT_ID || process.env.USER || '');
  const claimant = normalize(claimedBy || '');
  const handedInBy = handIn && actorNorm && !reviewIntegrity.isReservedActor(actorNorm) ? actorNorm : '';
  const built = new Set();
  for (const author of authors) {
    const name = normalize(author);
    if (name) built.add(name);
  }
  if (claimant) built.add(claimant);
  if (handedInBy) built.add(handedInBy);
  if (!metadata.built_by) {
    const stamp = handedInBy || claimant || [...built][0] || '';
    if (stamp) metadata.built_by = stamp;
  }
  const stamped = normalize(metadata.built_by);
  if (stamped) built.add(stamped);
  const actors = Array.isArray(metadata.agent_review_actors) ? [...metadata.agent_review_actors] : [];
  if (actorNorm && !actors.includes(actorNorm)) actors.push(actorNorm);
  metadata.agent_review_actors = actors;
  // With nobody on record as a builder, independence cannot be proven from one name: it takes two.
  const independent = built.size
    ? (actors.find((a) => a && !built.has(a)) || null)
    : (actors.length >= 2 ? actors[1] : null);
  return { builder: stamped || claimant || null, independent };
}

// Everyone who ever built the job, from the whole history the store holds: the stamp, the claimant,
// every claim on file and every hand-in (see reviewIntegrity.taskAuthors). A Set of normalized
// names, empty for a row that is not there.
function taskAuthorship(db, row) {
  if (!row || typeof row !== 'object') return {};
  const events = row.id
    ? db.prepare("SELECT event_type, actor, payload FROM task_events WHERE task_id = ? AND event_type IN ('claimed', 'proof_ready') ORDER BY version")
      .all(row.id)
      .map((event) => ({ event_type: event.event_type, actor: event.actor, payload: safeJSON(event.payload) }))
    : [];
  return { metadata: row.metadata, claimed_by: row.claimed_by, events };
}

function authorsOfTask(db, row) {
  return reviewIntegrity.taskAuthors(taskAuthorship(db, row));
}

function isAuthorOfTask(db, row, actor) {
  return reviewIntegrity.isTaskAuthor(taskAuthorship(db, row), actor);
}

// A merge the caller confirmed. The commit id is required; the other fields
// are kept only when they look right.
function cleanMergeRecord(merge) {
  if (!merge || typeof merge !== 'object') return null;
  const commit = String(merge.merge_commit || '').trim();
  if (!/^[0-9a-f]{7,64}$/i.test(commit)) return null;
  const record = { merge_commit: commit.toLowerCase() };
  const number = Number(merge.number);
  if (Number.isInteger(number) && number > 0) record.number = number;
  const url = String(merge.url || '').trim();
  if (/^https?:\/\//i.test(url)) record.url = url;
  const mergedAt = String(merge.merged_at || '').trim();
  if (mergedAt && Number.isFinite(Date.parse(mergedAt))) record.merged_at = mergedAt;
  // Who merged it, as GitHub names them: a login or a bot name, one word.
  const mergedBy = String(merge.merged_by || '').trim();
  if (/^[A-Za-z0-9][A-Za-z0-9_.\-\[\]/]{0,63}$/.test(mergedBy)) record.merged_by = mergedBy;
  return record;
}

// A pull request opened for a person to land. It names the PR and nothing
// more: with no merge commit the rating still sees the job as waiting.
function cleanOpenPullRequest(pr) {
  if (!pr || typeof pr !== 'object' || pr.merge_commit || pr.merged_at) return null;
  const record = { state: 'open' };
  const number = Number(pr.number);
  if (Number.isInteger(number) && number > 0) record.number = number;
  const url = String(pr.url || '').trim();
  if (/^https?:\/\//i.test(url)) record.url = url;
  return record.number || record.url ? record : null;
}

// The names a hand-in gives for the others who built the work with its actor: a list of names, each
// written the one way names are compared, with the actor's own name, a machine's name (they record
// passes and checks, never builds), blanks, repeats and anything that is not a name left out. Not a
// list means no names: a string is not split.
function cleanBuiltWith(builtWith, handedInBy) {
  const names = [];
  for (const value of Array.isArray(builtWith) ? builtWith : []) {
    if (typeof value !== 'string') continue;
    const name = reviewIntegrity.normalizeActor(value);
    if (name && name !== handedInBy && !reviewIntegrity.isReservedActor(name) && !names.includes(name)) names.push(name);
  }
  return names;
}

// Why a job cannot be handed in or given a pass: it is not there, or it has left the board. Null when it can.
function readyRefusal(row) {
  if (!row) return { ready: false, reason: 'not_found' };
  if (!['open', 'claimed', 'review'].includes(row.status)) return { ready: false, reason: `already_${row.status}` };
  return null;
}

// How many times a person has sent the job back. A job sent back and handed in again is in the same state with the
// same holder, so this is what tells it from the job a caller looked at before the send-back.
function sentBackCount(row) {
  const count = Number(row && row.metadata && row.metadata.human_revision_count || 0);
  return Number.isFinite(count) ? count : 0;
}

// A hand-in (the job was open or claimed) or a review pass (it was in review), written as one transaction with its
// history entry. A call that has to wait for the write lock waits while the world goes on: a person sends the job
// back, its builder hands it in again, another pass lands. So the look taken before the lock only turns away a job
// that is plainly not ready-able without a wait, and notes the claim the caller saw. It is never what is written.
// Once the lock is held the job and everyone on record as having built it are read again, and every decision is made
// from those reads: hand-in or pass, a new attempt or not, the pass count, who is independent, and which pull request
// and commit stay on the job. A job that is not the one the caller saw is refused: its status, its holder, the time
// of its claim and the number of times a person sent it back must all be the same. So a call made as a pass is never
// turned into a hand-in by the wait, nor a hand-in into a pass, and a pass that looked at work a person has since
// sent back for changes is not counted on the work that came after. Only the git head is read before the lock,
// because a slow git must not hold it.
function readyTask(db, { id, actor, proof, lesson, nextTask, landing = {}, merge = null, resultTrace, submittedFiles, result: resultSentence, reason, workRoot, submittedFrom, checked, builtWith, expectedTask, approval }) {
  const { submittedCheckout } = require('./task-receipt');
  if (!id) throw new Error('id required');
  const text = String(proof || '').trim();
  if (!text) throw new Error('proof required');
  const seen = getTask(db, id);
  const turnedAway = readyRefusal(seen);
  if (turnedAway) return turnedAway;
  // A worker can hand in from a linked checkout without passing --work-root.
  // Resolve the branch and commit in the same checkout. A subsequent review
  // from the main folder must never overwrite the submitted revision.
  const builderReady = actor && !reviewIntegrity.isReservedActor(actor)
    && (actor === seen.claimed_by || (seen.status === 'open' && !seen.claimed_by));
  // The CLI identifies the submitting folder even if the person handing
  // in the work differs from the person who claimed the task.
  const submitting = seen.status !== 'review' && (workRoot || submittedFrom || builderReady);
  const checkout = workRoot || submittedFrom || seen.workspace_root;
  const different = checkout && seen.workspace_root && path.resolve(checkout) !== path.resolve(seen.workspace_root);
  const gitProject = seen.workspace_root && fs.existsSync(path.join(seen.workspace_root, '.git'));
  // Before the first commit a local check can go to a person. It cannot
  // stand in for a named copy, a known revision or a pull request.
  const allowInitial = gitProject && !different && !workRoot && !merge && !seen.metadata?.start_commit
    && submittedFrom && checked?.command && !checked.head;
  const revision = submitting ? submittedCheckout(checkout, true, { allowInitial }) : null;
  // A review can legitimately use another clean checkout of the same
  // commit. Its proof cannot replace the worker's with a pass on main.
  const reviewing = seen.status === 'review' && checked && seen.metadata?.work_commit;
  const reviewRepo = reviewing && submittedCheckout(seen.workspace_root, false);
  // Remote task records can have a repository URL but no local build.
  const localBuild = gitProject && (submittedFrom || seen.metadata?.start_commit);
  if (submitting && (workRoot || localBuild || (different && revision))) {
    const source = different ? submittedCheckout(seen.workspace_root, false) : revision;
    if (revision?.timedOut || source?.timedOut) {
      return { ready: false, reason: 'git timed out checking the checkout. retry or raise ATRIS_VERIFY_TIMEOUT_MS' };
    }
    if (!revision || !source || revision.common !== source.common) {
      return { ready: false, reason: 'cannot confirm the checkout for this job. run task ready from the project or name its copy with --work-root' };
    }
  }
  return inWriteTransaction(db, () => {
    const row = getTask(db, id);
    if (approval && !approval.current(row)) return { ready: false, reason: 'workspace_changed' };
    if (expectedTask && !sameReviewedTask(db, id, expectedTask)) return { ready: false, reason: 'task_changed' };
    const gone = readyRefusal(row);
    if (gone) return gone;
    if (row.status !== seen.status || row.claimed_by !== seen.claimed_by || row.claimed_at !== seen.claimed_at || sentBackCount(row) !== sentBackCount(seen)) {
      return { ready: false, reason: 'claim changed hands' };
    }
    if (row.status === 'claimed') claimFence(db, id, { handInBy: actor || '' });
    const now = Date.now();
    const metadata = row.metadata && typeof row.metadata === 'object' ? { ...row.metadata } : {};
    if (row.status === 'review' && checked && metadata.work_commit) {
      if (!reviewRepo?.common || checked.common !== reviewRepo.common || checked.head !== metadata.work_commit || checked.dirty) {
        return { ready:false, reason:'review the submitted commit in a clean checkout. use --work-root to name the copy you checked' };
      }
      // Replace local-only evidence only after a supported check ran on
      // the clean submitted commit. A different checkout, dirty hand-in
      // or unsupported follow-up cannot clear a previous hold.
      if (metadata.work_check_unbound === 'unsupported' && !metadata.work_dirty
        && checked.dirty === false && checked.command
        && require('./auto-accept-certified').isAutoCertifyVerifyCommandAllowed(checked.command)
        && !require('./accept-verify-gate').nonFalsifyingIssue(checked.command)) {
        metadata.verify = checked.command;
        delete metadata.work_check_unbound;
      }
    }
    delete metadata.lease;
    // A job in review is getting a review pass; an open or claimed one is getting its builder's hand-in.
    const handIn = row.status !== 'review';
    // A hand-in may also name the others who built the work with its actor: a flight that ran for a
    // member hands in under the member's name, and the engines that actually built it are named here.
    // Only a hand-in names builders, a review pass names none.
    const handedInBy = handIn ? reviewIntegrity.normalizeActor(actor || process.env.ATRIS_AGENT_ID || process.env.USER || '') : '';
    const builtWithNames = handIn ? cleanBuiltWith(builtWith, handedInBy) : [];
    // Work handed in on a job nobody holds is a new attempt: the last attempt's pull request link and
    // merge commit are not this one's, so a hand-in that names no pull request carries none forward.
    if (row.status === 'open' || (row.status === 'claimed' && !row.claimed_by)) {
      for (const key of NEW_ATTEMPT_KEYS) delete metadata[key];
    }
    const reviewPassCount = Number(metadata.agent_review_pass_count || 0) + 1;
    metadata.approval_status = 'pending';
    metadata.agent_review_pass_count = reviewPassCount;
    metadata.agent_reviewed_at = new Date(now).toISOString();
    metadata.agent_reviewed_by = actor || process.env.ATRIS_AGENT_ID || process.env.USER || null;
    metadata.latest_agent_proof = text;
    // Store the command with its receipt in this hand-in. A later revision
    // must never inherit a second write from the previous submission.
    const verifiedCommand = checked?.handInReceipt && checked.command;
    if (verifiedCommand) {
      metadata.verify = verifiedCommand;
      if (verifiedCommand.toLowerCase() !== 'git diff --check') {
        delete metadata.verification_status;
        delete metadata.verification_degraded_reason;
      }
    }
    if (checked?.handInReceipt) metadata.hand_in_receipt = checked.handInReceipt;
    else delete metadata.hand_in_receipt;
    metadata.latest_agent_lesson = String(lesson || '').trim() || null;
    metadata.latest_agent_next_task = String(nextTask || '').trim() || null;
    const resultText = cleanLandingText(resultSentence);
    if (resultText) metadata.result = resultText;
    const reasonText = cleanLandingText(reason);
    if (reasonText) metadata.result_reason = reasonText;
    const landingInput = landing && typeof landing === 'object' ? landing : {};
    for (const key of ['happened', 'checked', 'tested', 'decision']) {
      const cleaned = cleanLandingText(landingInput[key]);
      if (cleaned) metadata[`landing_${key}`] = cleaned;
    }
    const mergeRecord = cleanMergeRecord(merge);
    if (mergeRecord) metadata.merge_commit = mergeRecord.merge_commit;
    const openPullRequest = mergeRecord ? null : cleanOpenPullRequest(merge);
    // The row keeps the newest word on its pull request, so a reader that sees only
    // the row (auto-accept, a compact list) can tell a job waiting on a person from
    // one that landed. A review pass that names no pull request leaves it as it was.
    if (mergeRecord) metadata.pull_request = { state: 'merged', ...mergeRecord };
    else if (openPullRequest) metadata.pull_request = openPullRequest;
    if (handIn && revision) {
      metadata.work_commit = revision.head;
      metadata.work_branch = revision.branch;
      metadata.work_dirty = revision.dirty;
      if (checked && (checked.head !== revision.head || checked.branch !== revision.branch
        || checked.common !== revision.common || checked.top !== revision.top)) {
        metadata.work_check_unbound = checked.unsupported ? 'unsupported' : true;
      } else delete metadata.work_check_unbound;
      if (workRoot || different) metadata.work_root = path.resolve(checkout);
      else delete metadata.work_root;
    }
    const passRecord = recordReviewPassActor(metadata, row.claimed_by, actor, { authors: new Set([...authorsOfTask(db, row), ...builtWithNames]), handIn });
    if (reviewPassCount >= AGENT_CERTIFICATION_REVIEW_PASSES && passRecord.independent) {
      metadata.agent_certified = true;
      metadata.agent_certified_at = new Date(now).toISOString();
      metadata.agent_certified_by = actor || process.env.ATRIS_AGENT_ID || process.env.USER || null;
      metadata.agent_certification_policy = `${AGENT_CERTIFICATION_REVIEW_PASSES}_agent_review_passes`;
      metadata.independent_review_by = passRecord.independent;
    }
    const payload = {
      proof: text,
      lesson: metadata.latest_agent_lesson,
      next_task: metadata.latest_agent_next_task,
      approval_status: 'pending',
      review_pass_count: reviewPassCount,
      agent_certified: metadata.agent_certified === true,
      agent_certification_policy: metadata.agent_certification_policy || null,
      result: metadata.result || null,
    };
    if (submittedFiles && submittedFiles !== resultTrace?.files) payload.submitted_files = submittedFiles;
    if (resultTrace && typeof resultTrace === 'object') {
      payload.result_trace = resultTrace;
      payload.result_packet = `TASK_RESULT_TRACE ${JSON.stringify(resultTrace)}`;
    }
    payload.landing = {
      happened: metadata.landing_happened || null,
      checked: metadata.landing_checked || null,
      tested: metadata.landing_tested || null,
      decision: metadata.landing_decision || null,
    };
    if (mergeRecord) {
      payload.landing.merge_commit = mergeRecord.merge_commit;
      payload.pull_request = { state: 'merged', ...mergeRecord };
      // Landed by the flight with no person in the loop.
      if (merge.self_landed === true) payload.self_landed = true;
    } else if (openPullRequest) {
      payload.pull_request = openPullRequest;
    }
    // The hand-in is written down as one, so the job's history says who built it for good, whatever
    // happens to the row after (a send-back, a let-go claim, a reopen). A review pass leaves no such
    // mark, and neither does a machine's name: it records passes and checks, never builds.
    if (handIn) {
      if (handedInBy && !reviewIntegrity.isReservedActor(handedInBy)) payload.handed_in_by = handedInBy;
      if (builtWithNames.length) payload.built_with = builtWithNames;
    }
    // The row and its entry are one write, so the entry is in the store the moment the job shows as handed in, with
    // the engines that built it. Saved one after the other, a stop between the two lost those names for good, and a
    // look landing in the gap could count one of the engines as an independent check. The guard in the statement
    // holds the write to the row that was read: a row that changed since is refused.
    const result = withBusyRetry(() => db.prepare(`
      UPDATE tasks
         SET status = 'review',
             done_at = NULL,
             updated_at = ?,
             metadata = ?
       WHERE id = ?
         AND status = ? AND claimed_by IS ? AND claimed_at IS ?
    `).run(now, JSON.stringify(metadata), id, row.status, row.claimed_by, row.claimed_at));
    if (result.changes !== 1) return { ready: false, reason: 'claim changed hands' };
    const updated = getTask(db, id);
    const event = appendTaskEvent(db, {
      taskId: id,
      workspaceRoot: updated.workspace_root,
      actor: actor || null,
      eventType: 'proof_ready',
      payload,
    });
    return { ready: true, event, row: updated };
  });
}

// A held job: done and handed in (status review), still under its builder's name, with the
// pull request it opened still open and waiting for a person to land it. The row names that
// pull request by number, by link, or both. Null for any other row.
function heldPullRequestOf(row) {
  if (!row || row.status !== 'review' || !row.claimed_by) return null;
  const metadata = row.metadata && typeof row.metadata === 'object' ? row.metadata : null;
  const pullRequest = metadata && metadata.pull_request;
  if (!pullRequest || typeof pullRequest !== 'object' || pullRequest.merge_commit || pullRequest.merged_at) return null;
  if (String(pullRequest.state || '').toLowerCase() !== 'open') return null;
  const number = Number(pullRequest.number);
  const url = String(pullRequest.url || '').trim();
  const held = {
    number: Number.isInteger(number) && number > 0 ? number : null,
    url: /^https?:\/\//i.test(url) ? url : null,
  };
  return held.number || held.url ? held : null;
}

// Which pull request a caller means: the repository as owner/name (any case) and the number (a
// whole number, or digits). Anything else is a caller's mistake, not a pull request.
function pullRequestIdentity(pullRequest) {
  const repo = String((pullRequest && pullRequest.repo) || '').trim().toLowerCase();
  const raw = pullRequest && pullRequest.number;
  const number = typeof raw === 'number' || (typeof raw === 'string' && /^\d+$/.test(raw.trim())) ? Number(raw) : NaN;
  if (!/^[^/\s]+\/[^/\s]+$/.test(repo) || !Number.isSafeInteger(number) || number <= 0) {
    throw new Error('pullRequest required: the repository as owner/name and the pull request number');
  }
  return { repo, number };
}

// One pull request, one landing. Whether some other job has this pull request, as { id, how }, or
// null when none does:
//   landed  a job already landed with it: its row says the pull request merged (in any status, so a
//           job accepted or archived since still counts), or its history does (a hand-in or a landing
//           that recorded the merge, which a reopen no longer shows on the row). This counts for every
//           job, `exceptId` included: a job cannot land with one pull request twice.
//   live    a job still on the board (open, claimed or in review) names it on its row, however the
//           link is decorated, in whatever state the link says. `exceptId` is the job asking.
// The search spans every workspace, because a pull request is one thing on GitHub whichever folder
// the job came from. A row that names only a number names no repository, so it is not matched.
// What is compared is what each link names (repository and number, read the one way every link is
// read), never how its text is spelled: the candidates are every job and every hand-in or landing
// mark that records a pull request at all, and each link is parsed before it is compared. Looking
// for the text `/pull/4707` would miss the same pull request written `/pull/0004707`.
function pullRequestTakenBy(db, { repo, number, exceptId = null } = {}) {
  const wanted = pullRequestIdentity({ repo, number });
  const isWanted = (link) => {
    const named = pullRequestOfLink(link);
    return Boolean(named) && named.repo === wanted.repo && named.number === wanted.number;
  };
  const merged = (record) => Boolean(record) && typeof record === 'object'
    && (String(record.state || '').toLowerCase() === 'merged' || Boolean(record.merge_commit) || Boolean(record.merged_at));
  // Broad on purpose: whatever records a pull request, read by SQLite as JSON (so escapes and
  // spacing do not matter), then read exactly below. Rows that are not JSON record nothing.
  const recordsPullRequest = (column) => `CASE WHEN json_valid(${column}) THEN json_type(${column}, '$.pull_request') END = 'object'`;
  let live = null;
  const rows = db.prepare(`SELECT id, status, metadata FROM tasks WHERE ${recordsPullRequest('metadata')} ORDER BY created_at, id`).all();
  for (const row of rows) {
    const metadata = safeJSON(row.metadata);
    const record = metadata && typeof metadata === 'object' ? metadata.pull_request : null;
    if (!record || typeof record !== 'object' || !isWanted(record.url)) continue;
    if (merged(record)) return { id: row.id, how: 'landed' };
    if (!live && row.id !== exceptId && OPEN_TASK_STATUSES.has(row.status)) live = { id: row.id, how: 'live' };
  }
  const events = db.prepare(`SELECT task_id, payload FROM task_events WHERE event_type IN ('proof_ready', 'completed') AND ${recordsPullRequest('payload')} ORDER BY created_at, version`).all();
  for (const event of events) {
    const payload = safeJSON(event.payload);
    const record = payload && typeof payload === 'object' ? payload.pull_request : null;
    if (record && typeof record === 'object' && isWanted(record.url) && merged(record)) return { id: event.task_id, how: 'landed' };
  }
  return live;
}

// The two writers below settle a held job from what GitHub said. Each takes `expected`, what the
// caller read before it asked GitHub (when the row last changed, who holds it, which pull request
// it names), and writes only if the row is still exactly that: GitHub answers slowly, and a job
// someone archived, accepted or re-sent with a new pull request in the meantime is not the one
// that was asked about. The check and the write share one transaction, so nothing slips between.
function heldRowToSettle(db, { id, ws, expected }) {
  const row = getTask(db, id);
  if (!row) return { reason: 'not_found' };
  if (!rowInWorkspace(row, ws)) return { reason: 'not_in_workspace' };
  if (row.status !== 'review') return { reason: `already_${row.status}` };
  const held = heldPullRequestOf(row);
  if (!held) return { reason: 'not_held' };
  const sameUpdate = Number(expected.updatedAt) === Number(row.updated_at);
  const sameHolder = (expected.claimedBy ?? null) === row.claimed_by;
  const samePullRequest = (expected.pullRequestUrl ?? null) === held.url;
  if (!sameUpdate || !sameHolder || !samePullRequest) return { reason: 'stale_task_state' };
  return { row, held };
}

function requireSettleArguments({ id, actor, ws, expected, pullRequest }) {
  if (!id) throw new Error('id required');
  if (!actor) throw new Error('actor required');
  if (!ws) throw new Error('workspaceRoot required');
  if (!expected || typeof expected !== 'object') {
    throw new Error('expected required: what the caller read about the job before it asked GitHub');
  }
  return pullRequestIdentity(pullRequest);
}

// What a settle that stopped because another job has the pull request tells its caller.
const takenDetail = (taken) => ({ taken_by: taken.id, taken_how: taken.how });

// Inside one transaction: check the row, check that no other job has the pull request (the same
// look the caller made before it asked GitHub, made again where nothing can slip in after it), then
// let the caller write. Rolls back on any error.
function settleHeldJob(db, { id, ws, expected, pullRequest }, write) {
  withBusyRetry(() => db.exec('BEGIN IMMEDIATE'));
  try {
    const found = heldRowToSettle(db, { id, ws, expected });
    let out;
    if (!found.row) {
      out = { refused: found.reason };
    } else {
      const taken = pullRequestTakenBy(db, { ...pullRequest, exceptId: id });
      out = taken ? { refused: 'pull_request_taken', taken } : write(found);
    }
    db.exec('COMMIT');
    return out;
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch { /* the transaction is already gone */ }
    throw err;
  }
}

// A person merged the held job's pull request. Record the merge the way any landed merge is
// recorded (merge commit, pull request merged, merged at, who merged it) and close the job as
// done with the action "merged", which the rating reads as landed by whoever held the claim.
// A person's merge is the acceptance, so this is not a review pass: it adds no pass, certifies
// nothing and stamps no accepted mark, and the review record stays exactly as the builder left it.
// The event carries landed_at, the time of the merge, which the rating dates the landing by.
// `pullRequest` ({ repo, number }) is the pull request GitHub answered for. One pull request, one
// landing: if another job already landed with it, or another live job also points at it, nothing is
// written and the answer is { landed: false, reason: 'pull_request_taken', taken_by, taken_how }.
function landHeldMerge(db, { id, actor, workspaceRoot: ws, expected, pullRequest, merge, proof } = {}) {
  const identity = requireSettleArguments({ id, actor, ws, expected, pullRequest });
  const mergeRecord = cleanMergeRecord(merge);
  // The landing is dated when the merge happened, so a merge with no usable time cannot be recorded.
  if (!mergeRecord || !mergeRecord.merged_at) return { landed: false, reason: 'invalid_merge_record' };
  const out = settleHeldJob(db, { id, ws, expected, pullRequest: identity }, ({ row }) => {
    const now = Math.max(Date.now(), Number(row.updated_at || 0) + 1);
    const metadata = { ...row.metadata };
    delete metadata.lease;
    metadata.merge_commit = mergeRecord.merge_commit;
    metadata.pull_request = { state: 'merged', ...mergeRecord };
    const changed = db.prepare(`
      UPDATE tasks
         SET status = 'done', done_at = ?, updated_at = ?, metadata = ?
       WHERE id = ? AND status = 'review' AND claimed_by IS ? AND updated_at = ?
    `).run(now, now, JSON.stringify(metadata), id, row.claimed_by, row.updated_at);
    if (changed.changes !== 1) return { refused: 'stale_task_state' };
    const event = appendTaskEvent(db, {
      taskId: id,
      workspaceRoot: row.workspace_root,
      actor,
      eventType: 'completed',
      // landed_at is when the merge happened: the rating dates the landing by it, not by the day
      // this was written down, so sweeping an old merge in later does not make it count as new.
      payload: { status: 'done', action: 'merged', pull_request: metadata.pull_request, landed_at: mergeRecord.merged_at },
    });
    return { row: getTask(db, id), event };
  });
  if (out.refused) return { landed: false, reason: out.refused, ...(out.taken ? takenDetail(out.taken) : {}) };
  // The landing is on file. The journal line is a courtesy, and a failure to write it must not
  // undo or hide a landing that already counts.
  let logs = {};
  try {
    logs = appendTaskCompletionLogs(db, out.row, {
      status: 'done',
      actor,
      action: 'merged',
      proof: proof || `pull request ${mergeRecord.number || ''} was merged${mergeRecord.merged_by ? ` by ${mergeRecord.merged_by}` : ''}`.replace(/\s+/g, ' '),
    });
  } catch { logs = {}; }
  return { landed: true, row: out.row, event: out.event, logs };
}

// The held job's pull request was closed without merging, so the work did not land. Record the
// pull request as closed and let the claim go with the reason, which the rating counts as a
// miss for the builder (and a person can still mark the job not needed). The closed pull request
// stays on the row, so nothing mistakes the dead attempt's open one for the next attempt's. The
// dead attempt's review record is cleared, as a reopen clears it, so a pass the last builder
// earned never counts toward the next builder's certification. `pullRequest` ({ repo, number }) is
// the pull request GitHub answered for; if another job has it (see pullRequestTakenBy), nothing is
// written and the answer is { released: false, reason: 'pull_request_taken', taken_by, taken_how }.
function releaseClosedPullRequest(db, { id, actor, workspaceRoot: ws, expected, pullRequest, reason } = {}) {
  const identity = requireSettleArguments({ id, actor, ws, expected, pullRequest });
  const releaseReason = compactEpisodeText(reason, RELEASE_REASON_MAX);
  if (!releaseReason) throw new Error('reason required');
  const out = settleHeldJob(db, { id, ws, expected, pullRequest: identity }, ({ row, held }) => {
    const now = Math.max(Date.now(), Number(row.updated_at || 0) + 1);
    const closed = { state: 'closed', ...(held.number ? { number: held.number } : {}), ...(held.url ? { url: held.url } : {}) };
    const metadata = { ...row.metadata };
    delete metadata.lease;
    for (const key of ATTEMPT_RECORD_KEYS) delete metadata[key];
    metadata.pull_request = closed;
    const changed = db.prepare(`
      UPDATE tasks
         SET status = 'open', claimed_by = NULL, claimed_at = NULL, done_at = NULL, updated_at = ?, metadata = ?
       WHERE id = ? AND status = 'review' AND claimed_by IS ? AND updated_at = ?
    `).run(now, JSON.stringify(metadata), id, row.claimed_by, row.updated_at);
    if (changed.changes !== 1) return { refused: 'stale_task_state' };
    const event = appendTaskEvent(db, {
      taskId: id,
      workspaceRoot: row.workspace_root,
      actor,
      eventType: 'claim_released',
      payload: { released_by: actor, previous_claimed_by: row.claimed_by, reason: releaseReason, pull_request: closed },
    });
    return { row: getTask(db, id), event };
  });
  if (out.refused) return { released: false, reason: out.refused, ...(out.taken ? takenDetail(out.taken) : {}) };
  return { released: true, row: out.row, event: out.event };
}

// Read a job's metadata, change it, and write it back with the write lock held, so two writers that each
// read the whole JSON cannot drop each other's keys. The mutator gets a copy and changes it in place or
// returns a new object; returning false writes nothing. Keep the mutator fast and free of I/O: it runs
// inside BEGIN IMMEDIATE. touch: false leaves updated_at as it was.
// Returns null when the job does not exist, else { row, metadata, changed }.
function updateTaskMetadata(db, id, mutator, { touch = true, now = Date.now() } = {}) {
  if (!id) throw new Error('id required');
  if (typeof mutator !== 'function') throw new Error('mutator required');
  return inWriteTransaction(db, () => {
    const row = getTask(db, id);
    if (!row) return null;
    claimFence(db, id);
    const metadata = row.metadata && typeof row.metadata === 'object' ? { ...row.metadata } : {};
    const out = mutator(metadata, row);
    if (out === false) return { row, metadata, changed: false };
    const next = out && typeof out === 'object' ? out : metadata;
    const text = JSON.stringify(next);
    withBusyRetry(() => (touch
      ? db.prepare('UPDATE tasks SET metadata = ?, updated_at = ? WHERE id = ?').run(text, now, id)
      : db.prepare('UPDATE tasks SET metadata = ? WHERE id = ?').run(text, id)));
    return { row, metadata: next, changed: true };
  });
}

function setTaskResult(db, { id, actor, result }) {
  if (!id) throw new Error('id required');
  const text = cleanLandingText(result);
  if (!text) throw new Error('result required');
  const now = Date.now();
  const resultBy = actor || process.env.ATRIS_AGENT_ID || process.env.USER || null;
  // The metadata write and its event are one transaction, and the metadata is read under the lock.
  const out = inWriteTransaction(db, () => {
    const saved = updateTaskMetadata(db, id, (metadata) => {
      metadata.result = text;
      metadata.result_at = new Date(now).toISOString();
      metadata.result_by = resultBy;
    }, { now });
    if (!saved) return null;
    const row = getTask(db, id);
    const written = appendTaskEvent(db, {
      taskId: id,
      workspaceRoot: row.workspace_root,
      actor: resultBy,
      eventType: 'result_set',
      payload: { result: text },
    });
    return { latest: row, event: written };
  });
  if (!out) return { saved: false, reason: 'not_found' };
  const { latest, event } = out;
  return { saved: true, event, row: latest };
}

function reviseTask(db, { id, actor, note, allowDone = false }) {
  if (!id) throw new Error('id required');
  const text = String(note || '').trim();
  if (!text) throw new Error('note required');
  const row = getTask(db, id);
  if (!row) return { revised: false, reason: 'not_found' };
  const acceptedDone = allowDone
    && row.status === 'done'
    && row.metadata
    && row.metadata.approval_status === 'accepted';
  if (row.status !== 'review' && !acceptedDone) {
    return { revised: false, reason: `not_reviewable_${row.status}` };
  }
  const now = Date.now();
  const metadata = row.metadata && typeof row.metadata === 'object' ? { ...row.metadata } : {};
  const revisionCount = Number(metadata.human_revision_count || 0) + 1;
  for (const key of [
    ...SUBMISSION_RESULT_KEYS,
    'independent_review_by',
    'agent_review_pass_count',
    'agent_reviewed_at',
    'agent_reviewed_by',
    'latest_agent_proof',
    'hand_in_receipt',
    'latest_agent_lesson',
    'latest_agent_next_task',
    'agent_certified',
    'agent_certified_at',
    'agent_certified_by',
    'agent_certification_policy',
  ]) {
    delete metadata[key];
  }
  // Keep the builders on record while they fix the submission. An earlier
  // reviewer's name would let two hand-ins by the same builder certify it.
  if (Array.isArray(metadata.agent_review_actors)) {
    const authors = authorsOfTask(db, row);
    metadata.agent_review_actors = metadata.agent_review_actors.filter(actor =>
      authors.has(reviewIntegrity.normalizeActor(actor)));
  }
  metadata.approval_status = 'revise';
  // A merge landed the previous version only. An open request, on the
  // other hand, still has to land even if the next hand-in omits its URL.
  delete metadata.merge_commit;
  if (metadata.pull_request?.merge_commit || metadata.pull_request?.merged_at) delete metadata.pull_request;
  metadata.human_revision_count = revisionCount;
  metadata.human_revision_at = new Date(now).toISOString();
  metadata.human_revision_by = actor || process.env.ATRIS_AGENT_ID || process.env.USER || null;
  metadata.human_revision_note = text;
  if (acceptedDone) {
    for (const key of [
      'accepted_at',
      'accepted_by',
      'auto_accepted_at',
      'auto_accepted_by',
      'auto_accept_policy',
    ]) {
      delete metadata[key];
    }
  }
  const revisedStatus = row.claimed_by ? 'claimed' : 'open';
  const expectedStatus = acceptedDone ? 'done' : 'review';
  const result = withBusyRetry(() => db.prepare(`
    UPDATE tasks
       SET status = ?,
           done_at = NULL,
           updated_at = ?,
           metadata = ?
     WHERE id = ?
       AND status = ?
  `).run(revisedStatus, now, JSON.stringify(metadata), id, expectedStatus));
  if (result.changes !== 1) return { revised: false, reason: 'not_updated' };
  const updated = getTask(db, id);
  const event = appendTaskEvent(db, {
    taskId: id,
    workspaceRoot: updated.workspace_root,
    actor: actor || null,
    eventType: 'revision_requested',
    payload: {
      note: text,
      approval_status: 'revise',
      revision_count: revisionCount,
      ...(acceptedDone ? { previous_status: row.status } : {}),
    },
  });
  const episode = taskEpisodeFromRevision(updated, event, event.payload, row.metadata);
  appendTaskEpisode(updated.workspace_root, episode);
  return { revised: true, event, row: updated, episode };
}

function cleanStageText(value) {
  return String(value || '').replace(/\s+/g, ' ').trim();
}

function normalizedTaskPart(value) {
  return cleanStageText(value).toLowerCase().replace(/\s+/g, '-');
}

function backlogTag(value) {
  const requested = cleanStageText(value) || 'capture';
  return TASK_PLAN_TAGS.has(normalizedTaskPart(requested)) ? 'capture' : requested;
}

function taskHasPlanSignal(row) {
  const metadata = row && row.metadata && typeof row.metadata === 'object' ? row.metadata : {};
  const tag = normalizedTaskPart(row && row.tag);
  const stage = normalizedTaskPart(metadata.stage);
  return TASK_PLAN_TAGS.has(tag)
    || TASK_PLAN_TAGS.has(stage)
    || Boolean(
      metadata.planned_at
      || metadata.stage_plan_recorded_at
      || metadata.verify
      || metadata.proof_needed
      || metadata.exit_condition
      || metadata.stage_goal
      || metadata.stage_owner
      || metadata.goal
      || metadata.loop
      || metadata.cron
      || metadata.next_run_at
    );
}

function clearPlanMetadata(metadata, { actor, reason, previousTag } = {}) {
  const next = metadata && typeof metadata === 'object' ? { ...metadata } : {};
  const clearedKeys = [];
  const taskGoal = cleanStageText(next.task_goal || next.goal_objective || next.objective || next.stage_goal);
  if (taskGoal && !next.task_goal) next.task_goal = taskGoal;
  for (const key of [
    'stage',
    'stage_goal',
    'stage_summary',
    'exit_condition',
    'verify',
    'proof_needed',
    'first_move',
    'next_button',
    'stage_updated_at',
    'stage_updated_by',
    'stage_owner',
    'stage_confidence',
    'goal_objective',
    'objective',
    'goal',
    'loop',
    'cron',
    'next_run_at',
    'planned_at',
    'planned_by',
    'stage_plan_recorded_at',
  ]) {
    if (next[key] !== undefined) {
      delete next[key];
      clearedKeys.push(key);
    }
  }
  const delegatedAssignment = Boolean(metadata.delegate_via || metadata.swarlo_channel || metadata.created_for_day);
  if (
    next.assigned_to
    && !delegatedAssignment
    && (next.assigned_to === metadata.stage_owner || next.assigned_to === metadata.planned_by)
  ) {
    delete next.assigned_to;
    clearedKeys.push('assigned_to');
  }
  next.backlogged_at = new Date().toISOString();
  next.backlogged_by = cleanStageText(actor) || null;
  next.backlog_reason = cleanStageText(reason) || 'clear_plan';
  if (previousTag) next.backlog_previous_tag = previousTag;
  return { metadata: next, clearedKeys };
}

function backlogTask(db, { id, actor, reason, tag = 'capture' }) {
  if (!id) throw new Error('id required');
  const row = getTask(db, id);
  if (!row) return { backlogged: false, reason: 'not_found' };
  if (row.status !== 'open') {
    return { backlogged: false, reason: `already_${row.status}`, claimed_by: row.claimed_by || null };
  }
  if (!taskHasPlanSignal(row)) return { backlogged: false, reason: 'not_planned' };

  const actorText = cleanStageText(actor) || null;
  const previousTag = row.tag || null;
  const nextTag = backlogTag(tag);
  const { metadata, clearedKeys } = clearPlanMetadata(row.metadata || {}, {
    actor: actorText,
    reason,
    previousTag: previousTag && normalizedTaskPart(previousTag) !== normalizedTaskPart(nextTag) ? previousTag : null,
  });
  const now = Math.max(Date.now(), Number(row.updated_at || 0) + 1);
  const result = withBusyRetry(() => db.prepare(`
    UPDATE tasks
       SET tag = ?,
           metadata = ?,
           updated_at = ?
     WHERE id = ?
       AND status = 'open'
       AND updated_at = ?
  `).run(nextTag, JSON.stringify(metadata), now, id, row.updated_at));
  if (result.changes !== 1) return { backlogged: false, reason: 'stale_task_state' };
  const updated = getTask(db, id);
  const event = appendTaskEvent(db, {
    taskId: id,
    workspaceRoot: updated.workspace_root,
    actor: actorText,
    eventType: 'task_backlogged',
    payload: {
      reason: cleanStageText(reason) || 'clear_plan',
      previous_tag: previousTag,
      tag: nextTag,
      cleared_keys: clearedKeys,
    },
  });
  return { backlogged: true, event, row: updated, cleared_keys: clearedKeys };
}

function clearPlanTasks(db, { workspaceRoot: ws, actor, reason, tag = 'capture', limit } = {}) {
  const rows = listTasks(db, { workspaceRoot: ws || null, status: 'open', limit }).filter(taskHasPlanSignal);
  const cleared = [];
  const skipped = [];
  for (const row of rows) {
    const result = backlogTask(db, {
      id: row.id,
      actor,
      reason: reason || 'clear_plan_bulk',
      tag,
    });
    if (result.backlogged) cleared.push(result.row);
    else skipped.push({ id: row.id, reason: result.reason });
  }
  return { cleared, skipped };
}

function stagePacketFromPayload(payload) {
  const data = payload && typeof payload === 'object' ? payload : {};
  const lines = [
    'TASK_STAGE_UPDATE',
    `stage: ${cleanStageText(data.stage)}`,
  ];
  if (data.confidence !== undefined && data.confidence !== null) lines.push(`confidence: ${data.confidence}`);
  if (data.summary) lines.push(`summary: ${data.summary}`);
  if (data.owner) lines.push(`owner: ${data.owner}`);
  if (data.goal) lines.push(`goal: ${data.goal}`);
  if (data.exit) lines.push(`exit: ${data.exit}`);
  if (data.proof_needed) lines.push(`proof_needed: ${data.proof_needed}`);
  if (data.first_move) lines.push(`first_move: ${data.first_move}`);
  if (data.next_button) lines.push(`next_button: ${data.next_button}`);
  if (data.plan_trace && typeof data.plan_trace === 'object') {
    lines.push(`TASK_PLAN_TRACE ${JSON.stringify(data.plan_trace)}`);
  }
  return lines.filter(Boolean).join('\n');
}

function backlogPacketFromPayload(payload) {
  const data = payload && typeof payload === 'object' ? payload : {};
  const lines = [
    'TASK_BACKLOG_UPDATE',
    `reason: ${cleanStageText(data.reason || 'clear_plan')}`,
  ];
  if (data.previous_tag) lines.push(`previous_tag: ${cleanStageText(data.previous_tag)}`);
  if (data.tag) lines.push(`tag: ${cleanStageText(data.tag)}`);
  if (Array.isArray(data.cleared_keys) && data.cleared_keys.length) lines.push(`cleared_keys: ${data.cleared_keys.join(', ')}`);
  return lines.filter(Boolean).join('\n');
}

// A `do` stage takes the claim (from open, or over a claimed job nobody holds), drops the last attempt's link and
// merge commit, writes the stage, and writes the history entries for them: a claimed entry when this call took the
// claim, then work_started. All of it is one transaction. Nobody sees the claim before its entry, a hand-in cannot
// land between the two and leave a claim with no entry (the rating would tie the landing to the claim before it),
// and an entry that cannot be saved takes the claim and the stage back with it. The job is read inside the
// transaction too, so what `do` decides on is still true when it writes. The plan stage claims nothing and is not
// wrapped.
function stageTask(db, options) {
  if (cleanStageText(options && options.stage).toLowerCase() !== 'do') return stageTaskSteps(db, options);
  return inWriteTransaction(db, () => stageTaskSteps(db, options));
}

function stageTaskSteps(db, {
  id,
  actor,
  stage,
  goal,
  summary,
  owner,
  ownerExplicit = false,
  exit,
  proofNeeded,
  firstMove,
  nextButton,
  confidence,
  planTrace,
}) {
  if (!id) throw new Error('id required');
  const targetStage = cleanStageText(stage).toLowerCase();
  if (!['plan', 'do'].includes(targetStage)) throw new Error('stage must be plan|do');
  const row = getTask(db, id);
  if (!row) return { staged: false, reason: 'not_found' };
  if (['done', 'failed'].includes(row.status)) return { staged: false, reason: `already_${row.status}` };
  if (row.status === 'review') return { staged: false, reason: 'not_reviewable_use_revise' };

  const requestedOwner = cleanStageText(owner);
  const requestedGoal = cleanStageText(goal);
  const requestedProof = cleanStageText(proofNeeded);
  const requestedExit = cleanStageText(exit);
  const actorText = cleanStageText(actor);
  let metadata = row.metadata && typeof row.metadata === 'object' ? { ...row.metadata } : {};
  let stageOwner = requestedOwner || actorText || cleanStageText(row.claimed_by) || null;
  let goalText = requestedGoal || cleanStageText(metadata.task_goal || metadata.goal_objective || metadata.objective || metadata.stage_goal);
  let proofText = requestedProof || cleanStageText(metadata.verify || metadata.proof_needed);
  let exitText = requestedExit || cleanStageText(metadata.exit_condition) || cleanStageText(explicitDoneLooksLike(metadata));

  function recordedDoPlan(currentRow, { claimedOwnerWins = false } = {}) {
    const currentMetadata = currentRow && currentRow.metadata && typeof currentRow.metadata === 'object'
      ? { ...currentRow.metadata }
      : {};
    const claimedOwner = cleanStageText(currentRow && currentRow.claimed_by);
    const planOwner = cleanStageText(currentMetadata.stage_owner || currentMetadata.assigned_to);
    const recordedOwner = claimedOwnerWins && claimedOwner ? claimedOwner : (claimedOwner || planOwner);
    const caller = actorText || requestedOwner || null;
    const recordedGoal = cleanStageText(currentMetadata.goal_objective || currentMetadata.objective || currentMetadata.stage_goal || currentMetadata.task_goal);
    const recordedProof = cleanStageText(currentMetadata.verify || currentMetadata.proof_needed);
    const recordedExit = cleanStageText(currentMetadata.exit_condition) || cleanStageText(explicitDoneLooksLike(currentMetadata));
    const planRecorded = cleanStageText(currentMetadata.planned_at)
      || cleanStageText(currentMetadata.stage) === 'plan'
      || cleanStageText(currentMetadata.stage_plan_recorded_at);
    if (!planRecorded) {
      return { ok: false, reason: requestedGoal || requestedProof || requestedExit ? 'plan_required' : 'goal_required' };
    }
    if (!recordedGoal) return { ok: false, reason: 'goal_required' };
    if (!recordedExit) return { ok: false, reason: 'exit_required' };
    if (!recordedProof) return { ok: false, reason: 'proof_needed_required' };
    if (requestedGoal && requestedGoal !== recordedGoal) return { ok: false, reason: 'plan_goal_mismatch' };
    if (requestedProof && requestedProof !== recordedProof) return { ok: false, reason: 'plan_proof_mismatch' };
    if (requestedExit && requestedExit !== recordedExit) return { ok: false, reason: 'plan_exit_mismatch' };
    if (claimedOwner && planOwner && claimedOwner !== planOwner && !claimedOwnerWins) {
      return { ok: false, reason: 'claimed_by_other', claimed_by: planOwner };
    }
    if (recordedOwner && caller && recordedOwner !== caller) {
      return { ok: false, reason: 'claimed_by_other', claimed_by: recordedOwner };
    }
    return {
      ok: true,
      metadata: currentMetadata,
      stageOwner: recordedOwner || requestedOwner || actorText || null,
      goalText: recordedGoal,
      proofText: recordedProof,
      exitText: recordedExit,
    };
  }

  if (targetStage === 'plan') {
    if (!goalText) return { staged: false, reason: 'goal_required' };
    if (!exitText || !proofText) {
      return { staged: false, reason: !exitText ? 'exit_required' : 'proof_needed_required' };
    }
    const claimedBy = cleanStageText(row.claimed_by);
    if (row.status === 'claimed' && claimedBy) {
      if ((actorText && actorText !== claimedBy) || (requestedOwner && requestedOwner !== claimedBy)) {
        return { staged: false, reason: 'claimed_by_other', claimed_by: claimedBy };
      }
      stageOwner = claimedBy;
    }
  } else {
    const plan = recordedDoPlan(row, { claimedOwnerWins: row.status === 'claimed' });
    if (!plan.ok) return { staged: false, reason: plan.reason, claimed_by: plan.claimed_by || null };
    metadata = plan.metadata;
    stageOwner = plan.stageOwner;
    goalText = plan.goalText;
    proofText = plan.proofText;
    exitText = plan.exitText;
  }

  const hasConfidence = confidence !== undefined && confidence !== null && confidence !== '';
  const confidenceValue = hasConfidence ? Number(confidence) : NaN;

  let workingRow = row;
  let claimedFromOpen = false;
  let claimedFromUnowned = false;
  let claimedWorker = null;
  function rollbackOpenDoClaim(reasonRow) {
    if (!claimedFromOpen || !claimedWorker || !reasonRow) return;
    const rollbackTime = Math.max(Date.now(), Number(reasonRow.updated_at || 0) + 1);
    withBusyRetry(() => db.prepare(`
      UPDATE tasks
         SET status = 'open',
             claimed_by = NULL,
             claimed_at = NULL,
             updated_at = ?
       WHERE id = ?
         AND status = 'claimed'
         AND claimed_by IS ?
         AND updated_at = ?
    `).run(rollbackTime, id, claimedWorker, reasonRow.updated_at));
  }
  if (targetStage === 'do' && workingRow.status === 'open') {
    claimedWorker = stageOwner || cleanStageText(actor) || process.env.ATRIS_AGENT_ID || process.env.USER || 'unknown';
    const claimTime = Math.max(Date.now(), Number(workingRow.updated_at || 0) + 1);
    // Starting work on an open job is a new attempt: the last one's pull request link and merge
    // commit are not this attempt's. The write that takes the claim drops them, so no hand-in can
    // land between the claim and the drop and keep them (see claimTask).
    const claimed = withBusyRetry(() => db.prepare(`
      UPDATE tasks
         SET status = 'claimed',
             claimed_by = ?,
             claimed_at = ?,
             updated_at = ?,
             metadata = ${NEW_ATTEMPT_METADATA_SQL}
       WHERE id = ?
         AND status = 'open'
         AND updated_at = ?
    `).run(claimedWorker, claimTime, claimTime, id, workingRow.updated_at));
    if (claimed.changes !== 1) return { staged: false, reason: 'stale_task_state' };
    claimedFromOpen = true;
    workingRow = getTask(db, id);
    if (!workingRow) return { staged: false, reason: 'not_found' };
    const plan = recordedDoPlan(workingRow);
    if (!plan.ok) {
      rollbackOpenDoClaim(workingRow);
      return { staged: false, reason: plan.reason, claimed_by: plan.claimed_by || null };
    }
    metadata = plan.metadata;
    stageOwner = plan.stageOwner;
    goalText = plan.goalText;
    proofText = plan.proofText;
    exitText = plan.exitText;
  }

  const updateTime = Math.max(Date.now(), Number(workingRow && workingRow.updated_at || row.updated_at || 0) + 1);
  const updateIso = new Date(updateTime).toISOString();
  metadata.stage = targetStage;
  metadata.task_goal = goalText;
  metadata.goal_objective = goalText;
  metadata.stage_goal = goalText;
  if (targetStage === 'plan') {
    metadata.planned_at = updateIso;
    metadata.planned_by = cleanStageText(actor) || null;
    metadata.stage_plan_recorded_at = metadata.planned_at;
  }
  metadata.stage_summary = cleanStageText(summary) || metadata.stage_summary || null;
  metadata.exit_condition = exitText || metadata.exit_condition || null;
  metadata.verify = proofText || metadata.verify || null;
  metadata.proof_needed = proofText || metadata.proof_needed || null;
  metadata.first_move = cleanStageText(firstMove) || metadata.first_move || null;
  metadata.next_button = cleanStageText(nextButton) || (targetStage === 'plan' ? 'Start do' : 'Move to review');
  metadata.stage_updated_at = updateIso;
  metadata.stage_updated_by = cleanStageText(actor) || null;
  if (stageOwner) {
    metadata.stage_owner = stageOwner;
    // Plan keeps an existing delegated assignee unless the caller named an
    // owner on purpose; do always records the worker who is doing it.
    const reassign = targetStage === 'do' || Boolean(ownerExplicit && requestedOwner);
    metadata.assigned_to = reassign ? stageOwner : (metadata.assigned_to || stageOwner);
  }
  if (hasConfidence && Number.isFinite(confidenceValue)) metadata.stage_confidence = Math.max(0, Math.min(1, confidenceValue));

  let result;
  if (targetStage === 'plan') {
    const whereClaim = row.status === 'claimed'
      ? 'AND status = ? AND claimed_by IS ? AND updated_at = ?'
      : 'AND status = ? AND updated_at = ?';
    const params = row.status === 'claimed'
      ? [updateTime, JSON.stringify(metadata), id, row.status, row.claimed_by || null, row.updated_at]
      : [updateTime, JSON.stringify(metadata), id, row.status, row.updated_at];
    result = withBusyRetry(() => db.prepare(`
      UPDATE tasks
         SET done_at = NULL,
             updated_at = ?,
             metadata = ?
       WHERE id = ?
         ${whereClaim}
    `).run(...params));
  } else {
    const worker = workingRow && workingRow.claimed_by || stageOwner || cleanStageText(actor) || null;
    if (workingRow && workingRow.status === 'claimed' && !workingRow.claimed_by && worker) {
      // Taking over a job nobody owns is a new attempt too.
      for (const key of NEW_ATTEMPT_KEYS) delete metadata[key];
      result = withBusyRetry(() => db.prepare(`
        UPDATE tasks
           SET done_at = NULL,
               claimed_by = ?,
               claimed_at = ?,
               updated_at = ?,
               metadata = ?
         WHERE id = ?
           AND status = 'claimed'
           AND claimed_by IS NULL
           AND updated_at = ?
      `).run(worker, updateTime, updateTime, JSON.stringify(metadata), id, workingRow.updated_at));
      claimedFromUnowned = result.changes === 1;
      claimedWorker = worker;
    } else {
      result = withBusyRetry(() => db.prepare(`
        UPDATE tasks
           SET done_at = NULL,
               updated_at = ?,
               metadata = ?
         WHERE id = ?
           AND status = 'claimed'
           AND claimed_by IS ?
           AND updated_at = ?
      `).run(updateTime, JSON.stringify(metadata), id, worker, workingRow.updated_at));
    }
  }
  if (result.changes !== 1) {
    rollbackOpenDoClaim(workingRow);
    return { staged: false, reason: 'stale_task_state' };
  }

  const payload = {
    stage: targetStage,
    goal: goalText,
    summary: cleanStageText(summary) || null,
    owner: stageOwner,
    exit: exitText || null,
    proof_needed: proofText || null,
    first_move: cleanStageText(firstMove) || null,
    next_button: metadata.next_button || null,
    confidence: Number.isFinite(confidenceValue) ? metadata.stage_confidence : null,
    plan_trace: targetStage === 'plan' && planTrace && typeof planTrace === 'object' ? planTrace : null,
  };
  payload.stage_packet = stagePacketFromPayload(payload);
  const updated = getTask(db, id);
  if ((claimedFromOpen || claimedFromUnowned) && targetStage === 'do') {
    appendTaskEvent(db, {
      taskId: id,
      workspaceRoot: updated.workspace_root,
      actor: claimedWorker,
      eventType: 'claimed',
      payload: { claimed_by: claimedWorker, job_at_claim: jobAtClaim(updated, updated.metadata) },
    });
  }
  const event = appendTaskEvent(db, {
    taskId: id,
    workspaceRoot: updated.workspace_root,
    actor: cleanStageText(actor) || null,
    eventType: targetStage === 'plan' ? 'task_planned' : 'work_started',
    payload,
  });
  return { staged: true, event, row: updated, stage_packet: payload.stage_packet };
}

function appendTaskEvent(db, { taskId, workspaceRoot: ws, actor, eventType, payload }) {
  if (!taskId) throw new Error('taskId required');
  if (!ws) throw new Error('workspaceRoot required');
  if (!eventType) throw new Error('eventType required');
  // A new claim, and the sweep letting an old one go, are not writes under the claim being checked.
  if (eventType !== 'claimed' && eventType !== 'claim_expired') claimFence(db, taskId);
  const current = db.prepare('SELECT MAX(version) AS version FROM task_events WHERE task_id = ?').get(taskId);
  const version = Number(current && current.version || 0) + 1;
  const eventId = newId();
  const now = Date.now();
  withBusyRetry(() => db.prepare(`
    INSERT INTO task_events (event_id, task_id, version, workspace_root, actor, event_type, payload, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    eventId,
    taskId,
    version,
    ws,
    actor || null,
    eventType,
    payload ? JSON.stringify(payload) : null,
    now,
  ));
  return {
    event_id: eventId,
    task_id: taskId,
    version,
    workspace_root: ws,
    actor: actor || null,
    event_type: eventType,
    payload: payload || null,
    created_at: now,
  };
}

function listTaskEvents(db, { taskId, workspaceRoot: ws, limit, order = 'asc', beforeVersion }) {
  const where = [];
  const args = [];
  if (taskId) { where.push('task_id = ?'); args.push(taskId); }
  if (taskId && Number.isSafeInteger(beforeVersion)) {
    where.push('version < ?');
    args.push(beforeVersion);
  }
  if (ws) {
    const roots = workspaceViewRoots(ws);
    where.push(`workspace_root IN (${roots.map(() => '?').join(', ')})`);
    args.push(...roots);
  }
  const sort = String(order || '').toLowerCase() === 'desc' ? 'DESC' : 'ASC';
  // Event versions are monotonic per task even when the wall clock moves back.
  const ordering = taskId && order === 'version_desc' ? 'version DESC' : `created_at ${sort}, version ${sort}`;
  const sqlLimit = normalizeSqlLimit(limit);
  if (sqlLimit !== null) args.push(sqlLimit);
  const sql = `
    SELECT event_id, task_id, version, workspace_root, actor, event_type, payload, created_at
    FROM task_events
    ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
    ORDER BY ${ordering}
    ${sqlLimit !== null ? 'LIMIT ?' : ''}
  `;
  return db.prepare(sql).all(...args).map(r => ({
    ...r,
    payload: r.payload ? safeJSON(r.payload) : null,
  }));
}

// Return a recent window in reading order. The exclusive version cursor
// keeps older pages stable when a worker appends another update.
function taskEventPage(db, { taskId, limit = 500, beforeVersion }) {
  if (!taskId) throw new Error('taskId required');
  if (limit !== null && (!Number.isSafeInteger(limit) || limit < 1)) throw new Error('invalid limit');
  const events = listTaskEvents(db, { taskId, order: 'version_desc', beforeVersion,
    limit: limit === null || limit === Number.MAX_SAFE_INTEGER ? null : limit + 1 });
  const more = limit !== null && events.length > limit;
  if (more) events.pop();
  events.reverse();
  return { events, next_before_version: more ? events[0].version : null };
}

function noteTask(db, { id, actor, content }) {
  if (!id) throw new Error('id required');
  const text = String(content || '').trim();
  if (!text) throw new Error('content required');
  const row = getTask(db, id);
  if (!row) return { noted: false, reason: 'not_found' };
  const event = appendTaskEvent(db, {
    taskId: id,
    workspaceRoot: row.workspace_root,
    actor: actor || null,
    eventType: 'message',
    payload: { content: text },
  });
  // Structured trace notes already land on the member log through
  // task result/ready; logging them here would double the receipt.
  if (!/^TASK_[A-Z_]+_TRACE\s/.test(text)) {
    appendTaskWorkLog(db, row, { actor, title: 'Task note', note: text });
  }
  return { noted: true, event };
}

function normalizeTagToken(value) {
  return String(value == null ? '' : value).trim().toLowerCase();
}

// Update a task's flag list (`metadata.tags`) on an already-created task.
// Tags are only settable at creation elsewhere; this is the after-the-fact
// escape hatch so an open task that becomes an owner decision can be marked
// `needs-human`, which sweep and fleet staffing both honor, instead of
// being restaffed forever (CLI-879). Every change appends a
// `task_tags_updated` event so the trail shows who flagged it and when.
function tagTask(db, { id, actor, add = [], remove = [] } = {}) {
  if (!id) throw new Error('id required');
  const addTags = [...new Set((Array.isArray(add) ? add : [add]).map(normalizeTagToken).filter(Boolean))];
  const removeSet = new Set((Array.isArray(remove) ? remove : [remove]).map(normalizeTagToken).filter(Boolean));
  if (!addTags.length && !removeSet.size) return { tagged: false, reason: 'no_tags' };
  const row = getTask(db, id);
  if (!row) return { tagged: false, reason: 'not_found' };
  const metadata = row.metadata && typeof row.metadata === 'object' ? { ...row.metadata } : {};
  const before = [...new Set((Array.isArray(metadata.tags) ? metadata.tags : []).map(normalizeTagToken).filter(Boolean))];
  const removed = [];
  const next = before.filter((tag) => {
    if (removeSet.has(tag)) { removed.push(tag); return false; }
    return true;
  });
  const added = [];
  for (const tag of addTags) {
    // An explicit --remove of the same token wins over --add.
    if (removeSet.has(tag)) continue;
    if (!next.includes(tag)) { next.push(tag); added.push(tag); }
  }
  if (!added.length && !removed.length) {
    return { tagged: false, reason: 'no_changes', tags: before };
  }
  metadata.tags = next;
  const actorText = cleanStageText(actor) || null;
  const now = Math.max(Date.now(), Number(row.updated_at || 0) + 1);
  const result = withBusyRetry(() => db.prepare(`
    UPDATE tasks
       SET metadata = ?,
           updated_at = ?
     WHERE id = ?
       AND updated_at = ?
  `).run(JSON.stringify(metadata), now, id, row.updated_at));
  if (result.changes !== 1) return { tagged: false, reason: 'stale_task_state' };
  const updated = getTask(db, id);
  const event = appendTaskEvent(db, {
    taskId: id,
    workspaceRoot: updated.workspace_root,
    actor: actorText,
    eventType: 'task_tags_updated',
    payload: { added, removed, tags: next, previous_tags: before },
  });
  return { tagged: true, event, row: updated, tags: next, added, removed };
}

// Set the primary tag (the `tag` column `task add --tag` writes at creation) on
// an existing task. This is the tag auto-accept and the lane gates route on;
// `tagTask` above only edits the `metadata.tags` flag list.
function setTaskTag(db, { id, actor, tag } = {}) {
  if (!id) throw new Error('id required');
  const next = String(tag == null ? '' : tag).trim();
  if (!next) return { tagged: false, reason: 'no_tags' };
  const row = getTask(db, id);
  if (!row) return { tagged: false, reason: 'not_found' };
  const previous = row.tag || null;
  if (previous === next) return { tagged: false, reason: 'no_changes', tag: previous };
  const now = Math.max(Date.now(), Number(row.updated_at || 0) + 1);
  const result = withBusyRetry(() => db.prepare(`
    UPDATE tasks
       SET tag = ?,
           updated_at = ?
     WHERE id = ?
       AND updated_at = ?
  `).run(next, now, id, row.updated_at));
  if (result.changes !== 1) return { tagged: false, reason: 'stale_task_state' };
  const updated = getTask(db, id);
  const event = appendTaskEvent(db, {
    taskId: id,
    workspaceRoot: updated.workspace_root,
    actor: cleanStageText(actor) || null,
    eventType: 'task_tag_set',
    payload: { tag: next, previous_tag: previous },
  });
  return { tagged: true, event, row: updated, tag: next, previous_tag: previous };
}

function taskChatPacketFromPayload(payload) {
  const data = payload && typeof payload === 'object' ? payload : {};
  const lines = ['TASK_CHAT_UPDATE'];
  if (data.goal) lines.push(`goal: ${data.goal}`);
  if (data.summary) lines.push(`summary: ${data.summary}`);
  if (data.content) lines.push(`message: ${data.content}`);
  return lines.join('\n');
}

function chatTask(db, { id, actor, content, goal, summary }) {
  if (!id) throw new Error('id required');
  const text = cleanStageText(content);
  const goalText = cleanStageText(goal);
  const summaryText = cleanStageText(summary);
  if (!text && !goalText && !summaryText) return { chatted: false, reason: 'content_required' };
  const row = getTask(db, id);
  if (!row) return { chatted: false, reason: 'not_found' };
  if (['done', 'failed'].includes(row.status)) return { chatted: false, reason: `already_${row.status}` };

  const metadata = row.metadata && typeof row.metadata === 'object' ? { ...row.metadata } : {};
  const previousGoal = cleanStageText(metadata.task_goal || metadata.goal_objective || metadata.objective || metadata.stage_goal);
  const actorText = cleanStageText(actor) || null;
  const now = Math.max(Date.now(), Number(row.updated_at || 0) + 1);
  const payload = {
    content: text || null,
    goal: goalText || null,
    summary: summaryText || null,
    previous_goal: goalText && previousGoal && previousGoal !== goalText ? previousGoal : null,
  };
  payload.chat_packet = taskChatPacketFromPayload(payload);

  if (goalText || summaryText) {
    metadata.task_goal = goalText || metadata.task_goal || null;
    if (goalText && !metadata.goal_objective) metadata.goal_objective = goalText;
    if (goalText && !metadata.objective) metadata.objective = goalText;
    if (summaryText) metadata.task_summary = summaryText;
    metadata.task_refined_at = new Date(now).toISOString();
    metadata.task_refined_by = actorText;
    const updated = withBusyRetry(() => db.prepare(`
      UPDATE tasks
         SET metadata = ?,
             updated_at = ?
       WHERE id = ?
         AND updated_at = ?
    `).run(JSON.stringify(metadata), now, id, row.updated_at));
    if (updated.changes !== 1) return { chatted: false, reason: 'stale_task_state' };
  }

  const latest = goalText || summaryText ? getTask(db, id) : row;
  const event = appendTaskEvent(db, {
    taskId: id,
    workspaceRoot: latest.workspace_root,
    actor: actorText,
    eventType: 'task_chat',
    payload,
  });
  return {
    chatted: true,
    event,
    row: latest,
    goal_changed: Boolean(goalText && goalText !== previousGoal),
    chat_packet: payload.chat_packet,
  };
}

function reviewTask(db, { id, actor, reward, lesson, nextTask, proof, verify, careerXpEligible = false, clearedFields = [], landing = {}, autoAccepted = false }) {
  if (!id) throw new Error('id required');
  const row = getTask(db, id);
  if (!row) return { reviewed: false, reason: 'not_found' };
  const score = reviewIntegrity.reviewScore(reward === undefined ? 0 : reward);
  if (row.status === 'review' && score === null) return { reviewed: false, reason: 'invalid_reward' };
  const numericReward = score ?? 0;
  const now = Date.now();
  const reviewer = actor || process.env.ATRIS_AGENT_ID || process.env.USER || null;
  const metadata = row.metadata && typeof row.metadata === 'object' ? { ...row.metadata } : {};
  const reviewerNorm = reviewIntegrity.normalizeActor(reviewer);
  // judge != worker applies pre-acceptance only: nobody who ever built a row can positive-reward
  // it while it still sits in review, whoever built it last (the stamped builder, the claimant, and
  // everyone who ever claimed it or handed work in on it: see authorsOfTask). Done rows are past
  // the human gate; finish and post-acceptance XP bookkeeping stay open.
  const authors = numericReward > 0 && row.status === 'review' && reviewerNorm ? authorsOfTask(db, row) : null;
  if (authors && authors.has(reviewerNorm)) {
    return { reviewed: false, reason: 'judge_equals_worker', builder: reviewerNorm };
  }
  const proofText = String(proof || '').trim();
  const verifyText = cleanStageText(verify);
  const lessonText = String(lesson || '').trim();
  const nextTaskText = String(nextTask || '').trim();
  const clearedReviewFields = Array.isArray(clearedFields)
    ? Array.from(new Set(clearedFields.filter(field => field === 'lesson' || field === 'next_task')))
    : [];
  const landingInput = landing && typeof landing === 'object' ? landing : {};
  let landingUpdated = false;
  for (const key of ['happened', 'checked', 'tested', 'decision']) {
    const cleaned = cleanLandingText(landingInput[key]);
    if (cleaned) {
      metadata[`landing_${key}`] = cleaned;
      landingUpdated = true;
    }
  }
  const pending = row.status === 'review' && metadata.approval_status === 'pending';
  const reviewingPendingProof = pending && numericReward === 0 && metadata.agent_certified !== true;
  const declined = pending && numericReward < 0;
  const updatingPendingReviewProof = pending
    && numericReward <= 0
    && Boolean(proofText || verifyText || lessonText || nextTaskText || clearedReviewFields.length);
  let reviewPassCount = Number(metadata.agent_review_pass_count || 0);
  if (reviewingPendingProof || updatingPendingReviewProof) {
    metadata.agent_reviewed_at = new Date(now).toISOString();
    metadata.agent_reviewed_by = reviewer;
    if (proofText) metadata.latest_agent_proof = proofText;
    if (verifyText) {
      // Gate at the write path, not just cmdReview: a verify the strict parser
      // rejects can never be run by the hourly autoland recheck, so storing it
      // silently parks the task on a human forever (observed 2026-07-31: five
      // certified tasks stalled for days on unrunnable verifies stored by
      // fleet lanes that bypass the command-layer gate).
      const parsedVerify = parseVerifyCommand(verifyText);
      if (!parsedVerify.ok) {
        const error = new Error(
          `verify command is not runnable by the hourly recheck (${parsedVerify.reason || 'verify_command_not_allowed'}); `
          + 'use an allowlisted shape: cd backend && ../venv/bin/python -m pytest <file> -q, '
          + 'test -s <artifact>, npm test, node --test <file>, tsc, or git diff --check',
        );
        error.reason = parsedVerify.reason || 'verify_command_not_allowed';
        throw error;
      }
      metadata.verify = verifyText;
      metadata.latest_agent_verify = verifyText;
    }
    if (clearedReviewFields.includes('lesson')) metadata.latest_agent_lesson = null;
    else if (lessonText) metadata.latest_agent_lesson = lessonText;
    if (clearedReviewFields.includes('next_task')) metadata.latest_agent_next_task = null;
    else if (nextTaskText) metadata.latest_agent_next_task = nextTaskText;
  }
  // A decline withdraws this person's pass only. Preserve the audit trail
  // and any independent check by another reviewer.
  if (declined && reviewerNorm) {
    const actors = Array.isArray(metadata.agent_review_actors) ? metadata.agent_review_actors : [];
    const remaining = actors.filter(actor => reviewIntegrity.normalizeActor(actor) !== reviewerNorm);
    if (remaining.length !== actors.length) {
      metadata.agent_review_actors = remaining;
      reviewPassCount = Math.max(0, reviewPassCount - 1);
      metadata.agent_review_pass_count = reviewPassCount;
    }
    if (reviewIntegrity.normalizeActor(metadata.independent_review_by) === reviewerNorm) {
      for (const key of ['independent_review_by', 'agent_certified', 'agent_certified_at',
        'agent_certified_by', 'agent_certification_policy']) delete metadata[key];
    }
  }
  if (reviewingPendingProof) {
    reviewPassCount += 1;
    metadata.agent_review_pass_count = reviewPassCount;
    const passRecord = recordReviewPassActor(metadata, row.claimed_by, reviewer, { authors: authorsOfTask(db, row), handIn: false });
    if (reviewPassCount >= AGENT_CERTIFICATION_REVIEW_PASSES && passRecord.independent) {
      metadata.agent_certified = true;
      metadata.agent_certified_at = new Date(now).toISOString();
      metadata.agent_certified_by = reviewer;
      metadata.agent_certification_policy = `${AGENT_CERTIFICATION_REVIEW_PASSES}_agent_review_passes`;
      metadata.independent_review_by = passRecord.independent;
    }
  }
  if (numericReward > 0 && row.status === 'done') {
    metadata.approval_status = 'accepted';
    metadata.accepted_at = new Date().toISOString();
    metadata.accepted_by = reviewer;
  }
  if (declined || reviewingPendingProof || updatingPendingReviewProof || (numericReward > 0 && row.status === 'done') || landingUpdated) {
    withBusyRetry(() => db.prepare(`
      UPDATE tasks
         SET metadata = ?,
             updated_at = ?
       WHERE id = ?
    `).run(JSON.stringify(metadata), now, id));
  }
  const payload = {
    reward: numericReward,
    lesson: lessonText,
    next_task: nextTaskText || null,
    proof: proofText || null,
    verify: verifyText || null,
    career_xp_eligible: Boolean(careerXpEligible),
  };
  if (autoAccepted) payload.auto_accepted = true;
  if (declined || reviewingPendingProof) {
    payload.review_pass_count = reviewPassCount;
    payload.agent_certified = metadata.agent_certified === true;
    payload.agent_certification_policy = metadata.agent_certification_policy || null;
  }
  if (landingUpdated) {
    payload.landing = {
      happened: metadata.landing_happened || null,
      checked: metadata.landing_checked || null,
      tested: metadata.landing_tested || null,
      decision: metadata.landing_decision || null,
    };
  }
  if (clearedReviewFields.length) payload.cleared_review_fields = clearedReviewFields;
  const event = appendTaskEvent(db, {
    taskId: id,
    workspaceRoot: row.workspace_root,
    actor: reviewer,
    eventType: 'reviewed',
    payload,
  });
  const episode = taskEpisodeFromReview({ ...row, metadata }, event, payload);
  appendTaskEpisode(row.workspace_root, episode);
  return { reviewed: true, event, episode };
}

function compactEpisodeText(value, max = 240) {
  const text = String(value || '').replace(/\s+/g, ' ').trim();
  if (!text) return null;
  return text.length > max ? `${text.slice(0, Math.max(0, max - 3)).trim()}...` : text;
}

function goalSignalFromTaskMetadata(metadata) {
  const goalId = compactEpisodeText(metadata.goal_id || metadata.goalId || metadata.goal?.id || '', 120);
  const objective = compactEpisodeText(
    metadata.task_goal || metadata.goal_objective || metadata.goalObjective || metadata.goal?.objective || metadata.goal || '',
    240,
  );
  if (!goalId && !objective) return null;
  return {
    goal_id: goalId,
    objective,
  };
}

function reviewOutcomeLabel(reward) {
  const value = Number(reward);
  if (!Number.isFinite(value)) return 'reviewed';
  if (value > 0) return 'accepted';
  if (value < 0) return 'rejected';
  return 'revised';
}

function reviewLandingSignal(metadata) {
  const landing = {
    happened: compactEpisodeText(metadata.landing_happened, 220),
    checked: compactEpisodeText(metadata.landing_checked, 220),
    tested: compactEpisodeText(metadata.landing_tested, 260),
    decision: compactEpisodeText(metadata.landing_decision, 220),
  };
  const present = Object.entries(landing)
    .filter(([, value]) => Boolean(value))
    .map(([key]) => key);
  const missing = Object.keys(landing).filter(key => !landing[key]);
  return {
    landing: present.length ? landing : null,
    quality: {
      present,
      missing,
      completeness: present.length / Object.keys(landing).length,
      has_decision: Boolean(landing.decision),
    },
  };
}

function humanFeedbackFromMetadata(metadata, label, payload = {}) {
  return {
    approval_status: metadata.approval_status || (label === 'accepted' ? 'accepted' : label),
    human_revision_count: Number(metadata.human_revision_count || 0),
    human_revision_note: metadata.human_revision_note || payload.note || null,
  };
}

function taskEpisodeFromReview(row, event, payload) {
  const metadata = row.metadata || {};
  const rewardValue = Number(payload.reward);
  const hasProof = Boolean(String(payload.proof || '').trim());
  const label = reviewOutcomeLabel(payload.reward);
  const doneForXp = row.status === 'done';
  const landingSignal = reviewLandingSignal(metadata);
  const humanFeedback = humanFeedbackFromMetadata(metadata, label, payload);
  return {
    schema: 'atris.task_episode.v1',
    tree_hash: treeHashFor(row.workspace_root),
    episode_id: event.event_id,
    task_id: row.id,
    workspace_root: row.workspace_root,
    created_at: new Date(event.created_at).toISOString(),
    state: {
      title: row.title,
      status: row.status,
      tag: row.tag,
      claimed_by: row.claimed_by,
      metadata,
    },
    action: {
      event_type: 'reviewed',
      actor: event.actor || null,
      version: event.version,
    },
    reward: {
      value: payload.reward,
      source: 'task_review',
    },
    lesson: payload.lesson,
    proof: payload.proof,
    next_task_suggestion: payload.next_task,
    goal: goalSignalFromTaskMetadata(metadata),
    review_landing: landingSignal.landing,
    landing_quality: landingSignal.quality,
    human_feedback: humanFeedback,
    career_xp: {
      eligible: payload.career_xp_eligible === true && label === 'accepted' && hasProof && doneForXp,
      source: 'task_review',
      reward: Number.isFinite(rewardValue) ? rewardValue : 0,
      proof_required: true,
    },
    rl: {
      label,
      source: 'task_review',
      reward: Number.isFinite(rewardValue) ? rewardValue : 0,
      has_proof: hasProof,
      has_lesson: Boolean(String(payload.lesson || '').trim()),
      has_next_task: Boolean(String(payload.next_task || '').trim()),
      landing_completeness: landingSignal.quality.completeness,
      approval_status: humanFeedback.approval_status,
    },
  };
}

function taskEpisodeFromRevision(row, event, payload, previousMetadata) {
  const metadata = row.metadata || {};
  // Score what the reviewer saw without carrying that result into the next submission.
  const landingSignal = reviewLandingSignal(previousMetadata || {});
  const humanFeedback = humanFeedbackFromMetadata(metadata, 'revise', payload);
  return {
    schema: 'atris.task_episode.v1',
    tree_hash: treeHashFor(row.workspace_root),
    episode_id: event.event_id,
    task_id: row.id,
    workspace_root: row.workspace_root,
    created_at: new Date(event.created_at).toISOString(),
    state: {
      title: row.title,
      status: row.status,
      tag: row.tag,
      claimed_by: row.claimed_by,
      metadata,
    },
    action: {
      event_type: 'revision_requested',
      actor: event.actor || null,
      version: event.version,
    },
    reward: {
      value: 0,
      source: 'task_revision',
    },
    lesson: '',
    proof: null,
    next_task_suggestion: null,
    goal: goalSignalFromTaskMetadata(metadata),
    review_landing: landingSignal.landing,
    landing_quality: landingSignal.quality,
    human_feedback: humanFeedback,
    career_xp: {
      eligible: false,
      source: 'task_revision',
      reward: 0,
      proof_required: true,
    },
    rl: {
      label: 'rework_requested',
      source: 'task_revision',
      reward: 0,
      has_proof: false,
      has_lesson: false,
      has_next_task: false,
      landing_completeness: landingSignal.quality.completeness,
      approval_status: humanFeedback.approval_status,
    },
  };
}

function appendTaskEpisode(workspaceRoot, episode) {
  const workspace = careerXpRoot(workspaceRoot);
  return withCareerXpLock(workspace, () => {
    const filePath = path.join(workspace, TASK_EPISODES_FILE);
    fs.appendFileSync(filePath, JSON.stringify(episode) + '\n', 'utf8');
    return filePath;
  });
}

function clipProjectionText(value, max = PROJECTION_PAYLOAD_TEXT_LIMIT) {
  const text = String(value || '');
  if (text.length <= max) return text;
  return `${text.slice(0, Math.max(0, max - 1))}…`;
}

function compactProjectionPayload(value) {
  if (typeof value === 'string') return clipProjectionText(value);
  if (!value || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.slice(0, 20).map(compactProjectionPayload);
  const out = {};
  for (const [key, item] of Object.entries(value)) {
    if (typeof item === 'string') out[key] = clipProjectionText(item);
    else if (item && typeof item === 'object') out[key] = compactProjectionPayload(item);
    else out[key] = item;
  }
  return out;
}

function compactProjectionEvent(event) {
  return {
    ...event,
    payload: compactProjectionPayload(event.payload),
  };
}

// The eight visible events can all be notes written after approval. Keep
// only the fields needed to validate a continuous receipt back to the
// handoff. Never copy the intervening conversations or an earlier attempt.
function projectionReceipt(row, events) {
  if (events.length <= PROJECTION_EVENT_LIMIT || !(row.status === 'done'
      || (row.status === 'archived' && row.metadata?.archived_from === 'done'))) return {};
  const { currentAttempt } = require('./task-attempt');
  const older = currentAttempt(events.slice(-(256 + PROJECTION_EVENT_LIMIT)))
    .events.slice(PROJECTION_EVENT_LIMIT).reverse();
  const start = older.findIndex(e => e.event_type === 'proof_ready' || e.event_type === 'reviewed'
    || (typeof e.payload?.proof === 'string' && e.payload.proof.trim()));
  if (start < 0) return {};
  const receipt_events = older.slice(start).map(e => {
    const { task_id, workspace_root, version, event_type, actor, payload } = e;
    const entry = { task_id, workspace_root, version, event_type };
    const fields = {};
    if (event_type === 'proof_ready') {
      entry.actor = actor;
      fields.handed_in_by = payload?.handed_in_by;
    }
    if (event_type === 'reviewed') fields.reward = payload?.reward;
    if (typeof payload?.proof === 'string' && payload.proof.trim()) fields.proof = clipProjectionText(payload.proof.trim());
    if (Object.keys(fields).length) entry.payload = fields;
    return entry;
  });
  return { receipt_events };
}

function selectProjectionRows(rows, { taskId, includeHistory, doneLimit, db, workerRoot }) {
  if (taskId || includeHistory) {
    return {
      visibleRows: rows,
      hiddenDoneCount: 0,
      hiddenArchivedCount: 0,
    };
  }
  // Keep separate history budgets. Only look up worker history once a
  // row would actually drop out, and count only rows we really omit.
  const shown = { done: 0, archived: 0 };
  const hidden = { done: 0, archived: 0 };
  let retained;
  const visibleRows = rows.filter(row => {
    if (row.status !== 'done' && row.status !== 'archived') return true;
    if (shown[row.status]++ < doneLimit) return true;
    if (workerRoot) {
      retained ??= require('./task-landing').workerHistoryIds(rows, db, workerRoot);
      if (retained.has(row.id)) return true;
    }
    hidden[row.status]++;
    return false;
  });
  return { visibleRows, hiddenDoneCount: hidden.done, hiddenArchivedCount: hidden.archived };
}

function taskProjection(db, {
  workspaceRoot: ws,
  taskId,
  limit = 500,
  includeHistory = Boolean(taskId),
  doneLimit = PROJECTION_DONE_LIMIT,
  eventLimit = PROJECTION_EVENT_LIMIT,
  messageLimit = PROJECTION_MESSAGE_LIMIT,
} = {}) {
  const rows = taskId
    ? [getTask(db, taskId)].filter(Boolean)
    : listTasks(db, { workspaceRoot: ws || null, limit, flagUnreadable: true });
  // An uncapped workspace read already has every row needed for numbering.
  const refRows = !taskId && normalizeSqlLimit(limit) === null
    ? rows
    : listTasks(db, { workspaceRoot: (taskId && rows[0]?.workspace_root) || ws || null });
  const refById = new Map(withTaskDisplayRefs(refRows).map(row => [row.id, {
    display_id: row.display_id,
    legacy_ref: row.legacy_ref,
  }]));
  const { visibleRows, hiddenDoneCount, hiddenArchivedCount } = selectProjectionRows(rows, {
    db,
    workerRoot: doneLimit === PROJECTION_DONE_LIMIT ? ws : null,
    taskId,
    includeHistory,
    doneLimit: Math.max(0, Number(doneLimit) || 0),
  });
  const visibleIds = visibleRows.map(r => r.id);
  const events = [];
  const EVENT_ID_CHUNK = 500;
  for (let i = 0; i < visibleIds.length; i += EVENT_ID_CHUNK) {
    const chunk = visibleIds.slice(i, i + EVENT_ID_CHUNK);
    const placeholders = chunk.map(() => '?').join(', ');
    // Compact after ordering each task by its own sequence. A clock
    // correction must not hide a newer revision behind older proof.
    const rowsChunk = db.prepare(`
      SELECT event_id, task_id, version, workspace_root, actor, event_type, payload, created_at
      FROM task_events
      WHERE task_id IN (${placeholders})
      ORDER BY task_id ASC, version ASC
    `).all(...chunk);
    for (const r of rowsChunk) {
      events.push({
        ...r,
        payload: r.payload ? safeJSON(r.payload) : null,
      });
    }
  }
  const byTask = new Map();
  for (const e of events) {
    if (!byTask.has(e.task_id)) byTask.set(e.task_id, []);
    byTask.get(e.task_id).push(e);
  }
  return {
    schema: 'atris.task_projection.v1',
    generated_at: new Date().toISOString(),
    workspace_root: ws || (rows[0] && rows[0].workspace_root) || null,
    surface: {
      compact: !includeHistory,
      full_task_count: rows.length,
      visible_task_count: visibleRows.length,
      hidden_done_count: hiddenDoneCount,
      hidden_archived_count: hiddenArchivedCount,
      done_limit: includeHistory ? null : Math.max(0, Number(doneLimit) || 0),
      event_limit: includeHistory ? null : Math.max(0, Number(eventLimit) || 0),
      message_limit: includeHistory ? null : Math.max(0, Number(messageLimit) || 0),
      full_ledger_command: taskId ? `atris task events ${taskId} --all` : 'atris task events --all',
    },
    tasks: visibleRows.map(row => {
      const taskEvents = byTask.get(row.id) || [];
      const latest = taskEvents.length ? taskEvents[taskEvents.length - 1] : null;
      const allMessages = taskEvents
        .filter(e => e.event_type === 'message' || e.event_type === 'task_chat' || e.event_type === 'task_planned' || e.event_type === 'work_started' || e.event_type === 'task_backlogged')
        .map(e => ({
          version: e.version,
          actor: e.actor,
          content: e.event_type === 'message'
            ? (e.payload && e.payload.content || '')
            : e.event_type === 'task_chat'
              ? (e.payload && (e.payload.chat_packet || taskChatPacketFromPayload(e.payload)) || '')
            : e.event_type === 'task_backlogged'
              ? (e.payload && backlogPacketFromPayload(e.payload) || '')
              : (e.payload && (e.payload.stage_packet || stagePacketFromPayload(e.payload)) || ''),
          created_at: e.created_at,
        }));
      const visibleMessages = includeHistory
        ? allMessages
        : allMessages.slice(-Math.max(0, Number(messageLimit) || 0)).map(message => ({
          ...message,
          content: clipProjectionText(message.content),
        }));
      const visibleEvents = includeHistory ? taskEvents : taskEvents.slice(-Math.max(0, Number(eventLimit) || 0)).map(compactProjectionEvent);
      return {
        id: row.id,
        ...(refById.get(row.id) || {}),
        title: row.title,
        // First layer, ahead of the detail. Legacy rows with no stored
        // explanation get the same three fields derived here.
        explanation: taskExplanation(row),
        result: row.metadata && row.metadata.result || null,
        status: row.status,
        tag: row.tag,
        workspace_root: row.workspace_root,
        claimed_by: row.claimed_by,
        created_at: row.created_at,
        updated_at: row.updated_at,
        done_at: row.done_at,
        metadata: row.metadata || {},
        ...(row.metadata_unreadable ? { metadata_unreadable: true } : {}),
        current_version: latest ? latest.version : 0,
        latest_event_type: latest ? latest.event_type : null,
        messages: visibleMessages,
        events: visibleEvents,
        history: {
          ...(!includeHistory && eventLimit === PROJECTION_EVENT_LIMIT ? projectionReceipt(row, taskEvents) : {}),
          event_count: taskEvents.length,
          message_count: allMessages.length,
          events_visible: visibleEvents.length,
          messages_visible: visibleMessages.length,
          events_truncated: !includeHistory && taskEvents.length > visibleEvents.length,
          messages_truncated: !includeHistory && allMessages.length > visibleMessages.length,
        },
      };
    }),
  };
}

// Status names: the database keeps `failed` (doneTask writes it, its event is `blocked`), and
// TODO.md shows those rows under "## Blocked". The words differ on purpose and the stored value
// is not renamed: every reader, filter, and old database already says `failed`, and a person
// reads "blocked" as "needs someone", which is what a failed job is. `atris task list --status
// failed` is how to list them.
function renderTodoMarkdown(rows, { title = 'TODO.md', doneLimit = TODO_RENDER_DONE_LIMIT, failedLimit = TODO_RENDER_FAILED_LIMIT, refRows = rows, preservedSections = [] } = {}) {
  const displayRows = withTaskDisplayRefs(rows, refRows);
  const buckets = {
    open: displayRows.filter(r => r.status === 'open'),
    claimed: displayRows.filter(r => r.status === 'claimed'),
    review: displayRows.filter(r => r.status === 'review'),
    failed: displayRows.filter(r => r.status === 'failed'),
    done: displayRows.filter(r => r.status === 'done'),
  };
  const lines = [`# ${title}`, '', 'Details for any task: atris task show <ID>', '', '> Regenerated from durable Atris task state. Do not treat this file as truth.', ''];
  if (process.env.ATRIS_TODO_RENDER !== 'full') lines.push('<!-- ATRIS_TODO_COMPACT:2 -->', '');
  for (const section of preservedSections) {
    const text = String(section || '').trim();
    if (!text) continue;
    lines.push(text, '');
  }
  appendSection(lines, 'Backlog', buckets.open);
  appendSection(lines, 'In Progress', buckets.claimed);
  appendSection(lines, 'Review', buckets.review);
  const renderedFailed = buckets.failed.slice(0, Math.max(0, Number(failedLimit) || 0));
  appendSection(lines, 'Blocked', renderedFailed);
  const archivedFailed = Math.max(0, buckets.failed.length - renderedFailed.length);
  if (archivedFailed > 0) {
    lines.push(`(${archivedFailed} older blocked task${archivedFailed === 1 ? '' : 's'} archived in \`atris task list --status failed\` and \`atris task events\`.)`, '');
  }
  const renderedDone = buckets.done.slice(0, Math.max(0, Number(doneLimit) || 0));
  appendSection(lines, 'Completed', renderedDone);
  const archivedDone = Math.max(0, buckets.done.length - renderedDone.length);
  if (archivedDone > 0) {
    lines.push(`(${archivedDone} older completed task${archivedDone === 1 ? '' : 's'} archived in \`atris task list --status done\` and \`atris task events\`.)`, '');
  }
  while (lines[lines.length - 1] === '') lines.pop();
  return lines.join('\n') + '\n';
}

function appendSection(lines, name, rows) {
  lines.push(`## ${name}`, '');
  if (!rows.length) {
    lines.push('(Empty)', '');
    return;
  }
  for (const row of rows) {
    const meta = row.metadata || {};
    const tags = Array.isArray(meta.todo_tags) && meta.todo_tags.length
      ? meta.todo_tags
      : (row.tag ? [row.tag] : []);
    const tag = [...new Set(tags.filter(Boolean).map(value => String(value).trim()).filter(Boolean))]
      .map(value => ` [${value}]`)
      .join('');
    // Decision holds live in metadata.tags (or the primary tag). Surface them
    // so a human judgment row never blends into ordinary work on the board.
    const decision = isDecisionTask(row) ? ' [decision]' : '';
    const displayRef = meta.todo_id || row.display_id || row.id;
    const explanation = taskExplanation(row);
    if (process.env.ATRIS_TODO_RENDER !== 'full') {
      const singleLine = value => String(value || '').replace(/\s+/g, ' ').trim();
      const clip = (value, limit) => {
        const text = singleLine(value);
        return text.length > limit ? text.slice(0, limit - 1) + '…' : text;
      };
      const owner = singleLine(row.claimed_by || meta.assigned_to || meta.owner) || 'unassigned';
      const title = clip(row.title, name === 'Completed' ? 100 : 140);
      const labels = name === 'Backlog' || name === 'Blocked' ? tag + decision : '';
      const assignment = name === 'Backlog' || name === 'Completed' ? '' : ` · ${owner}`;
      const previewLimit = name === 'Blocked' ? 60 : 40;
      const verify = (name === 'In Progress' || name === 'Blocked') && meta.verify
        ? ` · verify: ${singleLine(meta.verify).slice(0, previewLimit)}` : '';
      lines.push(`- **[${displayRef}]** ${title}${labels}${assignment}${verify}`);
      if (name === 'Review') {
        lines.push(`  **Done looks like:** ${clip(explanation.done_looks_like, 160)}`);
      }
      continue;
    }
    // The plain face leads. The exact original title remains immediately below
    // it so old TODO-only projects and deep inspection keep full fidelity.
    lines.push(`- **[${displayRef}]** ${explanation.what_changes}${tag}${decision}`);
    lines.push(`  **Why it matters:** ${explanation.why_it_matters}`);
    lines.push(`  **Done looks like:** ${explanation.done_looks_like}`);
    lines.push(`  **Approve or change:** \`atris task show ${displayRef}\` shows the actions allowed by the current plan and proof checks.`);
    lines.push(`  **Technical details:** ${row.title}`);
    if (row.claimed_by && row.status === 'claimed') lines.push(`  **Claimed by:** ${row.claimed_by}`);
    if (meta.verify) lines.push(`  **Verify:** ${meta.verify}`);
  }
  lines.push('');
}

function safeJSON(s) {
  try { return JSON.parse(s); } catch { return null; }
}

// Whether an error is the store being busy: another process holds the write lock.
function isBusyError(e) {
  const msg = String(e && e.message || '');
  const code = e && (e.code || e.errcode);
  return /SQLITE_BUSY|database is locked/i.test(msg) || code === 'SQLITE_BUSY' || code === 5;
}

// Wrap a write op so SQLITE_BUSY (concurrent writers from other processes)
// retries with exponential backoff. busy_timeout pragma alone leaks busy
// errors under spawn-storm contention with node:sqlite (~3% raw lock rate
// observed at 1000 attempts). Total wait ≤ ~6s; well above realistic
// contention windows for our agent fleet.
function withBusyRetry(fn, attempts = 8) {
  let delay = 5;
  let lastErr;
  for (let i = 0; i < attempts; i++) {
    try { return fn(); }
    catch (e) {
      lastErr = e;
      if (!isBusyError(e)) throw e;
      // Sleep synchronously, node:sqlite is sync; matches the rest of the API
      sleepSync(delay + Math.floor(Math.random() * delay));
      delay = Math.min(delay * 2, 500);
    }
  }
  throw lastErr;
}

// Writers that save a row and then its history entry without a transaction of their own run as one write, so an
// entry the claim check refuses (claimFence) takes the row change back with it.
const oneWrite = (write) => (db, ...args) => inWriteTransaction(db, () => write(db, ...args));

module.exports = {
  _newIdForTest: newId,
  open,
  workspaceHead,
  withBusyRetry,
  inWriteTransaction,
  isBusyError,
  close,
  getDbPath,
  workspaceRoot,
  sourceKey,
  normalizeTitle,
  addTask,
  normalizeTaskTitle,
  findUnfinishedTaskByTitle,
  getTask,
  decodeTaskRow,
  listTasks,
  listCheckoutTasks,
  listTasksCached,
  rowInWorkspace,
  lookUpLinkedWorktrees,
  claimTask,
  setLease,
  renewLease,
  clearLease,
  expireLeases,
  UNLEASED_CLAIM_STALE_DAYS,
  previewExpiredLeases,
  sweepExpiredLeases,
  releaseTask,
  latestClaim,
  latestClaimRun,
  mergeAttempt,
  feedAttemptMatches,
  markBuildStarted,
  reopenTask: oneWrite(reopenTask),
  backlogTask: oneWrite(backlogTask),
  clearPlanTasks: oneWrite(clearPlanTasks),
  doneTask,
  approvalScope,
  sameReviewedTask,
  acceptTask,
  reapMissionBlockerTasks: oneWrite(reapMissionBlockerTasks),
  archiveTask: oneWrite(archiveTask),
  archiveNotNeeded: oneWrite(archiveNotNeeded),
  relabelArchivedTasks: oneWrite(relabelArchivedTasks),
  readyTask,
  authorsOfTask,
  isAuthorOfTask,
  heldPullRequestOf,
  pullRequestTakenBy,
  landHeldMerge,
  releaseClosedPullRequest,
  setTaskResult,
  updateTaskMetadata,
  reviseTask: oneWrite(reviseTask),
  stageTask: oneWrite(stageTask),
  noteTask,
  chatTask: oneWrite(chatTask),
  tagTask: oneWrite(tagTask),
  setTaskTag: oneWrite(setTaskTag),
  reviewTask: oneWrite(reviewTask),
  appendTaskEvent,
  listTaskEvents,
  taskEventPage,
  taskProjection,
  renderTodoMarkdown,
  normalizeTaskRef,
  taskDisplayRefMap,
  withTaskDisplayRefs,
  newId,
};
