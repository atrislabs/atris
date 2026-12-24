'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');

// 10:30 pm on Oct 22 in Los Angeles is already Oct 23 in UTC.
const FAKE_CLOCK = `
const RealDate = Date;
const FIXED = RealDate.parse('2026-10-23T05:30:00Z');
class FakeDate extends RealDate {
  constructor(...args) { if (args.length === 0) super(FIXED); else super(...args); }
  static now() { return FIXED; }
}
global.Date = FakeDate;
`;

function runInLosAngelesEvening(body, cwd = ROOT) {
  const res = spawnSync(process.execPath, ['-e', FAKE_CLOCK + body], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, TZ: 'America/Los_Angeles', ROOT, ATRIS_SKIP_UPDATE_CHECK: '1', CI: '1' },
  });
  assert.equal(res.status, 0, res.stderr);
  return res.stdout.trim();
}

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-local-day-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('the daily digest day is the local day', () => {
  const out = runInLosAngelesEvening(`
    const { localDay } = require(process.env.ROOT + '/lib/local-day');
    console.log(localDay());
  `);
  assert.equal(out, '2026-10-22');
  const src = fs.readFileSync(path.join(ROOT, 'commands', 'autoland.js'), 'utf8');
  const block = src.slice(src.indexOf('// 4. daily digest at the configured hour'));
  const todayLine = block.split('\n').find((line) => line.includes('const today ='));
  // The digest hour is read with getHours(), local; the day it compares must be local too.
  assert.match(todayLine, /localDay\(\)/);
});

test('the upgrade from UTC stamps neither repeats nor skips a digest', () => {
  const out = runInLosAngelesEvening(`
    const { digestHourDue, digestSentToday } = require(process.env.ROOT + '/commands/autoland');
    const now = new Date();
    console.log(JSON.stringify([
      // the computer slept through 9 this morning; one that never sent a digest waits for its hour
      digestHourDue({ last_digest_date: '2026-10-21' }, 9, now), digestHourDue({}, 9, now),
      // sent tonight under the old UTC stamp: already sent, no second digest
      digestSentToday({ last_digest_date: '2026-10-23' }, now),
      // sent yesterday under the old stamp: due
      digestSentToday({ last_digest_date: '2026-10-22' }, now),
      // sent tonight under the new local stamp: already sent
      digestSentToday({ last_digest_date: '2026-10-22', last_digest_local: true }, now),
      // a local stamp from two days back: due
      digestSentToday({ last_digest_date: '2026-10-21', last_digest_local: true }, now),
      digestSentToday({}, now),
    ]));
  `);
  assert.deepEqual(JSON.parse(out), [true, false, true, false, true, false, false]);
});

test('across the spring clock change an old stamp sends the digest instead of skipping it', () => {
  const res = spawnSync(process.execPath, ['-e', `
    const { digestSentToday } = require(process.env.ROOT + '/commands/autoland');
    // 4 pm on Mar 7 (winter time) and 4 pm on Mar 8 (summer time) are both Mar 8 in UTC
    const now = new Date(2026, 2, 8, 16, 5);
    const normal = new Date(2026, 2, 12, 16, 5);
    console.log(JSON.stringify([
      digestSentToday({ last_digest_date: '2026-03-08' }, now),
      digestSentToday({ last_digest_date: '2026-03-12' }, normal),
      digestSentToday({ last_digest_date: '2026-03-13' }, normal),
    ]));
  `], { encoding: 'utf8', env: { ...process.env, TZ: 'America/Los_Angeles', ROOT, ATRIS_SKIP_UPDATE_CHECK: '1', CI: '1' } });
  assert.equal(res.status, 0, res.stderr);
  // ambiguous: send; 4 pm summer time is 11 pm UTC the same day, so Mar 12 is tonight
  assert.deepEqual(JSON.parse(res.stdout.trim()), [false, true, false]);
});
