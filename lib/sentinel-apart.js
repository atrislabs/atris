'use strict';

// A program of its own for text that strangers wrote. Such text can be built to
// take forever to read or to fill the memory. Then that program is lost, and
// the check goes on.

const { fork } = require('child_process');
const { Worker } = require('worker_threads');

// Whoever asked may be killed in the middle of a text that never ends. This
// thread sees it, where the busy one would go on for good.
function endWithParent() {
  process.on('disconnect', () => process.exit());
  new Worker(`setInterval(() => { try { process.kill(${process.ppid}, 0); } catch { process.kill(process.pid, 'SIGKILL'); } }, 1000)`, { eval: true });
}

if (require.main === module && process.send) {
  endWithParent();
  process.on('message', ({ file, name, args }) => {
    let r;
    try { r = { ok: require(file)[name](...args) }; } catch (e) { r = { why: e.message }; }
    process.send(r);
  });
}

// ask() gives what a function in one of our files returns, or throws after ms.
// The program stays for the next question until stop().
function apart() {
  let child = null;
  const stop = () => { if (child) child.kill('SIGKILL'); child = null; };
  const ask = (file, name, args, ms) => new Promise((done, fail) => {
    child = child || fork(__filename, { execArgv: ['--max-old-space-size=1024'], stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
    const c = child;
    const end = (r) => {
      clearTimeout(clock);
      for (const e of ['message', 'error', 'exit']) c.removeAllListeners(e);
      if (r.lost) { c.on('error', () => {}); stop(); }
      if ('ok' in r) done(r.ok); else fail(new Error(r.lost || r.why));
    };
    const clock = setTimeout(() => end({ lost: 'it took too long to read' }), ms);
    c.on('message', (r) => end(r));
    for (const e of ['error', 'exit']) c.on(e, () => end({ lost: 'the program that reads it stopped' }));
    c.send({ file, name, args });
  });
  return { ask, stop };
}

module.exports = { apart, endWithParent };
