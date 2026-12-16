'use strict';

const path = require('node:path');
const selectionFlag = arg => /^--test-(?:(?:name|skip)-pattern|only|shard)(?:=|$)/.test(arg);

// Match what was launched to what was requested, without writing arguments
// (which may contain secrets) into the scratch file. Node expands argv[1].
function invocationKey(bin, args) {
  const relative = arg => path.isAbsolute(arg) ? path.relative(process.cwd(), arg) : arg.replace(/^\.\//, '');
  return require('node:crypto').createHash('sha256').update(JSON.stringify([bin, ...args.map(relative)])).digest('hex');
}

// This module also runs as a preload. Node has already parsed every option,
// including options with separate values. Use that boundary for ordinary
// scripts and carry the probe through wrappers to the actual test runner.
if (process.env.ATRIS_NODE_TEST_SELECTION) {
  const { file, original } = JSON.parse(process.env.ATRIS_NODE_TEST_SELECTION);
  const record = line => require('node:fs').appendFileSync(file + '.runners', line + '\n');
  const testing = process.execArgv.includes('--test');
  const bin = path.basename(process.argv[1] || '').toLowerCase().replace(/(?:-cli)?(?:\.[cm]?js|\.cmd)?$/, '');
  const args = process.argv.slice(2);
  if (testing) {
    if (process.execArgv.some(selectionFlag) || process.argv.slice(1).some(selectionFlag)) record('runner');
    delete process.env.ATRIS_NODE_TEST_SELECTION;
    if (original === undefined) delete process.env.NODE_OPTIONS;
    else process.env.NODE_OPTIONS = original;
  } else if (['npm', 'pnpm', 'yarn', 'npx', 'bun'].includes(bin)) {
    // Observe each script the package manager actually launched, including
    // filters in package.json that never appeared in the invoking arguments.
    require('node:diagnostics_channel').subscribe('child_process', ({ process: child }) => {
      child.once('spawn', () => {
        const argv = child.spawnargs;
        if (argv?.[1] !== '-c' || !argv[2]) return;
        const { direct, steps, candidates } = require('./task-proof').testSelectionPlan(argv[2]);
        for (const candidate of candidates) record('expect ' + candidate.key);
        if (direct && args.some(selectionFlag) && steps[0]?.some(selectionFlag)) {
          record('saw ' + invocationKey(bin, args));
        }
      });
    });
  } else if (args.includes('--test') && args.some(selectionFlag)) {
    record('saw ' + invocationKey('node', [...process.execArgv, ...process.argv.slice(1)]));
  }
}

// The top-level summary includes synthetic file passes. Only per-file
// summaries count real tests, excluding skips, todos and empty suites.
module.exports = async function* testSelection(events) {
  const filtered = process.execArgv.some(selectionFlag) && !process.argv.slice(1).some(selectionFlag);
  let files = 0, passed = 0;
  for await (const { type, data } of events) {
    if (type !== 'test:summary' || !data.file || !Number.isSafeInteger(data.counts?.passed)) continue;
    files++;
    passed += data.counts.passed;
  }
  if (filtered && files) yield passed > 0 ? 'passed' : 'missed';
};
module.exports.selectionFlag = selectionFlag;
module.exports.invocationKey = invocationKey;
