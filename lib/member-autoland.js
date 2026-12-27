'use strict';

// After an ignited member run ends with its check passing, hand the branch to
// GitHub auto-merge. Every local gate fails closed: the branch stays put and
// one plain line says which gate held it. GitHub then waits for the branch to
// be up to date and CI green; this never merges, rebases, or polls itself.
// The one exception is a project with no remote: there the branch merges into
// the main checkout's branch on this computer, past the same gates.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const {
  deniedTagOf,
  declaredProtectedLane,
  sniffedProtectedLane,
} = require('./auto-accept-certified');
const { isDecisionHoldTag, isDecisionTask } = require('./task-decision');
const { inboxMapEdits } = require('./member-map-inbox');

// Git replacement refs can make a local check read different code than the
// commit that gets pushed; every git and gh call here ignores them. The
// hourly schedule runs with PATH=/usr/bin:/bin, where gh does not live, so
// the tool folders the green lander uses are added after the caller's PATH.
function run(cmd, args, cwd, extraEnv = {}, { raw = false } = {}) {
  const { toolEnv } = require('./land-green');
  const env = toolEnv({ ...process.env, ...extraEnv, GIT_NO_REPLACE_OBJECTS: '1' });
  const res = spawnSync(cmd, args, { cwd, encoding: 'utf8', timeout: 120000, env });
  const stdout = String(res.stdout || '');
  return {
    ok: res.status === 0,
    status: res.status,
    stdout: raw ? stdout : stdout.trim(),
    stderr: String(res.stderr || res.error?.message || '').trim(),
  };
}

// The policy lives in the main checkout, not the mission's worktree copy.
function mainCheckoutRoot(cwd) {
  const common = run('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], cwd);
  if (!common.ok || !common.stdout) return null;
  return path.dirname(common.stdout);
}

function landingPolicy(cwd) {
  const root = mainCheckoutRoot(cwd);
  if (!root) return false;
  try {
    const policy = JSON.parse(fs.readFileSync(path.join(root, '.atris', 'policy', 'autoland.json'), 'utf8'));
    return policy?.enabled === true ? policy : null;
  } catch {
    return false;
  }
}

function policyOn(cwd) {
  return Boolean(landingPolicy(cwd));
}

const TAG_KEYS = new Set(['tag', 'tags', 'todo_tags', 'lane']);
const METADATA_DEPTH_LIMIT = 6;
const METADATA_TEXT_CAP = 64 * 1024;

// Every string anywhere in metadata, and the ones anywhere below a tag key.
// Metadata too deep or too large to read whole returns null, which holds.
function metadataStrings(metadata) {
  const texts = [];
  const tags = [];
  let size = 0;
  const walk = (value, depth, tagged) => {
    if (typeof value === 'string') {
      size += value.length;
      texts.push(value);
      if (tagged) tags.push(value);
      return size <= METADATA_TEXT_CAP;
    }
    if (!value || typeof value !== 'object') return true;
    if (depth >= METADATA_DEPTH_LIMIT) return false;
    if (Array.isArray(value)) return value.every((item) => walk(item, depth + 1, tagged));
    return Object.entries(value).every(([key, item]) => walk(item, depth + 1, tagged || TAG_KEYS.has(key)));
  };
  return walk(metadata, 0, false) ? { texts, tags } : null;
}

// A row's protected lane, or null. Tags are its own tag and lane, every
// string under a tag key anywhere in metadata, and '#tag' words in the title.
// Text is the title, objective, and every string in metadata.
function protectedLane(row) {
  if (!row || typeof row !== 'object') return 'unreadable';
  // Metadata is a plain object or absent; anything else, including stored
  // text that would not parse, cannot be checked.
  const meta = row.metadata;
  if (row.metadata_unreadable || (meta !== undefined && meta !== null && (typeof meta !== 'object' || Array.isArray(meta)))) {
    return 'metadata could not be read';
  }
  const found = metadataStrings(meta);
  if (!found) return 'metadata too large to check';
  const title = String(row.title || '');
  const tags = [
    row.tag,
    row.lane,
    ...(Array.isArray(row.tags) ? row.tags : []),
    ...found.tags,
    ...(title.match(/#[A-Za-z0-9_-]+/g) || []).map((t) => t.slice(1)),
  ];
  // Decision rows wait for a person; the same rule member go's picker uses.
  if (isDecisionTask(row)) return 'needs a human decision';
  for (const tag of tags) {
    const text = String(tag ?? '');
    if ([text, ...text.split(/[\s,]+/)].some(isDecisionHoldTag)) return 'needs a human decision';
    const denied = deniedTagOf({ tag: text });
    if (denied) return denied;
  }
  const objective = [title, typeof row.objective === 'string' ? row.objective : '', ...found.texts].filter(Boolean).join('\n');
  const view = { title, objective, metadata: {} };
  const declared = declaredProtectedLane(view);
  if (declared) return `declared "${declared.phrase}"`;
  const sniffed = sniffedProtectedLane(view);
  if (sniffed) return sniffed.lane;
  return null;
}

// Every task this mission points at, or null when a link is malformed.
function linkedTaskIds(mission) {
  const ids = [];
  if (mission.task_ids !== undefined) {
    if (!Array.isArray(mission.task_ids)) return null;
    for (const id of mission.task_ids) {
      if (typeof id !== 'string' || !id.trim()) return null;
      ids.push(id.trim());
    }
  }
  const xp = mission.xp_task;
  if (xp !== undefined && xp !== null && (typeof xp !== 'object' || Array.isArray(xp))) return null;
  for (const value of [mission.task_id, mission.task_ref, mission.current_task_id, xp?.task_id, xp?.ref]) {
    if (value === undefined || value === null || value === '') continue;
    if (typeof value !== 'string' || !value.trim()) return null;
    ids.push(value.trim());
  }
  return [...new Set(ids)];
}

function sentBack(task) {
  return [task.review?.approval_status, task.metadata?.approval_status]
    .some(value => ['revise', 'revised', 'rejected'].includes(String(value || '').trim().toLowerCase()));
}

function defaultLoadTask(id) {
  try {
    const taskDb = require('./task-db');
    return taskDb.getTask(taskDb.open(), id) || null;
  } catch {
    return null;
  }
}

const RECEIPT_STAMP_RE = /^\d{4}-\d{2}-\d{2}T[0-9-]+Z\.json$/;

// The newest run receipt this mission wrote in its own folder, or null.
function latestRunReceipt(missionId, cwd) {
  if (typeof missionId !== 'string' || !/^[A-Za-z0-9._-]+$/.test(missionId)) return null;
  const dir = path.join(cwd, 'atris', 'runs');
  const prefix = `mission-${missionId}-`;
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch {
    return null;
  }
  const latest = names
    .filter((name) => name.startsWith(prefix) && RECEIPT_STAMP_RE.test(name.slice(prefix.length)))
    .sort((a, b) => (a.slice(prefix.length) < b.slice(prefix.length) ? -1 : 1))
    .pop();
  if (!latest) return null;
  try {
    const text = require('./receipt-evidence').readReceiptText(cwd, path.resolve(dir, latest));
    const receipt = JSON.parse(text);
    if (!receipt || typeof receipt !== 'object' || receipt.mission_id !== missionId) return null;
    return { receipt, latest, text };
  } catch {
    return null;
  }
}

// The same runner can be recorded under different CLI aliases. Only a
// registered runner establishes an identity for independent review.
function reviewEngine(value) {
  if (typeof value !== 'string') return '';
  const { RUNNER_PROFILE_DEFS, RUNNER_PROFILE_ALIASES } = require('./runner-command');
  const name = value.trim().toLowerCase();
  const id = Object.hasOwn(RUNNER_PROFILE_ALIASES, name) ? RUNNER_PROFILE_ALIASES[name] : name;
  return Object.hasOwn(RUNNER_PROFILE_DEFS, id) ? id : '';
}

// Review must cover the final code of the final run. The newest receipt for
// this mission must be a finished run's summary, recorded on a clean folder
// whose code tree is the one checked out now, with nothing newer in the
// mission's own state and no commit made after it. Every tick in that run
// must have passed its check and a verdict from a reviewer engine other than
// the member and every engine that did the work.
function reviewHold(mission, workerEngine, cwd, pin = {}, doneLooksLikes = []) {
  const record = latestRunReceipt(mission.id, cwd);
  const receipt = record?.receipt;
  if (!receipt) return 'no run receipt for this mission could be read';
  const result = receipt.result && typeof receipt.result === 'object' ? receipt.result : {};
  if (result.kind !== 'mission_run_summary') return 'the latest run has not finished';
  const { failedEvidence } = require('./receipt-evidence');
  if (result.passed === false || failedEvidence(result)) return 'the latest run did not pass its check';
  const receiptAt = Date.parse(receipt.at || '');
  if (!Number.isFinite(receiptAt)) return 'the latest run receipt has no time';
  if (receipt.clean !== true) return 'the latest run ended with unsaved changes';
  const head = run('git', ['rev-parse', 'HEAD^{tree}'], cwd);
  if (!head.ok || !head.stdout || receipt.git_tree !== head.stdout) {
    return 'the latest review was not recorded on the code that is checked out now';
  }
  const commitTime = run('git', ['log', '-1', '--format=%ct', 'HEAD'], cwd);
  const committedAt = Number(commitTime.stdout) * 1000;
  if (!commitTime.ok || !Number.isFinite(committedAt) || committedAt <= 0 || committedAt > receiptAt) {
    return 'the code was committed after the latest review';
  }

  const ticks = Array.isArray(result.ticks) ? result.ticks : [];
  if (!ticks.length || result.tick_count !== ticks.length) return 'no reviewed work is recorded on the latest run';
  const lastTick = ticks[ticks.length - 1] || {};
  const lastTickAt = Date.parse(mission.last_tick_at || '');
  if (!Number.isFinite(lastTickAt) || lastTickAt > receiptAt) return 'the mission ran again after the latest receipt';
  if (mission.last_tick_status !== 'ran') return 'the mission\'s last step did not finish cleanly';
  if (mission.last_tick_index !== undefined && mission.last_tick_index !== lastTick.tick_index) {
    return 'the mission ran again after the latest receipt';
  }

  const worker = reviewEngine(workerEngine || mission.runner);
  if (!worker) return 'the engine that did the work is unknown';
  const { reviewFamily } = require('./model-names');
  const workerFamilies = new Set(ticks.map(tick =>
    reviewFamily(reviewEngine(tick?.engine_id), tick?.model, tick?.claude?.model_ran)));
  const reviewers = new Set();
  const self = new Set([worker, reviewEngine(mission.owner), ...ticks.map(tick => reviewEngine(tick?.engine_id))]);
  for (const tick of ticks) {
    if (!tick || typeof tick !== 'object' || tick.status !== 'ran' || tick.verifier_passed !== true) {
      return 'a step on the latest run did not pass its check';
    }
    const referee = tick.referee_result;
    if (!referee || typeof referee !== 'object' || referee.mode !== 'engine' || referee.passed !== true || failedEvidence({ tick })) {
      return 'a reviewer on the latest run did not pass it';
    }
    if (!reviewEngine(tick.engine_id)) return 'the engine that did a step is unknown';
    const reviewer = reviewEngine(referee.engine);
    if (!reviewer) return 'the reviewer engine is unknown';
    if (self.has(reviewer)) return 'the latest run was reviewed by the same engine that did the work';
    const family = reviewFamily(reviewer, referee.requested_model, referee.model, referee.model_ran);
    if (!family || workerFamilies.has('')) return 'the model family of a worker or reviewer could not be confirmed';
    reviewers.add(family);
    if (workerFamilies.has(family)) return 'the reviewer used a model family that also did the work';
  }
  if (lastTick.reviewed_git_tree !== head.stdout) return 'the review did not see the code that is checked out now';
  const doneLines = [
    ...(Array.isArray(doneLooksLikes) ? doneLooksLikes : []),
    mission.done_looks_like,
  ].map((line) => String(line || '').trim()).filter(Boolean);
  if (doneLines.length) {
    const { missingDoneLooksLikeClaim } = require('../commands/mission');
    const reviewOutput = String(lastTick.referee_result?.output || '');
    for (const doneLine of doneLines) {
      const missing = missingDoneLooksLikeClaim(doneLine, { cwd, reviewOutput });
      if (missing) return `missing: ${missing}`;
    }
  }
  pin.review = {
    ...require('./merge-receipts').receiptLocation(cwd, record.latest),
    tree: head.stdout, workers: [...workerFamilies], reviewers: [...reviewers],
    receipt_sha256: require('node:crypto').createHash('sha256').update(record.text).digest('hex'),
    reviewed_at: new Date(receiptAt).toISOString(),
  };
  pin.tree = head.stdout;
  pin.name = record.latest;
  pin.text = record.text;
  return null;
}

// The checked-out code as git sees it with config tricks switched off: every
// untracked file listed, submodules compared, no file monitor, and no index
// entry marked assume-unchanged or skip-worktree (anything but an 'H' tag).
function gitCodeState(cwd) {
  const status = run('git', [
    '-c', 'status.showUntrackedFiles=all', '-c', 'core.fsmonitor=false',
    'status', '--porcelain', '--untracked-files=all', '--ignore-submodules=none',
  ], cwd);
  const index = run('git', ['-c', 'core.fsmonitor=false', 'ls-files', '-v'], cwd);
  const hidden = !index.ok || index.stdout.split('\n').some((line) => line && !line.startsWith('H '));
  const tree = run('git', ['rev-parse', 'HEAD^{tree}'], cwd);
  const statusText = status.ok ? status.stdout : null;
  return {
    clean: status.ok && !hidden && codeStatus({ status: statusText }) === '',
    hidden,
    status: statusText,
    tree: tree.ok && tree.stdout ? tree.stdout : null,
  };
}

// New files Atris writes for itself while a run is going (receipts, state,
// logs). Changed tracked files always count.
const BOOKKEEPING = /^\?\? (?:\.atris\/|atris\/(?:runs|status|logs)\/|atris\/team\/[^/]+\/logs\/)/;

function codeStatus(state) {
  if (!state || state.status == null) return null;
  return state.status.split('\n').filter((line) => line && !BOOKKEEPING.test(line)).join('\n');
}

function unsavedHold(cwd) {
  if (!gitCodeState(cwd).clean) return 'unsaved changes; the check may not match what would merge';
  return null;
}

// Files where every side only adds lines: map files, the map notes file, and
// member logs. A clash in these keeps both sides' lines instead of holding.
const MAP_FILE = /(?:^|\/)MAP(?:-NOTES)?\.md$|^atris\/team\/[^/]+\/logs\/[^/]+\.md$/;

// Keep both sides' lines of one clashing map file, as a stored blob. A file
// both sides created, like the same day's member log, merges against empty.
function unionMapBlob(file, mergeBase, ours, theirs, cwd, tmp) {
  const sides = [];
  for (const [name, rev] of [['base', mergeBase], ['ours', ours], ['theirs', theirs]]) {
    const blob = run('git', ['cat-file', 'blob', `${rev}:${file}`], cwd, {}, { raw: true });
    if (!blob.ok && name !== 'base') return null;
    const out = path.join(tmp, name);
    fs.writeFileSync(out, blob.ok ? blob.stdout : '');
    sides.push(out);
  }
  const merged = run('git', ['merge-file', '-p', '--union', sides[1], sides[0], sides[2]], cwd, {}, { raw: true });
  if (!merged.ok) return null;
  const out = path.join(tmp, 'merged');
  fs.writeFileSync(out, merged.stdout);
  const blob = run('git', ['hash-object', '-w', out], cwd);
  return blob.ok && /^[0-9a-f]{40,64}$/.test(blob.stdout) ? blob.stdout : null;
}

// Merge the main branch into the reviewed commit without touching the
// checkout. Edits to the shared map files first move to the map inbox in a
// commit on top of the reviewed commit, so they never clash. A clean merge
// pushes that commit as is. When every clash is a map file or member log, both
// sides' lines are kept and a merge commit is pushed instead, so GitHub has
// nothing left to resolve. Any other clash holds. With catchUp, a clean merge
// against a main branch that moved also becomes a merge commit, so the branch
// is up to date. With localBase, the main branch is the local one and nothing
// is fetched.
function mergeWithBase(reviewedSha, base, branch, cwd, { catchUp = false, localBase = false } = {}) {
  const baseRef = localBase ? `refs/heads/${base}` : `refs/remotes/origin/${base}`;
  if (!localBase) {
    const fetched = run('git', ['fetch', '-q', 'origin', `+refs/heads/${base}:${baseRef}`], cwd);
    if (!fetched.ok) return { hold: `the main branch could not be fetched (${fetched.stderr.split('\n')[0]})` };
  }
  const baseRead = run('git', ['rev-parse', baseRef], cwd);
  const baseSha = baseRead.ok ? baseRead.stdout : '';
  if (!/^[0-9a-f]{40,64}$/.test(baseSha)) return { hold: 'the main branch could not be read' };
  const inboxed = inboxMapEdits({ headSha: reviewedSha, baseSha, branch, cwd });
  if (inboxed.hold) return { hold: inboxed.hold };
  const headSha = inboxed.sha;
  const mapInboxed = inboxed.moved;
  const tree = run('git', ['merge-tree', '--write-tree', '--name-only', headSha, baseSha], cwd);
  if (tree.status === 0) {
    if (!catchUp) return { sha: headSha, mapInboxed, base: baseSha };
    if (headSha === reviewedSha && run('git', ['merge-base', '--is-ancestor', baseSha, headSha], cwd).ok) {
      return { sha: headSha, current: true, base: baseSha };
    }
    const commit = run('git', [
      'commit-tree', tree.stdout.split(/\r?\n/)[0], '-p', headSha, '-p', baseSha,
      '-m', `Merge ${base} into ${branch} to catch up`,
    ], cwd);
    if (!commit.ok || !/^[0-9a-f]{40,64}$/.test(commit.stdout)) return { hold: 'the catch-up merge could not be saved' };
    return { sha: commit.stdout, mapInboxed, base: baseSha };
  }
  if (tree.status !== 1) return { hold: 'the branch could not be compared with the main branch' };
  const [treeId, ...files] = tree.stdout.split(/\r?\n\r?\n/)[0].split(/\r?\n/).filter(Boolean);
  const clashes = files.filter((file) => !MAP_FILE.test(file));
  if (!files.length || clashes.length) {
    return { hold: `the branch clashes with the main branch in ${(clashes.length ? clashes : ['unknown files']).join(', ')}`, files: clashes };
  }
  const bases = run('git', ['merge-base', '--all', headSha, baseSha], cwd);
  const mergeBase = bases.ok ? bases.stdout.split('\n').filter(Boolean) : [];
  if (mergeBase.length !== 1) return { hold: 'the branch and the main branch share no single starting point' };

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-map-merge-'));
  try {
    const index = { GIT_INDEX_FILE: path.join(tmp, 'index') };
    if (!run('git', ['read-tree', treeId], cwd, index).ok) return { hold: 'the merged map could not be built' };
    for (const file of files) {
      const blob = unionMapBlob(file, mergeBase[0], headSha, baseSha, cwd, tmp);
      const mode = (run('git', ['ls-tree', headSha, '--', file], cwd).stdout.match(/^(\d{6}) blob /) || [])[1];
      if (!blob || !mode) return { hold: `the map file ${file} could not be merged line by line` };
      if (!run('git', ['update-index', '--cacheinfo', `${mode},${blob},${file}`], cwd, index).ok) {
        return { hold: 'the merged map could not be built' };
      }
    }
    const merged = run('git', ['write-tree'], cwd, index);
    if (!merged.ok) return { hold: 'the merged map could not be built' };
    const commit = run('git', [
      'commit-tree', merged.stdout, '-p', headSha, '-p', baseSha,
      '-m', `Merge ${base} into ${branch}, keeping map lines from both sides`,
    ], cwd);
    if (!commit.ok || !/^[0-9a-f]{40,64}$/.test(commit.stdout)) return { hold: 'the map merge could not be saved' };
    return { sha: commit.stdout, mapMerged: files, mapInboxed, base: baseSha };
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

// Every branch autoland handed to GitHub, so a sweep can tell when GitHub
// dropped one. Lives in the main checkout beside the policy.
function queueFile(cwd) {
  const root = mainCheckoutRoot(cwd);
  return root ? path.join(root, '.atris', 'state', 'autoland-queue.json') : null;
}

function readQueue(file) {
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (data && typeof data.entries === 'object' && !Array.isArray(data.entries)) return data.entries;
  } catch {}
  return {};
}

function writeQueue(file, entries) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify({ schema: 'atris.autoland_queue.v1', entries }, null, 2)}\n`);
  fs.renameSync(tmp, file);
}

// Put a pull request on the list the sweep watches, keyed by its branch. Autoland
// does this when it queues a member's change; `atris worktree ship --merge`
// does it when GitHub leaves the pull request open for its checks. A flaky
// merge-line run that drops it is then caught up by the sweep too. A later
// record for the same branch keeps its catch-up count and retry mark while
// the pushed commit and pull request stay the same. A new commit starts them
// over. A new pull request number starts a new entry: the jobs and mission
// of the earlier pull request do not carry over, or its merge would close
// jobs it never carried. fresh: true replaces the entry outright. catchUp:
// true is the green lander catching the same pull request up: it keeps the
// entry's jobs, source and catch-up count, like the sweep's own catch-ups.
// Throws when the details cannot be recorded; the caller decides whether
// that matters.
function recordQueuedPullRequest(cwd, fields, { fresh = false, catchUp = false } = {}) {
  const file = queueFile(cwd);
  if (!file) throw new Error('not inside a git checkout');
  const { branch, base, number, pushed } = fields || {};
  const valid = typeof branch === 'string' && branch && typeof base === 'string' && base
    && Number.isInteger(number) && number > 0 && /^[0-9a-f]{40,64}$/.test(String(pushed || ''));
  if (!valid) throw new Error('the branch, base, pull request number, or pushed commit could not be read');
  const entries = readQueue(file);
  const found = fresh ? null : entries[branch];
  const prior = found && typeof found === 'object' && found.number === number ? found : null;
  const same = Boolean(prior) && prior.pushed === pushed;
  const entry = catchUp && prior ? { ...prior, base, number, pushed } : { ...(prior || {}), ...fields };
  if (!fresh && !(catchUp && prior)) {
    entry.requeues = same ? Number(prior.requeues) || 0 : 0;
    entry.reran = same ? prior.reran || false : false;
  }
  entry.queued_at = new Date().toISOString();
  entries[branch] = entry;
  writeQueue(file, entries);
  return entry;
}

// The list entry for one branch, or null.
function queuedPullRequest(cwd, branch) {
  const file = queueFile(cwd);
  if (!file) return null;
  const entry = readQueue(file)[branch];
  return entry && typeof entry === 'object' && Number.isInteger(entry.number) && entry.number > 0 ? entry : null;
}

function held(gate, line) {
  return { merged: false, auto_merge: false, gate, line: `left the branch for you: ${line}` };
}

function hasOrigin(cwd) {
  return run('git', ['remote', 'get-url', 'origin'], cwd).ok;
}

// The branch the main checkout is on, or '' when it is not on one.
function mainCheckoutBranch(cwd) {
  const root = mainCheckoutRoot(cwd);
  const read = root ? run('git', ['symbolic-ref', '--quiet', '--short', 'HEAD'], root) : null;
  return read?.ok ? read.stdout : '';
}

// Where a finished run's work goes, as one plain line for the start of a run.
function landingDestination(cwd) {
  if (!policyOn(cwd)) return 'finished work stays on its own branch for you; self-landing is off';
  if (!hasOrigin(cwd)) {
    const base = mainCheckoutBranch(cwd);
    return `finished work merges into ${base || 'the main branch'} on this computer once its check and review pass`;
  }
  return 'finished work goes to GitHub as a pull request that merges itself once checks pass';
}

// A project with no remote has no GitHub to hand the branch to, so the main
// checkout's own branch is the target. The reviewed commit catches up with it
// without touching any checkout, then the main checkout fast-forwards to that
// commit, which refuses rather than overwrite anything there.
function landLocally({ headSha, branch, cwd, pinnedTree, recheck }) {
  const root = mainCheckoutRoot(cwd);
  const base = mainCheckoutBranch(cwd);
  if (!root || !base) return held('base', 'the main checkout is not on a branch');
  if (base === branch) return held('branch', 'the work is not on its own branch');
  const mainState = gitCodeState(root);
  if (mainState.hidden || codeStatus(mainState) !== '') {
    return held('unsaved', 'the main checkout has unsaved changes; merging there could mix them in');
  }
  const landing = mergeWithBase(headSha, base, branch, cwd, { catchUp: true, localBase: true });
  if (landing.hold) return held('conflict', landing.hold);
  if (!pinnedTree()) return held('review', 'the reviewed commit no longer holds the reviewed code');
  const stop = recheck();
  if (stop) return stop;
  const forward = run('git', ['merge', '--ff-only', '-q', landing.sha], root);
  if (!forward.ok) return held('merge', `the main checkout could not move forward (${forward.stderr.split('\n')[0]})`);
  const mapNote = landing.mapInboxed?.length ? ' (map edits saved to the map inbox)'
    : landing.mapMerged ? ' (map lines from both sides kept)' : '';
  return {
    merged: true,
    auto_merge: false,
    local: true,
    gate: null,
    base,
    landed: landing.sha,
    map_merged: landing.mapMerged || [],
    map_inboxed: landing.mapInboxed || [],
    line: `merged into ${base} on this computer${mapNote}; this project has no GitHub remote`,
  };
}

// closeTaskIds: jobs taken off the list for this run. They only ride along
// so the sweep can close them once the change merges; unlike the mission's
// own linked tasks they do not gate the landing.
function autolandMemberRun({ mission, cwd, summary = '', workerEngine = '', loadTask = defaultLoadTask, closeTaskIds = [] } = {}) {
  if (!mission || typeof mission !== 'object') return held('mission', 'the mission could not be read');
  if (mission.verifier_result?.passed !== true || require('./receipt-evidence').failedEvidence(mission)) {
    return held('check', 'the check did not pass');
  }
  if (!policyOn(cwd)) {
    // Say where the work is and the one command that brings it in; "self-landing
    // is off" alone left people thinking the fix was already in their files.
    const branch = String(mission.worktree?.branch || '').trim();
    const gate = held('policy', 'self-landing is not switched on in the main checkout');
    if (!branch || branch === mainCheckoutBranch(cwd)) return gate;
    return { ...gate, branch, line: `your files are not changed yet: the work is saved on branch ${branch}. bring it in: git merge ${branch}` };
  }

  const missionLane = protectedLane({ ...mission, title: mission.objective });
  if (missionLane) return held('protected', `this mission sits in a protected area (${missionLane})`);
  const taskIds = linkedTaskIds(mission);
  if (!taskIds) return held('protected', 'the mission\'s linked tasks are not a clean list of ids');
  const jobs = [...new Set([...taskIds, ...(Array.isArray(closeTaskIds) ? closeTaskIds : [])
    .filter(id => typeof id === 'string' && id.trim()).map(id => id.trim())])];
  // Capture before checking the tasks or contacting GitHub. A later queue
  // refresh must never adopt a new claim on behalf of this work.
  const taskDb = require('./task-db');
  const attempts = Object.fromEntries(jobs.map(id => {
    try { return [id, taskDb.mergeAttempt(taskDb.open(), id)?.event_id || null]; }
    catch { return [id, null]; }
  }));
  const doneLooksLikes = [];
  const reviewedTasks = new Map();
  for (const id of taskIds) {
    let task = null;
    try {
      task = loadTask(id, cwd);
    } catch {
      task = null;
    }
    if (!task || typeof task !== 'object') return held('protected', `a linked task (${id}) could not be read`);
    const lane = protectedLane(task);
    if (lane) return held('protected', `a linked task sits in a protected area (${lane})`);
    // A passing run cannot override a person's send-back. Read the current
    // task, not historical events: submitting fresh proof resets it to pending.
    if (sentBack(task)) {
      return held('approval', 'a linked task was turned down; it needs fresh proof before it can go to github');
    }
    try {
      reviewedTasks.set(id, structuredClone(task));
    } catch {
      return held('protected', 'the linked task could not be checked');
    }
    try {
      const explanation = require('./task-explanation').taskExplanation(task);
      if (explanation.sources?.done_looks_like === 'explicit' && explanation.done_looks_like) {
        doneLooksLikes.push(explanation.done_looks_like);
      }
    } catch {}
  }

  const unsaved = unsavedHold(cwd);
  if (unsaved) return held('unsaved', unsaved);
  const pin = {};
  const reviewGap = reviewHold(mission, workerEngine, cwd, pin, doneLooksLikes);
  if (reviewGap) return held('review', reviewGap);
  // Pin the commit the review passed on. Only this commit (or a map-only
  // merge built on it) is pushed and merged, so a commit made after this
  // point never rides along.
  const headRead = run('git', ['rev-parse', 'HEAD'], cwd);
  const headSha = headRead.ok ? headRead.stdout : '';
  if (!/^[0-9a-f]{40,64}$/.test(headSha)) return held('branch', 'the latest commit could not be read');
  const pinnedTree = () => {
    const tree = run('git', ['rev-parse', `${headSha}^{tree}`], cwd);
    return tree.ok && tree.stdout === pin.tree;
  };
  if (!pin.tree || !pinnedTree()) return held('review', 'the code moved while the review was being checked');

  const branchRead = run('git', ['rev-parse', '--abbrev-ref', 'HEAD'], cwd);
  const branch = String(mission.worktree?.branch || branchRead.stdout || '').trim();
  if (!branch || branch === 'HEAD' || branch === 'master' || branch === 'main') {
    return held('branch', 'the work is not on its own branch');
  }
  // A fetch, push or PR request can take long enough for someone to
  // withdraw permission or submit a different review on the same tree.
  function recheck() {
    if (!policyOn(cwd)) return held('policy', 'self-landing was switched off or could not be confirmed');
    for (const [id, previous] of reviewedTasks) {
      let current;
      try { current = loadTask(id, cwd); } catch { /* hold if the store is unavailable */ }
      if (!current || typeof current !== 'object') return held('protected', 'a linked task could not be checked again');
      if (sentBack(current)) return held('approval', 'a linked task was sent back for changes');
      if (!require('node:util').isDeepStrictEqual(previous, current)) {
        return held('approval', 'a linked task changed during landing. Check it again');
      }
    }
    const latest = latestRunReceipt(mission.id, cwd);
    if (latest?.latest !== pin.name || latest.text !== pin.text) {
      return held('review', 'the latest review changed or became unavailable during landing');
    }
    return null;
  }
  if (!hasOrigin(cwd)) return landLocally({ headSha, branch, cwd, pinnedTree, recheck });
  const remoteHead =run('git', ['ls-remote', '--symref', 'origin', 'HEAD'], cwd);
  const base = (remoteHead.stdout.match(/^ref: refs\/heads\/(\S+)\s+HEAD$/m) || [])[1] || '';
  if (!remoteHead.ok || !base) return held('base', 'the main branch on GitHub could not be read');
  if (branch === base) return held('branch', 'the work is not on its own branch');

  const landing = mergeWithBase(headSha, base, branch, cwd);
  if (landing.hold) return held('conflict', landing.hold);
  const pushSha = landing.sha;

  if (!pinnedTree()) return held('review', 'the reviewed commit no longer holds the reviewed code');
  const beforePush = recheck();
  if (beforePush) return beforePush;
  // Find the open pull request from exactly this branch into the main
  // branch, or open one. Merge is always addressed by number, never by a
  // branch name gh might read as a number, and pinned to the pushed commit.
  const listed = run('gh', [
    'pr', 'list', '--head', branch, '--base', base, '--state', 'open',
    '--json', 'number,headRefName,baseRefName,isCrossRepository,isDraft,labels,reviewDecision',
  ], cwd);
  if (!listed.ok) return held('pull request', `open pull requests could not be read (${listed.stderr.split('\n')[0]})`);
  let rows;
  try {
    rows = JSON.parse(listed.stdout);
  } catch {
    rows = null;
  }
  if (!Array.isArray(rows)) return held('pull request', 'open pull requests could not be read');
  const matches = [];
  for (const pr of rows) {
    if (pr?.isCrossRepository === true) continue;
    if (pr?.isCrossRepository !== false || !pr.headRefName || !pr.baseRefName || !Number.isSafeInteger(pr.number) || pr.number <= 0) {
      return held('pull request', 'the open pull requests could not be confirmed');
    }
    if (pr.headRefName === branch && pr.baseRefName === base) matches.push(pr);
  }
  if (matches.length > 1) return held('pull request', 'more than one pull request is open for this branch');
  let number = matches.length ? matches[0].number : 0;
  if (number) {
    const hold = pullRequestHold(matches[0], cwd);
    if (hold) return held('pull request', `pull request #${number}: ${hold}`);
  }
  const afterList = recheck();
  if (afterList) return afterList;
  const push = run('git', ['push', 'origin', `${pushSha}:refs/heads/${branch}`], cwd);
  if (!push.ok) return held('push', `the branch could not be pushed (${push.stderr.split('\n')[0]})`);

  let url = '';
  if (!number) {
    const beforeCreate = recheck();
    if (beforeCreate) return beforeCreate;
    const title = String(mission.objective || branch).replace(/\s+/g, ' ').trim().slice(0, 70);
    const body = String(summary || '').trim() || `Receipt: ${mission.receipt_path || 'none recorded'}`;
    const created = run('gh', ['pr', 'create', '--head', branch, '--base', base, '--title', title, '--body', body], cwd);
    url = created.ok ? created.stdout.split('\n').pop().trim() : '';
    number = Number((url.match(/\/pull\/(\d+)$/) || [])[1] || 0);
    if (!created.ok || !number) {
      return held('pull request', `the pull request could not be opened (${(created.stderr || url).split('\n')[0]})`);
    }
  }
  const label = url || `pull request #${number}`;

  const afterWrite = recheck();
  if (afterWrite) return { ...afterWrite, url: label, line: afterWrite.line + '. Check ' + label };
  // Creating a PR or updating its head can change the review decision.
  const current = confirmedPullRequest(number, branch, base, pushSha, cwd);
  const hold = current ? pullRequestHold(current, cwd) : 'the updated pull request could not be confirmed';
  if (hold) return { ...held('pull request', `${label}: ${hold}`), url: label };
  const beforeMerge = recheck();
  if (beforeMerge) return { ...beforeMerge, url: label, line: beforeMerge.line + '. Check ' + label };
  const merge = run('gh', ['pr', 'merge', String(number), '--auto', '--merge', '--match-head-commit', pushSha], cwd);
  if (!merge.ok) return held('auto-merge', `auto-merge could not be switched on for ${label}`);
  try {
    recordQueuedPullRequest(cwd, {
      branch, base, number, pushed: pushSha, mission_id: mission.id || null,
      task_ids: jobs, task_attempts: attempts,
      // A catch-up or map edit can change the head after review. Only
      // attribute the check to the exact commit and attempts it covered.
      review: { ...pin.review, head: headSha, number,
        attempts: Object.fromEntries(taskIds.map(id => [id, attempts[id]])) },
      close_only_ids: jobs.filter(id => !taskIds.includes(id)),
      requeues: 0,
    }, { fresh: true });
  } catch {}
  const mapNote = landing.mapInboxed?.length ? ' (map edits saved to the map inbox)'
    : landing.mapMerged ? ' (map lines from both sides kept)' : '';
  return {
    merged: false,
    auto_merge: true,
    gate: null,
    url: label,
    pushed: pushSha,
    map_merged: landing.mapMerged || [],
    map_inboxed: landing.mapInboxed || [],
    line: `merges on its own once checks pass${mapNote}: ${label}`,
  };
}

const MAX_REQUEUES = 3;
// A merge nobody closed within a day may belong to an earlier week. Closing it
// later would count old work as a new landing, so a person decides.
const STALE_MERGE_MS = 24 * 60 * 60 * 1000;

// One queued branch: leave it, forget it, or catch it up and queue it again.
// Only the exact commit autoland queued (or its own catch-up) is re-queued; a
// push by anyone else, a closed pull request, or a real clash leaves it.
// GitHub keeps auto-merge on when master moves under a queued branch and the
// two clash, so a clashing branch is caught up even while still queued.
// GitHub runs holding a failed check on this pull request. gh exits nonzero
// when any check failed, so the list is read either way.
function failedCheckRuns(number, cwd) {
  const out = run('gh', ['pr', 'checks', String(number), '--json', 'bucket,link'], cwd);
  let checks = [];
  try {
    checks = JSON.parse(out.stdout || '[]');
  } catch {
    return [];
  }
  if (!Array.isArray(checks)) return [];
  const ids = checks
    .filter((check) => check && check.bucket === 'fail')
    .map((check) => (String(check.link || '').match(/\/actions\/runs\/(\d+)/) || [])[1])
    .filter(Boolean);
  return [...new Set(ids)];
}

// A new PR head may take time to start its checks. A catch-up is justified
// only when GitHub reports no checks at all on a blocked, mergeable head.
function staleMissingChecks(pr, entry, now) {
  const enabled = Date.parse(pr.autoMergeRequest?.enabledAt || '');
  const lastQueued = Date.parse(entry.requeued_at || entry.queued_at || '');
  return now - Math.max(enabled, Number.isFinite(lastQueued) ? lastQueued : 0) >= 15 * 60 * 1000
    && pr.mergeable === 'MERGEABLE' && pr.mergeStateStatus === 'BLOCKED'
    && (pr.reviewDecision === '' || pr.reviewDecision === 'APPROVED')
    && Array.isArray(pr.statusCheckRollup) && pr.statusCheckRollup.length === 0;
}

// Keep the evidence from the combined run before any catch-up changes the
// branch head. Retrying after a partial failure reuses the same repair job.
function handBackQueueFailure(entry, pr, outcome, cwd, dryRun, fileChecksTask, keep) {
  const checks = outcome.checks.map(check => check.name);
  if (!checks.length) checks.push('final merge checks');
  const shown = checks.join(', ');
  if (dryRun) return keep('would-hand-back', `final merge checks failed (${shown}); would send the failed run to a builder`);
  if (pr.autoMergeRequest) {
    const off = run('gh', ['pr', 'merge', String(entry.number), '--disable-auto'], cwd);
    if (!off.ok) return keep('waiting', 'final merge checks failed; could not pause auto-merge, will check again');
  }
  let task;
  try {
    task = fileChecksTask(mainCheckoutRoot(cwd) || cwd, { ...entry, checks, queue_failure: outcome });
  } catch {}
  if (!task?.id) return keep('waiting', 'final merge checks failed; could not record the repair job, will try again');
  return {
    ...keep('handed_back', `final merge checks failed (${shown}); the builder has the failed run`),
    checks_task: task.id, queue_failure: outcome,
  };
}

// Retrying a dropped change is another landing decision. A request to
// revise a job must also stop its older PR, even after new proof arrives.
function confirmedPullRequest(number, branch, base, sha, cwd) {
  const fresh = run('gh', ['pr', 'view', String(number), '--json',
    'number,state,headRefName,baseRefName,headRefOid,isCrossRepository,isDraft,labels,reviewDecision'], cwd);
  let current;
  try { if (fresh.ok) current = JSON.parse(fresh.stdout); } catch { /* wait for GitHub */ }
  return current?.number === number && current.state === 'OPEN' && current.isCrossRepository === false
      && current.headRefName === branch && current.baseRefName === base && current.headRefOid === sha
    ? current : null;
}

function pullRequestHold(pr, cwd) {
  const policy = landingPolicy(cwd);
  if (!policy) return 'self-landing is off or could not be confirmed';
  if (pr.reviewDecision === 'REVIEW_REQUIRED') return 'waiting for a reviewer';
  if (pr.isDraft === true) return 'still a draft; waiting for the author';
  if (pr.reviewDecision === 'CHANGES_REQUESTED') return 'a reviewer requested changes';
  if (pr.isDraft !== false || !['', 'APPROVED'].includes(pr.reviewDecision)
      || !Array.isArray(pr.labels) || pr.labels.some(l => typeof l?.name !== 'string' || !l.name.trim())) {
    return 'the review status or labels could not be confirmed';
  }
  const { heldLabel, holdLabelSetting } = require('./land-green');
  if (heldLabel(pr.labels.map(l => l.name), holdLabelSetting(policy))) return 'a label asks for a person to review it';
  return '';
}

function retryHold(entry, pr, cwd) {
  const reason = pullRequestHold(pr, cwd);
  if (reason) return reason;
  if (Object.hasOwn(entry, 'task_ids') && !Array.isArray(entry.task_ids)) return 'the linked tasks could not be confirmed';
  // Extra jobs carried for closure were never part of the mission review.
  // Older entries cannot distinguish those jobs, so check every linked ID.
  const closeOnly = new Set(Array.isArray(entry.close_only_ids) ? entry.close_only_ids : []);
  const taskDb = require('./task-db');
  for (const id of entry.task_ids || []) {
    if (closeOnly.has(id)) continue;
    try {
      const db = taskDb.open();
      if (sameQueuedJob(db, taskDb.getTask(db, id), queuedAttempt(entry, id))) continue;
    } catch { /* keep the entry for another check */ }
    return 'a linked task changed, needs review or could not be confirmed';
  }
  return '';
}

function requeueOne(entry, cwd, maxRequeues, now, dryRun, fileChecksTask, inScope) {
  const { branch, base, number } = entry;
  const label = `pull request #${number} (${branch})`;
  const keep = (state, line) => ({ branch, number, state, keep: true, line: `${label}: ${line}` });
  const forget = (state, line) => ({ branch, number, state, keep: false, line: `${label}: ${line}` });
  const viewed = run('gh', ['pr', 'view', String(number), '--json',
    'number,state,headRefName,baseRefName,headRefOid,isCrossRepository,autoMergeRequest,mergeable,mergedAt,mergeStateStatus,isDraft,labels,reviewDecision,statusCheckRollup'], cwd);
  let pr = null;
  try {
    pr = viewed.ok ? JSON.parse(viewed.stdout) : null;
  } catch {
    pr = null;
  }
  if (!inScope()) return null;
  if (!pr || typeof pr !== 'object') return keep('unreadable', 'github could not be read; will look again');
  // A PR can be retargeted while checks run, including between sweeps.
  // An incomplete response must not remove the only record of a pending job.
  if (pr.number !== number || !['OPEN', 'MERGED', 'CLOSED'].includes(pr.state)) {
    return keep('unreadable', 'the pull request could not be confirmed; will look again');
  }
  if (pr.state === 'CLOSED') return forget('closed', 'closed by someone; left alone');
  if (!pr.headRefName || !pr.baseRefName || typeof pr.isCrossRepository !== 'boolean'
      || typeof pr.headRefOid !== 'string' || !/^[0-9a-f]{40,64}$/.test(pr.headRefOid)) {
    return keep('unreadable', 'the pull request branches could not be confirmed; will look again');
  }
  if (pr.headRefName !== branch || pr.baseRefName !== base || pr.isCrossRepository) {
    return forget('moved', 'no longer points from this branch into the main branch; left for you');
  }
  // Only the commit autoland pushed counts as the member's own change; a merge
  // that carried someone else's push leaves the job for a person.
  if (pr.state === 'MERGED') {
    if (pr.headRefOid !== entry.pushed) return forget('merged', 'merged with commits someone else pushed; its job is left for you');
    // An old merge still closes its job, recorded as merged earlier so the
    // weekly board does not count last week's work as this week's landing.
    const mergedMs = require('./task-landing').isoTime(pr.mergedAt);
    if (!Number.isFinite(mergedMs) || mergedMs > now) {
      return keep('unreadable', 'the merge time could not be confirmed; will look again');
    }
    if (now - mergedMs > STALE_MERGE_MS) {
      return { ...forget('merged', 'merged over a day ago; closed without counting it as a new landing'), own: true, mergedAt: pr.mergedAt, stale: true };
    }
    return { ...forget('merged', 'merged'), own: true, mergedAt: pr.mergedAt };
  }
  // The green lander handed it back for failed hosted checks and switched
  // auto-merge off. Off here is on purpose, not a drop: switching it back on
  // would let the builder's fix merge on green without the lander's
  // protected-lane screen. Only the lander's own re-queue clears the mark.
  if (entry.checks_handed_back) {
    if (pr.autoMergeRequest && !dryRun) {
      const off = run('gh', ['pr', 'merge', String(number), '--disable-auto'], cwd);
      return keep('handed_back', off.ok
        ? 'with a builder for failed hosted checks; auto-merge switched off until the green lander screens the fix'
        : 'with a builder for failed hosted checks; auto-merge could not be switched off, will look again');
    }
    return keep('handed_back', 'with a builder for failed hosted checks; the green lander screens the fix and queues it again');
  }
  if (pr.headRefOid !== entry.pushed) return forget('changed', 'someone pushed to it after it was queued; left for you');
  const { readMergeQueueOutcome } = require('./merge-queue-outcome');
  const outcome = readMergeQueueOutcome((args) => run('gh', args, cwd), cwd, process.env, number, entry.pushed);
  if (!inScope()) return null;
  if (outcome.kind === 'unknown' || outcome.baseRefName !== base) return keep('unreadable', 'github could not confirm what happened in its merge line; will look again');
  if (outcome.kind === 'queued') return keep('queued', "in github's merge line");
  if (outcome.kind === 'failed') {
    // Respect a newly requested retry while GitHub starts its checks. The
    // failure still belongs to this exact head if the new run never starts.
    if (outcome.requested && pr.autoMergeRequest && (now - Date.parse(pr.autoMergeRequest.enabledAt) < 15 * 60 * 1000
        || pr.statusCheckRollup?.some(check => ['QUEUED', 'IN_PROGRESS', 'PENDING'].includes(check.status || check.state)))) {
      return keep('waiting', 'auto-merge was requested again after the failed final tests');
    }
    return handBackQueueFailure(entry, pr, outcome, cwd, dryRun, fileChecksTask, keep);
  }
  if (outcome.kind === 'removed' && outcome.reason !== 'invalid_merge_commit') {
    return keep('removed', `github removed it from the merge line (${outcome.reason}); left for review`);
  }
  let missingChecks = false;
  if (pr.autoMergeRequest && pr.mergeable !== 'CONFLICTING') {
    // A failed check holds the change forever. Run the failed checks again
    // once per pushed commit: a test that fails now and then passes, a real
    // failure fails twice and waits for a fix.
    const failed = pr.headRefOid === entry.pushed ? failedCheckRuns(number, cwd) : [];
    if (failed.length && entry.reran !== entry.pushed) {
      if (!inScope()) return null;
      if (dryRun) {
        const hold = retryHold(entry, pr, cwd);
        return hold ? keep('waiting', hold) : keep('would-rerun', 'a check failed; would run the failed checks again once');
      }
      const reran = [];
      for (const id of failed) {
        if (!inScope()) return null;
        const hold = retryHold(entry, pr, cwd);
        if (hold) {
          if (!reran.length) return keep('waiting', hold);
          break;
        }
        if (run('gh', ['run', 'rerun', id, '--failed'], cwd).ok) reran.push(id);
      }
      if (reran.length) return { ...keep('rerun', 'a check failed; ran the failed checks again once'), reran: entry.pushed };
      return keep('queued', 'a check failed and could not be run again; will look again');
    }
    if (failed.length) return keep('failing', 'its checks failed again after one retry; it needs a fix');
    if (!staleMissingChecks(pr, entry, now) || outcome.kind !== 'outside' || !outcome.requested) {
      return keep('queued', 'waiting for github to allow this change into the merge line');
    }
    const gate = require('./land-green').readHostedGate(cwd, base);
    if (!gate.known) return keep('unreadable', 'github could not confirm the required checks; will look again');
    if (!gate.guarded || !gate.merge_queue) return keep('waiting', 'waiting for github to allow this change to merge');
    missingChecks = true;
  }
  // Leave a held draft alone even when it conflicts. A merge conflict
  // would otherwise send its tasks back to a builder.
  const review = pullRequestHold(pr, cwd);
  if (review) return keep('waiting', review);
  // No permanent give-up. After the catch-up limit the change waits on the
  // list; once the main branch has moved past the one it last caught up
  // with, the count starts over and it is caught up again.
  let restart = false;
  const limitReached = (Number(entry.requeues) || 0) >= maxRequeues;
  if (missingChecks || limitReached) {
    if (!dryRun && !run('git', ['fetch', '-q', 'origin', `+refs/heads/${base}:refs/remotes/origin/${base}`], cwd).ok) {
      return keep('unreadable', 'the main branch could not be fetched; will look again');
    }
    const baseNow = run('git', ['rev-parse', `refs/remotes/origin/${base}`], cwd);
    if (!baseNow.ok || !/^[0-9a-f]{40,64}$/.test(baseNow.stdout)) return keep('unreadable', 'the main branch could not be read; will look again');
    if (missingChecks) {
      const alreadyIncluded = run('git', ['merge-base', '--is-ancestor', baseNow.stdout, entry.pushed], cwd);
      if (alreadyIncluded.ok || entry.base_sha === baseNow.stdout) return keep('waiting', 'required checks never started; waiting for a newer main branch to start them again');
      if (alreadyIncluded.status !== 1) return keep('unreadable', 'could not compare the queued commit with the main branch; will look again');
    }
    if (limitReached && (!entry.base_sha || entry.base_sha === baseNow.stdout)) {
      return { ...keep('waiting', `dropped again after ${maxRequeues} catch-ups; tries again once the main branch moves`), base_sha: baseNow.stdout };
    }
    restart = limitReached;
  }
  // A dry run never fetches, pushes, or switches auto-merge back on. GitHub's
  // own clash flag stands in for the catch-up it would try.
  if (dryRun) {
    if (pr.mergeable === 'CONFLICTING') return { ...forget('clash', 'clashes with the main branch; left for you'), why: 'it clashes with the main branch' };
    const hold = retryHold(entry, pr, cwd);
    if (hold) return keep('waiting', hold);
    return keep('would-requeue', 'would catch it up with the main branch and queue it again');
  }
  const fetched = run('git', ['fetch', '-q', 'origin', `+refs/heads/${branch}:refs/remotes/origin/${branch}`], cwd);
  const remote = run('git', ['rev-parse', `refs/remotes/origin/${branch}`], cwd);
  if (!fetched.ok || !remote.ok || remote.stdout !== entry.pushed) {
    return keep('unreadable', 'the branch on github could not be read; will look again');
  }
  const landing = mergeWithBase(entry.pushed, base, branch, cwd, { catchUp: true });
  if (landing.hold) return { ...forget('clash', `${landing.hold}; left for you`), why: landing.hold, files: landing.files || [] };
  if (missingChecks && landing.current) return keep('waiting', 'required checks never started; waiting for a newer main branch to start them again');
  if (!landing.current) {
    if (!inScope()) return null;
    const hold = retryHold(entry, pr, cwd);
    if (hold) return keep('waiting', hold);
    const push = run('git', ['push', 'origin', `${landing.sha}:refs/heads/${branch}`], cwd);
    if (!push.ok) return keep('push', `the catch-up could not be pushed (${push.stderr.split('\n')[0]})`);
  }
  if (!inScope()) return null;
  // A push can dismiss an approval, and a reviewer can stop the retry
  // during the fetch. Confirm the updated PR before requesting a merge.
  const current = confirmedPullRequest(number, branch, base, landing.sha, cwd);
  if (!inScope()) return null;
  const hold = current ? retryHold(entry, current, cwd) : 'the updated pull request could not be confirmed';
  if (hold) return { ...keep('waiting', hold), pushed: landing.sha };
  const merge = run('gh', ['pr', 'merge', String(number), '--auto', '--merge', '--match-head-commit', landing.sha], cwd);
  // The catch-up may already be on github; carry it so the next look does not
  // mistake our own push for someone else's.
  if (!merge.ok) return { ...keep('auto-merge', 'auto-merge could not be switched back on; will look again'), pushed: landing.sha };
  return {
    branch, number, state: 'requeued', keep: true, pushed: landing.sha, base_sha: landing.base || null, restart,
    line: `${label}: ${landing.current ? 'queued again' : 'caught up with the main branch and queued again'}${restart ? ' (the main branch moved, so the catch-up count started over)' : ''}`,
  };
}

// The job picker's own hold test, so the two never drift apart. A row that
// cannot be read counts as held.
function heldAtClose(row) {
  if (!row || typeof row !== 'object') return true;
  return Boolean(require('./member-task-pick').heldForPerson(row));
}

function activeJob(row) {
  return row && ['open', 'claimed', 'review'].includes(row.status);
}

function queuedAttempt(entry, id) {
  return Object.hasOwn(entry, 'task_attempts') ? entry.task_attempts?.[id] ?? null : undefined;
}

function sameQueuedJob(db, row, attempt) {
  if (!activeJob(row) || row.metadata_unreadable
    || heldAtClose(row) || sentBack(row)) return false;
  // Only queues written before task_attempts existed can use the
  // first-attempt fallback. An unreadable or missing stamp never qualifies.
  const legacy = attempt === undefined;
  const current = require('./task-db').mergeAttempt(db, row.id, { firstOnly: legacy });
  if (!current) return false;
  return legacy ? !row.metadata?.human_revision_count : current.event_id === attempt;
}

function defaultCloseTask(id, { approval, number, stale = false, attempt, landing }) {
  const taskDb = require('./task-db');
  const db = taskDb.open();
  let row;
  const out = taskDb.doneTask(db, {
    id, actor: 'autoland', allowReview: true, autoAccepted: true,
    canComplete(current) {
      row = current;
      return approval.current(current) && sameQueuedJob(db, current, attempt);
    },
    action: stale ? 'merged_earlier' : 'merged', landing,
    proof: stale ? `its own pull request #${number} merged over a day ago; closed without counting it as a new landing`
      : `its own pull request #${number} merged`,
  });
  return { ...out, replaced: row?.metadata?.replaced_pull_requests, held: activeJob(row) && !out.updated };
}

// The member's own change merged: close every job it was queued for. A job
// already closed, or one that cannot be read, is left as it is. Each closed
// job hands back the clashing pull requests its redo replaced.
function closeMergedJobs(entry, closeTask, { stale = false, mergedAt } = {}) {
  const ids = Array.isArray(entry.task_ids) ? entry.task_ids.filter((id) => typeof id === 'string' && id.trim()) : [];
  const closed = [];
  const replaced = [];
  const held = [];
  for (const id of ids) {
    let out = null;
    try {
      const attempt = queuedAttempt(entry, id);
      const { number, branch, pushed, review } = entry;
      const landing = { number, head: pushed, merged_at: mergedAt };
      if (attempt && review?.attempts?.[id] === attempt && Array.isArray(entry.close_only_ids) && !entry.close_only_ids.includes(id)
          && review.head === pushed && review.number === number) {
        landing.review = review;
      }
      out = closeTask(id, { number, branch, stale, attempt, landing });
    } catch {
      out = { held: true };
    }
    if (out?.held) held.push(id);
    if (!out || !out.updated) continue;
    closed.push(id);
    if (Array.isArray(out.replaced)) replaced.push(...out.replaced);
  }
  return { closed, replaced, held };
}

// A clashing pull request stayed open after its job's redo merged, one more
// stale change for a person to sweep (2026-10-15: 29 open, most of them
// replaced). Close it once the redo merges, unless someone else pushed to it
// or it is no longer open.
function closeReplacedPullRequests(replaced, number, cwd) {
  const closed = [];
  for (const old of replaced) {
    if (!old || !Number.isInteger(old.number) || old.number <= 0 || old.number === number) continue;
    if (closed.includes(old.number)) continue;
    const viewed = run('gh', ['pr', 'view', String(old.number), '--json', 'state,headRefOid'], cwd);
    let pr = null;
    try {
      pr = viewed.ok ? JSON.parse(viewed.stdout) : null;
    } catch {
      pr = null;
    }
    if (!pr || pr.state !== 'OPEN' || pr.headRefOid !== old.pushed) continue;
    const done = run('gh', ['pr', 'close', String(old.number), '--comment',
      `Replaced by #${number}, which merged. Its job is done.`], cwd);
    if (done.ok) closed.push(old.number);
  }
  return closed;
}

// A clashing change is dropped from the merge line, and its job used to sit in
// review forever with one line in a terminal (2026-10-15: fifteen green pull
// requests stuck clashing, none picked up again). The job goes back on the
// list instead; the member's next run sees the old branch clashes and starts
// from the main branch. After two such restarts it stays for a person.
const MAX_CLASH_RESTARTS = 2;

function defaultSendBack(id, { approval, number, pushed, why, attempt }) {
  const taskDb = require('./task-db');
  const db = taskDb.open();
  return taskDb.inWriteTransaction(db, () => {
    const row = taskDb.getTask(db, id);
    if (row?.status !== 'review' || !approval.current(row) || !sameQueuedJob(db, row, attempt)) return { reopened: false };
    const restarts = Number(row.metadata && row.metadata.clash_restarts) || 0;
    if (restarts >= MAX_CLASH_RESTARTS) return { reopened: false };
    // Remember the clashing change so the redo's merge can close it.
    const prior = Array.isArray(row.metadata && row.metadata.replaced_pull_requests) ? row.metadata.replaced_pull_requests : [];
    return taskDb.reopenTask(db, {
      id, actor: 'autoland', fromReview: true,
      metadata: { clash_restarts: restarts + 1, replaced_pull_requests: [...prior, { number, pushed }] },
      reason: `pull request #${number} could not merge: ${why}; start again from the main branch`,
    });
  });
}

// The dry run's stand-ins: the same checks the real close and send-back make,
// read only.
function wouldClose(id, { approval, attempt }) {
  const taskDb = require('./task-db');
  const db = taskDb.open();
  const row = taskDb.getTask(db, id);
  const updated = approval.current(row) && sameQueuedJob(db, row, attempt);
  return { updated, held: activeJob(row) && !updated };
}

function wouldSendBack(id, { approval, attempt }) {
  const taskDb = require('./task-db');
  const db = taskDb.open();
  const row = taskDb.getTask(db, id);
  const restarts = Number(row && row.metadata && row.metadata.clash_restarts) || 0;
  return { reopened: approval.current(row) && row.status === 'review' && sameQueuedJob(db, row, attempt) && restarts < MAX_CLASH_RESTARTS };
}

function sendBackClashedJobs(entry, why, sendBack) {
  const ids = Array.isArray(entry.task_ids) ? entry.task_ids.filter((id) => typeof id === 'string' && id.trim()) : [];
  const sent = [];
  for (const id of ids) {
    let out = null;
    try {
      out = sendBack(id, { number: entry.number, branch: entry.branch, pushed: entry.pushed, why, attempt: queuedAttempt(entry, id) });
    } catch {
      out = null;
    }
    if (out && out.reopened) sent.push(id);
  }
  return sent;
}

// A mission can queue its change while a sweep is reading GitHub. Apply only
// the sweep's own changes to the list as it stands now: an entry someone
// added or rewrote meanwhile is kept as they left it.
function mergeQueueChanges(latest, snapshot, swept) {
  const out = { ...latest };
  for (const [key, before] of Object.entries(snapshot)) {
    if (JSON.stringify(latest[key]) !== JSON.stringify(before)) continue;
    if (key in swept) out[key] = swept[key];
    else delete out[key];
  }
  return out;
}

// Look at every branch autoland queued and re-queue the ones GitHub dropped.
// A branch whose own change merged closes the jobs it was queued for; one that
// clashes sends its jobs back on the list. dryRun reads GitHub and the job
// list, says what it would do, and changes nothing anywhere.
// A clash no job took back (no job was queued with it, or its jobs already
// restarted twice) goes to a builder as a new job naming the files, so it is
// never only a line for the owner.
function defaultHandBack(entry, files, cwd) {
  const root = mainCheckoutRoot(cwd) || cwd;
  const { fileConflictTask } = require('./land-green');
  return fileConflictTask(root, { branch: entry.branch, base: entry.base, head: entry.pushed, files });
}

// A job on the entry that a person held for themselves, or that someone has
// claimed, still owns the clash: a new builder job would be a second copy of
// work already spoken for. Unreadable jobs do not count.
function clashSpokenFor(entry) {
  const ids = Array.isArray(entry.task_ids) ? entry.task_ids.filter((id) => typeof id === 'string' && id.trim()) : [];
  if (!ids.length) return false;
  try {
    const taskDb = require('./task-db');
    const db = taskDb.open();
    return ids.some((id) => {
      const row = taskDb.getTask(db, id);
      return Boolean(row) && (row.status === 'claimed' || Boolean(require('./member-task-pick').heldForPerson(row)));
    });
  } catch {
    return false;
  }
}

function wouldHandBack() {
  return { id: null, inserted: false, would: true };
}

function requeueDroppedAutolands({ cwd, maxRequeues = MAX_REQUEUES, closeTask = defaultCloseTask, sendBack = defaultSendBack, handBack = defaultHandBack, fileChecksTask = require('./land-green').fileHostedChecksTask, now = Date.now(), dryRun = false } = {}) {
  const file = queueFile(cwd);
  if (!file) return { checked: 0, results: [], line: 'not inside a git checkout' };
  if (!policyOn(cwd)) return { checked: 0, results: [], line: 'self-landing is not switched on in the main checkout' };
  if (dryRun) {
    closeTask = wouldClose;
    sendBack = wouldSendBack;
    handBack = wouldHandBack;
  }
  const entries = readQueue(file);
  const snapshot = JSON.parse(JSON.stringify(entries));
  const taskDb = require('./task-db');
  const approval = Object.keys(entries).length ? taskDb.approvalScope(mainCheckoutRoot(cwd) || cwd) : null;
  const scopedClose = (id, opts) => closeTask(id, { ...opts, approval });
  const scopedSendBack = (id, opts) => sendBack(id, { ...opts, approval });
  const results = [];
  for (const [key, entry] of Object.entries(entries)) {
    const valid = entry && typeof entry.branch === 'string' && entry.branch === key && typeof entry.base === 'string'
      && Number.isInteger(entry.number) && entry.number > 0 && /^[0-9a-f]{40,64}$/.test(String(entry.pushed || ''));
    // The queue belongs to the checkout. Keep the entire PR pending when
    // any linked job belongs to a different business, including in preview.
    const ids = Array.isArray(entry?.task_ids) ? entry.task_ids : [];
    const inScope = () => ids.every(id => {
      if (typeof id !== 'string' || !id.trim()) return false;
      const row = taskDb.getTask(taskDb.open(), id);
      return !row || approval.current(row);
    });
    if (valid && !inScope()) continue;
    const result = valid ? requeueOne(entry, cwd, maxRequeues, now, dryRun, fileChecksTask, inScope)
      : { branch: key, state: 'unreadable', keep: false, line: `${key}: queue entry could not be read; dropped from the list` };
    if (!result || (valid && !inScope())) continue;
    if (valid && result.own) {
      const merged = closeMergedJobs(entry, scopedClose, result);
      result.closed = merged.closed;
      const n = result.closed.length;
      if (n) result.line += `; ${dryRun ? 'would close' : 'closed'} ${n === 1 ? 'its job' : `its ${n} jobs`}`;
      if (merged.held.length) {
        result.held = merged.held;
        result.line += '; ' + merged.held.length + (merged.held.length === 1 ? ' job' : ' jobs') + ' left open for review';
      }
      result.replaced = dryRun ? [] : closeReplacedPullRequests(merged.replaced, entry.number, cwd);
      if (result.replaced.length) {
        result.line += `; closed the clashing ${result.replaced.length === 1 ? 'change' : 'changes'} it replaced (${result.replaced.map((r) => `#${r}`).join(', ')})`;
      }
    }
    if (valid && result.state === 'clash') {
      result.sent_back = sendBackClashedJobs(entry, result.why, scopedSendBack);
      const n = result.sent_back.length;
      const went = dryRun ? 'would go' : 'went';
      if (n) result.line = result.line.replace(/; left for you$/, `; ${n === 1 ? `its job ${went}` : `its ${n} jobs ${went}`} back on the list`);
      if (!n && Array.isArray(result.files) && result.files.length && !clashSpokenFor(entry)) {
        let task = null;
        try { task = handBack(entry, result.files, cwd); } catch { task = null; }
        if (task && (task.id || task.would)) {
          result.hand_back = task;
          result.line = result.line.replace(/; left for you$/, dryRun ? '; would go back to a builder as a job'
            : `; went back to a builder as job ${task.id}`);
        }
      }
    }
    results.push(result);
    if (!result.keep) delete entries[key];
    else if (result.queue_failure && result.checks_task) {
      entries[key] = { ...entry, checks_handed_back: entry.pushed, checks_task: result.checks_task, queue_failure: result.queue_failure };
    }
    else if (result.state === 'requeued' || (result.pushed && result.pushed !== entry.pushed)) {
      const requeues = result.restart ? 1 : (Number(entry.requeues) || 0) + 1;
      const next = { ...entry, pushed: result.pushed, requeues, requeued_at: new Date().toISOString() };
      if (result.base_sha) next.base_sha = result.base_sha;
      entries[key] = next;
    } else if (result.state === 'waiting' && result.base_sha && result.base_sha !== entry.base_sha) {
      entries[key] = { ...entry, base_sha: result.base_sha };
    } else if (result.reran) {
      entries[key] = { ...entry, reran: result.reran, reran_at: new Date().toISOString() };
    }
  }
  if (results.length && !dryRun) writeQueue(file, mergeQueueChanges(readQueue(file), snapshot, entries));
  const requeued = results.filter((r) => r.state === 'requeued').length;
  const rerun = results.filter((r) => r.state === 'rerun').length;
  const closed = results.reduce((sum, r) => sum + (r.closed ? r.closed.length : 0), 0);
  const closedNote = (closed ? `; ${closed} finished ${closed === 1 ? 'job' : 'jobs'} closed after merging` : '')
    + (rerun ? `; ${rerun} failed ${rerun === 1 ? 'check' : 'checks'} run again` : '');
  const line = results.length
    ? `${requeued} of ${results.length} queued ${results.length === 1 ? 'change' : 'changes'} put back in line${closedNote}`
    : 'nothing is waiting in github\'s merge line';
  return { checked: results.length, requeued, rerun, closed, results, line };
}

// The team loop is not the only thing running. On 2026-10-15 it swept for the
// last time at 07:03, two member changes merged at 07:05, and their jobs
// waited a week while mission runs kept going. A finished mission run looks at
// the merge line too, but only while the loop is down: a live loop does it
// along with its code refresh and two-hour warning, which a second caller
// would throw off. It takes the loop's lock and its own five-minute timer, so
// a loop starting mid-pass never overlaps it. Nothing queued, or self-landing
// off: GitHub is not called.
function teamLoopAlive(cwd) {
  const root = mainCheckoutRoot(cwd);
  if (!root) return false;
  let pid = null;
  try {
    pid = JSON.parse(fs.readFileSync(path.join(root, '.atris', 'state', 'member-up.json'), 'utf8')).pid;
  } catch {
    return false;
  }
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

function sweepAfterMissionRun({ cwd, now = Date.now(), requeue = requeueDroppedAutolands } = {}) {
  if (!policyOn(cwd)) return null;
  const file = queueFile(cwd);
  if (!file || !Object.keys(readQueue(file)).length) return null;
  if (teamLoopAlive(cwd)) return null;
  return require('./member-up').withMaintenanceLock(
    { cwd, now, stateFile: 'mission-merge-pass.json' },
    () => requeue({ cwd, now }),
  );
}

module.exports = {
  autolandMemberRun,
  sweepAfterMissionRun,
  landingDestination,
  requeueDroppedAutolands,
  recordQueuedPullRequest,
  queuedPullRequest,
  policyOn,
  codeStatus,
  gitCodeState,
};
