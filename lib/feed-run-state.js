'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { readJson: readJsonFile } = require('./json-file');

function feedStateDir(root) {
  return path.join(root, '.atris', 'state', 'feed');
}

function runsFile(root) {
  return path.join(feedStateDir(root), 'runs.json');
}

function readRuns(root, onInvalid) {
  const data = readJsonFile(runsFile(root));
  if (onInvalid && !Array.isArray(data?.entries) && fs.existsSync(runsFile(root))) onInvalid();
  return Array.isArray(data?.entries) ? data.entries : [];
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

// A board can be exported for another workspace. Never follow a queue
// redirected out of its state directory or open a pipe as a run log.
function localRuns(root, onInvalid = () => {}) {
  try {
    const workspace = fs.realpathSync(root);
    const file = runsFile(workspace);
    if (!fs.existsSync(file)) return [];
    if (fs.realpathSync(file) === file && fs.statSync(file).isFile()) return readRuns(workspace, onInvalid);
  } catch { /* unavailable workspace or queue */ }
  onInvalid();
  return [];
}

module.exports = { feedStateDir, runsFile, readRuns, pidAlive, localRuns };
