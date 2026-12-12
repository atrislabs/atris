// spends: nothing (temporary cards and fake speech)
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { project } = require('./helpers/feed-project');
const { listen } = require('../lib/element-listen');
const publisher = require('../lib/element-publish');

test('only completed playback confirms a fresh result', async t => {
  const ctx = project(t);
  publisher.result(ctx.root, 'The second group answered sooner.', {
    project: 'studio', worker: 'scout', as: 'scout', key: 'sample', angle: 'contrarian',
    input: 'We showed two groups a sample.', take: 'Try the smaller sample first.',
  }, ctx.env);
  const preview = async () => (await listen(ctx.root, {}, { ...ctx, json: true })).card;
  const card = await preview();
  assert.ok(card.spoken);
  ctx.deps.speak = async () => { throw new Error('interrupted'); };
  await assert.rejects(listen(ctx.root, {}, ctx), /interrupted/);
  assert.equal((await preview()).id, card.id);
  ctx.deps.speak = async text => assert.equal(text, card.spoken);
  assert.equal(await listen(ctx.root, { limit: 1 }, ctx), 'Played 1 card.');
  assert.equal(await preview(), null);
  await assert.rejects(listen(ctx.root, { limit: 21 }, ctx), /limit/);
});
