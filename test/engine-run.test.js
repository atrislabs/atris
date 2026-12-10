'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const engineModule = require.resolve('../commands/engine');

function workspace(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'engine-run-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'bin'));
  const env = { ...process.env, HOME: root, CODEX_HOME: path.join(root, '.codex'), PATH: path.join(root, 'bin') + path.delimiter + process.env.PATH };
  function worker(bin, source) {
    fs.writeFileSync(path.join(root, 'bin', bin), '#!' + process.execPath + '\n' + source, { mode: 0o755 });
  }
  function run(...args) {
    return spawnSync(process.execPath, ['-e', 'Promise.resolve(require(process.argv[1]).engineCommand(process.argv.slice(2))).then(code => process.exitCode = code)', engineModule, 'run', ...args],
      { cwd: root, env, encoding: 'utf8', timeout: 10000 });
  }
  function record(result, expectedCode) {
    assert.equal(result.status, expectedCode, result.stdout + result.stderr);
    const signal = JSON.parse(result.stdout.trim().split('\n').at(-1));
    const receipt = JSON.parse(fs.readFileSync(signal.receipt_path));
    assert.equal(signal.exit_code, expectedCode);
    assert.equal(signal.status, receipt.status);
    const rows = fs.readFileSync(path.join(root, '.atris/state/roster_runs.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].dispatch_id, receipt.dispatch_id);
    return { receipt, row: rows[0] };
  }
  return { root, worker, run, record };
}

const astra = { engine: 'codex', model: 'gpt-6.2-astra', effort: 'xhigh', service_tier: 'ultrafast' };

test('astra ultrafast reaches Codex as exact argv, echoes settings and records one completion', (t) => {
  const w = workspace(t);
  w.worker('codex', `const fs = require('fs');
    console.error('OpenAI Codex v1\\n--------\\nmodel: gpt-6.2-astra\\nreasoning effort: xhigh\\n--------');
    console.log(JSON.stringify({ args: process.argv.slice(2), stdin: fs.readFileSync(0, 'utf8'), id: process.env.ATRIS_DISPATCH_ID }));`);
  const result = w.run('astra ultrafast', '--prompt', 'give one fact');
  const { receipt, row } = w.record(result, 0);
  const answer = JSON.parse(receipt.output);
  assert.deepEqual(receipt.effective, astra);
  assert.equal(receipt.requested, 'astra ultrafast');
  assert.deepEqual(receipt.observed, { model: astra.model, effort: 'xhigh' });
  assert.equal(receipt.settings_drift, null);
  assert.equal(answer.stdin, '');
  assert.equal(answer.id, receipt.dispatch_id);
  for (const arg of ['gpt-6.2-astra', 'model_reasoning_effort=xhigh', 'service_tier="ultrafast"']) assert.ok(answer.args.includes(arg));
  assert.match(result.stdout.split('\n')[0], /astra ultrafast.*gpt-6.2-astra.*xhigh.*ultrafast/);
  assert.deepEqual(row.effective, astra);
  assert.equal(row.source, 'dispatch');
});

test('a reported downgrade fails the dispatch and preserves what ran', (t) => {
  const w = workspace(t);
  w.worker('codex', "console.error('OpenAI Codex v1\\n--------\\nmodel: gpt-6.1-terra\\nreasoning effort: low\\n--------'); console.log('ok')");
  const { receipt, row } = w.record(w.run('astra ultrafast', '--prompt', 'check'), 1);
  assert.equal(receipt.settings_drift, true);
  assert.equal(receipt.observed.model, 'gpt-6.1-terra');
  assert.equal(row.outcome, 'failed');
});

test('Neon runs under the startup watchdog and a silent worker is stopped and recorded once', (t) => {
  const w = workspace(t);
  w.worker('agy', `require('fs').appendFileSync(${JSON.stringify(path.join(w.root, 'called'))}, JSON.stringify(process.argv.slice(2)) + '\\n'); setInterval(() => {}, 1000)`);
  const { row, receipt } = w.record(w.run('neon', '--prompt', 'read', '--startup-deadline', '1', '--timeout', '5'), 124);
  assert.match(fs.readFileSync(path.join(w.root, 'called'), 'utf8').trim(), /gemini-4-neon-high/);
  assert.equal(fs.readFileSync(path.join(w.root, 'called'), 'utf8').trim().split('\n').length, 1);
  assert.equal(row.outcome, 'stalled');
  assert.equal(receipt.status, 'timed_out');
  assert.equal(require('../lib/engine-registry').readEngineRegistry(w.root, { persist: false }).engines.find(e => e.id === 'agy').health.status, 'cooling');
});

test('unsupported combinations and ambiguous inputs fail before launch', (t) => {
  const w = workspace(t);
  for (const args of [
    ['astra sideways', '--prompt', 'read'], ['neon ultrafast', '--prompt', 'read'],
    ['terra ultrafast', '--prompt', 'read'], ['astra high low', '--prompt', 'read'],
    ['astra', '--task', 'CLI-1', '--prompt', 'read'], ['astra', '--timeout', '0', '--prompt', 'read'],
  ]) assert.equal(w.run(...args).status, 2, args.join(' '));
  assert.equal(fs.existsSync(path.join(w.root, 'atris/runs')), false);
});

test('a task dispatch applies the same Astra settings inside the build watchdog', async (t) => {
  const w = workspace(t);
  const wt = fs.mkdtempSync(path.join(os.tmpdir(), 'engine-run-build-'));
  t.after(() => fs.rmSync(wt, { recursive: true, force: true }));
  const git = (args) => {
    const result = spawnSync('git', args, { cwd: w.root, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
  };
  git(['init', '-q']);
  git(['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '--allow-empty', '-qm', 'baseline']);
  git(['worktree', 'add', '--detach', wt]);
  // The fake landing adapter represents a project with a remote.
  git(['remote', 'add', 'origin', w.root]);
  w.worker('codex', "console.log(JSON.stringify(process.argv.slice(2))); require('fs').writeFileSync('worker.json', JSON.stringify({args: process.argv.slice(2), id: process.env.ATRIS_DISPATCH_ID}));");
  const prev = process.env.PATH;
  process.env.PATH = path.join(w.root, 'bin') + path.delimiter + prev;
  t.after(() => { process.env.PATH = prev; });
  const ownCli = (args) => {
    if (args[1] === 'show') return { status: 0, stdout: JSON.stringify({ display_id: 'CLI-1', title: 'Make worker.json. Check: test -s worker.json' }) };
    if (args[1] === 'start') return { status: 0, stdout: 'next: cd ' + wt };
    return { status: 0, stdout: 'done: worktree shipped' };
  };
  const result = await require(engineModule).engineCommand(['run', 'astra ultrafast', '--task', 'CLI-1'], {
    root: w.root, engineRun: { flightOptions: { ownCli, scoutAsk: false, rebase: () => ({ok: true}) } },
  });
  assert.equal(result, 0);
  const worker = JSON.parse(fs.readFileSync(path.join(wt, 'worker.json')));
  assert.ok(worker.args.includes('service_tier="ultrafast"'));
  assert.ok(worker.args.includes('model_reasoning_effort=xhigh'));
  const rows = fs.readFileSync(path.join(w.root, '.atris/state/roster_runs.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].dispatch_id, worker.id);
  assert.deepEqual(rows[0].effective, astra);
  assert.equal(rows[0].outcome, 'landed');
});

test('the matching Codex session confirms the applied tier and a downgrade prevents success', (t) => {
  const w = workspace(t);
  w.worker('codex', `const fs = require('fs'), path = require('path');
    const id = require('crypto').randomUUID();
    const dir = path.join(process.env.CODEX_HOME, 'sessions', ...new Date().toISOString().slice(0, 10).split('-'));
    fs.mkdirSync(dir, { recursive: true });
    const rows = [
      {type: 'session_meta', payload: {id, cwd: process.cwd()}},
      {type: 'turn_context', payload: {model: 'gpt-6.2-astra', effort: 'xhigh'}},
      {type: 'event_msg', payload: {type: 'thread_settings_applied',thread_id:id,thread_settings:{service_tier:'priority'}}},
    ];
    fs.writeFileSync(path.join(dir, 'rollout-fixture-' + id + '.jsonl'), rows.map(r => JSON.stringify(r)).join('\\n'));
    console.error('OpenAI Codex v1\\n--------\\nsession id: ' + id + '\\n--------');
    console.log('ok');`);
  const { receipt, row } = w.record(w.run('astra ultrafast', '--prompt', 'ask'), 1);
  assert.equal(receipt.observed.service_tier, 'priority');
  assert.equal(receipt.observed.model, 'gpt-6.2-astra');
  assert.equal(row.settings_drift, true);
});

test('a timed-out prompt kills its descendants and emits one completion', async (t) => {
  const w = workspace(t);
  const marker = path.join(w.root, 'leaked-child');
  w.worker('agy', `const { spawn } = require('child_process');
    spawn(process.execPath, ['-e', ${JSON.stringify("setTimeout(() => require('fs').writeFileSync(" + JSON.stringify(marker) + ", 'still running'), 1600)")}], { stdio: 'ignore' });
    console.log('started');
    setInterval(() => {}, 1000);`);
  const { receipt } = w.record(w.run('neon', '--prompt', 'wait', '--timeout', '1'), 125);
  assert.equal(receipt.status, 'timed_out');
  await new Promise(resolve => setTimeout(resolve, 850));
  assert.equal(fs.existsSync(marker), false);
});

test('interrupting a task stops the provider group and records its terminal receipt', async (t) => {
  const w = workspace(t);
  const wt = fs.mkdtempSync(path.join(os.tmpdir(), 'engine-run-cancel-'));
  t.after(() => fs.rmSync(wt, { recursive: true, force: true }));
  const marker = path.join(w.root, 'leaked-child');
  const started = path.join(w.root, 'started');
  w.worker('codex', `const { spawn } = require('child_process');
    spawn(process.execPath, ['-e', ${JSON.stringify("setTimeout(() => require('fs').writeFileSync(" + JSON.stringify(marker) + ", 'still running'), 1200)")}], { stdio: 'ignore' });
    require('fs').writeFileSync(${JSON.stringify(started)}, 'started');
    console.log('started'); setTimeout(() => {}, 2500);`);
  assert.equal(spawnSync('git', ['init', '-q'], { cwd: w.root }).status, 0);
  const driver = path.join(w.root, 'driver.cjs');
  fs.writeFileSync(driver, `const ownCli = args => ({status: 0, stdout: args[1] === 'show' ? JSON.stringify({display_id:'CLI-1',title:'make a file'}) : args[1] === 'start' ? 'next: cd ' + ${JSON.stringify(wt)} : ''});
    require(${JSON.stringify(engineModule)}).engineCommand(['run','astra','--task','CLI-1','--timeout','4'], {root:process.cwd(),engineRun:{flightOptions:{ownCli,scoutAsk:false}}}).then(code => process.exitCode=code);`);
  const child = require('node:child_process').spawn(process.execPath, [driver], { cwd: w.root,
    env: { ...process.env, HOME: w.root, PATH: path.join(w.root, 'bin') + path.delimiter + process.env.PATH }, stdio: ['ignore','pipe','pipe'] });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', chunk => { stdout += chunk; });
  child.stderr.on('data', chunk => { stderr += chunk; });
  const closed = new Promise(resolve => child.once('close', (code, signal) => resolve({code, signal})));
  const deadline = Date.now() + 5000;
  while (!fs.existsSync(started) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 20));
  assert.ok(fs.existsSync(started), stdout + stderr);
  child.kill('SIGTERM');
  const end = await closed;
  assert.equal(end.signal, null, stdout + stderr);
  assert.notEqual(end.code, 0);
  const { receipt } = w.record({status: end.code, stdout, stderr}, end.code);
  assert.equal(receipt.status, 'cancelled');
  await new Promise(resolve => setTimeout(resolve, 1300));
  assert.equal(fs.existsSync(marker), false);
});
