'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { nexusCommand } = require('../commands/nexus');
const B = require('../commands/nexus-birthdays');

const col = (v, extra = {}) => ({ v, by: 'you', at: '2026-11-01T00:00:00Z', ...extra });
const card = (id, name, extra = {}, email = '') => ({ id, name, private: { extra, ...(email ? { email } : {}) } });

async function run(args, { cards = [], contacts = [], env = {}, failPatch = false } = {}) {
  const out = [];
  const errs = [];
  const calls = [];
  const request = async (pathname, options = {}) => {
    calls.push({ pathname, method: options.method || 'GET', body: options.body });
    if ((options.method || 'GET') === 'GET' && pathname.startsWith('/nexus/people?')) {
      return { ok: true, status: 200, data: { people: cards, total: cards.length } };
    }
    if (options.method === 'PATCH') return failPatch ? { ok: false, status: 500, data: {} } : { ok: true, status: 200, data: {} };
    return { ok: false, status: 404, data: { detail: 'Not Found' } };
  };
  const code = await nexusCommand(args, {
    log: (line) => out.push(String(line)),
    err: (line) => errs.push(String(line)),
    getToken: async () => ({ token: 'tok' }),
    apiRequestJson: request,
    now: () => new Date(2026, 11, 3, 12),
    env,
    readContacts: async () => contacts,
    useStore: false,
  });
  return { code, out: out.join('\n'), errs: errs.join('\n'), calls };
}

test('parseBirthday reads the same shapes as the backend and drops days that are not real', () => {
  assert.deepEqual(B.parseBirthday('1990-12-25', 2026), { month: 12, day: 25, year: 1990 });
  assert.deepEqual(B.parseBirthday('12-25', 2026), { month: 12, day: 25, year: null });
  assert.deepEqual(B.parseBirthday('--12-25', 2026), { month: 12, day: 25, year: null });
  assert.deepEqual(B.parseBirthday('1604-03-02', 2026), { month: 3, day: 2, year: null });
  assert.deepEqual(B.parseBirthday('September 29', 2026), { month: 9, day: 29, year: null });
  assert.deepEqual(B.parseBirthday('29th of Sept, 1991', 2026), { month: 9, day: 29, year: 1991 });
  assert.deepEqual(B.parseBirthday('25/12', 2026), { month: 12, day: 25, year: null });
  assert.deepEqual(B.parseBirthday({ v: '02-07' }, 2026), { month: 2, day: 7, year: null });
  assert.equal(B.parseBirthday('2030-01-01', 2026).year, null);
  assert.equal(B.parseBirthday('02-30', 2026), null);
  assert.equal(B.parseBirthday('soon', 2026), null);
  assert.equal(B.parseBirthday(42, 2026), null);
});

test('a contact row becomes the day Contacts shows, with the year only when it is a real one', () => {
  const at = (y, m, d) => String(Date.UTC(y, m - 1, d, 12) / 1000 - Date.UTC(2001, 0, 1) / 1000);
  assert.deepEqual(B.contactFromRow(['1', 'Ada', 'Lovelace', at(1604, 12, 10), '1604', 'ada@example.com,A@Example.com'], 2026),
    { name: 'Ada Lovelace', emails: ['ada@example.com', 'a@example.com'], value: '12-10' });
  assert.equal(B.contactFromRow(['2', 'Bo', 'Rae', at(1991, 2, 7), '1991', ''], 2026).value, '1991-02-07');
  assert.equal(B.contactFromRow(['3', 'No', 'Year', at(1, 5, 1), '1', ''], 2026).value, '05-01');
  assert.equal(B.contactFromRow(['4', 'Bad', 'Stamp', 'x', '', ''], 2026), null);
});

test('readContacts refuses off a Mac and says how to allow access when Contacts cannot be read', () => {
  assert.throws(() => B.readContacts({ platform: 'linux' }), /Mac only/);
  assert.throws(() => B.readContacts({ platform: 'darwin', home: '/no/such/home' }), /No Contacts/);
});

test('birthdays lists every card with one, soonest first, with 29 February kept in a short year', async () => {
  const cards = [
    card('a', 'Ada Late', { col_birthday: col('11-30') }),
    card('b', 'Bo Today', { col_bday: col('1990-12-03') }),
    card('c', 'Cy Leap', { col_birthday: col('02-29') }),
    card('d', 'Di None', {}),
    card('e', 'Ed Junk', { col_birthday: col('someday') }),
  ];
  const r = await run(['birthdays'], { cards });
  assert.equal(r.code, 0);
  assert.equal(r.out, [
    '3 birthdays on your cards, soonest first:',
    '  Bo Today: Dec 3, today, turns 36',
    '  Cy Leap: Feb 29, in 87 days',
    '  Ada Late: Nov 30, in 362 days',
  ].join('\n'));
  assert.ok(r.calls.every((c) => c.method === 'GET'));
  const j = await run(['birthdays', '--json'], { cards });
  const data = JSON.parse(j.out);
  assert.equal(data.total, 3);
  assert.deepEqual(data.birthdays.map((b) => b.in_days), [0, 87, 362]);
});

test('birthdays with none points at Contacts, and refuses a name or a stray --save before any call', async () => {
  const r = await run(['birthdays'], { cards: [card('d', 'Di None')] });
  assert.match(r.out, /No birthdays on your 1 card yet/);
  assert.match(r.out, /--from-contacts/);
  const named = await run(['birthdays', 'Ada']);
  assert.equal(named.code, 2);
  assert.equal(named.calls.length, 0);
  const save = await run(['birthdays', '--save']);
  assert.equal(save.code, 2);
  assert.equal(save.calls.length, 0);
});

test('from Contacts only shows until --save, and saves only sure matches onto cards with no birthday', async () => {
  const cards = [
    card('a', 'Ada Lovelace'),
    card('b', 'Bo Rae', {}, 'bo@example.com'),
    card('c', 'Cy Twice'), card('c2', 'Cy Twice'),
    card('d', 'Di Has', { col_birthday: col('01-01') }),
    card('e', 'Ed Clash'),
    card('f', 'Fay Notincontacts'),
  ];
  const contacts = [
    { name: 'Ada Lovelace', emails: [], value: '12-10' },
    { name: 'Robert Rae', emails: ['bo@example.com'], value: '1991-02-07' },
    { name: 'Cy Twice', emails: [], value: '03-03' },
    { name: 'Di Has', emails: [], value: '04-04' },
    { name: 'Ed Clash', emails: [], value: '05-05' },
    { name: 'Ed Clash', emails: [], value: '06-06' },
    { name: 'Solo', emails: [], value: '07-07' },
  ];
  const dry = await run(['birthdays', '--from-contacts'], { cards, contacts });
  assert.equal(dry.code, 0);
  assert.ok(dry.calls.every((c) => c.method === 'GET'), 'nothing written without --save');
  assert.match(dry.out, /7 contacts have a birthday on this Mac\./);
  assert.match(dry.out, /  Ada Lovelace: Dec 10\n  Bo Rae: Feb 7 \(same email\)/);
  assert.match(dry.out, /Left alone: 1 card that already has a birthday/);
  assert.match(dry.out, /Skipped: 3 names/);
  assert.match(dry.out, /Nothing is saved yet/);

  const wet = await run(['birthdays', '--from-contacts', '--save'], { cards, contacts });
  assert.equal(wet.code, 0);
  const patches = wet.calls.filter((c) => c.method === 'PATCH');
  assert.deepEqual(patches.map((c) => c.pathname), ['/nexus/people/a/mine', '/nexus/people/b/mine']);
  const saved = patches[1].body.extra.col_birthday;
  assert.equal(saved.v, '1991-02-07');
  assert.equal(saved.by, 'you');
  assert.equal(saved.src, 'Mac Contacts');
  assert.match(wet.out, /are saved/);
});

test('from Contacts by a helper is marked as the helper, and a failed save says how many landed', async () => {
  const cards = [card('a', 'Ada Lovelace'), card('b', 'Bo Rae')];
  const contacts = [{ name: 'Ada Lovelace', emails: [], value: '12-10' }, { name: 'Bo Rae', emails: [], value: '02-07' }];
  const helper = await run(['birthdays', '--from-contacts', '--save', '--json'], { cards, contacts, env: { CLAUDECODE: '1', ATRIS_MEMBER: 'navigator' } });
  const patch = helper.calls.find((c) => c.method === 'PATCH');
  assert.equal(patch.body.extra.col_birthday.by, 'navigator');
  assert.equal(JSON.parse(helper.out).saved, 2);
  const broken = await run(['birthdays', '--from-contacts', '--save'], { cards, contacts, failPatch: true });
  assert.equal(broken.code, 1);
  assert.match(broken.errs, /Saved 0 of 2, then stopped/);
});

test('a Mac that cannot read Contacts says so before signing in', async () => {
  const out = [];
  const errs = [];
  let asked = false;
  const code = await nexusCommand(['birthdays', '--from-contacts'], {
    log: (l) => out.push(l), err: (l) => errs.push(l),
    getToken: async () => { asked = true; return { token: 'tok' }; },
    apiRequestJson: async () => ({ ok: true, status: 200, data: {} }),
    readContacts: async () => { throw new Error('Could not read Contacts.'); },
    useStore: false,
  });
  assert.equal(code, 1);
  assert.equal(asked, false);
  assert.match(errs.join('\n'), /Could not read Contacts/);
});
