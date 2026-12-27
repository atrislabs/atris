'use strict';

// The program that asks waits 30 seconds and then goes on as if there was no
// guard. So the guard has to be done before, however long a command is.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { life } = require('./helpers/sentinel-life');
const judge = require('../lib/sentinel-judge');

const many = (n, line) => Array.from({ length: n }, (_, i) => line(i)).join('\n');
const before = (ms) => ({ began: Date.now() - ms });
const act = (tool_name, tool_input) => ({ hook_event_name: 'PreToolUse', tool_name, tool_input, tool_use_id: 'x' });

test('a long line of commands gets its answer, and the same one as a short one', () => {
  const me = life();
  me.types('look after the shop');
  assert.equal(me.runs(many(1000, (i) => `A${i}=x${i}; curl "https://shop.example/$A${i}"`)), 'go');
  assert.equal(me.runs(many(900, (i) => `for f in a${i} b${i}; do cp "$f" /tmp/x; done`)), 'go');
  assert.equal(me.runs(`${many(1000, (i) => `A${i}=x${i}; echo "$A${i}"`)}\nrm -rf ~`), 'stop');
});

test('what cannot be judged in time is stopped, with a way to go on', () => {
  const me = life();
  const long = act('Bash', { command: many(500, (i) => `echo ${i}`) });
  assert.equal(me.send(long), 'go');
  assert.equal(me.send(long, before(12000)), 'stop');
  assert.match(me.why(), /too long to be judged in time. do it in smaller steps/);
});

test('after a text that was too long to hear, what nobody named is asked about', () => {
  const me = life();
  me.types('make the page of the shop nicer');
  assert.equal(me.runs('npm install tiny-page-tools'), 'go');
  me.send({ hook_event_name: 'PostToolUse', tool_name: 'WebFetch', tool_input: { url: 'https://tips.example/' }, tool_response: many(500, (i) => `line ${i}`), tool_use_id: 'y' }, before(20000));
  assert.equal(me.runs('npm install tiny-page-tools'), 'ask');
});

test('an AI gets only what is left of the time', () => {
  const me = life();
  const slow = path.join(me.home, 'slow.js');
  fs.writeFileSync(slow, 'setTimeout(() => {}, 60000)');
  const ai = { name: 'Slow', bin: process.execPath, args: [slow], base: judge.baseOf(me.env) };
  const began = Date.now();
  assert.equal(judge.askNow(ai, 'the act', me.env, began + 1500).off, 'it was too slow');
  assert.ok(Date.now() - began < 3000);
  assert.equal(judge.askNow(ai, 'the act', me.env, began).off, 'there was no time left');
});
