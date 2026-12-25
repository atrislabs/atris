'use strict';

// Every atris command used to spend about half its start time compiling the
// same source files again. Node can keep the compiled form on disk and reuse
// it while a file is unchanged. The folder is private to this user: on a
// shared machine, compiled code must never come from someone else's file.
// NODE_DISABLE_COMPILE_CACHE=1 turns it off.

const fs = require('fs');
const os = require('os');
const path = require('path');
const nodeModule = require('module');

function privateFolder(tmp = os.tmpdir()) {
  const uid = process.getuid ? process.getuid() : null;
  const dir = path.join(tmp, uid === null ? 'atris-compile-cache' : `atris-compile-cache-${uid}`);
  try {
    fs.mkdirSync(dir, { mode: 0o700 });
  } catch (error) {
    if (error.code !== 'EEXIST') return null;
  }
  const stat = fs.lstatSync(dir);
  if (!stat.isDirectory()) return null;
  if (uid !== null && (stat.uid !== uid || (stat.mode & 0o022))) return null;
  return dir;
}

// Never fails a command: with no usable folder, Node compiles as before.
function useCompileCache() {
  try {
    if (typeof nodeModule.enableCompileCache !== 'function' || process.env.NODE_COMPILE_CACHE) return;
    const dir = privateFolder();
    if (dir) nodeModule.enableCompileCache(dir);
  } catch {}
}

module.exports = { privateFolder, useCompileCache };
