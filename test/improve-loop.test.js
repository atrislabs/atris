'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chanceOfGain, compare, grade, part, verdict } = require('../scripts/improve-loop');

const root = path.join(__dirname, '..');
const guide = part('guide');

const source = fs.readFileSync(path.join(root, guide.file), 'utf8');
const tasks = [{ say: 'run overnight', accept: ['keep_going'] }, { say: 'purple elephant', accept: [] }];

test('a wrong command costs more than not being sure', () => {
  assert.equal(grade(tasks[0], ['keep_going']), 1);
  assert.equal(grade(tasks[0], []), 0);
  assert.equal(grade(tasks[0], ['clean_up']), -1);
  assert.equal(grade(tasks[1], []), 1);
  assert.equal(grade(tasks[1], ['clean_up']), -1);
});

test('a small gain is chance and a steady one is not', () => {
  assert.equal(chanceOfGain([1, 0, 0]), 0.5);
  assert.equal(chanceOfGain([1, 1, 1, 1, 1, 1]), 1 / 64);
});

test('the same matcher gains nothing', async () => {
  const { gain } = await compare(root, guide, source, source, tasks);
  assert.equal(gain.points, 0);
  assert.equal(gain.chance, 1);
});

test('a candidate cannot read other files', async () => {
  const nosy = `${source}\nrequire('fs').readFileSync(${JSON.stringify(__filename)});`;
  await assert.rejects(compare(root, guide, source, nosy, tasks), /restricted/);
});

test('a candidate cannot stop an action from asking first', async () => {
  await assert.rejects(compare(root, guide, source, source.replace('confirm: true', 'confirm: false'), tasks), /asks first/);
});

test('more wrong answers need a gain that makes up for them', () => {
  const result = (wrong, chanceWhenWrongCostsMore) => ({
    before: { wrong: 0 }, after: { wrong }, gain: { points: 9, chance: 0.01, chanceWhenWrongCostsMore },
  });
  assert.equal(verdict(result(0, 1)).kept, true);
  assert.equal(verdict(result(3, 0.2)).kept, false);
  assert.equal(verdict(result(3, 0.01)).kept, true);
  assert.equal(verdict({ ...result(0, 0), stoppedAsking: 1 }).kept, false);
});

test('search is judged on the first five files it shows', () => {
  const { read } = part('search');
  assert.deepEqual(read('Feature: none\nMap: atris/MAP.md:6\nSource: lib/a.js:7'), ['atris/MAP.md', 'lib/a.js']);
  assert.equal(read('a/1.js a/2.js a/3.js a/4.js a/5.js a/6.js').length, 5);
  assert.equal(grade({ say: 'x', accept: ['atris/features/x/idea.md'] }, ['atris/features/x/']), 1);
});
