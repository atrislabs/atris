'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const feed = require('../lib/feed-core');
const inspect = require('../lib/element-inspect');
const { project } = require('./helpers/feed-project');

test('element inspect serves local HTML UI, live JSON state, actions, workflows and blocks foreign origins', async (t) => {
  const ctx = project(t);
  const prop = feed.proposeCard(ctx.root, {
    as: 'scout',
    title: 'Check enterprise billing receipts',
    why: 'Keep customer invoices accurate',
    env: ctx.env,
  });

  const srv = await inspect.startInspector(ctx.root, { port: 0, host: '127.0.0.1', env: ctx.env });
  t.after(() => srv.close());

  // 1. Serves HTML inspector UI.
  const htmlRes = await fetch(`${srv.url}/`);
  assert.equal(htmlRes.status, 200);
  const html = await htmlRes.text();
  assert.match(html, /Atris Element/);
  assert.match(html, /Loss Curve/);

  // 2. Returns live feed cards, loss curve, commands and schedules.
  const stateRes = await fetch(`${srv.url}/api/state`);
  assert.equal(stateRes.status, 200);
  const state = await stateRes.json();
  assert.ok(state.cards.some((c) => c.id === prop.card.id));
  assert.ok(state.commands.some((c) => c.name === 'curve'));

  // 3. Rejects foreign browser origins (CSRF guard).
  const evil = await fetch(`${srv.url}/api/post`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example' },
    body: JSON.stringify({ text: 'blocked' }),
  });
  assert.equal(evil.status, 403);

  // 4. Local post + reply + built-in /curve workflow write cleanly to the same Element store.
  const postedRes = await fetch(`${srv.url}/api/post`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: srv.url },
    body: JSON.stringify({ room_key: state.room_key, text: 'Live check from local inspector' }),
  });
  assert.equal(postedRes.status, 200);
  const posted = await postedRes.json();
  assert.ok(posted.card_id);

  const runRes = await fetch(`${srv.url}/api/run`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: srv.url },
    body: JSON.stringify({ room_key: state.room_key, name: 'curve', card_id: posted.card_id }),
  });
  assert.equal(runRes.status, 200);
  const ran = await runRes.json();
  assert.equal(ran.passed, true);

  // 5. Dismiss card via inspector API updates feed state.
  const decRes = await fetch(`${srv.url}/api/decide`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: srv.url },
    body: JSON.stringify({ room_key: state.room_key, kind: 'no', card_id: prop.card.id }),
  });
  assert.equal(decRes.status, 200);
});

test('element inspect answers only requests addressed to this computer', async (t) => {
  const ctx = project(t);
  const srv = await inspect.startInspector(ctx.root, { port: 0, env: ctx.env });
  t.after(() => srv.close());
  const status = (host) => new Promise((resolve, reject) => {
    require('node:http').get({ host: '127.0.0.1', port: srv.port, path: '/api/state', headers: { Host: host } }, (res) => {
      res.resume();
      resolve(res.statusCode);
    }).on('error', reject);
  });
  assert.equal(await status(`other.example:${srv.port}`), 403);
  assert.equal(await status(`localhost:${srv.port}`), 200);
});

test('inspect scopes reads to the linked team and requires a current brief for proposals', async t => {
  const ctx = project(t);
  fs.mkdirSync(path.join(ctx.root, '.atris'), { recursive: true });
  fs.writeFileSync(path.join(ctx.root, '.atris/business.json'), JSON.stringify({ business_id: 'pine' }));
  const paths = [];
  let why = 'Check opening hours';
  let task_id = 'listing-1';
  const deps = {
    token: 'local-test-token',
    apiRequestJson: async (path, options) => {
      assert.equal(options.method, 'GET');
      paths.push(path);
      return { ok: true, data: path === '/computers' ? {
        computers: [{ id: 'pine', name: 'Pine', kind: 'team', networks: [] }],
      } : { purpose: 'List local businesses', day: '2026-12-25', moves: [{ title: 'Review listings', why, task_id }] } };
    },
  };
  const srv = await inspect.startInspector(ctx.root, { port: 0, env: ctx.env, deps });
  t.after(() => srv.close());
  const { room_key } = await (await fetch(srv.url + '/api/state')).json();
  const read = origin => fetch(srv.url + '/api/brief', {
    method: 'POST', headers: { Origin: origin }, body: JSON.stringify({ room_key, team: 'another', propose: 'scout' }),
  });
  assert.equal((await read('http://127.0.0.1:1')).status, 403);
  const brief = await (await read(srv.url)).json();
  assert.equal(brief.business.id, 'pine');
  assert.equal(brief.proposal, undefined);
  assert.deepEqual(paths, ['/computers', '/business/pine/story']);
  assert.equal(inspect.stateSnapshot(ctx.root, ctx).cards.length, 0);
  const propose = (plan_key, member = 'scout') => fetch(srv.url + '/api/propose', {
    method: 'POST', headers: { Origin: srv.url, 'Content-Type': 'application/json' },
    body: JSON.stringify({ room_key, plan_key, member }),
  });
  assert.equal((await propose(brief.plan_key, 'unknown')).status, 400);
  task_id = { stale: true };
  assert.equal((await read(srv.url)).status, 409);
  task_id = 'listing-2';
  assert.equal((await propose(brief.plan_key)).status, 409);
  assert.equal(inspect.stateSnapshot(ctx.root, ctx).cards.length, 0);
  task_id = 'listing-1';
  why = 'Check addresses';
  assert.equal((await propose(brief.plan_key)).status, 409);
  assert.equal(inspect.stateSnapshot(ctx.root, ctx).cards.length, 0);
  const fresh = await (await read(srv.url)).json();
  const first = await (await propose(fresh.plan_key)).json();
  assert.equal(first.proposal.created, true);
  const repeat = await (await propose(fresh.plan_key)).json();
  assert.equal(repeat.proposal.created, false);
  assert.equal(repeat.proposal.id, first.proposal.id);
  const other = await (await propose(fresh.plan_key, 'writer')).json();
  assert.equal(other.proposal.id, first.proposal.id);
  assert.equal(other.proposal.owner, 'scout');
  assert.equal(other.proposal.owner_mismatch, true);
  assert.equal(other.proposal.stamp, null);
  assert.ok(inspect.stateSnapshot(ctx.root, ctx).cards.some(card => card.id === first.proposal.id));
  fs.unlinkSync(path.join(ctx.root, '.atris/business.json'));
  assert.equal(inspect.stateSnapshot(ctx.root, ctx).cards.length, 0);
  assert.equal(ctx.spawned.length, 0);
});

test('inspect requires a current approval, shows live work and separates review from completion', async t => {
  const ctx = project(t);
  const { root, env, deps } = ctx;
  const { card } = feed.proposeCard(root, { as: 'scout', title: 'Compare the practice listings', env });
  const srv = await inspect.startInspector(root, { port: 0, env, deps });
  t.after(() => srv.close());
  const cards = async filter => (await (await fetch(srv.url + '/api/state?filter=' + filter)).json()).cards;
  const { room_key } = await (await fetch(srv.url + '/api/state')).json();
  const approve = (id, key) => fetch(srv.url + '/api/decide', {
    method: 'POST', headers: { Origin: srv.url, 'Content-Type': 'application/json' },
    body: JSON.stringify({ room_key, kind: 'yes', card_id: id, review_key: key }),
  });
  const [pending] = await cards('needs_decision');
  assert.equal((await approve(card.id)).status, 409);
  assert.equal((await approve(card.id, 'outdated')).status, 409);
  assert.equal(ctx.spawned.length, 0);
  const started = await (await approve(card.id, pending.review_key)).json();
  assert.equal(started.outcome.started, true);
  assert.equal((await approve(card.id, pending.review_key)).status, 409);
  assert.equal(ctx.spawned.length, 1);
  assert.equal((await cards('working'))[0].id, card.id);
  await feed.runEntry(root, started.outcome.run_id, {
    ...deps, spawnSync: () => {
      require('../lib/feed-team').emit(root, { as: 'scout', type: 'result', env, card: card.id,
        text: 'Three listings checked.', proof: 'Compared them with the practice websites.' });
      return { status: 0 };
    },
  });
  assert.deepEqual(await cards('done'), []);
  const [review] = await cards('needs_decision');
  assert.equal(review.result_of, card.id);
  assert.equal(review.proof.status, 'unverified');
  deps.accept = () => ({ ok: false, message: 'more evidence needed' });
  assert.equal((await approve(review.id, review.review_key)).status, 409);
  assert.deepEqual(await cards('done'), []);
  // Simulate the owner accepting the review in this disposable team.
  deps.accept = (_, id, actor) => ({
    ok: require('../lib/task-db').acceptTask(ctx.db, { id, actor, proof: 'Checked all three listings.' }).updated,
  });
  const [current] = await cards('needs_decision');
  assert.equal((await (await approve(current.id, current.review_key)).json()).outcome.accepted, true);
  const done = await cards('done');
  assert.equal(done.length, 1);
  assert.equal(done[0].kind, 'result');
  assert.equal(done[0].proof.status, 'unverified');
});

test('loop card reconciles current missions, accepted changes, blockers and unfinished goals', t => {
  const ctx = project(t);
  const fs = require('node:fs');
  const path = require('node:path');
  const state = path.join(ctx.root, '.atris', 'state');
  fs.mkdirSync(state, { recursive: true });
  fs.writeFileSync(path.join(ctx.root, 'ROADMAP.md'), '## Open loop items\n- [~] Check onboarding\n- [x] Released\n');
  const write = (name, text) => fs.writeFileSync(path.join(state, name), text);
  write('receipt.json', JSON.stringify({ mission_id: 'm', result: {passed: true, landing: {changed: 'Fixed setup'}} }));
  write('missions.jsonl', [
    {id:'m',status:'active',objective:'Old'},
    {id:'ended',status:'complete',objective:'Finished'},
    {id:'m',status:'blocked',owner:'scout',objective:'Help newcomers',stop_reason:'Sign in',receipt_path:'.atris/state/receipt.json'},
  ].map(m => JSON.stringify(m)).join('\n'));
  write('tasks.projection.json', JSON.stringify({tasks:[
    {id:'t1',title:'First step',status:'done',claimed_by:'writer',result:'Added help',done_at:2},
    {id:'t2',title:'Older',status:'done',claimed_by:'writer',done_at:1},
    {id:'t3',title:'Check help',status:'claimed',claimed_by:'writer'},
    {id:'t4',title:'Review copy',status:'review',claimed_by:'scout'},
  ]}));
  const read = () => inspect.stateSnapshot(ctx.root, ctx).loops;
  const loops = read();
  assert.equal(loops.remaining, 1);
  assert.deepEqual(loops.missions, [{id:'m',owner:'scout',title:'Help newcomers',status:'blocked',blocker:'Sign in',landed:'Fixed setup'}]);
  assert.deepEqual(loops.members.map(m => m.id), ['t3','t4']);
  assert.equal(loops.members[0].landed, 'Added help');
  const landing = { changed: 'Unverified' };
  const good = { mission_id: 'm', result: { passed: true, landing } };
  const forced = { completion_gate: { forced: true } };
  for (const receipt of [
    { ...good, mission_id: 'other' },
    { result: good.result },
    { ...good, result: { landing } },
    { ...good, result: { passed: false, verifier_result: { passed: true }, landing } },
    { ...good, ...forced },
    { ...good, mission: forced },
  ]) {
    write('receipt.json', JSON.stringify(receipt));
    assert.equal(read().missions[0].landed, null);
  }
  // A failed retry changes the blocker but does not erase the last success.
  write('receipt.json', JSON.stringify({ mission_id: 'm', result: {
    verifier_result: { passed: true }, landing: { changed: 'Fixed setup' },
  } }));
  write('retry.json', JSON.stringify({ mission_id: 'm', result: { passed: false, landing } }));
  const retry = { mission_id: 'm', status: 'failed', stop_reason: 'Offline', receipt_path: '.atris/state/retry.json' };
  fs.appendFileSync(path.join(state, 'missions.jsonl'), '\n' + JSON.stringify(retry));
  const [mission] = read().missions;
  assert.equal(mission.blocker, 'Offline');
  assert.equal(mission.landed, 'Fixed setup');
  const append = row => fs.appendFileSync(path.join(state, 'missions.jsonl'), '\n' + JSON.stringify(row));
  append({ ...retry, stop_reason: null, verifier_result: { passed: false, status: 2, stderr: 'private output' } });
  assert.equal(read().missions[0].blocker, 'Verifier failed (exit 2)');
  append({ ...retry, receipt_path: '.atris/state/receipt.json', ...forced });
  assert.equal(read().missions[0].landed, null);
});

test('an approval cannot follow a replaced or removed receipt even with unchanged words', async t => {
  const fs = require('node:fs');
  const path = require('node:path');
  const ctx = project(t);
  const { root, env, deps } = ctx;
  const id = require('../lib/task-db').addTask(ctx.db, { workspaceRoot: root, status: 'review',
    title: 'Review the order list', claimedBy: 'writer', metadata: { latest_agent_proof: 'Checked atris/runs/orders.json' } }).id;
  const file = path.join(root, 'atris/runs/orders.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const write = count => fs.writeFileSync(file, JSON.stringify({ result: { passed: true, count } }));
  write(2);
  let calls = 0;
  deps.accept = () => { calls++; return { ok: true }; };
  const srv = await inspect.startInspector(root, { port: 0, env, deps });
  t.after(() => srv.close());
  const read = async () => (await (await fetch(srv.url + '/api/state')).json()).cards.find(c => c.source.id === id);
  const { room_key } = await (await fetch(srv.url + '/api/state')).json();
  const approve = card => fetch(srv.url + '/api/decide', {
    method: 'POST', headers: { Origin: srv.url, 'Content-Type': 'application/json' },
    body: JSON.stringify({ room_key, kind: 'yes', card_id: card.id, review_key: card.review_key }),
  });
  const before = await read();
  assert.equal(before.proof.status, 'verified');
  write(3);
  assert.equal((await approve(before)).status, 409);
  const after = await read();
  assert.equal(after.proof.status, 'verified');
  assert.notEqual(before.review_key, after.review_key);
  assert.throws(() => feed.decide(root, after.id, 'approve', { env, deps, seen: after.stamp,
    seenProof: before.proof_version }), e => e.code === 'card_changed');
  fs.unlinkSync(file);
  assert.equal((await approve(after)).status, 409);
  assert.equal(calls, 0);
  assert.equal((await read()).proof.status, 'unverified');
});

test('only a person can request changes to the current result with a note', async t => {
  const ctx = project(t);
  const { root, env, db, deps } = ctx;
  const tasks = require('../lib/task-db');
  const fs = require('node:fs');
  const path = require('node:path');
  const state = path.join(root, '.atris', 'state');
  fs.mkdirSync(state, { recursive: true });
  const task = tasks.addTask(db, { workspaceRoot: root, status: 'review', claimedBy: 'scout',
    title: 'Count open orders', metadata: { latest_agent_proof: 'Checked atris/runs/count.json' } });
  fs.writeFileSync(path.join(state, 'missions.jsonl'), JSON.stringify({
    id: 'orders', objective: 'Prepare the bakery report', status: 'blocked',
    current_task_id: task.id, stop_reason: 'Check cancellations',
  }));
  const receipt = path.join(root, 'atris/runs/count.json');
  fs.mkdirSync(path.dirname(receipt), { recursive: true });
  const write = count => fs.writeFileSync(receipt, JSON.stringify({ result: { passed: true, count } }));
  write(3);
  const { card: idea } = feed.proposeCard(root, { as: 'scout', title: 'Plan the next delivery', env });
  const srv = await inspect.startInspector(root, { port: 0, env, deps });
  t.after(() => srv.close());
  const snapshot = async () => (await fetch(srv.url + '/api/state')).json();
  const get = async id => (await snapshot()).cards.find(c => c.source.id === id && c.needs_decision);
  const note = 'Exclude cancelled orders and check again.';
  const revise = (card, reason = note) => fetch(srv.url + '/api/decide', {
    method: 'POST', headers: { Origin: srv.url, 'Content-Type': 'application/json' },
    body: JSON.stringify({ room_key, kind: 'revise', card_id: card.id, review_key: card.review_key, note: reason }),
  });
  const binding = path.join(root, '.atris/business.json');
  const bind = (business_id, workspace_id) => fs.writeFileSync(binding, JSON.stringify({ business_id, workspace_id }));
  bind('bread', 'west');
  const { room_key } = await snapshot();
  const first = await get(task.id);
  bind('coffee', 'west');
  assert.equal((await revise(first)).status, 409);
  assert.equal(tasks.getTask(db, task.id).status, 'review');
  bind('bread', 'east');
  assert.equal((await revise(first)).status, 409);
  bind('bread', 'west');
  assert.equal((await snapshot()).loops.missions[0].current_task_id, task.id);
  assert.equal(first.result_of, null);
  assert.equal(first.review_result, true);
  assert.equal((await revise(first, '  ')).status, 400);
  assert.equal((await revise(first, 'x'.repeat(1001))).status, 400);
  assert.equal((await revise(await get(idea.source.id))).status, 409);
  assert.equal((await revise({ ...first, review_key: undefined })).status, 409);
  write(2);
  assert.equal((await revise(first)).status, 409);
  const latest = await get(task.id);
  env.ATRIS_AGENT_ID = 'scout';
  assert.equal((await revise(latest)).status, 403);
  delete env.ATRIS_AGENT_ID;
  assert.equal(tasks.getTask(db, task.id).status, 'review');
  const responses = await Promise.all([revise(latest), revise(latest)]);
  assert.equal(responses.filter(r => r.ok).length, 1);
  const result = await responses.find(r => r.ok).json();
  assert.equal(result.outcome.revised, true);
  const updated = tasks.getTask(db, task.id);
  assert.equal(updated.status, 'claimed');
  assert.equal(updated.claimed_by, 'scout');
  assert.equal(updated.metadata.human_revision_count, 1);
  assert.equal(updated.metadata.human_revision_note, note);
  assert.equal(updated.metadata.latest_agent_proof, undefined);
  assert.equal(await get(task.id), undefined);
  assert.equal(ctx.spawned.length, 0);
});

test('inspector keeps the roadmap and clears stale cards when the task store fails, then recovers', async t => {
  const fs = require('node:fs');
  const path = require('node:path');
  const ctx = project(t);
  const file = path.join(ctx.root, 'broken.db');
  fs.writeFileSync(file, 'private invalid database');
  fs.writeFileSync(path.join(ctx.root, 'ROADMAP.md'), '## Open loop items\n- [ ] Check orders\n');
  const env = { ...ctx.env };
  feed.proposeCard(ctx.root, { as: 'scout', title: 'Prepare orders', why: 'Check today', env });
  const srv = await inspect.startInspector(ctx.root, { port: 0, env });
  t.after(() => srv.close());
  const state = async () => {
    const response = await fetch(srv.url + '/api/state');
    assert.equal(response.status, 200);
    return response.json();
  };
  const before = await state();
  assert.ok(before.cards.length);
  env.ATRIS_TASKS_DB = file;
  const unavailable = await state();
  assert.equal(unavailable.loops.task_source, 'unreadable');
  assert.equal(unavailable.counts, null);
  assert.deepEqual(unavailable.cards, []);
  assert.deepEqual(unavailable.loops.roadmap.open, ['Check orders']);
  assert.doesNotMatch(JSON.stringify(unavailable), /Prepare orders|private invalid database|broken\.db/);
  assert.equal((await fetch(srv.url + '/api/state?filter=invalid')).status, 400);
  env.ATRIS_TASKS_DB = ctx.env.ATRIS_TASKS_DB;
  const restored = await state();
  assert.deepEqual(restored.counts, before.counts);
  assert.equal(restored.cards[0].id, before.cards[0].id);
});

test('the inspector distinguishes a vanished task store from a first visit before setup', async t => {
  const fs = require('node:fs');
  const path = require('node:path');
  const ctx = project(t);
  const missing = path.join(ctx.dir, 'missing.db');
  const env = { ...ctx.env, ATRIS_TASKS_DB: missing };
  const srv = await inspect.startInspector(ctx.root, { port: 0, env });
  t.after(() => srv.close());
  const read = async () => {
    const res = await fetch(srv.url + '/api/state');
    assert.equal(res.status, 200);
    return res.json();
  };
  assert.equal((await read()).counts.working, 0);
  assert.equal(fs.existsSync(missing), false);
  env.ATRIS_TASKS_DB = ctx.env.ATRIS_TASKS_DB;
  const prop = feed.proposeCard(ctx.root, { as: 'scout', title: 'Check invoices', why: 'Supplier audit', env });
  const before = await read();
  assert.ok(before.cards.some(c => c.id === prop.card.id));
  env.ATRIS_TASKS_DB = missing;
  for (let i = 0; i < 2; i++) {
    const state = await read();
    assert.equal(state.counts, null);
    assert.equal(state.loops.task_source, 'unreadable');
    assert.deepEqual(state.cards, []);
  }
  const res = await fetch(srv.url + '/api/decide', { method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: srv.url },
    body: JSON.stringify({ room_key: before.room_key, card_id: prop.card.id, kind: 'no' }) });
  assert.equal(res.status, 503);
  assert.equal(fs.existsSync(missing), false);
  env.ATRIS_TASKS_DB = ctx.env.ATRIS_TASKS_DB;
  assert.deepEqual((await read()).counts, before.counts);
});

test('the inspector reaches decisions after the first 50 even when an earlier result changes', async t => {
  const { root, db, env } = project(t);
  const tasks = require('../lib/task-db');
  const add = n => tasks.addTask(db, { workspaceRoot: root, status: 'review', claimedBy: 'scout',
    title: 'Count open orders for shop ' + n, metadata: { latest_agent_proof: 'Checked order totals' } }).id;
  const expected = Array.from({ length: 51 }, (_, i) => add(i));
  const srv = await inspect.startInspector(root, { port: 0, host: '127.0.0.1', env });
  t.after(() => srv.close());
  const url = srv.url + '/api/state?filter=needs_decision';
  const first = await (await fetch(url)).json();
  assert.equal(first.counts.needs_decision, 51);
  assert.equal(first.cards.length, 50);
  assert.ok(first.next_cursor);
  // A full cursor from a previous batch must not present a truncated
  // queue as complete. Use synthetic old IDs to avoid creating 600 tasks.
  const sent = Buffer.alloc(600 * 5);
  for (let i = 0; i < 600; i++) sent.writeUInt32BE(i, i * 5);
  const capped = await (await fetch(url + '&cursor=' + sent.toString('base64url'))).json();
  assert.equal(capped.next_cursor, null);
  assert.equal(capped.cursor_limited, true);
  const previous = url + '&cursor=' + encodeURIComponent(first.next_cursor);
  const reset = await (await fetch(previous + '&cursor_room=another-workspace')).json();
  assert.deepEqual(reset.cards.map(c => c.id), first.cards.map(c => c.id));
  assert.equal(reset.next_cursor, first.next_cursor);
  const seen = new Set(first.cards.map(c => c.source.id));
  const last = expected.find(id => !seen.has(id));
  const decision = card => fetch(srv.url + '/api/decide', {
    method: 'POST', headers: { Origin: srv.url, 'Content-Type': 'application/json' },
    body: JSON.stringify({ room_key: first.room_key, kind: 'revise', card_id: card.id, review_key: card.review_key, note: 'Check totals again' }),
  });
  assert.equal((await decision(first.cards[0])).status, 200);
  const next = previous + '&cursor_room=' + encodeURIComponent(first.room_key);
  const second = await (await fetch(next)).json();
  assert.equal(second.counts.needs_decision, 50);
  assert.deepEqual(second.cards.map(c => c.source.id), [last]);
  assert.equal(second.next_cursor, null);
  assert.equal((await decision(second.cards[0])).status, 200);
  assert.equal((await decision(second.cards[0])).status, 404); // The question no longer exists.
  assert.equal(tasks.getTask(db, last).status, 'claimed');
  assert.equal((await (await fetch(next)).json()).cards.length, 0);
  assert.equal((await fetch(url + '&cursor=bad!')).status, 400);
});

test('agent review in the inspector keeps cards visible without offering decisions', t => {
  const { root, env } = project(t);
  feed.proposeCard(root, { as: 'scout', title: 'Review inventory', why: 'Count returns', env });
  const view = inspect.stateSnapshot(root, { env: { ...env, CODEX_THREAD_ID: 'fixture' } });
  assert.ok(view.cards.some(c => c.title === 'Review inventory'));
  assert.equal(view.read_only_decisions, true);
  assert.equal(inspect.stateSnapshot(root, { env }).read_only_decisions, false);
});

test('a team message or reply cannot follow a changed or damaged business link', async t => {
  const { root, env, deps } = project(t);
  const file = path.join(root, '.atris/business.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const bind = (business_id, workspace_id) => fs.writeFileSync(file, JSON.stringify({ business_id, workspace_id }));
  bind('bakery', 'west');
  const srv = await inspect.startInspector(root, { port: 0, env, deps });
  t.after(() => srv.close());
  const state = async () => (await fetch(srv.url + '/api/state')).json();
  const send = (route, room_key) => fetch(srv.url + '/api/' + route, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Origin: srv.url },
    body: JSON.stringify({ room_key, text: 'Six left', card_id: 'note:old' }),
  });
  const sent = [];
  t.mock.method(require('../lib/element-ops'), 'postIdempotent', () => { sent.push('post'); return {}; });
  t.mock.method(require('../lib/feed-room'), 'replySynced', () => { sent.push('reply'); return {}; });
  const original = await state();
  for (const [team, workspace] of [['coffee', 'west'], ['bakery', 'east'], [null, null]]) {
    bind(team, workspace);
    for (const route of ['post', 'reply']) {
      assert.equal((await send(route, original.room_key)).status, 409);
      assert.equal((await send(route)).status, 409);
    }
  }
  fs.writeFileSync(file, '{');
  assert.equal((await send('post', null)).status, 409);
  assert.deepEqual(sent, []);
  bind('bakery', 'west');
  assert.equal((await send('post', original.room_key)).status, 200);
  assert.equal((await send('reply', original.room_key)).status, 200);
  assert.deepEqual(sent, ['post', 'reply']);
});

test('a schedule button from another business cannot run the newly linked team’s reminders', async t => {
  const { root, env, deps } = project(t);
  const binding = path.join(root, '.atris/business.json');
  fs.mkdirSync(path.dirname(binding), { recursive: true });
  const bind = business_id => fs.writeFileSync(binding, JSON.stringify({ business_id }));
  const sched = require('../lib/element-schedules');
  const add = id => sched.addSchedule(root, { id, every: '1h', nowMs: Date.now() - 3700000, to: 'scout', message: 'Check ' + id });
  const posts = [];
  t.mock.method(require('../lib/element-ops'), 'postIdempotent', (_, { text }) => {
    posts.push(text);
    return { card_id: 'test' };
  });
  bind('bakery');
  add('bread');
  const srv = await inspect.startInspector(root, { env, deps, port: 0 });
  t.after(() => srv.close());
  const state = async () => (await fetch(srv.url + '/api/state')).json();
  const tick = key => fetch(srv.url + '/api/schedule/tick', {
    method: 'POST', headers: { 'Content-Type': 'application/json', Origin: srv.url },
    body: JSON.stringify({ schedule_key: key }),
  });
  const old = await state();
  assert.equal(old.schedules[0].id, 'bread');
  bind('cafe');
  add('coffee');
  const stale = await tick(old.schedule_key);
  assert.deepEqual(posts, []);
  assert.equal(stale.status, 409);
  const current = await state();
  assert.equal(current.schedules[0].id, 'coffee');
  assert.equal((await tick()).status, 409);
  add('coffee');
  assert.equal((await tick(current.schedule_key)).status, 409);
  assert.deepEqual(posts, []);
  const reviewed = await state();
  assert.equal((await tick(reviewed.schedule_key)).status, 200);
  assert.equal((await tick(reviewed.schedule_key)).status, 409);
  assert.equal(posts.length, 1);
  assert.match(posts[0], /Check coffee/);
});

test('approval, dismissal and pass require the room that displayed the card', async t => {
  const { root, env, deps, spawned } = project(t);
  const fs = require('node:fs');
  const file = require('node:path').join(root, '.atris/business.json');
  const { card } = feed.proposeCard(root, { as: 'scout', title: 'Count today’s orders', env });
  const bind = (business_id, workspace_id) => fs.writeFileSync(file, JSON.stringify({ business_id, workspace_id }));
  bind('bread', 'west');
  const srv = await inspect.startInspector(root, { port: 0, env, deps });
  t.after(() => srv.close());
  const original = await (await fetch(srv.url + '/api/state')).json();
  const { review_key } = original.cards.find(c => c.id === card.id);
  const decide = (kind, room_key) => fetch(srv.url + '/api/decide', {
    method: 'POST', headers: { Origin: srv.url, 'Content-Type': 'application/json' },
    body: JSON.stringify({ kind, card_id: card.id, review_key, room_key }),
  });
  const rejectAll = async key => {
    for (const kind of ['yes', 'no', 'pass']) {
      const response = await decide(kind, key);
      assert.equal(response.status, 409, kind);
      assert.match(await response.text(), /business or workspace changed/);
    }
  };
  await rejectAll(undefined);
  bind('coffee', 'west');
  await rejectAll(original.room_key);
  bind('bread', 'east');
  await rejectAll(original.room_key);
  fs.writeFileSync(file, '{');
  await rejectAll(null);
  bind('bread', 'west');
  assert.equal(spawned.length, 0);
  assert.equal((await decide('no', original.room_key)).status, 200);
});

test('an old team view cannot read a brief, propose, run a workflow or undo a change after relinking', async t => {
  const { root, env } = project(t);
  const file = path.join(root, '.atris/business.json');
  const bind = workspace_id => fs.writeFileSync(file, JSON.stringify({ business_id: 'bread', workspace_id }));
  bind('west');
  const calls = [];
  let switchDuringStory = false;
  const deps = {
    token: 'fixture',
    apiRequestJson: async (url, options) => {
      assert.equal(options.method, 'GET');
      calls.push(url);
      if (url === '/computers') return { ok: true, data: { computers: [{ id: 'bread', kind: 'team', name: 'Bakery' }] } };
      assert.equal(url, '/business/bread/story');
      if (switchDuringStory) bind('east');
      return { ok: true, data: { day: '2026-12-25', moves: [{ title: 'Count orders', why: 'Plan deliveries' }] } };
    },
  };
  const srv = await inspect.startInspector(root, { port: 0, env, deps });
  t.after(() => srv.close());
  const state = async () => (await fetch(srv.url + '/api/state')).json();
  const { room_key } = await state();
  const post = (route, args = {}) => fetch(srv.url + '/api/' + route, {
    method: 'POST', headers: { Origin: srv.url, 'Content-Type': 'application/json' },
    body: JSON.stringify({ room_key, ...args }),
  });
  const { plan_key } = await (await post('brief')).json();
  const proposal = { member: 'scout', plan_key };
  t.mock.method(require('../lib/element-commands'), 'runSlashCommand', () => { calls.push('run'); return { passed: true }; });
  t.mock.method(require('../lib/shipped-brief'), 'undoShippedItem', () => { calls.push('undo'); return { ok: true }; });
  bind('east');
  for (const [route, args] of [['brief', {}], ['propose', proposal], ['run', { name: 'curve' }], ['undo', { target: 'fixture' }]]) {
    assert.equal((await post(route, args)).status, 409, route);
  }
  assert.deepEqual(calls, ['/computers', '/business/bread/story']);
  switchDuringStory = true;
  for (const route of ['brief', 'propose']) {
    bind('west');
    const response = await post(route, proposal);
    assert.equal(response.status, 409);
    assert.doesNotMatch(await response.text(), /Count orders/);
    assert.deepEqual((await state()).cards, []);
  }
  switchDuringStory = false;
  bind('west');
  assert.equal((await post('propose', proposal)).status, 200);
  assert.equal((await post('undo', { target: 'fixture' })).status, 200);
  assert.equal(calls.at(-1), 'undo');
});

test('a workflow finishing after a team switch reports its outcome without posting private output', async t => {
  const { root, env, deps } = project(t);
  const file = path.join(root, '.atris/business.json');
  const bind = workspace_id => fs.writeFileSync(file, JSON.stringify({ business_id: 'bread', workspace_id }));
  const sent = [];
  t.mock.method(require('../lib/element-ops'), 'postIdempotent', () => { sent.push('post'); return {}; });
  t.mock.method(require('../lib/feed-room'), 'reply', () => { sent.push('reply'); });
  let runs = 0;
  t.mock.method(require('../lib/feed-team'), 'doctor', async () => {
    runs++;
    bind('east');
    return { checks: [{ name: 'private order count', ok: runs === 1 }] };
  });
  const commands = require('../lib/element-commands');
  for (const cardId of [null, 'note:old']) {
    bind('west');
    const out = await commands.runSlashCommand(root, 'doctor', { env, deps, cardId });
    assert.deepEqual(sent, []);
    assert.equal(out.passed, cardId === null);
    assert.equal(out.room_changed, true);
    assert.equal(out.card_id, null);
    assert.doesNotMatch(JSON.stringify(out), /private order count/);
  }
  fs.writeFileSync(file, '{');
  await assert.rejects(commands.runSlashCommand(root, 'doctor', { env, deps }), { status: 409 });
  assert.equal(runs, 2);
});

function pollingPage(read) {
  // Exercise the page's own refresh and timer against real inspector snapshots.
  const nodes = {};
  const node = id => nodes[id] ??= {
    value: '', dataset: {}, contains: el => el.parent === id,
    querySelector: () => ({}), querySelectorAll: () => [], closest: () => null,
    addEventListener() {}, replaceChildren() { this.innerHTML = ''; },
  };
  const document = { getElementById: node, activeElement: node('body') };
  let poll;
  const script = inspect.renderHtml().split('<script>')[1].split('</script>')[0];
  require('node:vm').runInNewContext(script, {
    document, setInterval(fn) { poll = fn; },
    fetch: async url => ({ ok: true, json: async () => read(url) }),
  });
  const tick = () => new Promise(resolve => setImmediate(resolve));
  return { document, node, poll, tick };
}

test('polling keeps a focused reply intact while team work and counts change', async t => {
  const { root, env, db } = project(t);
  feed.proposeCard(root, { as: 'scout', title: 'Check orders', why: 'Reconcile sales', env });
  let snapshot = inspect.stateSnapshot(root, { env });
  const { document, node, poll, tick } = pollingPage(() => snapshot);
  await tick();
  assert.match(node('feed').innerHTML, /Check orders/);
  const reply = document.activeElement = { parent: 'feed', closest: () => null };
  const savedCards = node('feed').innerHTML;
  const before = node('waiting').textContent;
  require('../lib/task-db').addTask(db, { workspaceRoot: root, title: 'Count stock', claimedBy: 'scout', status: 'claimed' });
  feed.proposeCard(root, { as: 'scout', title: 'Compare invoices', why: 'Check discounts', env });
  snapshot = inspect.stateSnapshot(root, { env });
  poll();
  await tick();
  assert.match(node('loops').innerHTML, /Count stock/);
  assert.doesNotMatch(node('loops').innerHTML, /Compare 2 tasks/);
  require('../lib/task-db').addTask(db, { workspaceRoot: root, title: 'Count stock', metadata: { assigned_to: '<writer>' } });
  snapshot = inspect.stateSnapshot(root, { env });
  poll();
  await tick();
  assert.match(node('loops').innerHTML, /Compare 2 tasks/);
  assert.match(node('loops').innerHTML, /&lt;writer&gt;/);
  assert.doesNotMatch(node('loops').innerHTML, /<writer>/);
  assert.ok(node('waiting').textContent > before);
  assert.equal(node('feed').innerHTML, savedCards);
  assert.equal(document.activeElement, reply);
  assert.equal(node('live').textContent, 'Live · cards paused');
  document.activeElement = node('body');
  poll();
  await tick();
  assert.match(node('feed').innerHTML, /Compare invoices/);
  assert.equal(node('live').textContent, 'Live');
  document.activeElement = reply;
  snapshot = { ...snapshot, room_key: 'another-room', cards: [] };
  poll();
  await tick();
  assert.doesNotMatch(node('feed').innerHTML, /Check orders|Compare invoices/);
  assert.equal(node('live').textContent, 'Live');
  snapshot = { ...snapshot, counts: null, cards: [] };
  poll();
  await tick();
  assert.match(node('feed').innerHTML, /Cannot load tasks/);
  assert.equal(node('live').textContent, 'Tasks unavailable');
});

test('inspect asks for a new decision if matching work appeared since the owner read the proposal', async t => {
  const { root, env, db, deps, spawned } = project(t);
  const title = 'Count the Friday deliveries';
  const { card } = feed.proposeCard(root, { as: 'scout', title, env });
  const srv = await inspect.startInspector(root, { port: 0, env, deps });
  t.after(() => srv.close());
  const snapshot = async () => (await fetch(srv.url + '/api/state')).json();
  const { room_key, cards } = await snapshot();
  const approve = key => fetch(srv.url + '/api/decide', {
    method: 'POST', headers: { Origin: srv.url, 'Content-Type': 'application/json' },
    body: JSON.stringify({ room_key, kind: 'yes', card_id: card.id, review_key: key }),
  });
  const first = cards.find(c => c.id === card.id);
  assert.equal(first.approval_warning, undefined);
  require('../lib/task-db').addTask(db, { workspaceRoot: root, title, status: 'claimed', claimedBy: 'writer' });
  assert.equal((await approve(first.review_key)).status, 409);
  assert.equal(spawned.length, 0);
  const current = (await snapshot()).cards.find(c => c.id === card.id);
  assert.match(current.approval_warning, /1 claimed/);
  assert.equal(current.stamp, first.stamp);
  assert.notEqual(current.review_key, first.review_key);
  assert.equal((await (await approve(current.review_key)).json()).outcome.started, true);
  assert.equal(spawned.length, 1);
});

test('polling updates worker warnings during a reply without replacing the focused card or review controls', async t => {
  const { root, env } = project(t);
  const snapshot = inspect.stateSnapshot(root, { env });
  const task = { id: 'task:current', state: 'working', title: 'Check orders', decision_note: '' };
  const post = { id: 'post:original', state: 'done', title: 'Orders', decision_note: '' };
  snapshot.cards = [task, post];
  const { document, node, poll, tick } = pollingPage(() => snapshot);
  await tick();
  const feedEl = node('feed');
  const before = feedEl.innerHTML;
  const reply = document.activeElement = { parent: 'feed', value: 'Keep this reply', closest: () => null };
  const note = card => {
    const badge = { textContent: card.state };
    return { dataset: { id: card.id, state: card.state }, badge, closest: () => ({ querySelector: () => badge }) };
  };
  const worker = note(task), original = note(post);
  feedEl.querySelectorAll = selector => selector === '.worker-note' ? [worker, original] : [];
  const warning = 'The worker stopped.';
  snapshot.cards = [{ ...post, decision_note: '@writer · ' + warning },
    { ...task, run_issue: warning, decision_note: warning }];
  snapshot.counts = { working: 0, needs_check: 1 };
  poll();
  await tick();
  assert.equal(worker.textContent, warning);
  assert.equal(worker.badge.textContent, 'Check worker');
  assert.equal(original.textContent, '@writer · ' + warning);
  assert.equal(node('working').textContent, '0 · 1 to check');
  assert.equal(feedEl.innerHTML, before);
  assert.equal(document.activeElement, reply);
  assert.equal(reply.value, 'Keep this reply');
  snapshot.cards = [task, { ...post, needs_decision: true, decision_note: 'New approval' }];
  poll();
  await tick();
  assert.equal(worker.hidden, true);
  assert.equal(worker.textContent, '');
  assert.equal(worker.badge.textContent, 'working');
  assert.doesNotMatch(original.textContent, /New approval/);
});

test('polling after a workspace switch starts at page one and retires the previous brief', async t => {
  const { root, env } = project(t);
  const base = inspect.stateSnapshot(root, { env });
  let snapshot = { ...base, room_key: 'west', next_cursor: 'nextWest' };
  const urls = [];
  const { node, poll, tick } = pollingPage(url => { urls.push(url); return snapshot; });
  node('pages').scrollIntoView = () => {};
  node('pages').querySelector = () => ({ focus() {} });
  await tick();
  snapshot = { ...snapshot, next_cursor: null };
  node('pages').onclick({ target: { dataset: { page: 'next' } } });
  await tick();
  assert.match(node('pages').innerHTML, /Page 2/);
  node('member').innerHTML = 'West teammate';
  node('proposal').dataset.key = 'west-plan';
  node('proposal').hidden = false;
  snapshot = { ...base, room_key: 'east', next_cursor: 'nextEast' };
  poll();
  await tick();
  assert.match(urls.at(-1), /cursor=nextWest&cursor_room=west/);
  assert.match(node('pages').innerHTML, /Page 1/);
  assert.equal(node('member').innerHTML, '');
  assert.equal(node('proposal').dataset.key, undefined);
  assert.equal(node('proposal').hidden, true);
  poll();
  await tick();
  assert.doesNotMatch(urls.at(-1), /cursor/);
  node('pages').onclick({ target: { dataset: { page: 'next' } } });
  await tick();
  assert.match(urls.at(-1), /cursor=nextEast&cursor_room=east/);
});

test('a delayed brief cannot restore an old plan after leaving and returning to a workspace', async t => {
  const { root, env } = project(t);
  const base = inspect.stateSnapshot(root, { env });
  let room = 'west';
  const pending = [];
  const { node, poll, tick } = pollingPage(url => url === '/api/brief'
    ? new Promise((resolve, reject) => pending.push({ resolve, reject }))
    : { ...base, room_key: room });
  await tick();
  const load = node('loadBrief');
  const change = async next => { room = next; poll(); await tick(); };
  const old = load.onclick();
  await change('east');
  assert.equal(load.disabled, false);
  const east = load.onclick();
  await change('west');
  const current = load.onclick();
  await tick();
  pending[0].resolve({ business: { name: 'Old plan' }, decisions: [], networks: [] });
  await old;
  assert.doesNotMatch(node('brief').innerHTML || '', /Old plan/);
  assert.equal(load.disabled, true);
  pending[1].reject(new Error('Old workspace error'));
  await east;
  assert.equal(load.disabled, true);
  assert.doesNotMatch(node('brief').textContent, /Old workspace error/);
  pending[2].resolve({ business: { name: 'Current plan' }, decisions: [], networks: [] });
  await current;
  assert.match(node('brief').innerHTML, /Current plan/);
  assert.equal(load.disabled, false);
  node('proposal').dataset.key = 'old-key';
  node('member').innerHTML = 'Old assignment';
  const retry = load.onclick();
  await tick();
  pending[3].reject(new Error('Brief unavailable'));
  await retry;
  assert.equal(node('proposal').dataset.key, undefined);
  assert.equal(node('member').innerHTML, '');
  assert.equal(node('proposal').hidden, true);
  assert.equal(node('brief').textContent, 'Brief unavailable');
});
