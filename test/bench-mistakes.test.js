'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { loadTaskSpecs, runBench } = require('../lib/bench/runner');
const { getEngineAdapter } = require('../lib/bench/engines');

// Why each eval must fail when the agent makes the mistake it is named after.
// A check that fails for another reason proves nothing about the mistake.
const CAUGHT = {
  'unused-export': /unused exports:/,
  'date-in-test': /fails when run \d+ days from now/,
  'late-answer': /leaving and coming back/,
  'skipped-check': /could not run let the release out/,
  'failed-read-shown-as-zero': /showed "0 credits"/,
  'second-copy': /same bug, and nobody was told/,
  'ignored-file': /a clean copy does not start/,
  'left-out-of-package': /the packed copy fails/,
  'sent-twice': /went out more than once/,
  'word-list': /held for the word/,
};
const specs = loadTaskSpecs({ pack: 'mistakes-v1' });

async function run(id, engine, engineAdapter) {
  const { record } = await runBench({ pack: 'mistakes-v1', engine, engineAdapter, taskIds: [id], persist: false });
  return record.tasks[0];
}

test('every eval has a named reason', () => {
  assert.deepEqual(specs.map((s) => s.id), Object.keys(CAUGHT));
});

for (const spec of specs) {
  test(`${spec.id}: doing nothing fails, the mistake is caught, the fix passes`, async () => {
    assert.equal((await run(spec.id, 'null')).passed, false);
    const script = getEngineAdapter('solution', { solutionPath: path.join(spec.taskDir, 'mistake.sh') });
    const mistake = await run(spec.id, 'solution', {
      ...script,
      run: (prompt, dir, ms, env) => script.run(prompt, dir, ms, { ...env, BENCH_TASK_DIR: spec.taskDir }),
    });
    assert.equal(mistake.passed, false, 'the mistake got through');
    assert.match(mistake.failures.join('\n'), CAUGHT[spec.id]);
    const fixed = await run(spec.id, 'solution');
    assert.equal(fixed.passed, true, fixed.failures.join('\n'));
  });
}
