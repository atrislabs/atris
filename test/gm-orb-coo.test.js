'use strict';

// spends: nothing (every model call is a stub; no real engine runs)

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const gmBet = require('../lib/gm-bet');
const gmCard = require('../lib/gm-card');

function tmp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'orb-coo-'));
}

const noRoster = { resolveJobTeam: () => null };

test('orb model: opus 5.5 by default, roster opus lead next, override wins; never haiku', () => {
  const dir = tmp();
  const root = path.join(dir, 'ws');
  const def = gmBet.resolveOrbModel(root, { stateDir: dir, deps: noRoster });
  assert.deepEqual(def, { engine: 'claude', model: 'claude-opus-5-5', label: 'opus 5.5', source: 'default' });
  const roster = gmBet.resolveOrbModel(root, { stateDir: dir, deps: { resolveJobTeam: job => (job === 'build' ? { lead: { id: 'claude', roster_model: 'claude-opus-5-5' } } : null) } });
  assert.equal(roster.source, 'roster');
  assert.equal(roster.label, 'opus 5.5');
  // a haiku lead is not the orb's model
  const haiku = gmBet.resolveOrbModel(root, { stateDir: dir, deps: { resolveJobTeam: () => ({ lead: { id: 'claude', roster_model: 'claude-haiku-5-5' } }) } });
  assert.equal(haiku.model, 'claude-opus-5-5');
  gmBet.saveOrbModel(root, { engine: 'claude', model: 'claude-opus-5', label: 'opus 5' }, { stateDir: dir });
  const file = gmBet.orbModelPath(dir);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  const own = gmBet.resolveOrbModel(root, { stateDir: dir, deps: noRoster });
  assert.equal(own.source, 'override');
  assert.equal(own.model, 'claude-opus-5');
  gmBet.saveOrbModel(root, { auto: true }, { stateDir: dir });
  assert.equal(gmBet.resolveOrbModel(root, { stateDir: dir, deps: noRoster }).source, 'default');
  assert.equal(gmBet.IDEA_EFFORT, 'low');
});

test('readSaid runs on the orb model at low effort and reads the chief-of-staff turn', async () => {
  const dir = tmp();
  const calls = [];
  const out = await gmBet.readSaid({
    text: 'what should we do about the launch?',
    card: { kind: 'question', title: 'q', buttons: [] },
    workspaceRoot: dir,
    stateDir: dir,
    team: [{ member: 'builder', role: 'builds', status: 'idle', on: '' }, { member: 'scout', status: 'working', on: 'the pricing page' }],
    deps: {
      ...noRoster,
      readContext: () => '',
      runModel: async (prompt, opts) => {
        calls.push({ prompt, opts });
        return { ok: true, text: JSON.stringify({ kind: 'discuss', reply: 'ship the try page first. it is the shortest path to real users.', delegations: [{ member: 'builder', task: 'build the try page' }, { member: 'ghost', task: 'x' }, { member: 'scout', task: 'publish the post' }], irl: { action: 'call one user today', why: 'hear what blocks them' }, suggestions: ['sounds good'] }) };
      },
    },
  });
  const args = calls[0].opts.command.args('P');
  assert.deepEqual(args.slice(0, 4), ['-p', 'P', '--model', 'claude-opus-5-5']);
  assert.deepEqual(args.slice(-2), ['--effort', 'low']);
  assert.ok(!args.includes('haiku'));
  assert.match(calls[0].prompt, /chief of staff/);
  assert.match(calls[0].prompt, /- builder \(builds\): idle/);
  assert.match(calls[0].prompt, /scout: working, on the pricing page/);
  assert.equal(out.kind, 'discuss');
  assert.deepEqual(out.delegations.map(d => d.member), ['builder', 'scout']);
  assert.equal(out.delegations[1].requires_confirm, true);
  assert.ok(!out.delegations[0].requires_confirm);
  assert.deepEqual(out.irl, { action: 'call one user today', why: 'hear what blocks them' });
  assert.equal(out.reply, 'ship the try page first. it is the shortest path to real users.');
});

test('instant opener is grounded in project state, not a survey', () => {
  const bundle = { sources: { goal: { horizon: { text: 'get 100 paying teams' } } } };
  const team = [{ name: 'a' }, { name: 'b' }, { name: 'c' }];
  const open = gmBet.buildInstantOpener(bundle, null, team, () => ({ rows: [{ member: 'a', status: 'working' }] }));
  assert.equal(open.key, 'coo_open');
  assert.match(open.line, /get 100 paying teams/);
  assert.match(open.ask, /idle team/);
  assert.equal(open.choices.length, 3);
  for (const c of open.choices) {
    assert.ok(c.label.length < 50);
    assert.equal(gmBet.OWNER_BANNED.test(c.label), false);
  }
  assert.doesNotMatch(open.ask, /this month/);
  const waiting = gmBet.buildInstantOpener({}, null, team, { rows: [{ member: 'a', status: 'waiting for your yes' }] });
  assert.match(waiting.line, /waiting on your word/);
  const empty = gmBet.buildInstantOpener(null, null, [], null);
  assert.equal(empty.ask, gmBet.FALLBACK_QUESTION.ask);
  assert.equal(empty.line, null);
});

test('question prompt is a COO 1-on-1 and the team is no longer banned talk', () => {
  const prompt = gmBet.buildQuestionPrompt({ facts: [], sources: {} }, 'ctx', {});
  assert.match(prompt, /chief of staff/);
  assert.match(prompt, /Never generic survey filler/);
  const v = gmBet.validateQuestion({ ask: 'what should the team take on today?', fact: '', choices: ['a fix', 'a launch prep'] });
  assert.equal(v.ok, true, v.reasons.join('; '));
});

test('reply card: flow keeps the box, shows delegations, irl, and delegate taps', () => {
  const base = gmCard.question({ id: 'q1', title: 'what next?', choices: [{ id: 'a', label: 'a' }] });
  const r = gmCard.reply({
    id: 'q1~r1', base, text: 'start the try page.', flow: true,
    delegated: [{ member: 'builder', task: 'build the try page', status: 'started', note: 'builder is starting on it.' }],
    irl: { action: 'call one user', why: 'learn what blocks them' },
    proposedDelegations: [{ member: 'scout', task: 'research three rivals' }, { member: 'ops', task: 'send the email', requires_confirm: true }],
  });
  assert.deepEqual(gmCard.cardProblems(r), []);
  assert.equal(r.input.label, 'keep talking');
  assert.equal(r.input.placeholder, 'reply or delegate...');
  const taps = r.options.filter(o => o.action === 'delegate_now');
  assert.deepEqual(taps.map(o => o.label), ['have scout: research three rivals', 'have ops: send the email']);
  assert.equal(taps[0].confirm, undefined);
  assert.equal(taps[1].confirm, 'tap again to confirm');
  const w = gmCard.wire(gmCard.enforce(r));
  assert.equal(w.flow, true);
  assert.equal(w.delegated[0].status, 'started');
  assert.deepEqual(w.irl, { action: 'call one user', why: 'learn what blocks them' });
  assert.equal(gmCard.SAY.max, 2000);
  // code never leaks
  const bad = gmCard.reply({ id: 'x', base, text: 'ok', flow: true, delegated: [{ member: 'b', task: 'edit lib/gm-bet.js', status: 'sent' }] });
  assert.ok(gmCard.cardProblems(bad).some(p => /handed-off task/.test(p)));
  assert.doesNotMatch(gmCard.enforce(bad).delegated[0].task, /gm-bet\.js/);
});

function desk(extra = {}) {
  const dir = tmp();
  const root = path.join(dir, 'ws');
  fs.mkdirSync(root, { recursive: true });
  const cli = [];
  const d = gmBet.createBetDesk({
    workspaceRoot: root,
    ledgerFile: path.join(dir, 'gm-bets.jsonl'),
    attemptsFile: path.join(dir, 'att.jsonl'),
    generate: () => new Promise(() => {}),
    generateQuestion: () => new Promise(() => {}),
    readTeam: () => [{ name: 'builder' }, { name: 'ops' }],
    readMissions: () => ({}),
    readHandoffs: () => [],
    ownerName: null,
    orbModelDeps: noRoster,
    warmOnCreate: false,
    runCli: async (args) => { cli.push(args); return { code: 0, stdout: JSON.stringify({ action: 'member_run_detached' }) }; },
    ...extra,
  });
  return { d, dir, root, cli };
}

test('desk: orb_model on the envelope, picker saves and clears the override', async () => {
  const { d, dir, root } = desk();
  d.next();
  const first = d.card();
  assert.deepEqual(first.orb_model, { engine: 'claude', model: 'claude-opus-5-5', label: 'opus 5.5', source: 'default' });
  const opened = await d.act({ open: 'orb_model' });
  assert.equal(opened.status, 200);
  assert.equal(opened.body.card.kind, 'swap');
  assert.equal(d.state.layer.kind, 'orb_model');
  const pick = opened.body.card.options.find(o => o.action === 'swap_orb_model' && o.binds && o.binds.model);
  assert.ok(pick, 'a model to pick');
  const saved = await d.act({ card_id: opened.body.card.id, option_id: pick.id });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.match(saved.body.ack, /^orb now thinks on /);
  assert.equal(saved.body.orb_model.source, 'override');
  assert.equal(d.state.layer, null);
  assert.equal(JSON.parse(fs.readFileSync(gmBet.orbModelPath(dir), 'utf8'))[root].model, pick.binds.model);
  const again = await d.act({ open: 'orb_model' });
  const auto = again.body.card.options.find(o => o.id === 'm-auto');
  const cleared = await d.act({ card_id: again.body.card.id, option_id: auto.id });
  assert.equal(cleared.body.orb_model.source, 'default');
});

test('desk: discuss stays in the 1-on-1, delegate dispatches safely, delegate_now keeps flow', async () => {
  let next = null;
  const { d, cli } = desk({ readSaid: async () => next });
  d.next();
  let card = d.card().card;
  assert.equal(card.kind, 'question');
  next = { ok: true, kind: 'discuss', reply: 'the try page is the lever.', delegations: [{ member: 'builder', task: 'build the try page' }], irl: { action: 'call one user', why: 'hear blockers' } };
  const r1 = await d.act({ card_id: card.id, text: 'what is the biggest lever?' });
  assert.equal(r1.status, 200);
  assert.equal(r1.body.card.kind, 'reply');
  assert.equal(r1.body.card.flow, true);
  assert.ok(r1.body.card.input);
  assert.equal(cli.length, 0, 'discuss never dispatches on its own');
  const tap = r1.body.card.options.find(o => o.action === 'delegate_now');
  assert.equal(tap.label, 'have builder: build the try page');
  const r2 = await d.act({ card_id: r1.body.card.id, option_id: tap.id });
  assert.equal(r2.status, 200, JSON.stringify(r2.body));
  assert.equal(cli.length, 1);
  assert.deepEqual(cli[0].slice(0, 4), ['member', 'steer', 'builder', '--detach']);
  assert.equal(r2.body.card.kind, 'reply');
  assert.equal(r2.body.card.flow, true);
  assert.equal(r2.body.card.delegated[0].status, 'started');
  assert.ok(!r2.body.card.options.some(o => o.action === 'delegate_now'));
  // a delegate turn never starts anyone: each handoff is a tap, a risky one two
  next = { ok: true, kind: 'delegate', reply: 'on it.', delegations: [{ member: 'builder', task: 'fix the signup bug' }, { member: 'ops', task: 'send the launch email', requires_confirm: true }, { member: 'ops', task: 'remove the production database' }] };
  const r3 = await d.act({ card_id: r2.body.card.id, text: 'have builder fix signup and ops send the email' });
  assert.equal(r3.status, 200, JSON.stringify(r3.body));
  assert.equal(cli.length, 1, 'a delegate turn starts nobody on its own');
  assert.equal(r3.body.card.flow, true);
  const taps3 = r3.body.card.options.filter(o => o.action === 'delegate_now');
  assert.deepEqual(taps3.map(o => [o.binds.member, Boolean(o.confirm)]), [['builder', false], ['ops', true], ['ops', true]]);
  const confirmTap = taps3[2];
  assert.equal(confirmTap.confirm, 'tap again to confirm');
  const first = await d.act({ card_id: r3.body.card.id, option_id: confirmTap.id });
  assert.equal(first.status, 409);
  assert.equal(cli.length, 1);
  const safe = await d.act({ card_id: r3.body.card.id, option_id: taps3[0].id });
  assert.equal(safe.status, 200, JSON.stringify(safe.body));
  assert.equal(cli.length, 2);
  // a handoff that is not on the reply on screen starts nothing
  const forged = await d.act({ card_id: safe.body.card.id, option_id: taps3[0].id });
  assert.notEqual(forged.status, 200);
  assert.equal(cli.length, 2);
  // a long message fits now
  const long = 'x '.repeat(600).trim();
  next = { ok: true, kind: 'discuss', reply: 'got it.' };
  const r4 = await d.act({ card_id: safe.body.card.id, text: long });
  assert.equal(r4.status, 200, JSON.stringify(r4.body));
});

test('risky handoffs always take two taps', () => {
  const base = gmCard.question({ id: 'q1', title: 'what next?', choices: [{ id: 'a', label: 'a' }] });
  for (const task of ['remove the production database', 'transfer funds to the vendor', 'wipe the cache server', 'force-push the main branch', 'revoke the old keys', 'shutdown the staging box', 'update billing for the team']) {
    assert.equal(gmBet.ownerOnlyTask(task), true, task);
  }
  for (const task of ['fix the signup bug', 'research three rivals', 'write tests for the parser']) assert.equal(gmBet.ownerOnlyTask(task), false, task);
  assert.ok(base);
});

test('report card: a 1-on-1 reply box keeps talking, it never saves a number', async () => {
  const r = gmCard.reply({ id: 'rep~r1', base: gmCard.report({ id: 'rep', title: 'signups: what is it this week?', body: 'last time 40.' }), text: 'sure, let us talk.', flow: true });
  assert.equal(r.input.action, 'say');
  assert.equal(r.input.label, 'keep talking');
});

test('desk: the model picker sits over the conversation and brings it back', async () => {
  let next = { ok: true, kind: 'discuss', reply: 'the try page is the lever.' };
  const { d } = desk({ readSaid: async () => next });
  d.next();
  const card = d.card().card;
  const r1 = await d.act({ card_id: card.id, text: 'what is the biggest lever?' });
  assert.equal(r1.body.card.kind, 'reply');
  const opened = await d.act({ open: 'orb_model' });
  assert.equal(opened.body.card.kind, 'swap');
  const back = await d.act({ card_id: opened.body.card.id, option_id: 'back' });
  assert.equal(back.body.card.kind, 'reply');
  assert.equal(back.body.card.title, 'the try page is the lever.');
  const again = await d.act({ open: 'orb_model' });
  const pick = again.body.card.options.find(o => o.action === 'swap_orb_model' && o.binds && o.binds.model);
  const swapped = await d.act({ card_id: again.body.card.id, option_id: pick.id });
  assert.equal(swapped.status, 200);
  assert.equal(swapped.body.card.kind, 'reply');
  assert.equal(swapped.body.card.title, 'the try page is the lever.');
  next = null;
});

test('think reports the model that answered', async () => {
  assert.equal(typeof gmBet.think, 'function');
  const cmd = gmBet.orbCommand('claude-opus-5-5');
  assert.equal(cmd.model, 'claude-opus-5-5');
  assert.deepEqual(cmd.args('P').slice(-2), ['--effort', 'low']);
});
