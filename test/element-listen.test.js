// spends: nothing (temporary cards and a local command)
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { project } = require('./helpers/feed-project');
const { listen } = require('../lib/element-listen');
const publisher = require('../lib/element-publish');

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
});
