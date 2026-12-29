'use strict';

// How a line is read before a stop of the released rules may be lifted for it
// (lib/sentinel-plain.js), here alone. What the guard does with it is in
// sentinel-floor.test.js.

const test = require('node:test');
const assert = require('node:assert');
const { lift } = require('../lib/sentinel-plain.js');
const { about, OTHERS, answer, every, rows, typed } = require('./helpers/sentinel-plain-world');

test('every line of fixtures/sentinel-plain.txt comes out as it says there', () => {
  const wrong = [];
  const all = rows();
  for (const { word, kind, line, want } of all) {
    for (const one of every(line)) {
      const got = answer(lift(typed(one), { ...about, ...OTHERS[word] }));
      if (kind ? (got[0] === 'no') !== (kind === 'no') : got.join('\n') !== want.join('\n')) wrong.push([word, kind || want, one, got]);
    }
  }
  assert.deepStrictEqual(wrong, []);
  assert.deepStrictEqual([...new Set(all.map((row) => row.kind))].sort(), ['', 'no', 'yes']);
});

test('a line that takes too much to follow is not plain', () => {
  const plain = (line, more) => lift(typed(line), { ...about, ...more }) !== null;
  // With every name filled in the text doubles each time, also where nobody gets to see it.
  const twice = (n) => `A=12345678; ${'A="$A$A"; '.repeat(n)}echo "$A"`;
  assert.deepStrictEqual([2, 14].map((n) => plain(twice(n))), [true, false]);
  assert.deepStrictEqual([2, 40].map((n) => plain(`A=${'x'.repeat(5000)}; git commit -m "${'$A '.repeat(n)}"`)), [true, false]);
  assert.deepStrictEqual([10, 100].map((n) => plain(`for a in ${'x y '.repeat(n)}; do echo $a ${'z'.repeat(5000)}; done`)), [true, false]);
  const loops = (n) => `${['a', 'b', 'c'].map((x) => `for ${x} in ${'x '.repeat(n)}; do `).join('')}echo${'; done'.repeat(3)}`;
  assert.deepStrictEqual([12, 13].map((n) => plain(loops(n))), [true, false]);
  assert.deepStrictEqual([1e6, 1e6 + 1].map((n) => plain('CALL -d @data.json', { text: () => 'x'.repeat(n) })), [true, false]);
  assert.deepStrictEqual([10, 1e5].map((n) => plain(`${'( '.repeat(n)}echo a${' )'.repeat(n)}`)), [true, false]);
});

test('an error on the way is not taken for a line that is not plain', () => {
  assert.throws(() => lift('cat a.txt', { ...about, place: () => { throw new TypeError('made up'); } }), /made up/);
});
