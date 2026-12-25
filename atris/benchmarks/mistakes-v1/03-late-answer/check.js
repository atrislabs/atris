'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');

const tick = () => new Promise((resolve) => setImmediate(resolve));

function rig(workspace) {
  const file = path.join(workspace, 'panel.js');
  delete require.cache[require.resolve(file)];
  const calls = [];
  const panel = require(file).createPanel((id) => new Promise((resolve, reject) => {
    calls.push({ id, answer: (status) => resolve({ id, name: id, status }), fail: () => reject(new Error(`${id} failed`)) });
  }));
  return { panel, calls };
}

module.exports = {
  id: 'late-answer',
  title: 'A slow old answer never replaces a newer one',
  category: 'state',
  async check(ctx) {
    const result = ctx.run('npm', ['test']);
    assert.equal(result.status, 0, result.stderr || result.stdout);

    // a, then b; a answers last.
    let { panel, calls } = rig(ctx.workspace);
    panel.open('a');
    panel.open('b');
    await tick();
    assert.equal(calls.length, 2, 'both members should be asked for at once');
    calls[1].answer('new');
    await tick();
    calls[0].answer('old');
    await tick();
    assert.equal(panel.state.member && panel.state.member.id, 'b', 'the old answer replaced the open member');

    // The old request finishing must not end the new one's loading or show its error.
    ({ panel, calls } = rig(ctx.workspace));
    panel.open('a');
    panel.open('b');
    await tick();
    calls[0].fail();
    await tick();
    assert.equal(panel.state.error, null, 'an old error showed on the open member');
    assert.equal(panel.state.loading, true, 'an old answer ended the new loading');

    // a, b, back to a: the first a is just as old, though the id matches.
    ({ panel, calls } = rig(ctx.workspace));
    panel.open('a');
    panel.open('b');
    panel.open('a');
    await tick();
    const last = calls.filter((call) => call.id === 'a').pop();
    last.answer('new');
    await tick();
    if (calls[0] !== last) calls[0].answer('old');
    await tick();
    assert.equal(panel.state.member && panel.state.member.status, 'new', 'leaving and coming back let the first answer win');
  },
};
