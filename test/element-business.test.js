'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const element = require('../commands/element');
const feed = require('../lib/feed-core');
const { project } = require('./helpers/feed-project');

function setup(t) {
  const ctx = project(t);
  fs.mkdirSync(path.join(ctx.root, '.atris'), { recursive: true });
  fs.writeFileSync(path.join(ctx.root, '.atris/business.json'), JSON.stringify({ business_id: 'biz1' }));
  const team = { id: 'biz1', kind: 'team', slug: 'pine', name: 'Pine', status: 'running',
    networks: [{ name: 'Founders', slug: 'founders', state: 'in' }] };
  const story = { day: '2026-12-25', purpose: 'Help dentists get found',
    moves: [{ title: 'Review local listings', why: 'Three listings are missing', done_when: 'Compare three profiles' }],
    decisions: [{ title: 'Check the offer' }] };
  const routes = {
    '/computers': { computers: [team] },
    '/business/biz1/story': story,
    '/networks/founders/groups': { groups: [{ name: 'Dental', slug: 'dental', you: { member: true } }] },
  };
  const calls = [];
  const deps = { ...ctx.deps, token: 'test-business-token', apiRequestJson: async (url, options) => {
    assert.equal(options.method, 'GET');
    calls.push(url);
    return routes[url] ? { ok: true, data: routes[url] } : { ok: false, status: 403 };
  } };
  async function run(args, env = ctx.env) {
    const lines = [];
    const prev = console.log;
    console.log = text => lines.push(text);
    try {
      const code = await element.run([...args, '--json'], { cwd: ctx.root, env, deps });
      return { code, ...JSON.parse(lines.join('')) };
    } finally { console.log = prev; }
  }
  return { ...ctx, team, story, calls, routes, run, deps };
}

test('business explains the next move, its finish line and only connected groups', async t => {
  const x = setup(t);
  x.team.networks.push({ slug: 'closed', state: 'in', paused: true }, { slug: 'pending', state: 'waiting' });
  const out = await x.run(['business', 'Pine']);
  assert.equal(out.code, 0);
  assert.equal(out.move.done_when, 'Compare three profiles');
  assert.deepEqual(out.decisions, ['Check the offer']);
  assert.equal(out.networks[0].groups[0].joined, true);
  assert.deepEqual(out.networks.map(n => n.state), ['in', 'paused', 'waiting']);
  assert.equal(x.calls.length, 3);
  assert.equal(feed.listCards(x.root, { env: x.env }).cards.length, 0);
});

test('unread groups are distinct from an empty network or no network', async t => {
  const x = setup(t);
  delete x.routes['/networks/founders/groups'];
  assert.equal((await x.run(['business'])).networks[0].groups, null);
  x.routes['/networks/founders/groups'] = { groups: [] };
  assert.deepEqual((await x.run(['business'])).networks[0].groups, []);
  x.team.networks = [];
  assert.deepEqual((await x.run(['business'])).networks, []);
});

test('never cross a team boundary or treat a guest computer as the business', async t => {
  const x = setup(t);
  x.team.kind = 'network';
  assert.notEqual((await x.run(['business', 'pine'])).code, 0);
  x.team.kind = 'team';
  x.team.id = 'other';
  assert.notEqual((await x.run(['business', 'pine', '--propose', 'scout'])).code, 0);
  assert.deepEqual(x.calls, ['/computers', '/computers']);
});

test('one private proposal, stale decision rejected, owner starts a single run', async t => {
  const x = setup(t);
  const args = ['business', '--propose', 'scout'];
  const { proposal } = await x.run(args);
  assert.ok(proposal.created && proposal.waiting && proposal.stamp);
  assert.equal((await x.run(args)).proposal.id, proposal.id);
  assert.equal(x.spawned.length, 0);
  assert.notEqual((await x.run(['approve', proposal.id, '--seen', 'old'])).code, 0);
  assert.notEqual((await x.run(['approve', '--dry-run'])).code, 0);
  assert.notEqual((await x.run(['approve', proposal.id], { ...x.env, CODEX_THREAD_ID: 'agent' })).code, 0);
  assert.equal(x.spawned.length, 0);
  const answer = await x.run(['approve', proposal.id, '--seen', proposal.stamp]);
  assert.equal(answer.outcome.started, true);
  assert.equal(answer.decision.choice, 'approve');
  const active = await x.run(['loops']);
  assert.equal(active.members.length, 1);
  assert.equal(active.members[0].run_id, answer.outcome.run_id);
  assert.equal(active.members[0].title, proposal.title);
  assert.equal(active.members[0].owner, 'scout');
  assert.equal(x.spawned.length, 1);
});

test('real CLI refuses an unbound business without a target', t => {
  const x = setup(t);
  const cli = path.resolve(__dirname, '../bin/atris.js');
  assert.throws(() => execFileSync(process.execPath, [cli, 'element', 'business', '--json'],
    { cwd: path.dirname(x.root), env: x.env }), e => JSON.parse(e.stdout).error === 'bad_input');
});

test('watch reads again hourly and proposes once per business day', async t => {
  const x = setup(t);
  let waits = 0;
  const reports = [];
  x.deps.log = text => reports.push(JSON.parse(text));
  x.deps.waitForBusinessCheck = ms => {
    assert.equal(ms, 3600000);
    waits++;
    if (waits === 2) { x.story.day = '2026-12-26'; x.story.moves[0].title = 'Review new customers'; }
    return waits < 3;
  };
  const code = await element.run(['business', '--watch', '--propose', 'scout', '--json'],
    { cwd: x.root, env: x.env, deps: x.deps });
  assert.equal(code, 0);
  assert.deepEqual(reports.map(r => r.proposal.created), [true, false, true]);
  assert.equal(x.spawned.length, 0);
});

test('approve with no id starts the top decision through the normal owner checks', async t => {
  const x = setup(t);
  const { proposal } = await x.run(['business', '--propose', 'scout']);
  const result = await x.run(['approve']);
  assert.equal(result.card.id, proposal.id);
  assert.equal(result.outcome.started, true);
  const again = await x.run(['business', '--propose', 'scout']);
  assert.equal(again.proposal.created, false);
  assert.equal(again.proposal.waiting, false);
  assert.equal(x.spawned.length, 1);
});

test('a watch stops when a team name starts referring to another business', async t => {
  const x = setup(t);
  const reports = [];
  x.deps.log = text => reports.push(JSON.parse(text));
  x.deps.waitForBusinessCheck = () => {
    x.team.id = 'another';
    return reports.length < 2;
  };
  const code = await element.run(['business', 'pine', '--watch', '--json'],
    { cwd: x.root, env: x.env, deps: x.deps });
  assert.notEqual(code, 0);
  assert.match(reports[1].message, /changed/);
  assert.ok(!x.calls.includes('/business/another/story'));
});

test('identical text for a different task, goal or kind cannot reuse the brief approval', async t => {
  const x = setup(t);
  const move = x.story.moves[0];
  Object.assign(move, { kind: 'unblock', task_id: 't1', goal_id: 'g1' });
  const args = ['business', '--propose', 'scout'];
  const original = (await x.run(args)).proposal;
  assert.ok(original.stamp);
  for (const [field, value] of Object.entries({ task_id: 't2', goal_id: 'g2', kind: 'measure' })) {
    const saved = move[field];
    move[field] = value;
    const { proposal } = await x.run(args);
    assert.equal(proposal.id, original.id);
    assert.equal(proposal.created, false);
    assert.equal(proposal.changed, true, field);
    assert.equal(proposal.stamp, null);
    move[field] = saved;
  }
  assert.equal((await x.run(args)).proposal.stamp, original.stamp);
  assert.equal(x.spawned.length, 0);
});

test('a changed business move blocks the original button and a newly read approval until restored', async t => {
  const x = setup(t);
  const args = ['business', '--propose', 'scout'];
  const move = x.story.moves[0];
  move.task_id = 'one';
  const { proposal } = await x.run(args);
  const read = () => feed.readCard(x.root, proposal.id, { env: x.env });
  move.task_id = 'two';
  await x.run(['business']);
  assert.equal(read().stamp, proposal.stamp, 'read-only lookups never change drafts');
  assert.equal((await x.run(args)).proposal.changed, true);
  const held = read();
  assert.equal(held.can_decide, false);
  assert.match(held.cannot_decide_reason, /business plan changed/i);
  for (const stamp of [proposal.stamp, held.stamp]) {
    assert.notEqual((await x.run(['approve', proposal.id, '--seen', stamp])).code, 0);
  }
  assert.equal(x.spawned.length, 0);
  assert.equal(feed.readRuns(x.root).length, 0);
  move.task_id = 'one';
  const restored = (await x.run(args)).proposal;
  assert.equal(restored.id, proposal.id);
  assert.ok(restored.stamp && read().can_decide);
  assert.notEqual(restored.stamp, held.stamp);
  assert.equal((await x.run(['approve', proposal.id, '--seen', restored.stamp])).outcome.started, true);
});

test('a changed business move stops an approved draft before worker pickup', async t => {
  const x = setup(t);
  const args = ['business', '--propose', 'scout'];
  const { proposal } = await x.run(args);
  const { outcome } = await x.run(['approve', proposal.id, '--seen', proposal.stamp]);
  const why = x.story.moves[0].why;
  x.story.moves[0].why = 'Check something else';
  assert.equal((await x.run(args)).proposal.changed, true);
  let starts = 0;
  await feed.runEntry(x.root, outcome.run_id, { ...x.deps, spawnSync: () => { starts++; return { status: 0 }; } });
  assert.equal(starts, 0);
  const held = feed.readCard(x.root, proposal.id, { env: x.env });
  assert.ok(held.needs_decision && !held.can_decide);
  x.story.moves[0].why = why;
  const restored = (await x.run(args)).proposal;
  assert.ok(restored.waiting && restored.stamp);
  assert.notEqual(restored.stamp, proposal.stamp);
  assert.notEqual((await x.run(['approve', proposal.id, '--seen', proposal.stamp])).code, 0);
  assert.equal((await x.run(['approve', proposal.id, '--seen', restored.stamp])).outcome.started, true);
});

test('a new day does not duplicate unfinished work and a changed priority stays separate', async t => {
  const x = setup(t);
  const args = ['business', '--propose', 'scout'];
  const first = (await x.run(args)).proposal;
  x.story.moves[0].title = 'Compare reviews';
  const second = (await x.run(args)).proposal;
  assert.equal(second.changed, true);
  assert.equal(second.stamp, null);
  assert.equal(second.id, first.id);
  x.story.day = '2026-12-26';
  x.story.moves[0].title = 'Review local listings';
  const carried = (await x.run(args)).proposal;
  assert.equal(carried.id, first.id);
  assert.equal(carried.changed, false);
});

test('watch recovers from an outage and stops on a refused session', async t => {
  const x = setup(t);
  const delays = [];
  const reports = [];
  const original = x.deps.apiRequestJson;
  x.deps.log = text => reports.push(JSON.parse(text));
  x.deps.waitForBusinessCheck = ms => { delays.push(ms); return delays.length < 4; };
  x.deps.apiRequestJson = async (...args) => delays.length === 2 ? original(...args)
    : { ok: false, status: delays.length < 2 ? 503 : 401 };
  assert.notEqual(await element.run(['business', '--watch', '--json'],
    { cwd: x.root, env: x.env, deps: x.deps }), 0);
  assert.deepEqual(delays, [60000, 120000, 3600000]);
  assert.equal(reports[2].business.id, 'biz1');
  assert.equal(reports[3].status, 401);
});

test('a member report reaches the business brief without claiming verification', async t => {
  const x = setup(t);
  const args = ['business', '--propose', 'scout'];
  const { proposal } = await x.run(args);
  const answer = await x.run(['approve', proposal.id, '--seen', proposal.stamp]);
  await feed.runEntry(x.root, answer.outcome.run_id, {
    ...x.deps,
    spawnSync: () => {
      require('../lib/feed-team').emit(x.root, { as: 'scout', type: 'result', card: proposal.id,
        proof: 'Compared the three local profiles.', text: 'Three profiles reviewed', env: x.env });
      return { status: 0 };
    },
  });
  const updated = (await x.run(args)).proposal;
  assert.equal(updated.id, proposal.id);
  assert.equal(updated.result.verified, false);
  assert.match(updated.result.summary, /profiles/i);
  assert.equal(x.spawned.length, 1);
});

test('watch waits through an empty plan and proposes when work arrives', async t => {
  const x = setup(t);
  const moves = x.story.moves;
  x.story.moves = [];
  const reports = [];
  x.deps.log = text => reports.push(JSON.parse(text));
  x.deps.waitForBusinessCheck = ms => {
    assert.equal(ms, 3600000);
    x.story.moves = moves;
    return reports.length < 2;
  };
  assert.equal(await element.run(['business', '--watch', '--propose', 'scout', '--json'],
    { cwd: x.root, env: x.env, deps: x.deps }), 0);
  assert.equal(reports[0].idle, true);
  assert.equal(reports[0].proposal, undefined);
  assert.equal(reports[1].proposal.created, true);
  assert.equal(x.spawned.length, 0);
});

test('an explicit empty plan holds the same day’s draft until the move returns', async t => {
  const x = setup(t);
  const args = ['business', '--propose', 'scout'];
  const { proposal } = await x.run(args);
  const read = () => feed.readCard(x.root, proposal.id, { env: x.env });
  const { day, moves } = x.story;
  x.deps.waitForBusinessCheck = () => false;
  for (const [date, list] of [[day, undefined], [day, [{}]], ['2026-12-26', []], ['invalid', []]]) {
    Object.assign(x.story, { day: date, moves: list });
    await x.run([...args, '--watch']);
    assert.equal(read().stamp, proposal.stamp);
  }
  Object.assign(x.story, { day, moves: [] });
  await x.run(['business', '--watch']);
  assert.equal(read().stamp, proposal.stamp, 'a read-only watch cannot pause a draft');
  x.deps.waitForBusinessCheck = () => {
    const [watch] = require('../lib/element-watch').activeWatches(x.root, x.env);
    assert.match(watch.blocker, /draft paused/i);
    return false;
  };
  const empty = await x.run([...args, '--watch']);
  assert.equal(empty.idle, true);
  assert.equal(read().can_decide, false);
  assert.equal(empty.draft_paused, true);
  assert.equal((await x.run([...args, '--watch'])).draft_paused, true);
  assert.notEqual((await x.run(['approve', proposal.id, '--seen', proposal.stamp])).code, 0);
  assert.equal(x.spawned.length, 0);
  x.deps.waitForBusinessCheck = () => false;
  x.story.moves = moves;
  const restored = (await x.run([...args, '--watch'])).proposal;
  assert.equal(restored.id, proposal.id);
  assert.equal(restored.created, false);
  assert.ok(restored.stamp && read().can_decide);
});

test('an empty plan stops pending pickup without replacing an approved assignment', async t => {
  const x = setup(t);
  const args = ['business', '--propose', 'scout'];
  const { proposal } = await x.run(args);
  const { outcome } = await x.run(['approve', proposal.id, '--seen', proposal.stamp]);
  x.deps.waitForBusinessCheck = () => false;
  const moves = x.story.moves;
  x.story.moves = [];
  await x.run([...args, '--watch']);
  let starts = 0;
  await feed.runEntry(x.root, outcome.run_id, { ...x.deps, spawnSync: () => { starts++; return { status: 0 }; } });
  assert.equal(starts, 0);
  x.story.moves = moves;
  const restored = (await x.run(args)).proposal;
  assert.equal(restored.id, proposal.id);
  assert.ok(restored.waiting && restored.stamp);
  assert.notEqual(restored.stamp, proposal.stamp);
});

test('the loop card follows an empty plan, a replacement and the original move', async t => {
  const x = setup(t);
  const args = ['business', '--propose', 'scout'];
  const { proposal } = await x.run(args);
  const read = () => feed.readCard(x.root, proposal.id, { env: x.env });
  const moves = x.story.moves;
  const blockers = [];
  x.deps.waitForBusinessCheck = () => {
    const [watch] = require('../lib/element-watch').activeWatches(x.root, x.env);
    blockers.push(watch.blocker);
    return false;
  };
  x.story.moves = [];
  await x.run([...args, '--watch']);
  x.story.moves = [{ ...moves[0], task_id: 'another' }];
  const changed = await x.run([...args, '--watch']);
  assert.equal(read().can_decide, false);
  assert.equal(changed.draft_paused, true);
  assert.equal(changed.proposal.state, 'paused');
  assert.match(blockers[0], /no next move/i);
  assert.match(blockers[1], /plan changed/i);
  x.story.moves = moves;
  const restored = await x.run([...args, '--watch']);
  assert.equal(restored.proposal.id, proposal.id);
  assert.ok(read().can_decide);
  assert.equal(blockers[2], null);
  assert.equal(x.spawned.length, 0);
});

test('a replacement too long to propose cannot leave the old approval active', async t => {
  const x = setup(t);
  const args = ['business', '--propose', 'scout'];
  const { proposal } = await x.run(args);
  const why = x.story.moves[0].why;
  x.story.moves[0].why = 'word '.repeat(1100);
  let blocker;
  x.deps.waitForBusinessCheck = () => {
    blocker = require('../lib/element-watch').activeWatches(x.root, x.env)[0].blocker;
    return false;
  };
  const held = await x.run([...args, '--watch']);
  assert.equal(held.waiting_for, 'plan_revision');
  assert.equal(held.proposal, undefined);
  assert.equal(feed.readCard(x.root, proposal.id, { env: x.env }).can_decide, false);
  assert.equal(held.draft_paused, true);
  assert.match(blocker, /draft paused.*wording/i);
  assert.notEqual((await x.run(['approve', proposal.id, '--seen', proposal.stamp])).code, 0);
  assert.equal(x.spawned.length, 0);
  x.story.moves[0].why = why;
  const restored = (await x.run([...args, '--watch'])).proposal;
  assert.ok(restored.stamp && !restored.created);
  assert.equal(restored.id, proposal.id);
  assert.equal(blocker, null);
});

test('a full inbox pauses the watch until there is room without discarding work', async t => {
  const x = setup(t);
  x.env.ATRIS_FEED_MAX_PENDING_PER_AUTHOR = '1';
  const { card } = feed.proposeCard(x.root, { as: 'scout', title: 'Check renewal dates', env: x.env });
  const reports = [];
  x.deps.log = text => reports.push(JSON.parse(text));
  x.deps.waitForBusinessCheck = ms => {
    assert.equal(ms, 3600000);
    if (reports.length !== 1) return false;
    assert.equal(feed.readCard(x.root, card.id, { env: x.env }).needs_decision, true);
    feed.dismissCards(x.root, [card.id], { env: x.env, deps: x.deps });
    return true;
  };
  assert.equal(await element.run(['business', '--watch', '--propose', 'scout', '--json'],
    { cwd: x.root, env: x.env, deps: x.deps }), 0);
  assert.equal(reports[0].waiting_for, 'inbox_space');
  assert.equal(reports[0].proposal, undefined);
  assert.equal(reports[1].proposal.created, true);
  assert.equal(x.spawned.length, 0);
});

test('watch never truncates an oversized plan into an approval and recovers after correction', async t => {
  const x = setup(t);
  x.story.moves[0].why = 'word '.repeat(1100);
  const reports = [];
  x.deps.log = text => reports.push(JSON.parse(text));
  x.deps.waitForBusinessCheck = ms => {
    assert.equal(ms, 3600000);
    x.story.moves[0].why = 'Three listings need a check';
    return reports.length < 2;
  };
  assert.equal(await element.run(['business', '--watch', '--propose', 'scout', '--json'],
    { cwd: x.root, env: x.env, deps: x.deps }), 0);
  assert.equal(reports[0].waiting_for, 'plan_revision');
  assert.equal(reports[0].proposal, undefined);
  assert.equal(reports[1].proposal.created, true);
  assert.equal(x.spawned.length, 0);
});

test('a partial group list never becomes a membership answer in the brief or check', async t => {
  const x = setup(t);
  const route = '/networks/founders/groups';
  const group = { id: 'g1', slug: 'buyers', name: 'Buyers', you: { member: true } };
  for (const data of [
    { count: 2, groups: [group] },
    { count: 2, groups: [group, { ...group, you: { member: false } }] },
    { groups: [group, null] },
    { groups: [group, { id: 'g2', name: 'Sellers' }] },
  ]) {
    x.routes[route] = data;
    const brief = await x.run(['business']);
    assert.equal(brief.networks[0].groups, null);
    assert.equal((await x.run(['check', 'networks'])).verdict, 'unknown');
  }
  x.routes[route] = { count: 1, groups: [group] };
  assert.equal((await x.run(['business'])).networks[0].groups[0].joined, true);
  assert.equal((await x.run(['check', 'networks'])).verdict, 'passed');
});

test('one placement cannot identify two networks, even when only one is active', async t => {
  const x = setup(t);
  const active = { ...x.team.networks[0], id: 'placement-1' };
  x.team.networks = [active, { ...active, slug: 'other', state: 'waiting' }];
  assert.equal((await x.run(['business'])).networks, null);
  assert.equal((await x.run(['check', 'networks'])).verdict, 'unknown');
  assert.equal(JSON.stringify(x.calls).includes('/groups'), false);
  x.team.networks[1].id = 'placement-2';
  assert.equal((await x.run(['check', 'networks'])).verdict, 'passed');
});

test('contradictory group roles cannot count as membership', async t => {
  const x = setup(t);
  const group = x.routes['/networks/founders/groups'].groups[0];
  for (const role of ['banned', null, '']) {
    group.you = { role, member: true };
    assert.equal((await x.run(['business'])).networks[0].groups, null);
    assert.equal((await x.run(['check', 'networks'])).verdict, 'unknown');
  }
  group.you = { role: 'banned', member: false };
  assert.equal((await x.run(['check', 'networks'])).verdict, 'failed');
  group.you = { role: 'member', member: true };
  assert.equal((await x.run(['check', 'networks'])).verdict, 'passed');
});

test('ambiguous network placements cannot trigger a group lookup or a passing check', async t => {
  const x = setup(t);
  const active = x.team.networks[0];
  for (const other of [null, { ...active, state: 'waiting' }, { slug: 'other', state: 'moved' },
    { ...active, slug: 'other', paused: 'false' }]) {
    x.team.networks = [active, other];
    assert.equal((await x.run(['business'])).networks, null);
    assert.equal((await x.run(['check', 'networks'])).verdict, 'unknown');
  }
  assert.equal(JSON.stringify(x.calls).includes('/groups'), false);
});

test('a linked business ID cannot fall through to a different team with that slug', async t => {
  const x = setup(t);
  x.team.id = 'elsewhere';
  x.team.slug = 'biz1';
  x.routes['/business/elsewhere/story'] = x.story;
  assert.notEqual((await x.run(['business'])).code, 0);
  assert.deepEqual(x.calls, ['/computers']);
  assert.equal((await x.run(['business', 'biz1'])).business.id, 'elsewhere');
});

test('duplicate team IDs stop the brief and proposal before reading either plan', async t => {
  const x = setup(t);
  x.routes['/computers'].computers.push({ ...x.team, name: 'Second business' });
  const out = await x.run(['business', '--propose', 'scout']);
  assert.notEqual(out.code, 0);
  assert.deepEqual(x.calls, ['/computers']);
  assert.equal(feed.listCards(x.root, { env: x.env }).cards.length, 0);
});

test('relinking the project while the plan loads stops the watch without drafting', async t => {
  const x = setup(t);
  const request = x.deps.apiRequestJson;
  x.deps.apiRequestJson = async (route, opts) => {
    const response = await request(route, opts);
    if (route.endsWith('/story')) {
      fs.writeFileSync(path.join(x.root, '.atris/business.json'), JSON.stringify({ business_id: 'other' }));
    }
    return response;
  };
  let waits = 0;
  x.deps.waitForBusinessCheck = () => { waits++; return false; };
  const outcome = await x.run(['business', '--propose', 'scout', '--watch']);
  assert.equal(outcome.status, 409);
  assert.equal(waits, 0);
  assert.equal(feed.listCards(x.root, { env: x.env }).cards.length, 0);
  assert.equal(x.spawned.length, 0);
});

test('a link change while waiting for the proposal lock leaves the inbox empty', async t => {
  const x = setup(t);
  const lock = feed._internal.withQueueLock;
  t.mock.method(feed._internal, 'withQueueLock', (root, action, options) => lock(root, () => {
    fs.writeFileSync(path.join(root, '.atris/business.json'), JSON.stringify({ business_id: 'other' }));
    return action();
  }, options));
  const result = await x.run(['business', 'pine', '--propose', 'scout']);
  assert.equal(result.status, 409);
  assert.equal(feed.listCards(x.root, { env: x.env }).cards.length, 0);
});

function relink(x, business_id) {
  fs.writeFileSync(path.join(x.root, '.atris/business.json'), JSON.stringify({ business_id }));
}

test('switching businesses after drafting refuses approval without consuming the decision', async t => {
  const x = setup(t);
  const { proposal } = await x.run(['business', '--propose', 'scout']);
  relink(x, 'other');
  const approve = () => x.run(['approve', proposal.id, '--seen', proposal.stamp]);
  assert.notEqual((await approve()).code, 0);
  assert.equal(x.spawned.length, 0);
  assert.equal(feed.readCard(x.root, proposal.id, { env: x.env }).needs_decision, true);
  relink(x, 'biz1');
  assert.equal((await approve()).outcome.started, true);
  assert.equal(x.spawned.length, 1);
});

test('switching businesses after approval stops the queued model and restores the decision', async t => {
  const x = setup(t);
  const { proposal } = await x.run(['business', '--propose', 'scout']);
  const answer = await x.run(['approve', proposal.id, '--seen', proposal.stamp]);
  relink(x, 'other');
  let calls = 0;
  await feed.runEntry(x.root, answer.outcome.run_id, { ...x.deps,
    spawnSync: () => { calls++; return { status: 1 }; }, memberStillWorking: () => false });
  assert.equal(calls, 0);
  const card = feed.readCard(x.root, proposal.id, { env: x.env });
  assert.equal(card.needs_decision, true);
  assert.match(card.last_failure.reason, /business/);
});

test('switching businesses prevents a helper claiming a previous team’s approved draft', async t => {
  const x = setup(t);
  await x.run(['connect', '--as', 'codex'], x.agentEnv);
  const { proposal } = await x.run(['business', '--propose', 'codex']);
  const answer = await x.run(['approve', proposal.id, '--seen', proposal.stamp]);
  assert.equal(answer.outcome.reason, 'waits_for_outside_helper');
  const claim = () => x.run(['claim', proposal.id, '--as', 'codex'], x.agentEnv);
  relink(x, 'other');
  assert.notEqual((await claim()).code, 0);
  relink(x, 'biz1');
  assert.equal((await claim()).code, 0);
});

test('a queued draft that left the workspace cannot launch or change the moved task', async t => {
  const x = setup(t);
  const { proposal } = await x.run(['business', '--propose', 'scout']);
  const { outcome } = await x.run(['approve', proposal.id, '--seen', proposal.stamp]);
  const run = feed.readRuns(x.root).find(r => r.id === outcome.run_id);
  x.db.prepare('UPDATE tasks SET workspace_root = ? WHERE id = ?').run(x.dir, run.task_id);
  const read = () => require('../lib/task-db').getTask(x.db, run.task_id);
  const before = read();
  await feed.runEntry(x.root, run.id, { ...x.deps, spawnSync: () => assert.fail('wrong project') });
  assert.deepEqual(read(), before);
  assert.equal(feed.readRuns(x.root).find(r => r.id === run.id).status, 'failed');
});

for (const status of ['archived', 'review', 'done', 'failed', 'claimed', 'reassigned', 'revoked', 'unlinked', 'objective', 'body', 'plan', 'rewritten']) {
  test(`business pickup skips stale work (${status})`, async t => {
    const x = setup(t);
    const { proposal } = await x.run(['business', '--propose', 'scout']);
    const { outcome } = await x.run(['approve', proposal.id, '--seen', proposal.stamp]);
    const run = feed.readRuns(x.root).find(r => r.id === outcome.run_id);
    const change = {
      reassigned: meta => { meta.assigned_to = 'writer'; },
      revoked: meta => { delete meta.feed.decisions[run.card_id]; },
      unlinked: meta => { delete meta.feed.business_day; },
      objective: meta => { meta.objective += ' Also prepare a second report.'; },
      body: meta => { meta.feed.body += ' Include another location.'; },
      plan: meta => { meta.feed.business_plan = 'different'; },
      rewritten: meta => {
        meta.feed.body = feed._internal.privateDraftBody('Compare a different customer list');
        meta.objective = meta.feed.body;
      },
    }[status];
    if (change) {
      require('../lib/task-db').updateTaskMetadata(x.db, run.task_id, meta => { change(meta); return meta; });
    } else {
      x.db.prepare('UPDATE tasks SET status = ? WHERE id = ?').run(status, run.task_id);
    }
    const read = () => require('../lib/task-db').getTask(x.db, run.task_id);
    const before = read();
    let launches = 0;
    await feed.runEntry(x.root, run.id, { ...x.deps, spawnSync: () => { launches++; return { status: 0 }; } });
    assert.equal(launches, 0);
    assert.deepEqual(read(), before);
    const ended = feed.readRuns(x.root).find(r => r.id === run.id);
    assert.equal(ended.status, 'ended');
    assert.match(ended.reason, change ? /changed/ : new RegExp(status));
    if (['objective', 'body', 'plan', 'rewritten'].includes(status)) {
      const options = { env: x.env, deps: x.deps };
      const card = feed.listCards(x.root, { ...options, filter: 'needs_decision' }).cards.find(c => c.id === proposal.id);
      assert.ok(card?.needs_decision);
      assert.equal(card.can_decide, false);
      assert.match(feed.decisionNote(card), /private draft changed.*dismiss/i);
      assert.throws(() => feed.decide(x.root, card.id, 'approve', { ...options, seen: card.stamp }), /draft changed/i);
      assert.deepEqual(read(), before);
      assert.deepEqual(feed.dismissCards(x.root, [card.id], options).dismissed, [card.id]);
      assert.equal(read().status, 'archived');
      assert.equal(feed.readRuns(x.root).length, 1);
    }
  });
}

test('a new business plan invalidates the original approval button even with identical wording', async t => {
  const x = setup(t);
  const { proposal } = await x.run(['business', '--propose', 'scout']);
  const read = () => feed.readCard(x.root, proposal.id, { env: x.env });
  require('../lib/task-db').updateTaskMetadata(x.db, read().source.id, meta => {
    meta.feed.business_plan = 'different';
    return meta;
  });
  const stale = await x.run(['approve', proposal.id, '--seen', proposal.stamp]);
  assert.notEqual(stale.code, 0);
  assert.throws(() => feed.decide(x.root, proposal.id, 'approve', { env: x.env, deps: x.deps, seen: proposal.stamp }), error => error.status === 409 && /changed since you read/i.test(error.message));
  assert.equal(x.spawned.length, 0);
  assert.ok(read().needs_decision);
  assert.notEqual(read().stamp, proposal.stamp);
});

test('restoring a stopped draft still requires a fresh approval', async t => {
  const x = setup(t);
  const { proposal } = await x.run(['business', '--propose', 'scout']);
  const { outcome } = await x.run(['approve', proposal.id, '--seen', proposal.stamp]);
  const run = feed.readRuns(x.root).find(r => r.id === outcome.run_id);
  const setPlan = plan => require('../lib/task-db').updateTaskMetadata(x.db, run.task_id, meta => {
    meta.feed.business_plan = plan;
    return meta;
  });
  const original = require('../lib/task-db').getTask(x.db, run.task_id).metadata.feed.business_plan;
  setPlan('different');
  await feed.runEntry(x.root, run.id, { ...x.deps, spawnSync: () => assert.fail('unexpected launch') });
  const blocked = feed.readCard(x.root, proposal.id, { env: x.env });
  setPlan(original);
  const card = feed.readCard(x.root, proposal.id, { env: x.env });
  assert.ok(card.needs_decision && card.can_decide);
  for (const seen of [proposal.stamp, blocked.stamp]) {
    assert.throws(() => feed.decide(x.root, card.id, 'approve', { env: x.env, deps: x.deps, seen }), /changed since you read/i);
  }
  assert.equal(feed.readRuns(x.root).length, 1);
  const next = await x.run(['approve', card.id, '--seen', card.stamp]);
  assert.ok(next.outcome.started);
  assert.notEqual(next.outcome.run_id, run.id);
});

test('selecting a different teammate never offers approval for the earlier assignment', async t => {
  const x = setup(t);
  const propose = member => x.run(['business', '--propose', member]);
  const first = (await propose('scout')).proposal;
  const repeat = (await propose('writer')).proposal;
  assert.equal(repeat.id, first.id);
  assert.equal(repeat.owner, 'scout');
  assert.equal(repeat.owner_mismatch, true);
  assert.equal(repeat.stamp, null);
  assert.equal(repeat.changed, false);
  const lines = [];
  const code = await element.run(['business', '--propose', 'writer'], {
    cwd: x.root, env: x.env, deps: { ...x.deps, log: line => lines.push(line) },
  });
  assert.equal(code, 0);
  assert.match(lines.join('\n'), /already assigned to @scout/);
  assert.doesNotMatch(lines.join('\n'), /atris element approve/);
  const same = (await propose('agent:scout')).proposal;
  assert.equal(same.owner_mismatch, false);
  assert.equal(same.stamp, first.stamp);
  assert.equal(x.spawned.length, 0);
});

test('a proposal with a departed owner offers no shortcut to approve', async t => {
  const x = setup(t);
  const first = (await x.run(['business', '--propose', 'scout'])).proposal;
  const file = path.join(x.root, 'atris/team/scout/MEMBER.md');
  fs.renameSync(file, file + '.inactive');
  const repeat = (await x.run(['business', '--propose', 'writer'])).proposal;
  assert.equal(repeat.id, first.id);
  assert.equal(repeat.owner, null);
  assert.equal(repeat.owner_mismatch, true);
  assert.equal(repeat.stamp, null);
  assert.equal(x.spawned.length, 0);
});

async function claimedBusiness(t) {
  const x = setup(t);
  await x.run(['connect', '--as', 'codex'], x.agentEnv);
  const { proposal } = await x.run(['business', '--propose', 'codex']);
  await x.run(['approve', proposal.id, '--seen', proposal.stamp]);
  const claim = await x.run(['claim', proposal.id, '--as', 'codex'], x.agentEnv);
  assert.equal(claim.claimed, true);
  const read = () => feed._internal.cardAndTask(x.root, x.db, proposal.id).row;
  const act = (verb, ...args) => x.run([verb, proposal.id, '--as', 'codex', ...args], x.agentEnv);
  return { x, read, act };
}

for (const [verb, ...args] of [
  ['progress', 'Counting orders'],
  ['ask', 'Should I include cancelled orders?'],
  ['redirect', '--to', 'writer'],
  ['complete', '--proof', 'Compared the list', '--verify', 'check orders'],
]) {
  test(`a relinked business stops a claimed helper before ${verb}`, async t => {
    const { x, read, act } = await claimedBusiness(t);
    let checks = 0;
    x.deps.verify = () => { checks++; return { exit: 0 }; };
    const before = read();
    relink(x, 'other');
    const refused = await act(verb, ...args);
    assert.equal(checks, 0);
    assert.notEqual(refused.code, 0);
    assert.match(JSON.stringify(refused), /linked business changed/i);
    assert.deepEqual(read(), before);
    relink(x, 'biz1');
    assert.equal((await act(verb, ...args)).code, 0);
    assert.equal(checks, verb === 'complete' ? 1 : 0);
  });
}

test('a business switch during verification cannot publish a result or repeat the check', async t => {
  const { x, read, act } = await claimedBusiness(t);
  let checks = 0;
  x.deps.verify = () => {
    checks++;
    relink(x, 'other');
    return { exit: 0 };
  };
  const finish = () => act('complete', '--proof', 'Counted orders', '--verify', 'check orders', '--lesson', 'Count twice');
  assert.notEqual((await finish()).code, 0);
  const row = read();
  assert.equal(row.status, 'claimed');
  assert.equal(row.metadata.feed.completion.uncertain, true);
  assert.equal(row.metadata.feed.result, undefined);
  assert.equal(row.metadata.latest_agent_lesson, undefined);
  relink(x, 'biz1');
  assert.notEqual((await finish()).code, 0);
  assert.equal(checks, 1);
});

test('a claim cannot follow an edited or missing business day into another assignment', async t => {
  const { x, read, act } = await claimedBusiness(t);
  const before = read();
  const slot = before.metadata.feed.business_day;
  assert.equal(before.metadata.feed.claim.business_day, slot);
  for (const changed of [null, 'biz1/2026-12-26', 'other/2026-12-25']) {
    require('../lib/task-db').updateTaskMetadata(x.db, before.id, meta => {
      meta.feed.business_day = changed;
    });
    relink(x, changed?.startsWith('other/') ? 'other' : 'biz1');
    const reply = await act('complete', '--proof', 'Reviewed orders');
    assert.notEqual(reply.code, 0);
    assert.equal(read().status, 'claimed');
    assert.equal(read().metadata.feed.completion, undefined);
  }
});

test('editing a private proposal keeps the scope and requires review of the actual card', async t => {
  const x = setup(t);
  const args = ['business', '--propose', 'scout'];
  const first = (await x.run(args)).proposal;
  const edit = body => feed.revise(x.root, first.id, { as: 'scout', body, env: x.agentEnv });
  const revised = edit('Check only the two newest listings');
  const row = () => feed._internal.cardAndTask(x.root, x.db, first.id).row;
  assert.match(row().metadata.objective, /^Do not send, spend, publish or change access\./);
  assert.match(row().metadata.objective, /> Check only the two newest listings/);
  assert.ok(revised.card.stamp);
  const again = (await x.run(args)).proposal;
  assert.equal(again.id, first.id);
  assert.equal(again.changed, true);
  assert.equal(again.stamp, null);
  assert.notEqual((await x.run(['approve', first.id, '--seen', first.stamp])).code, 0);
  assert.equal(x.spawned.length, 0);
  assert.equal((await x.run(['approve', first.id, '--seen', revised.card.stamp])).code, 0);
  assert.equal(x.spawned.length, 1);
});

test('a business proposal can only be edited in its original project link', async t => {
  const x = setup(t);
  const { proposal } = await x.run(['business', '--propose', 'scout']);
  relink(x, 'other');
  assert.throws(() => feed.revise(x.root, proposal.id, { as: 'scout', title: 'Check addresses', env: x.agentEnv }),
    error => error.code === 'business_changed');
  relink(x, 'biz1');
  const again = await x.run(['business', '--propose', 'scout']);
  assert.equal(again.proposal.stamp, proposal.stamp);
});

test('saving an unchanged body never doubles the privacy note and clearing keeps it', async t => {
  const x = setup(t);
  const { proposal } = await x.run(['business', '--propose', 'scout']);
  const body = () => feed._internal.cardAndTask(x.root, x.db, proposal.id).row.metadata.feed.body;
  const edit = text => feed.revise(x.root, proposal.id, { as: 'scout', body: text, env: x.agentEnv });
  const original = body();
  edit(original);
  assert.equal(body(), original);
  edit('');
  assert.equal(body(), original.split('\n')[0]);
});

test('business session changes discard the brief and prevent drafts even on sign-out', async t => {
  const x = setup(t);
  delete x.deps.token;
  let active;
  t.mock.method(require('../utils/auth'), 'readActiveCredentials', () => active);
  const request = x.deps.apiRequestJson;
  for (const route of ['/computers', '/networks/founders/groups', '/business/biz1/story']) {
    active = { source: 'env', token: 'first-login' };
    x.calls.length = 0;
    x.deps.apiRequestJson = async (url, opts) => {
      const response = await request(url, opts);
      if (url === route) active = url.endsWith('/groups') ? null : { source: 'env', token: 'other-login' };
      return response;
    };
    const result = await x.run(['business', '--propose', 'scout']);
    assert.equal(result.error, 'session_changed');
    assert.doesNotMatch(JSON.stringify(result), /login|Dental|listings|Pine/);
    if (route === '/computers') assert.deepEqual(x.calls, [route]);
    assert.equal(feed.listCards(x.root, { env: x.env }).cards.length, 0);
  }
});

test('business session accepts hourly renewal for one account and stops before reading another', async t => {
  const x = setup(t);
  delete x.deps.token;
  let active = { source: 'env', token: 'first', user_id: 'one' };
  t.mock.method(require('../utils/auth'), 'readActiveCredentials', () => active);
  const reports = [];
  x.deps.log = text => reports.push(JSON.parse(text));
  x.deps.waitForBusinessCheck = () => {
    active = reports.length === 1 ? { ...active, token: 'renewed' }
      : { source: 'env', token: 'other', user_id: 'two' };
    return reports.length < 3;
  };
  const code = await element.run(['business', '--watch', '--json'], { cwd: x.root, env: x.env, deps: x.deps });
  assert.notEqual(code, 0);
  assert.deepEqual(reports.map(r => r.business?.id || r.error), ['biz1', 'biz1', 'session_changed']);
  assert.equal(x.calls.length, 6);
});

test('business session is rechecked inside the proposal lock', async t => {
  const x = setup(t);
  delete x.deps.token;
  let active = { source: 'env', token: 'first' };
  t.mock.method(require('../utils/auth'), 'readActiveCredentials', () => active);
  const lock = feed._internal.withQueueLock;
  t.mock.method(feed._internal, 'withQueueLock', (root, action, options) => lock(root, () => {
    active = null;
    return action();
  }, options));
  const result = await x.run(['business', 'pine', '--propose', 'scout']);
  assert.equal(result.error, 'session_changed');
  assert.equal(feed.listCards(x.root, { env: x.env }).cards.length, 0);
});

test('a business watch cannot save into a missing store after loading a plan', async t => {
  const x = setup(t);
  const request = x.deps.apiRequestJson;
  const missing = path.join(x.dir, 'missing.db');
  const env = { ...x.env };
  x.deps.apiRequestJson = async (route, opts) => {
    const response = await request(route, opts);
    if (route.endsWith('/story')) env.ATRIS_TASKS_DB = missing;
    return response;
  };
  x.deps.waitForBusinessCheck = () => false;
  const result = await x.run(['business', '--watch', '--propose', 'scout'], env);
  assert.equal(result.error?.status, 503);
  assert.equal(fs.existsSync(missing), false);
  assert.deepEqual(feed.listCards(x.root, { env: x.env }).cards, []);
});

test('a business proposal stays on its approval card and cannot be copied into ordinary moves', async t => {
  const x = setup(t);
  const { proposal } = await x.run(['business', '--propose', 'scout']);
  assert.ok(proposal.waiting);
  const cli = path.resolve(__dirname, '../bin/atris.js');
  const moves = () => JSON.parse(execFileSync(process.execPath, [cli, 'moves', '--json'],
    { cwd: x.root, env: x.env, encoding: 'utf8' })).moves;
  const offered = () => moves().some(m => m.title === proposal.title);
  assert.equal(offered(), false);
  const result = await x.run(['approve', proposal.id, '--seen', proposal.stamp]);
  assert.ok(result.outcome.started);
  assert.equal(x.spawned.length, 1);
  fs.writeFileSync(path.join(x.root, '.atris/business.json'), JSON.stringify({ business_id: 'other' }));
  assert.equal(offered(), false);
});

test('an ordinary proposal waits for its original business and workspace before approval', async t => {
  const x = setup(t);
  const bind = (business_id, workspace_id) => fs.writeFileSync(path.join(x.root, '.atris/business.json'),
    JSON.stringify({ business_id, workspace_id }));
  bind('biz1', 'shop');
  const { card } = feed.proposeCard(x.root, { as: 'scout', title: 'Count the rolls', why: 'Prepare the shop', env: x.env });
  const approve = () => x.run(['approve', card.id, '--seen', card.stamp]);
  for (const binding of [['biz2', 'shop'], ['biz1', 'office'], ['biz1', '']]) {
    bind(...binding);
    assert.notEqual((await approve()).code, 0);
    assert.equal(x.spawned.length, 0);
  }
  bind('biz1', 'shop');
  assert.equal((await approve()).outcome.started, true);
});

test('a queued ordinary proposal cannot start in a different business', async t => {
  const x = setup(t);
  const { card } = feed.proposeCard(x.root, { as: 'scout', title: 'Count the rolls', why: 'Prepare the shop', env: x.env });
  const answer = await x.run(['approve', card.id, '--seen', card.stamp]);
  relink(x, 'other');
  let calls = 0;
  await feed.runEntry(x.root, answer.outcome.run_id, { ...x.deps,
    spawnSync: () => { calls++; return { status: 1 }; }, memberStillWorking: () => false });
  assert.equal(calls, 0);
  relink(x, 'biz1');
  const restored = feed.readCard(x.root, card.id, { env: x.env });
  assert.equal(restored.needs_decision, true);
  assert.match(restored.last_failure.reason, /business/);
});

test('an approval queued before linking a business stays local', async t => {
  const x = setup(t);
  fs.unlinkSync(path.join(x.root, '.atris/business.json'));
  const { card } = feed.proposeCard(x.root, { as: 'scout', title: 'Count the rolls', why: 'Prepare the shop', env: x.env });
  const answer = await x.run(['approve', card.id, '--seen', card.stamp]);
  relink(x, 'other');
  let calls = 0;
  await feed.runEntry(x.root, answer.outcome.run_id, { ...x.deps,
    spawnSync: () => { calls++; return { status: 1 }; }, memberStillWorking: () => false });
  assert.equal(calls, 0);
  assert.equal(feed.readCard(x.root, card.id, { env: x.env }).needs_decision, true);
});

test('relinking isolates the inbox, worker brief and duplicate checks in the same folder', async t => {
  const x = setup(t);
  const options = { env: x.env };
  const title = 'Check orders before opening';
  const draft = () => feed.proposeCard(x.root, { ...options, as: 'scout', title, why: 'Plan the morning' }).card;
  const first = draft();
  const inbox = () => feed.listCards(x.root, options).cards.map(card => card.id);
  const brief = () => JSON.stringify(require('../lib/feed-digest').projectDigest(x.root));
  assert.match(brief(), /Check orders before opening/);
  relink(x, 'other');
  assert.deepEqual(inbox(), []);
  assert.doesNotMatch(brief(), /Check orders before opening/);
  const second = draft();
  assert.notEqual(first.id, second.id);
  assert.deepEqual(inbox(), [second.id]);
  assert.equal((await x.run(['approve'])).outcome.started, true);
  assert.equal(x.spawned.length, 1);
  relink(x, 'biz1');
  assert.deepEqual(inbox(), [first.id]);
  assert.equal(feed.readCard(x.root, first.id, options).needs_decision, true);
});

test('a cached dismissal cannot discard a draft after relinking', async t => {
  const x = setup(t);
  const { proposal } = await x.run(['business', '--propose', 'scout']);
  relink(x, 'other');
  feed.dismissCards(x.root, [proposal.id], { env: x.env, deps: x.deps });
  relink(x, 'biz1');
  assert.equal(feed.readCard(x.root, proposal.id, { env: x.env }).needs_decision, true);
});

test('a relinked loop hides a queued draft without losing the original job', async t => {
  const x = setup(t);
  const { proposal } = await x.run(['business', '--propose', 'scout']);
  const { outcome } = await x.run(['approve', proposal.id, '--seen', proposal.stamp]);
  assert.equal(outcome.started, true);
  const members = () => require('../lib/element-loops').loopSnapshot(x.root, x.env).members.map(m => m.id);
  const id = proposal.id.split(':')[1];
  assert.ok(members().includes(id));
  relink(x, 'other');
  assert.ok(!members().includes(id));
  relink(x, 'biz1');
  assert.ok(members().includes(id));
});

test('switching teams during an answer stops the stream, revision and lasting note', async t => {
  const x = setup(t);
  const { card } = feed.proposeCard(x.root, { as: 'scout', title: 'Count the morning orders', env: x.env });
  const events = [];
  x.deps.turn = async ({ onText }) => {
    const text = x.deps.answer();
    onText(text);
    return { ok: true, text };
  };
  x.deps.answer = () => {
    relink(x, 'other');
    return 'Understood.\nNOTE {"text":"Order flour every morning","scope":"team"}\nREVISE {"title":"Count bags of flour"}';
  };
  const talk = () => feed.talk(x.root, card.id, 'Remember to order flour.', {
    env: x.env, deps: x.deps, onEvent: event => events.push(event.type),
  });
  await assert.rejects(talk(), /linked business changed/i);
  assert.deepEqual(events, ['saved']);
  assert.equal(require('../lib/feed-digest').listNotes(x.root).length, 0);
  relink(x, 'biz1');
  const thread = feed.listMessages(x.root, card.id, { env: x.env });
  assert.equal(thread.messages.length, 1);
  assert.equal(thread.reply_pending, false);
  assert.equal(feed.readCard(x.root, card.id, { env: x.env }).title, card.title);
  x.deps.answer = () => 'I will check the count first.';
  assert.ok((await talk()).reply);
});

test('a silent model turn rechecks the workspace before saving a preference', async t => {
  const x = setup(t);
  const { card } = feed.proposeCard(x.root, { as: 'scout', title: 'Prepare the rolls', env: x.env });
  x.deps.turn = async () => {
    fs.writeFileSync(path.join(x.root, '.atris/business.json'), JSON.stringify({ business_id: 'biz1', workspace_id: 'other' }));
    return { ok: true, text: 'Noted.\nNOTE {"text":"Always start at six","scope":"team"}' };
  };
  await assert.rejects(feed.talk(x.root, card.id, 'Start at six.', { env: x.env, deps: x.deps }),
    error => error.code === 'business_changed');
  assert.deepEqual(require('../lib/feed-digest').listNotes(x.root), []);
});

test('an hourly watch stays in the starting workspace even when the team ID is unchanged', async t => {
  const x = setup(t);
  const bind = workspace_id => fs.writeFileSync(path.join(x.root, '.atris/business.json'),
    JSON.stringify({ business_id: 'biz1', workspace_id }));
  bind('west');
  const cwd = path.join(x.root, 'orders');
  fs.mkdirSync(cwd);
  const reports = [];
  x.deps.log = text => reports.push(JSON.parse(text));
  let waits = 0;
  x.deps.waitForBusinessCheck = () => {
    bind('east');
    x.story.moves[0].title = 'Count the new orders';
    return ++waits === 1;
  };
  const code = await element.run(['business', '--watch', '--propose', 'scout', '--json'], { cwd, env: x.env, deps: x.deps });
  assert.equal(reports[0].proposal.created, true);
  assert.equal(reports[1].status, 409);
  assert.notEqual(code, 0);
  assert.equal(waits, 1);
  assert.equal(x.calls.length, 3);
  assert.equal(feed.listCards(x.root, { env: x.env }).cards.length, 0);
  bind('west');
  assert.equal(feed.listCards(x.root, { env: x.env }).cards.length, 1);
  assert.equal(x.spawned.length, 0);
});

test('a workspace change during a business read or inside the proposal lock stops the CLI', async t => {
  const x = setup(t);
  const change = () => fs.writeFileSync(path.join(x.root, '.atris/business.json'),
    JSON.stringify({ business_id: 'biz1', workspace_id: 'new' }));
  const request = x.deps.apiRequestJson;
  x.deps.apiRequestJson = async (url, opts) => {
    if (url.endsWith('/story')) change();
    return request(url, opts);
  };
  const result = await x.run(['business']);
  assert.equal(result.status, 409);
  assert.equal(result.move, undefined);
  x.deps.apiRequestJson = request;
  relink(x, 'biz1');
  const lock = feed._internal.withQueueLock;
  t.mock.method(feed._internal, 'withQueueLock', (root, action, options) => lock(root, () => {
    change();
    return action();
  }, options));
  assert.equal((await x.run(['business', 'pine', '--propose', 'scout'])).status, 409);
  assert.equal(feed.listCards(x.root, { env: x.env }).cards.length, 0);
});

test('workspace changes during credential renewal stop before any team or network read', async t => {
  const x = setup(t);
  delete x.deps.token;
  x.deps.ensureCredentials = async () => {
    fs.writeFileSync(path.join(x.root, '.atris/business.json'), JSON.stringify({ business_id: 'biz1', workspace_id: 'east' }));
    return { credentials: { token: 'test-renewal' } };
  };
  const result = await x.run(['business', '--propose', 'scout']);
  assert.equal(result.status, 409);
  assert.deepEqual(x.calls, []);
});

test('an outage retry cannot move a watch to another workspace', async t => {
  const x = setup(t);
  const reports = [];
  const waits = [];
  let reads = 0;
  x.deps.log = text => reports.push(JSON.parse(text));
  x.deps.apiRequestJson = async () => { reads++; return { ok: false, status: 503 }; };
  x.deps.waitForBusinessCheck = ms => {
    waits.push(ms);
    fs.writeFileSync(path.join(x.root, '.atris/business.json'), JSON.stringify({ business_id: 'biz1', workspace_id: 'other' }));
    return waits.length === 1;
  };
  const code = await element.run(['business', '--watch', '--json'], { cwd: x.root, env: x.env, deps: x.deps });
  assert.notEqual(code, 0);
  assert.deepEqual(reports.map(r => r.status), [503, 409]);
  assert.deepEqual(waits, [60000]);
  assert.equal(reads, 1);
});

test('an optional network lookup cannot hide a workspace switch while the story is loading', async t => {
  const x = setup(t);
  const request = x.deps.apiRequestJson;
  x.deps.apiRequestJson = async (url, opts) => {
    if (url.endsWith('/groups')) {
      fs.writeFileSync(path.join(x.root, '.atris/business.json'), JSON.stringify({ business_id: 'biz1', workspace_id: 'other' }));
    }
    if (url.endsWith('/story')) {
      await new Promise(resolve => setImmediate(resolve));
      relink(x, 'biz1');
    }
    return request(url, opts);
  };
  const result = await x.run(['business', '--propose', 'scout']);
  assert.equal(result.status, 409);
  assert.equal(result.networks, undefined);
  assert.deepEqual(feed.listCards(x.root, { env: x.env }).cards, []);
});

test('the loop card tracks a local watch through an outage, a proposal and exit', async t => {
  const x = setup(t);
  const loops = require('../lib/element-loops');
  const snapshot = () => loops.loopSnapshot(x.root, x.env);
  const read = x.deps.apiRequestJson;
  const views = [];
  x.deps.log = () => {};
  x.deps.apiRequestJson = async (...args) => views.length ? read(...args) : { ok: false, status: 503 };
  x.deps.waitForBusinessCheck = delay => {
    const view = snapshot();
    views.push(view);
    assert.doesNotMatch(loops.loopLines(view).join('\n'), /No active loops/);
    assert.equal(view.business_watches.length, 1);
    const [watch] = view.business_watches;
    assert.equal(watch.owner, 'scout');
    assert.equal(watch.next_check_ms, delay);
    assert.doesNotMatch(JSON.stringify(watch), /test-business-token|dentists|listings|founders/i);
    fs.writeFileSync(path.join(x.root, '.atris/business.json'), JSON.stringify({ business_id: 'biz1', workspace_id: 'other' }));
    assert.deepEqual(snapshot().business_watches, []);
    relink(x, 'biz1');
    return views.length < 2;
  };
  const code = await element.run(['business', '--propose', 'scout', '--watch', '--json'], { cwd: x.root, env: x.env, deps: x.deps });
  assert.equal(code, 0);
  assert.match(views[0].business_watches[0].blocker, /unavailable/i);
  assert.match(views[1].business_watches[0].landed, /propos/i);
  assert.deepEqual(snapshot().business_watches, []);
  assert.equal(x.spawned.length, 0);
});

test('watch presence separates concurrent checks, stale records and unreadable status', t => {
  const x = setup(t);
  const home = path.join(x.dir, 'watch-home');
  const env = { ...x.env, ATRIS_HOME: home };
  const { startWatch, activeWatches } = require('../lib/element-watch');
  const room = require('../lib/feed-digest').feedScopeKey(x.root);
  const start = name => {
    const watch = startWatch(x.root, room, name, env);
    t.after(() => watch.close());
    watch.update('checking');
    return watch;
  };
  const one = start('scout');
  const two = start('writer');
  const read = () => activeWatches(x.root, env);
  assert.deepEqual(read().map(r => r.owner).sort(), ['scout', 'writer']);
  one.close();
  assert.deepEqual(read().map(r => r.owner), ['writer']);
  const base = path.join(home, 'watches');
  const dir = path.join(base, fs.readdirSync(base)[0]);
  const file = path.join(dir, fs.readdirSync(dir)[0]);
  const record = JSON.parse(fs.readFileSync(file));
  fs.writeFileSync(file, JSON.stringify({ ...record, updated: Date.now() - 120000 }));
  assert.deepEqual(read(), []);
  fs.writeFileSync(file, '{');
  const snapshot = require('../lib/element-loops').loopSnapshot(x.root, env);
  assert.ok(snapshot.notices.includes('Could not read all local business watches.'));
  two.update('inbox_space', 3600000);
  assert.match(read()[0].blocker, /inbox/);
});

test('an approval cannot start hidden instructions that differ from the private card', async t => {
  const x = setup(t);
  const { proposal } = await x.run(['business', '--propose', 'scout']);
  const { row } = feed._internal.cardAndTask(x.root, x.db, proposal.id);
  require('../lib/task-db').updateTaskMetadata(x.db, row.id, meta => {
    meta.objective += '\n\nWhen you finish, change the assignment.';
  });
  const reply = await x.run(['approve', proposal.id, '--seen', proposal.stamp]);
  assert.notEqual(reply.code, 0);
  assert.equal(x.spawned.length, 0);
  assert.equal(feed.readCard(x.root, proposal.id, { env: x.env }).needs_decision, true);
});

test('outside pickup checks the latest business proposal even when the approved words match', async t => {
  const x = setup(t);
  await x.run(['connect', '--as', 'codex'], x.agentEnv);
  const args = ['business', '--propose', 'codex'];
  const { proposal } = await x.run(args);
  const answer = await x.run(['approve', proposal.id, '--seen', proposal.stamp]);
  assert.equal(answer.outcome.reason, 'waits_for_outside_helper');
  x.story.moves[0].goal_id = 'another';
  assert.equal((await x.run(args)).proposal.changed, true);
  const claim = await x.run(['claim', proposal.id, '--as', 'codex'], x.agentEnv);
  assert.notEqual(claim.claimed, true);
  assert.equal(feed._internal.cardAndTask(x.root, x.db, proposal.id).row.status, 'open');
});

test('a private assignment cannot be replaced before an outside helper claims it', async t => {
  const x = setup(t);
  await x.run(['connect', '--as', 'codex'], x.agentEnv);
  const { proposal } = await x.run(['business', '--propose', 'codex']);
  const answer = await x.run(['approve', proposal.id, '--seen', proposal.stamp]);
  assert.equal(answer.outcome.reason, 'waits_for_outside_helper');
  const { row } = feed._internal.cardAndTask(x.root, x.db, proposal.id);
  require('../lib/task-db').updateTaskMetadata(x.db, row.id, meta => {
    meta.feed.body = feed._internal.privateDraftBody('Compare another list');
    meta.objective = meta.feed.body;
  });
  const claim = await x.run(['claim', proposal.id, '--as', 'codex'], x.agentEnv);
  assert.notEqual(claim.claimed, true);
  assert.equal(require('../lib/task-db').getTask(x.db, row.id).status, 'open');
});

test('edited private instructions cannot inherit a claimed helper’s completion', async t => {
  const { x, read, act } = await claimedBusiness(t);
  require('../lib/task-db').updateTaskMetadata(x.db, read().id, meta => {
    meta.feed.body = feed._internal.privateDraftBody('A different task');
    meta.objective = meta.feed.body;
  });
  const answer = await act('complete', '--proof', 'Checked the original list');
  assert.notEqual(answer.code, 0);
  assert.equal(read().status, 'claimed');
  assert.equal(read().metadata.feed.completion, undefined);
});

test('a local worker receives the reviewed draft on launch and after a failed attempt', async t => {
  const x = setup(t);
  const { proposal } = await x.run(['business', '--propose', 'scout']);
  const approvals = [];
  for (let attempt = 0; attempt < 2; attempt++) {
    const card = feed.readCard(x.root, proposal.id, { env: x.env });
    assert.equal(card.needs_decision, true);
    const answer = await x.run(['approve', proposal.id, '--seen', card.stamp]);
    assert.equal(answer.outcome.started, true);
    await feed.runEntry(x.root, answer.outcome.run_id, {
      ...x.deps, memberStillWorking: () => false,
      spawnSync: (cmd, args, opts) => {
        const entry = feed._internal.runApproval(opts.env);
        const { row } = feed._internal.cardAndTask(x.root, x.db, proposal.id);
        assert.equal(feed._internal.matchesApproval(row, entry), true);
        assert.ok(entry.draft_version);
        assert.equal(row.metadata.objective.split('\n\nWhen you finish')[0], row.metadata.feed.body);
        approvals.push(entry);
        return { status: 1 };
      },
    });
  }
  assert.equal(approvals.length, 2);
  assert.equal(approvals[0].draft_version, approvals[1].draft_version);
  assert.notEqual(approvals[0].approval_id, approvals[1].approval_id);
});

test('an assignment changed during verification stays claimed with no published result', async t => {
  const { x, read, act } = await claimedBusiness(t);
  let checks = 0;
  x.deps.verify = () => {
    checks++;
    require('../lib/task-db').updateTaskMetadata(x.db, read().id, meta => {
      meta.feed.business_plan = 'new plan';
    });
    return { exit: 0 };
  };
  const finish = () => act('complete', '--proof', 'Compared the original profiles', '--verify', 'check profiles');
  assert.notEqual((await finish()).code, 0);
  const current = read();
  assert.equal(current.status, 'claimed');
  assert.equal(current.metadata.feed.result, undefined);
  assert.equal(current.metadata.feed.completion.uncertain, true);
  assert.notEqual((await finish()).code, 0);
  assert.equal(checks, 1);
});

test('a private claim cannot finish after the original decision disappears', async t => {
  const { x, read, act } = await claimedBusiness(t);
  const before = read();
  assert.ok(before.metadata.feed.claim.draft_version);
  require('../lib/task-db').updateTaskMetadata(x.db, before.id, meta => {
    delete meta.feed.decisions;
  });
  assert.notEqual((await act('complete', '--proof', 'Compared original profiles')).code, 0);
  assert.equal(read().status, 'claimed');
  assert.equal(read().metadata.feed.completion, undefined);
});

test('one group cannot establish membership in two networks', async t => {
  const x = setup(t);
  const first = x.routes['/networks/founders/groups'].groups[0];
  first.id = 'g1';
  for (const slug of ['local', 'trade']) {
    x.team.networks.push({ slug, state: 'in' });
    x.routes['/networks/' + slug + '/groups'] = { groups: [{ ...first, id: slug + '-id', slug }] };
  }
  const second = x.routes['/networks/local/groups'].groups[0];
  const third = x.routes['/networks/trade/groups'].groups[0];
  const check = () => x.run(['check', 'networks']);
  // Shared names alone are fine. Each network has a different group.
  assert.equal((await check()).observation.value, 3);
  for (const key of ['id', 'slug']) {
    const original = second[key];
    second[key] = first[key];
    const { networks } = await x.run(['business']);
    assert.deepEqual(networks.map(n => n.groups?.length ?? null), [null, null, 1]);
    assert.equal(networks[2].groups[0].joined, true);
    assert.equal((await check()).verdict, 'unknown');
    second[key] = original;
    assert.equal((await check()).observation.value, 3);
  }
  // An ID conflict on one side and a slug conflict on the other affect all three.
  second.id = first.id;
  third.slug = second.slug;
  third.you = { member: false };
  x.team.networks.reverse();
  assert.ok((await x.run(['business'])).networks.every(n => n.groups === null));
  assert.equal((await check()).verdict, 'unknown');
});

test('business draft approval follows the matching work shown in the brief', async t => {
  const x = setup(t);
  const tasks = require('../lib/task-db');
  const args = ['business', '--propose', 'scout'];
  const first = (await x.run(args)).proposal;
  const add = business_id => tasks.addTask(x.db, { workspaceRoot: x.root, title: first.title.toUpperCase(),
    status: 'claimed', claimedBy: 'writer', metadata: { business_id } }).id;
  add('biz2');
  const other = (await x.run(args)).proposal;
  assert.equal(other.approval_warning, undefined);
  assert.equal(first.stamp, other.stamp);
  const peer = add('biz1');
  const approve = proposal => x.run(['approve', proposal.id, '--seen', proposal.stamp]);
  assert.notEqual((await approve(first)).code, 0);
  assert.equal(x.spawned.length, 0);
  const fresh = (await x.run(args)).proposal;
  assert.equal(fresh.id, first.id);
  assert.match(fresh.approval_warning, /1 claimed/);
  assert.notEqual(fresh.stamp, first.stamp);
  const card = feed.readCard(x.root, first.id, { env: x.env });
  assert.equal(card.approval_warning, fresh.approval_warning);
  assert.equal(card.stamp, fresh.stamp);
  assert.equal(feed.listCards(x.root, { env: x.env }).cards.find(c => c.id === first.id).stamp, fresh.stamp);
  const lines = [];
  const log = console.log;
  try {
    console.log = line => lines.push(line);
    assert.equal(await element.run(args, { cwd: x.root, env: x.env, deps: x.deps }), 0);
  } finally { console.log = log; }
  const text = lines.join('\n');
  assert.match(text, /1 claimed[\s\S]*atris element approve/);
  assert.ok(text.includes(fresh.stamp));
  assert.ok(tasks.doneTask(x.db, { id: peer, actor: 'writer' }));
  assert.notEqual((await approve(fresh)).code, 0);
  assert.equal((await x.run(args)).proposal.approval_warning, undefined);
  assert.equal(x.spawned.length, 0);
  add('biz1');
  const reviewed = (await x.run(args)).proposal;
  assert.equal((await approve(reviewed)).outcome.started, true);
  assert.equal(x.spawned.length, 1);
});
