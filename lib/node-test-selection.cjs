'use strict';

const pattern = arg => /^--test-name-pattern(?:=|$)/.test(arg);

// This module also runs once as a preload. Node has already parsed every
// option, including those with separate values. Do not change the environment
// inherited by the tests or ask a regular script for a test runner summary.
if (process.env.ATRIS_NODE_TEST_SELECTION) {
  const { file, original } = JSON.parse(process.env.ATRIS_NODE_TEST_SELECTION);
  const testing = process.execArgv.includes('--test');
  const launcher = /^(?:npm|pnpm|yarn|npx|bun)(?:-cli)?(?:\.[cm]?js|\.cmd)?$/i
    .test(require('node:path').basename(process.argv[1] || ''));
  const selected = testing && (process.execArgv.some(pattern) || process.argv.slice(1).some(pattern));
  const record = kind => require('node:fs').appendFileSync(file + '.runners', kind + '\n');
  if (selected) record('runner');
  if (!testing && !launcher && process.execArgv.length && process.argv.slice(2).includes('--test')
    && process.argv.slice(2).some(pattern)) record('positional');
  // A package script may be a shell command with no Node child. Observe the
  // command the launcher actually started. An absent --if-present script or
  // a compound command that skipped a test cannot supply this evidence.
  if (launcher) {
    require('node:diagnostics_channel').subscribe('child_process', ({ process: child }) => {
      child.once('spawn', () => {
        const argv = child.spawnargs;
        if (argv?.[1] !== '-c' || !argv[2]) return;
        const { verifySteps, namedTest } = require('./task-proof');
        const { steps, direct } = verifySteps(argv[2]);
        for (const args of steps.map(namedTest).filter(Boolean)) record(Array.isArray(args) ? 'expected' : 'nested');
        if (direct && steps[0]?.some(pattern)) record('forwarded');
      });
    });
  }
  // A wrapper (for example npm run) must pass the probe on to the actual
  // command. Once there, tests must inherit only the caller's original flags.
  if (testing) {
    delete process.env.ATRIS_NODE_TEST_SELECTION;
    if (original === undefined) delete process.env.NODE_OPTIONS;
    else process.env.NODE_OPTIONS = original;
  }
}

// The top-level summary includes synthetic file passes. Only per-file
// summaries count real tests, excluding skips, todos and empty suites.
module.exports = async function* testSelection(events) {
  const filtered = process.execArgv.some(pattern) && !process.argv.slice(1).some(pattern);
  let files = 0, passed = 0;
  for await (const { type, data } of events) {
    if (type !== 'test:summary' || !data.file || !Number.isSafeInteger(data.counts?.passed)) continue;
    files++;
    passed += data.counts.passed;
  }
  if (filtered && files) yield passed > 0 ? 'passed' : 'missed';
};
