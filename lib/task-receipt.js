'use strict';

// Receipt writer for task proofs. Mirrors the mission receipt shape
// (commands/mission.js writeReceipt) so lib/receipt-evidence.js can validate
// paths named in a proof at the review gate: schema tag, `at` timestamp,
// result.passed. Every call writes a receipt file, pass or fail, a failing
// verifier still leaves a record, it just can't be cited to move a task to
// ready.

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

// Read the commit, owning repository and branch from the same checkout.
// A cached list of linked folders is fine for display but cannot prove which
// commit a verifier just ran against. Discard git's inherited repo overrides.
function submittedCheckout(dir, checkChanges = true, { allowInitial = false, duringLanding = false } = {}) {
  if (!dir) return null;
  const env = require('./git-spawn').checkoutEnvironment();
  const budget = Number(env.ATRIS_VERIFY_TIMEOUT_MS);
  const timeout = Number.isSafeInteger(budget) && budget > 0 ? budget : undefined;
  const git = (args, cwd = dir) => require('child_process').spawnSync('git', args, {
    cwd, env, encoding: 'utf8', timeout, killSignal: 'SIGKILL',
  });
  const result = git([
    'rev-parse', '--path-format=absolute', '--show-toplevel', '--git-common-dir', 'HEAD', '--symbolic-full-name', 'HEAD',
  ]);
  if (result.error?.code === 'ETIMEDOUT') return { timedOut: true };
  if (allowInitial && result.status !== 0) {
    // A missing HEAD alone could also mean a Git error or an orphan branch
    // in an established project. Confirm the initial state and no refs.
    const state = git(['--no-optional-locks', 'status', '--porcelain=v2', '--branch', '-uno', '--ignore-submodules=all']);
    if (state.error?.code === 'ETIMEDOUT') return { timedOut: true };
    if (state.status !== 0 || !state.stdout.split(/\r?\n/).includes('# branch.oid (initial)')) return null;
    const refs = git(['for-each-ref', '--count=1', '--format=%(refname)']);
    if (refs.error?.code === 'ETIMEDOUT') return { timedOut: true };
    if (refs.status !== 0 || refs.stdout || refs.stderr) return null;
    const identity = git(['rev-parse', '--path-format=absolute', '--show-toplevel', '--git-common-dir']);
    if (identity.error?.code === 'ETIMEDOUT') return { timedOut: true };
    if (identity.status !== 0) return null;
    const [top, common] = identity.stdout.trimEnd().split(/\r?\n/);
    if (!common || top !== path.resolve(dir)) return null;
    return { top, common, dirty: true };
  }
  if (result.status !== 0) return null;
  const [top, common, head, ref] = result.stdout.trimEnd().split(/\r?\n/);
  if (!top || !common || !/^[a-f0-9]{40,64}$/i.test(head || '')) return null;
  if (!checkChanges) return { common, top, head };
  // Atris rewrites its own records while a task moves. Setup commits them, so
  // they are never someone's unsaved work, tracked or not. A single path suffices.
  const work = ['--', '.', ...['.atris/state/**', '.atris/receipts/**', '.atris/reviews/**', 'atris/runs/**', 'atris/logs/*/*.md', 'atris/TODO.md',
    // Enabling autoland writes its own local policy. That is no later code edit.
    ...(duringLanding ? ['.atris/policy/autoland.json'] : [])].map(name => ':(exclude,top,glob)' + name)];
  const staged = git(['diff', '--cached', '--quiet', '--no-ext-diff', 'HEAD', ...work], top);
  if (staged.error?.code === 'ETIMEDOUT') return { timedOut: true };
  if (![0, 1].includes(staged.status)) return null;
  let dirty = staged.status === 1;
  if (!dirty) {
    const files = git(['ls-files', '-z', '--modified', '--others', '--exclude-standard', ...work], top);
    if (files.error?.code === 'ETIMEDOUT') return { timedOut: true };
    dirty = Boolean(files.stdout);
    if (files.status !== 0 && !(dirty && files.error?.code === 'ENOBUFS')) return null;
  }
  return { common, top, head, dirty, branch: ref?.startsWith('refs/heads/') ? ref.slice(11) : null };
}

// A clean status alone ignores local, untracked fixtures. Check the
// submitted tree in one read with literal paths, never the mutable index.
function committedFiles({ top, head }, sources) {
  if (!sources.size) return true;
  const names = [...sources].map(file => path.relative(top, file));
  const env = require('./git-spawn').checkoutEnvironment();
  const budget = Number(env.ATRIS_VERIFY_TIMEOUT_MS);
  function presentInTree(paths) {
    const tree = spawnSync('git', ['--literal-pathspecs', 'ls-tree', '-t', '-z', '--name-only', head, '--', ...paths], {
      cwd: top, env, encoding: 'utf8', timeout: Number.isSafeInteger(budget) && budget > 0 ? budget : undefined,
    });
    if (paths.length > 1 && ['E2BIG','ENOBUFS'].includes(tree.error?.code)) {
      const half = Math.floor(paths.length / 2);
      return presentInTree(paths.slice(0,half)) && presentInTree(paths.slice(half));
    }
    if (tree.error || tree.status !== 0) return false;
    const present = new Set(tree.stdout.split('\0'));
    return paths.every(name => present.has(name.split(path.sep).join('/')));
  }
  return presentInTree(names);
}

// A shell command may succeed in a different folder. Only attach a
// commit to a check the independent reviewer can replay. Check every
// declared directory, including git -C and symlinks into another copy.
function checkoutCommandScope(command, root, checkout, manifest) {
  const parsed = require('./auto-accept-certified').parseVerifyChain(command);
  if (!parsed.ok) return 'unsupported';
  const cwd = path.resolve(root, parsed.cwd || '.');
  const locations = new Set();
  const sources = new Set();
  if (parsed.cwd || cwd !== checkout.top) locations.add(cwd);
  if (manifest) {
    try {
      const file = fs.realpathSync(manifest);
      locations.add(path.dirname(file));
      sources.add(file);
    } catch { return 'outside'; }
  }
  for (const {argv} of parsed.steps) {
    const [bin, first, second] = argv;
    if (bin === 'git' && first === '-C') locations.add(path.resolve(cwd, second));
    // The test reporter checks the actual Node test files. Other
    // allowlisted commands have no reporter, so follow their operands
    // through symlinks before deciding which checkout was checked.
    let files = [];
    if (bin === 'test' || (bin === 'node' && first === '--check')) files = [second];
    else if (bin === 'atris' && first === 'verify') files = [argv[3]];
    else if (bin === 'node' && first === 'bin/atris.js') files = second === 'verify' ? [first,argv[4]] : [first];
    else if (first?.startsWith('scripts/')) files = argv.slice(1);
    else if (first === '-m' && second === 'pytest') files = argv.slice(3);
    else if (bin === 'npm') files = ['package.json'];
    for (const name of files) {
      if (name.startsWith('-')) continue;
      const file = path.resolve(cwd, name);
      if (!fs.existsSync(file)) continue;
      try {
        const real = fs.realpathSync(file);
        locations.add(fs.statSync(real).isDirectory() ? real : path.dirname(real));
        if (real !== checkout.top) sources.add(real);
        if (fs.lstatSync(file).isSymbolicLink()) sources.add(file);
      } catch { return 'outside'; }
    }
  }
  for (const dir of locations) {
    const target = submittedCheckout(dir, false);
    if (target?.top !== checkout.top || target?.head !== checkout.head) return 'outside';
    try {
      const real = fs.realpathSync(dir);
      if (real !== checkout.top) sources.add(real);
    } catch { return 'outside'; }
  }
  return committedFiles(checkout, sources) ? 'same' : 'outside';
}

function runsDir(root) {
  return path.join(root, 'atris', 'runs');
}

function slugifyTaskId(taskId) {
  return String(taskId || 'task')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40) || 'task';
}

function verifyTimeoutMs() {
  // Match the audit and certification budget, including its one-hour ceiling.
  const raw = Number(process.env.ATRIS_VERIFY_TIMEOUT_MS);
  return Number.isFinite(raw) && raw > 0
    ? Math.min(Math.ceil(raw), 60 * 60 * 1000)
    : 10 * 60 * 1000;
}

// Runs `command` for `taskId`, writes atris/runs/<date>-task-<id>-<time>.json,
// and returns { ok, passed, receiptPath, exit, signal, output }. `ok` mirrors
// `passed`, kept as a separate field so callers reading either name work.
// The command runs in `root`. The receipt file goes under `receiptRoot`, which
// is `root` unless the caller built in another copy and wants the receipt left
// where a reviewer looks for it.
function writeTaskReceipt({ taskId, command, root = process.cwd(), receiptRoot = root, runner, controlRoot, checkCanFail = false, changedSinceStart } = {}) {
  const cmd = String(command || '').trim();
  if (!taskId) return { ok: false, passed: false, reason: 'task_id_required' };
  if (!cmd) return { ok: false, passed: false, reason: 'verify_command_required' };
  const control = controlRoot === undefined ? null
    : require('./task-control').controlProbe(cmd, root, controlRoot, verifyTimeoutMs());
  if (control && !control.run) return { ok:false, passed:false, reason:'invalid_control', error:control.reason };
  const run = runner || spawnSync;
  // A login profile can replace the worker's Git with the macOS launcher.
  // Preserve tool order when Node already resolves to the running CLI's binary.
  // A mission guard still takes precedence in verifierScript.
  const node = process.execPath.replace(/'/g, `'\\''`);
  const nodeDir = path.dirname(process.execPath).replace(/'/g, `'\\''`);
  const { runWithTestSelection, verifierErrorReason, verifierOutput, verifierScript } = require('./task-proof');
  const checkedCommand = control ? cmd.replace('node --test ', 'node --test --test-reporter=tap ') : cmd;
  const script = `[[ "$(type -P node)" -ef '${node}' ]] || export PATH='${nodeDir}':"$PATH"\n${verifierScript(checkedCommand)}`;
  const timeoutMs = verifyTimeoutMs();
  const before = submittedCheckout(root);
  let scope = before?.head && checkoutCommandScope(cmd, root, before);
  const result = runWithTestSelection(checkedCommand, env => run('bash', ['-c', script], {
    env, cwd: root,
    encoding: 'utf8',
    timeout: timeoutMs,
  }), undefined, before);
  if (result.unsupportedCheckout) scope = 'unsupported';
  // A passing candidate can change the selected project before the
  // negative control starts. Do not launch another check in that case.
  const passedCommand = !result.error && result.status === 0 && !result.selectionIssue;
  let changed = passedCommand && changedSinceStart?.();
  const comparison = control && passedCommand && !changed
    ? control.run(result) : null;
  if (comparison) changed = changedSinceStart?.();
  const after = submittedCheckout(root);
  // A local check can pass without proving anything about a commit. Keep
  // that result, but attach a commit only for a clean, stable checkout.
  const stable = before?.head && before.head === after?.head && before.common === after.common
    && before.top === after.top
    && before.branch === after.branch && !before.dirty && !after.dirty;
  const bound = stable && scope === 'same' && !result.outsideCheckout;
  // A ready check that also passes with the work missing is not evidence.
  // Decide this before saving the receipt so later reviews see the same result.
  const probe = checkCanFail && passedCommand && !changed
    ? require('./falsifier-probe').probeVerifierCanFail({ command: cmd })
    : null;
  // Preserve the command output for diagnosis, but never publish a passing
  // receipt for a task or project that changed during verification.
  const stale = changed || (result.status === 0 && !result.error && changedSinceStart?.());
  const issue = stale
    ? { reason: stale, code: stale.toUpperCase(), message: 'the task or project changed. check it again before handing it in' }
    : comparison && !comparison.passed
    ? { reason:'control_failed', code:'CONTROL_FAILED', message:comparison.reason }
    : probe?.probed && probe.canFail === false
    ? { reason: 'non_falsifying_verify', code: 'NON_FALSIFYING_VERIFY', message: probe.reason }
    : result.status === 0 && result.selectionIssue;
  const failure = result.error ? {
    error: result.error.message,
    error_code: result.error.code || null,
    timeout_ms: timeoutMs,
  } : issue ? { error: issue.message, error_code: issue.code } : {};
  const diagnostic = result.error
    ? (result.error.code === 'ETIMEDOUT'
      ? `\nverification timed out after ${timeoutMs / 1000} seconds.`
      : '\nverification did not complete.')
    : '';
  const output = verifierOutput(result, diagnostic);
  const passed = !result.error && !issue && result.status === 0;
  const dir = runsDir(receiptRoot);
  fs.mkdirSync(dir, { recursive: true });
  const now = new Date();
  // Local calendar day for the file name; toISOString() is the UTC day,
  // already tomorrow in the evening west of Greenwich.
  const date = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
  const safeTime = now.toISOString().replace(/[:.]/g, '-');
  const receiptFile = path.join(dir, `${date}-task-${slugifyTaskId(taskId)}-${safeTime}.json`);
  const receiptPath = path.relative(receiptRoot, receiptFile);
  const receipt = {
    schema: 'atris.task_receipt.v1',
    task_id: String(taskId),
    ...(comparison ? { control: comparison } : {}),
    ...(probe ? { absent_work: { probed: probe.probed, can_fail: probe.canFail, exit: probe.exit ?? null } } : {}),
    command: cmd,
    at: now.toISOString(),
    commit: bound ? before.head : null,
    checkout: { before, after, scope: result.outsideCheckout ? 'outside' : scope },
    work_root: path.resolve(root),
    receipt_root: path.resolve(receiptRoot),
    result: {
      passed,
      exit: result.status,
      signal: result.signal || null,
      output,
      ...failure,
    },
  };
  fs.writeFileSync(receiptFile, JSON.stringify(receipt, null, 2) + '\n', 'utf8');
  return {
    ok: passed,
    passed,
    checked: bound ? before : {unsupported: stable && scope === 'unsupported' && !result.outsideCheckout},
    receiptPath,
    receiptDigest: receiptDigest(receipt),
    receiptFile,
    exit: result.status,
    signal: result.signal || null,
    output,
    cmd,
    ...(probe && !probe.probed ? { probeSkipped: probe.reason } : {}),
    ...(result.error ? { reason: verifierErrorReason(result.error), ...failure } : {}),
    ...(issue ? { reason: issue.reason, ...failure } : {}),
  };
}

function receiptDigest(receipt) {
  return require('node:crypto').createHash('sha256').update(JSON.stringify(receipt)).digest('hex');
}

module.exports = { receiptDigest, writeTaskReceipt, submittedCheckout, committedFiles, checkoutCommandScope };
