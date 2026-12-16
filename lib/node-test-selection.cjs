'use strict';

const path = require('node:path');
function packageManager(bin, args) {
  const names = ['npm', 'pnpm', 'yarn', 'npx', 'bun'];
  if (names.includes(bin)) return {bin, args};
  if (bin !== 'corepack') return null;
  const manager = args[0]?.split('@')[0];
  return names.includes(manager) ? {bin:manager, args:args.slice(1)} : null;
}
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
let report;
let observeFile;
if (process.env.ATRIS_NODE_TEST_SELECTION) {
  const { file, original, defaultReporter, scope } = JSON.parse(process.env.ATRIS_NODE_TEST_SELECTION);
  const record = line => require('node:fs').appendFileSync(file + '.runners', line + '\n');
  const testing = process.execArgv.includes('--test');
  const bin = path.basename(process.argv[1] || '').toLowerCase().replace(/(?:-cli)?(?:\.[cm]?js|\.cmd)?$/, '');
  const args = process.argv.slice(2);
  if (testing) {
    const argv = [...process.execArgv, ...process.argv.slice(1)];
    record(['runner', process.pid, invocationKey('node', argv)].join(' '));
    report = status => record('result ' + process.pid + ' ' + status);
    delete process.env.ATRIS_NODE_TEST_SELECTION;
    if (original === undefined) delete process.env.NODE_OPTIONS;
    else process.env.NODE_OPTIONS = original;
    // The shell can change directories after checking the worker copy.
    // Confirm both the runner's checkout and its actual test files, even
    // with npm, symlinks and a second worktree on the very same commit.
    if (scope) {
      const { submittedCheckout } = require('./task-receipt');
      const checked = new Set();
      function checkFolder(dir) {
        if (checked.has(dir)) return;
        checked.add(dir);
        const current = submittedCheckout(dir, false);
        if (current?.top !== scope.top || current?.head !== scope.head) record('outside');
      }
      checkFolder(process.cwd());
      observeFile = source => {
        try { checkFolder(path.dirname(require('node:fs').realpathSync(source))); }
        catch { record('outside'); }
      };
    }
  } else if (packageManager(bin, args)) {
    const manager = packageManager(bin, args);
    let launched = false;
    process.once('exit', () => {
      const command = process.env.npm_command;
      const version = args.findIndex(arg => ['-v', '--version', '--versions'].includes(arg));
      const ordinary = manager.bin === 'npm' && (command ? !['run-script', 'test', 'exec'].includes(command)
        : version !== -1 && args.slice(0, version).every(arg => arg.startsWith('-') && arg !== '--'));
      if (ordinary || launched) record('saw ' + invocationKey(manager.bin, manager.args));
    });
    // Observe each script the package manager actually launched, including
    // filters in package.json that never appeared in the invoking arguments.
    require('node:diagnostics_channel').subscribe('child_process', ({ process: child }) => {
      // Node validates reporter/destination counts before any preload
      // runs. If this script brings its own reporter, leave our stdout
      // destination for it and remove only the default we supplied.
      const spawn = child.spawn;
      child.spawn = function (options) {
        child.spawn = spawn;
        const argv = options.args;
        if (argv?.[1] !== '-c' || !argv[2]) return spawn.call(this, options);
        const { steps, candidates } = require('./task-proof').testSelectionPlan(argv[2]);
        for (const candidate of candidates) record('expect ' + candidate.key);
        child.once('spawn', () => {
          if (!args.some(selectionFlag) || steps.some(step => step.some(selectionFlag))) launched = true;
        });
        const flags = candidates.length === 1 && candidates[0].options;
        if (defaultReporter && flags && flags.some(a => /^--test-reporter(?:=|$)/.test(a))
          && !flags.some(a => /^--test-reporter-destination(?:=|$)/.test(a)) && Array.isArray(options.envPairs)) {
          const envPairs = options.envPairs.map(line => line.startsWith('NODE_OPTIONS=')
            ? line.replace(' ' + defaultReporter, '') : line);
          return spawn.call(this, { ...options, envPairs });
        }
        return spawn.call(this, options);
      };
    });
  } else if (args.includes('--test')) {
    record('saw ' + invocationKey('node', [...process.execArgv, ...process.argv.slice(1)]));
  }
}

// The top-level summary includes synthetic file passes. Only per-file
// summaries count real tests, excluding skips, todos and empty suites.
module.exports = async function* testSelection(events) {
  const misplaced = process.argv.slice(1).some(selectionFlag);
  let failed = false;
  let files = 0, passed = 0;
  for await (const { type, data } of events) {
    if (type !== 'test:summary') continue;
    if (data.success === false || data.counts?.failed) failed = true;
    if (!data.file || !Number.isSafeInteger(data.counts?.passed)) continue;
    observeFile?.(data.file);
    files++;
    passed += data.counts.passed;
  }
  if (report && files && !misplaced && !failed) report(passed > 0 ? 'passed' : 'missed');
};
module.exports.selectionFlag = selectionFlag;
module.exports.invocationKey = invocationKey;
module.exports.packageManager = packageManager;
