'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const season = require('../lib/gm-season');
const { renderBoardLines, renderCardLines, renderLeagueLines, renderReplayFrameLines, replayPlainLines, runReplay, pickClub, playAction, displayCommand } = require('../commands/gm');
const { hasNodeSqlite } = require('./helpers/node-sqlite');

const HOUR = 60 * 60 * 1000;
// Wednesday 2026-10-21 12:00 local time. Monday of that week is 2026-10-19.
const NOW = new Date(2026, 9, 21, 12, 0, 0).getTime();
const MONDAY = new Date(2026, 9, 19, 0, 0, 0).getTime();

let seq = 0;
function play(member, kind, at, extra = {}) {
  seq += 1;
  return {
    event_id: `e${seq}`,
    task_id: `t-${member}-${at}`,
    member,
    title: `job at ${at}`,
    kind,
    at,
    claimed_at: null,
    landed_by: kind === 'landed' ? 'autoland' : null,
    ...extra,
  };
}

test('ovr is rookie under three finished jobs; took does not count', () => {
  assert.equal(season.ovr([]), null);
  const two = [play('a', 'took', 1), play('a', 'took', 2), play('a', 'took', 3), play('a', 'landed', 4), play('a', 'dropped', 5)];
  assert.equal(season.ovr(two), null);
  // the Atris Rating of 1 landed in 3 finished
  assert.equal(season.ovr([...two, play('a', 'sent_back', 6)]), 55);
});

test('ovr counts drops and send backs against landed', () => {
  const landed = Array.from({ length: 8 }, (_, i) => play('a', 'landed', i));
  const dropped = Array.from({ length: 15 }, (_, i) => play('a', 'dropped', 100 + i));
  const back = [play('a', 'sent_back', 200)];
  assert.equal(season.ovr([...landed, ...dropped, ...back]), 53);
  // 8 in a row is not a 99: the top takes a long clean run
  assert.equal(season.ovr(landed), 84);
  assert.equal(season.ovr(dropped), 29);
});

test('abandoned jobs count against ovr and in jobs; took does not', () => {
  const rows = [
    ...Array.from({ length: 44 }, (_, i) => play('integrator', 'landed', i)),
    ...Array.from({ length: 31 }, (_, i) => play('integrator', 'abandoned', 100 + i)),
    ...Array.from({ length: 10 }, (_, i) => play('integrator', 'took', 200 + i)),
  ];
  assert.equal(season.ovr(rows), 62);
  const [row] = season.rosterRows({ outcomes: rows });
  assert.deepEqual([row.landed, row.abandoned, row.jobs, row.took], [44, 31, 75, 10]);
});

test('form shows the last five finished jobs with drops, oldest to newest', () => {
  const rows = [
    play('a', 'landed', 70),
    play('a', 'sent_back', 10),
    play('a', 'took', 75),
    play('a', 'dropped', 20),
    play('a', 'dropped', 60),
    play('a', 'landed', 30),
    play('a', 'landed', 40),
  ];
  assert.equal(season.form(rows), 'dkkdk');
  assert.equal(season.form([...rows, play('a', 'abandoned', 80)]), 'kkdka');
  assert.equal(season.form(rows.slice(0, 2)), 'xk');
  assert.equal(season.form([play('a', 'took', 1)]), '');
});

test('plays come from events with the right member for each kind', () => {
  const rows = [
    { event_id: '1', task_id: 'a', event_type: 'claimed', actor: 'builder', payload: '{"claimed_by":"builder"}', created_at: 10, claimed_by: 'someone-else', title: 'one' },
    { event_id: '2', task_id: 'a', event_type: 'completed', actor: 'autoland', payload: '{"action":"merged","auto_accepted":true}', created_at: 20, claimed_by: 'someone-else', claim_actor: 'builder', claim_event_at: 10, title: 'one' },
    { event_id: '3', task_id: 'b', event_type: 'completed', actor: 'keshavrao', payload: '{"action":"accepted"}', created_at: 30, claimed_by: 'scout', title: 'two' },
    { event_id: '4', task_id: 'c', event_type: 'completed', actor: 'keshavrao', payload: '{"action":"archived"}', created_at: 40, claimed_by: 'scout', title: 'three' },
    { event_id: '5', task_id: 'd', event_type: 'claim_released', actor: 'keshavrao', payload: '{"released_by":"keshavrao","previous_claimed_by":"architect"}', created_at: 50, title: 'four', claim_event_at: 45 },
    { event_id: '6', task_id: 'e', event_type: 'claim_released', actor: 'executor', payload: '{}', created_at: 60, title: 'five' },
    { event_id: '7', task_id: 'f', event_type: 'revision_requested', actor: 'keshavrao', payload: '{"note":"redo"}', created_at: 70, claimed_by: 'builder', title: 'six' },
    { event_id: '8', task_id: 'g', event_type: 'reopened', actor: 'keshavrao', payload: null, created_at: 80, claimed_by: null, claim_actor: 'generalist', title: 'seven' },
    { event_id: '9', task_id: 'h', event_type: 'completed', actor: 'orb-autoaccept', payload: '{"action":"accepted"}', created_at: 90, claimed_by: 'builder', title: 'eight' },
    { event_id: '10', task_id: 'i', event_type: 'completed', actor: 'x', payload: 'not json', created_at: 95, claimed_by: 'builder', title: 'nine' },
    { event_id: '11', task_id: 'j', event_type: 'archived', actor: 'keshavrao', payload: '{}', created_at: 96, claimed_by: null, claim_actor: 'scout', claim_event_id: 'c11', abandons: 1, title: 'ten' },
    { event_id: '12', task_id: 'k', event_type: 'archived', actor: 'keshavrao', payload: '{}', created_at: 97, claim_actor: 'scout', claim_event_id: 'c12', abandons: 0, title: 'landed first' },
    { event_id: '13', task_id: 'l', event_type: 'archived', actor: 'keshavrao', payload: '{}', created_at: 98, claimed_by: 'scout', abandons: 1, title: 'never claimed' },
  ];
  const out = season.outcomesFromEvents(rows);
  assert.deepEqual(out.map(o => [o.event_id, o.kind, o.member, o.landed_by]), [
    ['1', 'took', 'builder', null],
    ['2', 'landed', 'builder', 'autoland'],
    ['3', 'landed', 'scout', 'you'],
    ['5', 'dropped', 'architect', null],
    ['6', 'dropped', 'executor', null],
    ['7', 'sent_back', 'builder', null],
    ['8', 'sent_back', 'generalist', null],
    ['9', 'landed', 'builder', 'autoland'],
    ['11', 'abandoned', 'scout', null],
  ]);
  assert.equal(out[0].claimed_at, null);
  assert.equal(out[1].claimed_at, 10);
  assert.equal(out[3].claimed_at, 45);
});

test('a landing record is a kept completion, or a proof or landing event that names its merge, and the rating counts exactly those', () => {
  const merged = { merge_commit: 'a'.repeat(40) };
  assert.equal(season.isLandingRecord('completed', { action: 'merged' }), true);
  assert.equal(season.isLandingRecord('completed', { action: 'accepted' }), true);
  assert.equal(season.isLandingRecord('completed', { action: 'archived' }), false);
  assert.equal(season.isLandingRecord('proof_ready', merged), true);
  assert.equal(season.isLandingRecord('landing', { landing: { merged: true } }), true);
  assert.equal(season.isLandingRecord('proof_ready', {}), false, 'a hand-in that names no merge is not a landing');
  assert.equal(season.isLandingRecord('claimed', merged), false, 'only a proof or landing event is read for its merge');
  assert.equal(season.isLandingRecord('completed', null), false);
  assert.equal(season.isLandingRecord('proof_ready', undefined), false);

  const cases = [
    ['completed', { action: 'merged' }], ['completed', { action: 'accepted' }], ['completed', { action: 'archived' }], ['completed', {}],
    ['proof_ready', {}], ['proof_ready', merged], ['landing', { pull_request: { merged: true } }], ['landing', { pr: { number: 4, state: 'merged' } }],
    ['landing', {}], ['reopened', merged], ['claimed', { action: 'merged' }], ['revision_requested', merged],
  ];
  for (const [type, payload] of cases) {
    const row = { event_id: 'x', task_id: 'a', event_type: type, actor: 'someone', payload: JSON.stringify(payload), created_at: 10, claim_actor: 'builder', claim_event_at: 5, claim_event_id: 'c1', title: 't' };
    const landed = season.outcomesFromEvents([row]).some(o => o.kind === 'landed');
    assert.equal(landed, season.isLandingRecord(type, payload), `${type} ${JSON.stringify(payload)}: the rating and the question agree`);
  }
});

test('owner line splits landed by autoland and by you, this week only, and counts stuck', () => {
  assert.equal(season.weekStart(NOW), MONDAY);
  const rows = [
    play('a', 'landed', MONDAY - 1),
    play('a', 'dropped', MONDAY - HOUR),
    play('a', 'landed', MONDAY),
    play('a', 'landed', MONDAY + HOUR, { landed_by: 'you' }),
    play('b', 'landed', MONDAY + 2 * HOUR),
    play('b', 'sent_back', NOW - HOUR),
    play('b', 'dropped', NOW - 2 * HOUR),
    play('b', 'dropped', NOW - 3 * HOUR),
    play('b', 'took', NOW - 4 * HOUR),
    play('b', 'abandoned', NOW - 5 * HOUR),
    play('b', 'abandoned', MONDAY - 5 * HOUR),
  ];
  const mood = season.ownerMood(rows, NOW, 3);
  assert.equal(mood.line, 'this week: 2 landed by autoland, 1 by you, 1 sent back, 2 dropped, 1 abandoned, 0 waiting on review, 3 stuck');
  const sunday = new Date(2026, 9, 25, 23, 59).getTime();
  assert.equal(season.weekStart(sunday), MONDAY);
});

function claim(member, ageMs, ref = `CLI-${member.length}`, title = `${member} job`) {
  return { task_id: `id-${member}-${ageMs}`, ref, title, member, last_event_at: NOW - ageMs };
}

test('age labels round to minutes, hours, then days', () => {
  assert.equal(season.ageLabel(20 * 60 * 1000), '20m');
  assert.equal(season.ageLabel(7.2 * HOUR), '7h');
  assert.equal(season.ageLabel(23.4 * HOUR), '23h');
  assert.equal(season.ageLabel(36 * HOUR), '2d');
  assert.equal(season.ageLabel(4 * 24 * HOUR), '4d');
});

test('a claim is on a job under 6h without a move, stuck at 6h and after', () => {
  const roster = season.rosterRows({
    claims: [
      claim('fresh', 6 * HOUR - 60 * 1000),
      claim('edge', 6 * HOUR),
      claim('old', 4 * 24 * HOUR),
      claim('sleepy', 10 * HOUR),
    ],
    missions: [
      { owner: 'pilot', status: 'running', last_at: NOW - HOUR },
      { owner: 'ghost', status: 'running', last_at: NOW - 2 * 24 * HOUR },
    ],
    asleep: ['sleepy'],
    now: NOW,
    limit: 10,
  });
  const status = Object.fromEntries(roster.map(r => [r.name, r.status]));
  assert.deepEqual(status, { edge: 'stuck 6h', fresh: 'on a job', old: 'stuck 4d', pilot: 'on a job', sleepy: 'asleep' });
});

test('a member with a live claim and a stuck one is on a job; stuck shows the freshest stale age', () => {
  const both = season.rosterRows({ claims: [claim('a', HOUR), claim('a', 3 * 24 * HOUR)], now: NOW });
  assert.equal(both[0].status, 'on a job');
  const twoStale = season.rosterRows({ claims: [claim('a', 9 * HOUR), claim('a', 3 * 24 * HOUR)], now: NOW });
  assert.equal(twoStale[0].status, 'stuck 9h');
});

test('stuck rows list stale claims oldest first, five at most, with the task id', () => {
  const claims = [
    claim('a', HOUR, 'CLI-1'),
    claim('b', 7 * HOUR, 'CLI-2'),
    claim('c', 5 * 24 * HOUR, 'CLI-3'),
    claim('d', 2 * 24 * HOUR, 'CLI-4'),
    claim('e', 3 * 24 * HOUR, 'CLI-5'),
    claim('f', 4 * 24 * HOUR, 'CLI-6'),
    claim('g', 9 * HOUR, 'CLI-7'),
  ];
  const rows = season.stuckRows(claims, NOW);
  assert.deepEqual(rows.map(r => [r.ref, r.member, r.age]), [
    ['CLI-3', 'c', '5d'],
    ['CLI-6', 'f', '4d'],
    ['CLI-5', 'e', '3d'],
    ['CLI-4', 'd', '2d'],
    ['CLI-7', 'g', '9h'],
  ]);
  assert.deepEqual(season.stuckRows([claim('a', HOUR)], NOW), []);
});

test('since you looked counts finished plays after the last look', () => {
  const rows = [
    play('a', 'landed', NOW - 3 * 24 * HOUR),
    play('a', 'took', NOW - 20 * HOUR),
    play('a', 'landed', NOW - 10 * HOUR),
    play('b', 'landed', NOW - 9 * HOUR),
    play('b', 'dropped', NOW - 8 * HOUR),
    play('b', 'abandoned', NOW - 7 * HOUR),
  ];
  assert.equal(season.sinceLastLook(rows, null, NOW), null);
  assert.equal(season.sinceLastLook(rows, NOW - 2 * 24 * HOUR, NOW).line, 'since you looked (2d ago): 2 landed, 1 dropped, 0 sent back, 1 abandoned');
  assert.equal(season.sinceLastLook(rows, NOW - 4 * HOUR, NOW).line, 'nothing happened since you looked 4h ago');
});

test('last seen is one small file per workspace in the home state dir, never in the workspace', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-gm-seen-'));
  const dir = path.join(home, '.atris', 'state', 'gm-last-seen');
  try {
    const wsA = path.join(home, 'club-a');
    const wsB = path.join(home, 'club-b');
    assert.equal(season.readLastSeen(wsA, { dir }), null);
    assert.equal(season.writeLastSeen(wsA, NOW, { dir }), true);
    assert.equal(season.writeLastSeen(wsB, NOW - HOUR, { dir }), true);
    assert.equal(season.readLastSeen(wsA, { dir }), NOW);
    assert.equal(season.readLastSeen(wsB, { dir }), NOW - HOUR);
    const sha = require('node:crypto').createHash('sha1').update(path.resolve(wsA)).digest('hex');
    const files = fs.readdirSync(dir).sort();
    assert.equal(files.length, 2);
    assert.ok(files.includes(`${sha}.json`));
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, `${sha}.json`), 'utf8')).last_seen_at, NOW);
    assert.equal(fs.existsSync(path.join(wsA, '.atris')), false);
    // writing one club never touches another club's file
    assert.equal(season.writeLastSeen(wsA, NOW + 1, { dir }), true);
    assert.equal(season.readLastSeen(wsB, { dir }), NOW - HOUR);
    fs.writeFileSync(path.join(dir, `${sha}.json`), 'not json');
    assert.equal(season.readLastSeen(wsA, { dir }), null);
    // An unwritable home means no recap next time, never a crash.
    const blocked = path.join(home, 'a-file');
    fs.writeFileSync(blocked, 'x');
    assert.equal(season.writeLastSeen(wsA, NOW, { dir: path.join(blocked, 'gm-last-seen') }), false);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('the older single last-seen map is still read when no per-workspace file exists', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-gm-seen-'));
  const dir = path.join(home, 'state', 'gm-last-seen');
  try {
    const ws = path.join(home, 'club-a');
    fs.mkdirSync(path.dirname(dir), { recursive: true });
    fs.writeFileSync(path.join(home, 'state', 'gm-last-seen.json'), JSON.stringify({ workspaces: { [path.resolve(ws)]: { last_seen_at: NOW - HOUR } } }));
    assert.equal(season.readLastSeen(ws, { dir }), NOW - HOUR);
    season.writeLastSeen(ws, NOW, { dir });
    assert.equal(season.readLastSeen(ws, { dir }), NOW);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('roster sorts by ovr with rookies last and shows landed of took', () => {
  const rows = [
    ...[1, 2, 3, 4].map(at => play('sloppy', 'took', at)),
    play('sloppy', 'landed', 5), play('sloppy', 'dropped', 6), play('sloppy', 'dropped', 7),
    ...[1, 2, 3].map(at => play('clean', 'took', at)),
    play('clean', 'landed', 8), play('clean', 'landed', 9), play('clean', 'landed', 10),
    play('new', 'took', 11), play('new', 'landed', 12),
  ];
  const roster = season.rosterRows({
    outcomes: rows,
    claims: [claim('clean', HOUR), claim('waiting', 2 * HOUR)],
    asleep: ['sloppy'],
    now: NOW,
  });
  assert.deepEqual(roster.map(r => r.name), ['clean', 'sloppy', 'new', 'waiting']);
  assert.deepEqual([roster[0].ovr, roster[0].landed, roster[0].took, roster[0].status], [76, 3, 3, 'on a job']);
  assert.deepEqual([roster[1].ovr, roster[1].landed, roster[1].took, roster[1].form, roster[1].status], [55, 1, 4, 'kdd', 'asleep']);
  assert.equal(roster[2].ovr, null);
  assert.equal(roster[2].status, 'idle');
  assert.equal(roster[3].took, 0);
  assert.equal(season.rosterRows({ outcomes: rows, limit: 2 }).length, 2);
});

test('last plays are the newest five of any kind, carry hours when finished, and tag new ones', () => {
  const rows = [1, 2, 3, 4, 5, 6].map(i => play('a', i % 2 ? 'took' : 'landed', NOW - i * HOUR, { claimed_at: NOW - (i + 2) * HOUR }));
  const first = season.lastPlays(rows);
  assert.equal(first.length, 5);
  assert.equal(first[0].at, NOW - HOUR);
  assert.equal(first[0].play, 'took');
  assert.equal(first[0].hours, null);
  assert.equal(first[1].hours, 2);
  assert.ok(first.every(p => !p.fresh));
  const seen = new Set(first.map(p => p.id));
  const newer = play('b', 'dropped', NOW);
  const second = season.lastPlays([...rows, newer], 5, seen);
  assert.deepEqual(second.map(p => p.fresh), [true, false, false, false, false]);
  assert.equal(second[0].play, 'dropped');
});

test('clock labels use local time and add the date for other days', () => {
  assert.equal(season.clockLabel(new Date(2026, 9, 21, 20, 4).getTime(), NOW), '8:04 pm');
  assert.equal(season.clockLabel(new Date(2026, 9, 21, 0, 15).getTime(), NOW), '12:15 am');
  assert.equal(season.clockLabel(new Date(2026, 9, 14, 23, 57).getTime(), NOW), 'oct 14 11:57 pm');
});

test('up next lists open tasks first, then running or ready missions, three at most', () => {
  const items = season.upNext({
    openTasks: [
      { ref: 'CLI-2', title: 'second', created_at: 2 },
      { ref: 'CLI-1', title: 'first', created_at: 1 },
    ],
    missions: [
      { id: 'm1', objective: 'done already', status: 'complete' },
      { id: 'm2', objective: 'keep going', status: 'running', owner: 'architect' },
      { id: 'm3', objective: 'extra', status: 'ready' },
    ],
  });
  assert.deepEqual(items.map(i => i.ref || i.title), ['CLI-1', 'CLI-2', 'keep going']);
  assert.equal(items[2].owner, 'architect');
});

function fixtureBoard({ seen = null, lastSeen = NOW - 2 * 24 * HOUR, claims } = {}) {
  const rows = [
    play('builder', 'took', NOW - 6 * HOUR, { title: 'ship the board', claim_id: 'c1' }),
    play('builder', 'landed', NOW - 3 * HOUR, { claimed_at: NOW - 5 * HOUR, title: 'ship the board', claim_id: 'c1' }),
    play('builder', 'landed', NOW - 2 * HOUR, { claimed_at: NOW - 3 * HOUR, title: 'fix the loader', landed_by: 'you' }),
    play('builder', 'dropped', NOW - HOUR, { claimed_at: NOW - 2 * HOUR, title: 'tidy the help' }),
    play('builder', 'abandoned', NOW - 4 * HOUR, { claimed_at: NOW - 9 * HOUR, title: 'old idea' }),
    play('scout', 'sent_back', NOW - 30 * HOUR, { title: 'look around' }),
  ];
  return season.seasonBoard({
    workspace_name: 'demo',
    now: NOW,
    outcomes: rows,
    claims: claims || [
      { task_id: 'T9', ref: 'CLI-9', title: 'write the release note', member: 'builder', last_event_at: NOW - HOUR },
      { task_id: 'T8', ref: 'CLI-8', title: 'map the old flags', member: 'mapper', last_event_at: NOW - 4 * 24 * HOUR },
    ],
    asleep: ['scout'],
    open_tasks: [{ ref: 'CLI-7', title: 'write the docs', created_at: 1 }],
    missions: [],
    last_seen_at: lastSeen,
  }, { seen });
}

test('board renders one lowercase screen with recap, stuck, last plays, and key', () => {
  const lines = renderBoardLines(fixtureBoard(), { width: 140 });
  const text = lines.join('\n');
  assert.ok(lines.length <= 40, `board is ${lines.length} rows`);
  assert.equal(lines[0], 'front office | demo | week of oct 19');
  assert.equal(lines[1], 'this week: 1 landed by autoland, 1 by you, 1 sent back, 1 dropped, 1 abandoned, 0 waiting on review, 1 stuck');
  assert.equal(lines[2], 'since you looked (2d ago): 2 landed, 1 dropped, 1 sent back, 1 abandoned');
  assert.match(text, /^ {2}builder +59 +akkd +landed 2 of 4 +on a job$/m);
  assert.match(text, /^ {2}scout +rookie +x +landed 0 of 1 +asleep$/m);
  assert.match(text, /^ {2}mapper +rookie +- +landed 0 of 0 +stuck 4d$/m);
  assert.match(text, /^stuck with the player, claimed with no move for 6h or more$/m);
  assert.match(text, /^ {2}mapper +4d +CLI-8 +map the old flags$/m);
  assert.doesNotMatch(text, /CLI-9 +write the release note/);
  assert.match(text, /^ {2}11:00 am +builder +dropped +1h +tidy the help$/m);
  assert.match(text, /^ {2}8:00 am +builder +abandoned +5h +old idea$/m);
  assert.doesNotMatch(text, /box scores/);
  assert.match(text, /^ {2}CLI-7 +write the docs$/m);
  assert.match(text, /99 means 99 of every 100\. drops and abandons count \(atris rating\)/);
  assert.match(text, /k landed, d dropped, x sent back, a abandoned/);
  assert.match(text, /run atris gm in a terminal to play/);
  assert.doesNotMatch(text, /\bnew$/m);
  assert.doesNotMatch(text, /—/);
  assert.doesNotMatch(text, /\b[A-Z]{3,}\b(?<!CLI)/);

  const interactive = renderBoardLines(fixtureBoard({ seen: new Set() }), { interactive: true });
  assert.ok(interactive.length <= 40, `interactive board is ${interactive.length} rows`);
  const itext = interactive.join('\n');
  assert.match(itext, /refreshes every 10s/);
  assert.match(itext, /\(u to unstick\)/);
  assert.match(itext, /p play {2}r run {2}w wake {2}s sleep {2}u unstick/);
  assert.match(itext, /u unstick {2}l landing check/);
  assert.match(itext, /g league {2}c switch club {2}v replay {2}i card {2}o target {2}enter refresh {2}q quit/);
  assert.match(itext, /tidy the help {2}new$/m);
});

test('board drops the stuck block and the recap when there is nothing to show', () => {
  const text = renderBoardLines(fixtureBoard({ lastSeen: null, claims: [] })).join('\n');
  assert.doesNotMatch(text, /^stuck/m);
  assert.doesNotMatch(text, /since you looked/);
  assert.match(text, /0 stuck$/m);
  const quiet = renderBoardLines(fixtureBoard({ lastSeen: NOW - 30 * 60 * 1000, claims: [] })).join('\n');
  assert.match(quiet, /^nothing happened since you looked 30m ago$/m);
});

test('a full stuck block still fits in about 40 rows', () => {
  const claims = Array.from({ length: 8 }, (_, i) => ({ task_id: `T${i}`, ref: `CLI-${i}`, title: `job ${i}`, member: `m${i}`, last_event_at: NOW - (i + 1) * 24 * HOUR }));
  const lines = renderBoardLines(fixtureBoard({ claims, seen: new Set() }), { interactive: true });
  assert.ok(lines.length <= 41, `board is ${lines.length} rows`);
  assert.equal(lines.filter(l => /^ {2}m\d +\d+d +CLI-\d/.test(l)).length, 5);
});

test('play keys map to exact commands and every agent start asks for y', () => {
  assert.deepEqual(playAction('r', { name: 'builder', job: 'fix the help' }), { args: ['member', 'run', 'builder', 'fix the help'], confirm: true });
  assert.deepEqual(playAction('w', { name: 'builder' }), { args: ['member', 'wake', 'builder'], confirm: true });
  assert.deepEqual(playAction('s', { name: 'builder' }), { args: ['member', 'sleep', 'builder'], confirm: false });
  assert.deepEqual(playAction('l'), { args: ['land', '--dry-run'], confirm: false });
  assert.equal(playAction('r', { name: 'bad name; rm -rf' }), null);
  assert.equal(displayCommand(['member', 'run', 'builder', 'fix the help']), 'atris member run builder "fix the help"');
});

test('u releases only a task from the stuck list, as the member holding it, after y', () => {
  const stuck = fixtureBoard().stuck;
  const action = playAction('u', { name: 'cli-8', stuck });
  assert.deepEqual(action.args, ['task', 'release', 'CLI-8', '--as', 'mapper']);
  assert.equal(action.confirm, true);
  assert.match(action.confirmText, /releases the claim/);
  assert.equal(displayCommand(action.args), 'atris task release CLI-8 --as mapper');
  assert.deepEqual(playAction('u', { name: 'T8', stuck }).args, ['task', 'release', 'CLI-8', '--as', 'mapper']);
  assert.equal(playAction('u', { name: 'CLI-9', stuck }), null);
  assert.equal(playAction('u', { name: '', stuck }), null);
});

test('p picks one bounded wake for a name and a timed team session for a count', () => {
  assert.deepEqual(playAction('p', { who: 'builder', minutes: '45' }),
    { args: ['member', 'wake', 'builder', '--minutes', '45'], confirm: true, stopAfterMs: null, minutes: 45 });
  assert.deepEqual(playAction('p', { who: '', minutes: '' }),
    { args: ['member', 'wake', '3'], confirm: true, stopAfterMs: 30 * 60 * 1000, minutes: 30 });
  assert.deepEqual(playAction('p', { who: 'builder, scout', minutes: '10' }),
    { args: ['member', 'wake', 'builder', 'scout'], confirm: true, stopAfterMs: 10 * 60 * 1000, minutes: 10 });
  assert.equal(playAction('p', { who: '3', minutes: '0' }), null);
  assert.equal(playAction('p', { who: '3', minutes: 'soon' }), null);
  assert.equal(playAction('p', { who: '50', minutes: '30' }), null);
  assert.equal(playAction('p', { who: 'bad;name', minutes: '30' }), null);
});

// A throwaway task db with the real schema columns gm reads.
function makeTaskDb(dir) {
  const { DatabaseSync } = require('node:sqlite');
  const taskDb = require('../lib/task-db');
  const ws = taskDb.workspaceRoot(dir);
  const dbPath = path.join(dir, 'tasks.db');
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE tasks (id TEXT PRIMARY KEY, title TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'open', tag TEXT,
      workspace_root TEXT NOT NULL, source_key TEXT, claimed_by TEXT, claimed_at INTEGER, created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL, done_at INTEGER, metadata TEXT);
    CREATE TABLE task_events (event_id TEXT PRIMARY KEY, task_id TEXT NOT NULL, version INTEGER NOT NULL,
      workspace_root TEXT NOT NULL, actor TEXT, event_type TEXT NOT NULL, payload TEXT, created_at INTEGER NOT NULL);
  `);
  const insertTask = db.prepare('INSERT INTO tasks (id, title, status, workspace_root, claimed_by, claimed_at, created_at, updated_at, metadata) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');
  const insertEvent = db.prepare('INSERT INTO task_events (event_id, task_id, version, workspace_root, actor, event_type, payload, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
  const versions = new Map();
  return {
    ws,
    dbPath,
    task: (id, title, status, claimedBy, claimedAt, createdAt, root = ws) => insertTask.run(id, title, status, root, claimedBy, claimedAt, createdAt, Date.now(), '{}'),
    // versions count up per task, like appendTaskEvent
    event: (id, taskId, actor, type, payload, at, root = ws) => {
      const version = (versions.get(taskId) || 0) + 1;
      versions.set(taskId, version);
      insertEvent.run(id, taskId, version, root, actor, type, JSON.stringify(payload), at);
    },
    close: () => db.close(),
  };
}

// The week starts Monday 00:00 on the local clock, and the records here sit up
// to 10 hours back. In the first hours of a Monday they would fall in last
// week, so the CLI runs on a clock at least 12 hours from either end of its
// week: twelve hours ahead of UTC on a UTC Monday, twelve behind on any other
// day (Etc/GMT-12 is UTC+12, Etc/GMT+12 is UTC-12).
function midWeekTz(now = Date.now()) {
  return new Date(now).getUTCDay() === 1 ? 'Etc/GMT-12' : 'Etc/GMT+12';
}

// Runs the CLI with its own HOME so ~/.atris/state stays inside the test.
function runCli(dir, dbPath, args, home = path.join(dir, 'home')) {
  return spawnSync(process.execPath, [path.join(__dirname, '..', 'bin', 'atris.js'), ...args], {
    cwd: dir,
    encoding: 'utf8',
    timeout: 15000,
    env: { ...process.env, HOME: home, ATRIS_TASKS_DB: dbPath, NODE_NO_WARNINGS: '1', ATRIS_SKIP_UPDATE_CHECK: '1', TZ: midWeekTz() },
  });
}

function runBoard(dir, dbPath) {
  return runCli(dir, dbPath, ['gm', '--board', '--workspace', dir]);
}

function withTempWorkspace(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-gm-season-'));
  try {
    fs.mkdirSync(path.join(dir, 'atris'), { recursive: true });
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// The per-workspace last-look file the CLI reads under the test HOME.
function homeSeenFile(dir, ws) {
  const sha = require('node:crypto').createHash('sha1').update(path.resolve(ws)).digest('hex');
  return path.join(dir, 'home', '.atris', 'state', 'gm-last-seen', `${sha}.json`);
}

test('gm --board reads a real task db and prints honest records', () => {
  if (!hasNodeSqlite({ NODE_NO_WARNINGS: '1' })) return;
  withTempWorkspace((dir) => {
    const t = makeTaskDb(dir);
    const now = Date.now();
    t.task('T1', 'ship the board', 'archived', 'builder', now - 3 * HOUR, now - 4 * HOUR);
    t.task('T2', 'write the docs', 'open', null, null, now - HOUR);
    t.task('T3', 'other workspace job', 'archived', 'builder', now - 3 * HOUR, now - 4 * HOUR, '/elsewhere');
    t.task('T4', 'abandoned job', 'open', null, null, now - 5 * HOUR);
    t.task('T5', 'a claim nobody touched', 'claimed', 'scout', now - 3 * 24 * HOUR, now - 4 * 24 * HOUR);
    t.task('T6', 'archived before landing', 'archived', 'builder', now - 9 * HOUR, now - 10 * HOUR);
    t.task('T7', 'archived after landing', 'archived', 'builder', now - 9 * HOUR, now - 10 * HOUR);
    t.task('T8', 'still in review', 'review', 'builder', now - 2 * HOUR, now - 3 * HOUR);
    t.event('E1', 'T1', 'builder', 'claimed', { claimed_by: 'builder' }, now - 3 * HOUR);
    t.event('E2', 'T1', 'autoland', 'completed', { action: 'merged', auto_accepted: true }, now - HOUR);
    t.event('E3', 'T3', 'autoland', 'completed', { action: 'merged' }, now - HOUR, '/elsewhere');
    t.event('E4', 'T4', 'builder', 'claimed', { claimed_by: 'builder' }, now - 5 * HOUR);
    t.event('E5', 'T4', 'builder', 'claim_released', { released_by: 'builder', previous_claimed_by: 'builder' }, now - 4 * HOUR);
    t.event('E6', 'T5', 'scout', 'claimed', { claimed_by: 'scout' }, now - 3 * 24 * HOUR);
    t.event('E7', 'T6', 'builder', 'claimed', { claimed_by: 'builder' }, now - 9 * HOUR);
    t.event('E8', 'T6', 'builder', 'proof_ready', {}, now - 8 * HOUR);
    t.event('E9', 'T6', 'keshavrao', 'archived', { reason: 'sat untouched' }, now - 6 * HOUR);
    t.event('E10', 'T7', 'builder', 'claimed', { claimed_by: 'builder' }, now - 9 * HOUR);
    t.event('E11', 'T7', 'autoland', 'completed', { action: 'merged' }, now - 8 * HOUR);
    t.event('E12', 'T7', 'keshavrao', 'archived', {}, now - 7 * HOUR);
    t.event('E13', 'T8', 'builder', 'claimed', { claimed_by: 'builder' }, now - 2 * HOUR);
    t.event('E14', 'T8', 'builder', 'proof_ready', {}, now - 90 * 60 * 1000);
    // done with no accept, then tidied away: neither landed nor abandoned
    t.task('T9', 'done without an accept', 'archived', 'builder', now - 9 * HOUR, now - 10 * HOUR);
    t.event('E15', 'T9', 'builder', 'claimed', { claimed_by: 'builder' }, now - 9 * HOUR);
    t.event('E16', 'T9', 'builder', 'completed', { status: 'done' }, now - 8 * HOUR);
    t.event('E17', 'T9', 'keshavrao', 'archived', { reason: 'finished work left the list' }, now - 7 * HOUR);
    t.close();
    const seenAt = now - 2 * 24 * HOUR;
    const seenFile = homeSeenFile(dir, t.ws);
    fs.mkdirSync(path.dirname(seenFile), { recursive: true });
    fs.writeFileSync(seenFile, JSON.stringify({ last_seen_at: seenAt }));

    const res = runBoard(dir, t.dbPath);
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /^front office \| /m);
    assert.match(res.stdout, /, 1 abandoned, 1 waiting on review,\n {2}1 stuck$/m);
    assert.match(res.stdout, /^since you looked \(2d ago\): 2 landed, 1 dropped, 0 sent back, 1 abandoned$/m);
    // T1 and T7 landed, T4 dropped, T6 abandoned, T8 is in review and pending
    assert.match(res.stdout, /^ {2}builder +59 +kadk +landed 2 of 4 +waiting on review 2h$/m);
    // T8 handed in a proof: it waits on review, it is not stuck with the player
    assert.match(res.stdout, /^waiting on review, age since the proof$/m);
    assert.match(res.stdout, /^ {2}builder +2h +[A-Z0-9]+-\d+ +still in review$/m);
    const stuckBlock = (res.stdout.match(/^stuck with the player.*\n((?: {2}.*\n)*)/m) || [])[1] || '';
    assert.doesNotMatch(stuckBlock, /still in review/);
    assert.match(stuckBlock, /a claim nobody touched/);
    assert.match(res.stdout, /^ {2}scout +rookie +- +landed 0 of 0 +stuck 3d$/m);
    assert.match(res.stdout, /^ {2}scout +3d +[A-Z0-9]+-\d+ +a claim nobody touched$/m);
    assert.match(res.stdout, /builder +landed +2h +ship the board$/m);
    assert.match(res.stdout, /builder +dropped +1h +abandoned job$/m);
    assert.doesNotMatch(res.stdout, /other workspace job/);
    assert.doesNotMatch(res.stdout, /AgentXP General Manager/);
    // --board reads the last look but never moves it, and never writes into the workspace.
    assert.equal(JSON.parse(fs.readFileSync(seenFile, 'utf8')).last_seen_at, seenAt);
    assert.equal(fs.existsSync(path.join(t.ws, '.atris', 'state', 'gm-last-seen.json')), false);
  });
});

test('the recap reaches back past the 30 day window to the last look', () => {
  if (!hasNodeSqlite({ NODE_NO_WARNINGS: '1' })) return;
  withTempWorkspace((dir) => {
    const t = makeTaskDb(dir);
    const now = Date.now();
    t.task('OLD', 'landed 35 days ago', 'archived', 'builder', now - 36 * 24 * HOUR, now - 37 * 24 * HOUR);
    t.task('NEW', 'landed today', 'archived', 'builder', now - 3 * HOUR, now - 4 * HOUR);
    t.event('E1', 'OLD', 'builder', 'claimed', { claimed_by: 'builder' }, now - 36 * 24 * HOUR);
    t.event('E2', 'OLD', 'autoland', 'completed', { action: 'merged' }, now - 35 * 24 * HOUR);
    t.event('E3', 'NEW', 'builder', 'claimed', { claimed_by: 'builder' }, now - 3 * HOUR);
    t.event('E4', 'NEW', 'autoland', 'completed', { action: 'merged' }, now - HOUR);
    t.close();
    const board = season.seasonBoard(season.loadSeason(t.ws, { dbPath: t.dbPath, lastSeen: now - 40 * 24 * HOUR, now }));
    assert.equal(board.since_last_look.line, 'since you looked (40d ago): 2 landed, 0 dropped, 0 sent back, 0 abandoned');
    // the roster still rates only the 30 day window
    assert.equal(board.roster[0].landed, 1);
  });
});

test('gm --board --json is read only: no starter task, no db writes', () => {
  if (!hasNodeSqlite({ NODE_NO_WARNINGS: '1' })) return;
  withTempWorkspace((dir) => {
    // one team member and no tasks is exactly what makes plain gm seed a task
    fs.mkdirSync(path.join(dir, 'atris', 'team', 'justin'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'atris', 'team', 'justin', 'START_HERE.md'), '# Justin\n');
    const t = makeTaskDb(dir);
    t.close();
    const before = fs.statSync(t.dbPath).mtimeMs;
    for (const args of [['gm', '--board', '--json'], ['gm', '--board', '--json', '--league']]) {
      const res = runCli(dir, t.dbPath, args);
      assert.equal(res.status, 0, res.stderr);
      const body = JSON.parse(res.stdout);
      assert.equal(body.schema, 'atris.gm_board.v1');
      assert.ok(body.season && Array.isArray(body.season.roster));
      assert.equal('league' in body, args.includes('--league'));
    }
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(t.dbPath, { readOnly: true });
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM tasks').get().n, 0);
    db.close();
    assert.equal(fs.statSync(t.dbPath).mtimeMs, before);
  });
});

test('u only releases when the claim is still stuck at the moment of release', () => {
  if (!hasNodeSqlite({ NODE_NO_WARNINGS: '1' })) return;
  withTempWorkspace((dir) => {
    const t = makeTaskDb(dir);
    const now = Date.now();
    t.task('STALE', 'sat for days', 'claimed', 'scout', now - 3 * 24 * HOUR, now - 4 * 24 * HOUR);
    t.event('E1', 'STALE', 'scout', 'claimed', { claimed_by: 'scout' }, now - 3 * 24 * HOUR);
    t.task('RESUMED', 'holder came back', 'claimed', 'scout', now - 3 * 24 * HOUR, now - 4 * 24 * HOUR);
    t.event('E2', 'RESUMED', 'scout', 'claimed', { claimed_by: 'scout' }, now - 3 * 24 * HOUR);
    t.event('E3', 'RESUMED', 'scout', 'message', { note: 'back on it' }, now - 60 * 1000);
    t.task('HANDED', 'someone else took it', 'claimed', 'builder', now - 3 * 24 * HOUR, now - 4 * 24 * HOUR);
    t.event('E4', 'HANDED', 'builder', 'claimed', { claimed_by: 'builder' }, now - 3 * 24 * HOUR);
    t.task('LET-GO', 'already released', 'open', null, null, now - 4 * 24 * HOUR);
    t.event('E5', 'LET-GO', 'scout', 'claimed', { claimed_by: 'scout' }, now - 3 * 24 * HOUR);
    t.close();
    const opts = { dbPath: t.dbPath, now };
    assert.equal(season.stillStuck('STALE', 'scout', opts), true);
    assert.equal(season.stillStuck('RESUMED', 'scout', opts), false);
    assert.equal(season.stillStuck('HANDED', 'scout', opts), false);
    assert.equal(season.stillStuck('LET-GO', 'scout', opts), false);
    assert.equal(season.stillStuck('MISSING', 'scout', opts), false);
    // the action u builds carries what to recheck
    const action = playAction('u', { name: 'CLI-1', stuck: [{ task_id: 'STALE', ref: 'CLI-1', member: 'scout' }] });
    assert.deepEqual(action.recheck, { task_id: 'STALE', member: 'scout' });
  });
});

test('two claims in the same millisecond credit the later claim by version', () => {
  if (!hasNodeSqlite({ NODE_NO_WARNINGS: '1' })) return;
  withTempWorkspace((dir) => {
    const t = makeTaskDb(dir);
    const at = Date.now() - 5 * HOUR;
    t.task('T1', 'same moment job', 'archived', 'beta', at, at - HOUR);
    // alpha claims and lets go, beta claims, all in one millisecond; ids sort
    // so a timestamp-only lookup would pick alpha.
    t.event('Z-alpha-claim', 'T1', 'alpha', 'claimed', { claimed_by: 'alpha' }, at);
    t.event('Z-alpha-release', 'T1', 'alpha', 'claim_released', { released_by: 'alpha', previous_claimed_by: 'alpha' }, at);
    t.event('A-beta-claim', 'T1', 'beta', 'claimed', { claimed_by: 'beta' }, at);
    t.event('E-land', 'T1', 'autoland', 'completed', { action: 'merged', auto_accepted: true }, at + 2 * HOUR);
    t.close();
    const loaded = season.loadSeason(t.ws, { dbPath: t.dbPath });
    const landed = loaded.outcomes.find(o => o.kind === 'landed');
    assert.equal(landed.member, 'beta');
    assert.equal(landed.claim_id, 'A-beta-claim');
    assert.equal(landed.claimed_at, at);
    assert.equal(loaded.outcomes.some(o => o.kind === 'dropped'), false);
  });
});

// ---- league ---------------------------------------------------------------

test('club roots leave out temp scratch runs and agent worktrees', () => {
  assert.equal(season.isClubRoot('/Users/k/arena/project-obelisk'), true);
  assert.equal(season.isClubRoot('/Users/k/arena/math-lab/families/007-records'), true);
  assert.equal(season.isClubRoot('/private/tmp/pr-runs/r1'), false);
  assert.equal(season.isClubRoot('/private/tmp/push-race/fleet'), false);
  assert.equal(season.isClubRoot('/private/tmp/atris-approve-MMPK'), false);
  assert.equal(season.isClubRoot('/tmp'), false);
  assert.equal(season.isClubRoot(path.join(os.tmpdir(), 'atris-review-lane-test-abc')), false);
  assert.equal(season.isClubRoot('/Users/k/arena/.agent-worktrees/atris-cli/architect-job-20261014'), false);
  assert.equal(season.isClubRoot('/Users/k/arena/atrisos-backend/.agent-worktrees/prod-ready'), false);
  assert.equal(season.isClubRoot('/Users/k/arena/atris-cli/.claude/worktrees/agent-a1'), false);
  assert.equal(season.isClubRoot(''), false);
  assert.equal(season.isClubRoot('relative/path'), false);
});

function club(root, outcomes = [], { claims = [], lastEventAt = 0 } = {}) {
  return { root, outcomes, claims, last_event_at: lastEventAt };
}

test('league rows rate each club over all its jobs and name the best non-rookie', () => {
  const outcomes = [
    play('ace', 'landed', NOW - 3 * HOUR), play('ace', 'landed', NOW - 4 * HOUR), play('ace', 'landed', NOW - 5 * HOUR),
    play('mid', 'landed', NOW - 40 * HOUR), play('mid', 'dropped', NOW - 41 * HOUR), play('mid', 'dropped', NOW - 6 * 24 * HOUR),
    play('kid', 'landed', NOW - 2 * HOUR),
  ];
  const [row] = season.leagueRows([club('/w/alpha', outcomes, {
    claims: [claim('mid', 2 * 24 * HOUR), claim('ace', HOUR)],
    lastEventAt: NOW - 20 * 60 * 1000,
  })], NOW);
  assert.equal(row.club, 'alpha');
  assert.equal(row.ovr, 66);
  assert.equal(row.landed_week, 5);
  assert.equal(row.landed_30d, 5);
  assert.equal(row.dropped_30d, 2);
  assert.equal(row.stuck, 1);
  assert.equal(row.last_play, '20m');
  assert.deepEqual(row.best_player, { name: 'ace', ovr: 76 });
});

test('league sorts by landed this week, then ovr with rookies last, then recent activity', () => {
  const landedNow = n => Array.from({ length: n }, (_, i) => play(`m${i}`, 'landed', NOW - (i + 1) * HOUR));
  const strong = [...[1, 2, 3].map(i => play('a', 'landed', MONDAY - i * 24 * HOUR))];
  const weak = [play('b', 'landed', MONDAY - 2 * HOUR), play('b', 'dropped', MONDAY - 3 * HOUR), play('b', 'dropped', MONDAY - 4 * HOUR)];
  const rows = season.leagueRows([
    club('/w/rookie-old', [], { lastEventAt: NOW - 9 * 24 * HOUR }),
    club('/w/weak', weak),
    club('/w/busy', landedNow(2)),
    club('/w/strong', strong),
    club('/w/rookie-new', [], { lastEventAt: NOW - HOUR }),
  ], NOW);
  assert.deepEqual(rows.map(r => r.club), ['busy', 'strong', 'weak', 'rookie-new', 'rookie-old']);
  assert.equal(rows[0].landed_week, 2);
  assert.equal(rows[3].ovr, null);
  assert.equal(rows[3].best_player, null);
});

test('league last play shows the newest task event in minutes, hours, or days', () => {
  const rows = season.leagueRows([
    club('/w/a', [play('x', 'took', NOW - 3 * 24 * HOUR)], { lastEventAt: NOW - 4 * 60 * 1000 }),
    club('/w/b', [play('x', 'took', NOW - 7 * HOUR)], { lastEventAt: NOW - 4 * 24 * HOUR }),
    club('/w/c', [], { lastEventAt: NOW - 4 * 24 * HOUR }),
    club('/w/d', [], {}),
  ], NOW);
  const byClub = Object.fromEntries(rows.map(r => [r.club, r.last_play]));
  assert.deepEqual(byClub, { a: '4m', b: '7h', c: '4d', d: '-' });
});

test('clubs with the same folder name get parent folders until the label is unique', () => {
  const rows = season.leagueRows([club('/w/one/referee'), club('/w/two/referee'), club('/w/solo')], NOW);
  assert.deepEqual(rows.map(r => r.club).sort(), ['one/referee', 'solo', 'two/referee']);
  const deep = season.leagueRows([club('/one/common/app'), club('/two/common/app'), club('/x/app2')], NOW);
  assert.deepEqual(deep.map(r => r.club).sort(), ['app2', 'one/common/app', 'two/common/app']);
});

test('league renders a header, one row per club, a cap, and the key', () => {
  const rows = season.leagueRows([
    club('/w/project-obelisk', [play('integrator', 'landed', NOW - HOUR), play('integrator', 'landed', NOW - 2 * HOUR), play('integrator', 'landed', NOW - 3 * HOUR)], { lastEventAt: NOW - 4 * 60 * 1000 }),
    ...Array.from({ length: 24 }, (_, i) => club(`/w/quiet-${i}`, [], { lastEventAt: NOW - (i + 1) * 24 * HOUR })),
  ], NOW);
  const lines = renderLeagueLines({ now: NOW, days: 30, rows, error: null });
  const text = lines.join('\n');
  assert.equal(lines[0], 'league | 30 days | 25 clubs');
  assert.match(text, /^ {2}club +ovr +week +30d +drop +aband +stuck +last +best player$/m);
  assert.match(text, /^ {2}project-obelisk +76 +3 +3 +0 +0 +0 +4m +integrator 76$/m);
  assert.match(text, /^ {2}quiet-0 +rookie +0 +0 +0 +0 +0 +1d +-$/m);
  assert.match(text, /and 5 more clubs/);
  assert.ok(lines.length <= 40, `league is ${lines.length} rows`);
  assert.doesNotMatch(text, /—/);
  assert.match(renderLeagueLines({ now: NOW, days: 30, rows, error: null }, { interactive: true }).join('\n'), /g back to the club {2}c switch club/);
});

test('c picks a club by unique label or folder name, and refuses an ambiguous one', () => {
  const rows = [{ club: 'one/referee', root: '/w/one/referee' }, { club: 'atris-cli', root: '/w/atris-cli' }];
  assert.deepEqual(pickClub('Atris-CLI', rows), { root: '/w/atris-cli' });
  assert.deepEqual(pickClub('one/referee', rows), { root: '/w/one/referee' });
  assert.deepEqual(pickClub('referee', rows), { root: '/w/one/referee' });
  assert.equal(pickClub('nope', rows), null);
  assert.equal(pickClub('', rows), null);
  const twins = season.leagueRows([club('/one/common/app'), club('/two/common/app')], NOW);
  assert.deepEqual(pickClub('app', twins), { ambiguous: twins.map(r => r.club) });
  assert.deepEqual(pickClub('two/common/app', twins), { root: '/two/common/app' });
});

test('league loader groups plays by workspace and skips folders that are not clubs', () => {
  if (!hasNodeSqlite({ NODE_NO_WARNINGS: '1' })) return;
  withTempWorkspace((dir) => {
    const t = makeTaskDb(dir);
    const alpha = path.join(dir, 'alpha');
    const beta = path.join(dir, 'beta');
    const scratch = path.join(dir, 'scratch');
    for (const folder of [alpha, beta, scratch]) fs.mkdirSync(folder, { recursive: true });
    const now = Date.now();
    t.task('A1', 'alpha job', 'archived', 'ace', now - 3 * HOUR, now - 4 * HOUR, alpha);
    t.task('B1', 'beta job', 'claimed', 'bee', now - 3 * 24 * HOUR, now - 4 * 24 * HOUR, beta);
    t.task('S1', 'scratch job', 'archived', 'ace', now - 3 * HOUR, now - 4 * HOUR, scratch);
    t.event('E1', 'A1', 'ace', 'claimed', { claimed_by: 'ace' }, now - 3 * HOUR, alpha);
    t.event('E2', 'A1', 'autoland', 'completed', { action: 'merged', auto_accepted: true }, now - HOUR, alpha);
    t.event('E3', 'B1', 'bee', 'claimed', { claimed_by: 'bee' }, now - 3 * 24 * HOUR, beta);
    t.event('E4', 'S1', 'autoland', 'completed', { action: 'merged' }, now - HOUR, scratch);
    t.event('E5', 'A1', 'ace', 'gone', {}, now - 40 * 24 * HOUR, path.join(dir, 'old'));
    t.close();
    const league = season.loadLeague({ dbPath: t.dbPath, now, isClub: root => root !== scratch });
    const all = season.leagueRows(league.clubs, now);
    assert.deepEqual(all.map(r => r.club), ['alpha', 'beta']);
    assert.equal(all[0].landed_30d, 1);
    assert.equal(all[0].last_play, '1h');
    assert.equal(all[1].stuck, 1);
    assert.equal(all[1].last_play, '3d');
    // both clubs finished fewer than 3 jobs, so the table hides them
    const board = season.leagueBoard(league);
    assert.deepEqual(board.rows, []);
    assert.equal(board.hidden, 2);
    assert.deepEqual(board.hidden_clubs.map(c => c.club), ['alpha', 'beta']);
  });
});

test('league hides clubs under 3 finished jobs and says how many', () => {
  const busy = [
    play('a', 'landed', NOW - HOUR), play('a', 'abandoned', NOW - 2 * HOUR), play('a', 'dropped', NOW - 3 * HOUR),
  ];
  const board = season.leagueBoard({
    now: NOW,
    clubs: [club('/w/busy', busy), club('/w/two', busy.slice(0, 2)), club('/w/none', [], { lastEventAt: NOW - HOUR })],
  });
  assert.deepEqual(board.rows.map(r => r.club), ['busy']);
  assert.equal(board.rows[0].abandoned_30d, 1);
  assert.equal(board.hidden, 2);
  const text = renderLeagueLines(board).join('\n');
  assert.match(text, /^league \| 30 days \| 1 clubs$/m);
  assert.match(text, /^ {2}2 quiet clubs hidden \(under 3 finished jobs in 30 days\)$/m);
  assert.match(text, /^ {2}busy +55 +1 +1 +1 +1 +0 /m);
});

test('gm --league --board prints the league once and exits 0', () => {
  if (!hasNodeSqlite({ NODE_NO_WARNINGS: '1' })) return;
  withTempWorkspace((dir) => {
    const t = makeTaskDb(dir);
    t.close();
    const res = runCli(dir, t.dbPath, ['gm', '--league', '--board']);
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /^league \| 30 days \| 0 clubs$/m);
    assert.match(res.stdout, /no club finished 3 or more jobs/);
  });
});

// ---- replay ---------------------------------------------------------------

test('since parses spans, last-seen, and falls back to 12 hours', () => {
  const seen = NOW - 30 * HOUR;
  assert.deepEqual(season.parseSince('12h', { now: NOW }), { since: NOW - 12 * HOUR, label: '12h' });
  assert.deepEqual(season.parseSince('2d', { now: NOW }), { since: NOW - 48 * HOUR, label: '2d' });
  assert.deepEqual(season.parseSince('30m', { now: NOW }), { since: NOW - 30 * 60 * 1000, label: '30m' });
  assert.deepEqual(season.parseSince('last-seen', { now: NOW, lastSeen: seen }), { since: seen, label: 'your last look' });
  assert.deepEqual(season.parseSince(undefined, { now: NOW, lastSeen: seen }), { since: seen, label: 'your last look' });
  assert.equal(season.parseSince(undefined, { now: NOW }).since, NOW - 12 * HOUR);
  assert.equal(season.parseSince('last-seen', { now: NOW }).since, NOW - 12 * HOUR);
  assert.equal(season.parseSince('soon', { now: NOW }), null);
  assert.equal(season.parseSince('0h', { now: NOW }), null);
});

test('replay speed fits the window in about 75s within the per-play bounds', () => {
  assert.equal(season.replayDelayMs(0), 0);
  assert.equal(season.replayDelayMs(1), 1500);
  assert.equal(season.replayDelayMs(2), 1500);
  assert.equal(season.replayDelayMs(40), 1500);
  assert.equal(season.replayDelayMs(100), 750);
  assert.equal(season.replayDelayMs(500), 150);
  assert.equal(season.replayDelayMs(5000), 150);
  assert.equal(season.replayDelayMs(100, 2), 375);
  for (const n of [1, 2, 7, 40, 100, 499, 501, 5000]) {
    const per = season.replayDelayMs(n);
    assert.ok(per >= 150, `${n} plays: ${per}ms each`);
    assert.ok(per * n >= 1500, `${n} plays: ${per * n}ms total`);
  }
});

function replayPlays() {
  return [
    play('builder', 'took', NOW - 10 * HOUR, { title: 'ship it', club: 'cli' }),
    play('scout', 'took', NOW - 9 * HOUR, { title: 'look', club: 'web' }),
    play('builder', 'landed', NOW - 8 * HOUR, { title: 'ship it', club: 'cli' }),
    play('scout', 'dropped', NOW - 7 * HOUR, { title: 'look', club: 'web' }),
    play('builder', 'sent_back', NOW - 6 * HOUR, { title: 'redo', club: 'cli' }),
    play('builder', 'abandoned', NOW - 5 * HOUR, { title: 'old', club: 'cli' }),
    play('scout', 'landed', NOW - 4 * HOUR, { title: 'look again', club: 'web' }),
    play('builder', 'landed', NOW - 3 * HOUR, { title: 'ship more', club: 'cli' }),
  ];
}

test('a replay frame holds running tallies, a six-play ticker, and a +1 on a landing', () => {
  const plays = replayPlays();
  const first = season.replayFrame(plays, 0);
  assert.deepEqual(first.rows.map(r => r.key), ['builder', 'scout']);
  assert.deepEqual(first.rows.map(r => [r.landed, r.dropped, r.sent_back, r.abandoned]), [[0, 0, 0, 0], [0, 0, 0, 0]]);
  assert.equal(first.ticker.length, 1);
  assert.equal(first.at, NOW - 10 * HOUR);

  const landing = season.replayFrame(plays, 2);
  assert.equal(landing.rows[0].landed, 1);
  assert.equal(landing.rows[0].bump, true);
  assert.equal(landing.rows[1].bump, false);

  const last = season.replayFrame(plays, plays.length - 1);
  assert.deepEqual(last.rows.map(r => [r.key, r.landed, r.dropped, r.sent_back, r.abandoned]), [['builder', 2, 0, 1, 1], ['scout', 1, 1, 0, 0]]);
  assert.equal(last.ticker.length, 6);
  assert.equal(last.ticker[0].newest, true);
  assert.equal(last.ticker[0].title, 'ship more');
  assert.ok(last.ticker.slice(1).every(p => !p.newest));
  assert.equal(last.index, 7);
  assert.equal(last.total, 8);

  const clubs = season.replayFrame(plays, plays.length - 1, { byClub: true });
  assert.deepEqual(clubs.rows.map(r => [r.key, r.landed]), [['cli', 2], ['web', 1]]);

  const empty = season.replayFrame([], 0);
  assert.deepEqual([empty.rows, empty.ticker, empty.at, empty.total], [[], [], null, 0]);
});

test('the replay summary totals the window and names the jams', () => {
  const plays = replayPlays();
  assert.equal(season.replaySummary(plays, { since: NOW - 12 * HOUR, now: NOW, stuck: [{ member: 'builder' }] }),
    'night total: 3 landed, 1 dropped, 1 sent back, 1 abandoned, 1 stuck jam at builder');
  assert.equal(season.replaySummary(plays, { since: NOW - 3 * 24 * HOUR, now: NOW, stuck: [] }),
    'window total: 3 landed, 1 dropped, 1 sent back, 1 abandoned, no stuck jams');
});

test('a replay frame renders a clock, tallies with +1, and the newest play marked', () => {
  const plays = replayPlays();
  const frame = season.replayFrame(plays, 2);
  const lines = renderReplayFrameLines(frame, { since: NOW - 12 * HOUR, now: NOW, interactive: true });
  const text = lines.join('\n');
  assert.equal(lines[0], 'replaying 12:00 am to now, at 4:00 am (play 3 of 8)');
  assert.match(text, /^ {2}name +landed +dropped +sent back +abandoned$/m);
  assert.match(text, /^ {2}builder +1 +0 +0 +0 +\+1$/m);
  assert.match(text, /^ {2}scout +0 +0 +0 +0$/m);
  assert.match(text, /^> 4:00 am +builder +landed +ship it$/m);
  assert.match(text, /^ {2}2:00 am +builder +took +ship it$/m);
  assert.match(text, /space pause {2}f faster {2}q quit/);
  assert.doesNotMatch(text, /\u001b/);
  const paused = renderReplayFrameLines(frame, { since: NOW - 12 * HOUR, now: NOW, paused: true })[0];
  assert.match(paused, /, paused\)$/);
});

test('plain replay lines list every play in order', () => {
  const lines = replayPlainLines(replayPlays(), { now: NOW });
  assert.equal(lines.length, 8);
  assert.match(lines[0], /^2:00 am +builder +took +ship it$/);
  assert.match(lines[4], /^6:00 am +builder +sent back +redo$/);
  assert.match(lines[5], /^7:00 am +builder +abandoned +old$/);
  const league = replayPlainLines(replayPlays(), { now: NOW, byClub: true });
  assert.match(league[1], /^3:00 am +web: scout +took +look$/);
});

test('runReplay draws every frame in place and q stops it early', async () => {
  const plays = replayPlays();
  let out = '';
  const done = await runReplay({ plays, since: NOW - 12 * HOUR, now: NOW, speed: 1000 }, {
    write: (text) => { out += text; },
    poll: () => [],
    interactive: false,
  });
  assert.equal(done, 'done');
  assert.ok(out.startsWith('\u001b[2J'));
  assert.equal((out.match(/\u001b\[H/g) || []).length, plays.length + 1);
  assert.match(out, /play 8 of 8/);
  let calls = 0;
  let quitOut = '';
  const quit = await runReplay({ plays, since: NOW - 12 * HOUR, now: NOW }, {
    write: (text) => { quitOut += text; },
    poll: () => (++calls === 2 ? ['q'] : []),
    interactive: false,
  });
  assert.equal(quit, 'quit');
  assert.doesNotMatch(quitOut, /play 8 of 8/);
});

test('gm replay --plain prints plays from a real db in order, then the total', () => {
  if (!hasNodeSqlite({ NODE_NO_WARNINGS: '1' })) return;
  withTempWorkspace((dir) => {
    const t = makeTaskDb(dir);
    const now = Date.now();
    t.task('T1', 'ship the board', 'archived', 'builder', now - 3 * HOUR, now - 4 * HOUR);
    t.task('T2', 'too old to replay', 'archived', 'builder', now - 5 * 24 * HOUR, now - 6 * 24 * HOUR);
    t.event('E1', 'T1', 'builder', 'claimed', { claimed_by: 'builder' }, now - 3 * HOUR);
    t.event('E2', 'T1', 'autoland', 'completed', { action: 'merged' }, now - HOUR);
    t.event('E3', 'T2', 'builder', 'claimed', { claimed_by: 'builder' }, now - 5 * 24 * HOUR);
    t.close();
    for (const args of [['gm', 'replay', '--since', '2d', '--plain', '--workspace', dir], ['gm', 'replay', '--since', '2d', '--workspace', dir]]) {
      const res = runCli(dir, t.dbPath, args);
      assert.equal(res.status, 0, res.stderr);
      const lines = res.stdout.trim().split('\n');
      assert.match(lines[0], /^replay of .+ since .+ \(2d\), 2 plays$/);
      assert.match(lines[1], /builder +took +ship the board$/);
      assert.match(lines[2], /builder +landed +ship the board$/);
      assert.equal(lines[3], 'window total: 1 landed, 0 dropped, 0 sent back, 0 abandoned, no stuck jams');
      assert.doesNotMatch(res.stdout, /too old to replay|\u001b/);
    }
  });
});

test('gm replay with nothing in the window says so and exits 0', () => {
  if (!hasNodeSqlite({ NODE_NO_WARNINGS: '1' })) return;
  withTempWorkspace((dir) => {
    const t = makeTaskDb(dir);
    t.close();
    const res = runCli(dir, t.dbPath, ['gm', 'replay', '--since', '12h', '--plain', '--workspace', dir]);
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout.trim(), /^nothing happened since .+(am|pm)$/);
    const bad = runCli(dir, t.dbPath, ['gm', 'replay', '--since', 'soon', '--workspace', dir]);
    assert.equal(bad.status, 1);
    assert.match(bad.stderr, /--since takes a span/);
  });
});

// ---- third review ---------------------------------------------------------

test('gm <member> with --board, --league, or --json only reads and never wakes', () => {
  if (!hasNodeSqlite({ NODE_NO_WARNINGS: '1' })) return;
  withTempWorkspace((dir) => {
    const memberDir = path.join(dir, 'atris', 'team', 'alice');
    fs.mkdirSync(memberDir, { recursive: true });
    fs.writeFileSync(path.join(memberDir, 'MEMBER.md'), '---\nname: alice\nrole: Test Navigator\n---\n# Alice\n');
    const t = makeTaskDb(dir);
    t.close();
    for (const args of [['gm', 'alice', '--board', '--json'], ['gm', 'alice', '--board'], ['gm', 'alice', '--league', '--board']]) {
      const res = runCli(dir, t.dbPath, args);
      assert.equal(res.status, 0, res.stderr);
      assert.doesNotMatch(res.stdout + res.stderr, /waking up|is asleep/i, args.join(' '));
      if (args.includes('--json')) assert.equal(JSON.parse(res.stdout).schema, 'atris.gm_board.v1');
    }
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(t.dbPath, { readOnly: true });
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM tasks').get().n, 0);
    db.close();
  });
});

test('a reopen ends the claim, so a later archive is not also the holder abandon', () => {
  if (!hasNodeSqlite({ NODE_NO_WARNINGS: '1' })) return;
  withTempWorkspace((dir) => {
    const t = makeTaskDb(dir);
    const now = Date.now();
    t.task('R1', 'reopened then tidied', 'archived', null, null, now - 10 * HOUR);
    t.event('E1', 'R1', 'builder', 'claimed', { claimed_by: 'builder' }, now - 9 * HOUR);
    t.event('E2', 'R1', 'builder', 'proof_ready', {}, now - 8.5 * HOUR);
    t.event('E3', 'R1', 'keshavrao', 'reopened', {}, now - 8 * HOUR);
    t.event('E4', 'R1', 'keshavrao', 'archived', { reason: 'not needed' }, now - 6 * HOUR);
    // a fresh claim after the reopen that is archived unlanded is that claim's abandon
    t.task('R2', 'reopened, reclaimed, tidied', 'archived', null, null, now - 10 * HOUR);
    t.event('F1', 'R2', 'builder', 'claimed', { claimed_by: 'builder' }, now - 7.5 * HOUR);
    t.event('F2', 'R2', 'keshavrao', 'reopened', {}, now - 7 * HOUR);
    t.event('F3', 'R2', 'scout', 'claimed', { claimed_by: 'scout' }, now - 6.5 * HOUR);
    t.event('F4', 'R2', 'keshavrao', 'archived', {}, now - 5 * HOUR);
    t.close();
    const loaded = season.loadSeason(t.ws, { dbPath: t.dbPath, now });
    assert.deepEqual(loaded.outcomes.map(o => `${o.task_id}:${o.member}:${o.kind}`), [
      'R1:builder:took',
      'R1:builder:sent_back',
      'R2:builder:took',
      'R2:builder:sent_back',
      'R2:scout:took',
      'R2:scout:abandoned',
    ]);
  });
});

// ---- player card ------------------------------------------------------------

test('weekly ratings use the honest formula per monday-to-monday week, oldest first', () => {
  const at = (m, d, h = 12) => new Date(2026, m, d, h).getTime();
  const rows = [
    play('a', 'landed', at(8, 29)),
    play('a', 'landed', at(9, 6)), play('a', 'landed', at(9, 7)), play('a', 'dropped', at(9, 8)),
    play('a', 'landed', at(9, 12, 0)), play('a', 'landed', at(9, 14)), play('a', 'landed', new Date(2026, 9, 18, 23, 59).getTime()),
    play('a', 'took', at(9, 15)),
    play('a', 'landed', new Date(2026, 9, 19, 0, 0).getTime()),
  ];
  assert.deepEqual(season.weeklyRatings(rows, NOW), [null, null, null, 64, 76, null]);
  assert.equal(season.weeklyRatings(rows, NOW, 2).length, 2);
});

test('median landing hours ignore other outcomes and handle odd, even, and none', () => {
  const landed = (h, i) => play('a', 'landed', NOW - i * HOUR, { claimed_at: NOW - i * HOUR - h * HOUR });
  assert.equal(season.medianLandingHours([landed(1, 1), landed(10, 2), landed(3, 3), play('a', 'dropped', NOW, { claimed_at: NOW - 99 * HOUR })]), 3);
  assert.equal(season.medianLandingHours([landed(1, 1), landed(3, 2)]), 2);
  assert.equal(season.medianLandingHours([play('a', 'landed', NOW)]), null);
  assert.equal(season.medianLandingHours([]), null);
});

test('scouting names the most common miss over the last 30 finished, or a clean sheet', () => {
  const many = (kind, n, offset) => Array.from({ length: n }, (_, i) => play('a', kind, offset + i));
  assert.equal(season.scoutingLine([...many('landed', 5, 0), ...many('took', 3, 10)]), 'clean sheet: landed all 5 of its last 5 finished');
  assert.equal(season.scoutingLine([...many('landed', 19, 0), ...many('dropped', 9, 100), ...many('abandoned', 2, 200)]), 'drops jobs: 9 of last 30 finished');
  assert.equal(season.scoutingLine([...many('dropped', 20, 0), ...many('landed', 25, 100), ...many('abandoned', 5, 200)]), 'abandons jobs: 5 of last 30 finished');
  assert.equal(season.scoutingLine([...many('sent_back', 2, 0), ...many('landed', 3, 10)]), 'gets sent back: 2 of last 5 finished');
  assert.equal(season.scoutingLine([play('a', 'took', 1)]), 'no finished jobs to scout yet');
});

test('close names find typos, prefixes, and contained names', () => {
  const names = ['builder', 'auto-improver', 'codex-executor', 'executor', 'architect'];
  assert.deepEqual(season.closeNames('biulder', names), ['builder']);
  assert.deepEqual(season.closeNames('exec', names), ['executor', 'codex-executor']);
  assert.deepEqual(season.closeNames('zzzzzz', names), []);
});

function cardSeason() {
  return {
    workspace_name: 'demo',
    now: NOW,
    outcomes: [
      play('builder', 'took', NOW - 40 * HOUR, { title: 'ship the board' }),
      play('builder', 'landed', NOW - 30 * HOUR, { claimed_at: NOW - 40 * HOUR, title: 'ship the board' }),
      play('builder', 'landed', NOW - 20 * HOUR, { claimed_at: NOW - 22 * HOUR, title: 'fix the loader' }),
      play('builder', 'dropped', NOW - 10 * HOUR, { title: 'tidy the help' }),
      play('builder', 'landed', NOW - 50 * 24 * HOUR, { title: 'too old for 30 days' }),
      play('scout', 'landed', NOW - HOUR, { title: 'not builder' }),
    ],
    claims: [{ task_id: 'T1', ref: 'CLI-1', title: 'map the old flags', member: 'builder', last_event_at: NOW - 3 * 24 * HOUR }],
    missions: [],
    asleep: ['builder'],
  };
}

test('a member card holds status, ovr, weekly line, record, median, scouting, and plays', () => {
  const card = season.memberCard('builder', cardSeason(), { role: 'Builder', engine: null, now: NOW });
  assert.equal(card.awake, false);
  assert.deepEqual(card.status, { state: 'stuck 3d', title: 'map the old flags' });
  const handedIn = { ...cardSeason(), claims: [], reviews: [{ member: 'builder', title: 'fix the loader', since: NOW - 2 * HOUR }] };
  assert.deepEqual(season.memberCard('builder', handedIn).status, { state: 'waiting on review 2h', title: 'fix the loader' });
  assert.equal(card.ovr, 64);
  assert.deepEqual(card.record_30d, { landed: 2, dropped: 1, sent_back: 0, abandoned: 0 });
  assert.equal(card.median_landing_hours, 6);
  assert.equal(card.scouting, 'drops jobs: 1 of last 4 finished');
  assert.equal(card.last_plays.length, 5);
  assert.equal(card.last_plays[0].outcome, 'dropped');
  assert.ok(card.last_plays.every(p => p.title !== 'not builder'));

  const lines = renderCardLines(card);
  const text = lines.join('\n');
  assert.equal(lines[0], 'card | builder | demo');
  assert.equal(lines[1], 'role: Builder | asleep | stuck 3d: map the old flags');
  assert.match(text, /^ovr 64 \| last 6 weeks, oldest first: - - - - - 64$/m);
  assert.match(text, /^record 30d: 2 landed, 1 dropped, 0 sent back, 0 abandoned \| median 6h from claim to landing$/m);
  assert.match(text, /^engine: not recorded$/m);
  assert.match(text, /^scouting: drops jobs: 1 of last 4 finished$/m);
  assert.match(text, /^ {2}2:00 am +dropped +tidy the help$/m);
  assert.doesNotMatch(text, /—/);
  const withEngine = renderCardLines({ ...card, role: null, engine: { engine: 'claude', model: 'claude-opus-5-5', source: '~/.atris/ROSTER.md line 31' } }).join('\n');
  assert.match(withEngine, /^role: not recorded \|/m);
  assert.match(withEngine, /^engine: claude \(claude-opus-5-5\), from ~\/\.atris\/ROSTER\.md line 31$/m);
});

test('gm card reads a real db: role and engine from MEMBER.md, missing MEMBER.md, unknown member', () => {
  if (!hasNodeSqlite({ NODE_NO_WARNINGS: '1' })) return;
  withTempWorkspace((dir) => {
    const memberDir = path.join(dir, 'atris', 'team', 'builder');
    fs.mkdirSync(memberDir, { recursive: true });
    fs.writeFileSync(path.join(memberDir, 'MEMBER.md'), '---\nname: builder\nrole: Builder\nengine: codex\nmodel: gpt-5.6\n---\n# Builder\n');
    const t = makeTaskDb(dir);
    const now = Date.now();
    t.task('T1', 'ship the board', 'archived', 'builder', now - 3 * HOUR, now - 4 * HOUR);
    t.event('E1', 'T1', 'builder', 'claimed', { claimed_by: 'builder' }, now - 3 * HOUR);
    t.event('E2', 'T1', 'autoland', 'completed', { action: 'merged' }, now - HOUR);
    t.task('T2', 'a job by a member with no card', 'archived', 'ghost', now - 3 * HOUR, now - 4 * HOUR);
    t.event('E3', 'T2', 'ghost', 'claimed', { claimed_by: 'ghost' }, now - 3 * HOUR);
    t.close();

    const card = runCli(dir, t.dbPath, ['gm', 'card', 'builder', '--workspace', dir]);
    assert.equal(card.status, 0, card.stderr);
    assert.match(card.stdout, /^card \| builder \| /m);
    assert.match(card.stdout, /^role: Builder \| awake \| idle$/m);
    assert.match(card.stdout, /^engine: codex \(gpt-5\.6\), from atris\/team\/builder\/MEMBER\.md$/m);
    assert.match(card.stdout, /^record 30d: 1 landed, 0 dropped, 0 sent back, 0 abandoned \| median 2h from claim to landing$/m);

    const ghost = runCli(dir, t.dbPath, ['gm', 'card', 'ghost', '--workspace', dir, '--json']);
    assert.equal(ghost.status, 0, ghost.stderr);
    const body = JSON.parse(ghost.stdout);
    assert.equal(body.schema, 'atris.gm_card.v1');
    assert.equal(body.role, null);
    assert.equal(body.last_plays[0].outcome, 'took');

    const unknown = runCli(dir, t.dbPath, ['gm', 'card', 'biulder', '--workspace', dir]);
    assert.equal(unknown.status, 1);
    assert.match(unknown.stderr, /no member called "biulder"/);
    assert.match(unknown.stderr, /close names: builder/);
    assert.equal(unknown.stdout, '');
  });
});

// ---- fourth review --------------------------------------------------------

test('league replay keeps same-named clubs apart with the league labels', () => {
  if (!hasNodeSqlite({ NODE_NO_WARNINGS: '1' })) return;
  withTempWorkspace((dir) => {
    const t = makeTaskDb(dir);
    const one = path.join(dir, 'one', 'app');
    const two = path.join(dir, 'two', 'app');
    const now = Date.now();
    t.task('A', 'first app job', 'archived', 'builder', now - 3 * HOUR, now - 4 * HOUR, one);
    t.task('B', 'second app job', 'archived', 'builder', now - 3 * HOUR, now - 4 * HOUR, two);
    t.event('E1', 'A', 'builder', 'claimed', { claimed_by: 'builder' }, now - 3 * HOUR, one);
    t.event('E2', 'A', 'autoland', 'completed', { action: 'merged' }, now - 2 * HOUR, one);
    t.event('E3', 'B', 'builder', 'claimed', { claimed_by: 'builder' }, now - 3 * HOUR, two);
    t.close();
    const model = season.loadReplay({ since: now - 12 * HOUR, now, dbPath: t.dbPath, league: true, isClub: root => root === one || root === two });
    assert.deepEqual([...new Set(model.plays.map(p => p.club))].sort(), ['one/app', 'two/app']);
    const frame = season.replayFrame(model.plays, model.plays.length - 1, { byClub: true });
    assert.deepEqual(frame.rows.map(r => [r.key, r.landed]).sort(), [['one/app', 1], ['two/app', 0]]);
  });
});

test('an unreadable task db exits 1 on board, league, board json, card, and replay', () => {
  withTempWorkspace((dir) => {
    const dbPath = path.join(dir, 'tasks.db');
    fs.writeFileSync(dbPath, 'this is not a sqlite database, just text that is long enough to fill a header page\n'.repeat(20));
    const runs = [
      ['gm', '--board', '--workspace', dir],
      ['gm', '--league', '--board'],
      ['gm', '--board', '--json', '--workspace', dir],
      ['gm', 'card', 'builder', '--workspace', dir],
      ['gm', 'replay', '--since', '2d', '--plain', '--workspace', dir],
    ];
    for (const args of runs) {
      const res = runCli(dir, dbPath, args);
      assert.equal(res.status, 1, `${args.join(' ')}: ${res.stdout}`);
      assert.match(res.stderr, /could not read the task list/, args.join(' '));
      assert.doesNotMatch(res.stdout, /nothing happened|front office|league \|/, args.join(' '));
    }
  });
});

// ---- final review -----------------------------------------------------------

test('a traversal holder from task data gets a card but nothing is read outside atris/team', () => {
  if (!hasNodeSqlite({ NODE_NO_WARNINGS: '1' })) return;
  withTempWorkspace((dir) => {
    const holder = '../../templates/members/host';
    const t = makeTaskDb(dir);
    const decoy = path.join(t.ws, 'templates', 'members', 'host');
    fs.mkdirSync(decoy, { recursive: true });
    fs.writeFileSync(path.join(decoy, 'MEMBER.md'), '---\nname: host\nrole: The Host\nengine: codex\n---\n');
    fs.mkdirSync(path.join(t.ws, 'atris', 'team'), { recursive: true });
    const now = Date.now();
    t.task('T1', 'held by a strange name', 'claimed', holder, now - HOUR, now - 2 * HOUR);
    t.event('E1', 'T1', holder, 'claimed', { claimed_by: holder }, now - HOUR);
    t.close();
    const result = season.loadCard(t.ws, holder, { dbPath: t.dbPath, now });
    assert.ok(result.card, result.error);
    assert.equal(result.card.role, null);
    assert.equal(result.card.engine, null);
    assert.equal(result.card.status.state, 'on a job');
    assert.equal(result.card.last_plays[0].outcome, 'took');
    assert.doesNotMatch(renderCardLines(result.card).join('\n'), /The Host|codex/);
    assert.match(renderCardLines(result.card).join('\n'), /^role: not recorded \|/m);
    for (const bad of [holder, '.', '..', '.hidden', 'a/b', 'a\\b', '']) assert.equal(season.isSafeMemberName(bad), false, bad);
    for (const good of ['builder', 'codex-executor', 'v1.2_x']) assert.equal(season.isSafeMemberName(good), true, good);
  });
});

// Runs fn with HOME pointed at a temp dir and roster env cleared, so nothing
// from this machine (its ~/.atris roster, its session) can leak in.
function withHermeticRosterEnv(home, fn) {
  const keys = ['HOME', 'ATRIS_MACHINE_ROSTER_PATH', 'ATRIS_MACHINE_ROSTER_MD_PATH', 'ATRIS_ROSTER_SESSION'];
  const saved = Object.fromEntries(keys.map(k => [k, process.env[k]]));
  for (const k of keys) delete process.env[k];
  process.env.HOME = home;
  try {
    return fn();
  } finally {
    for (const k of keys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
}

test('a roster job section names the engine with its file and line when the member job is known', () => {
  if (!hasNodeSqlite({ NODE_NO_WARNINGS: '1' })) return;
  withTempWorkspace((dir) => withHermeticRosterEnv(path.join(dir, 'home'), () => {
    const t = makeTaskDb(dir);
    const team = path.join(t.ws, 'atris', 'team');
    fs.mkdirSync(path.join(team, 'builder'), { recursive: true });
    fs.writeFileSync(path.join(team, 'builder', 'MEMBER.md'), '---\nname: builder\nrole: Builder\n---\n# Builder\n');
    fs.writeFileSync(path.join(t.ws, 'atris', 'ROSTER.md'), [
      '# roster',
      '',
      '## build',
      '- claude code, model: opus 5.5, max: 45 min',
      '',
    ].join('\n'));
    const now = Date.now();
    t.task('T1', 'ship it', 'archived', 'builder', now - 3 * HOUR, now - 4 * HOUR);
    t.event('E1', 'T1', 'builder', 'claimed', { claimed_by: 'builder' }, now - 3 * HOUR);
    t.task('T2', 'a job by a member with no card', 'archived', 'ghost', now - 3 * HOUR, now - 4 * HOUR);
    t.event('E2', 'T2', 'ghost', 'claimed', { claimed_by: 'ghost' }, now - 3 * HOUR);
    t.close();
    const builder = season.loadCard(t.ws, 'builder', { dbPath: t.dbPath, now }).card;
    assert.ok(builder.engine, 'builder engine from the build job');
    assert.equal(builder.engine.engine, 'claude');
    assert.match(builder.engine.source, /^the build job in .*ROSTER\.md line 4$/);
    assert.match(renderCardLines(builder).join('\n'), /^engine: claude \(.+\), from the build job in .*ROSTER\.md line 4$/m);
    // no member card means no known job, so nothing is claimed for it
    const ghost = season.loadCard(t.ws, 'ghost', { dbPath: t.dbPath, now }).card;
    assert.equal(ghost.engine, null);
  }));
});

test('roster engine reads the declared roster, never what is installed', () => {
  const state = {
    session: null,
    project: { file: 'atris/ROSTER.md', picks: {}, team: [] },
    machine: {
      file: '~/.atris/ROSTER.md',
      picks: {
        executor: { workers: [{ engine: 'claude', model: 'claude-opus-5-5', line: 12 }, { engine: 'codex', line: 13 }] },
        navigator: { workers: [{ engine: 'claude', model: 'claude-haiku-5-5', line: 7 }] },
      },
      team: [{ member: 'judge', value: 'codex', file: '~/.atris/ROSTER.md', line: 31 }, { member: 'scout2', value: 'search', line: 33 }],
    },
  };
  const opts = extra => ({ rosterState: state, ...extra });
  // job from the member card's role: builder builds, researcher searches
  assert.deepEqual(season.rosterEngine('builder', '/w', opts({ role: 'Builder' })),
    { engine: 'claude', model: 'claude-opus-5-5', source: 'the build job in ~/.atris/ROSTER.md line 12' });
  assert.deepEqual(season.rosterEngine('researcher', '/w', opts({ role: 'Researcher' })),
    { engine: 'claude', model: 'claude-haiku-5-5', source: 'the search job in ~/.atris/ROSTER.md line 7' });
  // a team line naming a job uses that job's section
  assert.equal(season.rosterEngine('scout2', '/w', opts({ hasCard: false })).source, 'the search job in ~/.atris/ROSTER.md line 7');
  // no card and no team line: the job is not known
  assert.equal(season.rosterEngine('builder', '/w', opts({ role: 'Builder', hasCard: false })), null);
  // no section for the job: nothing recorded
  assert.equal(season.rosterEngine('validator', '/w', opts({ role: 'Validator' })), null);
});

// ---- long names and terminal width -------------------------------------------

const LONG = 'a-really-long-member-name-that-never-ends';
const MID = 'chat-experience-lead';
const LONG_TITLE = 'a title long enough that it must give way before any name, outcome word, or hour column does on a narrow screen';

function longBoard() {
  const rows = [
    play(MID, 'landed', NOW - 3 * HOUR, { claimed_at: NOW - 4 * HOUR, title: LONG_TITLE }),
    play(LONG, 'abandoned', NOW - 2 * HOUR, { claimed_at: NOW - 128 * HOUR, title: LONG_TITLE }),
    play(LONG, 'sent_back', NOW - HOUR, { title: LONG_TITLE }),
  ];
  return season.seasonBoard({
    workspace_name: 'demo',
    now: NOW,
    outcomes: rows,
    claims: [{ task_id: 'T1', ref: 'OBL-2371', title: LONG_TITLE, member: LONG, last_event_at: NOW - 3 * 24 * HOUR }],
    reviews: [{ task_id: 'T2', ref: 'OBL-2302', title: LONG_TITLE, member: MID, since: NOW - 5 * 24 * HOUR }],
    asleep: [],
    open_tasks: [{ ref: 'OBL-9', title: LONG_TITLE, created_at: 1, owner: LONG }],
    missions: [],
  });
}

test('names are sized to the longest shown, capped at 24, and marked when shortened', () => {
  const text = renderBoardLines(longBoard(), { width: 100 }).join('\n');
  const short = `${LONG.slice(0, 21)}...`;
  assert.match(text, new RegExp(`^ {2}${MID} +\\d+`, 'm'), 'roster keeps a 20 letter name whole');
  assert.match(text, new RegExp(`^ {2}${short.replace(/\./g, '\\.')} +rookie`, 'm'), 'roster');
  assert.match(text, new RegExp(`^ {2}${MID} +5d +OBL-2302 +a title`, 'm'), 'waiting on review');
  assert.match(text, new RegExp(`^ {2}${short.replace(/\./g, '\\.')} +3d +OBL-2371 +a title`, 'm'), 'stuck');
  assert.doesNotMatch(text, /chat-experience-l /);
  assert.doesNotMatch(text, new RegExp(`${LONG.slice(0, 22)}[^.]`));
});

test('the outcome word in last plays is never cut; the title gives way', () => {
  const lines = renderBoardLines(longBoard(), { width: 100 });
  const plays = lines.slice(lines.indexOf('last plays') + 1, lines.indexOf('last plays') + 4).join('\n');
  assert.match(plays, / sent back +a title/);
  assert.match(plays, / abandoned 126h +a title/);
  assert.match(plays, / landed +1h +a title/);
  assert.match(plays, /\.\.\.$/m);
});

test('every board, league, card, and replay line fits the terminal width', () => {
  const widthOf = line => [...line].length;
  for (const width of [100, 72]) {
    const board = renderBoardLines(longBoard(), { width, interactive: true });
    assert.ok(board.every(l => widthOf(l) <= width), `board at ${width}: ${board.find(l => widthOf(l) > width)}`);
  }
  const leagueRows = season.leagueRows([
    { root: `/w/${LONG}`, outcomes: [play(LONG, 'landed', NOW - HOUR), play(LONG, 'landed', NOW - 2 * HOUR), play(LONG, 'landed', NOW - 3 * HOUR)], claims: [] },
  ], NOW);
  const league = renderLeagueLines({ now: NOW, days: 30, rows: leagueRows, hidden: 0 }, { width: 100 });
  assert.ok(league.every(l => widthOf(l) <= 100), league.find(l => widthOf(l) > 100));
  assert.match(league.join('\n'), / 76$/m, 'the best player rating always shows');
  assert.match(league.join('\n'), /\.\.\. 76$/m, 'a long best player name gives way first');

  const card = season.memberCard(LONG, { ...cardSeason(), outcomes: [play(LONG, 'abandoned', NOW - HOUR, { title: LONG_TITLE })] }, { now: NOW });
  const cardLines = renderCardLines(card, { width: 80 });
  assert.ok(cardLines.every(l => widthOf(l) <= 80), cardLines.find(l => widthOf(l) > 80));
  assert.match(cardLines.join('\n'), / abandoned +a title/);

  const plays = [play(LONG, 'sent_back', NOW - HOUR, { title: LONG_TITLE, club: 'club' }), play(MID, 'landed', NOW - 30 * 60 * 1000, { title: LONG_TITLE, club: 'club' })];
  const frame = renderReplayFrameLines(season.replayFrame(plays, 1), { since: NOW - 12 * HOUR, now: NOW, width: 90 });
  assert.ok(frame.every(l => widthOf(l) <= 90), frame.find(l => widthOf(l) > 90));
  assert.match(frame.join('\n'), / sent back +a title/);
  assert.match(frame.join('\n'), new RegExp(`^ {2}${MID} +1 `, 'm'));
  const plain = replayPlainLines(plays, { now: NOW, width: 90 });
  assert.ok(plain.every(l => widthOf(l) <= 90), plain.find(l => widthOf(l) > 90));
  assert.match(plain[0], /\.\.\. +sent back +a title/);
});

// ---- bordered roster ---------------------------------------------------------

const { renderBorderedTable } = require('../lib/text-table');
const { teamCells } = require('../lib/gm-bet');

test('the table drawer draws a divided box, wraps its wrap columns to fit, and gives up when it cannot', () => {
  const columns = [{ header: 'member' }, { header: 'ovr' }];
  const text = renderBorderedTable(columns, [['builder', 80], ['scout', '··']], { width: 40 });
  assert.equal(text, [
    '┌─────────┬─────┐',
    '│ member  │ ovr │',
    '├─────────┼─────┤',
    '│ builder │ 80  │',
    '│ scout   │ ··  │',
    '└─────────┴─────┘',
  ].join('\n'));
  assert.equal(renderBorderedTable(columns, [['a member with a long name', 80]], { width: 30 }), null);
  const wrapped = renderBorderedTable([{ header: 'member' }, { header: 'role', wrap: true }], [['builder', 'writes and tests the code']], { width: 30 });
  assert.equal(wrapped, [
    '┌─────────┬──────────────────┐',
    '│ member  │ role             │',
    '├─────────┼──────────────────┤',
    '│ builder │ writes and tests │',
    '│         │ the code         │',
    '└─────────┴──────────────────┘',
  ].join('\n'));
});

const BOARD_CELLS = new Map([['builder', { role: 'ships features', ovr: '80', engine: 'claude opus 5.5' }]]);

test('board roster is the team table in a terminal: member, role, ovr, engine, status', () => {
  const text = renderBoardLines(fixtureBoard(), { width: 140, bordered: true, cells: BOARD_CELLS }).join('\n');
  assert.match(text, /^ {2}│ member +│ role +│ ovr +│ engine +│ status +│$/m);
  assert.match(text, /^ {2}│ builder +│ ships features +│ 80 +│ claude opus 5\.5 +│ on a job +│$/m);
  // a member the cells do not know shows two dots, never a guess
  assert.match(text, /^ {2}│ scout +│ ·· +│ ·· +│ ·· +│ asleep +│$/m);
  assert.match(text, /^ {2}┌─+┬/m);
  assert.match(text, /new under 3 finished/);
  assert.doesNotMatch(text, /form: last 5/);
});

test('board roster wraps to fit an 80 column terminal and keeps the plain columns when piped or too narrow', () => {
  const lines = renderBoardLines(fixtureBoard(), { width: 80, bordered: true, cells: BOARD_CELLS });
  assert.ok(lines.some(l => /^ {2}│ builder +│/.test(l)), 'the box still draws at 80 columns');
  assert.ok(lines.every(l => l.length <= 80), lines.find(l => l.length > 80));
  const narrow = renderBoardLines(fixtureBoard(), { width: 30, bordered: true, cells: BOARD_CELLS }).join('\n');
  const piped = renderBoardLines(fixtureBoard(), { width: 140, bordered: false, cells: BOARD_CELLS }).join('\n');
  const noCells = renderBoardLines(fixtureBoard(), { width: 140, bordered: true }).join('\n');
  for (const text of [narrow, piped, noCells]) assert.doesNotMatch(text, /│/);
  for (const text of [piped, noCells]) {
    assert.match(text, /^ {2}builder +59 +akkd +landed 2 of 4 +on a job$/m);
    assert.match(text, /rookie under 3 finished/);
  }
});

test('board roster box stays 80 columns at 80 with CJK and a joined emoji, and the width guard never cuts it', () => {
  const { displayWidth } = require('../lib/text-table');
  const cells = new Map([['builder', { role: '界面を作る 👩‍💻 writes code, 🧑🏽‍🔬 runs the lab, cafe\u0301 and plain words', ovr: '80', engine: 'claude opus 5.5' }]]);
  const lines = renderBoardLines(fixtureBoard(), { width: 80, bordered: true, cells });
  const box = lines.filter(l => /^ {2}[┌│├└]/.test(l));
  assert.ok(box.length > 6, 'the box draws');
  for (const line of box) assert.equal(displayWidth(line), 80, line);
  assert.ok(box.every(l => !l.endsWith('...')), 'no box line was cut');
});

test('team cells: role words from MEMBER.md, the engine the runner would pick, two dots for a stranger', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gm-team-cells-'));
  try {
    fs.mkdirSync(path.join(root, 'atris', 'team', 'builder'), { recursive: true });
    fs.writeFileSync(path.join(root, 'atris', 'team', 'builder', 'MEMBER.md'), '---\nname: builder\nrole: ships features\n---\n# Builder\n');
    fs.mkdirSync(path.join(root, 'atris', 'team', 'designer'), { recursive: true });
    fs.writeFileSync(path.join(root, 'atris', 'team', 'designer', 'MEMBER.md'), '---\nname: designer\ntype: human\nrole: Designer\n---\n');
    // the build lead has ended, so the runner picks its backup
    fs.writeFileSync(path.join(root, 'atris', 'ROSTER.md'), '## build\n- claude, model: opus 5.5, until 2026-10-01\n- codex, model: gpt-6.1-sol\n');
    const ids = Object.keys(require('../lib/runner-command').RUNNER_PROFILE_DEFS);
    const engines = ids.map(id => (['claude', 'codex'].includes(id) ? { id, health: { status: 'ready' } } : { id, installed: false, health: { status: 'not_installed', checked_at: new Date().toISOString() } }));
    fs.mkdirSync(path.join(root, '.atris', 'state'), { recursive: true });
    fs.writeFileSync(path.join(root, '.atris', 'state', 'engines.json'), `${JSON.stringify({ engines })}\n`);
    const runner = require('../lib/member-engine').memberRosterEngine('builder', root);
    assert.equal(runner.engine.id, 'codex');
    const ratings = season.memberRatings(['landed', 'landed', 'dropped'].map((kind, i) => ({ member: 'builder', kind, at: NOW - i * HOUR })));
    const cells = teamCells(root, ['builder', 'designer', 'ghost', '../escape'], { ratings });
    assert.deepEqual(cells.get('builder'), { role: 'ships features', ovr: '64', engine: `codex ${runner.model}`, parked: false });
    assert.equal(cells.get('designer').engine, 'person');
    for (const name of ['ghost', '../escape']) assert.deepEqual(cells.get(name), { role: '··', ovr: '··', engine: '··', parked: false });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
