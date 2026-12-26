'use strict';

const fs = require('fs');
const path = require('path');
const { createHash, createHmac, randomUUID } = require('crypto');
const { fetchCloudMissionStatus, cloudEvidence } = require('./cloud-mission');

const { loopScope } = require('./element-loop-scope');

// Before dispatch, a cloud wish has no remote task ID. Fold only these
// local decisions. Keep every actual receipt for the task-based queue.
function wishQueue(wishes, scope) {
  const pending = new Map();
  const excluded = new Set();
  const receipts = [];
  for (const row of wishes) {
    const id = typeof row.id === 'string' && row.id.trim() ? row.id : null;
    if (id && !scope.visible(row)) excluded.add(id);
    const waiting = row.status === 'needs_input' || row.status === 'waiting_input';
    const local = id && waiting && row.task_id == null && !row.dispatched_at;
    if (row.cloud === true && !local) receipts.push(row);
    if (!id) continue;
    if ((!waiting && row.status) || row.task_id != null || row.dispatched_at) {
      pending.delete(id);
      continue;
    }
    if (!local) continue;
    const prior = pending.get(id);
    pending.set(id, {
      cloud: row.cloud ?? prior?.cloud,
      scope: row.cloud_scope ?? prior?.scope,
      n: row.n ?? prior?.n,
      confirmed: row.confirmed ?? prior?.confirmed,
      question: row.questions?.[0] ?? prior?.question,
    });
  }
  const decisions = [];
  for (const [id, item] of pending) {
    if (item.cloud !== true || excluded.has(id)) continue;
    const numbered = Number.isSafeInteger(item.n) && item.n > 0;
    const approved = item.confirmed === true;
    const approval = typeof item.question === 'string' && require('./wish-confirm').isConfirmQuestion(item.question);
    decisions.push({
      owner: numbered ? 'Wish #' + item.n : 'Cloud wish',
      status: approved ? 'cloud receipt pending' : approval ? 'awaiting approval' : 'awaiting input',
      title: !item.scope ? 'Original workspace unknown. Check cloud tasks before filing a new wish.'
        : approved ? 'Check cloud tasks before retrying.' : 'Review the request with atris wish list.',
    });
  }
  return { decisions, receipts, excludedWishes: excluded };
}

function queue(root, rows) {
  const scope = loopScope(root);
  const excluded = new Set();
  const jobs = new Map();
  let invalid = 0;
  // A granted wish can be sent again. Each distinct remote task is a loop,
  // even if the local wish has since been marked closed.
  let incomplete = false;
  const wishes = require('./next-moves').readWishRecords(root, () => { incomplete = true; });
  const { decisions, receipts, excludedWishes } = wishQueue(wishes, scope);
  // A receipt may omit the binding present on its original question.
  for (const receipt of receipts) {
    if (excludedWishes.has(receipt.id)) excluded.add(receipt.task_id);
  }
  for (const row of rows.concat(receipts)) {
    if (row?.cloud !== true) continue;
    const id = row.task_id;
    if (typeof id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(id) || ['current', 'by-key'].includes(id)) invalid++;
    else if (!scope.visible(row)) excluded.add(id);
    else jobs.set(id, { task_id: id, text: row.text, business_id: row.business_id, scope: scope.key });
  }
  // Multiple grants may name the same remote task. A conflicting grant
  // must not revive that task through an older untagged record.
  for (const id of excluded) jobs.delete(id);
  return { jobs: [...jobs.values()], invalid, incomplete, decisions };
}

function viewer() {
  return require('../utils/auth').readActiveCredentials()?.token?.trim();
}

// Bind the ordered statuses to this viewer and the exact enqueue receipts.
// The cache contains no IDs, titles, response text or credentials.
function sign(token, jobs, at, statuses) {
  return createHmac('sha256', token).update('atris.element.cloud.v3\0')
    .update(JSON.stringify([jobs, at, statuses])).digest('hex');
}

function cacheFile(root) {
  const file = path.join(root, '.atris', 'state', 'element-cloud-loops.json');
  if (fs.realpathSync(path.dirname(file)) !== path.join(fs.realpathSync(root), '.atris', 'state')) {
    throw Error('Cloud status directory is outside the project');
  }
  return file;
}

function statusOf(card) {
  if (card.status === 'completed') {
    const { complete, disputed } = cloudEvidence(card);
    if (!complete) return null;
    if (disputed) {
      return 'needs review · not all checks passed';
    }
    return 'reported complete · proof unchecked';
  }
  if (['failed', 'cancelled', 'canceled'].includes(card.status)) return card.status;
  if (!['pending', 'in_progress', 'running', 'blocked', 'paused'].includes(card.status)) return null;
  if (card.state === 'done' || card.state === 'stopped') return null;
  if (card.state === 'your_turn') return 'needs your input';
  if (card.state === 'waiting_for_computer') return 'waiting for computer';
  return card.status.replaceAll('_', ' ');
}

async function refresh(root, deps = {}) {
  const { jobs } = queue(root, require('./next-moves').readMissionRecords(root));
  if (!jobs.length) return;
  const file = cacheFile(root);
  const token = viewer();
  if (!token) return;
  // Reserve the latest refresh across CLI processes, even within one clock
  // tick. Never hold the writer lock during a network request.
  const ticket = randomUUID();
  const marker = file + '.refresh';
  const locked = fn => require('./feed-core')._internal.withQueueLock(root, fn,
    { lockName: 'cloud-refresh.lock', busy: 'Cloud status is busy. Try again shortly.' });
  locked(() => {
    fs.rmSync(marker, { force: true });
    fs.writeFileSync(marker, ticket, { flag: 'wx', mode: 0o600 });
  });
  const at = Date.now();
  const statuses = jobs.map(() => null);
  let next = 0;
  async function worker() {
    while (next < jobs.length && viewer() === token && loopScope(root).key === jobs[0].scope) {
      const i = next++;
      try {
        const card = await fetchCloudMissionStatus(jobs[i].task_id, {
          loadCredentials: () => ({ token }), apiRequestJson: deps.apiRequestJson,
        });
        statuses[i] = statusOf(card);
      } catch { /* An unavailable mission must replace any earlier observation. */ }
    }
  }
  await Promise.all(Array.from({ length: Math.min(3, jobs.length) }, worker));
  cacheFile(root);
  locked(() => {
    const latest = fs.existsSync(marker) && fs.lstatSync(marker).isFile() && fs.readFileSync(marker, 'utf8') === ticket;
    if (latest) fs.rmSync(marker);
    if (viewer() !== token) throw Error('Session changed during cloud refresh. Run atris element loops --cloud again.');
    if (loopScope(root).key !== jobs[0].scope) throw Error('Workspace changed during cloud refresh. Run atris element loops --cloud again.');
    if (!latest) return;
    const tmp = file + '.' + ticket;
    const tag = sign(token, jobs, at, statuses);
    fs.writeFileSync(tmp, JSON.stringify({ at, statuses, tag }), { flag: 'wx', mode: 0o600 });
    try { fs.renameSync(tmp, file); } finally { fs.rmSync(tmp, { force: true }); }
  });
}

function snapshot(root, rows, displayText) {
  const { jobs, invalid, incomplete, decisions } = queue(root, rows);
  const result = { cloud_wishes: incomplete ? [] : decisions, cloud_journal_incomplete: incomplete, cloud_missions: [], cloud_unchecked: jobs.length + invalid };
  if (!jobs.length) return result;
  try {
    const token = viewer();
    if (!token) return result;
    const file = cacheFile(root);
    if (!fs.lstatSync(file).isFile()) return result;
    const { at, statuses, tag } = JSON.parse(fs.readFileSync(file, 'utf8'));
    const age = Date.now() - at;
    if (age < 0 || age >= 900000 || tag !== sign(token, jobs, at, statuses)) return result;
    result.cloud_checked_at = new Date(at).toISOString();
    statuses.forEach((status, i) => {
      if (!status) return;
      const task_sha256 = createHash('sha256').update(jobs[i].task_id).digest('hex');
      result.cloud_missions.push({ owner: 'Cloud', task_sha256, status,
        title: displayText(jobs[i].text, 'Private cloud mission') || 'Cloud mission' });
      result.cloud_unchecked--;
    });
  } catch { /* Absent or unreadable status is unknown. */ }
  return result;
}

module.exports = { refresh, snapshot };
