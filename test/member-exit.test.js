'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { linuxProc, withExitedWorker } = require('./helpers/exited-worker');
const { withWakeReservation } = require('../lib/handoff-wake');
const { acquireFileLock } = require('../lib/file-lock');

function scratch(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'exit-lock-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('only working members keep their handoff reservations', linuxProc, t => withExitedWorker(pid => {
  const dir = scratch(t);
  withWakeReservation(dir, ({ record }) => {
    record({ member: 'scout', pid });
    record({ member: 'reviewer', pid: process.pid });
  });
  const members = withWakeReservation(dir, ({ recent }) => recent.map(w => w.member));
  assert.deepEqual(members, ['reviewer']);
}));

test('an exited handoff writer releases the next start without waiting out the lock', linuxProc, t => withExitedWorker(pid => {
  const dir = scratch(t);
  fs.writeFileSync(path.join(dir, 'handoff-wake.lock'), JSON.stringify({ pid }));
  assert.equal(withWakeReservation(dir, () => 'started', { waitMs: 0 }), 'started');
}));

test('a local tick can replace an exited owner exactly once', linuxProc, t => withExitedWorker(pid => {
  const file = path.join(scratch(t), 'tick.lock');
  fs.writeFileSync(file, JSON.stringify({ pid, host: os.hostname() }));
  const next = acquireFileLock(file);
  assert.ok(next.ok);
  try {
    assert.equal(acquireFileLock(file).ok, false);
  } finally {
    next.release();
  }
}));

test('an inconclusive probe cannot free another worker’s lock or handoff slot', t => {
  const dir = scratch(t);
  const file = path.join(dir, 'tick.lock');
  const pid = 12345;
  fs.writeFileSync(file, JSON.stringify({ pid, host: os.hostname() }));
  withWakeReservation(dir, ({ record }) => record({ member: 'reviewer', pid }));
  const kill = process.kill;
  for (const code of ['EPERM', 'EACCES']) {
    t.mock.method(process, 'kill', (target, signal) => {
      if (target !== pid || signal !== 0) return kill(target, signal);
      throw Object.assign(new Error('denied'), { code });
    });
    assert.equal(acquireFileLock(file).ok, false);
    assert.equal(withWakeReservation(dir, ({ recent }) => recent.length), 1);
    t.mock.restoreAll();
  }
});
