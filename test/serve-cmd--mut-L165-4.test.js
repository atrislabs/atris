require('./helpers/clean-temp');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

test('complete stderr at the output limit is captured once, not echoed', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-stderr-limit-'));
  const script = path.join(root, 'diagnostic.cjs');
  fs.writeFileSync(script, "require('node:fs').writeSync(2, 'x'.repeat(100000)); process.exitCode = 1;\n");
  const harness = `
    const { applyOp } = require(${JSON.stringify(path.join(__dirname, '../commands/serve'))});
    const quote = (value) => "'" + value.replace(/'/g, "'\\''") + "'";
    const command = quote(process.execPath) + ' ' + quote(process.env.DIAGNOSTIC_SCRIPT);
    applyOp(process.cwd(), { type: 'bash', command }, { allowBash: true })
      .then((output) => process.stdout.write(JSON.stringify(output.result)));
  `;
  const run = spawnSync(process.execPath, ['-e', harness], {
    cwd: root, encoding: 'utf8', env: { ...process.env, DIAGNOSTIC_SCRIPT: script },
  });
  assert.equal(run.status, 0);
  assert.equal(run.stderr.length, 0);
  assert.equal(JSON.parse(run.stdout).stderr.length, 100000);
  assert.equal(JSON.parse(run.stdout).stderr_truncated, false);
});
