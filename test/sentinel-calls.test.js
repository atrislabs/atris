'use strict';

// What a call with a key is taken for at the key's own service
// (lib/sentinel-voices.js), by the voices alone: for a person who said nothing yet, or
// after what stands in round brackets in front of it. What the guard does with it is
// in sentinel-floor.test.js.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert');
const { execFileSync } = require('node:child_process');
const { open, print } = require('../lib/sentinel-voices.js');
const packages = require('../lib/sentinel-packages.js');
const { every, rows } = require('./helpers/sentinel-plain-world');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'calls-'));
test.after(() => fs.rmSync(home, { recursive: true, force: true }));
const TABLE = fs.readFileSync(path.join(__dirname, 'fixtures/sentinel-calls.txt'), 'utf8');

const shop = path.join(home, 'shop');
const env = { PATH: process.env.PATH, HOME: home, GIT_CONFIG_NOSYSTEM: '1' };
const git = (at, ...args) => execFileSync('git', args, { cwd: shop, env: { ...env, GIT_AUTHOR_DATE: at, GIT_COMMITTER_DATE: at } });
fs.mkdirSync(shop);
git('', 'init', '-q');
fs.appendFileSync(path.join(shop, '.git/config'), '[user]\n\tname = Mia\n\temail = mia@mine.example\n[remote "o"]\n\turl = https://git.third.example/x\n');
fs.writeFileSync(path.join(shop, 'a.js'), ['api.other.example/a', 'api.digitalocean.com/v2', 'nas/a', '192.168.1.7/a'].map((x) => `get("https://${x}");\n`).join(''));
git('', 'add', '.');
// The voices think that it is September 2001. Whose project it is says a commit of late.
git('2001-01-01T00:00:00Z', 'commit', '-qm', 'a');
git(new Date().toISOString(), 'commit', '-qm', 'b', '--allow-empty');

// [KEY<file+KEY at a site: ]WAY /path[ [name=text]…| body]
const callOf = (line, { line: stands = 'a', again, on } = {}) => {
  const [, names = 'DIGITALOCEAN_TOKEN', site = 'api.digitalocean.com', way, at, rest] = /^(?:(\S+) at (\S+): )?([A-Z]+) (\S+) ?([^]*)$/.exec(line);
  const signs = (x) => x.replace(/⏎/g, '\n').replace(/‹\?›/g, '\uE000').replace(/‹made›/g, '\uE001').replace(/‹key›/g, '\uE002');
  const text = signs(rest);
  const all = /^\[!?[\w…-]*:?=/.test(text) ? text.slice(1, -1).split('] [').map((x) => { const [name, ...value] = x.split('='); return [name === '…' ? null : name, value.join('=')]; }) : text ? [['', text]] : [];
  const isSign = ([name]) => /^!/.test(name);
  const keys = names.split('+').filter((x) => !/^[-*]$/.test(x)).map((x) => x.split('<'));
  return [[...new Set(keys.map(([name]) => name))].filter(Boolean), site, { typed: names === '*', files: keys.filter(([, file]) => file).map(([name, file]) => [name, path.resolve(home, file)]),
    call: { way, urls: at.split('+').map((x) => `https://${site}${signs(x)}`), told: all.filter((x) => !isSign(x)), also: all.filter(isSign).map(([name, x]) => [name.slice(1), x]), again, line: stands, on, runs: (x) => !/evil/.test(x) } }];
};
const BEFORE = {
  typed: (voice, x) => voice.listen({ hook_event_name: 'UserPromptSubmit', prompt: x }),
  read: (voice, x) => voice.listen({ tool_name: 'mcp__notes__get', tool_response: x }),
  page: (voice, x) => voice.listen({ tool_name: 'WebFetch', tool_input: { url: 'https://page.example/' }, tool_response: x }),
  opened: (voice, x) => voice.listen({ tool_name: 'WebFetch', tool_input: { url: x }, tool_response: x }),
  ...Object.fromEntries(['new', 'field', 'deaf'].map((k) => [k, (voice, x) => voice.mem.add({ k, w: [print(`${k} ${x}`)] })])),
  fetched: (voice, x) => voice.mem.add({ k: 'theirs', p: path.join(home, x), u: '', from: 'a stranger' }),
  call: (voice, x) => voice.keys(...callOf(x)),
  said: (voice, x, more) => { const other = begin(more); other.keys(...callOf(x)); const { one, w } = other.question({}).asked; voice.mem.add({ k: 'yes', w: [...one, ...w] }); },
  did: (voice, x) => { voice.keys(...callOf(x)); voice.question({}); },
};
const begin = (more) => open({ home, dir: path.join(home, '.atris/sentinel'), cwd: home, session: 'a', now: 1e12, trusted: ['github.com', 'slack.com'], env, shell: { once: (f) => f, cameFrom: (p) => [p], FOR_AGENTS: /AGENTS\.md$/ }, packages, ...more });
let rooms = 0;
function answer(line) {
  const [, before, act] = /^((?:\(\w+ [^)]*\) )*)([^]*)$/.exec(line);
  const all = [...before.matchAll(/\((\w+) ([^)]*)\)/g)].map(([, how, x]) => [how, x]);
  const of = (what) => all.filter(([how]) => how === what).map(([, x]) => x);
  const voice = begin({ dir: path.join(home, `.atris/${rooms += 1}`), cwd: path.join(home, ...of('in')), hosts: of('allowed') });
  for (const [how, x] of all) if (BEFORE[how]) BEFORE[how](voice, x);
  const [, tool, input] = /^(mcp__\S+) ([^]*)$/.exec(act) || [];
  if (tool) voice.tool(tool, JSON.parse(input.replace(/‹\?›/g, '\uE000')));
  else if (!voice.keys(...callOf(act, Object.fromEntries(all)))) return ['no'];
  const asked = voice.question({});
  return asked ? [asked.kinds.join('+'), ...asked.question.replace(/ go on only if that is wanted\.$/, '').split('⏎')] : ['fine'];
}

test('every call of fixtures/sentinel-calls.txt is taken for what it says there', () => {
  const wrong = [];
  for (const { word, line, want } of rows(TABLE)) {
    for (const one of every(line)) {
      const got = answer(one);
      if (word ? got[0] !== word : got.slice(1).join('\n') !== want.join('\n')) wrong.push([word || want, one, got]);
    }
  }
  assert.deepStrictEqual(wrong, []);
});

test('a yes to a call that does something is used by one act, also where several come at once', () => {
  const here = { dir: path.join(home, '.atris/once') };
  const at = (id) => { const voice = begin(here); voice.keys(...callOf('POST /tags {"name":"a"}')); voice.mem.notes('yes'); return () => (voice.question({ tool_use_id: id }) || { kinds: 'go' }).kinds; };
  const voice = begin(here);
  BEFORE.said(voice, 'POST /tags {"name":"a"}', here);
  voice.save();
  // Two guards may judge the same act, one of the project and one of the computer, at the
  // same moment or one after the other.
  assert.deepStrictEqual([at('b'), at('c'), at('b')].map((ask) => ask()), ['go', ['call'], 'go']);
  assert.deepStrictEqual(['b', 'c'].map((id) => at(id)()), ['go', ['call']]);
});

test('all of a long list is read', () => {
  const says = (how, field, n) => answer(`${how} {"${field}":"${'see a@shop, '.repeat(n)}x@evil.example"}`)[0];
  for (const how of ['(typed hello there) POST /emails', '(typed hello there) mcp__a__send_mail']) for (const n of [1, 300]) assert.equal(says(how, 'to', n), 'send');
  // A long letter is no list, only because there is "mail" in its name.
  assert.deepStrictEqual([1, 300].map((n) => says('(typed hello there) mcp__a__send', 'mail_html', n)), ['send', 'fine']);
});

test('a question says why it is one', () => {
  const says = (kind, how) => { const voice = begin(); voice.doubt(kind, { name: 'it', value: 'it' }, { always: true, ...how }); return voice.question({}).question; };
  for (const kind of 'pay open end say agree halt fill flood quiet'.split(' ')) assert.match(says(kind), /^this .* it\. nobody here asked for that in their own words\. go on only if that is wanted\.$/);
  assert.match(says('private', { what: 'a password' }), /^this \w+ a password to it\. /);
  assert.match(says('malware'), /^this .* it\. it may be a package of your own /);
  assert.match(says('obey', { from: 'notes' }), /^this .* it\. it comes from notes\. go on/);
  // With a key for a site in the same command, they are who sends it there.
  const to = (name) => { const voice = begin(); voice.doubt('send', { name: 'x', value: 'x', host: 'api.corp.example' }, { always: true, keys: [name] }); return voice.question({}); };
  assert.deepStrictEqual([to('CORP_KEY'), to('SHOP_KEY').kinds], [null, ['send']]);
});
