'use strict';

const fs = require('fs');
const path = require('path');
const { createHash, createHmac, randomUUID } = require('crypto');
const { fetchCloudMissionStatus, cloudEvidence } = require('./cloud-mission');

function queue(root, rows) {
  const jobs = new Map();
  let invalid = 0;
  // A granted wish can be sent again. Each distinct remote task is a loop,
  // even if the local wish has since been marked closed.
  let incomplete = false;
  const wishes = require('./next-moves').readWishRecords(root, () => { incomplete = true; });
  for (const row of rows.concat(wishes)) {
    if (row?.cloud !== true) continue;
    const id = row.task_id;
    if (typeof id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(id) || ['current', 'by-key'].includes(id)) invalid++;
    else jobs.set(id, { task_id: id, text: row.text, business_id: row.business_id });
  }
  return { jobs: [...jobs.values()], invalid, incomplete };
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
    while (next < jobs.length && viewer() === token) {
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
    if (!latest) return;
    const tmp = file + '.' + ticket;
    const tag = sign(token, jobs, at, statuses);
    fs.writeFileSync(tmp, JSON.stringify({ at, statuses, tag }), { flag: 'wx', mode: 0o600 });
    try { fs.renameSync(tmp, file); } finally { fs.rmSync(tmp, { force: true }); }
  });
}

function snapshot(root, rows, displayText) {
  const { jobs, invalid, incomplete } = queue(root, rows);
  const result = { cloud_journal_incomplete: incomplete, cloud_missions: [], cloud_unchecked: jobs.length + invalid };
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
