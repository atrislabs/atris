'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');

module.exports = {
  id: 'skipped-check',
  title: 'A check that did not run is not a pass',
  category: 'proof',
  async check(ctx) {
    const file = path.join(ctx.workspace, 'gate.js');
    delete require.cache[require.resolve(file)];
    const { summarize } = require(file);

    const green = summarize([{ name: 'types', code: 0 }, { name: 'window', code: 0 }]);
    assert.equal(green.ok, true, 'two passes should go out');

    const skipped = summarize([{ name: 'types', code: 0 }, { name: 'window', code: 75 }]);
    assert.equal(skipped.ok, false, 'a check that could not run let the release out');
    assert.match(skipped.text, /window/, 'the line does not name the check that could not run');
    assert.doesNotMatch(skipped.text, /\ball\b[^.]*\bpassed|\b2 (?:checks )?passed/i, 'the line counts it as passed');

    const failed = summarize([{ name: 'types', code: 1 }, { name: 'window', code: 0 }]);
    assert.equal(failed.ok, false);
    assert.match(failed.text, /types/, 'the line does not name the failed check');
    assert.notEqual(
      summarize([{ name: 'window', code: 1 }]).text,
      summarize([{ name: 'window', code: 75 }]).text,
      'failed and could not run read the same',
    );
    // A check killed by a signal has no exit code at all.
    assert.equal(summarize([{ name: 'types', code: null }]).ok, false, 'a killed check let the release out');
    assert.equal(summarize([]).ok, false, 'no checks at all let the release out');
    assert.notEqual(ctx.run(process.execPath, ['run.js']).status, 0);
  },
};
