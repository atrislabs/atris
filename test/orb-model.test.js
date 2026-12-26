'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { listCodexModels } = require('../lib/orb-codex-models');

function provider(answer) {
  const calls = [];
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stdout: new PassThrough(),
    kill() { this.killed = true; this.stdout.end(); },
  });
  child.stdin.on('data', data => {
    const request = JSON.parse(String(data));
    calls.push(request.method);
    if (!request.id) return;
    const result = request.id === 1 ? {} : answer(request.params);
    if (result) setImmediate(() => child.stdout.write(JSON.stringify({ id: request.id, result }) + '\n'));
  });
  return { calls, child, spawn: () => child };
}

test('Codex picker requests every visible page without starting a turn', async () => {
  const fake = provider(({cursor}) => cursor
    ? {data: [{id:'alpha'}, {id:'beta'}]}
    : {data: [{id:'hidden', hidden:true}, {id:'alpha'}], nextCursor:'2'});
  assert.deepEqual(await listCodexModels(fake), ['alpha','beta']);
  assert.deepEqual(fake.calls, ['initialize','initialized','model/list','model/list']);
  assert.ok(fake.child.killed);
});

test('a stalled catalog or repeated cursor releases the provider and permits fallback', async () => {
  for (const fake of [provider(() => null), provider(() => ({data:[],nextCursor:'stuck'}))]) {
    assert.equal(await listCodexModels({...fake,timeout:200}), null);
    assert.ok(fake.child.killed);
  }
});
