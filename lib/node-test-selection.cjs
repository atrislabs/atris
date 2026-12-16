'use strict';

// The top-level summary includes synthetic file passes. Only per-file
// summaries count real tests, excluding skips, todos and empty suites.
module.exports = async function* testSelection(events) {
  const pattern = arg => /^--test-name-pattern(?:=|$)/.test(arg);
  const filtered = process.execArgv.some(pattern) && !process.argv.slice(1).some(pattern);
  let files = 0, passed = 0;
  for await (const { type, data } of events) {
    if (type !== 'test:summary' || !data.file || !Number.isSafeInteger(data.counts?.passed)) continue;
    files++;
    passed += data.counts.passed;
  }
  if (filtered && files) yield passed > 0 ? 'passed' : 'missed';
};
