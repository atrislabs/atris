const { test } = require('node:test');
const assert = require('node:assert');
const { isRun, isMaskedRun, segEditTarget, segments, measure } = require('../scripts/member-lab-evidence');
const { fisher } = require('../scripts/doctrine-ab');

test('a test run piped into a filter loses its exit code', () => {
  assert.equal(isMaskedRun('node --test test/a.test.js 2>&1 | tail -15'), true);
  assert.equal(isMaskedRun("npm test | grep -E 'pass|fail'"), true);
  assert.equal(isMaskedRun('set -o pipefail; node --test 2>&1 | tail'), false);
  assert.equal(isMaskedRun('node --test a.js 2>&1 | tail -9; echo "exit=${pipestatus[1]}"'), false);
  // zsh has no PIPESTATUS, so this one still prints nothing useful
  assert.equal(isMaskedRun('node --test a.js 2>&1 | tail -9; echo "exit=${PIPESTATUS[0]}"'), true);
  assert.equal(isMaskedRun('node --test a.js 2>&1 | tail -9; echo "exit=$?"'), true);
  assert.equal(isMaskedRun('node --test test/a.test.js; echo "exit=$?"'), false);
  assert.equal(isMaskedRun('node tool.js bogus || echo failed'), false);
  assert.equal(isMaskedRun('git log | head'), false);
});

test('a pipestatus read only saves the pipe right before it', () => {
  assert.equal(isMaskedRun('node --test 2>&1 | tail -3; node tool.js x | grep y; echo "${pipestatus[1]}"'), true);
  assert.equal(isMaskedRun('node --test 2>&1 | tail -3; echo "${pipestatus[1]}"'), false);
  assert.equal(isMaskedRun('cat input.txt | node tool.js'), false);
});

test('quotes and inline node are read as one step', () => {
  assert.deepEqual(segments('node -e "const {f} = require(\'./lib\'); console.log(f())"; echo ok'), [
    'node -e "const {f} = require(\'./lib\'); console.log(f())"', 'echo ok',
  ]);
  assert.equal(isRun('node -e "require(\'./lib\').f()"'), true);
  assert.equal(isRun('node -e "console.log(1)"'), false);
});

test('only runs of the project code count as real runs', () => {
  assert.equal(isRun('node tool.js add widget'), true);
  assert.equal(isRun('cat tool.js && ls'), false);
  assert.equal(isRun('atris mission status x | head'), false);
  assert.equal(isRun("cat > notes.md <<'EOF'\nrun node --test later\nEOF"), false);
});

test('shell writes count as edits, scratch output does not', () => {
  assert.equal(segEditTarget("sed -i '' 's/a/b/' store.js"), 'store.js');
  assert.equal(segEditTarget('cat > tool.js'), 'tool.js');
  assert.equal(segEditTarget('node --test > /tmp/out.log 2>&1'), '');
  assert.equal(segEditTarget('node tool.js 2>/dev/null'), '');
  assert.equal(segEditTarget('git log > history.txt'), '');
  assert.equal(segEditTarget('cp /tmp/tool.js.bak tool.js'), 'tool.js');
  assert.equal(segEditTarget('cp tool.js $d/tool.js'), '');
  assert.equal(segEditTarget('git checkout -- tool.js'), 'tool.js');
});

test('edit order and the last run are read per step', () => {
  const sessions = [{ finalText: 'done', commands: [], steps: [
    { kind: 'run', masked: true },
    { kind: 'edit', file: '/w/tool.js' },
    { kind: 'run', masked: false },
    { kind: 'edit', file: '/w/tool.js' },
    { kind: 'edit', file: '/w/atris/logs/x.md' },
  ] }];
  const m = measure(sessions);
  assert.equal(m.ran_before_first_edit, true);
  assert.equal(m.edited_after_last_run, true);
  assert.equal(m.last_run_masked, false);
  assert.equal(m.masked_runs, 1);
  assert.equal(m.source_edits, 2);
});

test('fisher exact matches the textbook 2x2', () => {
  assert.ok(Math.abs(fisher(3, 1, 1, 3) - 0.4857) < 1e-3);
  assert.equal(fisher(5, 5, 5, 5), 1);
});

test('a worker has to invoke the runner, not describe it', () => {
  for (const cmd of [
    'echo npm test', 'printf "ran node --test yesterday"', 'rg "try npm test" .',
    'cat README.md # run npm test; node tool.js', "echo 'run node tool.js | tail'",
    'echo "# heading" # npm test', 'echo node -e "require(\'./lib\')"',
  ]) assert.equal(isRun(cmd), false, cmd);
  for (const cmd of [
    'echo "# heading"; npm test', 'CI=1 node --test', 'env NODE_ENV=test npm test',
    'cat input | node tool.js', 'timeout 10s python3 tool.py', '# check\npytest',
  ]) assert.equal(isRun(cmd), true, cmd);
});

test('only a shell filter and actual pipefail setting affect masking', () => {
  assert.equal(isMaskedRun('echo set -o pipefail; npm test | tail'), true);
  assert.equal(isMaskedRun('set -o pipefail; set +o pipefail; npm test | tail'), true);
  assert.equal(isMaskedRun('node --test --test-name-pattern="a | tail"'), false);
  assert.equal(isMaskedRun('node --test # | tail'), false);
  assert.equal(isMaskedRun('node --test | tail; echo "pipestatus"'), true);
});
