'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chanceOfGain, compare, grade } = require('../scripts/guide-loop');

const source = fs.readFileSync(path.join(__dirname, '..', 'lib', 'intents.js'), 'utf8');
const tasks = [{ say: 'run overnight', accept: ['keep_going'] }, { say: 'purple elephant', accept: [] }];

test('a wrong command costs more than not being sure', () => {
  assert.equal(grade(tasks[0], 'keep_going'), 1);
  assert.equal(grade(tasks[0], null), 0);
  assert.equal(grade(tasks[0], 'clean_up'), -1);
  assert.equal(grade(tasks[1], null), 1);
  assert.equal(grade(tasks[1], 'clean_up'), -1);
});

test('a small gain is chance and a steady one is not', () => {
  assert.equal(chanceOfGain([1, 0, 0]), 0.5);
  assert.equal(chanceOfGain([1, 1, 1, 1, 1, 1]), 1 / 64);
});

test('the same matcher gains nothing', () => {
  const { gain } = compare(source, source, tasks);
  assert.equal(gain.points, 0);
  assert.equal(gain.chance, 1);
});

test('a candidate cannot read other files', () => {
  const nosy = `${source}\nrequire('fs').readFileSync(${JSON.stringify(__filename)});`;
  assert.throws(() => compare(source, nosy, tasks), /ERR_ACCESS_DENIED/);
});

test('a candidate cannot stop an action from asking first', () => {
  assert.throws(() => compare(source, source.replace('confirm: true', 'confirm: false'), tasks), /asks first/);
});
