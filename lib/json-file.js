// Shared JSON file read/write so every call site fails the same way.
//
// Bare `JSON.parse(fs.readFileSync(...))` drifted across commands: some sites
// caught, some returned null, some returned {}. These two helpers keep the
// tolerant shape in one place.

const fs = require('fs');
const path = require('path');
const os = require('os');

function canonicalPath(p) {
  const abs = path.resolve(p);
  try {
    return fs.realpathSync(abs);
  } catch {
    const parent = path.dirname(abs);
    if (parent === abs) return abs;
    return path.join(canonicalPath(parent), path.basename(abs));
  }
}

function isInside(child, parent) {
  const rel = path.relative(canonicalPath(parent), canonicalPath(child));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function isScratchTaskViewBlocked(filePath) {
  const target = path.resolve(filePath);
  const dir = path.dirname(target);
  let wsRoot;
  if (path.basename(target) === 'TODO.md' && path.basename(dir) === 'atris') {
    wsRoot = path.dirname(dir);
  } else if (path.basename(target) === 'tasks.projection.json' && path.basename(dir) === 'state' && path.basename(path.dirname(dir)) === '.atris') {
    wsRoot = path.dirname(path.dirname(dir));
  } else return false;
  if (isInside(wsRoot, os.tmpdir())) return false;
  const db = process.env.ATRIS_TASKS_DB;
  const state = process.env.ATRIS_TEST_STATE_DIR;
  if (db && !isInside(db, wsRoot)) return true;
  if (state && !isInside(wsRoot, state)) return true;
  return false;
}

/**
 * Read and parse a JSON file, returning `fallback` when it is missing or corrupt.
 * @param {string} filePath
 * @param {*} [fallback=null]
 * @returns {*}
 */
function readJson(filePath, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return fallback;
  }
}

/**
 * Write a value as pretty JSON with a trailing newline, creating parent dirs.
 * @param {string} filePath
 * @param {*} value
 * @param {{ indent?: number }} [options]
 * @returns {string} the path written
 */
function writeJson(filePath, value, { indent = 2 } = {}) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(value, null, indent) + '\n', 'utf8');
  return filePath;
}

/**
 * Write text to a file by way of a temp file in the same folder and a rename, so a
 * reader never sees half a file and two writers never interleave: the last rename wins
 * whole. Creates parent dirs. The temp file is removed if the write fails.
 * @param {string} filePath
 * @param {string} text
 * @returns {string} the path written
 */
function writeFileAtomic(filePath, text) {
  if (isScratchTaskViewBlocked(filePath)) return filePath;
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = path.join(path.dirname(filePath), `.${path.basename(filePath)}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`);
  try {
    fs.writeFileSync(tmp, text, 'utf8');
    fs.renameSync(tmp, filePath);
  } catch (err) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* nothing left to clean */ }
    throw err;
  }
  return filePath;
}

/**
 * Append one row to a .jsonl file, always on a line of its own. A row cut short by a crash or a
 * full disk has no newline; a row added straight after it became one unreadable line with it.
 * @param {string} filePath
 * @param {*} row
 * @returns {string} the path written
 */
function appendJsonLine(filePath, row) {
  const line = `${JSON.stringify(row)}\n`;
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const fd = fs.openSync(filePath, 'a+');
  try {
    const { size } = fs.fstatSync(fd);
    const last = Buffer.alloc(1);
    const cutShort = size > 0 && fs.readSync(fd, last, 0, 1, size - 1) === 1 && last[0] !== 0x0a;
    fs.appendFileSync(fd, `${cutShort ? '\n' : ''}${line}`, 'utf8');
  } finally {
    fs.closeSync(fd);
  }
  return filePath;
}

module.exports = { readJson, writeJson, writeFileAtomic, appendJsonLine, isScratchTaskViewBlocked };
