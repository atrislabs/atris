'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const {
  MAX_ASK_CONCURRENCY,
  MAX_ASK_JOBS,
  MAX_ASK_PROMPT_BYTES,
  parseEngineAskArgs,
  buildReadOnlyEngineInvocation,
  buildAskSpawnEnv,
  runAskProcess,
  runEngineAskJobs,
  runEngineAskCommand,
} = require('../lib/engine-ask');
const {
  readEngineRegistry,
  resolveEngineForRoleRanked,
  setEngineHealth,
} = require('../lib/engine-registry');
const { engineCommand } = require('../commands/engine');

// a fresh node child can take seconds to boot on a busy machine; a shorter ask
// deadline kills it before it runs a line, and the test checks nothing real.
const ASK_CHILD_BOOT_MS = 3000;
const ASK_REPLY_TIMEOUT_MS = 15000;

function tempRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'atris-engine-ask-'));
}

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function waitUntil(predicate, timeoutMs = 15000) {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const tick = () => {
      if (predicate()) return resolve();
      if (Date.now() - started >= timeoutMs) return reject(new Error('timed out waiting for condition'));
      setTimeout(tick, 10);
    };
    tick();
  });
}

function processIsAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error.code === 'ESRCH') return false;
    throw error;
  }
}

function fakeReplyInvocation({ stdout = '', stderr = '', delayMs = 0, exitCode = 0, hang = false } = {}) {
  const script = [
    `const stdout = ${JSON.stringify(stdout)};`,
    `const stderr = ${JSON.stringify(stderr)};`,
    `const delayMs = ${JSON.stringify(delayMs)};`,
    `const exitCode = ${JSON.stringify(exitCode)};`,
    `const hang = ${JSON.stringify(hang)};`,
    'setTimeout(() => {',
    "  if (stdout) process.stdout.write(stdout + '\\n');",
    "  if (stderr) process.stderr.write(stderr + '\\n');",
    '  if (hang) setInterval(() => {}, 1000);',
    '  else process.exit(exitCode);',
    '}, delayMs);',
  ].join('\n');
  return { bin: process.execPath, args: ['-e', script] };
}

test('shared questions fan out with one model and jobs files may pin models independently', () => {
  const shared = parseEngineAskArgs([
    'compare these tradeoffs',
    '--engine', 'codex',
    '--engine=cursor',
    '--model', 'grok-4.5-xhigh',
    '--concurrency', '2',
    '--timeout=9',
  ]);
  assert.deepEqual(shared.jobs.map(({ engine, model, prompt, label }) => ({ engine, model, prompt, label })), [
    { engine: 'codex', model: 'grok-4.5-xhigh', prompt: 'compare these tradeoffs', label: 'codex' },
    { engine: 'cursor', model: 'grok-4.5-xhigh', prompt: 'compare these tradeoffs', label: 'cursor' },
  ]);
  assert.equal(shared.concurrency, 2);
  assert.equal(shared.timeoutMs, 9000);

  const root = tempRoot();
  try {
    fs.writeFileSync(path.join(root, 'jobs.json'), JSON.stringify([
      { engine: 'cursor', model: 'grok-4.5-xhigh', prompt: 'compare the interface' },
      { engine: 'cursor', model: 'kimi-k2.5', prompt: 'compare the interface' },
      { engine: 'claude', model: 'opus', prompt: 'review the interface', label: 'interface review' },
    ]));
    const separate = parseEngineAskArgs(['--jobs', 'jobs.json'], { root });
    assert.deepEqual(separate.jobs.map(({ engine, model, prompt, label }) => ({ engine, model, prompt, label })), [
      { engine: 'cursor', model: 'grok-4.5-xhigh', prompt: 'compare the interface', label: 'cursor-1' },
      { engine: 'cursor', model: 'kimi-k2.5', prompt: 'compare the interface', label: 'cursor-2' },
      { engine: 'claude', model: 'opus', prompt: 'review the interface', label: 'interface review' },
    ]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('jobs may request exactly fast service_tier for codex without changing absent behavior', () => {
  const root = tempRoot();
  try {
    const parsed = parseEngineAskArgs(['--jobs', 'jobs.json'], {
      root,
      readFile: () => JSON.stringify([
        { engine: 'codex', model: 'gpt-6-sol', effort: 'high', service_tier: 'fast', prompt: 'q' },
        { engine: 'codex', model: 'gpt-6-sol', effort: 'high', prompt: 'q' },
        { engine: 'cursor', prompt: 'q' },
      ]),
    });
    const [fast, plain, cursor] = parsed.jobs;
    assert.equal(fast.service_tier, 'fast');
    for (const job of [plain, cursor, ...parseEngineAskArgs(['q', '--engine', 'codex'], { root }).jobs]) {
      assert.equal(Object.hasOwn(job, 'service_tier'), false);
    }
    const fastArgs = buildReadOnlyEngineInvocation(fast.engine, fast.prompt, fast.model, fast).args;
    const plainArgs = buildReadOnlyEngineInvocation(plain.engine, plain.prompt, plain.model, plain).args;
    const tierIndex = fastArgs.indexOf('service_tier="fast"');
    assert.ok(tierIndex > 0);
    assert.equal(fastArgs[tierIndex - 1], '-c');
    assert.deepEqual(fastArgs.filter((_, index) => index !== tierIndex - 1 && index !== tierIndex), plainArgs);
    assert.ok(plainArgs.includes('model_reasoning_effort=high'));
    assert.ok(!plainArgs.some((arg) => arg.startsWith('service_tier=')));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('unsupported service_tier values and engines fail before creating a receipt or launching', async () => {
  const root = tempRoot();
  const originalError = console.error;
  const errors = [];
  console.error = (line) => errors.push(line);
  try {
    const invalid = [
      ...['Fast', ' fast', 'fast ', '', 'priority', 'default', null, false, 1, ['fast'], {}].map((service_tier) => ({
        job: { engine: 'codex', prompt: 'q', service_tier },
        error: /job 1 service_tier must be exactly "fast"/,
      })),
      ...Object.keys(require('../lib/runner-command').RUNNER_PROFILE_DEFS).filter((engine) => engine !== 'codex').map((engine) => ({
        job: { engine, prompt: 'q', service_tier: 'fast' },
        error: /job 1 service_tier is only supported for codex/,
      })),
    ];
    for (const { job, error } of invalid) {
      const readFile = () => JSON.stringify([job]);
      assert.throws(() => parseEngineAskArgs(['--jobs', 'jobs.json'], { root, readFile }), error);
      assert.throws(() => buildReadOnlyEngineInvocation(job.engine, job.prompt, '', job), /service_tier/);
      const code = await runEngineAskCommand(['--jobs', 'jobs.json'], root, {
        readFile,
        createReceipt: () => assert.fail('invalid jobs must not create a receipt'),
        executeAskJob: () => assert.fail('invalid jobs must not launch an engine'),
      });
      assert.equal(code, 2);
      assert.match(errors.at(-1), error);
    }
    assert.deepEqual(fs.readdirSync(root), []);
  } finally {
    console.error = originalError;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('codex jobs forward the requested service_tier through the real launcher into each answer receipt', async () => {
  const root = tempRoot();
  const previousPath = process.env.PATH;
  const originalLog = console.log;
  const output = [];
  console.log = (line) => output.push(String(line));
  try {
    const binDir = path.join(root, 'bin');
    fs.mkdirSync(binDir);
    fs.writeFileSync(path.join(binDir, 'codex'), [
      `#!${process.execPath}`,
      'process.stdout.write(JSON.stringify(process.argv.slice(2)));',
      'if (process.argv.at(-1).endsWith("fail")) process.exitCode = 1;',
    ].join('\n'), { mode: 0o755 });
    process.env.PATH = `${binDir}${path.delimiter}${previousPath || ''}`;
    fs.writeFileSync(path.join(root, 'jobs.json'), JSON.stringify([
      { engine: 'codex', service_tier: 'fast', prompt: 'ok', label: 'fast' },
      { engine: 'codex', prompt: 'ok', label: 'plain' },
      { engine: 'codex', service_tier: 'fast', prompt: 'fail', label: 'failed' },
    ]));
    assert.equal(await runEngineAskCommand(['--jobs', 'jobs.json', '--json'], root), 1);
    const receipt = JSON.parse(output.join('\n'));
    const saved = JSON.parse(fs.readFileSync(path.join(root, receipt.receipt_path), 'utf8'));
    assert.deepEqual(saved.answers, receipt.answers);
    assert.deepEqual(receipt.answers.map((answer) => answer.status), ['answered', 'answered', 'failed']);
    for (const answer of receipt.answers) {
      const args = JSON.parse(answer.stdout);
      if (answer.label === 'plain') {
        assert.equal(Object.hasOwn(answer, 'service_tier'), false);
        assert.ok(!args.some((arg) => arg.startsWith('service_tier=')));
      } else {
        assert.equal(answer.service_tier, 'fast');
        const tierIndex = args.indexOf('service_tier="fast"');
        assert.ok(tierIndex > 0);
        assert.equal(args[tierIndex - 1], '-c');
      }
      assert.deepEqual(Object.keys(answer).filter((key) => key.includes('tier')), answer.label === 'plain' ? [] : ['service_tier']);
    }
  } finally {
    console.log = originalLog;
    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('claude and fable ask spawn env pins USER to the OS username when a parent set a display name', async () => {
  const osUser = os.userInfo().username;
  assert.ok(osUser);
  const built = buildAskSpawnEnv({
    PATH: '/bin',
    HOME: '/Users/keshavrao',
    USER: 'keshav',
    LOGNAME: 'keshav',
    TERM: 'xterm',
  });
  assert.equal(built.USER, osUser);
  assert.equal(built.LOGNAME, osUser);
  assert.equal(built.PATH, '/bin');
  assert.equal(built.HOME, '/Users/keshavrao');
  assert.equal(built.TERM, 'xterm');
  assert.equal(built.ANTHROPIC_API_KEY, undefined);

  for (const engine of ['claude', 'fable']) {
    const invocation = buildReadOnlyEngineInvocation(engine, 'say hi');
    assert.equal(invocation.engine, engine);
    assert.match(String(invocation.bin), /claude/);
  }

  const previousUser = process.env.USER;
  const previousLogname = process.env.LOGNAME;
  process.env.USER = 'keshav';
  process.env.LOGNAME = 'keshav';
  let spawnedEnv;
  try {
    const invocation = {
      ...buildReadOnlyEngineInvocation('fable', 'say hi'),
      ...fakeReplyInvocation({ stdout: 'hi' }),
    };
    const result = await runAskProcess(invocation, {
      timeoutMs: ASK_REPLY_TIMEOUT_MS,
      spawnProcess: (bin, args, options) => {
        spawnedEnv = options.env;
        return spawn(bin, args, options);
      },
    });
    assert.equal(result.ok, true);
    assert.equal(spawnedEnv.USER, osUser);
    assert.equal(spawnedEnv.LOGNAME, osUser);
    assert.notEqual(spawnedEnv.USER, 'keshav');
    assert.equal(spawnedEnv.PATH, process.env.PATH);
    assert.equal(spawnedEnv.HOME, process.env.HOME);
    assert.equal(
      Object.prototype.hasOwnProperty.call(spawnedEnv, 'ANTHROPIC_API_KEY'),
      Object.prototype.hasOwnProperty.call(process.env, 'ANTHROPIC_API_KEY'),
    );
  } finally {
    if (previousUser === undefined) delete process.env.USER;
    else process.env.USER = previousUser;
    if (previousLogname === undefined) delete process.env.LOGNAME;
    else process.env.LOGNAME = previousLogname;
  }
});

test('Fable defaults to the real model and gets a deep-reasoning timeout', () => {
  fableDefaultsCheck();
});

test('Fable without ATRIS_CLAUDE_SPEND_OK still asks on Fable, never on another model', () => {
  const previousSpendOk = process.env.ATRIS_CLAUDE_SPEND_OK;
  delete process.env.ATRIS_CLAUDE_SPEND_OK;
  const realWrite = process.stderr.write;
  let stderr = '';
  process.stderr.write = (chunk) => { stderr += String(chunk); return true; };
  try {
    const invocation = buildReadOnlyEngineInvocation('fable', 'find the real cause');
    assert.deepEqual(invocation.args.slice(2, 4), ['--model', 'claude-fable-5-1']);
  } finally {
    process.stderr.write = realWrite;
    if (previousSpendOk !== undefined) process.env.ATRIS_CLAUDE_SPEND_OK = previousSpendOk;
  }
  assert.doesNotMatch(stderr, /needs the owner's yes/);
});

function fableDefaultsCheck() {
  const parsed = parseEngineAskArgs(['find the real cause', '--engine', 'fable']);
  assert.equal(parsed.jobs[0].model, 'claude-fable-5-1');
  assert.equal(parsed.timeoutMs, 10 * 60 * 1000);

  const overridden = parseEngineAskArgs(['find the real cause', '--engine', 'fable', '--timeout', '30']);
  assert.equal(overridden.timeoutMs, 30000);

  const invocation = buildReadOnlyEngineInvocation('fable', 'find the real cause');
  assert.deepEqual(invocation.args.slice(2, 4), ['--model', 'claude-fable-5-1']);
  assert.equal(invocation.args[invocation.args.indexOf('--permission-mode') + 1], 'plan');
  assert.ok(!invocation.args.includes('--safe-mode'));
}

test('engine claude --model "opus 5.5" hands the claude cli the id, not the display name', () => {
  for (const [engine, typed, id] of [
    ['claude', 'opus 5.5', 'claude-opus-5-5'],
    ['claude', 'fable 5.1', 'claude-fable-5-1'],
    ['haiku', 'haiku 5.5', 'claude-haiku-5-5'],
    ['fable', 'Fable 5.1', 'claude-fable-5-1'],
  ]) {
    const invocation = buildReadOnlyEngineInvocation(engine, 'a question', typed);
    assert.deepEqual(invocation.args.slice(2, 4), ['--model', id], `${engine} ${typed}`);
    assert.equal(parseEngineAskArgs(['a question', '--engine', engine, '--model', typed]).jobs[0].model, id, 'the job carries the id');
  }
  for (const same of ['claude-opus-5-5', 'opus', 'claude-sonnet-4-6[1m]']) {
    assert.deepEqual(buildReadOnlyEngineInvocation('claude', 'q', same).args.slice(2, 4), ['--model', same]);
  }
  // other engines get their own model names exactly as typed
  assert.ok(buildReadOnlyEngineInvocation('codex', 'q', 'gpt-6-astra').args.includes('gpt-6-astra'));
  assert.ok(buildReadOnlyEngineInvocation('devin', 'q', 'swe-2-max').args.includes('swe-2-max'));
});

test('agy asks run in edit mode from an empty scratch folder on carbon medium', async () => {
  // Plan mode hangs headless (a one-line ask timed out at 60s and 300s,
  // 2026-11-11) while edit mode answers in about 10s. Edit mode may only
  // touch an empty folder made for this one ask, never the repo.
  const invocation = buildReadOnlyEngineInvocation('agy', 'what is 2+2?');
  const mode = invocation.args[invocation.args.indexOf('--mode') + 1];
  assert.equal(mode, 'accept-edits');
  assert.ok(!invocation.args.includes('plan'), 'plan mode hangs headless');
  assert.ok(invocation.args.includes('--sandbox'));
  assert.equal(invocation.args[invocation.args.indexOf('--model') + 1], 'gemini-4-carbon-medium');
  assert.equal(invocation.scratchCwd, true);
  const askRoot = tempRoot();
  try {
    const [job] = parseEngineAskArgs(['what is 2+2?', '--engine', 'agy'], { root: askRoot }).jobs;
    assert.equal(job.model, 'gemini-4-carbon-medium', 'the receipt names the model that answered');
  } finally {
    fs.rmSync(askRoot, { recursive: true, force: true });
  }
  assert.equal(
    buildReadOnlyEngineInvocation('agy', 'q', 'gemini-4-carbon-high').args[invocation.args.indexOf('--model') + 1],
    'gemini-4-carbon-high',
    'a named model still wins',
  );

  const repo = path.resolve(__dirname, '..');
  let seen;
  const result = await runAskProcess(
    { ...invocation, bin: process.execPath, args: ['-e', 'console.log("4")'] },
    {
      cwd: repo,
      timeoutMs: ASK_REPLY_TIMEOUT_MS,
      spawnProcess: (bin, args, options) => {
        seen = { cwd: options.cwd, existed: fs.existsSync(options.cwd), entries: fs.readdirSync(options.cwd) };
        return spawn(bin, args, options);
      },
    },
  );
  assert.equal(result.ok, true);
  assert.notEqual(path.resolve(seen.cwd), repo, 'agy must never run from the repo');
  assert.ok(!path.resolve(seen.cwd).startsWith(`${repo}${path.sep}`));
  assert.equal(seen.existed, true);
  assert.deepEqual(seen.entries, [], 'the scratch folder starts empty');
  assert.equal(fs.existsSync(seen.cwd), false, 'the scratch folder is removed after the ask');
});

test('explicit long agy asks receive the same deadline and classify its native timeout', async () => {
  const parsed = parseEngineAskArgs(['audit 21 review items', '--engine', 'agy', '--timeout', '1800']);
  assert.equal(parsed.timeoutMs, 30 * 60 * 1000);

  const invocation = buildReadOnlyEngineInvocation('agy', 'audit 21 review items', '', {
    timeoutMs: parsed.timeoutMs,
  });
  assert.equal(invocation.args[invocation.args.indexOf('--print-timeout') + 1], '1800s');

  const [answer] = await runEngineAskJobs(parsed.jobs, {
    timeoutMs: parsed.timeoutMs,
    executeAskJob: async (_job, context) => {
      assert.equal(context.timeoutMs, parsed.timeoutMs);
      return {
        ok: false,
        reason: 'exit_1',
        exit_code: 1,
        signal: null,
        timed_out: false,
        cancelled: false,
        stdout: '',
        stderr: 'timeout waiting for response',
        output_truncated: false,
        duration_ms: 5,
      };
    },
  });
  assert.equal(answer.reason, 'timeout');
  assert.equal(answer.timed_out, true);
});

test('ask limits cap total cost, concurrency, and timeout before any engine starts', () => {
  const tooMany = [];
  for (let index = 0; index < MAX_ASK_JOBS + 1; index += 1) tooMany.push('--engine', 'codex');
  assert.throws(() => parseEngineAskArgs(['question', ...tooMany]), /at most 8 jobs/);
  assert.throws(
    () => parseEngineAskArgs(['question', '--engine', 'codex', '--concurrency', String(MAX_ASK_CONCURRENCY + 1)]),
    /--concurrency must be an integer/
  );
  assert.throws(
    () => parseEngineAskArgs(['question', '--engine', 'codex', '--timeout', '3601']),
    /--timeout must be an integer/
  );
  assert.throws(
    () => parseEngineAskArgs(['x'.repeat(MAX_ASK_PROMPT_BYTES + 1), '--engine', 'codex']),
    /prompt must be 16384 bytes or fewer/
  );
  assert.throws(
    () => parseEngineAskArgs(['x'.repeat(MAX_ASK_PROMPT_BYTES), ...Array.from({ length: 5 }, () => ['--engine', 'codex']).flat()]),
    /at most 65536 prompt bytes per run/
  );
});

test('model-capable engines receive exact model flags without weakening read-only mode', () => {
  const codex = buildReadOnlyEngineInvocation('codex', 'inspect the router', 'gpt-5.6');
  assert.deepEqual(codex.args.slice(1, 3), ['-m', 'gpt-5.6']);
  assert.deepEqual(codex.args.slice(3, 6), ['--sandbox', 'read-only', '--ephemeral']);
  // Asks run from scratch folders too, which are often not git repositories.
  assert.ok(codex.args.includes('--skip-git-repo-check'));

  const cursor = buildReadOnlyEngineInvocation('cursor', 'inspect the router', 'kimi-k2.5');
  assert.ok(cursor.args.includes('ask'));
  assert.ok(cursor.args.includes('enabled'));
  assert.deepEqual(cursor.args.slice(1, 3), ['--model', 'kimi-k2.5']);
  assert.equal(cursor.cwd, os.homedir(), 'cursor asks launch from home to skip its per-directory startup tax');
  assert.equal(buildReadOnlyEngineInvocation('grok', 'inspect the router').cwd, undefined, 'other engines keep the workspace cwd');

  const claude = buildReadOnlyEngineInvocation('claude', 'inspect the router', 'opus');
  assert.ok(claude.args.includes('plan'));
  assert.deepEqual(claude.args.slice(2, 4), ['--model', 'opus']);
  assert.match(claude.args.join(' '), /Read,Glob,Grep,WebSearch,WebFetch/);
  assert.doesNotMatch(claude.args.join(' '), /(?:Bash|Edit)/);

  const haiku = buildReadOnlyEngineInvocation('haiku', 'inspect the router', 'opus');
  assert.deepEqual(haiku.args.slice(2, 4), ['--model', 'opus']);

  const devin = buildReadOnlyEngineInvocation('devin', 'inspect the router', 'swe-1.7');
  assert.ok(devin.args.includes('auto'));
  assert.deepEqual(devin.args.slice(2, 4), ['--model', 'swe-1.7']);
  assert.doesNotMatch(devin.args.join(' '), /(?:dangerous|accept-edits)/);

  const agy = buildReadOnlyEngineInvocation('agy', 'inspect the router', 'gemini-3.1-pro-high');
  // Edit mode, sandboxed, from an empty scratch folder; never plan mode (it
  // hangs headless) and never skip-permissions (edit mode would then approve
  // writes outside the scratch folder too).
  assert.deepEqual(agy.args.slice(0, 3), ['--mode', 'accept-edits', '--sandbox']);
  assert.equal(agy.args[agy.args.indexOf('--print-timeout') + 1], '120s');
  assert.deepEqual(agy.args.slice(5, 7), ['--model', 'gemini-3.1-pro-high']);
  assert.doesNotMatch(agy.args.join(' '), /dangerously-skip-permissions/);
  assert.equal(agy.scratchCwd, true);

  const grok = buildReadOnlyEngineInvocation('grok', 'inspect the router', 'grok-composer-2.5-fast');
  assert.deepEqual(grok.args.slice(4, 6), ['--sandbox', 'read-only']);
  assert.deepEqual(grok.args.slice(6, 8), ['--model', 'grok-composer-2.5-fast']);

  const opencode = buildReadOnlyEngineInvocation('opencode', 'inspect the router', 'opencode/big-pickle');
  assert.deepEqual(opencode.args.slice(0, 3), ['run', '--agent', 'plan'], 'OpenCode must enter headless run mode; otherwise the prompt is interpreted as a project path');
  assert.deepEqual(opencode.args.slice(3, 5), ['-m', 'opencode/big-pickle']);

  for (const engine of ['atris-fast', 'mercury', 'claude', 'codex', 'cursor', 'fable', 'composer', 'haiku', 'devin', 'grok', 'agy', 'opencode']) {
    const invocation = buildReadOnlyEngineInvocation(engine, 'read only');
    assert.doesNotMatch(invocation.args.join(' '), /(?:^|\s)--worktree(?:\s|$)/);
    assert.match(invocation.args.join(' '), /Do not modify files/);
  }
});

test('an unsupported requested model fails its job honestly without spawning an engine', async () => {
  const [answer] = await runEngineAskJobs([
    { engine: 'atris-fast', model: 'opus', prompt: 'inspect the router', label: 'atris-fast' },
  ]);
  assert.equal(answer.ok, false);
  assert.equal(answer.reason, 'model_not_supported');
  assert.match(answer.stderr, /atris-fast does not support model selection/);
});

test('fake engine commands run in parallel up to the cap and preserve every answer', async () => {
  let active = 0;
  let peak = 0;
  const jobs = [
    { engine: 'codex', prompt: 'one', label: 'one' },
    { engine: 'cursor', prompt: 'two', label: 'two' },
    { engine: 'claude', prompt: 'three', label: 'three' },
    { engine: 'agy', prompt: 'four', label: 'four' },
  ];
  const answers = await runEngineAskJobs(jobs, {
    concurrency: 2,
    executeAskJob: async (job) => {
      active += 1;
      peak = Math.max(peak, active);
      const result = await runAskProcess(fakeReplyInvocation({
        stdout: job.label === 'two' ? '' : `${job.label} answer`,
        stderr: job.label === 'two' ? 'engine failed' : '',
        delayMs: 40,
        exitCode: job.label === 'two' ? 7 : 0,
      }), { timeoutMs: ASK_REPLY_TIMEOUT_MS });
      active -= 1;
      return result;
    },
  });
  assert.equal(peak, 2);
  assert.deepEqual(answers.map((answer) => answer.label), ['one', 'two', 'three', 'four']);
  assert.equal(answers[0].stdout.trim(), 'one answer');
  assert.equal(answers[1].reason, 'exit_7');
  assert.equal(answers[3].stdout.trim(), 'four answer');
});

test('timeout kills only the process group launched for that ask', async () => {
  if (process.platform === 'win32') return;
  const unrelated = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
    detached: true,
    stdio: 'ignore',
  });
  unrelated.unref();
  const childScript = [
    "const { spawn } = require('node:child_process');",
    "const grandchildCode = 'process.on(\\'SIGTERM\\', () => {}); setInterval(() => {}, 1000)';",
    "const child = spawn(process.execPath, ['-e', grandchildCode], { stdio: 'ignore' });",
    "process.stdout.write(String(child.pid) + '\\n');",
    "process.on('SIGTERM', () => process.exit(0));",
    'setInterval(() => {}, 1000);',
  ].join('\n');

  try {
    const result = await runAskProcess({
      bin: process.execPath,
      args: ['-e', childScript],
    }, { timeoutMs: ASK_CHILD_BOOT_MS });
    assert.equal(result.reason, 'timeout');
    assert.equal(result.timed_out, true);
    // an empty stdout means node never booted before the deadline; Number('') is 0,
    // and kill(0, 0) probes our own group, so a 0 pid would look alive forever.
    const launchedGrandchild = Number(result.stdout.trim());
    assert.ok(Number.isInteger(launchedGrandchild) && launchedGrandchild > 0,
      `the child must report its grandchild pid before the timeout, got ${JSON.stringify(result.stdout)}`);
    await waitUntil(() => !processIsAlive(launchedGrandchild), 5000)
      .catch(() => assert.fail('the ask process tree must be gone'));
    assert.equal(processIsAlive(unrelated.pid), true, 'an unrelated process must stay alive');
  } finally {
    try { process.kill(-unrelated.pid, 'SIGKILL'); } catch {}
  }
});

test('silent fake engines fail or time out honestly and leave no process behind', async () => {
  const empty = await runAskProcess(fakeReplyInvocation(), { timeoutMs: ASK_REPLY_TIMEOUT_MS });
  assert.equal(empty.ok, false);
  assert.equal(empty.reason, 'no_output');
  assert.equal(empty.exit_code, 0);

  if (process.platform === 'win32') return;
  const root = tempRoot();
  const pidFile = path.join(root, 'silent.pid');
  const silentScript = [
    "const fs = require('node:fs');",
    `fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));`,
    "process.on('SIGTERM', () => {});",
    'setInterval(() => {}, 1000);',
  ].join('\n');
  try {
    const timedOut = await runAskProcess({
      bin: process.execPath,
      args: ['-e', silentScript],
    }, { cwd: root, timeoutMs: ASK_CHILD_BOOT_MS });
    assert.equal(timedOut.ok, false);
    assert.equal(timedOut.reason, 'timeout');
    assert.equal(timedOut.stdout, '');
    assert.equal(timedOut.stderr, '');
    await waitUntil(() => fs.existsSync(pidFile), ASK_CHILD_BOOT_MS)
      .catch(() => assert.fail('silent engine must write its pid before timeout'));
    // an empty file reads as pid 0, and kill(0, 0) probes our own group.
    const pidText = fs.readFileSync(pidFile, 'utf8');
    const pid = Number(pidText.trim());
    assert.ok(Number.isInteger(pid) && pid > 0,
      `silent engine must write a real pid before timeout, got ${JSON.stringify(pidText)}`);
    await waitUntil(() => !processIsAlive(pid), ASK_CHILD_BOOT_MS)
      .catch(() => assert.fail('the silent engine must be gone after its timeout'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('command prints labeled statuses and writes its receipt plus engine health', async () => {
  const root = tempRoot();
  const output = [];
  const originalLog = console.log;
  console.log = (line = '') => output.push(String(line));
  try {
    setEngineHealth('cursor', 'ready', root);
    const code = await runEngineAskCommand([
      'one question',
      '--engine', 'codex',
      '--engine', 'cursor',
      '--engine', 'claude',
      '--model', 'gpt-5.6',
      '--concurrency', '2',
    ], root, {
      now: () => new Date('2026-08-12T05:30:00.000Z'),
      executeAskJob: async (job) => {
        if (job.engine === 'codex') {
          return runAskProcess(fakeReplyInvocation({ stdout: 'codex answer' }), { cwd: root, timeoutMs: ASK_REPLY_TIMEOUT_MS });
        }
        if (job.engine === 'cursor') {
          return runAskProcess(fakeReplyInvocation(), { cwd: root, timeoutMs: ASK_REPLY_TIMEOUT_MS });
        }
        return runAskProcess(fakeReplyInvocation({ hang: true }), { cwd: root, timeoutMs: 40 });
      },
    });
    assert.equal(code, 1);
    const printed = output.join('\n');
    assert.match(printed, /codex \(codex\)\ncodex answer/);
    assert.match(printed, /cursor \(cursor\)\nfailed: no output/);
    assert.match(printed, /claude \(claude\)\nfailed: timed out/);
    assert.match(printed, /codex \(codex\): answered/);
    assert.match(printed, /cursor \(cursor\): failed/);
    assert.match(printed, /claude \(claude\): timed out/);
    assert.match(printed, /engine ask started: atris\/runs\/engine-ask-/);
    assert.match(printed, /watch: atris engine watch engine-ask-/);
    const runsDir = path.join(root, 'atris', 'runs');
    const receiptFiles = fs.readdirSync(runsDir).filter((file) => file.startsWith('engine-ask-') && file.endsWith('.json'));
    assert.equal(receiptFiles.length, 1);
    const receipt = JSON.parse(fs.readFileSync(path.join(runsDir, receiptFiles[0]), 'utf8'));
    assert.equal(receipt.read_only, true);
    assert.deepEqual(receipt.summary, { answered: 1, failed: 1, timed_out: 1, cancelled: 0 });
    assert.equal(receipt.status, 'timed_out');
    assert.match(receipt.live_log, /^atris\/runs\/engine-ask-.+[.]live[.]log$/);
    assert.equal(fs.existsSync(path.join(root, receipt.live_log)), true);
    assert.equal(Number.isInteger(receipt.pid), true);
    assert.equal(Number.isInteger(receipt.pgid), true);
    assert.deepEqual(receipt.answers.map((answer) => answer.model), ['gpt-5.6', 'gpt-5.6', 'gpt-5.6']);
    assert.deepEqual(receipt.answers.map((answer) => answer.status), ['answered', 'failed', 'timed out']);
    assert.deepEqual(fs.readdirSync(root).sort(), ['.atris', 'atris']);
    assert.equal(fs.existsSync(path.join(root, '.git')), false);
    const registry = readEngineRegistry(root, { persist: false });
    assert.equal(registry.engines.find((engine) => engine.id === 'codex').health.status, 'ready');
    // A silent failure is a real task failure: health stays untouched instead
    // of benching the engine.
    assert.equal(registry.engines.find((engine) => engine.id === 'cursor').health.status, 'ready');
    // A timeout is a stall, so the 'error' marker lands and the engine sits
    // out the bench window instead of dropping from routing for good.
    assert.equal(registry.engines.find((engine) => engine.id === 'claude').health.status, 'error');
  } finally {
    console.log = originalLog;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('engine ask benches an expired subscription and a later answer restores ready', async () => {
  const root = tempRoot();
  const originalLog = console.log;
  console.log = () => {};
  try {
    const failed = await runEngineAskCommand(['check access', '--engine', 'codex'], root, {
      executeAskJob: async () => ({
        ok: false,
        reason: 'exit_1',
        exit_code: 1,
        signal: null,
        timed_out: false,
        cancelled: false,
        stdout: '',
        stderr: 'Not authenticated. Your subscription has expired. Please log in.',
        output_truncated: false,
        duration_ms: 1,
      }),
    });
    assert.equal(failed, 1);
    setEngineHealth('cursor', 'ready', root);
    let registry = readEngineRegistry(root, { persist: false });
    assert.equal(registry.engines.find((engine) => engine.id === 'codex').health.status, 'credit_out');
    assert.ok(!resolveEngineForRoleRanked('executor', root).ranked.some((engine) => engine.id === 'codex'));

    const recovered = await runEngineAskCommand(['check access', '--engine', 'codex'], root, {
      executeAskJob: async () => ({
        ok: true,
        reason: 'ok',
        exit_code: 0,
        signal: null,
        timed_out: false,
        cancelled: false,
        stdout: 'access restored',
        stderr: '',
        output_truncated: false,
        duration_ms: 1,
      }),
    });
    assert.equal(recovered, 0);
    registry = readEngineRegistry(root, { persist: false });
    assert.equal(registry.engines.find((engine) => engine.id === 'codex').health.status, 'ready');
  } finally {
    console.log = originalLog;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('chunked engine output reaches the receipt live log before process exit', async () => {
  const root = tempRoot();
  const engineScript = [
    "process.stdout.write('first live chunk\\n');",
    "setTimeout(() => process.stderr.write('second live chunk\\n'), 350);",
    'setTimeout(() => process.exit(0), 700);',
  ].join('\n');
  const originalLog = console.log;
  console.log = () => {};
  let settled = false;
  const runningCommand = runEngineAskCommand(['watch me', '--engine', 'codex'], root, {
    executeAskJob: (_job, context) => runAskProcess({
      bin: process.execPath,
      args: ['-e', engineScript],
    }, {
      cwd: root,
      timeoutMs: ASK_REPLY_TIMEOUT_MS,
      signal: context.signal,
      onOutputChunk: context.onOutputChunk,
    }),
  }).finally(() => { settled = true; });
  try {
    const runsDir = path.join(root, 'atris', 'runs');
    await waitUntil(() => {
      if (!fs.existsSync(runsDir)) return false;
      const file = fs.readdirSync(runsDir).find((name) => name.endsWith('.json'));
      if (!file) return false;
      const receipt = JSON.parse(fs.readFileSync(path.join(runsDir, file), 'utf8'));
      return Boolean(receipt.live_log && fs.existsSync(path.join(root, receipt.live_log)));
    });
    const receiptFile = fs.readdirSync(runsDir).find((name) => name.endsWith('.json'));
    const receiptPath = path.join(runsDir, receiptFile);
    const running = JSON.parse(fs.readFileSync(receiptPath, 'utf8'));
    assert.match(running.live_log, /^atris\/runs\/engine-ask-.+[.]live[.]log$/);
    const liveLogPath = path.join(root, running.live_log);
    await waitUntil(() => fs.readFileSync(liveLogPath, 'utf8').includes('first live chunk'));
    assert.equal(settled, false, 'the dispatch must still be running when its first chunk is readable');
    assert.equal(await runningCommand, 0);
    assert.match(fs.readFileSync(liveLogPath, 'utf8'), /first live chunk[\s\S]*second live chunk/);
    const completed = JSON.parse(fs.readFileSync(receiptPath, 'utf8'));
    assert.equal(completed.status, 'completed');
    assert.equal(completed.live_log, running.live_log);
  } finally {
    console.log = originalLog;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('killing an ask mid-run leaves a running receipt with its pid and pgid', async () => {
  if (process.platform === 'win32') return;
  const root = tempRoot();
  const runner = path.join(root, 'kill-mid-ask.js');
  const engineAskModule = path.join(__dirname, '..', 'lib', 'engine-ask.js');
  fs.writeFileSync(runner, [
    `'use strict';`,
    `const { runEngineAskCommand } = require(${JSON.stringify(engineAskModule)});`,
    `runEngineAskCommand(['wait', '--engine', 'codex'], ${JSON.stringify(root)}, {`,
    `  executeAskJob: () => new Promise(() => setInterval(() => {}, 1000)),`,
    `}).catch(() => {});`,
    '',
  ].join('\n'));
  const child = spawn(process.execPath, [runner], { cwd: root, detached: true, stdio: 'ignore' });
  try {
    const runsDir = path.join(root, 'atris', 'runs');
    await waitUntil(() => fs.existsSync(runsDir) && fs.readdirSync(runsDir).some((file) => file.startsWith('engine-ask-') && file.endsWith('.json')));
    const receiptFile = fs.readdirSync(runsDir).find((file) => file.startsWith('engine-ask-') && file.endsWith('.json'));
    const receiptPath = path.join(runsDir, receiptFile);
    const running = JSON.parse(fs.readFileSync(receiptPath, 'utf8'));
    assert.equal(running.status, 'running');
    assert.equal(running.pid, child.pid);
    assert.equal(running.pgid, child.pid);
    assert.equal(running.engine, 'codex');
    assert.match(running.started_at, /^\d{4}-\d{2}-\d{2}T/);

    const closed = new Promise((resolve) => child.once('close', resolve));
    process.kill(-child.pid, 'SIGKILL');
    await closed;
    const stranded = JSON.parse(fs.readFileSync(receiptPath, 'utf8'));
    assert.equal(stranded.status, 'running');
    assert.equal(processIsAlive(stranded.pid), false);
  } finally {
    try { process.kill(-child.pid, 'SIGKILL'); } catch {}
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('aborting an ask finalizes its receipt as cancelled', async () => {
  const root = tempRoot();
  const abort = new AbortController();
  try {
    const running = runEngineAskCommand(['wait', '--engine', 'codex'], root, {
      abortController: abort,
      executeAskJob: (_job, context) => runAskProcess(fakeReplyInvocation({ hang: true }), {
        cwd: root,
        timeoutMs: 5000,
        signal: context.signal,
      }),
    });
    await wait(30);
    abort.abort();
    assert.equal(await running, 1);
    const runsDir = path.join(root, 'atris', 'runs');
    const receiptFile = fs.readdirSync(runsDir).find((file) => file.startsWith('engine-ask-') && file.endsWith('.json'));
    const receipt = JSON.parse(fs.readFileSync(path.join(runsDir, receiptFile), 'utf8'));
    assert.equal(receipt.status, 'cancelled');
    assert.equal(receipt.summary.cancelled, 1);
    assert.match(receipt.finished_at, /^\d{4}-\d{2}-\d{2}T/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('engine command routes ask help without entering the build dispatcher', async () => {
  const output = [];
  const originalLog = console.log;
  console.log = (line = '') => output.push(String(line));
  try {
    const code = await engineCommand(['ask', '--help']);
    assert.equal(code, 0);
    assert.match(output.join('\n'), /atris engine ask "<question>"/);
    assert.match(output.join('\n'), /1-3600/);
    assert.match(output.join('\n'), /agy receives the same print deadline/);
    assert.match(output.join('\n'), /atris engine watch latest/);
    assert.match(output.join('\n'), /codex job may also set "service_tier": "fast"/);
    assert.match(output.join('\n'), /requested tier only; the provider tier is not confirmed/);

    output.length = 0;
    const generalCode = await engineCommand(['--help']);
    assert.equal(generalCode, 0);
    assert.match(output.join('\n'), /quick asks default to 120 seconds/);
    assert.match(output.join('\n'), /explicit jobs allow up to 3600/);
  } finally {
    console.log = originalLog;
  }
});

test('engine name with model and trailing text routes through ask without changing the default', async () => {
  const root = tempRoot();
  const jobs = [];
  const output = [];
  const originalLog = console.log;
  console.log = (line = '') => output.push(String(line));
  try {
    const code = await engineCommand(['fable', '--model', 'opus', 'explain', 'the failure', 'today'], {
      root,
      engineAsk: {
        executeAskJob: async (job) => {
          jobs.push(job);
          return {
            ok: true,
            reason: 'answered',
            exit_code: 0,
            signal: null,
            timed_out: false,
            cancelled: false,
            stdout: 'answer',
            stderr: '',
            output_truncated: false,
            duration_ms: 1,
          };
        },
      },
    });
    assert.equal(code, 0);
    assert.deepEqual(jobs.map(({ engine, model, prompt }) => ({ engine, model, prompt })), [
      { engine: 'fable', model: 'opus', prompt: 'explain the failure today' },
    ]);
    assert.equal(fs.existsSync(path.join(root, '.atris', 'engine.json')), false);
    assert.match(output.join('\n'), /fable \(fable\)\nanswer/);
  } finally {
    console.log = originalLog;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('unsupported shorthand model fails before ask and names known-good examples', async () => {
  const root = tempRoot();
  const errors = [];
  let askCalled = false;
  const originalError = console.error;
  console.error = (line = '') => errors.push(String(line));
  try {
    const code = await engineCommand(['atris-fast', '--model', 'opus', 'inspect', 'the router'], {
      root,
      engineAsk: {
        executeAskJob: async () => {
          askCalled = true;
          throw new Error('ask should not start');
        },
      },
    });
    assert.equal(code, 2);
    assert.equal(askCalled, false);
    assert.match(errors.join('\n'), /atris-fast does not support model selection/);
    assert.match(errors.join('\n'), /known-good atris-fast examples: atris fast/);
  } finally {
    console.error = originalError;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('mercury engine ask launches the test model through ax', () => {
  const invocation = buildReadOnlyEngineInvocation('mercury', 'hello');
  assert.equal(invocation.bin, 'ax');
  assert.deepEqual(invocation.args.slice(0, 3), ['--mercury', '--cloud', '--print']);
  assert.match(invocation.args[3], /hello/);
});

test('an effort the job or --effort names is honored, checked and wins over the roster', () => {
  const { normalizeAskJob } = require('../lib/engine-ask');
  const root = tempRoot();
  try {
    fs.writeFileSync(path.join(root, 'jobs.json'), JSON.stringify([
      { engine: 'claude', model: 'haiku', effort: 'LOW', prompt: 'one' },
      { engine: 'codex', prompt: 'two' },
      { engine: 'claude', prompt: 'three', effort: 'max' },
    ]));
    const filed = parseEngineAskArgs(['--jobs', 'jobs.json', '--effort', 'high'], { root });
    assert.deepEqual(filed.jobs.map((job) => job.effort), ['low', 'high', 'max']);
    const [haiku] = filed.jobs;
    const args = buildReadOnlyEngineInvocation(haiku.engine, haiku.prompt, haiku.model, { effort: haiku.effort }).args;
    assert.equal(args[args.indexOf('--effort') + 1], 'low', 'a named model keeps the explicit effort');

    const flagged = parseEngineAskArgs(['q', '--engine', 'claude', '--model', 'claude-haiku-5-5', '--effort=low'], { root });
    assert.equal(flagged.jobs[0].effort, 'low');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }

  const roster = () => ({ roster_model: 'claude-sonnet-4-6', roster_effort: 'high' });
  assert.equal(normalizeAskJob({ engine: 'claude', prompt: 'q' }, 0, roster).effort, 'high', 'no explicit effort: the roster decides as before');
  assert.equal(normalizeAskJob({ engine: 'claude', prompt: 'q', effort: 'low' }, 0, roster).effort, 'low');
  assert.equal(normalizeAskJob({ engine: 'claude', prompt: 'q' }, 0, roster, { effort: 'medium' }).effort, 'medium');
  assert.equal(normalizeAskJob({ engine: 'claude', model: 'opus', prompt: 'q' }, 0, roster).effort, undefined, 'a named model alone still drops the roster effort');

  assert.throws(() => parseEngineAskArgs(['q', '--engine', 'claude', '--effort', 'huge']),
    /^Error: --effort "huge" is not one claude takes: low, medium, high, xhigh, max$/);
  assert.throws(() => normalizeAskJob({ engine: 'codex', prompt: 'q', effort: 'max' }, 1),
    /job 2 effort "max" is not one codex takes: low, medium, high, xhigh/);
  assert.throws(() => parseEngineAskArgs(['q', '--engine', 'claude', '--engine', 'cursor', '--effort', 'low']),
    /--effort "low" cannot be used: cursor takes no effort setting/);
  assert.throws(() => parseEngineAskArgs(['q', '--engine', 'claude', '--effort']), /--effort needs a level/);
});

test('claude asks start light with json out unless full context is asked for; other engines are untouched', () => {
  const light = parseEngineAskArgs(['q', '--engine', 'claude', '--engine', 'codex']).jobs;
  assert.equal(light[0].context, 'light');
  assert.equal(light[1].context, undefined);
  const claude = buildReadOnlyEngineInvocation('claude', 'q', '', { context: 'light' });
  assert.ok(claude.args.includes('--safe-mode'));
  assert.deepEqual(claude.args.slice(-2), ['--output-format', 'json']);
  assert.equal(claude.jsonResult, true);
  assert.deepEqual(claude.spendCheck, { model: claude.args[claude.args.indexOf('--model') + 1] });
  assert.ok(!claude.args.includes('--bare'));

  const full = buildReadOnlyEngineInvocation('claude', 'q', '', { context: 'full' });
  assert.ok(!full.args.includes('--safe-mode'));
  assert.deepEqual(full.args.slice(-2), ['--output-format', 'json']);
  assert.equal(full.spendCheck, undefined, 'a full start runs the hook itself');

  assert.equal(parseEngineAskArgs(['q', '--engine', 'fable', '--full-context']).jobs[0].context, 'full');
  const root = tempRoot();
  try {
    fs.writeFileSync(path.join(root, 'jobs.json'), JSON.stringify([
      { engine: 'haiku', prompt: 'a', full_context: true },
      { engine: 'haiku', prompt: 'b' },
      { engine: 'haiku', prompt: 'c', full_context: false },
    ]));
    assert.deepEqual(parseEngineAskArgs(['--jobs', 'jobs.json'], { root }).jobs.map((job) => job.context), ['full', 'light', 'light']);
    assert.deepEqual(parseEngineAskArgs(['--jobs', 'jobs.json', '--full-context'], { root }).jobs.map((job) => job.context), ['full', 'full', 'light']);
    fs.writeFileSync(path.join(root, 'bad.json'), JSON.stringify([{ engine: 'claude', prompt: 'a', full_context: 'yes' }]));
    assert.throws(() => parseEngineAskArgs(['--jobs', 'bad.json'], { root }), /job 1 full_context must be true or false/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }

  const codex = buildReadOnlyEngineInvocation('codex', 'q', '', { context: 'light' });
  assert.deepEqual(codex.args, buildReadOnlyEngineInvocation('codex', 'q').args);
  assert.equal(codex.jsonResult, undefined);
  assert.equal(codex.spendCheck, undefined);
});

test('a light claude start asks the spend guard first only where its hook is installed', async () => {
  const { installGuard } = require('../lib/claude-spend-guard');
  // Scratch homes only: the hook, the account file and the keys all come
  // from here, never from this machine.
  const bare = tempRoot();
  const guarded = tempRoot();
  const envFor = (home, extra = {}) => ({ PATH: process.env.PATH, HOME: home, CLAUDE_CONFIG_DIR: path.join(home, '.claude'), ...extra });
  const ask = async (home, model, extra) => {
    let spawned = false;
    const result = await runAskProcess({
      ...fakeReplyInvocation({ stdout: `${model} answer` }),
      spendCheck: { model },
    }, {
      timeoutMs: ASK_REPLY_TIMEOUT_MS,
      env: envFor(home, extra),
      spawnProcess: (...args) => { spawned = true; return spawn(...args); },
    });
    return { result, spawned };
  };
  try {
    assert.equal(installGuard({ env: envFor(guarded) }).installed, true);

    const stopped = await ask(guarded, 'claude-haiku-5-5', { ANTHROPIC_API_KEY: 'sk-test' });
    assert.equal(stopped.spawned, false, 'hook installed plus a pay-per-use key: no launch');
    assert.equal(stopped.result.ok, false);
    assert.equal(stopped.result.reason, 'spend_stopped');
    assert.match(stopped.result.stderr, /claude spend guard: this unattended Claude run carries a pay-per-use key/);

    const paid = await ask(guarded, 'claude-opus-5-5', { ANTHROPIC_BASE_URL: 'https://gateway.example' });
    assert.equal(paid.spawned, false, 'hook installed: a paid model on a metered route with no yes stops the same way the hook would');
    assert.match(paid.result.stderr, /claude-opus-5-5 would bill per token here \(ANTHROPIC_BASE_URL\)/);

    const plan = await ask(guarded, 'claude-opus-5-5');
    assert.equal(plan.spawned, true, 'hook installed: the same model on the plan login launches');
    assert.equal(plan.result.ok, true);

    const free = await ask(guarded, 'claude-haiku-5-5');
    assert.equal(free.spawned, true);
    assert.equal(free.result.ok, true);
    assert.equal(free.result.stdout.trim(), 'claude-haiku-5-5 answer');

    for (const extra of [{}, { ANTHROPIC_API_KEY: 'sk-test' }]) {
      const plain = await ask(bare, 'claude-opus-5-5', extra);
      assert.equal(plain.spawned, true, 'no hook installed: the ask launches as it always did');
      assert.equal(plain.result.ok, true);
    }
  } finally {
    fs.rmSync(bare, { recursive: true, force: true });
    fs.rmSync(guarded, { recursive: true, force: true });
  }
});

const CLAUDE_JSON = JSON.stringify({
  type: 'result',
  subtype: 'success',
  is_error: false,
  duration_ms: 3900,
  duration_api_ms: 3123,
  num_turns: 2,
  result: 'atris',
  total_cost_usd: 0.0123,
  usage: { input_tokens: 57, cache_creation_input_tokens: 1000, cache_read_input_tokens: 38000, output_tokens: 12 },
  modelUsage: {
    'claude-haiku-5-5': { inputTokens: 57, outputTokens: 12, costUSD: 0.01 },
    'claude-tiny': { inputTokens: 5, outputTokens: 1, costUSD: 0.001 },
  },
});

test('a json claude answer shows only its text and carries tokens, api time and the model that ran', async () => {
  const answer = await runAskProcess({ ...fakeReplyInvocation({ stdout: CLAUDE_JSON }), jsonResult: true }, { timeoutMs: ASK_REPLY_TIMEOUT_MS });
  assert.equal(answer.ok, true);
  assert.equal(answer.stdout, 'atris');
  assert.equal(answer.tokens_in, 39057);
  assert.equal(answer.tokens_out, 12);
  assert.equal(answer.api_ms, 3123);
  assert.equal(answer.model_ran, 'claude-haiku-5-5');

  const plain = await runAskProcess({ ...fakeReplyInvocation({ stdout: 'just text' }), jsonResult: true }, { timeoutMs: ASK_REPLY_TIMEOUT_MS });
  assert.equal(plain.ok, true);
  assert.equal(plain.stdout.trim(), 'just text');
  assert.equal(plain.tokens_in, undefined);

  const errored = await runAskProcess({
    ...fakeReplyInvocation({ stdout: JSON.stringify({ type: 'result', is_error: true, result: 'Not logged in' }) }),
    jsonResult: true,
  }, { timeoutMs: ASK_REPLY_TIMEOUT_MS });
  assert.equal(errored.ok, false);
  assert.equal(errored.reason, 'engine_error');
  assert.equal(errored.stderr, 'Not logged in');
});

test('the ask receipt and run line keep usage while a swapped model is named in one line', async () => {
  const { readRosterRuns } = require('../lib/roster-runs');
  const root = tempRoot();
  const output = [];
  const originalLog = console.log;
  console.log = (line = '') => output.push(String(line));
  try {
    const code = await runEngineAskCommand(['q', '--engine', 'claude', '--model', 'claude-opus-5-5', '--effort', 'low'], root, {
      executeAskJob: () => runAskProcess({ ...fakeReplyInvocation({ stdout: CLAUDE_JSON }), jsonResult: true }, { cwd: root, timeoutMs: ASK_REPLY_TIMEOUT_MS }),
    });
    assert.equal(code, 0);
    const printed = output.join('\n');
    assert.match(printed, /claude \(claude\)\natris\nused: 39,057 tokens in, 12 out, 3\.1s api time, effort low, ran claude-haiku-5-5\nnote: asked for claude-opus-5-5 but claude-haiku-5-5 ran/);
    const runsDir = path.join(root, 'atris', 'runs');
    const receiptFile = fs.readdirSync(runsDir).find((file) => file.startsWith('engine-ask-') && file.endsWith('.json'));
    const [answer] = JSON.parse(fs.readFileSync(path.join(runsDir, receiptFile), 'utf8')).answers;
    assert.equal(answer.stdout, 'atris');
    assert.equal(answer.model, 'claude-opus-5-5');
    assert.equal(answer.model_ran, 'claude-haiku-5-5');
    assert.equal(answer.effort, 'low');
    assert.equal(answer.context, 'light');
    assert.deepEqual([answer.tokens_in, answer.tokens_out, answer.api_ms], [39057, 12, 3123]);
    const [run] = readRosterRuns(root).filter((row) => row.job === 'ask');
    assert.equal(run.tokens, 39069);
    assert.equal(run.effort, 'low');

    output.length = 0;
    await runEngineAskCommand(['q', '--engine', 'haiku', '--model', 'haiku'], root, {
      executeAskJob: () => runAskProcess({ ...fakeReplyInvocation({ stdout: CLAUDE_JSON }), jsonResult: true }, { cwd: root, timeoutMs: ASK_REPLY_TIMEOUT_MS }),
    });
    assert.doesNotMatch(output.join('\n'), /note: asked for/, 'an alias matches the id it names');
  } finally {
    console.log = originalLog;
    fs.rmSync(root, { recursive: true, force: true });
  }
});
