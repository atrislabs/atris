'use strict';

const pattern = arg => /^--test-name-pattern(?:=|$)/.test(arg);

// This module also runs once as a preload. Node has already parsed every
// option, including those with separate values. Do not change the environment
// inherited by the tests or ask a regular script for a test runner summary.
if (process.env.ATRIS_NODE_TEST_SELECTION) {
  const { file, original } = JSON.parse(process.env.ATRIS_NODE_TEST_SELECTION);
  delete process.env.ATRIS_NODE_TEST_SELECTION;
  if (original === undefined) delete process.env.NODE_OPTIONS;
  else process.env.NODE_OPTIONS = original;
  const scriptArgs = process.argv.slice(2);
  if (!process.execArgv.includes('--test') && scriptArgs.includes('--test') && scriptArgs.some(pattern)) {
    require('node:fs').writeFileSync(file, 'script', { flag: 'wx' });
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
