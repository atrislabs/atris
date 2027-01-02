'use strict';

// atris network: the networks you are in and what each one holds: people,
// agents, computers and groups. Puts a team's computer in one, says what people
// there may do with it, and makes, joins and leaves groups inside it.
// Backend: /api/networks/... Using a computer is commands/computer-use.js.

const { findComputer, yourCards } = require('./computer-use');
const {
  LEVELS, Refusal, STATUS, abilities, dots, isPiece, line, list, named, only, person, piece, quote, readWords, sayable, withApi,
} = require('../lib/network-api');

const HELP = 'atris network --help';
const bad = (message, next = HELP, more = {}) => new Refusal(message, { next, ...more });

function networkHelp(log = console.log) {
  log(`usage: atris network                                  the networks you are in
       atris network show <network>                   its people, agents, computers and groups
       atris network invites <network>                list usable links
       atris network invite <network> --yes           make a link for one use within seven days. no email sent
       atris network join <network or invite link>    join one (--note "<text>" to say why)
       atris network leave <network> --yes            leave one, and every group in it

computers
  add <network> <computer>              put your team's computer in (--name, --about, --everyone <level>)
  change <network> <computer>           what people there can do with it, or without options, what they can now
                                        (--everyone <level>, --people sam=write,lee=same, --name, --about)
  approve | decline <network> <computer>  say yes or no to one that is waiting, as a network admin
  remove <network> <computer>           take it out. files already shared stay on the computer

groups
  group <network> "<name>"              make one (--about "<text>", --invite-only)
  join | leave <network> <group>        join or leave one

levels, each with the ones before it: see, message, read, write. a computer starts
at message. same puts a person back on what everyone gets. no level runs commands:
for that, add the person or agent to the computer's team.
<network>, <computer> and <group> are a name, a short name or an id. --json on any
of them prints the server's answer. to use a computer: atris computer use --help`);
}

// ---- finding things ---------------------------------------------------------

const label = (x) => `${line(x.name)}  (${line(x.slug)})`;
const dashed = (name) => line(name).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

// A short name or id belongs to one thing only, so it wins. A name may not.
const choose = (word, entries) => entries.find((x) => x.slug === word.toLowerCase() || x.id === word)
  || only(word, named(word, entries), { show: label, next: 'say it by the short name in brackets' });

// A network by name, short name, id or its page link. Yours, or for joining,
// any: then a short name is asked for first, so that a network which took
// another's short name as its name is not joined by mistake.
async function findNetwork(api, given, joining = false) {
  const link = /^(?:https?:\/\/)?[^/\s]+\/n\/([^/?#\s]+)/i.exec(line(given));
  const word = link ? link[1] : line(given);
  const short = isPiece(word) ? word.toLowerCase() : '';
  let hit = joining && short ? await api.call('GET', `/networks/${short}`).catch((no) => {
    if (no.status === 404) return null;
    throw no;
  }) : null;
  if (!hit) hit = choose(word, list((await api.call('GET', joining ? '/networks' : '/networks/mine')).networks));
  if (!hit && !short) throw bad(`no network called "${word}" that ${joining ? 'is open to join' : 'you are in'}`, 'atris network', { status: 404, error: 'network_not_found' });
  const slug = hit ? hit.slug : short;
  return { slug, joining, name: hit ? line(hit.name) : slug, at: `/networks/${piece(slug, 'network')}` };
}

// Your teams' computers in a network you are not in yourself. The list there is
// closed to you, but a team can always change its own computer or take it out.
async function yoursThere(api, network, word) {
  const yours = await yourCards(api, list((await api.call('GET', '/computers')).computers), network.slug);
  const team = choose(word, yours.map((y) => y.computer));
  return choose(word, yours.map((y) => y.card)) || (team && yours.find((y) => y.computer === team).card);
}

// A computer or group in a network. Waiting computers count too.
async function findInside(api, network, given, what) {
  const word = line(given);
  let yours = null;
  const data = await api.call('GET', `${network.at}/${what}s`, { next: stepAfter(network) }).catch(async (no) => {
    if (what === 'computer' && (no.status === 403 || no.status === 404)) yours = await yoursThere(api, network, word).catch(() => null);
    if (!yours) throw no;
    return {};
  });
  const here = [...list(data[`${what}s`]), ...list(data.waiting)];
  // goa-days is fine for the group Goa days. Its whole short name has its network's in front and ends in a few random letters.
  const hit = yours || choose(word, here) || (what === 'group' && only(word, here.filter((g) => dashed(g.name) === word.toLowerCase()), { show: label, next: 'say it by the short name in brackets' }));
  if (!hit) throw bad(`no ${what} called "${word}" in ${network.name}`, `atris network show ${network.slug}`, { status: 404, error: `${what}_not_found` });
  return { ...hit, at: `${network.at}/${what}s/${piece(hit.slug || hit.id, what)}` };
}

const stepAfter = ({ slug, joining }) => (error, status) => {
  if (error === 'members_only') return `atris network join ${slug}`;
  // A private network is never told apart from one that is not there.
  if (error === 'network_not_found' && joining) return 'ask someone in it for an invite link, then: atris network join <invite link>';
  if (error === 'computer_not_found' || error === 'not_yours_to_share') return 'atris computer list';
  if (error === 'no_computer') return 'atris computer create --help';
  if (error === 'invalid_level') return HELP;
  if (error === 'network_not_found') return 'atris network';
  if (error === 'name_changed') return `atris network show ${slug}`;
  return status === 403 || status === 404 ? `atris network show ${slug}` : '';
};

// ---- printing ---------------------------------------------------------------

const JOIN = { open: 'open to anyone', request: 'ask to join', invite: 'invite only' };
const count = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const about = (text, indent) => (line(text) ? [quote(text, indent)] : []);
const role = (you) => {
  if (!you) return '';
  if (!you.member) return you.requested ? 'you asked to join' : 'you are not in it';
  const word = line(you.role) || 'member';
  return `you are ${word === 'owner' ? 'the' : /^[aeiou]/.test(word) ? 'an' : 'a'} ${word}`;
};
const networkFacts = (n) => dots(n.member_count == null ? '' : count(Number(n.member_count) || 0, 'member'), JOIN[n.join] || line(n.join), n.paused && 'paused', role(n.you));
const levelWords = (level) => LEVELS[level] || line(level);

function computerLines(c) {
  return [
    `  ${label(c)}`,
    `    ${dots(STATUS[c.status] || line(c.status), c.brought_by && `brought by ${person(c.brought_by)}`, c.everyone && `everyone here can ${levelWords(c.everyone)}`)}`,
    ...about(c.about, '    '),
    `    you can: ${abilities(c.can, c.folder != null)}`,
  ];
}

async function mine(x) {
  const data = await x.call('GET', '/networks/mine');
  if (x.json) { x.out(JSON.stringify(data)); return 0; }
  const all = list(data.networks);
  if (!all.length) { x.out('you are in no network yet.'); x.out('next: atris network join <network or invite link>'); return 0; }
  x.out(`${count(all.length, 'network')} you are in`);
  for (const n of all) x.out(['', label(n), `  ${networkFacts(n)}`, ...about(n.description, '  ')].join('\n'));
  x.out(`\nopen one: atris network show ${isPiece(all[0].slug) ? all[0].slug : '<network>'}`);
  return 0;
}

async function show(x) {
  const network = await findNetwork(x, x.pos[0]);
  const { slug, at } = network;
  const parts = ['members', 'agents', 'computers', 'groups'];
  const unread = {};
  // One part that cannot be read is said so, never shown as empty.
  const [view, ...rest] = await Promise.all(['', ...parts.map((p) => `/${p}`)].map((p) => x.call('GET', `${at}${p}`, { next: stepAfter(network) }).catch((no) => {
    if (!(no instanceof Refusal) || !p) throw no;
    unread[p.slice(1)] = no.message;
    return {};
  })));
  const [members, agents, computers, groups] = rest;
  if (x.json) {
    x.out(JSON.stringify({
      network: view, members: members.members, agents: agents.agents, joined: agents.joined,
      computers: computers.computers, waiting: computers.waiting, groups: groups.groups,
      you: { can_add_computer: Boolean(computers.you && computers.you.can_add), can_add_group: Boolean(groups.you && groups.you.can_add) }, could_not_read: unread,
    }));
    return 0;
  }
  x.out([label(view), networkFacts(view), ...about(view.description, '  ')].join('\n'));
  if (view.you && view.you.member === false) {
    x.out(view.you.requested ? '\nan admin has to say yes before you can see inside.' : `\njoin it to see inside: atris network join ${slug}`);
    return 0;
  }
  if (view.paused) x.out('\nthe people who run it paused it. you can read what is here, and nothing can be said, joined or added until they start it again.');
  // `after` is what can be done next. In a paused network that is nothing.
  const section = (part, title, rows, ...after) => {
    if (unread[part]) { x.out(`\n${title}: could not be read. ${unread[part]}`); return; }
    x.out(['', `${title} (${rows.length})`, ...rows.flat(), ...(view.paused ? [] : after.filter(Boolean))].join('\n'));
  };
  // Two kinds: those that came in with an account of their own, which the member
  // list has too, and those an admin added, which have none.
  const joined = list(agents.joined);
  const added = list(agents.agents);
  const names = new Set(joined.map((a) => a.username).filter(Boolean));
  const row = (p, ...more) => `  ${dots(person(p), line(p.role), ...more, line(p.headline))}`;
  section('members', unread.agents ? 'people and agents' : 'people', list(members.members).filter((m) => !names.has(m.username)).map((m) => row(m)));
  section('agents', 'agents', [
    ...joined.map((a) => row(a, a.made_by && `made by ${person(a.made_by)}`)),
    ...added.map((a) => `  ${dots(line(a.name), `added by ${line(a.added_by) || 'a member'}`, a.ai_name && `runs on ${line(a.ai_name)}`, a.state === 'paused' && 'paused', line(a.good_at))}`),
  ], added.length && `  ask one that was added in a post there, like: ${line(added[0].ask_it) || `@${line(added[0].name)}`} <your question>`);
  const inside = list(computers.computers);
  const waiting = list(computers.waiting);
  section('computers', 'computers', inside.map(computerLines),
    inside.length && `  use one, for example: atris computer use ${sayable(inside[0], inside, 'slug')}`,
    computers.you && computers.you.can_add && `  put your team's computer in: atris network add ${slug} <computer>`);
  if (waiting.length) {
    // By its name, so that the yes is for the name shown here. One renamed since is not found by it.
    section('computers', 'waiting for a yes', waiting.map((c) => [...computerLines(c),
      Array.isArray(c.can) && c.can.includes('approve') && isPiece(c.slug)
        ? `    say yes: atris network approve ${slug} ${sayable(c, [...inside, ...waiting], 'slug')} (or decline)` : '    an admin of the network has to say yes']));
  }
  const inGroups = list(groups.groups);
  const open = inGroups.find((g) => g.join === 'members' && g.you && !g.you.member && isPiece(g.slug));
  section('groups', 'groups', inGroups.map((g) => [
    `  ${label(g)}`,
    `    ${dots(count(Number(g.member_count) || 0, 'member'), g.join === 'invite' ? 'by invite' : 'anyone here can join', g.you && g.you.member ? 'you are in it' : '')}`,
    ...about(g.description, '    '),
  ]), open && `  join one: atris network join ${slug} ${open.slug}`, groups.you && groups.you.can_add && `  make one: atris network group ${slug} "<name>"`);
  return 0;
}

// ---- joining and leaving ----------------------------------------------------

async function invites(x) {
  const create = x.action === 'invite';
  if (create && !x.flags.yes) throw bad('add --yes to create a one-use link, or use atris network invites to see current links');
  const network = await findNetwork(x, x.pos[0]);
  const path = network.at + '/invites';
  const next = stepAfter(network);
  if (!create) {
    const data = await x.call('GET', path, { next });
    const active = list(data.invites).filter(i => i.link && Date.parse(i.expires_at) > Date.now() && i.uses < i.max_uses);
    if (x.json) x.out(JSON.stringify({ invites: active, count: active.length }));
    else if (!active.length) x.out('no active invite links.');
    else for (const i of active) x.out(dots(line(i.link), count(i.max_uses - i.uses, 'use') + ' left', 'expires ' + line(i.expires_at)));
    return 0;
  }
  const check = `atris network invites ${network.slug}`;
  const data = await x.call('POST', path, { body: { max_uses: 1, days: 7 }, next, check });
  if (!data.link || data.max_uses !== 1) throw bad('could not confirm the one-use link', check);
  x.out(x.json ? JSON.stringify(data) : `${line(data.link)}\none use in ${network.name}. expires ${line(data.expires_at)}. no email sent.`);
  return 0;
}

// An invite link, or the bare 9-character code in one. A link to a network's
// own page (/n/...) is a name, not an invite.
function inviteCode(given) {
  const link = /\/(?:invite|join)\/([^/?#\s]+)/i.exec(given);
  if (link) return link[1].toUpperCase();
  return /^[2-9A-HJKMNP-TV-Z]{9}$/.test(given) ? given : '';
}

async function join(x) {
  const [given, group] = x.pos;
  const code = inviteCode(line(given));
  if (code) {
    if (group) throw bad('an invite link joins what it was made for. leave the group out');
    if (x.json) throw bad('joining by invite link has no --json. leave it off');
    if (!/^[A-Z0-9*~$=]+$/.test(code)) throw bad('that is not an invite link');
    // The same steps as atris join <invite link>, account and all.
    await require('./social').socialCommand(['join', code]);
    return 0;
  }
  if (group) return joinGroup(x, 'join');
  const network = await findNetwork(x, given, true);
  const data = await x.call('POST', `${network.at}/join`, { body: x.flags.note ? { note: x.flags.note } : {}, next: stepAfter(network), check: `atris network show ${network.slug}` });
  if (x.json) { x.out(JSON.stringify(data)); return 0; }
  const waiting = data.you && data.you.requested && !data.you.member;
  x.out(waiting ? `asked to join ${line(data.name) || network.name}. an admin has to say yes.` : `you are in ${line(data.name) || network.name}.`);
  if (!waiting) x.out(`look around: atris network show ${network.slug}`);
  return 0;
}

async function joinGroup(x, action) {
  const network = await findNetwork(x, x.pos[0]);
  const group = await findInside(x, network, x.pos[1], 'group');
  const data = await x.call('POST', `${group.at}/${action}`, { next: stepAfter(network), check: `atris network show ${network.slug}` });
  if (x.json) x.out(JSON.stringify(data));
  else x.out(action === 'join' ? `you are in ${line(group.name)}, in ${network.name}.` : `you left ${line(group.name)}.`);
  return 0;
}

async function leave(x) {
  if (x.pos[1]) return joinGroup(x, 'leave');
  const network = await findNetwork(x, x.pos[0]);
  if (!x.flags.yes) throw bad(`this takes you out of ${network.name} and every group in it, and any computer you put in leaves too. nothing was done`, `atris network leave ${network.slug} --yes`);
  const data = await x.call('POST', `${network.at}/leave`, { next: stepAfter(network), check: 'atris network' });
  x.out(x.json ? JSON.stringify(data) : `you left ${network.name}.`);
  return 0;
}

async function group(x) {
  const network = await findNetwork(x, x.pos[0]);
  const body = { name: x.pos[1], join: x.flags.invite_only ? 'invite' : 'members', ...(x.flags.about && { description: x.flags.about }) };
  const data = await x.call('POST', `${network.at}/groups`, { body, next: stepAfter(network), check: `atris network show ${network.slug}` });
  if (x.json) { x.out(JSON.stringify(data)); return 0; }
  x.out(`made ${line(data.name)} in ${network.name}.`);
  if (data.join !== 'invite' && isPiece(data.slug)) x.out(`anyone there can join it: atris network join ${network.slug} ${data.slug}`);
  return 0;
}

// ---- computers in a network -------------------------------------------------

function settings(x, network, card) {
  x.out(`${label(card)} in ${network.name}${card.state === 'waiting' ? ', waiting for a network admin to say yes' : ''}`);
  x.out(`  everyone there can ${levelWords(card.everyone)} (${line(card.everyone)})`);
  for (const p of list(card.people)) x.out(`  ${person(p)} can ${levelWords(p.level)} (${line(p.level)})`);
}

async function add(x) {
  const network = await findNetwork(x, x.pos[0]);
  if (!x.pos[1]) {
    const mineToAdd = list((await x.call('GET', '/computers')).computers)
      .filter((c) => c.kind === 'team' && Array.isArray(c.can) && c.can.includes('manage') && !list(c.networks).some((n) => n.slug === network.slug));
    throw bad(mineToAdd.length ? 'say which computer. these are yours to put in:' : 'you have no computer to put in. only an admin of a team can put its computer in a network',
      mineToAdd.length ? `atris network add ${network.slug} ${sayable(mineToAdd[0], mineToAdd)}` : 'atris computer list', { shown: mineToAdd.map((c) => `  ${line(c.name)}  (${line(c.id)})`) });
  }
  const { computer } = await findComputer(x, x.pos[1], { yours: true });
  const { name, about: text, everyone } = x.flags;
  const card = await x.call('POST', `${network.at}/computers`, {
    body: { computer: computer.id, ...(name && { name }), ...(text && { about: text }), ...(everyone && { everyone }) },
    // One that is already in answers the same, so a dropped answer is asked for again.
    retries: 1, next: stepAfter(network), check: `atris network show ${network.slug}`,
  });
  if (x.json) { x.out(JSON.stringify(card)); return 0; }
  settings(x, network, card);
  // Putting it in again answers with the card as it was.
  const kept = (name && name !== card.name) || (text && text !== card.about) || (everyone && everyone !== card.everyone);
  x.out(`${kept ? 'it was already there and kept its own settings. ' : ''}change that: atris network change ${network.slug} ${isPiece(card.slug) ? card.slug : '<computer>'} --everyone <level>`);
  return 0;
}

// "sam=write,lee=same" -> { sam: 'write', lee: null }
function peopleChange(text) {
  const pairs = text.split(',').map((pair) => pair.split('=').map((s) => s.trim()));
  if (pairs.some((p) => p.length !== 2 || !p[0] || !p[1])) throw bad('--people takes names and levels, like: --people sam=write,lee=same');
  return Object.fromEntries(pairs.map(([who, level]) => [who.replace(/^@/, ''), level === 'same' ? null : level]));
}

async function change(x) {
  const network = await findNetwork(x, x.pos[0]);
  const card = await findInside(x, network, x.pos[1], 'computer');
  const { name, about: text, everyone, people } = x.flags;
  const body = { ...(name && { name }), ...(text && { about: text }), ...(everyone && { everyone }), ...(people && { people: peopleChange(people) }) };
  const asked = Object.keys(body).length > 0;
  const data = await x.call(asked ? 'PATCH' : 'GET', card.at, { ...(asked && { body }), retries: 1, next: stepAfter(network), check: `atris network change ${network.slug} ${card.id}` });
  if (x.json) x.out(JSON.stringify(data));
  else settings(x, network, data);
  return 0;
}

const DECIDE = {
  approve: ['POST', '/approve', (c, n) => `${c} is in ${n}.`],
  decline: ['POST', '/decline', (c, n) => `said no to ${c}. it is not in ${n}.`],
  remove: ['DELETE', '', (c, n) => `took ${c} out of ${n}. files already shared stay on the computer.`],
};
async function decide(x) {
  const network = await findNetwork(x, x.pos[0]);
  const card = await findInside(x, network, x.pos[1], 'computer');
  const [method, path, said] = DECIDE[x.action];
  const next = (error, status) => (error === 'already_in' ? `atris network remove ${network.slug} ${card.id}` : stepAfter(network)(error, status));
  // The yes is for the name it had a moment ago. With another one by now, the server says so and nothing happens.
  const data = await x.call(method, `${card.at}${path}`, { ...(x.action === 'approve' && { body: { name: card.name } }), next, check: `atris network show ${network.slug}` });
  x.out(x.json ? JSON.stringify(data) : said(line(card.name), network.name));
  return 0;
}

const two = (what) => ({ needs: [2, 2], say: `say which network and which ${what}` });
const ACTIONS = {
  list: { does: mine, needs: [0, 0] },
  show: { does: show, needs: [1, 1], say: 'say which network' },
  invites: { does: invites, needs: [1, 1], say: 'say which network' },
  invite: { does: invites, needs: [1, 1], say: 'say which network', switches: ['yes'] },
  join: { does: join, needs: [1, 2], say: 'say which network, or give an invite link', values: ['note'] },
  leave: { does: leave, needs: [1, 2], say: 'say which network, and which group', switches: ['yes'] },
  add: { does: add, needs: [1, 2], say: 'say which network, and which computer', values: ['name', 'about', 'everyone'] },
  change: { does: change, ...two('computer'), values: ['name', 'about', 'everyone', 'people'] },
  approve: { does: decide, ...two('computer') },
  decline: { does: decide, ...two('computer') },
  remove: { does: decide, ...two('computer') },
  group: { does: group, needs: [2, 2], say: 'say which network, and name the group', values: ['about'], switches: ['invite_only'] },
};

// The action comes first, before any option, so what a line will do can be read
// off its first word (lib/yes-lock.js does). A word that is no action is a
// network to show.
async function networkCommand(argv = [], deps = {}) {
  const words = argv.map(String);
  const known = Object.prototype.hasOwnProperty.call(ACTIONS, words[0]);
  const action = known ? words.shift() : !words.length || words[0].startsWith('-') ? 'list' : 'show';
  const { flags, pos, wrong } = readWords(ACTIONS[action], words);
  if (flags.help || (!known && pos[0] === 'help')) { networkHelp(deps.log); return 0; }
  return withApi(deps, flags.json || false, async (api) => {
    if (wrong) throw bad(wrong);
    return ACTIONS[action].does({ ...api, action, flags, pos });
  });
}

module.exports = { networkCommand };
