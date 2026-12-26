'use strict';

const fs = require('node:fs');

// Signal 0 checks for a process without stopping it.
// Only ESRCH proves absence. Leave inaccessible owners alone.
function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0 || pid > 0x7fffffff) return false;
  try { process.kill(pid, 0); } catch (error) { return error.code !== 'ESRCH'; }
  // Linux keeps an exited child addressable until its parent collects
  // the exit status. It can no longer work or answer the feed.
  if (process.platform === 'linux') {
    try {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
      // The command in parentheses can itself contain spaces and ')'.
      const end = stat.lastIndexOf(')');
      if (end >= 0 && stat.slice(end + 1, end + 4) === ' Z ') return false;
    } catch { /* A restricted or missing procfs cannot prove exit. */ }
  }
  return true;
}

module.exports = { pidAlive };
