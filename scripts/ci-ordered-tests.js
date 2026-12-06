'use strict';

const path = require('node:path');
const { run } = require('node:test');
const { spec } = require('node:test/reporters');
const { pipeline } = require('node:stream/promises');

const files = process.argv.slice(2).map(file => path.resolve(file));
// Four cores can run four files; the parent only orders their output.
const tests = run({ files, concurrency: 4 });
function recordTiming(file, durationMs, success) {
  if (process.env.GITHUB_ACTIONS && file) {
    console.log('ci-file-timing', JSON.stringify([path.relative(process.cwd(), file), durationMs, success]));
  }
}
tests.on('test:summary', ({ success, entryFile, duration_ms: durationMs }) => {
  if (!success) process.exitCode = 1;
  recordTiming(entryFile, durationMs, success);
});
for (const event of ['test:pass', 'test:fail']) {
  tests.on(event, ({ file, name, entryFile, details }) => {
    // A file with no node:test cases still runs as one implicit top-level test.
    if (!entryFile && file && file === name) recordTiming(file, details?.duration_ms, event === 'test:pass');
  });
}
pipeline(tests.compose(spec()), process.stdout, { end: false }).catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
