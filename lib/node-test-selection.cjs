'use strict';

const path = require('node:path');
// A project can have its own ./tools/node, bash or npm. Only a
// conventional command, the system shell or the actual runtime is
// identified before spawn. The preload can still verify other paths.
function launcher(entry) {
  if (!/[/\\]/.test(entry)) return entry.toLowerCase().replace(/\.(exe|cmd)$/, '');
  if (/^\/(?:usr\/)?bin\/(?:sh|bash|zsh|ksh|dash)$/.test(entry)) return path.basename(entry);
  if (entry === process.execPath) return 'node';
  if (!path.isAbsolute(entry)) return '';
  try {
    const real = require('node:fs').realpathSync;
    if (real(entry) === real(process.execPath)) return 'node';
    return launchedManager(entry, [])?.bin || '';
  } catch { return ''; }
}
function packageManager(bin, args) {
  const names = ['npm', 'pnpm', 'yarn', 'npx', 'bun'];
  if (names.includes(bin)) return {bin, args};
  if (bin !== 'corepack') return null;
  const manager = args[0]?.split('@')[0];
  return names.includes(manager) ? {bin:manager, args:args.slice(1)} : null;
}
const selectionFlag = arg => /^--test-(?:(?:name|skip)-pattern|only|shard)(?:=|$)/.test(arg);

// Infer the Node option prefix before launching. The runtime's execArgv
// is authoritative afterwards. Never read reporter settings from files
// after the terminator or from arguments following a script path.
function nodePrefix(args) {
  let possibleValue = false;
  const flags = [];
  let script = 0;
  for (; script < args.length; script++) {
    const arg = args[script];
    if (arg === '--') { script++; break; }
    if (arg === '-') break;
    if (arg.startsWith('-')) {
      flags.push(arg);
      possibleValue = arg !== '--test' && !arg.includes('=') && !arg.startsWith('--no-')
        && !process.allowedNodeEnvironmentFlags.has('--no-' + arg.replace(/^--/, ''));
    } else if (possibleValue) possibleValue = false;
    else break;
  }
  return { flags, script };
}
const nodeOptions = args => nodePrefix(args).flags;

// npm is often a symlink to bin/npm-cli.js. Use the installed package's
// bin mapping to distinguish a launcher from a project script named npm.js.
function launchedManager(entry, args) {
  if (!entry) return null;
  const bin = path.basename(entry).toLowerCase().replace(/(?:-cli)?(?:\.[cm]?js|\.cmd)?$/, '');
  const manager = packageManager(bin, args);
  if (!manager) return null;
  const fs = require('node:fs');
  try {
    const target = fs.realpathSync(entry);
    for (let dir = path.dirname(target); ; dir = path.dirname(dir)) {
      const file = path.join(dir, 'package.json');
      if (fs.existsSync(file)) {
        const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
        const declared = typeof manifest.bin === 'string' && manifest.name === bin ? manifest.bin : manifest.bin?.[bin];
        return declared && fs.realpathSync(path.resolve(dir, declared)) === target ? manager : null;
      }
      if (dir === path.dirname(dir)) break;
    }
  } catch { /* Missing or invalid package metadata cannot identify a launcher. */ }
  return null;
}

// Compare the parsed flag and its value. Keep patterns out of the ledger.
function selectionKeys(args, forwarded = false) {
  const keys = [];
  // Node has already parsed execArgv. For a wrapper whose own options
  // are unknown, only the leading selection belongs to the test runner.
  const start = forwarded && args[0] === '--test' ? 1 : 0;
  for (let i = start; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--') break;
    if (forwarded && !selectionFlag(arg)) break;
    if (!selectionFlag(arg)) continue;
    const index = arg.indexOf('=');
    const flag = index < 0 ? arg : arg.slice(0,index);
    const value = index >= 0 ? arg.slice(index+1) : flag === '--test-only' ? 'true' : args[++i];
    keys.push(require('node:crypto').createHash('sha256').update(JSON.stringify([flag,value])).digest('hex'));
  }
  return keys;
}

// Match what was launched to what was requested, without writing arguments
// (which may contain secrets) into the scratch file. Node expands argv[1].
function invocationKey(bin, args) {
  const relative = arg => path.isAbsolute(arg) ? path.relative(process.cwd(), arg) : arg.replace(/^\.\//, '');
  return require('node:crypto').createHash('sha256').update(JSON.stringify([bin, ...args.map(relative)])).digest('hex');
}

// A successful shell can short-circuit a requested command. Match each
// Node check to its own exit status. A conditional native command needs
// independent review because Node cannot observe its execution.
function plannedNodeKey(options, prefix = nodePrefix(options)) {
  // Node consumes the first option terminator before reporting its argv.
  const actual = options.slice();
  if (actual[prefix.script - 1] === '--') actual.splice(prefix.script - 1,1);
  return invocationKey('node',actual);
}

// --verify treats leading selectors on a declared Node wrapper as a
// forwarding request. A second -- after the script makes them literal.
// Do not assign this contract to arbitrary subprocesses of a verifier.
function nodeCheck(argv, needsEvidence, delegates) {
  const prefix = nodePrefix(argv);
  const key = plannedNodeKey(argv, prefix);
  // The shell expands an unquoted test/*.test.js before Node sees it. Keep a
  // key of the options alone, so the expanded launch still matches.
  if (prefix.flags.includes('--test')) return { key, options:argv,
    ...(argv.slice(prefix.script).some(arg => /[*?[{]/.test(arg)) ? { glob:invocationKey('node',argv.slice(0,prefix.script).filter(arg => arg !== '--')) } : {}) };
  // Bind the wrapper by script. Its arguments may be expanded by the
  // shell. Decide which selectors it received from process.argv.
  if (argv[prefix.script]) delegates.add(invocationKey('script',[argv[prefix.script]]));
  if (selectionKeys(argv.slice(prefix.script + 1), true).length) return { key };
  return needsEvidence ? { key } : null;
}

function scriptEvidence({ commands, candidates, needsEvidence, masked }, nested) {
  const { nonFalsifyingIssue } = require('./accept-verify-gate');
  const checks = commands.filter(step => !nonFalsifyingIssue(step));
  if (!checks.length) return ['empty'];
  const evidence = [];
  let managersOnly = true;
  for (const step of checks) {
    const [entry, ...options] = step;
    const executable = launcher(entry);
    if (packageManager(executable, options)) continue;
    managersOnly = false;
    if (!['node', 'nodejs'].includes(executable)) {
      if (needsEvidence || masked.has(step)) evidence.push('uncertain');
      continue;
    }
    const key = plannedNodeKey(options);
    if (!candidates.some(c => c.key === key)) evidence.push('expect ' + key);
  }
  // A package script consisting entirely of package manager commands
  // needs a child that actually ran a check. Querying the version or
  // inspecting configuration provides no lifecycle evidence.
  return managersOnly && nested ? ['expect ' + nested] : evidence;
}

// This module also runs as a preload. Node has already parsed every option,
// including options with separate values. Use that boundary for ordinary
// scripts and carry the probe through wrappers to the actual test runner.
let report;
let startRunner;
let observeFile;
let confirmSources;
if (process.env.ATRIS_NODE_TEST_SELECTION) {
  const context = JSON.parse(process.env.ATRIS_NODE_TEST_SELECTION);
  const { file, original, defaultReporter, scope, requested = [], required = [] } = context;
  const record = line => require('node:fs').appendFileSync(file + '.runners', line + '\n');
  const testing = process.execArgv.includes('--test');
  const args = process.argv.slice(2);
  const manager = !testing && launchedManager(process.argv[1], args);
  startRunner = () => {
    if (report) return;
    const active = selectionKeys(process.execArgv);
    const argv = [...process.execArgv, ...process.argv.slice(1)];
    // Multiple name patterns are alternatives. Adding an unrelated match
    // can give an absent selection a passing count.
    const expected = new Set(requested);
    if (expected.size && (expected.size !== new Set(active).size || active.some(key => !expected.has(key)))) record('mismatch');
    else for (const id of required) record('saw ' + id);
    record(['runner', process.pid, invocationKey('node', argv), invocationKey('node', process.execArgv)].join(' '));
    report = status => record('result ' + process.pid + ' ' + status);
    delete process.env.ATRIS_NODE_TEST_SELECTION;
    if (original === undefined) delete process.env.NODE_OPTIONS;
    else process.env.NODE_OPTIONS = original;
    // The shell can change directories after checking the worker copy.
    // Confirm both the runner's checkout and its actual test files, even
    // with npm, symlinks and a second worktree on the very same commit.
    if (scope) {
      const { submittedCheckout, committedFiles } = require('./task-receipt');
      const checked = new Set();
      const sources = new Set();
      function checkFolder(dir) {
        if (checked.has(dir)) return;
        checked.add(dir);
        const current = submittedCheckout(dir, false);
        if (current?.top !== scope.top || current?.head !== scope.head) record('outside');
      }
      checkFolder(process.cwd());
      observeFile = source => {
        try {
          const real = require('node:fs').realpathSync(source);
          checkFolder(path.dirname(real));
          sources.add(real);
        }
        catch { record('outside'); }
      };
      confirmSources = () => { if (!committedFiles(scope, sources)) record('outside'); };
    }
  };
  if (testing) startRunner();
  else if (manager) {
    const parentCommand = process.env.npm_command;
    const boundary = manager.args.indexOf('--');
    const tail = boundary >= 0 ? manager.args.slice(boundary + 1) : [];
    const forwarded = selectionKeys(tail, true);
    const scripts = [];
    process.once('exit', code => {
      if (code !== 0) return;
      const command = process.env.npm_command;
      const version = args.findIndex(arg => ['-v', '--version', '--versions'].includes(arg));
      // A version query can exit before npm sets npm_command, leaving the
      // outer npm test or run-script in place. Only disregard that inherited
      // value for a flags-only query. A script can itself take --version.
      const option = arg => arg.startsWith('-') && arg !== '--';
      const lookup = version !== -1 && args.slice(0, version).every(option);
      const inheritedLookup = lookup && command === parentCommand && args.slice(version + 1).every(option);
      // npm reports either run or run-script depending on its version.
      // Both can exit successfully without running a script (--if-present).
      const runsScript = ['run', 'run-script', 'test', 'exec'].includes(command);
      const ordinary = manager.bin === 'npm' && (inheritedLookup || (command ? !runsScript : lookup));
      // Use the lifecycle events npm actually spawned. A workspace name
      // or an option value cannot turn a setup hook into the requested job.
      const main = scripts.filter(({event}) => !event || !scripts.some(other => other.event &&
        (event === 'pre' + other.event || event === 'post' + other.event)));
      for (const script of main) script.evidence.forEach(record);
      const ranScript = main.length && main.every(script => script.passedAlong);
      if (context.nested && ranScript && !ordinary) record('saw ' + context.nested);
      if (ordinary || ranScript) {
        record('saw ' + invocationKey(manager.bin, manager.args));
      }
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
        const plan = require('./task-proof').testSelectionPlan(argv[2]);
        const { steps, candidates } = plan;
        for (const { key, glob } of candidates) record(['expect', key, glob].filter(Boolean).join(' '));
        const passedAlong = steps.some(step => {
          const keys = selectionKeys(step);
          return forwarded.every(key => keys.includes(key));
        });
        // npm test can run other frameworks. Honor their exit status,
        // but a pretest cannot vouch for a script that only prints text.
        const event = options.envPairs?.find(line => line.startsWith('npm_lifecycle_event='))?.split('=')[1];
        // npm may start a script in a different workspace. Check the
        // exact command, manifest and cwd actually used for every hook
        // with the same rules as a direct task receipt. Unsupported
        // shell syntax keeps its local result without a commit claim. A lone
        // node test over a file pattern is fine: its runner confirms the
        // folder and every file it opened.
        if (scope && event) {
          const { checkoutCommandScope } = require('./task-receipt');
          const cwd = options.cwd || process.cwd();
          const manifest = options.envPairs.find(line => line.startsWith('npm_package_json='))?.slice('npm_package_json='.length);
          const exact = steps.length === 1 && candidates[0]?.glob ? 'node --test' : argv[2];
          const found = typeof cwd !== 'string' ? 'outside'
            : checkoutCommandScope(exact, cwd, scope, manifest || path.join(cwd,'package.json'));
          if (found !== 'same') record(found);
        }
        const nested = event && 'script-' + require('node:crypto').randomUUID();
        const evidence = event ? scriptEvidence(plan, nested) : [];
        child.once('spawn', () => scripts.push({ event, evidence, passedAlong }));
        const needsRunner = passedAlong && forwarded.length;
        const id = needsRunner && 'launch-' + require('node:crypto').randomUUID();
        if (id) record('expect ' + id);
        const flags = candidates.length === 1 && candidates[0].options && nodeOptions(candidates[0].options);
        const custom = defaultReporter && flags && flags.some(a => /^--test-reporter(?:=|$)/.test(a))
          && !flags.some(a => /^--test-reporter-destination(?:=|$)/.test(a));
        if (Array.isArray(options.envPairs)) {
          const envPairs = options.envPairs.map(line => {
            if (custom && line.startsWith('NODE_OPTIONS=')) return line.replace(' ' + defaultReporter, '');
            if (line.startsWith('ATRIS_NODE_TEST_SELECTION=')) {
              return 'ATRIS_NODE_TEST_SELECTION=' + JSON.stringify({ ...context, nested, declared:plan.delegates,
                requested: id ? [...requested,...forwarded] : requested,
                required: id ? [...required,id] : required });
            }
            return line;
          });
          return spawn.call(this, { ...options, envPairs });
        }
        return spawn.call(this, options);
      };
    });
  } else {
    const key = invocationKey('node', [...process.execArgv, ...process.argv.slice(1)]);
    process.once('exit', code => { if (!report && code === 0) record('saw ' + key); });
    const script = process.argv[1];
    const declared = script && context.declared?.includes(invocationKey('script',[script]));
    const forwarded = declared && selectionKeys(args, true);
    if (forwarded?.length) {
      // A wrapper that receives an explicit test request must launch
      // a runner of its own. Another invocation cannot satisfy this id.
      const id = 'launch-' + require('node:crypto').randomUUID();
      record('expect ' + id);
      process.env.ATRIS_NODE_TEST_SELECTION = JSON.stringify({ ...context, declared:[],
        requested:[...requested,...forwarded], required:[...required,id] });
    } else if (context.declared?.length) {
      process.env.ATRIS_NODE_TEST_SELECTION = JSON.stringify({ ...context, declared:[] });
    }
  }
}

// The top-level summary includes synthetic file passes. Only per-file
// summaries count real tests, excluding skips, todos and empty suites.
// An arrow is intentional. Node constructs ordinary functions as streams.
module.exports = events => {
  // A plain node script can import node:test without using --test.
  // Opening this reporter is evidence of a runner, unlike a filename.
  // Restore its environment here. By the first event, tests have started.
  startRunner?.();
  return testSelection(events);
};
async function* testSelection(events) {
  const fs = require('node:fs');
  const sameProcess = process.execArgv.some((arg,i) => /^--(?:experimental-)?test-isolation$/.test(arg.split('=')[0])
    && (arg.split('=')[1] || process.execArgv[i+1]) === 'none');
  const filtered = process.execArgv.some(arg => /^--test-(?:name-pattern|only|shard)(?:=|$)/.test(arg));
  // Node has removed the option terminator. An option-shaped operand
  // is a legitimate filename if the runner actually reported that file.
  const unresolved = new Set();
  // A name filter can legitimately match only one file. Without one,
  // every explicitly named test file must contribute a passing case.
  const pending = new Set();
  for (const source of process.execArgv.includes('--test') ? process.argv.slice(1) : []) {
    if (selectionFlag(source)) unresolved.add(path.resolve(source));
    try {
      if (!filtered && fs.statSync(source).isFile()) pending.add(fs.realpathSync(source));
    } catch { /* Node expands glob patterns. */ }
  }
  let failed = false;
  const covered = new Set();
  let files = 0, passed = 0;
  for await (const { type, data } of events) {
    if (type === 'test:summary' && (data.success === false || data.counts?.failed)) failed = true;
    // Without child processes there is only a global summary. Attribute
    // real, non-skipped cases to their reported source, never a suite.
    if (!data.file) continue;
    const summary = !sameProcess && type === 'test:summary' && Number.isSafeInteger(data.counts?.passed);
    const individual = sameProcess && (type === 'test:pass' || type === 'test:fail') && data.details?.type === 'test';
    if (!summary && !individual) continue;
    const count = summary ? data.counts.passed : Number(type === 'test:pass' && !data.skip && !data.todo);
    unresolved.delete(path.resolve(data.file));
    observeFile?.(data.file);
    if (!filtered) {
      let source;
      try { source = fs.realpathSync(data.file); } catch { source = path.resolve(data.file); }
      // Include files discovered by Node from a quoted glob.
      if (count) { covered.add(source); pending.delete(source); }
      else if (!covered.has(source)) pending.add(source);
    }
    files++;
    passed += count;
  }
  confirmSources?.();
  if (report && files && !unresolved.size && !failed) {
    if (!passed) report('missed');
    else if (pending.size) {
      const names = [...pending].map(name => path.basename(name).replace(/[\0-\x1f\x7f]/g, '?')).join(', ');
      report('partial:' + encodeURIComponent(names));
    } else report('passed');
  }
}
module.exports.scriptEvidence = scriptEvidence;
module.exports.invocationKey = invocationKey;
module.exports.packageManager = packageManager;
module.exports.nodeOptions = nodeOptions;
module.exports.nodeCheck = nodeCheck;
module.exports.launcher = launcher;
