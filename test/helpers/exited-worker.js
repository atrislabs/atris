'use strict';

const fs = require('node:fs');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');

const linuxProc = { skip: process.platform !== 'linux' || !fs.existsSync('/proc/self/stat') };

async function withExitedWorker(check) {
  const child = spawn('/bin/sh', ['-c', 'exit 0'], { stdio: 'ignore' });
  const closed = new Promise(resolve => child.once('close', resolve));
  try {
    const stat = () => fs.readFileSync(`/proc/${child.pid}/stat`, 'utf8');
    // Keep this turn synchronous until the assertions finish. The parent
    // collects the child on the next event loop turn.
    const pause = new Int32Array(new SharedArrayBuffer(4));
    const end = Date.now() + 3000;
    while (!/\) Z /.test(stat()) && Date.now() < end) Atomics.wait(pause, 0, 0, 10);
    assert.match(stat(), /\) Z /);
    check(child.pid);
  } finally {
    await closed;
  }
}

module.exports = { linuxProc, withExitedWorker };
