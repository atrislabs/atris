'use strict';

// Only the provider can tell us the current account's visible models. Never
// open a thread or send a prompt. Older CLIs may have only the local cache.
function listCodexModels({ root = process.cwd(), spawn = require('node:child_process').spawn, timeout = 8000 } = {}) {
  return new Promise(resolve => {
    const fs = require('node:fs');
    const path = require('node:path');
    let child, timer, dir, endRun, closed = false;
    const finish = (result, error) => {
      if (closed) return;
      closed = true;
      clearTimeout(timer);
      child?.kill('SIGKILL');
      if (dir) try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
      endRun?.(result ? null : error || new Error('Model list unavailable'));
      resolve(result);
    };
    try {
      dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'orb-list-'));
      endRun = require('./engine-resource').startEngineRun(root, { engine: 'codex', task: 'orb model list' });
      child = spawn('codex', ['app-server', '--listen', 'stdio://'], {
        cwd: dir, stdio: ['pipe', 'pipe', 'ignore'],
      });
      timer = setTimeout(() => finish(null, { code: 'ETIMEDOUT' }), timeout);
      child.once('error', () => finish(null));
      child.once('close', () => finish(null));
      child.stdin.on('error', () => finish(null));
      const send = msg => child.stdin.write(JSON.stringify(msg) + '\n');
      const models = new Set(), cursors = new Set();
      let id = 1;
      require('node:readline').createInterface({ input: child.stdout }).on('line', line => {
        if (closed) return;
        let reply;
        try { reply = JSON.parse(line); } catch { return; }
        if (reply?.id !== id) return;
        if (!reply.result) return finish(null);
        let cursor;
        if (id === 1) {
          send({ method: 'initialized' });
        } else {
          if (!Array.isArray(reply.result.data)) return finish(null);
          for (const m of reply.result.data) {
            if (m && !m.hidden && typeof m.id === 'string') models.add(m.id);
          }
          cursor = reply.result.nextCursor;
          if (!cursor) return finish([...models]);
          if (typeof cursor !== 'string' || cursors.has(cursor)) return finish(null);
          cursors.add(cursor);
        }
        send({ method: 'model/list', id: ++id, params: { limit: 100, includeHidden: false, cursor } });
      });
      send({ method: 'initialize', id, params: { clientInfo: { name: 'atris_orb', title: 'Atris Orb', version: '1' } } });
    } catch { finish(null); }
  });
}
module.exports = { listCodexModels };
