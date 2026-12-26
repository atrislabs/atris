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

test('catalog launches leave paired project records without model names', async t => {
  const fs = require('node:fs');
  const path = require('node:path');
  const root = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'orb-record-'));
  t.after(() => fs.rmSync(root, {recursive:true,force:true}));
  const fake = provider(() => ({data:[{id:'private-choice'}]}));
  assert.deepEqual(await listCodexModels({...fake,root}), ['private-choice']);
  const text = fs.readFileSync(path.join(root,'.atris','state','engine-resource.jsonl'),'utf8');
  assert.doesNotMatch(text, /private-choice/);
  const events = text.trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(events.map(e=>e.phase), ['start','end']);
  assert.equal(events[0].run_id, events[1].run_id);
});

test('a fresh model list and save both respect account and catalog changes', async t => {
  const fs = require('node:fs');
  const path = require('node:path');
  const root = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'orb-account-'));
  const prefs = require('../lib/orb-model');
  let signedIn = true;
  let models = ['first-account'];
  const picker = prefs.createPicker(root, {
    registry: () => ({ engines: [{ id: 'codex', bin: 'codex', installed: true, models: [] }] }),
    signedIn: () => signedIn,
    codexModels: () => models,
  });
  t.after(async () => {
    try { await picker({ auto: true }); }
    finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
  const first = (await picker()).choices[0];
  assert.equal(first.model, 'first-account');
  assert.equal((await picker(first)).ok, true);
  signedIn = false;
  assert.deepEqual((await picker()).choices, []);
  signedIn = true;
  models = ['second-account'];
  const current = await picker();
  assert.deepEqual(current.choices.map(c => c.model), models);
  assert.equal(current.unavailable, true);
  assert.equal(prefs.activePick(root), null);
  models = ['new-option'];
  assert.deepEqual(await picker(current.choices[0]), { ok: false, reason: 'unavailable' });
  assert.equal(prefs.readPick(root).model, 'first-account');
  assert.deepEqual((await picker()).choices.map(c => c.model), models);
});
