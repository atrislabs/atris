'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { stateHome } = require('./state-home');
const { spawnSync } = require('child_process');
const { isGenericScratchRoot } = require('./scratch-root');
const { resolveDefaultVerifier, suggestedPytest } = require('./default-verifier');
const { nonFalsifyingIssue } = require('./accept-verify-gate');
const { reconcileTaskRows } = require('./next-work-context');

const FIRST_USE_COMMAND = 'atris "help me choose the first useful step for this project"';
const FIRST_TALK_ASK = 'what do you want here';
const ADD_TEST_COMMAND = 'atris "add a test for the claimed task"';
const LATER_NOTE_FILE = '.atris-later';
const BARE_ATRIS_FLAGS = new Set(['--yes', '-y', '--json', '--verbose']);
const NOT_A_PERSON = new Set([
  'root', 'node', 'ubuntu', 'admin', 'nobody', 'www', 'daemon', 'guest',
  'test', 'user', 'operator', 'tmp', 'temp', 'atris',
]);

function clip(value, max = 72) {
  const text = String(value || '').replace(/\s+/g, ' ').trim();
  if (!text) return '';
  if (text.length <= max) return text;
  const slice = text.slice(0, Math.max(0, max - 3));
  const lastSpace = slice.lastIndexOf(' ');
  const body = lastSpace > 0 ? slice.slice(0, lastSpace) : slice;
  return `${body.replace(/[\s,;:.!?-]+$/, '')}...`;
}

function isBareAtrisFlag(token) {
  return BARE_ATRIS_FLAGS.has(String(token || ''));
}

function givenNameFrom(raw) {
  const text = String(raw || '').replace(/\s+/g, ' ').trim();
  if (!text) return '';
  const handle = text.includes('@') ? text.split('@')[0] : text;
  const first = handle.split(/[._+\s/-]/)[0].replace(/\d+$/g, '');
  if (!/^[A-Za-z][A-Za-z'-]{1,15}$/.test(first)) return '';
  const name = first.toLowerCase();
  if (NOT_A_PERSON.has(name)) return '';
  return name;
}

function unixUser(env = process.env) {
  const raw = String(env.USER || env.LOGNAME || '').trim();
  let name = raw.split(/[\\/]/).pop();
  if (!name) {
    try {
      name = String(os.userInfo().username || '').trim();
    } catch {
      name = '';
    }
  }
  if (!name || NOT_A_PERSON.has(name.toLowerCase())) return '';
  return name;
}

function loadSavedAccount() {
  try {
    const file = path.join(stateHome(), '.atris', 'credentials.json');
    if (!fs.existsSync(file)) return null;
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function personName(env = process.env, account) {
  const fromOperator = givenNameFrom(env.ATRIS_OPERATOR);
  if (fromOperator) return fromOperator;
  const saved = account !== undefined ? account : loadSavedAccount();
  if (saved) {
    const fromAccount = givenNameFrom(saved.name || saved.display_name || saved.username || saved.handle)
      || givenNameFrom(saved.email);
    if (fromAccount) return fromAccount;
  }
  return givenNameFrom(env.USER || env.LOGNAME) || unixUser(env);
}

function isThrowawayFolderName(name) {
  const text = String(name || '');
  if (/^(tmp|temp|atris-)/i.test(text)) return true;
  if (/^[0-9a-f]{8,}$/i.test(text)) return true;
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(text);
}

function isScratchFolder(root = process.cwd()) {
  const resolved = path.resolve(root || '.');
  const name = path.basename(resolved);
  if (isThrowawayFolderName(name)) return true;
  // /tmp, /private/tmp, /var/tmp, and os.tmpdir() are rooms, not project parents.
  return isGenericScratchRoot(resolved);
}

function folderName(root = process.cwd()) {
  const name = path.basename(path.resolve(root || '.'));
  if (!name || name === '.' || name === path.sep) return 'this folder';
  if (isScratchFolder(root)) return 'this folder';
  return name;
}

function greet(person) {
  return person ? `hey ${person}, ` : '';
}

function firstTalkCommand(_folder = 'this folder') {
  return `atris "${FIRST_TALK_ASK}?"`;
}

function isFirstTalkLine(value) {
  const text = String(value || '')
    .trim()
    .replace(/^atris\s+/i, '')
    .replace(/^["']+|["']+$/g, '')
    .toLowerCase()
    .replace(/[?.!]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return text === FIRST_TALK_ASK;
}

function hasLiveWork({
  task = null,
  backlogCount = 0,
  wipCount = 0,
  inboxCount = 0,
} = {}) {
  return Boolean(task || backlogCount > 0 || wipCount > 0 || inboxCount > 0);
}

// The first task every new folder gets is written for agents ("Generate
// MAP.md, scan codebase, ..."). A person sees what it means instead.
function plainTitle(title) {
  const text = String(title || '');
  return /^\s*generate map\.md\b/i.test(text) ? 'map this folder so agents can find things' : text;
}

function softTitle(title) {
  const text = plainTitle(title).replace(/\s+/g, ' ').trim();
  if (!text) return '';
  let shortened = text;
  if (text.length > 60) {
    const part = text.slice(0, 57);
    const boundary = part.lastIndexOf(' ');
    shortened = `${(boundary > 0 ? part.slice(0, boundary) : part).replace(/[.,;:!?]+$/g, '')}...`;
  } else {
    shortened = text.replace(/[.,;:!?]+$/g, '');
  }
  return `"${shortened.toLowerCase()}"`;
}

// The greeting is two lines: what is already here, then one command. The
// command sits alone on its line so it can be copied and pasted as is.
function nextLine(command) {
  return `next: ${command}`;
}

function taskRef(task) {
  const ref = task && (task.display_id || task.legacy_ref || '');
  return String(ref || '').trim();
}

function newest(tasks) {
  return [...(Array.isArray(tasks) ? tasks : [])].sort((a, b) => (
    Number(b && (b.updated_at || b.created_at) || 0)
    - Number(a && (a.updated_at || a.created_at) || 0)
  ))[0] || null;
}

function isCertifiedReview(task) {
  const review = task && task.review || {};
  const metadata = task && task.metadata || {};
  if (review.agent_certified === true || metadata.agent_certified === true) return true;
  return Number(review.agent_review_pass_count || metadata.agent_review_pass_count || 0) >= 2;
}

function isActionableTask(task) {
  const status = task && task.status;
  return status === 'open' || status === 'claimed' || status === 'review';
}

function titlesFromTodoSection(root, section) {
  try {
    const text = fs.readFileSync(path.join(root, 'atris', 'TODO.md'), 'utf8');
    const match = String(text).match(new RegExp(`##\\s+${section}\\n([\\s\\S]*?)(?=\\n##|$)`, 'i'));
    if (!match) return null;
    const body = String(match[1] || '').trim();
    if (!body || /\(empty|\(see /i.test(body)) return [];
    return require('./todo-fallback').parseSection(text, section).map(task => task.title);
  } catch {
    return null;
  }
}

// A fresh clone has the rendered task list but not the task database, which
// never leaves the machine it was made on. Saying "no tasks" there hides
// real work, so name the file. Null once this workspace has any task record.
function unloadedTodo(root = process.cwd()) {
  try {
    const taskDb = require('./task-db');
    const workspaceRoot = taskDb.workspaceRoot(root);
    if (fs.existsSync(taskDb.getDbPath())
      && taskDb.listTasks(taskDb.open(), { workspaceRoot, limit: 1 }).length) return null;
    const file = path.join(workspaceRoot, 'atris', 'TODO.md');
    const todo = require('./todo-fallback').parseTodoFile(file);
    const count = todo.backlog.length + todo.inProgress.length + todo.review.length;
    if (!count) return null;
    const command = 'atris task setup --import-todo';
    return {
      path: 'atris/TODO.md', count, command,
      rendered: fs.readFileSync(file, 'utf8').includes('Regenerated from durable Atris task state'),
      message: `This copy has no task records of its own, but atris/TODO.md lists ${count} task${count === 1 ? '' : 's'}. Read that file, or load it with: ${command}`,
    };
  } catch {
    return null;
  }
}

function loadLocalTaskState(root = process.cwd(), { taskIds = [], includeAllActive = false } = {}) {
  let dbRows = [];
  let lookup = () => null;
  let databaseRead = false;
  try {
    const taskDb = require('./task-db');
    // Reading never creates the db, so a first look writes nothing.
    if (!fs.existsSync(taskDb.getDbPath())) throw new Error('no task db yet');
    const db = taskDb.open();
    const workspaceRoot = taskDb.workspaceRoot(root);
    // The visible window must not become a new numbering universe. Task
    // commands resolve these references against the complete workspace.
    const refRows = taskDb.listTasks(db, { flagUnreadable: true, workspaceRoot });
    const rows = includeAllActive
      ? refRows.filter((row) => ['open', 'claimed', 'review'].includes(row.status))
      : taskDb.listTasks(db, { flagUnreadable: true, workspaceRoot, limit: 200 });
    // Busy queues must not crowd the last outcomes out of the handoff.
    const recent = ['done', 'failed'].flatMap((status) => taskDb.listTasks(db, { flagUnreadable: true, workspaceRoot, status, limit: 3, orderBy: 'updated_at' }));
    const seen = new Set(rows.map((row) => row.id));
    rows.push(...recent.filter((row) => !seen.has(row.id)));
    if (Array.isArray(rows) && rows.length) dbRows = taskDb.withTaskDisplayRefs(rows, refRows);
    databaseRead = true;
    lookup = (id) => {
      const row = taskDb.getTask(db, id);
      // A foreign id in a damaged projection is not this workspace's work.
      if (row && !taskDb.rowInWorkspace(row, workspaceRoot)) return false;
      return row ? taskDb.withTaskDisplayRefs([row], refRows)[0] : null;
    };
    // A shortlist is an output budget, not authority to invent a bound job.
    for (const id of taskIds.slice(0, 8)) {
      if (dbRows.some((row) => row.id === id || (includeAllActive && row.display_id === id))) continue;
      const row = lookup(id) || (includeAllActive
        ? taskDb.withTaskDisplayRefs(refRows, refRows).find((item) => item.display_id === id)
        : null);
      if (row) dbRows.push(row);
    }
  } catch {
    // Fall through to the local projection. Tests and fresh folders often have no db.
  }
  if (dbRows.some(isActionableTask)) return { tasks: dbRows, source: 'database' };
  try {
    const parsed = require('./next-moves').readTaskProjectionFile(root);
    if (!parsed) return { tasks: dbRows, source: databaseRead ? 'database' : 'none' };
    if (parsed.workspace_root && path.resolve(parsed.workspace_root) !== path.resolve(require('./task-db').workspaceRoot(root))) {
      return { tasks: dbRows, source: databaseRead ? 'database' : 'none' };
    }
    const projected = parsed.tasks;
    if (projected.some(row => !row || typeof row.title !== 'string' || !row.title.trim() ||
        typeof row.status !== 'string' || !row.status.trim())) throw Error('Incomplete task list.');
    if (projected.some(isActionableTask) || !dbRows.length) {
      const tasks = reconcileTaskRows(dbRows, projected, lookup);
      const known = new Set(dbRows.map((row) => row.id));
      const unknown = tasks.some((row) => !row.id || (!known.has(row.id) && !lookup(row.id)));
      return { tasks, source: unknown || !databaseRead ? (dbRows.length ? 'mixed' : 'projection') : 'database', generated_at: parsed.generated_at || null };
    }
  } catch {
    // Retain readable outcomes without treating a damaged list as an idle queue.
    return { tasks: dbRows, source: databaseRead ? 'database' : 'none', unavailable: true };
  }
  return { tasks: dbRows, source: databaseRead ? 'database' : 'none' };
}

function loadLocalTasks(root = process.cwd()) {
  return loadLocalTaskState(root).tasks;
}

function loadLatestRecap(root = process.cwd()) {
  const dir = path.join(root, 'atris', 'reports');
  if (!fs.existsSync(dir)) return null;
  let names = [];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return null;
  }
  const recaps = names
    .filter((name) => /\.md$/i.test(name) && /recap/i.test(name))
    .map((name) => {
      const file = path.join(dir, name);
      let mtime = 0;
      try {
        mtime = fs.statSync(file).mtimeMs;
      } catch {
        mtime = 0;
      }
      return { file, name, mtime };
    })
    .sort((a, b) => b.mtime - a.mtime || a.name.localeCompare(b.name));
  const hit = recaps[0];
  if (!hit) return null;
  let title = path.basename(hit.name, '.md').replace(/[-_]+/g, ' ');
  try {
    const head = fs.readFileSync(hit.file, 'utf8').slice(0, 2000);
    const h1 = head.split('\n').find((line) => line.startsWith('# '));
    if (h1) title = h1.slice(2).trim();
  } catch {
    // Keep the filename title.
  }
  title = clip(title, 72);
  return title ? { title, file: hit.file } : null;
}

function claimedKeepWorkingCommand(task) {
  const ref = taskRef(task);
  const recorded = task && task.metadata && task.metadata.verify;
  const root = task && task.workspace_root;
  // Never hand back a saved check that ready refuses.
  const { strongerCheck, quoteCheck } = require('./verifier-quality');
  const stronger = strongerCheck(recorded);
  if (stronger) return `atris task ready ${ref ? `${ref} ` : ''}--verify ${quoteCheck(stronger)} --result "<what someone can do now and why it helps>"`;
  let available = recorded || (root && (suggestedPytest(root) || resolveDefaultVerifier(root)));
  // A Python, Go or Rust project has its own test command. Never tell it to add a first test.
  if (!recorded && root && nonFalsifyingIssue(available)) {
    const map = require('./try-repo').readRepo(root);
    if (map.testFiles && map.testCommand !== 'none') available = map.testCommand;
  }
  if (!available || nonFalsifyingIssue(available)) return ADD_TEST_COMMAND;
  return `atris task ready ${ref ? `${ref} ` : ''}--verify ${quoteCheck(available)} --result "<what someone can do now and why it helps>"`;
}

function isClaimedKeepWorkingCommand(command) {
  return /^atris task ready\b/.test(String(command || ''))
    || command === ADD_TEST_COMMAND;
}

function taskCommand(task, person) {
  const ref = taskRef(task);
  const who = person || 'operator';
  if (!task) return FIRST_USE_COMMAND;
  if (task.status === 'review') {
    return ref ? `atris task accept ${ref}` : 'atris task reviews --limit 5';
  }
  if (task.status === 'claimed') return claimedKeepWorkingCommand(task);
  if (task.status === 'open') {
    return ref ? `atris task claim ${ref} --as ${who}` : 'atris task next';
  }
  return 'atris do';
}

function deskNextCommand(tasks, person) {
  const list = Array.isArray(tasks) ? tasks : [];
  const picked = pickNext({ tasks: list, person });
  if (!picked.task) return list.length ? 'atris task next' : 'atris task new';
  return taskCommand(picked.task, person);
}

function taskNextCommand(tasks, person) {
  const list = Array.isArray(tasks) ? tasks : [];
  const picked = pickNext({ tasks: list, person });
  if (!picked.task) return 'atris task new';
  return picked.command;
}

// A person's first talk mints an onboarding task in their own words. That task
// is the human's thing; the init seed ("Generate MAP.md, ...") is agent setup.
function isHumanStarter(task) {
  const metadata = (task && task.metadata) || {};
  return Boolean(task) && (metadata.source === 'context_gatherer' || task.tag === 'onboarding');
}

function isInitSeedTask(task) {
  return Boolean(task && task.metadata && task.metadata.source === 'init_seed');
}

// Files init writes at the top of a project; they say nothing about it.
const ATRIS_TOP_FILES = new Set(['AGENTS.md', 'CLAUDE.md', '.cursorrules']);

function starterMapWaiting(root) {
  try {
    return require('./workspace-scaffold').isUnfinishedMap(fs.readFileSync(path.join(root, 'atris', 'MAP.md'), 'utf8'));
  } catch {
    return false;
  }
}

// In a room a person started by talking, the open init seed is not their next
// step. Agents still find it on the task plane; the human screens skip it.
function withoutSeedForHumans(tasks) {
  const list = Array.isArray(tasks) ? tasks : [];
  if (!list.some(isHumanStarter)) return list;
  return list.filter((task) => !(isInitSeedTask(task) && task.status === 'open'));
}

function pickNext({
  tasks = [],
  missions = [],
  person = '',
  completedTitles = [],
  backlogCount = 0,
  inboxCount = 0,
  wipCount = 0,
} = {}) {
  tasks = withoutSeedForHumans(tasks);
  const reviews = (Array.isArray(tasks) ? tasks : []).filter((task) => task && task.status === 'review');
  const certified = newest(reviews.filter(isCertifiedReview));
  if (certified) return { task: certified, command: taskCommand(certified, person) };
  const claimed = newest(tasks.filter((task) => task && task.status === 'claimed'));
  if (claimed) return { task: claimed, command: taskCommand(claimed, person) };
  const review = newest(reviews);
  if (review) return { task: review, command: taskCommand(review, person) };
  const needTick = (missions || []).find((mission) => mission && mission.verifier && !mission.verifier_passed);
  if (needTick) {
    const id = String(needTick.id || '').trim();
    return {
      mission: needTick,
      command: id
        ? `atris mission tick ${id} --verify --complete-on-pass`
        : 'atris mission status --status active',
    };
  }
  const open = newest(tasks.filter((task) => task && task.status === 'open'));
  if (open) return { task: open, command: taskCommand(open, person) };
  if (wipCount > 0 || backlogCount > 0) return { command: 'atris do' };
  if (inboxCount > 0) return { command: 'atris plan' };
  if (completedTitles.length > 0) return { command: 'atris plan' };
  return { command: FIRST_USE_COMMAND };
}

function isUserVisibleName(name) {
  const text = String(name || '');
  if (!text || text === '.' || text === '..') return false;
  if (text.startsWith('.')) return false;
  // The local task store can land in the folder during a look.
  // It is system noise, not user work.
  return !/^tasks\.db(-wal|-shm)?$/i.test(text);
}

function directoryHasUserVisibleWork(dir) {
  let names = [];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return false;
  }
  return names.some(isUserVisibleName);
}

function isUserVisibleWorkEntry(root, name) {
  if (!isUserVisibleName(name)) return false;
  const full = path.join(root, name);
  let stat;
  try {
    stat = fs.lstatSync(full);
  } catch {
    return false;
  }
  if (stat.isDirectory()) return directoryHasUserVisibleWork(full);
  return true;
}

function listUserVisibleWork(root = process.cwd()) {
  let names = [];
  try {
    names = fs.readdirSync(root);
  } catch {
    return [];
  }
  return names.filter((name) => isUserVisibleWorkEntry(root, name))
    .sort((a, b) => a.localeCompare(b));
}

function spokenVisibleNames(files) {
  const seen = new Set();
  const names = [];
  for (const raw of Array.isArray(files) ? files : []) {
    const name = path.basename(String(raw || '')).replace(/\s+/g, ' ').trim();
    if (!isUserVisibleName(name) || seen.has(name)) continue;
    seen.add(name);
    names.push(name);
  }
  return names.sort((a, b) => a.localeCompare(b));
}

const BUILT_SKIP_DIRS = new Set(['atris', 'node_modules']);
const BUILT_MAX_FILES = 500;
const BUILT_MAX_DEPTH = 6;

function toMs(value) {
  if (value == null || value === '') return 0;
  const n = Number(value);
  if (Number.isFinite(n)) return n;
  const parsed = Date.parse(String(value));
  return Number.isFinite(parsed) ? parsed : 0;
}

function taskStartedAt(task) {
  return toMs(task && task.claimed_at) || toMs(task && task.created_at);
}

// Files a person can see that were written after `sinceMs`: what their coding
// agent built. atris/, .atris/, node_modules, and dotfiles are not the work.
function listBuiltSince(root = process.cwd(), sinceMs = 0) {
  const base = path.resolve(root || '.');
  const since = Number(sinceMs) || 0;
  const found = [];
  let seen = 0;
  const walk = (dir, rel, depth) => {
    if (depth > BUILT_MAX_DEPTH || seen >= BUILT_MAX_FILES) return;
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (seen >= BUILT_MAX_FILES) return;
      const name = entry.name;
      if (!isUserVisibleName(name) || name === LATER_NOTE_FILE) continue;
      if (depth === 0 && BUILT_SKIP_DIRS.has(name)) continue;
      if (name === 'node_modules') continue;
      const full = path.join(dir, name);
      const relPath = rel ? `${rel}/${name}` : name;
      if (entry.isDirectory()) {
        walk(full, relPath, depth + 1);
        continue;
      }
      if (!entry.isFile()) continue;
      seen += 1;
      let stat;
      try {
        stat = fs.statSync(full);
      } catch {
        continue;
      }
      if (stat.mtimeMs >= since) found.push(relPath);
    }
  };
  walk(base, '', 0);
  // What the project tells git to ignore (caches, build output) is not the work.
  const ignored = found.length && fs.existsSync(path.join(base, '.git'))
    ? spawnSync('git', ['check-ignore', '-z', '--stdin'], { cwd: base, input: found.join('\0'), encoding: 'utf8' }).stdout
    : '';
  const skip = new Set(String(ignored || '').split('\0'));
  return found.filter((file) => !skip.has(file)).sort((a, b) => a.localeCompare(b));
}

// The thing to open: an index.html (shallowest first), else the first file.
function mainBuiltFile(files) {
  const list = Array.isArray(files) ? files : [];
  const pages = list
    .filter((file) => /(^|\/)index\.html?$/i.test(file))
    .sort((a, b) => a.split('/').length - b.split('/').length || a.localeCompare(b));
  return pages[0] || list[0] || '';
}

function orderBuilt(files) {
  const list = Array.isArray(files) ? [...files] : [];
  const main = mainBuiltFile(list);
  if (!main) return list;
  return [main, ...list.filter((file) => file !== main)];
}

function spokenBuiltList(files, max = 3) {
  const list = orderBuilt(files);
  if (list.length <= max) return list.join(', ');
  return `${list.slice(0, max).join(', ')} and ${list.length - max} more`;
}

function humanStarterTask(tasks, person = '', { statuses = ['claimed', 'review'] } = {}) {
  const list = (Array.isArray(tasks) ? tasks : [])
    .filter((task) => isHumanStarter(task) && statuses.includes(task.status));
  const who = String(person || '').trim();
  const mine = who ? list.filter((task) => String(task.claimed_by || '') === who) : [];
  return newest(mine.length ? mine : list);
}

function spokenCommitSubject(value) {
  const text = clip(value, 72);
  if (text.endsWith('...')) return text;
  return text.replace(/[.,;:!?]+$/g, '');
}

function spokenBranchName(value) {
  let text = String(value || '').replace(/\s+/g, ' ').trim();
  if (!text) return '';
  if (/^origin\//.test(text)) text = text.slice('origin/'.length).replace(/\s+/g, ' ').trim();
  if (!text || text === 'HEAD') return '';
  if (/^(main|master)$/i.test(text)) return '';
  if (/^[0-9a-f]{7,}$/i.test(text)) return '';
  return clip(text, 72);
}

function gitProbeEnv() {
  const env = { ...process.env, GIT_OPTIONAL_LOCKS: '0' };
  delete env.GIT_DIR;
  delete env.GIT_WORK_TREE;
  delete env.GIT_INDEX_FILE;
  return env;
}

function hasLocalGit(root = process.cwd()) {
  try {
    return fs.existsSync(path.join(path.resolve(root || '.'), '.git'));
  } catch {
    return false;
  }
}

function gitProbe(root, args) {
  return spawnSync('git', [
    '-C', path.resolve(root || '.'),
    '-c', 'safe.directory=*',
    ...args,
  ], {
    encoding: 'utf8',
    timeout: 3000,
    stdio: ['ignore', 'pipe', 'ignore'],
    env: gitProbeEnv(),
  });
}

function porcelainPath(line) {
  const text = String(line || '');
  if (text.length < 4) return '';
  let body = text.slice(3);
  if (/^[CR]/.test(text)) {
    const arrow = body.lastIndexOf(' -> ');
    if (arrow >= 0) body = body.slice(arrow + 4);
  }
  const trimmed = body.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, '\\');
  }
  return trimmed;
}

function listDirtyWork(root = process.cwd()) {
  if (!hasLocalGit(root)) return null;
  try {
    const result = gitProbe(root, ['status', '--porcelain']);
    if (!result || result.status !== 0) return null;
    const names = String(result.stdout || '')
      .split('\n')
      .map(porcelainPath)
      .filter(Boolean);
    return names.length ? names : null;
  } catch {
    return null;
  }
}

function spokenOpenWork(files) {
  const names = spokenVisibleNames(files);
  if (names.length === 1) return `${names[0]} is still open.`;
  if (names.length === 2) return `${names[0]} and ${names[1]} are still open.`;
  return 'this folder still has open work.';
}

function headCommitSubject(root = process.cwd()) {
  if (!hasLocalGit(root)) return '';
  try {
    const result = gitProbe(root, [
      '-c', 'log.showSignature=false',
      'log', '-1', '--pretty=format:%s',
    ]);
    if (!result || result.status !== 0) return '';
    return spokenCommitSubject(result.stdout);
  } catch {
    return '';
  }
}

function headBranchName(root = process.cwd()) {
  if (!hasLocalGit(root)) return '';
  try {
    const result = gitProbe(root, ['branch', '--show-current']);
    if (!result || result.status !== 0) return '';
    return spokenBranchName(result.stdout);
  } catch {
    return '';
  }
}

function resolveFreshCommit({ root, files, commit } = {}) {
  const visible = spokenVisibleNames(files);
  if (!visible.length) return '';
  if (commit !== undefined) return spokenCommitSubject(commit);
  return root ? headCommitSubject(root) : '';
}

function resolveFreshBranch({ root, files, commit, branch } = {}) {
  const visible = spokenVisibleNames(files);
  if (!visible.length) return '';
  if (branch !== undefined) return spokenBranchName(branch);
  if (commit !== undefined) return '';
  return root ? headBranchName(root) : '';
}

function resolveFreshOpenWork({ root, files, commit, dirty } = {}) {
  const visible = spokenVisibleNames(files);
  if (!visible.length) return '';
  if (dirty !== undefined) {
    const names = spokenVisibleNames(Array.isArray(dirty) ? dirty : []);
    if (!names.length) return '';
    return spokenOpenWork(names);
  }
  if (commit !== undefined) return '';
  if (!root) return '';
  if (!headCommitSubject(root)) return '';
  const listed = listDirtyWork(root);
  if (!listed) return '';
  const names = spokenVisibleNames(listed);
  if (!names.length) return '';
  return spokenOpenWork(names);
}

function laterNotePath(root = process.cwd()) {
  return path.join(path.resolve(root || '.'), LATER_NOTE_FILE);
}

function spokenLaterNote(value) {
  const text = clip(String(value || '').replace(/\s+/g, ' ').trim(), 72);
  if (!text) return '';
  if (text.endsWith('...')) return text;
  return text.replace(/[.,;:!?]+$/g, '');
}

function readLaterNote(root = process.cwd()) {
  try {
    const text = fs.readFileSync(laterNotePath(root), 'utf8');
    return spokenLaterNote(String(text).split(/\r?\n/)[0]);
  } catch {
    return '';
  }
}

function writeLaterNote(root, sentence) {
  const remembered = spokenLaterNote(sentence);
  if (!remembered) return '';
  fs.writeFileSync(laterNotePath(root), `${remembered}\n`, 'utf8');
  return remembered;
}

function resolveLaterNote({ root, later } = {}) {
  if (later !== undefined) return spokenLaterNote(later);
  return root ? readLaterNote(root) : '';
}

function laterNextCommand(files, extra = {}) {
  const remembered = resolveLaterNote(extra);
  if (!remembered) return '';
  if (spokenVisibleNames(files).length) return 'atris';
  return 'atris do';
}

function freshWinLine({ folder = 'this folder', files, root, commit, dirty, branch, later } = {}) {
  const remembered = resolveLaterNote({ root, later });
  if (remembered) return `${remembered} is still open.`;
  const visible = spokenVisibleNames(files);
  const open = resolveFreshOpenWork({ root, files: visible, commit, dirty });
  if (open) return open;
  const named = resolveFreshBranch({ root, files: visible, commit, branch });
  if (named) return `${named} is already here.`;
  const subject = resolveFreshCommit({ root, files: visible, commit });
  if (subject) return `${subject} is already here.`;
  if (visible.length === 1) return `${visible[0]} is already here.`;
  if (visible.length === 2) return `${visible[0]} and ${visible[1]} are already here.`;
  if (visible.length > 2) return 'this folder already has work.';
  return `${folder || 'this folder'} is empty.`;
}

function freshNextCommand(files, folder = 'this folder', extra = {}) {
  const laterNext = laterNextCommand(files, extra);
  if (laterNext) return laterNext;
  if (spokenVisibleNames(files).length) return 'atris do';
  return firstTalkCommand(folder);
}

function renderLaterRemember({ person = '', sentence = '', files, root, later } = {}) {
  const remembered = spokenLaterNote(sentence || later);
  return [
    `${greet(person)}I'll remember ${remembered}.`,
    '',
    nextLine(freshNextCommand(files, 'this folder', { root, later: remembered })),
  ].join('\n');
}

function renderFresh({ person = '', folder = 'this folder', files, root, commit, dirty, branch, later } = {}) {
  const room = folder || 'this folder';
  const extra = { root, later };
  return [
    `${greet(person)}${freshWinLine({ folder: room, files, root, commit, dirty, branch, later })}`,
    '',
    nextLine(freshNextCommand(files, room, extra)),
  ].join('\n');
}

function spokenStarterTitle(title, folder = 'this folder') {
  const text = String(title || '').replace(/\s+/g, ' ').trim();
  if (!text) return folder || 'this folder';
  return text.replace(/[.,;:!?]+$/g, '');
}

function visibleWorkTitle(files, folder = 'this folder') {
  const visible = spokenVisibleNames(files);
  if (visible.length === 1) return visible[0];
  if (visible.length === 2) return `${visible[0]} and ${visible[1]}`;
  return folder || 'this folder';
}

function firstTalkNext({ starter = null, person = '', folder = 'this folder' } = {}) {
  const room = folder || 'this folder';
  if (starter && starter.display_id) {
    return taskCommand({
      ...starter,
      status: starter.status || 'claimed',
    }, person);
  }
  const title = spokenStarterTitle(starter && starter.title, room);
  return `atris task new "${title}"`;
}

function firstTalkJson({ starter = null, person = '', folder = 'this folder' } = {}) {
  return {
    schema: 'atris.one_lap.v1',
    ok: true,
    status: 'started',
    next_action: firstTalkNext({ starter, person, folder }),
    task: starter && starter.display_id
      ? { display_id: starter.display_id, title: starter.title }
      : null,
  };
}

// First talk only saves the want as a task. Say so, and make the one next step
// the local coding agent that builds it, so a new person is never told work
// exists when none does. Test runners get no probe (machine-independent output).
const FIRST_TALK_BUILDERS = ['claude', 'codex', 'cursor-agent'];
const FIRST_TALK_INSTALL = 'npm install -g @anthropic-ai/claude-code';

function firstTalkBuilder(probe = (bin) => spawnSync('sh', ['-c', `command -v ${bin}`], { encoding: 'utf8' })) {
  if (process.env.NODE_TEST_CONTEXT && arguments.length === 0) return undefined;
  for (const bin of FIRST_TALK_BUILDERS) {
    const result = probe(bin);
    if (result && result.status === 0 && String(result.stdout || '').trim()) return bin;
  }
  return null;
}

function firstTalkBuildCommand(builder, want) {
  if (builder === undefined) return '';
  if (!builder) return FIRST_TALK_INSTALL;
  const text = String(want || '').replace(/\s+/g, ' ').trim().replace(/(["\\$`])/g, '\\$1');
  return `${builder} "${text}"`;
}

function renderFirstTalk({ person = '', folder = 'this folder', starter = null, builder } = {}) {
  const room = folder || 'this folder';
  const title = spokenStarterTitle(starter && starter.title, room);
  const build = firstTalkBuildCommand(builder, (starter && starter.title) || title);
  return [
    `${greet(person)}${title} is started. nothing is built yet.`,
    '',
    nextLine(build || firstTalkNext({ starter, person, folder: room })),
  ].join('\n');
}

const WHATS_NEXT_COMMAND = 'atris "what\'s next?"';

function isWhatsNextLine(value) {
  const text = String(value || '')
    .trim()
    .replace(/^atris\s+/i, '')
    .replace(/^["']+|["']+$/g, '')
    .toLowerCase()
    .replace(/[?.!]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return /^(what'?s|what is) next$/.test(text) || text === 'what next';
}

function starterTitle(task, folder = 'this folder') {
  return spokenStarterTitle(clip(task && task.title, 80), folder);
}

function renderStarterNewWork({ person = '', task = null, files = [], folder = 'this folder' } = {}) {
  return [
    `${greet(person)}${starterTitle(task, folder)} has new work: ${spokenBuiltList(files)}.`,
    '',
    nextLine('atris done'),
  ].join('\n');
}

// The human's first want is landed and nothing else of theirs is live.
function shippedHumanStarter(tasks) {
  const list = Array.isArray(tasks) ? tasks : [];
  if (list.some((task) => isHumanStarter(task) && isActionableTask(task))) return null;
  return newest(list.filter((task) => isHumanStarter(task) && task.status === 'done'));
}

function renderStarterShipped({ person = '', task = null, folder = 'this folder' } = {}) {
  return [
    `${greet(person)}you already finished ${starterTitle(task, folder)}.`,
    '',
    nextLine(WHATS_NEXT_COMMAND),
  ].join('\n');
}

function renderWhatsNextAsk({ person = '', task = null, folder = 'this folder' } = {}) {
  return [
    `${greet(person)}${starterTitle(task, folder)} is shipped. say the next thing you want here, in your own words.`,
    '',
    nextLine('atris "<the next thing you want>"'),
  ].join('\n');
}

function freshMinuteJson(folder = 'this folder', files, extra = {}) {
  const root = extra && extra.root;
  const commit = extra && extra.commit;
  const dirty = extra && extra.dirty;
  const branch = extra && extra.branch;
  const later = extra && extra.later;
  const fields = { folder, files, root, commit, dirty, branch, later };
  return {
    schema: 'atris.one_lap.v1',
    ok: false,
    status: 'stuck',
    reason: freshWinLine(fields).replace(/\.$/, ''),
    next_action: freshNextCommand(files, folder, { root, later }),
  };
}

function renderWorkspace({
  person = '',
  folder = 'this folder',
  task = null,
  recap = null,
  completedTitle = '',
  nextCommand = FIRST_USE_COMMAND,
  liveWork = false,
  movingTitle = '',
  project = '',
} = {}) {
  const who = greet(person);
  const title = task && softTitle(task.title);
  let win = `${who}${folder || 'this folder'} is set up.`;
  if (task && task.status === 'done' && title) {
    win = `${who}you already finished ${title}.`;
  } else if (task && task.status === 'review') {
    win = `${who}${title || 'this work'} is waiting for your ok.`;
  } else if (task && task.status === 'claimed' && title) {
    win = `${who}you are working on ${title}.`;
  } else if (task && task.status === 'open' && title) {
    win = `${who}${title} is ready to start.`;
  } else if (movingTitle && liveWork) {
    win = `${who}${softTitle(movingTitle)} is waiting.`;
  } else if (completedTitle && !liveWork) {
    win = `${who}you already finished ${softTitle(completedTitle)}.`;
  } else if (recap && recap.title && !liveWork) {
    win = `${who}you already have a recap in ${folder || 'this folder'}: ${recap.title}.`;
  } else if (liveWork) {
    win = `${who}${folder || 'this folder'} has work in progress.`;
  }
  const lines = [win];
  if (recap && recap.title && task) lines.push(`last recap: ${recap.title}.`);
  if (project) lines.push(project, 'a starter map is in atris/MAP.md. claim this and ask your coding agent to finish it.');
  lines.push('');
  lines.push(nextLine(nextCommand));
  return lines.join('\n');
}

function buildFirstMinute({
  root = process.cwd(),
  fresh = false,
  person,
  folder,
  context = {},
  missions = [],
  files,
  commit,
  dirty,
  branch,
  later,
  builder,
} = {}) {
  const who = person != null ? person : personName();
  const room = folder != null ? folder : folderName(root);
  if (fresh) {
    const visible = files != null ? spokenVisibleNames(files) : listUserVisibleWork(root);
    const remembered = later !== undefined ? spokenLaterNote(later) : readLaterNote(root);
    return {
      kind: 'fresh',
      text: renderFresh({
        person: who,
        folder: room,
        files: visible,
        root,
        commit,
        dirty,
        branch,
        later: remembered,
      }),
      nextCommand: freshNextCommand(visible, room, { root, later: remembered }),
      files: visible,
      later: remembered,
    };
  }
  const { loopScope } = require('./element-loop-scope');
  const { key, visible } = loopScope(root);
  const { tasks: allTasks, unavailable } = loadLocalTaskState(root, { includeAllActive: true });
  const tasks = allTasks.filter(visible);
  // The journal and rendered task titles carry no business identity. Never
  // bring hidden work back through a fallback when switching businesses.
  const mixed = !key || unavailable || tasks.length !== allTasks.length;
  if (mixed) context = {};
  // The rendered TODO.md still lists the init seed; in a person's room it is
  // not their waiting work either.
  const seedTitles = tasks.some(isHumanStarter)
    ? new Set(tasks.filter(isInitSeedTask).map((task) => String(task.title || '').trim().toLowerCase()))
    : null;
  const notSeed = (titles) => (titles && seedTitles
    ? titles.filter((title) => !seedTitles.has(String(title || '').trim().toLowerCase()))
    : titles);
  const todoBacklog = mixed ? null : notSeed(titlesFromTodoSection(root, 'Backlog'));
  const todoWip = mixed ? null : notSeed(titlesFromTodoSection(root, 'In Progress'));
  const backlogCount = todoBacklog
    ? todoBacklog.length
    : (Array.isArray(context.backlogTasks) ? context.backlogTasks.length : 0);
  const inboxCount = typeof context.inboxCount === 'number' ? context.inboxCount : 0;
  const wipCount = todoWip
    ? todoWip.length
    : (Array.isArray(context.inProgressTasks) ? context.inProgressTasks.length : 0);
  const picked = pickNext({
    tasks,
    missions: (missions || []).filter(visible),
    person: who,
    completedTitles: Array.isArray(context.completedTasks) ? context.completedTasks : [],
    backlogCount,
    inboxCount,
    wipCount,
  });
  const recap = mixed ? null : loadLatestRecap(root);
  const completedTitle = Array.isArray(context.completedTasks) ? context.completedTasks[0] : '';
  const movingTitle = (todoWip && todoWip[0])
    || (todoBacklog && todoBacklog[0])
    || (!todoBacklog && !todoWip && ((Array.isArray(context.inProgressTasks) && context.inProgressTasks[0])
      || (Array.isArray(context.backlogTasks) && context.backlogTasks[0])))
    || '';
  const liveWork = hasLiveWork({
    task: picked.task || null,
    backlogCount,
    wipCount,
    inboxCount,
  });
  // The person's own first want, claimed: if their coding agent built
  // something since, the next step is `atris done`. If nothing is built yet,
  // the next step is the builder, not a task-plane ready line.
  if (picked.task && picked.task.status === 'claimed' && isHumanStarter(picked.task)) {
    const built = listBuiltSince(root, taskStartedAt(picked.task));
    if (built.length) {
      return {
        kind: 'workspace',
        text: renderStarterNewWork({ person: who, task: picked.task, files: built, folder: room }),
        nextCommand: 'atris done',
        task: picked.task,
        recap,
        starter: true,
        built,
      };
    }
    const build = firstTalkBuildCommand(
      builder !== undefined ? builder : firstTalkBuilder(),
      picked.task.title,
    );
    if (build) {
      return {
        kind: 'workspace',
        text: renderWorkspace({
          person: who,
          folder: room,
          task: picked.task,
          recap,
          nextCommand: build,
          liveWork,
        }),
        nextCommand: build,
        task: picked.task,
        recap,
        starter: true,
      };
    }
  }
  const shipped = !picked.task && !picked.mission && !liveWork ? shippedHumanStarter(tasks) : null;
  if (shipped) {
    return {
      kind: 'workspace',
      text: renderStarterShipped({ person: who, task: shipped, folder: room }),
      nextCommand: WHATS_NEXT_COMMAND,
      task: null,
      recap,
      shipped,
    };
  }
  // Right after init the only work is atris's own first task, so say what is known about the project.
  const project = isInitSeedTask(picked.task) && picked.task.status === 'open' && starterMapWaiting(root)
    ? require('./try-repo').projectLine(require('./try-repo').readRepo(root, { maxSymbolFiles: 0, skipTop: ATRIS_TOP_FILES }))
    : '';
  return {
    kind: 'workspace',
    project,
    text: renderWorkspace({
      project,
      person: who,
      folder: room,
      task: picked.task || null,
      recap,
      completedTitle,
      nextCommand: picked.command,
      liveWork,
      movingTitle,
    }),
    nextCommand: picked.command,
    task: picked.task || null,
    recap,
  };
}

function shouldAutoInitFresh(args = process.argv.slice(2), _env = process.env) {
  const list = Array.isArray(args) ? args : [];
  if (list.includes('--json')) return false;
  // --yes / -y is explicit consent. Headless env must not block it.
  return list.includes('--yes') || list.includes('-y');
}

// Looking at the next task is not first-talk. A quoted `task next`
// must not init a room in an empty folder.
function isTaskNextLook(value) {
  return /^task\s+next\b/i.test(String(value || '').trim());
}

const LEFTOVER_LOOK_VERBS = new Set(['brainstorm', 'wish', 'log', 'plan', 'do', 'later', 'mission', 'next']);

// Leftover words after a known verb are not first-talk. A quoted
// `brainstorm hi` / `wish hi` / `later hi` / `mission hi` / `next hi`
// must not init a room or write a later note in an empty folder.
function isLeftoverVerbLook(value) {
  const text = String(value || '').replace(/\s+/g, ' ').trim();
  if (!text) return false;
  if (isTaskNextLook(text)) return true;
  const match = text.match(/^([A-Za-z][\w-]*)\s+\S/);
  if (!match) return false;
  return LEFTOVER_LOOK_VERBS.has(match[1].toLowerCase());
}

function spokenLineCount(text) {
  return String(text || '')
    .split(/\n+/)
    .map((line) => line.trim())
    .filter(Boolean).length;
}

function isFreshWorkspace(root = process.cwd()) {
  return !fs.existsSync(path.join(root, 'atris'));
}

function speakFirstMinute({
  root = process.cwd(),
  fresh,
  asJson = false,
  log = console.log,
  files,
} = {}) {
  const isFresh = fresh != null ? Boolean(fresh) : isFreshWorkspace(root);
  const visible = files != null ? spokenVisibleNames(files) : listUserVisibleWork(root);
  if (asJson && isFresh) {
    log(JSON.stringify(freshMinuteJson(folderName(root), visible, { root }), null, 2));
    return 2;
  }
  if (asJson) return speakKeepWorkingMinute({ root, asJson, log });
  const screen = buildFirstMinute({
    root,
    fresh: isFresh,
    files: isFresh ? visible : undefined,
  });
  log('');
  log(screen.text);
  return 0;
}

function speakNothingRunning({
  root = process.cwd(),
  asJson = false,
  log = console.log,
  files,
} = {}) {
  // Empty folder: nothing is running, same talk next as bare atris.
  // A file or later note already here: name it, next is do. Do not mint.
  const visible = files != null ? spokenVisibleNames(files) : listUserVisibleWork(root);
  if (visible.length || resolveLaterNote({ root })) {
    return speakFirstMinute({ root, fresh: true, asJson, log, files: visible });
  }
  const next = firstTalkCommand();
  if (asJson) {
    log(JSON.stringify({
      schema: 'atris.one_lap.v1',
      ok: false,
      status: 'stuck',
      reason: 'nothing is running',
      next_action: next,
    }, null, 2));
    return 2;
  }
  log('');
  log(`${greet(personName())}nothing is running.\n\n${nextLine(next)}`);
  return 0;
}

function spokenWinReason(text) {
  const line = String(text || '').split('\n').map((s) => s.trim()).find(Boolean) || '';
  return line.replace(/^hey [^,]+, /i, '').replace(/\.$/, '');
}

function isKeepWorkingMinute(minute) {
  const next = String((minute && minute.nextCommand) || '');
  if (next === 'atris do' || next === 'atris done') return true;
  if (minute && (minute.starter || minute.shipped)) return true;
  return isClaimedKeepWorkingCommand(next);
}

function isClaimMinute(minute) {
  return Boolean(minute && /^atris task claim\b/.test(minute.nextCommand || ''));
}

function speakKeepWorkingMinute({
  root = process.cwd(),
  asJson = false,
  log = console.log,
} = {}) {
  // Just-minted file folder, nothing running: same two lines as
  // first-minute / the next do. Not the factory board.
  const minute = buildFirstMinute({ root });
  if (asJson) {
    const task = minute.task && minute.task.display_id
      ? { display_id: minute.task.display_id, title: minute.task.title }
      : null;
    log(JSON.stringify({
      schema: 'atris.one_lap.v1',
      ok: true,
      status: 'started',
      reason: spokenWinReason(minute.text),
      next_action: minute.nextCommand,
      task,
    }, null, 2));
    return 0;
  }
  log('');
  log(minute.text);
  return 0;
}

module.exports = {
  FIRST_USE_COMMAND,
  plainTitle,
  buildFirstMinute,
  deskNextCommand,
  firstTalkCommand,
  firstTalkJson,
  firstTalkNext,
  folderName,
  freshMinuteJson,
  freshNextCommand,
  laterNextCommand,
  laterNotePath,
  isBareAtrisFlag,
  isCertifiedReview,
  isFirstTalkLine,
  isFreshWorkspace,
  isWhatsNextLine,
  humanStarterTask,
  listBuiltSince,
  mainBuiltFile,
  orderBuilt,
  shippedHumanStarter,
  spokenBuiltList,
  taskStartedAt,
  loadLocalTasks,
  loadLocalTaskState,
  firstTalkBuildCommand,
  renderWhatsNextAsk,
  isLeftoverVerbLook,
  isTaskNextLook,
  listUserVisibleWork,
  personName,
  pickNext,
  renderFirstTalk,
  firstTalkBuilder,
  renderLaterRemember,
  spokenLaterNote,
  visibleWorkTitle,
  renderFresh,
  renderWorkspace,
  shouldAutoInitFresh,
  speakFirstMinute,
  speakKeepWorkingMinute,
  speakNothingRunning,
  spokenLineCount,
  spokenWinReason,
  isKeepWorkingMinute,
  isClaimMinute,
  taskCommand,
  taskNextCommand,
  unloadedTodo,
  writeLaterNote,
};
