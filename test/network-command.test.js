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
  assert.match(out, /agents \(2\)\n {2}Packer \(@packer\) · member · made by Maya \(@maya\) · Books trains\n {2}Scout · added by Maya · runs on Claude · Finds places to eat\n {2}ask one that was added in a post there, like: @Scout <your question>\n/);
  assert.match(out, /computers \(1\)\n {2}Maya's studio {2}\(mayas-studio\)\n {4}awake · brought by Maya \(@maya\) · everyone here can send it messages and tasks\n {4}> Cuts our trip videos\.\n {4}> next: atris/);
  assert.match(out, /waiting for a yes \(1\)[^]*atris network approve india-trip "Lee's lab" \(or decline\)\n/);
  assert.match(out, /groups \(1\)\n {2}Goa days {2}\(india-trip-goa-days-x7k2\)\n {4}3 members · anyone here can join\n/);
  const json = JSON.parse((await network(s, 'https://atris.ai/n/india-trip', '--json')).out);
  assert.deepEqual([json.network.slug, json.members.length, json.agents[0].name, json.joined[0].username, json.computers.length, json.waiting.length, json.groups.length], ['india-trip', 3, 'Scout', 'packer', 1, 1, 1]);
  assert.ok(!/paused/.test(`${mine.out}${out}`));
  s.view.paused = true;
  const paused = (await network(s, 'show', 'india-trip')).out;
  assert.match(paused, /invite only · paused · you are an admin\n[^]*nothing can be said, joined or added until they start it again\.\n/);
  assert.match(out, /put your team's computer in:[^]*join one:[^]*make one:/);
  assert.ok(!/put your team's computer in:|join one:|make one:/.test(paused));
});

test('a part that cannot be read is said so, never shown as empty', async (t) => {
  const s = await server(t);
  for (let i = 0; i < 2; i += 1) s.refuse(/agents$/, 503, { detail: 'Internal server error' });
  const { out } = await network(s, 'show', 'india-trip');
  assert.match(out, /agents: could not be read\. atris could not answer just now \(503\)\n/);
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
  // Somebody else's computer by the same name is not one you could put in.
  s.computers.push({ ...s.computers[2], id: 'posing', slug: 'acme', name: 'acme' });
  const added = await network(s, 'add', 'India Trip', 'acme', '--everyone', 'read', '--about', '- cuts video');
  assert.deepEqual(last(s), ['POST /networks/india-trip/computers', { computer: ACME, about: '- cuts video', everyone: 'read' }]);
  assert.match(added.out, /everyone there can send it messages and tasks, and read its shared files \(read\)/);
  assert.match((await network(s, 'add', 'india-trip', 'acme', '--everyone', 'write')).out, /already there and kept its own settings/);
  // Putting it in twice changes nothing, so a lost answer is asked for again.
  s.seen.length = 0;
  s.refuse(/^POST .*computers$/, 0);
  assert.equal((await network(s, 'add', 'india-trip', 'acme')).code, 0);
  assert.equal(s.seen.filter((r) => r.method === 'POST').length, 2);

  const changed = await network(s, 'change', 'india-trip', 'acme', '--everyone', 'message', '--people', '@sam=write,lee=same');
  assert.deepEqual(last(s), ['PATCH /networks/india-trip/computers/acme', { everyone: 'message', people: { sam: 'write', lee: null } }]);
  assert.match(changed.out, /\(message\)\n {2}sam \(@sam\) can .* \(write\)\n/);
  await network(s, 'change', 'india-trip', 'acme');
  assert.deepEqual(last(s), ['GET /networks/india-trip/computers/acme', {}]);
  assert.match((await network(s, 'change', 'india-trip', 'acme', '--people', 'sam')).err, /--people takes names and levels/);

  assert.equal((await network(s, 'approve', 'india-trip', "Lee's lab")).out, "Lee's lab is in India Trip.\n");
  assert.deepEqual(last(s), ['POST /networks/india-trip/computers/lees-lab/approve', { name: "Lee's lab" }]);
  s.refuse(/decline$/, 409, { detail: { error: 'already_in', message: 'This computer is already in. Take it out instead.' } });
  assert.match((await network(s, 'decline', 'india-trip', 'lees-lab')).err, /^This computer is already in\. Take it out instead\.\nnext: atris network remove india-trip 5a5a0000-\S+\n$/);
  assert.equal((await network(s, 'decline', 'india-trip', 'lees-lab', '--json')).out, '{"removed":true}\n');
  assert.match((await network(s, 'remove', 'india-trip', 'acme')).out, /^took Acme out of India Trip/);
  assert.deepEqual(last(s), ['DELETE /networks/india-trip/computers/acme', {}]);
  assert.match((await network(s, 'remove', 'india-trip', 'acme')).err, /no computer called "acme" in India Trip\nnext: atris network show india-trip\n$/);
});

test('a yes is for the name that was shown', async (t) => {
  const s = await server(t);
  s.refuse(/approve$/, 409, { detail: { error: 'name_changed', message: 'It goes by another name now. Look again before you say yes.' } });
  assert.equal((await network(s, 'approve', 'india-trip', "Lee's lab")).err, 'It goes by another name now. Look again before you say yes.\nnext: atris network show india-trip\n');
  await network(s, 'change', 'india-trip', 'lees-lab', '--name', 'Acme');
  assert.match((await network(s, 'approve', 'india-trip', "Lee's lab")).err, /^no computer called "Lee's lab" in India Trip\nnext: atris network show india-trip\n$/);
  assert.match((await network(s, 'show', 'india-trip')).out, /say yes: atris network approve india-trip Acme \(or decline\)\n/);
  // Another one has that word as its short name, so the name alone could mean either.
  await network(s, 'add', 'india-trip', 'acme');
  assert.match((await network(s, 'show', 'india-trip')).out, /say yes: atris network approve india-trip lees-lab \(or decline\)\n/);
});

test('a team can change its computer, and take it out, in a network they are not in themselves', async (t) => {
  const s = await server(t);
  await network(s, 'add', 'india-trip', 'acme');
  const outside = { detail: { error: 'network_not_found', message: 'No network with that name. A private one needs an invite link from somebody in it.' } };
  const closed = () => { s.refuse(/^GET \/networks\/mine$/, 200, { networks: [] }); s.refuse(/^GET .*trip\/computers$/, 404, outside); };
  closed();
  assert.match((await network(s, 'change', 'india-trip', 'acme', '--everyone', 'see', '--name', 'Night cutter')).out, /^Night cutter {2}\(\S+\) in india-trip\n {2}everyone there can only see it \(see\)\n$/);
  closed();
  assert.equal((await network(s, 'remove', 'india-trip', 'Night cutter')).code, 0);
  assert.equal(s.seen.pop().method, 'DELETE');
  // Somebody with no computer there hears what everybody outside hears.
  s.computers[1].networks.length = 0;
  closed();
  assert.equal((await network(s, 'remove', 'india-trip', 'mayas-studio')).err, `${outside.detail.message}\nnext: atris network\n`);
});

test('groups inside a network are made, joined and left', async (t) => {
  const s = await server(t);
  assert.match((await network(s, 'group', 'india-trip', 'Old town', '--about', 'walks', '--invite-only')).out, /^made Old town in India Trip\.\n$/);
  assert.deepEqual(last(s), ['POST /networks/india-trip/groups', { name: 'Old town', join: 'invite', description: 'walks' }]);
  assert.equal((await network(s, 'join', 'india-trip', 'Goa days')).out, 'you are in Goa days, in India Trip.\n');
  assert.deepEqual(last(s), ['POST /networks/india-trip/groups/india-trip-goa-days-x7k2/join', {}]);
  assert.equal((await network(s, 'leave', 'india-trip', 'goa-days')).out, 'you left Goa days.\n');
  s.seen.length = 0;
  const whole = await network(s, 'leave', 'india-trip');
  assert.equal(whole.code, 1);
  assert.match(whole.err, /any computer you put in leaves too\. nothing was done\nnext: atris network leave india-trip --yes\n$/);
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
  // A private network answers the same as one that is not there.
  assert.equal((await network(s, 'join', 'secret-club')).err, 'No network with that name. A private one needs an invite link from somebody in it.\nnext: ask someone in it for an invite link, then: atris network join <invite link>\n');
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
  s.refuse(/computers$/, 403, { detail: { error: 'members_only', message: 'Join the network first' } });
  assert.equal((await network(s, 'remove', 'india-trip', 'acme')).err, 'Join the network first\nnext: atris network join india-trip\n');
  s.refuse(/groups$/, 423, { detail: { error: 'paused', message: 'This network is paused by the people who run it. You can read it. Try again later.' } });
  assert.equal((await network(s, 'group', 'india-trip', 'Old town')).err, 'This network is paused by the people who run it. You can read it. Try again later.\n');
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

test('a business invite previews first, then uses the resolved team and member role only', async (t) => {
  const s = await server(t);
  const biz = { id: ACME, slug: 'acme', name: 'Acme', members: [] };
  const email = 'sam@example.org';
  const invite = (...args) => atris(s.url, 'business', 'invite', 'acme', email, '--account', '--json', ...args);
  s.refuse(/^GET \/business\/acme$/, 200, biz);
  s.refuse(/^GET .*\/ai-computer\/status$/, 200, { status: 'not_provisioned' });
  const preview = await invite();
  assert.equal(preview.code, 0, preview.err);
  assert.equal(JSON.parse(preview.out).status, 'preview');
  assert.equal(JSON.parse(preview.out).computer_status, 'not_provisioned');
  assert.deepEqual(s.seen.map(r => r.path), ['/business/acme', '/business/' + ACME + '/ai-computer/status']);
  for (const status of ['added', 'invited']) {
    s.refuse(/^GET \/business\/acme$/, 200, biz);
    s.refuse(/^POST .*\/members$/, 200, { status, email, is_existing_user: status === 'added', invite_token: status === 'added' ? null : 'ABCD1234' });
    const result = await invite('--yes');
    assert.equal(result.code, 0, result.err);
    const data = JSON.parse(result.out);
    assert.equal(data.status, status);
    assert.equal(data.computer_status, 'unknown');
    assert.equal(data.invite_url, status === 'added' ? null : 'https://atris.ai/invite/ABCD1234');
    assert.deepEqual(last(s), ['POST /business/' + ACME + '/members', { email, role: 'member' }]);
  }
  s.refuse(/^GET \/business\/acme$/, 200, { ...biz, members: [{ email: email.toUpperCase(), role: 'operator' }] });
  assert.equal(JSON.parse((await invite('--yes')).out).status, 'already_member');
  assert.equal(s.seen.filter(r => r.method === 'POST').length, 2);
});

test('bad arguments, help and a lost response never send an extra business invite', async (t) => {
  const s = await server(t);
  const run = (...args) => atris(s.url, 'business', 'invite', 'acme', '--account', ...args);
  for (const args of [['bad'], ['a@b.co', '--role', 'admin'], ['a@b.co', '--yes=false'], ['a@b.co', '--dry-run']]) {
    assert.notEqual((await run(...args, '--yes')).code, 0);
  }
  assert.match((await run('a@b.co', '--yes', '--help')).out, /business invite/);
  assert.equal(s.seen.length, 0);
  s.refuse(/^GET \/business\/acme$/, 200, { id: ACME, slug: 'acme', name: 'Acme', members: [] });
  s.refuse(/^POST .*\/members$/, 0);
  const result = await run('a@b.co', '--yes');
  assert.notEqual(result.code, 0);
  assert.match(result.err, /business team/);
  assert.equal(s.seen.filter(r => r.method === 'POST').length, 1);
});

test('network invites list reusable links, create one-use links and never grant business access', async (t) => {
  const s = await server(t);
  const link = 'https://atris.ai/invite/ABCDEFGH2';
  const entry = { link, uses: 0, max_uses: 1, expires_at: '2099-01-01T00:00:00Z' };
  s.refuse(/^GET .*\/invites$/, 200, { invites: [entry, { ...entry, uses: 1 }, { ...entry, expires_at: '2000-01-01' }] });
  const active = await atris(s.url, 'network', 'invites', 'india-trip', '--json');
  assert.equal(active.code, 0, active.err);
  assert.deepEqual(JSON.parse(active.out).invites, [entry]);
  assert.equal(s.seen.some(r => r.method === 'POST'), false);
  s.refuse(/^POST .*\/invites$/, 201, entry);
  const created = await atris(s.url, 'network', 'invite', 'India Trip', '--yes', '--json');
  assert.equal(created.code, 0, created.err);
  assert.equal(JSON.parse(created.out).link, link);
  assert.deepEqual(last(s), ['POST /networks/india-trip/invites', { max_uses: 1, days: 7 }]);
  for (const args of [[], ['--yes=false'], ['--yes', '--email', 'a@b.co']]) {
    assert.notEqual((await network(s, 'invite', 'india-trip', ...args)).code, 0);
  }
  assert.equal(s.seen.filter(r => r.method === 'POST').length, 1);
});

test('business invites respect the selected team, member limits and send restrictions', async (t) => {
  const s = await server(t);
  const run = (...args) => atris(s.url, 'business', 'invite', 'acme', 'sam@example.org', '--yes', '--json', ...args);
  assert.equal((await run()).code, 2);
  assert.equal(s.seen.length, 0);
  s.refuse(/^GET \/business\/acme$/, 200, { id: ACME, slug: 'elsewhere' });
  assert.equal((await run('--account')).code, 1);
  assert.equal(s.seen.length, 1);
  s.refuse(/^GET \/business\/acme$/, 200, { id: ACME, slug: 'acme', members: [] });
  s.refuse(/^POST .*\/members$/, 402, { detail: { message: 'team is full' } });
  const result = await run('--account');
  assert.equal(result.code, 1);
  assert.equal(JSON.parse(result.out).status, 402);
  assert.equal(s.seen.filter(r => r.method === 'POST').length, 1);
  const { analyze } = require('../lib/yes-lock');
  for (const words of [['business', 'invite'], ['business', '--account', 'invite'], ['network', 'invite']]) {
    assert.ok(analyze('atris', [...words, 'acme', '--yes']).cats.includes('send'));
  }
});
