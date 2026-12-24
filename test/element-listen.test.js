// spends: nothing (temporary cards and a local command)
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { project } = require('./helpers/feed-project');
const { listen } = require('../lib/element-listen');
const publisher = require('../lib/element-publish');
const { walk } = require('../lib/element-walk');

test('a voice agent resumes one card until it explicitly confirms playback', async t => {
  const ctx = project(t);
  publisher.result(ctx.root, 'The second group answered sooner.', {
    project: 'studio', worker: 'scout', as: 'scout', key: 'sample', angle: 'contrarian',
    input: 'We showed two groups a sample.', take: 'Try the smaller sample first.',
  }, ctx.env);
  const { execFileSync } = require('node:child_process');
  const bin = require('node:path').resolve(__dirname, '../bin/atris.js');
  const run = (...args) => execFileSync(process.execPath, [bin, 'element', 'listen', ...args],
    { cwd: ctx.root, env: ctx.env, encoding: 'utf8' }).trim();
  const out = JSON.parse(run('--json', '--generate'));
  assert.equal(out.confirm_after_playback, out.card.id);
  assert.equal(run(), out.card.spoken);
  assert.equal(out.card.project, 'studio');
  assert.ok(!('ahead' in out));
  assert.throws(() => listen(ctx.root, { heard: 'another' }, ctx), /confirm only/);
  assert.equal(listen(ctx.root, {}, ctx).resumed, true);
  assert.equal(JSON.parse(run('--heard', out.card.id, '--json')).caught_up, true);
  assert.equal(listen(ctx.root, { heard: out.card.id }, ctx).card, null);

  // Cards handed out or read ahead that the person dismissed elsewhere are not played.
  const feed = require('../lib/feed-core');
  const ideas = ['Call the oldest leads', 'Rewrite the pricing headline'].map(title => feed.proposeCard(ctx.root, { as: 'scout', title, why: 'Buyers ask', env: ctx.env }).card.id);
  walk(ctx.root, 'prefetch', [], {}, ctx);
  assert.ok(ideas.includes(listen(ctx.root, {}, ctx).card.id));
  feed.dismissCards(ctx.root, ideas, ctx);
  assert.equal(listen(ctx.root, {}, ctx).card, null);

  // A line cut off mid-write loses only itself: the walk goes on and the next note is kept.
  const room = require('../lib/feed-room');
  for (const file of [room.notesFile(ctx.root), require('../lib/element-ops').stateFile(ctx.root, 'walk/owner/history.jsonl')]) fs.appendFileSync(file, '{"id":"ab');
  const { card } = room.say(ctx.root, { text: 'The shop sign went up', env: ctx.env, deps: ctx.deps });
  assert.equal(listen(ctx.root, {}, ctx).card.id, card.id);
  assert.equal(walk(ctx.root, 'heard', [card.id], {}, ctx).entry.n, 2);
});
