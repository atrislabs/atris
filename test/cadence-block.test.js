'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { project } = require('./helpers/feed-project');
const { cadence, businessDay } = require('../lib/cadence-block');
const { localDay } = require('../lib/local-day');
const schedules = require('../lib/element-schedules');
const pulse = require('../lib/pulse');

const hour = 3600000;
const start = Date.parse('2026-11-02T10:15:00Z');
const iso = hours => new Date(start + hours * hour).toISOString();

test('due, snoozed and stale have different boundaries, escalation uses the operator day', () => {
  const rule = { at: start, holdUntil: start + hour, escalatedDays: [] };
  assert.equal(cadence(rule, start).status, 'waiting');
  assert.equal(cadence(rule, start + hour).escalate, true);
  rule.escalatedDays.push(localDay(start + hour));
  assert.equal(cadence(rule, start + hour).escalate, false);
  assert.equal(cadence(rule, start + 25 * hour).escalate, true);
  assert.equal(cadence({ ...rule, eligible: false }, start + 25 * hour).due, false);
  const ticks = [{ ts: iso(0), phase: 'finished' }];
  assert.equal(pulse.detectStaleTick(ticks, start + hour, hour).stale, false);
  assert.equal(pulse.detectStaleTick(ticks, start + hour + 1, hour).stale, true);
});

test('missing, malformed or expired dates cannot trigger work', () => {
  for (const bad of [{ at: NaN }, { everyMs: -1 }, { expiresAt: NaN }, { holdUntil: Infinity }]) {
    assert.equal(cadence({ at: start, ...bad }, start).status, 'invalid');
  }
  assert.equal(cadence({ at: start, expiresAt: start + hour }, start + hour).status, 'expired');
  assert.equal(businessDay('store', '2028-02-29'), 'store/2028-02-29');
  assert.equal(businessDay('store', '2026-02-29'), null);
  assert.equal(businessDay('a/b', '2026-01-01'), null);
});

test('real CLI preview is write-free, missed posts collapse and the lifetime cuts off future runs', t => {
  const { root, deps, env, spawned } = project(t);
  function cli(code, ...args) {
    const result = spawnSync(process.execPath, [path.resolve(__dirname, '../bin/atris.js'),
      'element', 'schedule', ...args, '--json'], {
      cwd: root, encoding: 'utf8', timeout: 15000, env: { ...env, ATRIS_SKIP_UPDATE_CHECK: '1' },
    });
    assert.equal(result.status, code, result.stderr + result.stdout);
    return JSON.parse(result.stdout);
  }
  const add = ['add', '--id', 'stock', '--to', 'scout', '--now', iso(0), '--every', '1h', 'Check stock'];
  cli(1, ...add, '--ttl', '1h');
  const entry = cli(0, ...add, '--ttl', '5h').schedule;
  assert.equal(entry.expires_at, iso(5));
  const snapshot = () => fs.readdirSync(root, { recursive: true }).sort().map(f => {
    const file = path.join(root, f);
    return [f, fs.statSync(file).isFile() ? fs.readFileSync(file) : null];
  });
  assert.equal(cli(0, 'list', '--now', iso(5)).schedules[0].next_run_at, null);
  assert.equal(cli(0, 'list', '--now', iso(1)).schedules[0].next_run_at, iso(1));
  for (const [hours, status] of [[0, 'waiting'], [1, 'due'], [5, 'expired']]) {
    assert.equal(schedules.listSchedules(root, start + hours * hour).schedules[0].status, status);
  }
  const before = snapshot();
  const preview = offset => cli(0, 'tick', '--dry-run', '--now', iso(offset));
  assert.equal(preview(5).count, 0);
  assert.equal(preview(0).count, 0);
  const plan = preview(3.5);
  assert.deepEqual(plan.planned, [{ id: 'stock', to: 'scout', next_run_at: iso(4) }]);
  cli(1, 'remove', 'stock', '--dry-run');
  assert.deepEqual(snapshot(), before);
  assert.deepEqual(spawned, []);
  const tick = hours => schedules.tickSchedules(root, { env, deps, nowMs: start + hours * hour });
  const real = tick(3.5);
  assert.equal(real.count, 1);
  assert.equal(real.fired[0].next_run_at, plan.planned[0].next_run_at);
  assert.equal(tick(3.5).count, 0);
  assert.equal(tick(4).fired[0].next_run_at, null);
  assert.equal(tick(5).count, 0);
  assert.equal(tick(500).count, 0);
});
