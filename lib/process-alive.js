'use strict';

const fs = require('node:fs');

// Signal 0 checks for a process without stopping it. EPERM still counts as alive.
function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); } catch (error) { return error.code === 'EPERM'; }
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
