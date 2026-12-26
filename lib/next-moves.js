'use strict';

// Alive onboarding: the engine behind `atris moves`.
//
// It reads the workspace for the highest-leverage next moves (the goal in
// ROADMAP.md, work already in flight, fresh inbox ideas), ranks them, and lets
// the human approve, kill, or skip. Approved moves are seeded into today's
// inbox, which the loop's hasWork() already reads, so onboarding feeds the
// loop without touching the autonomous core.

const fs = require('fs');
const path = require('path');
const { eventAnswers, latestWishEventMap, readWishes } = require('./wish-store');
const { shortRecordLabel, shortRecordRef } = require('./short-name');
const { WAITING_INPUT_STATUSES } = require('./wish-audit');

function safeRead(p) {
  try { return fs.readFileSync(p, 'utf8'); } catch { return ''; }
}

// Normalize a title for dedup and suppression, the same way moveId does, so a
// move matches itself across case and whitespace.
function norm(title) {
  return String(title == null ? '' : title).trim().toLowerCase();
}

function titleKey(title) {
  return norm(String(title == null ? '' : title).replace(/\s+/g, ' ').replace(/^title\s*:\s*/i, ''));
}

function isGenericInboxPlaceholder(title) {
  const key = titleKey(title);
  return /^(dogfood tick|autopilot tick|mission tick|run (one )?tick|tick|test idea|sample idea|placeholder idea|idea|todo|tbd)$/.test(key);
}

function cleanInboxMoveTitle(title) {
  const raw = String(title == null ? '' : title).trim();
  if (!raw) return null;
  const titleLine = raw.match(/^title\s*:\s*(.+)$/i);
  if (/^(task|status|action|tag|member|actor|proof|verify|checked|saved|changed|result|files?|commands?)\s*:/i.test(raw)) {
    return null;
  }
  const cleaned = titleLine ? titleLine[1].trim() : raw;
  if (isGenericInboxPlaceholder(cleaned)) return null;
  return cleaned;
}

// Short, stable id so a kill on Tuesday still suppresses the same move on
// Wednesday. Pure function of (source, title).
function moveId(source, title) {
  const s = `${source}:${String(title).trim().toLowerCase()}`;
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return `m_${(h >>> 0).toString(36)}`;
}

const WEIGHT = {
  wish_waiting: 140,
  mission_ready: 130,
  roadmap: 100,
  mission: 90,
  endgame: 80,
  task: 60,
  inbox: 40,
  dream: 35,
  wish_review: 25,
};
const SELF_IMPROVEMENT_SEED_TITLE = 'Create the next proof-backed self-improvement task';

const roadmapQueue = require('./roadmap-queue');

// Inbox sections stop at sibling and parent headings.
const SECTION_TAIL = '\\b[^\\n]*\\r?\\n([\\s\\S]*?)(?=\\r?\\n##[^#]|\\r?\\n# |$)';
const INBOX_RE = new RegExp(`##\\s+Inbox${SECTION_TAIL}`, 'i');

// Locate a section's body and its character span, so a writer can splice an edit
// back into exactly the region a reader parsed.
function findSection(text, re) {
  const m = text.match(re);
  if (!m) return null;
  const bodyStart = m.index + m[0].length - m[1].length;
  return { body: m[1], start: bodyStart, end: bodyStart + m[1].length };
}

// Clean inbox titles out of a journal's ## Inbox section. The one inbox parser,
// shared by latestInboxItems, todayInboxItems, and the run.js work gate.
function parseInboxTitles(text) {
  const m = (text || '').match(INBOX_RE);
  if (!m) return [];
  return m[1]
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.startsWith('- ') && l.length > 2)
    .map((l) => l.replace(/^-\s*\*\*[IC]?\d*:?\*\*\s*/, '').replace(/^-\s*\*\*/, '').replace(/\*\*$/, '').replace(/^-\s*/, '').trim())
    .filter(Boolean);
}

function readRoadmapOpenItems(root) {
  const queue = roadmapQueue.progress(root);
  if (queue.roadmap_source !== 'ready') return [];
  return queue.roadmap.open
    .map((title) => ({
      title,
      why: 'open item in ROADMAP.md, the goal the loop pursues',
      source: 'roadmap',
      weight: WEIGHT.roadmap,
    }));
}

// A damaged title can hide a pending review and make its work look available.
// Keep a missing file distinct from an offline copy we cannot trust.
function readTaskProjectionFile(root) {
  const file = path.join(root, '.atris', 'state', 'tasks.projection.json');
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return null;
  if (!stat.isFile() || stat.nlink !== 1) throw Error('Check the saved task list.');
  const bytes = fs.readFileSync(file, { flag: fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW });
  const proj = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  if (!Array.isArray(proj?.tasks)) throw Error('Check the saved task list.');
  return proj;
}

function readTasksProjection(root, fallback = [], schema) {
  try {
    const proj = readTaskProjectionFile(root);
    if (!proj || (schema && proj.schema !== schema)) return fallback;
    return proj.tasks;
  } catch { return fallback; }
}

// Use the same workspace boundaries as task list. The projection is a
// fallback for an offline copy. It can be older than a released claim.
function workspaceTaskList(root, env = process.env) {
  return withWorkspaceTasks(root, env, snapshot => snapshot);
}

// Let a read-only consumer check task events on the same connection as the rows.
function withWorkspaceTasks(root, env, read, { expectStore = false, readRows, savedSchema } = {}) {
  const feed = require('./feed-core')._internal;
  const db = feed.openReadOnly(env);
  // A fresh project can use its offline projection. A file without the task
  // tables, a dangling link or an interrupted SQLite write is not a fresh start.
  if (!db && (expectStore || feed.hasTaskStoreFiles(env))) {
    return read({ tasks: [], source: 'unreadable' }, null);
  }
  if (db) {
    try {
      // Closing this read-only handle ends the snapshot even if the reader throws.
      db.exec('BEGIN');
      const { listTasks, withTaskDisplayRefs } = require('./task-db');
      const tasks = withTaskDisplayRefs(readRows ? readRows(db) : listTasks(db, { workspaceRoot: root, flagUnreadable: true }));
      if (tasks.length) return read({ tasks, source: 'live' }, db);
    } finally { db.close(); }
  }
  const saved = readTasksProjection(root, null, savedSchema);
  if (saved) {
    // Keep intact rows visible, but a partial list cannot establish that work is idle.
    const tasks = saved.filter(row =>
      typeof row?.title === 'string' && row.title.trim() &&
      typeof row.status === 'string' && /^(open|claimed|review|done|failed|archived|blocked)$/i.test(row.status));
    return read({ tasks, source: tasks.length === saved.length ? 'saved' : 'unreadable' }, null);
  }
  const unreadable = fs.lstatSync(path.join(root, '.atris', 'state', 'tasks.projection.json'), { throwIfNoEntry: false });
  return read({ tasks: [], source: unreadable ? 'unreadable' : 'empty' }, null);
}

function hasRoadmapQueue(root) {
  return !['missing', 'unrecognized'].includes(roadmapQueue.read(root).source);
}

function readActiveTasks(root, tasks = workspaceTaskList(root).tasks) {
  return tasks
    .filter((t) => t && t.title && ['open', 'claimed'].includes(String(t.status || '').toLowerCase()))
    .filter((t) => !isInternalNextMoveTask(t))
    .map((t) => ({
      title: String(t.title).trim(),
      why: `task in flight (${t.status}${t.claimed_by ? `, ${t.claimed_by}` : ''})`,
      source: 'task',
      task_id: t.id || null,
      ...(t.claimed_at != null ? { claimed_at: t.claimed_at } : {}),
      ref: t.display_id || t.id || null,
      weight: WEIGHT.task,
    }));
}

function isInternalNextMoveTask(task) {
  const title = String(task?.title || '').trim();
  const tags = [task?.tag, ...(Array.isArray(task?.tags) ? task.tags : [])]
    .filter(Boolean)
    .map((tag) => String(tag).toLowerCase());
  return tags.includes('agent-xp') || /^mission xp\s*:/i.test(title);
}

// A generic move approval seeds the inbox. An Element proposal needs
// its own card, even if the roadmap repeats the title. Keep held rows
// in the activity snapshot so idle checks still see pending work.
function needsDecisionCard(task) {
  const meta = task?.metadata;
  return meta?.feed?.gate === 'before_start'
    || meta?.feed?.business_day != null
    || require('./task-decision').isDecisionTask(task)
    || (task?.status === 'open' && String(meta?.stage || '').toLowerCase() === 'plan');
}

function readHandledTaskTitles(root, tasks = workspaceTaskList(root).tasks) {
  return tasks
    .filter(t => {
      if (!t?.title) return false;
      const status = String(t.status || '').toLowerCase();
      return ['review', 'done'].includes(status) || (['open', 'claimed'].includes(status) && needsDecisionCard(t));
    })
    .map((t) => String(t.title).trim())
    .filter(Boolean);
}

function readJsonLines(file, onInvalid, accepts) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); }
  catch (error) {
    if (error.code !== 'ENOENT') onInvalid?.();
    return [];
  }
  if (!text) return [];
  return text.split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      let row;
      try { row = JSON.parse(line); } catch { onInvalid?.(); return null; }
      if (accepts && !accepts(row)) { onInvalid?.(); return null; }
      return row;
    })
    .filter(Boolean);
}

const DREAMS_FILE = ['.atris', 'state', 'dreams.jsonl'];
const DREAM_WINDOW_MS = 24 * 60 * 60 * 1000;

function dreamsPath(root) {
  return path.join(root, ...DREAMS_FILE);
}

function dreamTimestamp(row) {
  const parsed = Date.parse(String(row && row.ts || ''));
  return Number.isFinite(parsed) ? parsed : NaN;
}

function dreamCardId(row) {
  return moveId('dream', `${row?.ts || ''}:${row?.title || ''}:${row?.move || ''}`);
}

function readDreamCards(root, matches, now = new Date()) {
  const nowMs = now instanceof Date ? now.getTime() : Date.parse(String(now || ''));
  if (!Number.isFinite(nowMs)) return [];
  return readJsonLines(dreamsPath(root))
    .filter((row) => row && row.source === 'dream' && row.kind !== 'dream_noop' && matches(row))
    .filter((row) => !row.consumed_at)
    .filter((row) => {
      const ts = dreamTimestamp(row);
      return Number.isFinite(ts) && ts >= nowMs - DREAM_WINDOW_MS && ts <= nowMs + 5 * 60 * 1000;
    })
    .map((row) => ({
      id: dreamCardId(row),
      dream_id: dreamCardId(row),
      title: String(row.title || '').trim(),
      label: String(row.title || '').trim(),
      why: String(row.why || '').trim(),
      source: 'dream',
      kind: 'dream',
      weight: WEIGHT.dream,
      next_action: {
        type: 'dream_move',
        prompt: String(row.move || '').trim(),
      },
    }))
    .filter((card) => card.title && card.why && card.next_action.prompt);
}

function markDreamCardConsumed(root, card, stamp, reason = 'dealt') {
  if (!card || card.source !== 'dream') return false;
  const file = dreamsPath(root);
  const text = safeRead(file);
  if (!text) return false;
  const targetId = String(card.dream_id || card.id || '').trim();
  const at = stamp || new Date().toISOString();
  const { matches } = recommendationScope(root);
  let changed = false;
  const lines = text.split(/\r?\n/);
  const out = lines.map((line) => {
    if (!line.trim()) return line;
    let row;
    try { row = JSON.parse(line); } catch { return line; }
    if (!row || row.source !== 'dream' || row.consumed_at || !matches(row)) return line;
    if (dreamCardId(row) !== targetId) return line;
    changed = true;
    return JSON.stringify({ ...row, consumed_at: at, consumed_reason: reason });
  });
  if (changed) fs.writeFileSync(file, out.join('\n').replace(/\n*$/, '\n'), 'utf8');
  return changed;
}

function latestRecordsById(rows, idOf = (row) => row && row.id) {
  const latest = new Map();
  for (const row of rows) {
    const id = String(idOf(row) || '').trim();
    if (id) latest.set(id, row);
  }
  return latest;
}

function missionRecordId(mission) {
  return mission && (mission.id || mission.mission_id);
}

// A syntactically valid line can still hide work. In particular, converting
// an array ID to a string can overwrite a real mission with the same ID.
// Cloud receipts are identified separately by task_id in element-cloud-loops.
function journalEntry(row, id) {
  if (!row || typeof row !== 'object' || Array.isArray(row)) return false;
  return row.cloud === true || (typeof id === 'string' && !!id.trim())
    || (Number.isSafeInteger(id) && id > 0);
}

function readMissionRecords(root, onInvalid) {
  return readJsonLines(path.join(root, '.atris', 'state', 'missions.jsonl'), onInvalid,
    row => journalEntry(row, missionRecordId(row)));
}

function readWishRecords(root, onInvalid) {
  return readJsonLines(require('./wish-store').stateFile(root), onInvalid,
    row => journalEntry(row, row?.id || row?.wish_id));
}

function latestMissionRecords(root, rows = readMissionRecords(root)) {
  return latestRecordsById(rows, missionRecordId);
}

function missionVisibleTitle(mission) {
  return String(
    mission?.visible_goal?.desired_objective
      || mission?.goal?.visible_goal?.desired_objective
      || (typeof mission?.visible_goal === 'string' ? mission.visible_goal : '')
      || mission?.objective
      || ''
  ).trim();
}

// Mission journals include legacy terminal spellings. The loop card and
// next-action list must agree on which records have ended.
function missionEnded(mission) {
  const status = String(mission?.status || '').trim().toLowerCase();
  return ['complete', 'completed', 'done', 'stopped', 'cancelled', 'canceled'].includes(status);
}

function missionCheck(mission) {
  if (require('./receipt-evidence').failedEvidence(mission)) return false;
  // A current negative result outranks legacy copies of a previous pass.
  return [mission?.verifier_result?.passed, mission?.verifier_passed,
    mission?.result?.verifier_result?.passed, mission?.result?.passed,
    mission?.tick?.verifier_passed].find(value => typeof value === 'boolean');
}

function proofPathFromText(text) {
  const value = String(text || '');
  const quoted = value.match(/--proof\s+"([^"]+)"/);
  if (quoted) return quoted[1];
  const bare = value.match(/--proof\s+([^\s]+)/);
  return bare ? bare[1] : '';
}

function missionProofPath(mission) {
  return String(
    mission?.proof
      || mission?.receipt_path
      || mission?.result?.receipt_path
      || mission?.tick?.receipt_path
      || proofPathFromText(mission?.next_action)
      || ''
  ).trim();
}

function missionShortLabel(mission) {
  return shortRecordLabel(mission, missionVisibleTitle(mission), { wordLimit: 3 });
}

function readActionableMissionCards(root, missions = latestMissionRecords(root)) {
  return Array.from(missions.values())
    .filter((mission) => {
      const status = String(mission?.status || '').trim().toLowerCase();
      if (missionEnded(mission) || ['paused', 'blocked', 'failed'].includes(status)) return false;
      const passed = missionCheck(mission);
      if (passed === false) return false;
      const ready = status === 'ready' || status === 'proof_ready' || status === 'verifier-passed';
      return missionVisibleTitle(mission) && (ready || passed === true);
    })
    .map((mission) => {
      const proofPath = missionProofPath(mission);
      const id = missionRecordId(mission);
      return {
        title: missionVisibleTitle(mission),
        label: missionShortLabel(mission),
        why: proofPath && missionCheck(mission) === true ? 'proof passed and needs your review' : 'proof is ready and needs your review',
        source: 'mission',
        kind: 'mission_ready',
        ...(mission.last_tick_index != null ? { last_tick_index: mission.last_tick_index } : {}),
        status: 'waiting on you',
        ref: id || null,
        weight: WEIGHT.mission_ready,
        next_action: proofPath
          ? { type: 'mission_complete', mission_id: id, proof_path: proofPath }
          : { type: 'mission_review_prompt', mission_id: id },
      };
    });
}

function readActiveMissions(root, missions = latestMissionRecords(root)) {
  return Array.from(missions.values())
    .filter((m) => m && missionVisibleTitle(m) && !missionEnded(m) && String(m.status || '').trim().toLowerCase() !== 'paused')
    .map((m) => ({
      title: missionVisibleTitle(m),
      why: missionCheck(m) === false ? 'the latest check failed' : `active mission (${m.status || 'unknown'}${m.owner ? `, ${m.owner}` : ''})`,
      source: 'mission',
      ref: missionRecordId(m) || null,
      weight: m.status === 'blocked' ? WEIGHT.mission + 5 : WEIGHT.mission,
    }));
}

function latestWishStatus(wish, latestEvent) {
  return String((latestEvent && latestEvent.status) || wish?.status || '').toLowerCase();
}

function latestWishQuestions(wish, latestEvent) {
  return Array.isArray(latestEvent?.questions) ? latestEvent.questions : (Array.isArray(wish?.questions) ? wish.questions : []);
}

function latestWishHasAnswer(wish, latestEvent) {
  return eventAnswers(latestEvent || {}).length > 0;
}

function waitingWishNeed(questions = []) {
  return (Array.isArray(questions) ? questions : [])
    .map((question) => String(question || '').trim())
    .find(Boolean) || 'Answer the open question before I start.';
}

function wishShortLabel(wish) {
  return shortRecordLabel(wish, wish?.text || '', { wordLimit: 3 });
}

function readWaitingWishCards(root, wishes) {
  const latest = latestWishEventMap(root);
  return wishes
    .filter((wish) => {
      const latestEvent = latest.get(wish.id) || wish;
      return WAITING_INPUT_STATUSES.has(latestWishStatus(wish, latestEvent))
        && !latestWishHasAnswer(wish, latestEvent)
        && !wish.dispatched_at;
    })
    .map((wish) => {
      const latestEvent = latest.get(wish.id) || wish;
      const questions = latestWishQuestions(wish, latestEvent);
      const question = waitingWishNeed(questions);
      const label = wishShortLabel(wish);
      return {
        title: String(wish.text || '').trim(),
        label,
        why: `waiting on you: ${question}`,
        source: 'wish',
        kind: 'wish_waiting',
        status: 'waiting on you',
        ref: shortRecordRef(wish),
        wish_id: wish.id,
        weight: WEIGHT.wish_waiting,
        next_action: {
          type: 'wish_answer_prompt',
          wish_id: wish.id,
          label,
          question,
          prompt: 'atris wish answer "your words"',
        },
      };
    });
}

function wishHasReview(wish) {
  return Boolean(wish && (wish.reviewed || (Array.isArray(wish.reviews) && wish.reviews.length)));
}

function readUnreviewedShippedWishCards(root, missions, wishes) {
  const latest = latestWishEventMap(root);
  return wishes
    .filter((wish) => {
      if (!wish || !wish.id || wishHasReview(wish)) return false;
      const latestEvent = latest.get(wish.id) || wish;
      const status = latestWishStatus(wish, latestEvent);
      const mission = wish.mission_id ? missions.get(String(wish.mission_id)) : null;
      const missionStatus = String(mission?.status || '').toLowerCase();
      return ['complete', 'completed', 'done', 'shipped'].includes(status) || missionStatus === 'complete';
    })
    .map((wish) => {
      const label = wishShortLabel(wish);
      return {
        title: String(wish.text || '').trim(),
        label,
        why: 'done and waiting on your review',
        source: 'wish',
        kind: 'wish_review',
        status: 'waiting on you',
        ref: shortRecordRef(wish),
        wish_id: wish.id,
        weight: WEIGHT.wish_review,
        next_action: {
          type: 'wish_review_prompt',
          wish_id: wish.id,
          prompt: `atris wish review #${shortRecordRef(wish)} "your review"`,
        },
      };
    });
}

function activeEndgameTaskCount(root, tasks = readTasksProjection(root)) {
  return tasks.filter((t) => {
    if (!t) return false;
    const status = String(t.status || '').toLowerCase();
    const tags = [t.tag, ...(Array.isArray(t.tags) ? t.tags : [])].filter(Boolean).map((tag) => String(tag).toLowerCase());
    return tags.includes('endgame') && ['open', 'claimed', 'review'].includes(status);
  }).length;
}

function todoKeepsEndgameActive(root, tasks = readTasksProjection(root)) {
  const text = safeRead(path.join(root, 'atris', 'TODO.md'));
  if (!text) return true;
  if (activeEndgameTaskCount(root, tasks) > 0) return true;

  let sawEndgameHeader = false;
  let section = '';
  for (const raw of text.split(/\r?\n/)) {
    const heading = raw.match(/^##\s+(.+?)\s*$/);
    if (heading) {
      section = heading[1].trim().toLowerCase();
      if (section === 'endgame') sawEndgameHeader = true;
      continue;
    }
    if (!/\[endgame\]/i.test(raw)) continue;
    if (['backlog', 'in progress', 'review'].includes(section)) return true;
  }
  return !sawEndgameHeader;
}

function compiledGoal(root) {
  let state;
  try { state = JSON.parse(safeRead(path.join(root, 'atris', 'brain', 'state.json'))); }
  catch { return null; }
  const horizon = String(state?.endgame?.horizon || '').trim();
  if (!horizon) return null;
  const slug = state.endgame.slug;
  let closed = false;
  if (slug) {
    try {
      const cards = require('./scorecard').readScorecards(path.join(root, 'atris'));
      closed = cards.some(card => card.slug === slug);
    } catch {
      // No automatic repeat if the scorecard cannot be checked.
      closed = null;
    }
  }
  return { horizon, source: state.endgame.source, closed };
}

function readEndgameMove(root, tasks = readTasksProjection(root)) {
  if (!todoKeepsEndgameActive(root, tasks)) return [];
  const goal = compiledGoal(root);
  if (goal?.closed !== false) return [];
  const { horizon, source } = goal;
  return [{
    title: horizon,
    why: source ? `endgame: ${source}` : 'endgame horizon from compiled brain',
    source: 'endgame',
    weight: WEIGHT.endgame,
  }];
}

function inboxItemsFrom(text) {
  return parseInboxTitles(text)
    .map(cleanInboxMoveTitle)
    .filter(Boolean)
    .map((title) => ({ title, why: 'fresh idea in today\'s inbox', source: 'inbox', weight: WEIGHT.inbox }));
}

// Most recent journal under atris/logs/YYYY/, parsed for ## Inbox items. Used to
// SURFACE ideas in `atris moves`.
function latestInboxItems(root) {
  const logsDir = path.join(root, 'atris', 'logs');
  let years;
  try { years = fs.readdirSync(logsDir).filter((d) => /^\d{4}$/.test(d)).sort(); } catch { return []; }
  if (!years.length) return [];
  const yearDir = path.join(logsDir, years[years.length - 1]);
  let files;
  try { files = fs.readdirSync(yearDir).filter((f) => /^\d{4}-\d{2}-\d{2}\.md$/.test(f)).sort(); } catch { return []; }
  if (!files.length) return [];
  return inboxItemsFrom(safeRead(path.join(yearDir, files[files.length - 1])));
}

// TODAY's journal inbox only. The loop's work gate and the seed-suppression must
// read the SAME file the seeder writes (today's), or a prior-day duplicate makes
// them disagree. Returns [] if today's file is absent.
function readJournal(file) {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return '';
  if (!stat.isFile() || stat.nlink !== 1) throw Error('Check today’s journal file.');
  return fs.readFileSync(file, { encoding: 'utf8', flag: fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW });
}

function todayInboxItems(root) {
  return inboxItemsFrom(readJournal(todayLogFile(root).file));
}

function unreadableTaskMetadata(task) {
  const metadata = task?.metadata;
  return task?.metadata_unreadable || (metadata != null && (typeof metadata !== 'object' || Array.isArray(metadata)));
}

// An unavailable source cannot establish that the project is idle. Keep the
// same snapshot for the active task check and completed-title suppression.
function moveTaskSnapshot(root, snapshot) {
  try { snapshot ||= workspaceTaskList(root); } catch { /* unavailable below */ }
  if (!Array.isArray(snapshot?.tasks) || snapshot.source === 'unreadable' ||
      snapshot.tasks.some(t => unreadableTaskMetadata(t) && ['open', 'claimed', 'review'].includes(norm(t.status)))) {
    return { reason: 'tasks_unavailable', message: 'Could not read the task list. Restore access and retry.' };
  }
  return snapshot;
}

function moveInputs(root, snapshot) {
  const tasks = moveTaskSnapshot(root, snapshot);
  return tasks.reason ? tasks : decisionIssue(root) || tasks;
}

function loopInputs(root, snapshot) {
  snapshot = moveInputs(root, snapshot);
  if (snapshot.reason) return snapshot;
  try { return { ...snapshot, inbox: todayInboxItems(root) }; }
  catch { return { reason: 'inbox_unavailable', message: 'Could not read today’s inbox. Check the journal file and retry.' }; }
}

// Keep the full activity snapshot intact. Only suggestions and the rows
// that can suppress them belong to the selected business. Older records
// without scope tags remain local to the checkout.
function recommendationScope(root) {
  const binding = require('./mission-core').readBusinessBinding(root);
  const keys = [binding?.business_id || '', binding?.workspace_id || ''];
  const scope = keys.some(Boolean)
    ? require('node:crypto').createHash('sha256').update(JSON.stringify(keys)).digest('hex').slice(0, 16)
    : '';
  const matches = row => {
    if (unreadableTaskMetadata(row)) return false;
    for (const key of ['business_id', 'workspace_id']) {
      for (const value of [row?.[key], row?.metadata?.[key]]) {
        if (value != null && value !== '' && value !== binding?.[key]) return false;
      }
    }
    return true;
  };
  return { matches, scope };
}

// Parse each shared big file (tasks projection, missions log) exactly once per
// call and thread the result to every reader that needs it.
function gatherCandidates(root, { tasks, matches, reserved = [] }) {
  const all = latestMissionRecords(root);
  const missions = new Map([...all].filter(([, mission]) => matches(mission)));
  const wishes = readWishes(root).filter(wish => matches(wish)
    && (!wish.mission_id || matches(all.get(String(wish.mission_id)))));
  // Parking a review must not reveal a second generic card for that mission.
  const reviews = readActionableMissionCards(root, missions);
  const reviewing = new Set(reviews.map(card => card.ref));
  // Approval seeds the inbox by title. A second ordinary row must not
  // create a route around a pending decision in this business.
  const held = new Set(tasks.filter(t => t && ['open', 'claimed', 'review'].includes(norm(t.status)) &&
    needsDecisionCard(t)).map(t => titleKey(t.title)));
  for (const title of reserved) held.add(titleKey(title));
  return [
    ...readWaitingWishCards(root, wishes),
    ...reviews,
    ...readDreamCards(root, matches),
    ...readRoadmapOpenItems(root),
    ...readActiveMissions(root, missions).filter(card => !reviewing.has(card.ref)),
    ...readEndgameMove(root, tasks),
    ...readActiveTasks(root, tasks.filter(task => task && !held.has(titleKey(task.title)))),
    ...latestInboxItems(root),
    ...readUnreviewedShippedWishCards(root, missions, wishes),
  ];
}

// Two real records can share a title. Keep the old title ID for reading
// decision history, but never accept it as a fresh selection of a record.
function recordMoveId(card, fallback) {
  const record = card.task_id || card.wish_id || (card.source === 'mission' && card.ref);
  if (!record) return fallback;
  const identity = [fallback, card.source, record, card.title, card.kind, card.why,
    card.claimed_at, card.last_tick_index, card.next_action];
  return 'm_' + require('node:crypto').createHash('sha256')
    .update(JSON.stringify(identity)).digest('hex').slice(0, 20);
}

// Pure ranking: drop killed/approved, sort by weight, then dedupe by title
// (keeping the highest-weight copy), take `limit`.
//
// Suppression: the exact move the operator acted on is dropped by id. Titles are
// only suppressed for IDEAS (roadmap/inbox), never for a real `task`, so killing
// or approving an idea can't hide a genuine in-flight task that happens to share
// the title.
function pickNextMoves(candidates, {
  limit = 3,
  killedIds = [],
  killedTitles = [],
  approvedIds = [],
  approvedTitles = [],
  handledTaskTitles = [],
  scope = '',
} = {}) {
  const blockedIds = new Set([...killedIds, ...approvedIds]);
  const blockedTitles = new Set([...killedTitles, ...approvedTitles].map(titleKey));
  const handledTitles = new Set(handledTaskTitles.map(titleKey));
  const seen = new Set();
  return candidates
    .map((c) => {
      const id = c.id || moveId(c.source, c.title);
      const scoped = scope ? id + '_' + scope : id;
      return { ...c, id: recordMoveId(c, scoped), _legacyId: id, _scopedId: scoped, _key: titleKey(c.title) };
    })
    .filter((c) => {
      if (!c._key) return false;
      if (blockedIds.has(c.id) || blockedIds.has(c._legacyId) || blockedIds.has(c._scopedId)) return false;
      if (c.source !== 'task' && !c.next_action && blockedTitles.has(c._key)) return false;
      if (c.source !== 'task' && !c.next_action && handledTitles.has(c._key)) return false;
      return true;
    })
    .sort((a, b) => (b.weight || 0) - (a.weight || 0))
    .filter((c) => {
      if (seen.has(c._key)) return false;
      seen.add(c._key);
      return true;
    })
    .map(({ _key, _legacyId, _scopedId, ...c }) => c)
    .slice(0, limit);
}

const NEXT_PARKED_FILE = ['.atris', 'state', 'next_parked.jsonl'];

function nextParkedPath(root) {
  return path.join(root, ...NEXT_PARKED_FILE);
}

function readNextParked(root = process.cwd()) {
  return readJsonLines(nextParkedPath(root));
}

function parkedNextIds(root = process.cwd()) {
  return readNextParked(root)
    .map((row) => String(row && row.id || '').trim())
    .filter(Boolean);
}

function parkNextCard(root, card, stamp) {
  const file = nextParkedPath(root);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const row = {
    id: card.id,
    label: card.label || card.title,
    title: card.title,
    source: card.source,
    kind: card.kind || null,
    status: card.status || null,
    at: stamp || new Date().toISOString(),
  };
  fs.appendFileSync(file, `${JSON.stringify(row)}\n`, 'utf8');
  markDreamCardConsumed(root, card, row.at, 'parked');
  return row;
}

function nextCards(root = process.cwd(), limit = 1, options = {}) {
  const { matches, scope } = recommendationScope(root);
  const decisions = readDecisions(root, scope);
  if (decisions.reason) return [];
  const { killedIds, killedTitles, approvedIds, approvedTitles } = decisions;
  const inputs = moveTaskSnapshot(root, options.inputs);
  if (inputs.reason) return [];
  const tasks = inputs.tasks.filter(matches);
  const handledTaskTitles = readHandledTaskTitles(root, tasks);
  const parkedIds = options.includeParked ? [] : parkedNextIds(root);
  const skipIds = Array.isArray(options.skipIds) ? options.skipIds : [];
  return pickNextMoves(gatherCandidates(root, { tasks, matches }), {
    limit, scope,
    killedIds: [...killedIds, ...parkedIds, ...skipIds],
    killedTitles,
    approvedIds,
    approvedTitles,
    handledTaskTitles,
  });
}

function cleanSuggestedTargetTitle(text) {
  const clean = String(text || '')
    .replace(/[`*_#>]+/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[.!?:;,]+$/g, '');
  if (!clean) return '';
  return clean.charAt(0).toUpperCase() + clean.slice(1);
}

// Compare generated follow-ups using the same cleanup reports apply to titles.
// Explicit tasks and newly opened roadmap entries are still eligible.
function automaticSuggestionReason(root) {
  const { done, claimed } = roadmapItemsByState(root);
  const key = title => titleKey(cleanSuggestedTargetTitle(title));
  const unavailable = new Set([...done, ...claimed].map(key));
  const goal = compiledGoal(root);
  const retired = goal && goal.closed !== false ? key(goal.horizon) : '';
  return title => {
    const target = key(title);
    if (unavailable.has(target)) return 'already claimed or finished on the roadmap';
    if (retired && target === retired) return goal.closed ? 'goal already closed' : 'could not check the goal scorecard';
    return '';
  };
}

function suggestedTargetFromReportText(text) {
  const { lines } = roadmapQueue.proseLines(String(text || ''));
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const match = lines[index].line.match(/^\s*Suggested target:\s*(.+?)\s*$/i);
    if (match) return cleanSuggestedTargetTitle(roadmapQueue.openSuggestion(match[1]));
  }
  return null;
}

function latestSuggestedTarget(root = process.cwd()) {
  const reportsDir = path.join(root, 'atris', 'reports');
  let files;
  try {
    files = fs.readdirSync(reportsDir).filter((file) => /\.md$/i.test(file)).sort().reverse();
  } catch {
    return '';
  }
  for (const file of files) {
    const target = suggestedTargetFromReportText(safeRead(path.join(reportsDir, file)));
    if (target !== null) return target;
  }
  return '';
}

// Only suppress narrow, generated housekeeping suggestions. A person can
// still request a documentation or formatting change through the roadmap.
function cosmeticSuggestion(title) {
  return /^(?:reformat|restyle|polish|tidy(?: up)?) (?:the )?(?:readme(?:\.md)?|documentation|docs?)(?: (?:headings?|whitespace|spacing|formatting))?[.!]?$/i.test(titleKey(title));
}

function addMissionOnlyFallback(moves, limit, root, filters) {
  if (!Array.isArray(moves) || moves.length !== 1 || limit <= 1) return moves;
  const mission = moves[0];
  if (!mission || mission.source !== 'mission') return moves;
  const suggested = latestSuggestedTarget(root);
  if (cosmeticSuggestion(suggested) || (suggested && automaticSuggestionReason(root)(suggested))) return moves;
  const target = suggested && !isGenericInboxPlaceholder(suggested)
    ? suggested
    : SELF_IMPROVEMENT_SEED_TITLE;
  const fallback = pickNextMoves([
    {
      title: target,
      why: target === SELF_IMPROVEMENT_SEED_TITLE
        ? 'active mission has no concrete task queued'
        : 'latest proof timeline suggested this self-improvement target',
      source: 'mission',
      ref: mission.ref || null,
      weight: WEIGHT.mission - 35,
      id: moveId('mission', target),
    },
  ], filters);
  return [...moves, ...fallback].slice(0, limit);
}

const DECISIONS_FILE = ['.atris', 'state', 'moves.decisions.jsonl'];

function decisionsPath(root) {
  return path.join(root, ...DECISIONS_FILE);
}

// A missing file is a fresh workspace. A broken one may contain a veto.
function decisionHistory(root) {
  try {
    const file = decisionsPath(root);
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!stat) return { rows: [], separator: '' };
    if (!stat.isFile() || stat.nlink !== 1) throw Error();
    const bytes = fs.readFileSync(file, { flag: fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW });
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    const rows = text.split(/\r?\n/).filter(line => line.trim()).map(line => JSON.parse(line));
    for (const row of rows) {
      if (!['approve', 'kill'].includes(row?.decision) || typeof row.title !== 'string' || !row.title.trim()
          || (row.scope != null && typeof row.scope !== 'string')) throw Error();
    }
    return { rows, separator: text && !text.endsWith('\n') ? '\n' : '' };
  } catch {
    return { reason: 'decisions_unavailable', message: 'Could not verify previous choices. Check .atris/state/moves.decisions.jsonl and retry.' };
  }
}

function decisionIssue(root) {
  const history = decisionHistory(root);
  return history.reason ? history : null;
}

function readDecisions(root = process.cwd(), scope = recommendationScope(root).scope) {
  const history = decisionHistory(root);
  if (history.reason) return history;
  const rows = history.rows.filter(row => !row.scope || row.scope === scope);
  const idsFor = (decision) => rows.filter((r) => r.decision === decision).map((r) => r.id);
  const titlesFor = (decision) => rows.filter((r) => r.decision === decision).map((r) => norm(r.title));
  return {
    killedIds: idsFor('kill'),
    killedTitles: titlesFor('kill'),
    approvedIds: idsFor('approve'),
    approvedTitles: titlesFor('approve'),
  };
}

function recordDecision(root, move, decision, stamp) {
  const p = decisionsPath(root);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const { scope } = recommendationScope(root);
  const row = { id: move.id, title: move.title, source: move.source, decision, at: stamp || null,
    ...(scope ? { scope } : {}) };
  const history = decisionHistory(root);
  if (history.reason) throw Error(history.message);
  fs.appendFileSync(p, history.separator + JSON.stringify(row) + '\n', {
    flag: fs.constants.O_CREAT | fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_NOFOLLOW,
  });
  markDreamCardConsumed(root, move, stamp, decision);
  return row;
}

function todayLogFile(root, date = new Date()) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  const dateFormatted = `${y}-${m}-${d}`;
  return { file: path.join(root, 'atris', 'logs', String(y), `${dateFormatted}.md`), dateFormatted };
}

// The canonical day-journal sections every reader expects (status, analytics,
// section parsers). Mirrors lib/journal.js createLogFile, minus the em dash in
// its title, so a journal first created by the idle-seed path is not malformed.
function canonicalJournal(dateFormatted) {
  return `# Log ${dateFormatted}\n\n## Handoff\n\n---\n\n## Completed ✅\n\n---\n\n## In Progress 🔄\n\n---\n\n## Backlog\n\n---\n\n## Notes\n\n---\n\n## Inbox\n\n`;
}

// Seed an approved move into today's inbox so the loop's hasWork() finds it.
// Idempotent by title: if the same title is already in today's inbox, it is not
// appended again (so a retry or a concurrent cycle cannot duplicate it).
function seedInboxFromMove(root, move, date) {
  const { file, dateFormatted } = todayLogFile(root, date);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  let content = readJournal(file);
  if (!content) {
    content = canonicalJournal(dateFormatted);
  }
  if (!/##\s+Inbox/i.test(content)) {
    content = content.replace(/^(#.*\n)/, `$1\n## Inbox\n`);
    if (!/##\s+Inbox/i.test(content)) content += `\n## Inbox\n`;
  }
  // A hand-written heading at EOF still needs a line for the new item.
  if (!content.endsWith('\n')) content += '\n';
  const target = norm(move.title);
  if (parseInboxTitles(content).some((t) => norm(t) === target)) {
    return { file, line: null, nextId: null, alreadyPresent: true };
  }
  const existingIds = (content.match(/-\s*\*\*I(\d+):/g) || []).map((m2) => parseInt(m2.match(/I(\d+)/)[1], 10));
  const nextId = existingIds.length ? Math.max(...existingIds) + 1 : 1;
  const line = `- **I${nextId}:** ${move.title}`;
  // Insert right after the Inbox header line only (do not consume blank lines or
  // following sections). Use a function replacer so a title containing $ tokens
  // ($1, $&, $$) is inserted literally, not interpreted as a replacement pattern.
  content = content.replace(/(##\s+Inbox[^\n]*\r?\n)/i, (m) => `${m}${line}\n`);
  fs.writeFileSync(file, content, 'utf8');
  return { file, line, nextId };
}

// Claim an open ROADMAP item for the loop by flipping its `- [ ]` to `- [~]`
// (claimed, in flight) WITHIN the "## Open loop items" section only. This is the
// single source of truth for "the loop took this on": readRoadmapOpenItems only
// returns `- [ ]`, so a claimed item is excluded, and the work gate and the seed
// picker stay in agreement. Scoped to the section so a same-titled `- [ ]` in
// another section (Big jobs, an example block) is never flipped by mistake.
// `- [~]` is distinct from human `- [x]` (done) so a reader is not misled.
function claimRoadmapItem(root, title) {
  const { rows, text, file, source } = roadmapQueue.read(root);
  if (source !== 'ready') return false;
  const key = roadmapQueue.titleKey(title);
  const row = rows.find(r => r.state === 'open' && norm(r.title) === norm(title)) ||
    rows.find(r => r.state === 'open' && roadmapQueue.titleKey(r.title) === key);
  if (!row) return false;
  return roadmapQueue.save(file, text, text.slice(0, row.offset) + '~' + text.slice(row.offset + 1));
}

// Add one bounded item to the "## Open loop items" section so the loop (and
// `atris moves`) will pursue it: messy input straight into the working queue,
// no markdown editing. Creates ROADMAP.md and the section if missing. Dedups
// against existing OPEN items only (a done/claimed one can be re-added).
function addRoadmapItem(root, text) {
  // Collapse any whitespace/newlines to single spaces (a multi-line title would
  // break the markdown line) and strip a leading bullet/checkbox the user may
  // have pasted, so the item is exactly one well-formed `- [ ]` line.
  const title = String(text || '').replace(/\s+/g, ' ').trim().replace(/^- \[[ x~]\]\s*/, '').replace(/^- /, '').trim();
  if (!title) return { added: false, reason: 'empty', title: null };
  const entry = '- [ ] ' + title;
  if (roadmapQueue.proseLines(entry).lines[0]?.line !== entry) {
    return { added: false, reason: 'use a visible title without hidden comments', title };
  }
  const { source, text: original, file, rows, start } = roadmapQueue.read(root);
  if (['ambiguous', 'unreadable', 'incomplete'].includes(source)) {
    return { added: false, reason: 'check ROADMAP.md before adding work', title };
  }
  if (rows.some(r => r.state === 'open' && roadmapQueue.titleKey(r.title) === roadmapQueue.titleKey(title))) {
    return { added: false, alreadyPresent: true, reason: 'already an open item', title };
  }
  const content = original || '# Roadmap\n';
  const newline = content.includes('\r\n') ? '\r\n' : '\n';
  let before = start == null ? content : content.slice(0, start);
  if (!before.endsWith('\n')) before += newline;
  if (start == null) before += newline + '## Open loop items' + newline;
  const updated = before + newline + entry + newline + (start == null ? '' : content.slice(start));
  if (!roadmapQueue.save(file, original, updated)) return { added: false, reason: 'check ROADMAP.md before adding work', title };
  return { added: true, title };
}

// Group the Open loop items by state: queued `- [ ]`, in-flight `- [~]` (claimed
// by the loop), done `- [x]`. The evidence for a loop report.
function roadmapItemsByState(root) {
  return roadmapQueue.progress(root).roadmap;
}

// Caller holds the selection lock. Only suppress the move after both
// writes succeed. A retry after a partial claim reuses the inbox entry.
function approveInboxMove(root, move, stamp) {
  const seeded = seedInboxFromMove(root, move);
  if (move.source === 'roadmap' && !claimRoadmapItem(root, move.title)) {
    return { ok: false, message: 'the inbox has the move, but the roadmap claim failed. check ROADMAP.md and retry.' };
  }
  recordDecision(root, move, 'approve', stamp);
  return { ok: true, alreadyPresent: seeded.alreadyPresent };
}

// Local runs seed the journal while create-next delegates directly. Both
// paths must reserve the choice before checking whether the project is idle.
function acquireLoopSelection(root) {
  return require('./file-lock').acquireFileLock(path.join(root, '.atris', 'state', 'loop-selection.lock'));
}

// The top open ROADMAP item the loop has not already handled. Claimed items are
// marked `- [~]` (so readRoadmapOpenItems drops them); this also skips anything
// already in TODAY's inbox or killed/approved, so an idle loop advances to the
// next item each cycle. todayInboxItems (not latestInboxItems) so the picker, the
// work gate, and the seeder all read the same file. Root-explicit and pure of
// cwd, so it is testable without a live runner.
function pickRoadmapSeed(root = process.cwd(), inputs = loopInputs(root)) {
  if (inputs.reason) return null;
  const items = readRoadmapOpenItems(root);
  if (!items.length) return null;
  const inbox = inputs.inbox.map((i) => norm(i.title));
  const decisions = readDecisions(root);
  if (decisions.reason) return null;
  const { killedTitles, approvedTitles } = decisions;
  const handled = readHandledTaskTitles(root, inputs.tasks.filter(recommendationScope(root).matches));
  const blocked = new Set([...inbox, ...killedTitles, ...approvedTitles, ...handled].map(titleKey));
  return items.find(it => !blocked.has(titleKey(it.title))) || null;
}

// Shared "3 next moves" recipe used by both `atris moves` and `atris activate`,
// so the ranking inputs live in one place.
function nextMoves(root = process.cwd(), limit = 3, inputs) {
  const snapshot = moveTaskSnapshot(root, inputs);
  if (snapshot.reason) return [];
  const { matches, scope } = recommendationScope(root);
  const decisions = readDecisions(root, scope);
  if (decisions.reason) return [];
  const { killedIds, killedTitles, approvedIds, approvedTitles } = decisions;
  const tasks = snapshot.tasks.filter(matches);
  // The owner brief also lists older jobs that exist only in its local
  // history. A current record wins on either identity or normalized title.
  if (snapshot.source === 'live' && snapshot.savedTasks?.length) {
    const ids = new Set(snapshot.tasks.map(t => t.id));
    const titles = new Set(tasks.map(t => titleKey(t.title)));
    for (const row of snapshot.savedTasks) {
      if (row && matches(row) && !ids.has(row.id) && !titles.has(titleKey(row.title))) tasks.push(row);
    }
  }
  // A task already on the owner's decision list is not a new assignment.
  const reserved = snapshot.heldTaskIds ? tasks.filter(t => t && snapshot.heldTaskIds.has(t.id)).map(t => t.title) : [];
  const handledTaskTitles = readHandledTaskTitles(root, tasks).concat(reserved);
  const filters = { limit, scope, killedIds, killedTitles, approvedIds, approvedTitles, handledTaskTitles };
  const picked = pickNextMoves(gatherCandidates(root, { tasks, matches, reserved }), filters);
  return addMissionOnlyFallback(picked, limit, root, filters);
}

module.exports = {
  workspaceTaskList,
  recommendationScope,
  needsDecisionCard,
  withWorkspaceTasks,
  hasRoadmapQueue,
  moveId,
  norm,
  isGenericInboxPlaceholder,
  SELF_IMPROVEMENT_SEED_TITLE,
  latestSuggestedTarget,
  readRoadmapOpenItems,
  markDreamCardConsumed,
  readEndgameMove,
  readHandledTaskTitles,
  readActiveTasks,
  readMissionRecords,
  readWishRecords,
  latestMissionRecords,
  missionEnded,
  missionCheck,
  missionVisibleTitle,
  readTaskProjectionFile,
  moveTaskSnapshot,
  readTasksProjection,
  latestInboxItems,
  todayInboxItems,
  moveInputs,
  loopInputs,
  pickNextMoves,
  parkNextCard,
  nextCards,
  nextMoves,
  readDecisions,
  cosmeticSuggestion,
  automaticSuggestionReason,
  recordDecision,
  seedInboxFromMove,
  approveInboxMove,
  acquireLoopSelection,
  pickRoadmapSeed,
  claimRoadmapItem,
  addRoadmapItem,
  roadmapItemsByState,
  todayLogFile,
};
