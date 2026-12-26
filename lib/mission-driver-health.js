'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { pidAlive } = require('./process-alive');
const { shortHash } = require('./mission-core');

function processId(pid) {
  if (typeof pid !== 'number' && !(typeof pid === 'string' && /^\d+$/.test(pid))) return null;
  return Number.isInteger(Number(pid)) && Number(pid) > 0 ? Number(pid) : null;
}

function missionLockOwnerIsAlive(pid) {
  return pidAlive(processId(pid));
}

function missionDriverShortId(mission) {
  const id = String(mission?.id || mission || 'mission').trim();
  return id.slice(-8).replace(/[^a-zA-Z0-9_-]/g, '') || shortHash(id);
}

function missionDriverPaths(mission, root = process.cwd(), { starting = false } = {}) {
  const shortId = missionDriverShortId(mission);
  const paths = {
    shortId,
    stateFile: path.join(root, '.atris', 'state', `mission-driver-${shortId}.json`),
    logFile: path.join(root, 'atris', 'logs', `mission-${shortId}-driver.log`),
    lockFile: path.join(root, '.atris', 'state', `mission-${mission.id}.lock`),
  };
  // Keep existing filenames for the first owner. A second mission gets
  // stable paths even if the first owner's files are later removed.
  const key = require('node:crypto').createHash('sha256').update(String(mission.id)).digest('hex');
  const separate = {
    ...paths,
    stateFile: path.join(root, '.atris', 'state', `mission-driver-${shortId}-${key}.json`),
    logFile: path.join(root, 'atris', 'logs', `mission-${shortId}-${key}-driver.log`),
  };
  const entry = file => {
    try { return fs.lstatSync(file, { throwIfNoEntry: false }); }
    catch (error) { if (starting) throw error; }
  };
  const reserved = entry(separate.stateFile) || entry(separate.logFile);
  // A status query with no log yet keeps the usual default path. Only
  // launching allocates a new filename. Never point at a foreign log.
  if (!starting && (reserved || !entry(paths.logFile))) return reserved ? separate : paths;
  const state = localRecord(root, paths.stateFile);
  if (!starting) return state?.mission_id != null && state.mission_id !== mission.id ? separate : paths;
  // Never append to an orphaned log or overwrite unidentifiable history.
  const conflict = state?.mission_id !== mission.id && (entry(paths.stateFile) || entry(paths.logFile));
  const selected = conflict || reserved ? separate : paths;
  const log = entry(selected.logFile);
  if (log && (!log.isFile() || log.nlink !== 1)) throw new Error('The mission log is not a private file.');
  if (entry(selected.stateFile) && localRecord(root, selected.stateFile)?.mission_id !== mission.id) {
    throw new Error('Could not confirm which mission owns the worker record.');
  }
  return selected;
}

// Serialize only the choice of files and publication of the PID. A worker
// never holds this lock while doing the job.
function withDriverSlot(mission, root, action) {
  const file = path.join(root, '.atris', 'state', `driver-start-${missionDriverShortId(mission)}.lock`);
  const { acquireFileLock } = require('./file-lock');
  const deadline = Date.now() + 2000;
  const wait = new Int32Array(new SharedArrayBuffer(4));
  do {
    const lock = acquireFileLock(file, { isAlive: pidAlive });
    if (lock.ok) {
      try { return action(); } finally { lock.release(); }
    }
    Atomics.wait(wait, 0, 0, 10);
  } while (Date.now() < deadline);
  throw new Error('Another mission worker is starting. Try again shortly.');
}

// Element may inspect another checkout. Only read ordinary local records,
// never a redirected state directory, pipe or file outside this project.
function localRecord(root, file) {
  try {
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!stat?.isFile() || stat.size > 1024 * 1024) return null;
    if (fs.realpathSync(file) !== path.join(fs.realpathSync(root), '.atris', 'state', path.basename(file))) return null;
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch { return null; }
}

// Older state files carry a PID but no mission ID. Keep those records
// usable unless another journal entry could own the same short filename.
function legacyDriverMatches(mission, root, shortId, missions) {
  if (!missions) {
    const file = path.join(root, '.atris', 'state', 'missions.jsonl');
    try {
      const stat = fs.lstatSync(file, { throwIfNoEntry: false });
      if (!stat) return true;
      if (!stat.isFile()) return false;
      missions = require('./next-moves').latestMissionRecords(root);
    } catch { return false; }
  }
  for (const id of missions.keys()) {
    if (id !== mission.id && missionDriverShortId(id) === shortId) return false;
  }
  return true;
}

function missionDriverHealth(mission, root = process.cwd(), missions) {
  const paths = missionDriverPaths(mission, root);
  // Older state filenames use only the last eight characters of the ID.
  const state = localRecord(root, paths.stateFile);
  const matching = state && (state.mission_id === mission.id
    || (state.mission_id == null && legacyDriverMatches(mission, root, paths.shortId, missions)));
  const driver = matching ? state : null;
  const lock = /^[a-zA-Z0-9._-]+$/.test(mission.id) ? localRecord(root, paths.lockFile) : null;
  const matchingLock = lock && (lock.mission_id == null || lock.mission_id === mission.id);
  const candidates = [
    driver && { ...driver, source: 'driver_state' },
    matchingLock && { ...lock, source: 'mission_lock' },
    matchingLock && lock.mission_id === mission.id && lock.phase === 'tick'
      && { ...lock, pid: lock.driver_pid, source: 'mission_parent' },
  ].filter(row => row && processId(row.pid));
  // A PID can be reused. An explicit exit still ends that recorded run.
  const live = candidates.find(row => !row.exited_at && missionLockOwnerIsAlive(row.pid));
  const selected = live || candidates[0];
  return {
    alive: Boolean(live),
    pid: selected ? Number(selected.pid) : null,
    started_at: selected?.started_at || null,
    source: selected?.source || null,
    state_path: (!state || matching) && fs.existsSync(paths.stateFile) ? path.relative(root, paths.stateFile) : null,
    log_path: driver?.log_path || path.relative(root, paths.logFile),
  };
}

module.exports = { withDriverSlot, missionDriverHealth, missionDriverPaths, missionLockOwnerIsAlive };
