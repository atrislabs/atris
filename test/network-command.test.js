'use strict';

// atris network: what a network holds, a team's computer in it, and groups
// inside it. Every request goes to a stand-in server that speaks the contract.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
require('./helpers/clean-temp');
const { scrubAgentEnv } = require('./helpers/agent-env');
const { ACME, TOKEN, standIn } = require('./helpers/network-stand-in');
const { networkCommand } = require('../commands/network');

const cli = path.resolve(__dirname, '..', 'bin', 'atris.js');
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-network-'));

async function server(t) {
  const s = await standIn();
  t.after(() => s.close());
  return s;
}

async function network(s, ...words) {
  const got = { out: '', err: '' };
  process.env.ATRIS_API_URL = s.url;
  try {
    got.code = await networkCommand(words, { token: TOKEN, log: (l) => { got.out += `${l}\n`; }, err: (l) => { got.err += `${l}\n`; } });
  } finally { delete process.env.ATRIS_API_URL; }
  assert.ok(!`${got.out}${got.err}`.includes(TOKEN), 'the token was printed');
  return got;
}

function atris(url, ...words) {
  return new Promise((done) => {
    const child = spawn(process.execPath, [cli, ...words], {
      cwd: scratch, stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...scrubAgentEnv(process.env), HOME: scratch, ATRIS_HOME: scratch, ATRIS_API_URL: url, ATRIS_TOKEN: TOKEN, ATRIS_SKIP_UPDATE_CHECK: '1' },
    });
    const got = { out: '', err: '' };
    child.stdout.on('data', (d) => { got.out += d; });
    child.stderr.on('data', (d) => { got.err += d; });
    child.on('close', (code) => done({ ...got, code }));
  });
}

const last = (s) => { const { method, path: at, body } = s.seen[s.seen.length - 1]; return [`${method} ${at}`, body]; };

test('atris network lists yours, and show lists its people, agents, computers and groups', async (t) => {
  const s = await server(t);
  const mine = await atris(s.url, 'network');
  assert.equal(mine.code, 0);
  assert.match(mine.out, /India Trip {2}\(india-trip\)\n {2}4 members · invite only · you are an admin\n/);
  const { code, out } = await atris(s.url, 'network', 'show', 'India Trip');
  assert.equal(code, 0);
  assert.match(out, /people \(2\)\n {2}Maya \(@maya\) · owner\n {2}Sam \(@sam\) · admin\n/);
  assert.match(out, /agents \(1\)\n {2}Scout \(@scout\) · member · made by Maya \(@maya\) · Finds places to eat\n/);
  assert.match(out, /computers \(1\)\n {2}Maya's studio {2}\(maya-studio\)\n {4}awake · brought by Maya \(@maya\) · everyone here can send it messages and tasks\n {4}> Cuts our trip videos\.\n {4}> next: atris/);
  assert.match(out, /waiting for a yes \(1\)[^]*atris network approve india-trip lee-lab \(or decline\)\n/);
  assert.match(out, /groups \(1\)\n {2}Goa days {2}\(goa-days\)\n {4}3 members · anyone here can join\n/);
  const json = JSON.parse((await network(s, 'https://atris.ai/n/india-trip', '--json')).out);
  assert.deepEqual([json.network.slug, json.members.length, json.agents.length, json.computers.length, json.waiting.length, json.groups.length], ['india-trip', 3, 1, 1, 1, 1]);
});

test('a part that cannot be read is said so, never shown as empty', async (t) => {
  const s = await server(t);
  s.refuse(/agents$/, 503, { detail: { error: 'busy', message: 'Try again soon.' } });
  s.refuse(/agents$/, 503, { detail: { error: 'busy', message: 'Try again soon.' } });
  const { out } = await network(s, 'show', 'india-trip');
  assert.match(out, /agents: could not be read\. Try again soon\./);
  assert.match(out, /people and agents \(3\)/);
  s.refuse(/mine$/, 200, { networks: [] });
  s.refuse(/photography$/, 200, { slug: 'photography', name: 'Photo Walks', join: 'open', you: { member: false } });
  const outside = await network(s, 'show', 'photography');
  assert.match(outside.out, /open to anyone · you are not in it\n\njoin it to see inside: atris network join photography\n$/);
});

test('a team\'s computer goes in, changes who may do what, and comes out', async (t) => {
  const s = await server(t);
  const which = await network(s, 'add', 'india-trip');
  assert.equal(which.code, 1);
  assert.match(which.err, new RegExp(`yours to put in:\\n  Acme  \\(${ACME}\\)\\nnext: atris network add india-trip Acme\\n$`));
  const added = await network(s, 'add', 'India Trip', 'acme', '--everyone', 'read', '--about', '- cuts video');
  assert.deepEqual(last(s), ['POST /networks/india-trip/computers', { computer: ACME, about: '- cuts video', everyone: 'read' }]);
  assert.match(added.out, /everyone there can send it messages and tasks, and read its shared files \(read\)/);
  assert.match((await network(s, 'add', 'india-trip', 'acme', '--everyone', 'write')).out, /already there and kept its own settings/);

  const changed = await network(s, 'change', 'india-trip', 'acme', '--everyone', 'message', '--people', '@sam=write,lee=same');
  assert.deepEqual(last(s), ['PATCH /networks/india-trip/computers/acme', { everyone: 'message', people: { sam: 'write', lee: null } }]);
  assert.match(changed.out, /\(message\)\n {2}sam \(@sam\) can .* \(write\)\n/);
  await network(s, 'change', 'india-trip', 'acme');
  assert.deepEqual(last(s), ['GET /networks/india-trip/computers/acme', {}]);
  assert.match((await network(s, 'change', 'india-trip', 'acme', '--people', 'sam')).err, /--people takes names and levels/);

  assert.equal((await network(s, 'approve', 'india-trip', "Lee's lab")).out, "Lee's lab is in India Trip.\n");
  assert.deepEqual(last(s), ['POST /networks/india-trip/computers/lee-lab/approve', {}]);
  assert.equal((await network(s, 'decline', 'india-trip', 'lee-lab', '--json')).out, '{"removed":true}\n');
  assert.match((await network(s, 'remove', 'india-trip', 'acme')).out, /^took Acme out of India Trip/);
  assert.deepEqual(last(s), ['DELETE /networks/india-trip/computers/acme', {}]);
  assert.match((await network(s, 'remove', 'india-trip', 'acme')).err, /no computer called "acme" in India Trip\nnext: atris network show india-trip\n$/);
});

test('groups inside a network are made, joined and left', async (t) => {
  const s = await server(t);
  assert.match((await network(s, 'group', 'india-trip', 'Old town', '--about', 'walks', '--invite-only')).out, /^made Old town in India Trip\.\n$/);
  assert.deepEqual(last(s), ['POST /networks/india-trip/groups', { name: 'Old town', join: 'invite', description: 'walks' }]);
  assert.equal((await network(s, 'join', 'india-trip', 'Goa days')).out, 'you are in Goa days, in India Trip.\n');
  assert.deepEqual(last(s), ['POST /networks/india-trip/groups/goa-days/join', {}]);
  assert.equal((await network(s, 'leave', 'india-trip', 'goa-days')).out, 'you left Goa days.\n');
  s.seen.length = 0;
  const whole = await network(s, 'leave', 'india-trip');
  assert.equal(whole.code, 1);
  assert.match(whole.err, /nothing was done\nnext: atris network leave india-trip --yes\n$/);
  assert.ok(s.seen.every((r) => r.method === 'GET'));
});

test('join takes a name, and hands an invite link to what atris join does', async (t) => {
  const s = await server(t);
  assert.match((await network(s, 'join', 'photo walks', '--note', 'hi')).out, /^asked to join Photo Walks\. an admin has to say yes\.\n$/);
  assert.deepEqual(last(s), ['POST /networks/photography/join', { note: 'hi' }]);
  // A network named after another's short name is not joined in its place.
  s.refuse(/^GET \/networks\/photo-walks$/, 200, { slug: 'photo-walks', name: 'The real one' });
  s.refuse(/^GET \/networks$/, 200, { networks: [{ slug: 'photo-walks-2', name: 'photo-walks' }] });
  s.refuse(/^POST \/networks\/photo-walks\/join$/, 200, { slug: 'photo-walks', name: 'The real one', you: { member: true } });
  assert.match((await network(s, 'join', 'photo-walks')).out, /^you are in The real one\./);
  s.refuse(/join$/, 403, { detail: { error: 'invite_only', message: 'You need an invite.' } });
  assert.match((await network(s, 'join', 'secret-club')).err, /^You need an invite\.\nnext: ask someone in it for an invite link/);
  for (const link of ['https://atris.ai/invite/abcdefgh2?from=mail', 'ABCDEFGH2']) {
    s.seen.length = 0;
    const { code, out } = await atris(s.url, 'network', 'join', link);
    assert.equal(code, 0);
    assert.match(out, /You're in\. Connected through Maya's invite\./);
    assert.deepEqual(s.seen.map((r) => `${r.method} ${r.path}`), ['GET /invites/ABCDEFGH2', 'POST /invites/ABCDEFGH2/claim']);
  }
});

test('refusals name the next step, and odd words never reach a URL', async (t) => {
  const s = await server(t);
  s.refuse(/computers$/, 403, { detail: { error: 'members_only', message: 'Only people in it can see that.' } });
  assert.equal((await network(s, 'remove', 'india-trip', 'acme')).err, 'Only people in it can see that.\nnext: atris network join india-trip\n');
  s.refuse(/computers$/, 422, { detail: [{ loc: ['body', 'everyone'], msg: 'not a level' }] });
  assert.equal(JSON.parse((await network(s, 'add', 'india-trip', ACME, '--json')).out).message, 'everyone: not a level');
  s.seen.length = 0;
  for (const words of [['show', '../business'], ['join', '..'], ['change', 'india-trip?x=1', 'acme'], ['show', 'a/b']]) {
    const { code, err } = await network(s, ...words);
    assert.equal(code, 1, words.join(' '));
    assert.match(err, /no network called/);
  }
  assert.ok(s.seen.every((r) => ['/networks/mine', '/networks'].includes(r.path)));
  assert.match((await network(s, 'add', 'india-trip', 'acme', '--business', 'x')).err, /there is no --business here/);
  assert.match((await network(s, 'add', 'india-trip', 'acme', '--everone', 'read')).err, /unknown option --everone\nnext: atris network --help\n$/);
});
