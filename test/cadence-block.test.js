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

test('a later post failure does not replay a completed reminder on retry', t => {
  const { root } = project(t);
  const add = (id, nowMs) => schedules.addSchedule(root, { id, every: '1h', to: 'scout', message: id, nowMs });
  const tick = hours => schedules.tickSchedules(root, { nowMs: start + hours * hour });
  const ops = require('../lib/element-ops');
  let blocked = false;
  t.mock.method(ops, 'postIdempotent', () => {
    if (blocked) throw Error('unavailable');
    return { card_id: 'local' };
  });
  const reply = t.mock.method(require('../lib/feed-room'), 'reply', () => {});
  add('first', start);
  tick(1);
  add('second', start + hour);
  blocked = true;
  assert.throws(() => tick(2), /unavailable/);
  blocked = false;
  const retry = tick(2);
  assert.equal(reply.mock.callCount(), 1);
  assert.deepEqual(retry.fired.map(row => row.id), ['second']);
});

test('overlapping schedule ticks append a single reply to an existing thread', async t => {
  const { root } = project(t);
  schedules.addSchedule(root, { id: 'report', every: '1h', to: 'scout', message: 'Review', nowMs: start });
  t.mock.method(require('../lib/element-ops'), 'postIdempotent', () => ({ card_id: 'thread' }));
  schedules.tickSchedules(root, { nowMs: start + hour });
  const worker = `
    const schedules = require(process.argv[1]);
    require(process.argv[2]).reply = () => {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 400);
    };
    console.log(schedules.tickSchedules(process.argv[3], { nowMs: Number(process.argv[4]) }).count);
  `;
  const run = require('node:util').promisify(require('node:child_process').execFile);
  const tick = () => run(process.execPath, ['-e', worker, require.resolve('../lib/element-schedules'),
    require.resolve('../lib/feed-room'), root, String(start + 2 * hour)], { timeout: 15000 });
  const results = await Promise.all([tick(), tick()]);
  assert.deepEqual(results.map(r => Number(r.stdout)).sort(), [0, 1]);
});

test('retrying a saved reply after a lost schedule write keeps the original thread', t => {
  const { root, env, deps } = project(t);
  schedules.addSchedule(root, { id: 'report', every: '1h', to: 'scout', message: 'Review', nowMs: start });
  const tick = hours => schedules.tickSchedules(root, { env, deps, nowMs: start + hours * hour }).fired[0];
  const first = tick(1);
  const file = path.join(root, '.atris/state/feed/schedules.json');
  const before = fs.readFileSync(file);
  assert.equal(tick(2).card_id, first.card_id);
  fs.writeFileSync(file, before);
  const retry = tick(2.2);
  assert.equal(retry.card_id, first.card_id);
  assert.equal(retry.replayed, true);
  assert.equal(retry.run_count, 2);
  assert.equal(tick(2), undefined);
});

test('a refused reply cannot become a new post, but a deleted thread can be replaced', t => {
  const { root } = project(t);
  schedules.addSchedule(root, { every: '1h', to: 'scout', message: 'Review', nowMs: start });
  const tick = hours => schedules.tickSchedules(root, { nowMs: start + hours * hour });
  let posts = 0;
  t.mock.method(require('../lib/element-ops'), 'postIdempotent', () => ({ card_id: 'thread' + ++posts }));
  tick(1);
  let status = 403;
  t.mock.method(require('../lib/feed-room'), 'reply', () => {
    throw new (require('../lib/feed-core').FeedError)(status, 'cannot reply');
  });
  assert.throws(() => tick(2), /cannot reply/);
  assert.equal(posts, 1);
  status = 404;
  assert.equal(tick(2).fired[0].card_id, 'thread2');
});

test('a late 11:15 reminder at 12:10 leaves the 12:15 slot available', t => {
  const { root, env, deps } = project(t);
  schedules.addSchedule(root, { every: '1h', to: 'scout', message: 'Review', nowMs: start });
  const tick = (minutes, dryRun = false) => schedules.tickSchedules(root,
    { env, deps, nowMs: start + minutes * 60000, dryRun });
  assert.equal(tick(115).count, 1);
  assert.equal(schedules.listSchedules(root, start + 2 * hour).schedules[0].status, 'due');
  assert.equal(tick(120, true).count, 1);
  assert.equal(tick(120).fired[0].run_count, 2);
  assert.equal(tick(120).count, 0);
});

test('a business switch hides reminders and blocks firing, editing and removal until restored', t => {
  const { root, env, deps } = project(t);
  const file = path.join(root, '.atris/business.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const bind = (business_id, workspace_id) => fs.writeFileSync(file, JSON.stringify({ business_id, workspace_id }));
  const options = { id: 'stock', every: '1h', to: 'scout', message: 'Private stock count', nowMs: start };
  bind('bread', 'west');
  schedules.addSchedule(root, options);
  const at = start + hour;
  const tick = dryRun => schedules.tickSchedules(root, { nowMs: at, dryRun, env, deps });
  let posts = 0;
  t.mock.method(require('../lib/element-ops'), 'postIdempotent', () => ({ card_id: 'test' + ++posts }));
  for (const data of ['{"business_id":"coffee","workspace_id":"west"}',
    '{"business_id":"bread","workspace_id":"east"}', '{}', '{bad']) {
    fs.writeFileSync(file, data);
    const list = schedules.listSchedules(root, at);
    assert.deepEqual(list.schedules, []);
    assert.match(list.notice, /original business/);
    assert.deepEqual(require('../lib/element-inspect').stateSnapshot(root, { env }).schedules, []);
    assert.equal(tick(true).count, 0);
    assert.equal(tick(false).count, 0);
    assert.equal(schedules.removeSchedule(root, options.id).removed, false);
    assert.throws(() => schedules.addSchedule(root, options), /business/);
  }
  assert.equal(posts, 0);
  bind('bread', 'west');
  assert.equal(tick(false).count, 1);
  assert.equal(tick(false).count, 0);
  assert.equal(posts, 1);
});

test('relinking during a tick pauses subsequent reminders and a reused id starts a fresh thread', t => {
  const { root } = project(t);
  const file = path.join(root, '.atris/business.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const bind = slug => fs.writeFileSync(file, JSON.stringify({ slug }));
  const add = id => schedules.addSchedule(root, { id, every: '1h', to: 'scout', message: 'Review', nowMs: start });
  bind('bakery');
  add('one');
  add('two');
  const keys = [];
  t.mock.method(require('../lib/element-ops'), 'postIdempotent', (_, { idKey }) => {
    keys.push(idKey);
    bind('coffee');
    return { card_id: 'test' };
  });
  const tick = () => schedules.tickSchedules(root, { nowMs: start + hour });
  assert.equal(tick().count, 1);
  assert.equal(tick().count, 0);
  bind('bakery');
  assert.equal(schedules.removeSchedule(root, 'one').removed, true);
  bind('coffee');
  add('one');
  assert.equal(tick().count, 1);
  assert.equal(new Set(keys).size, 2);
});

test('a legacy reminder is local only and cannot post after linking a team', t => {
  const { root } = project(t);
  const file = path.join(root, '.atris/state/feed/schedules.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const legacy = { id: 'old', to: 'scout', message: 'Old count', every: '1h', every_ms: hour, next_run_ms: start };
  fs.writeFileSync(file, JSON.stringify([legacy]));
  const plan = () => schedules.tickSchedules(root, { nowMs: start, dryRun: true });
  assert.equal(plan().count, 1);
  const binding = path.join(root, '.atris/business.json');
  fs.writeFileSync(binding, '{"business_id":"bread"}');
  assert.equal(plan().count, 0);
  assert.match(plan().notice, /original business/);
  assert.equal(schedules.removeSchedule(root, 'old').removed, false);
  assert.deepEqual(JSON.parse(fs.readFileSync(file)), [legacy]);
  fs.unlinkSync(binding);
  assert.equal(plan().count, 1);
});

test('a missing thread cannot start a replacement under a different business', t => {
  const { root } = project(t);
  const file = path.join(root, '.atris/business.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '{"business_id":"bread"}');
  schedules.addSchedule(root, { id: 'daily', every: '1h', to: 'scout', message: 'Count', nowMs: start });
  let posts = 0;
  t.mock.method(require('../lib/element-ops'), 'postIdempotent', () => ({ card_id: 'test' + ++posts }));
  const tick = h => schedules.tickSchedules(root, { nowMs: start + h * hour });
  assert.equal(tick(1).count, 1);
  t.mock.method(require('../lib/feed-room'), 'reply', () => {
    fs.writeFileSync(file, '{"business_id":"coffee"}');
    throw new (require('../lib/feed-core').FeedError)(404, 'thread missing');
  });
  assert.equal(tick(2).count, 0);
  assert.equal(posts, 1);
  fs.writeFileSync(file, '{"business_id":"bread"}');
  assert.equal(schedules.listSchedules(root, start + 2 * hour).schedules[0].status, 'due');
});

test('a fired reminder stays with the business that created the thread', t => {
  const { root, env, deps } = project(t);
  const file = path.join(root, '.atris/business.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const bind = business_id => fs.writeFileSync(file, JSON.stringify({ business_id, workspace_id: 'west' }));
  bind('bread');
  const options = { id: 'stock', every: '1h', to: 'scout', message: 'Count croissants', nowMs: start };
  schedules.addSchedule(root, options);
  const tick = hours => schedules.tickSchedules(root, { env, deps: { ...deps, board() {} }, nowMs: start + hours * hour });
  const first = tick(1).fired[0];
  const view = () => JSON.stringify(require('../lib/element-inspect').stateSnapshot(root, { env }).cards);
  assert.match(view(), /Count croissants/);
  bind('coffee');
  assert.equal(tick(2).count, 0);
  assert.doesNotMatch(view(), /Count croissants/);
  bind('bread');
  assert.equal(tick(2).fired[0].card_id, first.card_id);
});

test('a reviewed batch expires when a new reminder comes due or the next slot starts', t => {
  const { root } = project(t);
  const posts = [];
  t.mock.method(require('../lib/element-ops'), 'postIdempotent', (_, { text }) => {
    posts.push(text);
    return { card_id: 'test' };
  });
  const add = (id, offset) => schedules.addSchedule(root, {
    id, every: '1h', to: 'scout', message: id, nowMs: start + offset,
  });
  add('stock', 0);
  const key = offset => schedules.listSchedules(root, start + offset).schedule_key;
  const tick = (offset, expectedKey) => schedules.tickSchedules(root, { nowMs: start + offset, expectedKey });
  const first = key(hour);
  add('prices', 1000);
  assert.equal(key(hour + 500), first);
  assert.throws(() => tick(hour + 1000, first), { status: 409 });
  const both = key(hour + 1000);
  assert.throws(() => tick(2 * hour, both), { status: 409 });
  assert.deepEqual(posts, []);
  assert.equal(tick(2 * hour + 30, key(2 * hour)).count, 2);
  assert.equal(posts.length, 2);
});
