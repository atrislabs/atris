'use strict';

const path = require('node:path');

// The entry can be a two-line part wrapper. Use only a line number
// from its own assertion or the matching parent, never message text,
// test titles, or paths supplied by a stack trace.
function assertionLocation(file, stack) {
  if (!stack) return null;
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

// Share the same event handling between the ordered full suite and the
// Node CLI. The CLI still chooses the test order, workers and exit status.
function observer(files) {
  const scheduled = new Set(files);
  const assertions = new Map();
  return (type, data) => {
    const { entryFile, file, name, details } = data;
    // Older Node versions omit entryFile. Their ordered file summary
    // follows the assertion and supplies the scheduled path.
    if (type === 'test:fail' && !assertions.has(entryFile)) {
      const cause = details?.error?.cause;
      if (cause?.code === 'ERR_ASSERTION' && typeof cause.stack === 'string') {
        assertions.set(entryFile, cause.stack);
      }
    }
    const summary = type === 'test:summary';
    // Files without node:test cases may emit just one implicit test.
    const implicit = !entryFile && file && typeof name === 'string' &&
      (type === 'test:pass' || type === 'test:fail') && path.resolve(name) === file;
    if (!summary && !implicit) return [];
    const target = entryFile || file;
    if (!scheduled.has(target)) return [];
    const stack = assertions.get(target) || assertions.get(undefined);
    assertions.delete(target);
    assertions.delete(undefined);
    const relative = path.relative(process.cwd(), target);
    const success = summary ? data.success : type === 'test:pass';
    const duration = summary ? data.duration_ms : details?.duration_ms;
    const timing = 'ci-file-timing ' + JSON.stringify([relative, duration, success]);
    if (success) return [timing];

    // Keep test output and titles out of annotations. Escape Actions properties.
    const hit = assertionLocation(target, stack);
    const source = hit ? path.relative(process.cwd(), hit.file) : relative;
    const property = source.replace(/[%\r\n:,]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0'));
    const line = hit ? `,line=${hit.line}` : '';
    const message = hit ? 'Assertion failed' + (hit.part ? ` (part ${hit.part})` : '') : 'Test file failed';
    return [timing, `::error file=${property}${line}::${message}`];
  };
}

// A second reporter keeps the spec output intact. Only scheduled file
// names and fixed diagnostics go to the Actions annotation stream.
module.exports = async function* report(source) {
  const observe = observer(process.argv.slice(1).map(file => path.resolve(file)));
  for await (const { type, data } of source) {
    for (const line of observe(type, data)) yield line + '\n';
  }
};
module.exports.observer = observer;
module.exports.reporterArgs = () => process.env.GITHUB_ACTIONS ? [
  '--test-reporter=spec', '--test-reporter-destination=stdout',
  '--test-reporter=' + __filename, '--test-reporter-destination=stderr',
] : [];
