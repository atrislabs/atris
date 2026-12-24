'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { makeLoop, parseProposals, proposalPrompt } = require('../lib/campaign-loop');
const { createMemoryStore, getCampaign } = require('../lib/campaign-store');

function campaign(budget = 10) {
  const store = createMemoryStore({ origin: 'laptop' });
  store.append({ campaign_id: 'cmp-loop', type: 'campaign_started', actor: 'mission-lead', data: { title: 'Loop', judge: 'npm test', budget, owner: 'mission-lead', seats: ['builder', 'validator'] } });
  return store;
}

// Missions simulated straight into the store: start holds the reserve, run
// records one costed tick and ends the mission the way the real hooks do.
function fakeCli(store, { cost = 0.25, failStart = () => false, neverRuns = null, stopsShort = false } = {}) {
  const calls = [];
  return {
    calls,
    cli: async (args) => {
      calls.push(args.slice(0, 2).join(' '));
      const id = args.includes('--mission-id') ? args[args.indexOf('--mission-id') + 1] : args[2];
      if (args[1] === 'start') {
        if (failStart(id)) return { code: 2, out: '', err: 'mission start refused: campaign tank is empty' };
        const owner = args[args.indexOf('--owner') + 1];
        store.append({ campaign_id: 'cmp-loop', type: 'mission_started', actor: owner, data: { mission_id: id, member: owner } });
        store.append({ campaign_id: 'cmp-loop', type: 'budget_reserved', actor: owner, data: { mission_id: id, amount_usd: Number(args[args.indexOf('--reserve') + 1]) } });
        return { code: 0, out: '{}', err: '' };
      }
      if (args[1] === 'run' && neverRuns) return { code: 1, out: '', err: neverRuns };
      if (args[1] === 'run' && stopsShort) {
        store.append({ campaign_id: 'cmp-loop', type: 'step', actor: 'builder', data: { mission_id: id, cost_usd: cost } });
        return { code: 0, out: '', err: 'stopped: tick cap reached' };
      }
      if (args[1] === 'stop' && stopsShort) {
        store.append({ campaign_id: 'cmp-loop', type: 'mission_ended', actor: 'builder', data: { mission_id: id, outcome: 'failed', cost_usd: cost } });
        return { code: 0, out: '', err: '' };
      }
      if (args[1] === 'run') {
        store.append({ campaign_id: 'cmp-loop', type: 'step', actor: 'builder', data: { mission_id: id, cost_usd: cost } });
        store.append({ campaign_id: 'cmp-loop', type: 'mission_ended', actor: 'builder', data: { mission_id: id, outcome: 'kept', cost_usd: cost } });
        return { code: 0, out: '', err: '' };
      }
      return { code: 0, out: '', err: '' };
    },
  };
}

const proposals = (n) => JSON.stringify(Array.from({ length: n }, (_, i) => ({ objective: `Fix part ${i + 1}`, member: i % 2 ? 'validator' : 'builder', verify: `node --test test/p${i + 1}.test.js`, estimate_usd: 1 })));

test('the loop proposes, runs missions at once, judges, and stops when the judge passes', async () => {
  const store = campaign(10);
  const { cli, calls } = fakeCli(store);
  const readings = [{ passed: false, summary: '1 of 3' }, { passed: true, summary: '3 of 3' }, { passed: true, summary: '3 of 3' }];
  const asks = [];
  const loop = makeLoop('/x', { parallel: 2 }, {
    store, cli, log: () => {}, skipReconcile: true,
    judge: () => readings.shift(),
    ask: async (root, view, prompt) => { asks.push(prompt); return { ok: true, engine: 'claude', text: `Here you go:\n${proposals(2)}` }; },
  });
  const result = await loop.run('cmp-loop', 20);
  assert.equal(result.reason, 'finished');
  const view = getCampaign(store, 'cmp-loop');
  assert.equal(view.state, 'done');
  assert.equal(view.stop_reason, 'judge_passed');
  const work = view.missions.filter((m) => !m.id.startsWith('plan-'));
  assert.equal(work.length, 2, JSON.stringify(view.missions));
  assert.ok(work.every((m) => m.status === 'ended' && m.outcome === 'kept'));
  assert.deepEqual(work.map((m) => m.member).sort(), ['builder', 'validator']);
  assert.equal(view.budget.spent, 0.5);
  assert.equal(view.budget.reserved, 0);
  assert.deepEqual(calls.slice().sort(), ['mission run', 'mission run', 'mission start', 'mission start']);
  assert.equal(asks.length, 1);
  assert.match(asks[0], /Judge \(the campaign is done when this command exits 0\): npm test/);
});

test('the loop does not stop on a lucky pass: it keeps working until a pass repeats', async () => {
  const store = campaign(10);
  const { cli } = fakeCli(store);
  const readings = [
    { passed: false, summary: '1 of 3' },
    { passed: true, summary: '3 of 3' }, { passed: false, summary: '2 of 3' },
    { passed: true, summary: '3 of 3' }, { passed: true, summary: '3 of 3' },
  ];
  let judged = 0;
  const loop = makeLoop('/x', { parallel: 1 }, {
    store, cli, log: () => {}, skipReconcile: true,
    judge: () => { judged += 1; return readings.shift(); },
    ask: async () => ({ ok: true, engine: 'claude', text: JSON.stringify([{ objective: `Fix part ${judged}`, member: 'builder', estimate_usd: 1 }]) }),
  });
  const result = await loop.run('cmp-loop', 20);
  assert.equal(result.reason, 'finished');
  assert.equal(judged, 5);
  const view = getCampaign(store, 'cmp-loop');
  assert.equal(view.stop_reason, 'judge_passed');
  assert.equal(view.judge_runs, 3, 'one recorded reading per check, the lucky one recorded as a fail');
  assert.ok(view.missions.filter((m) => !m.id.startsWith('plan-')).length >= 2, 'work went on after the lucky pass');
});

test('a standing campaign reads its judge once per check', async () => {
  const store = createMemoryStore({ origin: 'laptop' });
  store.append({ campaign_id: 'cmp-loop', type: 'campaign_started', actor: 'mission-lead', data: { title: 'Loop', judge: 'npm test', budget: 10, owner: 'mission-lead', standing: true } });
  let judged = 0;
  const loop = makeLoop('/x', {}, {
    store, cli: async () => ({ code: 0 }), log: () => {}, skipReconcile: true,
    judge: () => { judged += 1; return { passed: true, summary: 'healthy' }; },
    ask: async () => ({ ok: true, text: '[]' }),
  });
  await loop.run('cmp-loop', 1);
  assert.equal(judged, 1);
  assert.match((await loop.run('cmp-loop', 9)).reason, /healthy, nothing to plan/, 'an empty plan waits instead of asking again at once');
});

test('the loop stops for money, for asks, and when nothing usable is proposed', async () => {
  const broke = campaign(0.4);
  const loopBroke = makeLoop('/x', { parallel: 1 }, {
    store: broke, cli: fakeCli(broke, { cost: 0.5 }).cli, log: () => {}, skipReconcile: true,
    judge: () => ({ passed: false, summary: 'not yet' }),
    ask: async () => ({ ok: true, text: JSON.stringify([{ objective: 'Spend it', member: 'builder', estimate_usd: 0.1 }]) }),
  });
  assert.equal((await loopBroke.run('cmp-loop', 20)).reason, 'budget spent');

  const asking = campaign(10);
  asking.append({ campaign_id: 'cmp-loop', type: 'mission_proposed', actor: 'builder', data: { mission_id: 'm-email', member: 'builder', objective: 'Email the customer' } });
  asking.append({ campaign_id: 'cmp-loop', type: 'mission_claimed', actor: 'builder', data: { mission_id: 'm-email', claim_key: 'email the customer' } });
  asking.append({ campaign_id: 'cmp-loop', type: 'ask_opened', actor: 'builder', data: { ask_id: 'a1', question: 'Email the customer?', mission_id: 'm-email' } });
  const sent = [];
  const loopAsk = makeLoop('/x', {}, { store: asking, cli: async (args) => { sent.push(args[2]); return { code: 0 }; }, log: () => {}, skipReconcile: true, judge: () => ({ passed: false }), ask: async () => ({ ok: true, text: '[]' }) });
  assert.equal((await loopAsk.run('cmp-loop')).reason, 'needs you: 1 open ask');
  for (const [type, data] of [['mission_proposed', { objective: 'Write docs' }], ['mission_claimed', { claim_key: 'docs' }]]) asking.append({ campaign_id: 'cmp-loop', type, actor: 'builder', data: { mission_id: 'm-docs', ...data } });
  for (let i = 0; i < 2; i++) await loopAsk.step('cmp-loop');
  assert.deepEqual(getCampaign(asking, 'cmp-loop').missions.map((m) => m.status), ['claimed', 'ended'], 'a held mission stays put while other work runs');
  asking.append({ campaign_id: 'cmp-loop', type: 'ask_answered', actor: 'human:keshav', data: { ask_id: 'a1', answer: 'no, wait until Friday' } });
  for (let i = 0; i < 2; i++) await loopAsk.step('cmp-loop');
  assert.ok(sent.some((objective) => /^Email the customer .*answered "no, wait until Friday"/.test(objective)), 'the mission is told the answer');
  assert.match(require('../lib/campaign-feed').wordsForPlanning(asking, 'cmp-loop'), /Email the customer\? Answer: no, wait until Friday/);

  const empty = campaign(10);
  const loopEmpty = makeLoop('/x', {}, { store: empty, cli: async () => ({ code: 0 }), log: () => {}, skipReconcile: true, judge: () => ({ passed: false, summary: 'no' }), ask: async () => ({ ok: true, text: 'I am not sure.' }) });
  assert.match((await loopEmpty.run('cmp-loop')).reason, /^mission-lead proposed nothing usable; next check at /);
  const view = getCampaign(empty, 'cmp-loop');
  assert.deepEqual(view.missions, [], 'an empty plan is not recorded as failed work');
  assert.equal(view.next_move.action, 'wait');
});

test('a mission that cannot start is vetoed so the queue moves on', async () => {
  const store = campaign(10);
  const loop = makeLoop('/x', { parallel: 1 }, {
    store, cli: fakeCli(store, { failStart: () => true }).cli, log: () => {}, skipReconcile: true,
    judge: () => ({ passed: false, summary: 'no' }),
    ask: async () => ({ ok: true, text: proposals(1) }),
  });
  assert.equal((await loop.step('cmp-loop')).did, 'judge');
  assert.equal((await loop.step('cmp-loop')).did, 'propose');
  const result = await loop.step('cmp-loop');
  assert.equal(result.reason, 'no claimed mission could start');
  assert.equal(getCampaign(store, 'cmp-loop').missions.find((m) => m.id.startsWith('m-')).status, 'vetoed');
});

test('work the money cannot hold right now waits its turn instead of being dropped', async () => {
  const store = campaign(10);
  const loop = makeLoop('/x', { parallel: 3 }, { store, ...fakeCli(store), log: () => {}, skipReconcile: true, judge: () => ({ passed: false }), ask: async () => ({ ok: true, text: proposals(3).replaceAll('"estimate_usd":1', '"estimate_usd":4') }) });
  await loop.run('cmp-loop', 3);
  assert.deepEqual(getCampaign(store, 'cmp-loop').missions.map((m) => m.status), ['ended', 'ended', 'claimed']);
});

test('work a closed run left behind is picked up, and work a person paused is not', async () => {
  const store = campaign(10);
  const fs = require('node:fs');
  const root = fs.mkdtempSync(`${require('node:os').tmpdir()}/cmp-left-`);
  for (const [id, stop_reason] of [['m-cut', 'aborted-during-claude'], ['m-paused', 'not today']]) {
    for (const [type, data] of [['mission_proposed', { objective: id }], ['mission_started', { member: 'builder' }]]) store.append({ campaign_id: 'cmp-loop', type, actor: 'builder', data: { mission_id: id, ...data } });
    fs.mkdirSync(`${root}/.atris/state`, { recursive: true });
    fs.appendFileSync(`${root}/.atris/state/missions.jsonl`, `${JSON.stringify({ id, status: 'paused', stop_reason, runner: 'claude' })}\n`);
  }
  await makeLoop(root, {}, { store, ...fakeCli(store), log: () => {}, skipReconcile: true, judge: () => ({ passed: false }) }).step('cmp-loop');
  assert.deepEqual(getCampaign(store, 'cmp-loop').missions.map((m) => m.status), ['ended', 'running']);
});

test('a plan that repeats failed work tries it again, and one that repeats kept work waits', async () => {
  for (const [stopsShort, asked, statuses] of [[true, 2, ['ended', 'ended']], [false, 2, ['ended']]]) {
    const store = campaign(10);
    let asks = 0;
    const loop = makeLoop('/x', {}, { store, ...fakeCli(store, { stopsShort }), log: () => {}, skipReconcile: true, judge: () => ({ passed: false, summary: 'no' }), ask: async () => { asks += 1; return { ok: true, text: proposals(1) }; } });
    await loop.run('cmp-loop', 6);
    assert.deepEqual([asks, getCampaign(store, 'cmp-loop').missions.map((m) => m.status)], [asked, statuses]);
  }
});

test('a job that never ran ends as a fault with its reason, not as failed work', async () => {
  const store = campaign(10);
  const { cli, calls } = fakeCli(store, { neverRuns: 'error: engine codex not found on PATH' });
  const loop = makeLoop('/x', { parallel: 1 }, {
    store, cli, log: () => {}, skipReconcile: true,
    judge: () => ({ passed: false, summary: 'no' }),
    ask: async () => ({ ok: true, text: proposals(1) }),
  });
  await loop.step('cmp-loop');
  await loop.step('cmp-loop');
  await loop.step('cmp-loop');
  const m = getCampaign(store, 'cmp-loop').missions.find((x) => x.id.startsWith('m-'));
  assert.equal(m.status, 'ended');
  assert.equal(m.outcome, 'fault');
  assert.equal(m.reason, 'error: engine codex not found on PATH');
  assert.ok(calls.includes('mission stop'), 'the mission record is still closed');
});

for (const [passes, credited] of [[true, true], [false, undefined]]) {
  test(`a job that worked but stopped short is ${credited ? 'credited when the next check passes' : 'not credited when the next check fails'}`, async () => {
    const store = campaign(10);
    const { cli } = fakeCli(store, { stopsShort: true });
    let ran = false;
    const loop = makeLoop('/x', { parallel: 1 }, {
      store, cli: async (args) => { if (args[1] === 'run') ran = true; return cli(args); }, log: () => {}, skipReconcile: true,
      judge: () => (ran && passes ? { passed: true, summary: 'yes' } : { passed: false, summary: 'no' }),
      ask: async () => ({ ok: true, text: proposals(1) }),
    });
    for (let i = 0; i < 4; i++) await loop.step('cmp-loop');
    const m = getCampaign(store, 'cmp-loop').missions.find((x) => x.id.startsWith('m-'));
    assert.equal(m.outcome, 'failed', 'the mission keeps its own outcome');
    assert.equal(m.credited, credited);
  });
}

test('proposals are parsed strictly: unknown members fall back to the owner, verify defaults to the judge', () => {
  const view = { owner: 'mission-lead', seats: [{ member: 'builder' }], judge: 'npm test', budget: { available: 2 } };
  const parsed = parseProposals('```json\n[{"objective":"A","member":"ghost","estimate_usd":9},{"objective":"  "},{"objective":"B","member":"builder","verify":"true"}]\n```', view, 3);
  assert.deepEqual(parsed, [
    { objective: 'A', member: 'mission-lead', verify: 'npm test', estimate_usd: 2 },
    { objective: 'B', member: 'builder', verify: 'true', estimate_usd: null },
  ]);
  assert.deepEqual(parseProposals('no json here', view, 3), []);
  assert.match(proposalPrompt({ ...view, title: 'T', id: 'cmp-t', missions: [], last_judge: null, answer: { text: null }, bet: null, budget: { available: 2, total: 5 } }, 2), /at most 2 missions/);
});

test('every mission starts with an explicit time limit, so numbers in its objective are not read as one', async () => {
  for (const [options, wall] of [[{}, '2400'], [{ missionMinutes: 90 }, '5400']]) {
    const store = campaign(10);
    const starts = [];
    const { cli } = fakeCli(store);
    const loop = makeLoop('/x', { parallel: 1, ...options }, {
      store, log: () => {}, skipReconcile: true,
      cli: async (args) => {
        if (args[1] === 'start') starts.push(args);
        return cli(args);
      },
      judge: () => ({ passed: false, summary: 'not yet' }),
      ask: async () => ({ ok: true, text: JSON.stringify([{ objective: 'Split commands.test.js (437 tests, 475s)', member: 'builder', estimate_usd: 1 }]) }),
    });
    await loop.run('cmp-loop', 3);
    assert.ok(starts.length >= 1, 'a mission started');
    assert.equal(starts[0][starts[0].indexOf('--max-wall') + 1], wall);
  }
});

test('a mission run passes its live engine steps through to the campaign output', async () => {
  const store = campaign(10);
  const logs = [];
  const loop = makeLoop('/x', { parallel: 1 }, {
    store, log: (line) => logs.push(line), skipReconcile: true,
    judge: () => ({ passed: false, summary: '0 of 1' }),
    ask: async () => ({ ok: true, engine: 'claude', text: proposals(1) }),
    cli: async (args, extra = {}) => {
      const id = args.includes('--mission-id') ? args[args.indexOf('--mission-id') + 1] : args[2];
      if (args[1] === 'start') {
        store.append({ campaign_id: 'cmp-loop', type: 'mission_started', actor: 'builder', data: { mission_id: id, member: 'builder' } });
        return { code: 0, out: '{}', err: '' };
      }
      if (args[1] === 'run') {
        for (const line of ['builder does build: codex gpt-6.1-sol', '  builder 06:47  editing src/sort.js', '  builder 06:48  running: node --test', '[tick 1] status=ran']) extra.onLine?.(line);
        store.append({ campaign_id: 'cmp-loop', type: 'mission_ended', actor: 'builder', data: { mission_id: id, outcome: 'kept', cost_usd: 0 } });
      }
      return { code: 0, out: '', err: '' };
    },
  });
  await loop.step('cmp-loop');
  await loop.step('cmp-loop');
  await loop.step('cmp-loop');
  assert.ok(logs.includes('    builder 06:47  editing src/sort.js'), logs.join('\n'));
  assert.ok(logs.includes('    builder 06:48  running: node --test'));
  assert.ok(!logs.some((l) => l.includes('[tick 1]')), 'only engine steps pass through');
});

test('the command runner hands over lines from stderr too, where live engine steps are printed', async () => {
  const { runCli } = require('../lib/campaign-loop');
  const lines = [];
  const result = await runCli(['campaign', 'show', 'cmp-does-not-exist'], { cwd: require('os').tmpdir(), onLine: (line) => lines.push(line) });
  assert.notEqual(result.code, 0);
  assert.ok(result.err.length > 0, 'the message went to stderr');
  assert.ok(lines.some((line) => /no campaign cmp-does-not-exist/.test(line)), lines.join('\n'));
});

test('a campaign waiting on the world saves its wait, backs off, and replans on a new reading', async () => {
  const store = campaign(10);
  store.append({ campaign_id: 'cmp-loop', type: 'judge_ran', actor: 'judge', data: { passed: false, summary: '0 of 1' } });
  const MIN = 60000;
  let t = Date.UTC(2026, 9, 16, 3, 0, 0);
  let asks = 0;
  let summary = '0 of 1';
  const deps = {
    store, log: () => {}, skipReconcile: true, now: () => t, cli: async () => ({ code: 0 }),
    judge: async () => ({ passed: false, summary }),
    ask: async () => { asks += 1; return asks === 1 ? { ok: false, reason: 'exit_1', stderr: 'usage limit reached' } : { ok: true, text: 'Nothing to do until the payment lands.' }; },
  };
  const loop = makeLoop('/x', { parallel: 1 }, deps);
  await loop.tick('cmp-loop'); // the planner hit its usage limit, so the next step asks it again
  await loop.tick('cmp-loop');
  const first = getCampaign(store, 'cmp-loop').next_move;
  assert.equal(first.wake_at - t, 10 * MIN);
  t += 5 * MIN;
  // A new process honors the saved wait and does nothing early.
  assert.match((await makeLoop('/x', { parallel: 1 }, deps).tick('cmp-loop')).reason, /^waiting on the world/);
  t = first.wake_at;
  await loop.tick('cmp-loop');
  assert.equal(getCampaign(store, 'cmp-loop').next_move.wait_ms, 20 * MIN);
  assert.equal(asks, 2);
  t += 20 * MIN;
  summary = 'payment seen';
  await loop.tick('cmp-loop');
  assert.equal(getCampaign(store, 'cmp-loop').next_move, undefined);
  await loop.tick('cmp-loop');
  assert.equal(asks, 3);
  // Anything new ends a wait: a proposed mission is not held back by it.
  store.append({ campaign_id: 'cmp-loop', type: 'mission_proposed', actor: 'builder', data: { mission_id: 'm-x', member: 'builder', objective: 'x' } });
  assert.equal(getCampaign(store, 'cmp-loop').next_move, undefined);
});
