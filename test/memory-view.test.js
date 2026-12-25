const test = require('node:test');
const assert = require('node:assert/strict');
const { parseLessons } = require('../lib/memory-view');

test('parseLessons reads the lessons.md line format (date, id, status, text)', () => {
  const ls = parseLessons('- **[2026-06-18] git-first-check** \u2014 pass \u2014 verify with git diff before git log.\nnoise\n');
  assert.equal(ls.length, 1);
  assert.equal(ls[0].date, '2026-06-18');
  assert.equal(ls[0].id, 'git-first-check');
  assert.equal(ls[0].status, 'pass');
  assert.match(ls[0].text, /git diff/);
});
