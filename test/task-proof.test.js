const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { spawnSync } = require('node:child_process');
const {
  tailText,
  taskProofLooksMeaningful,
  taskProofLooksExecuted,
  taskProofState,
  taskProofExecutionState,
  namedUnrunProofCommand,
  unrunNamedProofCommandIssue,
  buildVerifiedProof,
  PROOF_COMMAND_NOT_RUN,
} = require('../lib/task-proof');
const { evaluateAutoAccept, runVerifyCommand } = require('../lib/auto-accept-certified');
const { evaluateAcceptVerify } = require('../lib/accept-verify-gate');
const { scrubAgentEnv } = require('./helpers/agent-env');
const { withTaskReadyResult } = require('./helpers/task-result');

const CLI = path.join(__dirname, '..', 'bin', 'atris.js');

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'atris-task-proof-'));
}

function cleanupTempDir(dir) {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

test('verification distinguishes a deadline and an output limit from a failed launch', () => {
  const reason = code => buildVerifiedProof('node --check file.js', '', () => ({ error: { code } })).reason;
  assert.equal(reason('ETIMEDOUT'), 'verifier_timed_out');
  assert.equal(reason('ENOBUFS'), 'verifier_output_limit');
  assert.equal(reason('ENOENT'), 'verifier_spawn_failed');
});

test('filtered Node proof counts actual cases even with a filename as the title or a custom reporter', t => {
  const dir = makeTempDir();
  t.after(() => cleanupTempDir(dir));
  fs.writeFileSync(path.join(dir, 'parser.test.js'), [
    "const test = require('node:test');",
    "test('parser.test.js', () => { if (process.env.ATRIS_NODE_TEST_SELECTION) throw Error('probe leaked'); require('node:fs').appendFileSync('ran', '1'); });",
    "test.skip('skip', () => {}); test.todo('todo');",
  ].join('\n'));
  const run = cmd => buildVerifiedProof(cmd, '', null, { cwd:dir });
  fs.writeFileSync(path.join(dir, 'skipped.test.js'), "require('node:test').skip('later', () => {});");
  fs.writeFileSync(path.join(dir, 'show.sh'), 'test "$1" = "-c"\n');
  assert.equal(run("bash show.sh -c 'node --test --test-name-pattern=missing'").ok, true);
  assert.equal(run("node -e 'console.log(process.argv)' -- --test").ok, true);
  assert.equal(run('node --test skipped.test.js').reason, 'verifier_no_tests');
  assert.equal(run('node --test skipped.test.js && true').ok, false);
  const base = 'node --conditions development --test ';
  for (const option of ['--test-name-pattern=absent', "'--test-name-pattern=skip'", '--test-name-pattern todo']) {
    assert.equal(run(base + option + ' parser.test.js').reason, 'verifier_no_tests', option);
  }
  for (const reporter of ['tap', 'spec', 'dot']) {
    const result = run(base + '--test-reporter=' + reporter + " --test-name-pattern='parser|other' parser.test.js");
    assert.equal(result.ok, true, JSON.stringify(result));
  }
  assert.equal(fs.readFileSync(path.join(dir, 'ran'), 'utf8'), '111', 'each verifier ran once');
  assert.equal(run("node --test '*.test.js'").reason, 'verifier_selection_unconfirmed');
  assert.equal(run("node --test --test-name-pattern=parser '*.test.js'").ok,true);
  // With shared-process isolation Node accepts a literal option-shaped
  // filename and reports its real file on the test event.
  const literal = '--test-name-pattern=case.js';
  fs.writeFileSync(path.join(dir,literal), "require('node:test')('literal path', () => {});");
  assert.equal(run('node --test --experimental-test-isolation=none -- ' + literal).ok,true);
  fs.copyFileSync(path.join(dir,literal),path.join(dir,'--test-reporter=case.js'));
  const fileOperand = 'node --test --experimental-test-isolation=none -- --test-reporter=case.js';
  assert.equal(run(fileOperand).ok,true);
  assert.equal(run('node --test parser.test.js --test-name-pattern=missing').reason,'verifier_selection_unconfirmed');
  assert.equal(run('! node --check missing.js').reason,'verifier_selection_unconfirmed');
  assert.equal(run('! test -f missing.js').reason,'verifier_selection_unconfirmed');
  assert.equal(run(base + 'parser.test.js --test-name-pattern=absent').ok, false);
  assert.equal(run(base + "--test-skip-pattern='.*' parser.test.js").reason, 'verifier_no_tests');
  assert.equal(run(base + "--test-skip-pattern='skip' parser.test.js").ok, true);
  assert.equal(run('(node --test --test-name-pattern=absent parser.test.js)').reason, 'verifier_no_tests');
  assert.equal(run('node --test 2>/dev/null --test-name-pattern=absent parser.test.js').reason, 'verifier_no_tests');
  assert.equal(run('node --test --test-name-pattern=parser parser.test.js >/dev/null').ok, true);
  assert.equal(run('node --test \\\n --test-name-pattern=absent parser.test.js').reason, 'verifier_no_tests');
  fs.writeFileSync(path.join(dir, 'task.js'), "if (!process.argv.includes('--test')) process.exit(1)");
  const ordinary = 'node --trace-warnings task.js -- --test --test-name-pattern=example';
  assert.equal(run(ordinary).ok, true);
  assert.equal(run('node task.js --test --test-name-pattern=example').reason,'verifier_selection_unconfirmed');
  assert.equal(run('true || ' + ordinary).reason, 'verifier_selection_unconfirmed');
  assert.equal(run(ordinary + ' && true').ok, true);
  assert.equal(run(ordinary + ' || node --test --test-name-pattern=missing parser.test.js').ok, false);
  fs.writeFileSync(path.join(dir, 'wrapper.js'),
    "require('node:child_process').execFileSync(process.execPath, ['--test', process.argv[2], 'parser.test.js']);");
  assert.equal(run('node wrapper.js --test-name-pattern=missing').reason, 'verifier_no_tests');
  const fromEnv = buildVerifiedProof('node --test "$FILTER" parser.test.js', '', (cmd, args, options) =>
    spawnSync(cmd, args, { ...options, env:{ ...options.env, FILTER:'--test-name-pattern=absent' } }), { cwd:dir });
  assert.equal(fromEnv.reason, 'verifier_no_tests');
  assert.equal(run('GREP=grep; "$GREP" -q test parser.test.js').ok, true);
  assert.equal(run('CHECK=grep; "$CHECK" test parser.test.js').ok, true);
  assert.equal(run('true || cross-env CI=1 node --test --test-name-pattern=missing parser.test.js').reason, 'verifier_selection_unconfirmed');
  assert.equal(run("printf '' | xargs -r node --test --test-name-pattern=missing parser.test.js").ok, false);
  assert.equal(run("printf '' | xargs -r python -m pytest").reason, 'verifier_selection_unconfirmed');
  assert.equal(run('true || nohup node --test --test-name-pattern=absent parser.test.js').ok, false);
  assert.equal(run("true || env -S 'node --test parser.test.js'").reason, 'verifier_selection_unconfirmed');
  assert.equal(run("time printf '%s' 'node --test --test-name-pattern=sample'").ok, true);
  for (const option of ['', '--test-skip-pattern=irrelevant']) {
    const partial = run('node --test ' + option + ' parser.test.js skipped.test.js');
    assert.equal(partial.reason, 'verifier_selection_unconfirmed');
    assert.match(partial.output,/skipped\.test\.js/);
    assert.doesNotMatch(partial.output,/no matching test passed/i);
  }
  assert.equal(run('echo --test-name-pattern=example && node --test parser.test.js').ok, true);
  assert.equal(run('node --test parser.test.js # --test-name-pattern=example').ok, true);
  const example = "cat <<'EXAMPLE'\nnode --test missing.test.js\nEXAMPLE\n";
  assert.equal(run(example).ok, true);
  assert.equal(run(example + 'true || node --test missing.test.js').reason, 'verifier_selection_unconfirmed');
  assert.equal(run('if false; then node --test --test-name-pattern=missing parser.test.js; fi').reason, 'verifier_selection_unconfirmed');
  for (const prefix of ['2>/dev/null node', 'node --title worker', '< /dev/null node', 'command 2>&1 node',
    "time -f '%e' node", 'exec -a worker node', 'stdbuf -o L node', 'env --unset UNUSED node']) {
    assert.equal(run('true || ' + prefix + ' --test --test-name-pattern=missing parser.test.js').reason, 'verifier_selection_unconfirmed', prefix);
  }
  assert.equal(run("if false; then true; else node --test '--test-name-pattern=#tag' parser.test.js; fi").ok, false);
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ scripts: {
    log: 'node log.js', say: 'echo', unit: 'node --test', test: 'node --test --test-name-pattern=missing parser.test.js',
    bypass: 'true || node --test --test-name-pattern=missing parser.test.js',
    unrelated: 'echo --test-name-pattern=missing',
    skipped: 'node --test skipped.test.js', dotted: 'node --test --test-reporter=dot parser.test.js',
    both: 'echo start && node log.js',
  } }));
  fs.writeFileSync(path.join(dir, 'log.js'), 'console.log(process.argv[2])');
  assert.equal(run('node log.js --test-name-pattern=sample').reason, 'verifier_selection_unconfirmed');
  assert.equal(run('node log.js -- --test-name-pattern=sample').ok, true);
  assert.equal(run('FILTER=--test-name-pattern=missing && node log.js "$FILTER"').reason, 'verifier_selection_unconfirmed');
  assert.equal(run('FILTER=--test-name-pattern=parser && node wrapper.js "$FILTER"').ok, true);
  fs.mkdirSync(path.join(dir,'tools'));
  for (const binary of ['node','bash']) {
    fs.writeFileSync(path.join(dir,'tools',binary), '#!/bin/sh\ntest -f parser.test.js\n', {mode:0o755});
  }
  assert.equal(run('./tools/node --test').ok,true);
  assert.equal(run('"$PWD/tools/node" --test').ok,true);
  assert.equal(run('test -f missing &').reason,'verifier_selection_unconfirmed');
  assert.equal(run('CI=1 || python -m pytest').reason,'verifier_selection_unconfirmed');
  assert.equal(run("./tools/bash -c 'node --test missing.test.js'").ok,true);
  fs.writeFileSync(path.join(dir, 'parent.js'), "require('node:child_process').execFileSync(process.execPath, ['log.js','--test','--test-name-pattern=sample'])");
  assert.equal(run('node parent.js').ok, true, 'an internal child has no forwarding contract');
  fs.writeFileSync(path.join(dir, 'drops.js'), "require('node:child_process').execFileSync(process.execPath, ['--test','--test-name-pattern=parser','parser.test.js'])");
  const pkg = JSON.parse(fs.readFileSync(path.join(dir,'package.json')));
  pkg.scripts.drop = 'node drops.js';
  fs.writeFileSync(path.join(dir,'package.json'), JSON.stringify(pkg));
  assert.equal(run('node drops.js --test-name-pattern=absent').reason, 'verifier_selection_unconfirmed');
  assert.equal(run('node drops.js --test-name-pattern parser').ok, true);
  assert.equal(run('node drops.js --label --test-name-pattern=example').ok, true);
  assert.equal(run('npm --offline run drop -- --label --test-name-pattern=example').ok,true);
  fs.writeFileSync(path.join(dir,'adds.js'),"require('node:child_process').execFileSync(process.execPath, ['--test',process.argv[2],'--test-name-pattern=parser','parser.test.js'])");
  assert.equal(run('node adds.js --test-name-pattern=absent').reason, 'verifier_selection_unconfirmed');
  assert.equal(run('npm --offline run drop -- --test-name-pattern=absent').reason, 'verifier_selection_unconfirmed');
  assert.equal(run('npm --offline run drop -- --test-name-pattern parser').ok, true);
  assert.equal(run('npm --offline run log -- --test-name-pattern=sample').reason, 'verifier_selection_unconfirmed');
  assert.equal(run('npm --offline run both -- --test-name-pattern=sample').reason, 'verifier_selection_unconfirmed');
  assert.equal(run('npm --offline run log -- -- --test-name-pattern=sample').ok, true);
  assert.equal(run('true || npm test').reason, 'verifier_selection_unconfirmed');
  assert.equal(run('true || npm --loglevel silent test').reason, 'verifier_selection_unconfirmed');
  assert.equal(run('true || corepack pnpm test -- --test-name-pattern=absent').reason, 'verifier_selection_unconfirmed');
  const { packageManager } = require('../lib/node-test-selection.cjs');
  assert.equal(packageManager('corepack', ['enable','pnpm']), null);
  assert.deepEqual(packageManager('corepack', ['pnpm@10.0.0','test']), {bin:'pnpm',args:['test']});
  assert.equal(run('npm --offline config get registry').ok, true);
  assert.equal(run('npm --offline --version').ok, true);
  const nested = cmd => buildVerifiedProof(cmd, '', (file, argv, opts) =>
    spawnSync(file, argv, { ...opts, env: { ...opts.env, npm_command: 'run-script' } }), { cwd: dir });
  assert.equal(nested('npm --offline -v').ok, true);
  assert.equal(nested('npm --offline run --if-present missing -- --version').reason, 'verifier_selection_unconfirmed');
  const count = fs.readFileSync(path.join(dir, 'ran'), 'utf8').length;
  assert.equal(run('npm --offline run dotted').ok, true);
  assert.equal(fs.readFileSync(path.join(dir, 'ran'), 'utf8').length, count + 1, 'the nested test runs once');
  fs.mkdirSync(path.join(dir,'workspace'));
  fs.writeFileSync(path.join(dir,'workspace/package.json'), '{"name":"test","private":true}');
  const manifest = path.join(dir,'package.json');
  fs.writeFileSync(manifest, JSON.stringify({...JSON.parse(fs.readFileSync(manifest)), name:'local', private:true, workspaces:['workspace']}));
  assert.equal(run('npm --offline --workspace test ls').ok, true);
  assert.equal(run('true || "$NODE" --test --test-name-pattern=absent parser.test.js').reason, 'verifier_selection_unconfirmed');
  for (const manager of ['pnpm', 'yarn', 'bun']) {
    assert.equal(run('true || ' + manager + ' test').reason, 'verifier_selection_unconfirmed');
  }
  assert.equal(run('npm --offline run say -- --test-name-pattern=sample').reason,'verifier_selection_unconfirmed');
  assert.equal(run('npm --offline run log -- --test-name-pattern --test').reason, 'verifier_selection_unconfirmed');
  assert.equal(run('npm --offline run log -- --label --test').ok, true);
  assert.equal(run('npm --offline run log -- -- --test').ok, true);
  assert.equal(run('npm --offline run say -- --test --test-name-pattern=sample').reason, 'verifier_selection_unconfirmed');
  assert.equal(run('npm --offline run drop -- --test --test-name-pattern=parser').ok, true);
  assert.equal(run('node log.js --test-name-pattern=sample || node --test --test-name-pattern=missing parser.test.js').ok, false);
  assert.equal(run('npm --offline run unit -- --test-name-pattern=absent parser.test.js').reason, 'verifier_no_tests');
  assert.equal(run('npm --offline run unit -- --test-name-pattern=parser parser.test.js').ok, true);
  assert.equal(run('npm --offline test').reason, 'verifier_no_tests');
  assert.equal(run('npm --offline run bypass').reason, 'verifier_selection_unconfirmed');
  assert.equal(run('npm --offline run skipped').ok, false);
  assert.equal(run('npm --offline run unrelated || npm --offline test -- --test-name-pattern=missing').ok, false);
  assert.equal(run('npm --offline run --if-present missing -- --test-name-pattern=sample').reason, 'verifier_selection_unconfirmed');
  assert.equal(run('npm --offline run --if-present missing').reason, 'verifier_selection_unconfirmed');
  assert.equal(run('npm --offline run-script --if-present missing').reason, 'verifier_selection_unconfirmed');
  assert.equal(run('npm --offline run --if-present log').ok, true);
  const manifestWith = scripts => fs.writeFileSync(manifest, JSON.stringify({scripts}));
  manifestWith({'test:unit':'echo skipped'});
  assert.equal(run('npm --offline run test:unit').reason,'verifier_selection_unconfirmed');
  manifestWith({pretest:'node --test parser.test.js',test:'echo skipped'});
  assert.equal(run('npm --offline test').reason, 'verifier_selection_unconfirmed');
  assert.equal(run('npm --offline run test').reason, 'verifier_selection_unconfirmed');
  for (const test of ['echo skipped && exit 0','CI=1 echo skipped','env CHECK=1 sh -c "printf done"',
    'command -v grep', 'command -pV grep', 'type grep', 'command -v grep && echo ready',
    'echo skipped | cat', 'printf done | cat - | tee', 'echo skipped | /bin/cat -n',
    'cd workspace && echo skipped','true || node assert.cjs','sh -c "true || node assert.cjs"','npm --version',
    'exit 0 && node assert.cjs','exec true && node assert.cjs']) {
    manifestWith({test});
    assert.equal(run('npm --offline test').reason,'verifier_selection_unconfirmed',test);
  }
  fs.writeFileSync(path.join(dir,'ls-tests'),"#!/bin/sh\ntest -f parser.test.js\n",{mode:0o755});
  manifestWith({test:'./ls-tests'});
  assert.equal(run('npm --offline test').ok,true);
  // The shell expands this very common script before Node starts.
  manifestWith({test:'node --test pars*.test.js'});
  assert.equal(run('npm --offline test').ok,true);
  manifestWith({test:'node --test pars*.test.js | cat'});
  assert.equal(run('npm --offline test --if-present || node --test pars*.test.js').ok,false);
  // A package can run a different test framework. Check a real assertion
  // in a separate process without requiring a Node test reporter.
  fs.writeFileSync(path.join(dir,'assert.cjs'), "require('node:assert/strict').equal(process.argv[2],'ok')");
  assert.equal(run('true || node assert.cjs ok').reason,'verifier_selection_unconfirmed');
  assert.equal(run('true || python -m pytest').reason,'verifier_selection_unconfirmed');
  assert.equal(run('node assert.cjs ok || python -m pytest').reason,'verifier_selection_unconfirmed');
  assert.equal(run('false || node assert.cjs ok').ok,true);
  manifestWith({test:'npm run unit',unit:'echo skipped'});
  assert.equal(run('npm --offline test').reason,'verifier_selection_unconfirmed');
  manifestWith({test:'npm run unit',unit:'node assert.cjs ok'});
  assert.equal(run('npm --offline test').ok,true);
  fs.writeFileSync(path.join(dir,'workspace/package.json'),JSON.stringify({name:'preunit',private:true,
    scripts:{preunit:'echo preparing',unit:'node ../assert.cjs ok',postunit:'echo done'}}));
  fs.writeFileSync(manifest,JSON.stringify({name:'local',private:true,workspaces:['workspace'],
    scripts:{test:'npm --workspace preunit run unit'}}));
  assert.equal(run('npm --offline test').ok,true);
  manifestWith({test:'node assert.cjs ok'});
  assert.equal(run('npm --offline test').ok,true);
  fs.mkdirSync(path.join(dir,'scripts'),{recursive:true});
  fs.copyFileSync(path.join(dir,'assert.cjs'),path.join(dir,'scripts/npm.js'));
  manifestWith({test:'node scripts/npm.js ok'});
  assert.equal(run('npm --offline test').ok,true);
  assert.equal(run('node assert.cjs broken | cat').reason,'verifier_failed');
  assert.equal(run('node --check missing.js | cat').reason,'verifier_failed');
  assert.equal(run('node assert.cjs ok | cat').ok,true);
  assert.equal(run('set +o pipefail && grep absent parser.test.js | cat').reason,'verifier_selection_unconfirmed');
  assert.equal(run('set +o pipefail && node assert.cjs ok | cat').ok,true);
  manifestWith({test:'ls parser.test.js'});
  assert.equal(run('npm --offline test').ok,true);
  manifestWith({test:'node skipped.test.js'});
  assert.equal(run('npm --offline test').reason,'verifier_no_tests');
  assert.equal(run('node parser.test.js').ok,true);
  manifestWith({test:'node assert.cjs broken | cat'});
  assert.equal(run('npm --offline test').reason,'verifier_selection_unconfirmed');
  manifestWith({test:'node assert.cjs ok | cat'});
  assert.equal(run('npm --offline test').ok,true);
  fs.copyFileSync(path.join(dir,'ls-tests'),path.join(dir,'echo'));
  manifestWith({test:'./echo'});
  assert.equal(run('npm --offline test').ok,true);
  manifestWith({test:fileOperand});
  assert.equal(run('npm --offline test').ok,true);
  manifestWith({test:'command -v grep && command grep -q parser parser.test.js'});
  assert.equal(run('npm --offline test').ok,true);
  manifestWith({test:'grep missing-text parser.test.js | cat'});
  assert.equal(run('npm --offline test').reason,'verifier_selection_unconfirmed');
  assert.equal(run("sh -c 'grep missing-text parser.test.js | cat'").reason,'verifier_selection_unconfirmed');
  manifestWith({test:'false || node assert.cjs ok'});
  assert.equal(run('npm --offline test').ok,true);
  manifestWith({test:'node assert.cjs broken || true'});
  assert.equal(run('npm --offline test').reason,'verifier_selection_unconfirmed');
  manifestWith({test:'node assert.cjs broken'});
  assert.equal(run('npm --offline test').reason,'verifier_failed');
  manifestWith({pretest:'echo preparing',test:'node --test parser.test.js',posttest:'echo done'});
  assert.equal(run('npm --offline test').ok, true);
  fs.writeFileSync(path.join(dir, 'fails.test.js'), "require('node:test')('fails', () => { require('node:fs').writeFileSync('attempt', 'ran'); throw Error('expected'); });");
  const failed = run('node --test fails.test.js');
  assert.equal(failed.reason, 'verifier_failed');
  assert.equal(fs.readFileSync(path.join(dir, 'attempt'), 'utf8'), 'ran');
});

test('filtered Node proof cannot come from log text, other commands or hidden selections', () => {
  const filter = "node --test --test-name-pattern='check' test/example.test.js";
  const make = command => buildVerifiedProof(command, '', () => ({ status: 0, stdout: 'ok 1 - check\n# pass 1\n' }));
  for (const cmd of ['node --test test/example.test.js', filter, filter + ' && true', filter + ' > results.txt',
    'node --test b.test.js\n' + filter + ' | cat', "bash -c 'node --test --test-name-pattern=missing cases.test.js'",
    'node task.js --test --test-name-pattern=check',
    ...['npm test --', 'pnpm test', 'env -u NODE_TEST_CONTEXT node --test', 'command node --test',
      'npm --prefix . test --', 'npm --workspace packages/app run check --'].map(prefix =>
      prefix + ' --test-name-pattern=missing test/example.test.js')]) {
    assert.equal(make(cmd).reason, 'verifier_selection_unconfirmed', cmd);
  }
  for (const cmd of ["echo '--test-name-pattern' | cat", 'echo node --test --test-name-pattern=example',
    'git ls-files -- npm test', 'git ls-files -- node --test', 'env --version node --test',
    'node task.js -- --test --test-name-pattern=check',
    'node --check test/example.test.js']) assert.equal(make(cmd).ok, true, cmd);
});

test('a certification rerun needs a matching test, even across multiple files', () => {
  const dir = makeTempDir();
  try {
    fs.writeFileSync(path.join(dir, 'one.test.js'), "require('node:test')('other', () => {});\n");
    fs.writeFileSync(path.join(dir, 'two.test.js'), "require('node:test')('wanted', () => {});\n");
    fs.writeFileSync(path.join(dir, 'with space.test.js'), "require('node:test').skip('wanted', () => {});\n");
    // Only the child Node test runner should produce this check's summary.
    const glob = buildVerifiedProof('env -u NODE_TEST_CONTEXT node --test --test-name-pattern=absent *.test.js', '', null, { cwd: dir });
    assert.equal(glob.reason, 'verifier_no_tests', JSON.stringify(glob));
    const miss = runVerifyCommand('node --test --test-name-pattern absent one.test.js two.test.js', dir);
    assert.equal(miss.ok, false);
    assert.equal(miss.reason, 'verify_no_tests');
    assert.match(miss.stderr, /no matching test/);
    const hit = runVerifyCommand('node --test --test-name-pattern=wanted one.test.js two.test.js', dir);
    assert.equal(hit.ok, true, JSON.stringify(hit));
  } finally {
    cleanupTempDir(dir);
  }
});

let proofTrustRoot;

function trustedProofRoot(actor) {
  if (proofTrustRoot) return proofTrustRoot;
  const dir = makeTempDir();
  const state = path.join(dir, '.atris', 'state');
  fs.mkdirSync(state, { recursive: true });
  const receipts = Array.from({ length: 10 }, () => JSON.stringify({ claimed_by: actor, outcome: 'accepted' }));
  fs.writeFileSync(path.join(state, 'career_xp_receipts.jsonl'), `${receipts.join('\n')}\n`);
  fs.writeFileSync(path.join(state, 'scorecards.jsonl'), '');
  proofTrustRoot = dir;
  return proofTrustRoot;
}

test.after(() => {
  if (proofTrustRoot) cleanupTempDir(proofTrustRoot);
});

function runCli(args, { cwd, env = {} } = {}) {
  return spawnSync(process.execPath, [CLI, ...withTaskReadyResult(args)], {
    cwd,
    env: {
      ...scrubAgentEnv(),
      ATRIS_SKIP_UPDATE_CHECK: '1',
      NODE_NO_WARNINGS: '1',
      ...env,
    },
    encoding: 'utf8',
  });
}

function runGit(args, cwd) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8', timeout: 15000 });
  assert.equal(result.status, 0, `git ${args.join(' ')}: ${result.stderr || result.stdout}`);
  return result;
}

function certifiedReviewTaskWithProof(proof) {
  return {
    id: 'task-1',
    display_id: 'CLI-843',
    status: 'review',
    tag: 'code',
    workspace_root: trustedProofRoot('codex'),
    claimed_by: 'codex',
    metadata: {
      approval_status: 'pending',
      agent_certified: true,
      agent_review_pass_count: 2,
      latest_agent_proof: proof,
    },
    review: {
      approval_status: 'pending',
      agent_certified: true,
      agent_review_pass_count: 2,
      proof,
    },
    events: [
      { event_type: 'proof_ready', actor: 'codex' },
      { event_type: 'reviewed', actor: 'validator' },
    ],
  };
}

test('a trusted worker cannot land a file-only result through any review mode', () => {
  const task = certifiedReviewTaskWithProof('node --test checks.test.js passed');
  fs.writeFileSync(path.join(task.workspace_root, 'checks.test.js'), "require('node:test')('other', () => {});\n");
  task.metadata.verify = 'node --test --test-name-pattern=missing checks.test.js';
  for (const acceptAll of [true, false]) {
    const approval = evaluateAutoAccept(task, { acceptAll });
    assert.equal(approval.eligible, false, JSON.stringify(approval));
    assert.equal(approval.reason, 'verify_no_tests');
  }
  const human = evaluateAcceptVerify(task, task.workspace_root);
  assert.equal(human.ok, false);
  assert.match(human.detail, /no matching test/);
});

test('task proof helper rejects generic or vague completion proof', () => {
  for (const proof of ['', 'done', 'ok', 'looks good', 'I finished the implementation and checked it', 'Proof: done', 'Archived from Tasks focus by human: Raw task']) {
    assert.equal(taskProofLooksMeaningful(proof), false, `${JSON.stringify(proof)} should be rejected`);
  }
  assert.match(taskProofState('I finished the implementation and checked it').reason, /concrete evidence/);
});

test('task proof helper accepts commands, verifier results, receipts, and human approval', () => {
  for (const proof of [
    'npm run test passed; run_id=123456789',
    'node --test test/commands.test.js passed',
    'node bin/atris.js clean --dry-run --json passed',
    'typecheck passed and git diff --check passed',
    "grep -qE 'pass|ok' atris/runs/run.json passed",
    "rg -n 'taskProofState' lib/task-proof.js passed",
    "rg -q 'taskProofState' lib/task-proof.js passed",
    'git diff --exit-code -- lib/task-proof.js passed',
    'diff --brief expected.txt actual.txt passed',
    'cmp -s expected.txt actual.txt passed',
    'Receipt saved at atris/runs/proof.json',
    'Human approved: reviewed by keshavrao',
  ]) {
    assert.equal(taskProofLooksMeaningful(proof), true, `${JSON.stringify(proof)} should be accepted`);
  }
  assert.equal(taskProofLooksMeaningful('node bin/atris.js clean --json passed'), false);
});

test('task proof helper requires citations for suite-green claims', () => {
  const missing = taskProofState('suite green');
  assert.equal(missing.ok, false);
  assert.equal(missing.code, 'suite_green_citation_required');
  assert.match(missing.reason, /fetched CI run|commit-pinned/i);

  for (const proof of [
    'suite passes; [i-fetched] https://github.com/acme/repo/actions/runs/123456789',
    'all green; [fetched] https://github.com/acme/repo/actions/runs/123456789',
    'all green; run_id=123456789',
    'npm test passed; run 123456789',
    'commit abc1234; npm test passed (exit 0)',
  ]) {
    assert.equal(taskProofLooksMeaningful(proof), true, String(proof) + ' should cite the suite result');
  }

  for (const proof of [
    'suite passes; https://github.com/acme/repo/actions/runs/123456789',
    'npm test passed; https://github.com/keshav/atris-dogfood-2/actions/runs/123456',
  ]) {
    assert.equal(taskProofLooksMeaningful(proof), false, String(proof) + ' should reject an unfetched CI URL');
  }
});

test('non-strict auto-accept rejects free-text test-passed claims until proof was executed', () => {
  const claimed = 'node --test test/task-proof.test.js passed';
  assert.equal(taskProofLooksMeaningful(claimed), true);
  assert.equal(taskProofLooksExecuted(claimed), false);
  assert.equal(taskProofExecutionState(claimed).reason, 'proof_not_executed');

  const blocked = evaluateAutoAccept(certifiedReviewTaskWithProof(claimed), { strictVerify: false });
  assert.equal(blocked.eligible, false);
  assert.equal(blocked.reason, 'proof_not_executed');
  assert.match(blocked.next_action, /ready --verify/);

  const dir = trustedProofRoot('codex');
  fs.writeFileSync(path.join(dir, 'verified.test.js'), "require('node:test')('works', () => {});");
  const executed = buildVerifiedProof('node --test verified.test.js', 'regression covered', null, { cwd:dir }).proof;
  assert.equal(taskProofLooksExecuted(executed), true);

  const accepted = evaluateAutoAccept(certifiedReviewTaskWithProof(executed), { strictVerify: false });
  assert.equal(accepted.eligible, true);
  assert.equal(accepted.reason, 'certified_independent_review');
  assert.equal(accepted.policy, 'independent_reviewer');
});

test('buildVerifiedProof turns a passing command into executed proof', t => {
  const dir = makeTempDir();
  t.after(() => cleanupTempDir(dir));
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ scripts:{ test:'node --test parser.test.js' } }));
  fs.writeFileSync(path.join(dir, 'parser.test.js'), "require('node:test')('parser', () => {});");
  const calls = [];
  const result = buildVerifiedProof('npm test', 'fixed the parser', (cmd, args, opts) => {
    calls.push([cmd, args]);
    return spawnSync(cmd, args, { ...opts, env:{ ...opts.env, npm_config_offline:'true' } });
  }, { cwd:dir });
  assert.equal(result.ok, true);
  assert.equal(result.exit, 0);
  assert.match(result.proof, /^\[verified\] `npm test` passed \(exit 0\)/);
  assert.match(result.proof, /fixed the parser/);
  // Without a receipt path, a suite-green local verify still needs a citation.
  assert.equal(taskProofLooksMeaningful(result.proof), false);
  assert.equal(taskProofState(result.proof).code, 'suite_green_citation_required');
  // With the receipt path ready writes, the same local verify is meaningful.
  const withReceipt = `${result.proof}\nReceipt: atris/runs/demo.json`;
  assert.equal(taskProofLooksMeaningful(withReceipt), true);
  // It actually ran the command via bash.
  assert.deepEqual(calls[0][0], 'bash');
  assert.deepEqual(calls[0][1], ['-c', 'set -o pipefail\nnpm test']);
});

test('namedUnrunProofCommand spots npm test, node --test, and git diff --check until this process ran them', () => {
  assert.equal(namedUnrunProofCommand('npm test passed; run_id=123456789'), 'npm test');
  assert.equal(namedUnrunProofCommand('node --test test/task-proof.test.js passed'), 'node --test');
  assert.equal(namedUnrunProofCommand('Command passed: git diff --check. Evidence inspected.'), 'git diff --check');
  assert.equal(namedUnrunProofCommand('npm test passed', 'npm test'), '');
  assert.equal(namedUnrunProofCommand('node --test test/task-proof.test.js passed', 'node --test test/task-proof.test.js'), '');
  assert.equal(namedUnrunProofCommand('git diff --check passed', 'git diff --check'), '');
  assert.equal(namedUnrunProofCommand('npm test passed', 'true'), 'npm test');
  assert.equal(namedUnrunProofCommand('Receipt saved at atris/runs/proof.json'), '');
  assert.equal(namedUnrunProofCommand('typecheck passed and the review packet is inspectable'), '');
  assert.equal(namedUnrunProofCommand('node --check plus focused task tests'), '');
  const issue = unrunNamedProofCommandIssue('npm test passed');
  assert.equal(issue.reason, PROOF_COMMAND_NOT_RUN);
  assert.match(issue.detail, /this process did not run it/);
  assert.match(issue.detail, /--verify "npm test"/);
  assert.equal(unrunNamedProofCommandIssue('npm test passed', 'npm test'), null);
});

function proofTask(t, title, { git = false } = {}) {
  const dir = makeTempDir();
  t.after(() => cleanupTempDir(dir));
  fs.mkdirSync(path.join(dir, 'atris'));
  if (git) {
    runGit(['init'], dir);
    runGit(['-c', 'user.name=Tester', '-c', 'user.email=test@example.invalid', 'commit', '--allow-empty', '-qm', 'base'], dir);
  }
  const env = { ATRIS_TASKS_DB: path.join(dir, 'tasks.db'), ATRIS_AGENT_ID: 'codex' };
  const run = (...args) => runCli(['task', ...args], { cwd: dir, env });
  const add = (label) => {
    const result = run('add', label, '--json');
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout).task.display_id;
  };
  return { ref: add(title), run, add };
}

test('task ready fails when --proof names a command this process did not run', (t) => {
  const { ref, run } = proofTask(t, 'Named command must have run');
  const lied = run('ready', ref, '--proof', 'npm test passed; run_id=123456789', '--json');
  assert.equal(lied.status, 2);
  assert.match(lied.stdout, /"reason":"proof_command_not_run"|"reason": "proof_command_not_run"/);
  assert.match(lied.stdout, /this process did not run it/);
  assert.doesNotMatch(lied.stdout + lied.stderr, /\?|say yes|Describe /);

  const honest = run('ready', ref, '--proof', 'Receipt saved at atris/runs/proof.json', '--json');
  assert.equal(honest.status, 0, honest.stderr);
});

test('task ready accepts a named command only after --verify ran it', (t) => {
  const { ref, run } = proofTask(t, 'Verify must cover the named command', { git: true });
  const mismatch = run('ready', ref,
    '--verify', 'true',
    '--no-falsify-check',
    '--proof', 'npm test passed',
    '--json',
  );
  assert.equal(mismatch.status, 2);
  assert.match(mismatch.stdout, /proof_command_not_run/);

  const ok = run('ready', ref, '--verify', 'git diff --check', '--json');
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(JSON.parse(ok.stdout).task.review.proof, /\[verified\] `git diff --check` passed \(exit 0\)/);
});

test('buildVerifiedProof refuses to vouch for a failing or empty command', () => {
  const failing = buildVerifiedProof('npm test', '', () => ({ status: 1, stdout: '', stderr: '3 failing\n' }));
  assert.equal(failing.ok, false);
  assert.equal(failing.reason, 'verifier_failed');
  assert.equal(failing.exit, 1);

  const empty = buildVerifiedProof('', 'note', () => ({ status: 0 }));
  assert.equal(empty.ok, false);
  assert.equal(empty.reason, 'verify_command_required');
});

test('task ready --verify runs the command and gates on its exit code', (t) => {
  const { ref, run } = proofTask(t, 'Verify must run');
  const failReady = run('ready', ref, '--verify', 'exit 3');
  assert.equal(failReady.status, 1);
  assert.match(failReady.stderr, /verifier failed/);

  // Passing verifier marks ready with executed proof.
  const okReady = run('ready', ref, '--verify', 'true', '--no-falsify-check', '--json');
  assert.equal(okReady.status, 0, okReady.stderr);
  const okTask = JSON.parse(okReady.stdout).task;
  assert.match(okTask.review.proof, /\[verified\] `true` passed \(exit 0\)/);
});

test('task ready --verify warns when autoland cannot re-run the verifier', (t) => {
  const { ref, run } = proofTask(t, 'Warn on unsafe verifier');
  const ready = run('ready', ref, '--verify', 'true', '--no-falsify-check');
  assert.equal(ready.status, 0, ready.stderr);
  assert.match(ready.stdout, /note: this verify command is outside the auto-certify allowlist/);
  assert.match(ready.stdout, new RegExp(`atris task review-chat ${ref} --as <reviewer>`));
});

test('task ready --verify stays quiet for git diff --check', (t) => {
  const { ref, run } = proofTask(t, 'No warning on safe verifier', { git: true });
  const ready = run('ready', ref, '--verify', 'git diff --check');
  assert.equal(ready.status, 0, ready.stderr);
  assert.doesNotMatch(ready.stdout, /outside the auto-certify allowlist/);
});

test('task CLI blocks weak ready proof, positive reviews without proof, and bare done', (t) => {
  const { ref, run, add } = proofTask(t, 'Proof gate task');
  const bareDoneRef = add('Bare done must not pass');
  const bareDone = run('done', bareDoneRef, '--json');
  assert.equal(bareDone.status, 2);
  assert.match(bareDone.stdout, /weak_proof/);

  const strongDone = run('done', bareDoneRef, '--proof', 'node --test test/task-proof.test.js passed', '--json');
  assert.equal(strongDone.status, 0, strongDone.stderr);

  const weakReady = run('ready', ref, '--proof', 'done', '--json');
  assert.equal(weakReady.status, 2);
  assert.match(weakReady.stdout, /"reason":"weak_proof"|"reason": "weak_proof"/);

  const strongReady = run('ready', ref, '--proof', 'node --test test/task-proof.test.js passed', '--json');
  assert.equal(strongReady.status, 2);
  assert.match(strongReady.stdout, /"reason":"proof_command_not_run"|"reason": "proof_command_not_run"/);

  const review = run('review', ref, '--reward', '1', '--json');
  assert.equal(review.status, 2);
  assert.match(review.stdout, /weak_proof/);
});

test('tailText keeps the head of a long failure log, not just the tail', () => {
  const cause = 'Error: Cannot find module left-pad';
  const noise = 'at Object.<anonymous> (/x/y.js:1:1)\n'.repeat(40);
  const long = `${cause}\n${noise}exit 1`;
  const cut = tailText(long);
  assert.ok(cut.length <= 400 + 5);
  assert.ok(cut.includes(cause), 'the first-line cause must survive truncation');
  assert.ok(cut.includes('exit 1'), 'the tail must survive too');
  assert.equal(tailText('short output'), 'short output');
});
