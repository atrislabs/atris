'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { engineVerifierLineup, runEngineVerifier, engineVerifierResultFromRun } = require('../commands/mission');
const { setEngineHealth } = require('../lib/engine-registry');

test('review uses the independent roster pins, times out the lead, and runs the backup on the same diff', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cross-review-'));
  const binDir = path.join(root, 'bin');
  fs.mkdirSync(binDir);
  for (const name of ['codex', 'claude', 'muse']) fs.writeFileSync(path.join(binDir, name), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  const vars = { HOME: root, PATH: binDir + path.delimiter + process.env.PATH, ATRIS_MACHINE_ROSTER_PATH: path.join(root, '.atris/roster.json'), ATRIS_RUNNER_COMMAND_TEMPLATE: 'node reviewer.cjs {pinnedModelFlag} {pinnedEffortFlag} {promptFile}' };
  const before = Object.fromEntries(Object.keys(vars).map(key => [key, process.env[key]]));
  Object.assign(process.env, vars);
  t.after(() => {
    for (const [key, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    fs.rmSync(root, { recursive: true, force: true });
  });
  fs.mkdirSync(path.join(root, 'atris'));
  fs.writeFileSync(path.join(root, 'atris/ROSTER.md'), '# roster\n\n## review\n- claude code, model: opus 5.5, effort: medium\n- codex, model: gpt-6.2-sol, effort: high, max: 1s\n- muse, model: muse-wonder-1.0, max: 5s\n');
  for (const engine of ['claude', 'codex', 'muse']) setEngineHealth(engine, 'ready', root);
  fs.writeFileSync(path.join(root, 'reviewer.cjs'), `const fs = require('fs');
    const args = process.argv.slice(2); const prompt = fs.readFileSync(args.pop(), 'utf8');
    fs.appendFileSync('seen', JSON.stringify({args, prompt}) + '\\n');
    if (args.includes('gpt-6.2-sol')) setTimeout(() => {}, 10000);
    else console.log(prompt.includes('reject this change') ? 'VERDICT: FAIL' : 'VERDICT: PASS');`);
  const mission = { id: 'test', objective: 'add a greeting', runner: 'fable', roster_effort: 'xhigh' };
  const lineup = engineVerifierLineup(mission, root);
  assert.deepEqual(lineup.slice(0, 2).map(r => [r.engine, r.model, r.effort, r.maxSeconds]), [
    ['codex', 'gpt-6.2-sol', 'high', 1], ['muse', 'muse-wonder-1.0', '', 5],
  ]);
  assert.ok(lineup.every(r => !['haiku', 'fable', 'claude'].includes(r.engine)));
  const review = await runEngineVerifier(mission, { cwd: root, doneLooksLike: '', diff: '+const greeting = "hello";' });
  assert.equal(review.passed, true, JSON.stringify(review));
  assert.equal(review.engine, 'muse');
  assert.equal(review.requested_model, 'muse-wonder-1.0');
  const seen = fs.readFileSync(path.join(root, 'seen'), 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(seen.length, 2);
  for (const attempt of seen) assert.match(attempt.prompt, /const greeting/);
  assert.ok(seen[0].args.includes('model_reasoning_effort=high'));
  assert.ok(!seen[1].args.includes('xhigh'));
  const rejected = await runEngineVerifier({ ...mission, objective: 'reject this change' }, { cwd: root, doneLooksLike: '', diff: '+bad' });
  assert.equal(rejected.mode, 'engine');
  assert.equal(rejected.passed, false);
  assert.equal(rejected.engine, 'muse');
  assert.equal(fs.readFileSync(path.join(root, 'seen'), 'utf8').trim().split('\n').length, 3);
  const changedWorker = await runEngineVerifier({ ...mission, runner: 'opencode', model: 'claude-opus-5-5' },
    { cwd: root, workerModelRan: 'muse-wonder-1.0', refereeEngine: 'muse', doneLooksLike: '', diff: '+unexpected' });
  assert.equal(changedWorker.passed, false);
  assert.match(changedWorker.reason, /independent model family/);
  const proxyBuilder = engineVerifierLineup({ runner: 'opencode', model: 'opencode/claude-opus-5-5' }, root, 'haiku');
  assert.ok(proxyBuilder.length && proxyBuilder.every(r => !['haiku', 'fable', 'claude'].includes(r.engine)));
});

test('a reviewer reporting the worker model invalidates a passing verdict', () => {
  const result = { ok: true, result: 'VERDICT: PASS', model_ran: 'claude-opus-5-5' };
  const options = { worker: { runner: 'fable' }, reviewerModel: 'gemini-3-pro' };
  const switched = engineVerifierResultFromRun(result, 'opencode', options);
  assert.equal(switched.passed, false);
  assert.match(switched.output, /VERDICT: FAIL; independent model family/);
  assert.equal(engineVerifierResultFromRun({ ...result, model_ran: 'google/gemini-3-pro' }, 'opencode', options).passed, true);
});
