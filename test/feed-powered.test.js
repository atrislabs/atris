'use strict';

// What powered a role's post: --engine on propose, revise, talk --as and
// reply --as, filled from the shell only when a tool's own marker names it,
// null otherwise; shown under the role's name; never the author; and a
// per-role tally of the last days (atris feed powered).

const test = require('node:test');
const assert = require('node:assert/strict');
const feed = require('../lib/feed-core');
const room = require('../lib/feed-room');
const powered = require('../lib/feed-powered');
const { run } = require('../commands/decision-feed');
const { project } = require('./helpers/feed-project');

// A person's shell with none of this file's own inputs leaking in from the machine running the tests.
function plain(ctx, extra = {}) {
  const env = { ...ctx.env, ...extra };
  for (const key of ['ATRIS_POWERED_BY', 'ATRIS_RUNS_AS', 'ATRIS_MACHINE_NAME', 'OPENCODE_SESSION_ID', 'ATRIS_AGENT_ID']) {
    if (!(key in extra)) delete env[key];
  }
  // No place this machine answers to, from the shell or ~/.atris/RUNS_AS.
  if (!('ATRIS_MACHINE_NAME' in extra)) env.ATRIS_RUNS_AS = '';
  return env;
}

async function cli(ctx, args, env) {
  const lines = [];
  const log = console.log;
  console.log = (line) => lines.push(String(line));
  let code;
  try { code = await run(args, { env, cwd: ctx.root, deps: ctx.deps }); } finally { console.log = log; }
  return { code, text: lines.join('\n') };
}

async function cliJson(ctx, args, env) {
  const out = await cli(ctx, [args[0], '--json', ...args.slice(1)], env);
  return { code: out.code, out: JSON.parse(out.text) };
}

const PROPOSE = ['propose', '--as', 'scout', '--title', 'Call the ten oldest leads', '--why', 'Old leads answer more often'];

test('--engine is saved on the card as powered_by and shown under the role, the author stays the role', async (t) => {
  const ctx = project(t);
  const env = plain(ctx);
  const { code, out } = await cliJson(ctx, [...PROPOSE, '--engine', 'Claude Code on Keshav’s Mac'], env);
  assert.equal(code, 0);
  assert.equal(out.card.powered_by, "Claude Code on Keshav's Mac");
  assert.equal(out.card.author.id, 'agent:scout');
  assert.equal(out.card.author.name, 'scout');
  const listed = feed.listCards(ctx.root, { env, limit: 50 }).cards.find((card) => card.id === out.card.id);
  assert.equal(listed.powered_by, "Claude Code on Keshav's Mac");
  const text = await cli(ctx, ['cards'], env);
  assert.match(text.text, /scout, powered by Claude Code on Keshav's Mac · task:/);
});

test('without --engine a tool marker in the shell names the tool, with the machine when it is known', async (t) => {
  const ctx = project(t);
  const env = plain(ctx, { CLAUDECODE: '1', ATRIS_MACHINE_NAME: 'Keshav’s MacBook Pro' });
  const { out } = await cliJson(ctx, PROPOSE, env);
  assert.equal(out.card.powered_by, "Claude Code on Keshav's MacBook Pro");
  assert.equal(out.card.author.id, 'agent:scout');
});

test('detect names only tools a marker names, and never guesses a place', () => {
  const linux = { platform: 'linux' };
  assert.equal(powered.detectPoweredBy({ CODEX_THREAD_ID: 'x' }, linux), 'Codex');
  assert.equal(powered.detectPoweredBy({ CURSOR_AGENT: '1' }, linux), 'Cursor');
  assert.equal(powered.detectPoweredBy({ DEVIN_SESSION_ID: 'd' }, linux), 'Devin');
  assert.equal(powered.detectPoweredBy({ CLAUDE_CODE_ENTRYPOINT: 'cli', ATRIS_RUNS_AS: 'atris computer' }, linux), 'Claude Code on the Atris computer');
  // A marker that says an agent is calling but not which tool: nothing.
  assert.equal(powered.detectPoweredBy({ ATRIS_AGENT_ID: 'a1', ATRIS_DISPATCH_DEPTH: '1' }, linux), null);
  assert.equal(powered.detectPoweredBy({}, linux), null);
  // A host name that is not words is left out on other machines.
  assert.equal(powered.detectPoweredBy({ CLAUDECODE: '1', ATRIS_RUNS_AS: '' }, linux), 'Claude Code');
  // A Mac's own name, read the same way the team page reads it.
  assert.equal(powered.detectPoweredBy({ CLAUDECODE: '1', ATRIS_RUNS_AS: '' }, { platform: 'darwin', machineName: () => 'Studio Mac mini' }), 'Claude Code on Studio Mac mini');
  // A machine name too long to fit keeps the tool alone.
  assert.equal(powered.detectPoweredBy({ CLAUDECODE: '1', ATRIS_MACHINE_NAME: 'x'.repeat(80) }, linux), 'Claude Code');
  // The feed's own run says which model it started, ahead of any marker.
  assert.equal(powered.detectPoweredBy({ ATRIS_POWERED_BY: 'Codex on Studio Mac mini', CLAUDECODE: '1' }, linux), 'Codex on Studio Mac mini');
  // A model the feed ran: a local one runs here, a cloud one at Atris.
  assert.equal(powered.engineLabel({ name: 'Claude Code', kind: 'local' }, { ATRIS_MACHINE_NAME: 'Studio Mac mini' }), 'Claude Code on Studio Mac mini');
  assert.equal(powered.engineLabel({ name: 'Atris 2 Fast', kind: 'cloud' }, { ATRIS_MACHINE_NAME: 'Studio Mac mini' }), 'Atris 2 Fast');
  assert.equal(powered.engineLabel(null), null);
});

test('with nothing to go on powered_by stays null, and --engine "" says nothing even inside a tool', async (t) => {
  const ctx = project(t);
  const { out } = await cliJson(ctx, PROPOSE, plain(ctx));
  assert.equal(out.card.powered_by, null);
  const db = require('../lib/task-db').open(ctx.env.ATRIS_TASKS_DB);
  const row = db.prepare('SELECT metadata FROM tasks WHERE id = ?').get(out.card.source.id);
  assert.equal(JSON.parse(row.metadata).feed.powered_by, undefined);
  const quiet = await cliJson(ctx, ['propose', '--as', 'writer', '--title', 'Thank the first buyers', '--why', 'Thanked buyers come back', '--engine', ''], plain(ctx, { CLAUDECODE: '1' }));
  assert.equal(quiet.out.card.powered_by, null);
  const text = await cli(ctx, ['cards'], plain(ctx));
  assert.doesNotMatch(text.text, /powered by/);
});

test('--engine is held to 60 plain characters; nothing is saved when it is refused', async (t) => {
  const ctx = project(t);
  const env = plain(ctx);
  for (const bad of ['x'.repeat(61), 'Claude <script>', `Claude ${String.fromCharCode(0x2014)} Code`, 'Claude · Code', 'Claude "Code"', 'sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789']) {
    const { code, out } = await cliJson(ctx, [...PROPOSE, '--engine', bad], env);
    assert.equal(code, 1, bad);
    assert.equal(out.error.status, 400, bad);
    assert.equal(out.error.field, 'engine', bad);
  }
  assert.equal(feed.listCards(ctx.root, { env, limit: 50 }).cards.filter((card) => card.kind === 'proposal').length, 0);
  // Spaces, new lines and hidden marks fold into single spaces; exactly 60 fits.
  assert.equal(powered.cleanPoweredBy('  Claude\n\tCode\u0000 on\u{200b}  Mac '), 'Claude Code on Mac');
  assert.equal(powered.cleanPoweredBy('y'.repeat(60)), 'y'.repeat(60));
  // Words saved some other way are checked again when shown.
  const { out } = await cliJson(ctx, PROPOSE, env);
  require('../lib/task-db').updateTaskMetadata(require('../lib/task-db').open(ctx.env.ATRIS_TASKS_DB), out.card.source.id, (metadata) => {
    metadata.feed.powered_by = '<img src=x onerror=alert(1)>';
    return metadata;
  });
  assert.equal(feed.listCards(ctx.root, { env, limit: 50 }).cards.find((card) => card.id === out.card.id).powered_by, null);
});

test('talk --as and reply --as save it on the answer and the comment; a person never gets one', async (t) => {
  const ctx = project(t);
  const env = plain(ctx);
  const { out } = await cliJson(ctx, PROPOSE, env);
  const id = out.card.id;
  const talked = await cliJson(ctx, ['talk', '--as', 'scout', '--engine', 'Codex on Studio Mac mini', '--', id, 'I can start with the five oldest.'], env);
  assert.equal(talked.code, 0);
  assert.equal(talked.out.message.powered_by, 'Codex on Studio Mac mini');
  assert.equal(talked.out.message.from.id, 'agent:scout');
  assert.equal(feed.listMessages(ctx.root, id, { env }).messages[0].powered_by, 'Codex on Studio Mac mini');
  const shown = await cli(ctx, ['messages', id], env);
  assert.match(shown.text, /scout, powered by Codex on Studio Mac mini: I can start/);

  const replied = await cliJson(ctx, ['reply', '--as', 'writer', '--', id, 'I found the list of the oldest leads.'], plain(ctx, { CODEX_THREAD_ID: 't1', ATRIS_MACHINE_NAME: 'Studio Mac mini' }));
  assert.equal(replied.code, 0, JSON.stringify(replied.out));
  assert.equal(replied.out.reply.powered_by, 'Codex on Studio Mac mini');
  assert.equal(replied.out.reply.author.id, 'agent:writer');
  const person = await cliJson(ctx, ['reply', '--engine', 'Claude Code', '--', id, 'Sounds good to me'], env);
  assert.equal(person.code, 0, JSON.stringify(person.out));
  assert.equal('powered_by' in person.out.reply, false);
  assert.equal(person.out.reply.author.type, 'user');
  const replies = room.replies(ctx.root, id, { env }).replies;
  assert.deepEqual(replies.map((r) => r.powered_by || null), ['Codex on Studio Mac mini', null]);
  const listed = await cli(ctx, ['replies', id], env);
  assert.match(listed.text, /writer, powered by Codex on Studio Mac mini: I found/);
});

test('powered_by never widens what a role may do', async (t) => {
  const ctx = project(t);
  const env = plain(ctx);
  const { out } = await cliJson(ctx, [...PROPOSE, '--engine', 'Claude Code'], env);
  // Another role still cannot answer on scout's card or revise it, whatever powers it.
  const answer = await cliJson(ctx, ['talk', '--as', 'writer', '--engine', 'Claude Code', '--', out.card.id, 'I will do it.'], env);
  assert.equal(answer.out.error.status, 403);
  const revised = await cliJson(ctx, ['revise', out.card.id, '--as', 'writer', '--title', 'Call five leads', '--engine', 'Claude Code'], env);
  assert.equal(revised.out.error.status, 403);
});

test('revise says what ran the revision, and keeps the old words when nothing is recorded', async (t) => {
  const ctx = project(t);
  const env = plain(ctx);
  const { out } = await cliJson(ctx, [...PROPOSE, '--engine', 'Claude Code'], env);
  const kept = await cliJson(ctx, ['revise', out.card.id, '--as', 'scout', '--title', 'Call the five oldest leads'], env);
  assert.equal(kept.out.card.powered_by, 'Claude Code');
  const changed = await cliJson(ctx, ['revise', out.card.id, '--as', 'scout', '--title', 'Call the three oldest leads', '--engine', 'Codex'], env);
  assert.equal(changed.out.card.powered_by, 'Codex');
  // A revision of nothing but the engine is still nothing to revise.
  const empty = await cliJson(ctx, ['revise', out.card.id, '--as', 'scout', '--engine', 'Codex'], env);
  assert.equal(empty.out.error.status, 400);
});

test('an answer the feed runs on the member\'s model says that model', async (t) => {
  const ctx = project(t);
  const env = plain(ctx, { ATRIS_MACHINE_NAME: 'Studio Mac mini' });
  const card = feed.proposeCard(ctx.root, { as: 'scout', title: 'Call the ten oldest leads', why: 'Old leads answer more often', env });
  const out = await feed.talk(ctx.root, card.card.id, 'Can we start with the five oldest?', { env, deps: ctx.deps });
  assert.match(out.reply.powered_by, /^Codex.* on Studio Mac mini$/);
  assert.equal(out.reply.from.id, 'agent:scout');
});

test('atris feed powered: per role, which engines posted in the last days and how many', async (t) => {
  const ctx = project(t);
  const env = plain(ctx);
  const a = (await cliJson(ctx, [...PROPOSE, '--engine', 'Claude Code'], env)).out.card;
  await cliJson(ctx, ['propose', '--as', 'scout', '--title', 'Thank the first buyers', '--why', 'Thanked buyers come back', '--engine', 'Claude Code'], env);
  await cliJson(ctx, ['propose', '--as', 'scout', '--title', 'Write the weekly note', '--why', 'Owners read it'], env);
  await cliJson(ctx, ['reply', '--as', 'writer', '--engine', 'Codex', '--', a.id, 'I found the list of the oldest leads.'], env);
  // A card from long ago is not counted.
  const old = (await cliJson(ctx, ['propose', '--as', 'scout', '--title', 'Fix the old sign up page', '--why', 'People drop off', '--engine', 'Devin'], env)).out.card;
  const db = require('../lib/task-db').open(ctx.env.ATRIS_TASKS_DB);
  db.prepare('UPDATE tasks SET created_at = ? WHERE id = ?').run(Date.now() - 9 * 86400000, old.source.id);

  const { code, out } = await cliJson(ctx, ['powered'], env);
  assert.equal(code, 0);
  assert.equal(out.days, 7);
  assert.deepEqual(out.roles, [
    { member: 'scout', engines: [{ powered_by: 'Claude Code', cards: 2, comments: 0 }, { powered_by: null, cards: 1, comments: 0 }] },
    { member: 'writer', engines: [{ powered_by: 'Codex', cards: 0, comments: 1 }] },
  ]);
  const wide = await cliJson(ctx, ['powered', '--days', '30'], env);
  assert.ok(wide.out.roles[0].engines.some((e) => e.powered_by === 'Devin' && e.cards === 1));
  const text = await cli(ctx, ['powered'], env);
  assert.match(text.text, /^scout\n {2}Claude Code: 2 cards\n {2}not recorded: 1 card\nwriter\n {2}Codex: 1 comment$/);
  const bad = await cliJson(ctx, ['powered', '--days', '0'], env);
  assert.equal(bad.out.error.status, 400);
});

test('a member run the feed starts tells the member\'s own posts which model it started', async (t) => {
  const ctx = project(t);
  const env = plain(ctx);
  const { card } = feed.proposeCard(ctx.root, { as: 'scout', title: 'Call the ten oldest leads', why: 'Old leads answer more often', env });
  feed.decide(ctx.root, card.id, 'approve', { env, deps: ctx.deps });
  const entry = feed.readRuns(ctx.root)[0];
  let seen = null;
  let posted = null;
  await feed.runEntry(ctx.root, entry.id, {
    spawnSync: (_cmd, _args, opts) => {
      seen = opts.env.ATRIS_POWERED_BY;
      // The member, inside its run, proposes the next idea with nothing but its shell.
      posted = feed.proposeCard(ctx.root, {
        as: 'scout', title: 'Thank the first buyers', why: 'Thanked buyers come back', env,
        powered_by: powered.detectPoweredBy({ ATRIS_POWERED_BY: opts.env.ATRIS_POWERED_BY }),
      }).card;
      return { status: 0 };
    },
    isAlive: (pid) => pid === process.pid,
    spawnRunner: () => process.pid,
  });
  assert.match(seen, /^Codex/);
  assert.equal(posted.powered_by, seen);
  assert.equal(posted.author.id, 'agent:scout');
});
