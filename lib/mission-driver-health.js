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

function missionDriverPaths(mission, root = process.cwd()) {
  const shortId = missionDriverShortId(mission);
  return {
    shortId,
    stateFile: path.join(root, '.atris', 'state', `mission-driver-${shortId}.json`),
    logFile: path.join(root, 'atris', 'logs', `mission-${shortId}-driver.log`),
    lockFile: path.join(root, '.atris', 'state', `mission-${mission.id}.lock`),
  };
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
  // The state filename has only the last eight characters of the ID.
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
    state_path: fs.existsSync(paths.stateFile) ? path.relative(root, paths.stateFile) : null,
    log_path: driver?.log_path || path.relative(root, paths.logFile),
  };
}

module.exports = { missionDriverHealth, missionDriverPaths, missionLockOwnerIsAlive };
