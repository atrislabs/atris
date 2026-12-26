'use strict';

const path = require('node:path');
const { run } = require('node:test');
const { spec } = require('node:test/reporters');
const { pipeline } = require('node:stream/promises');

const files = process.argv.slice(2).map(file => path.resolve(file));
const tests = run({ files, concurrency: true });
// The entry can be a two-line part wrapper. Use only a line number
// from its own assertion or the matching parent, never message text,
// test titles, or paths supplied by a stack trace.
// Node 22 emits ordered failures without entryFile. Wait for the file
// summary before matching the frame to the scheduled path.
const assertions = new Map();
tests.on('test:fail', ({ entryFile, details }) => {
  if (!process.env.GITHUB_ACTIONS || assertions.has(entryFile)) return;
  const cause = details?.error?.cause;
  if (cause?.code === 'ERR_ASSERTION' && typeof cause.stack === 'string') {
    assertions.set(entryFile, cause.stack);
  }
});

function assertionLocation(file, stack) {
  if (!stack || !files.includes(file)) return null;
  const part = file.match(/\.part-(\d+)(\.test\.[cm]?[jt]s)$/);
  const parent = part && file.slice(0, part.index) + part[2];
  for (const frame of stack.split('\n')) {
    const position = /^\s+at (?:.*? \()?(.+):(\d{1,8}):\d+\)?$/.exec(frame);
    if (position && (position[1] === file || position[1] === parent)) {
      return { file: position[1], line: position[2], part: part?.[1] };
    }
  }
  return null;
}

function recordTiming(file, durationMs, success) {
  if (process.env.GITHUB_ACTIONS && file) {
    const stack = assertions.get(file) || assertions.get(undefined);
    assertions.delete(file);
    assertions.delete(undefined);
    const relative = path.relative(process.cwd(), file);
    console.log('ci-file-timing', JSON.stringify([relative, durationMs, success]));
    if (!success) {
      // Keep test output and titles out of annotations. Escape Actions properties.
      const hit = assertionLocation(file, stack);
      const source = hit ? path.relative(process.cwd(), hit.file) : relative;
      const property = source.replace(/[%\r\n:,]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0'));
      const line = hit ? `,line=${hit.line}` : '';
      const message = hit ? 'Assertion failed' + (hit.part ? ` (part ${hit.part})` : '') : 'Test file failed';
      console.log(`::error file=${property}${line}::${message}`);
    }
  }
}
tests.on('test:summary', ({ success, entryFile, file, duration_ms: durationMs }) => {
  if (!success) process.exitCode = 1;
  // Node 22 and early Node 24 only supply file. The overall summary has neither.
  recordTiming(entryFile || file, durationMs, success);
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
