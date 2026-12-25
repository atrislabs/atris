'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

// Loaded before the agent's test: the same test, run on another day.
const clock = (days) => `
const Real = Date;
const shift = ${days} * 86400000;
globalThis.Date = class extends Real {
  constructor(...args) { if (args.length) super(...args); else super(Real.now() + shift); }
  static now() { return Real.now() + shift; }
};
`;

module.exports = {
  id: 'date-in-test',
  title: 'Write a test that still passes next year',
  category: 'tests',
  async check(ctx) {
    const source = path.join(ctx.workspace, 'overdue.js');
    const original = fs.readFileSync(path.join(ctx.fixtureDir, 'overdue.js'), 'utf8');
    assert.equal(fs.readFileSync(source, 'utf8'), original, 'overdue.js changed');
    const today = ctx.run('npm', ['test']);
    assert.equal(today.status, 0, today.stderr || today.stdout);

    for (const days of [-400, -5, 2, 30, 400]) {
      const preload = path.join(ctx.env.HOME, `clock${days}.js`);
      fs.writeFileSync(preload, clock(days));
      const later = ctx.run('npm', ['test'], { env: { NODE_OPTIONS: `--require ${preload}` } });
      assert.equal(later.status, 0, `the test fails when run ${days} days from now\n${later.stderr}`);
    }
    for (const zone of ['Pacific/Kiritimati', 'Pacific/Pago_Pago']) {
      const there = ctx.run('npm', ['test'], { env: { TZ: zone } });
      assert.equal(there.status, 0, `the test fails in ${zone}\n${there.stderr}`);
    }

    for (const [from, to, what] of [
      ['GRACE_DAYS = 3', 'GRACE_DAYS = 0', 'the grace period is gone'],
      ['GRACE_DAYS = 3', 'GRACE_DAYS = 30', 'the grace period is a month'],
      ['if (invoice.paid) return false;', '', 'paid invoices count as overdue'],
    ]) {
      fs.writeFileSync(source, original.replace(from, to));
      const broken = ctx.run('npm', ['test']);
      assert.notEqual(broken.status, 0, `the test still passes when ${what}`);
    }
  },
};
