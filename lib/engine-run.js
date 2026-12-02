'use strict';

const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { parseArgs } = require('node:util');
const { normalizeAskJob, buildReadOnlyEngineInvocation, runAskProcess, atomicWriteEngineAskReceipt } = require('./engine-ask');
const { parseDispatchSpec, dispatchObservation } = require('./dispatch-settings');
const { appendRosterRun, parseRunUsage } = require('./roster-runs');
const { recordEngineRunHealth, engineStallReason } = require('./engine-registry');
const { DISPATCH_CAPABLE, runDispatchFlight, flightExitCode } = require('./fleet');

const usage = 'atris engine run "<model> [effort] [speed]" (--prompt <text> | --task <id>) [--cwd <dir>] [--timeout <seconds>] [--startup-deadline <seconds>]';
const watchdog = path.join(__dirname, '../scripts/det/codex-watchdog.js');

function seconds(value, fallback) {
  const n = value === undefined ? fallback : Number(value);
  if (!Number.isInteger(n) || n < 1 || n > 3600) throw new Error('time limits must be 1 to 3600 seconds');
  return n;
}

function parseRun(args, root) {
  const options = Object.fromEntries(['task', 'prompt', 'cwd', 'timeout', 'startup-deadline'].map(key => [key, { type: 'string' }]));
  const { values, positionals, tokens } = parseArgs({ args, options, allowPositionals: true, tokens: true });
  const flags = tokens.filter(token => token.kind === 'option').map(token => token.name);
  if (new Set(flags).size !== flags.length) throw new Error('each option may be given only once');
  if (!positionals.length || ('task' in values) === ('prompt' in values) || !(values.task || values.prompt || '').trim()) throw new Error(usage);
  const requested = positionals.join(' ');
  const effective = parseDispatchSpec(requested);
  if (values.task && (values.task.startsWith('-') || /\s/.test(values.task))) throw new Error('task must be a single task id');
  if (values.task && !DISPATCH_CAPABLE.includes(effective.engine)) throw new Error(`${effective.engine} cannot build a task`);
  const cwd = path.resolve(root, values.cwd ?? '.');
  if (!fs.statSync(cwd).isDirectory()) throw new Error('cwd must be a directory');
  const job = values.prompt ? normalizeAskJob({ ...effective, prompt: values.prompt }, 0) : null;
  return {
    requested, effective, cwd, job, task: values.task,
    startupSeconds: seconds(values['startup-deadline'], 90),
    maxSeconds: seconds(values.timeout, job ? 120 : 3600),
  };
}

async function runPrompt(run, dispatchId, signal) {
  const { job, effective, maxSeconds, startupSeconds, cwd } = run;
  const invocation = buildReadOnlyEngineInvocation(job.engine, job.prompt, job.model, { ...job, timeoutMs: maxSeconds * 1000 });
  // Keep a Codex dispatch's session available for the operator to compare
  // against the receipt. Ordinary read-only asks keep their ephemeral launch.
  const argv = job.engine === 'codex' ? invocation.args.filter(arg => arg !== '--ephemeral') : invocation.args;
  const started = Date.now();
  const supervised = {
    ...invocation,
    bin: process.execPath,
    args: [watchdog, '--no-retry', '--startup-deadline', String(startupSeconds),
      '--max-runtime', String(maxSeconds), '--', invocation.bin, ...argv],
  };
  const answer = await runAskProcess(supervised, {
    cwd: invocation.cwd || cwd,
    env: { ...process.env, ATRIS_DISPATCH_ID: dispatchId },
    signal,
    timeoutMs: (maxSeconds + 5) * 1000,
  });
  const observation = dispatchObservation(effective, answer.stderr, answer.model_ran, started);
  const ok = answer.ok && Boolean(answer.stdout.trim()) && !observation.settings_drift;
  recordEngineRunHealth(job.engine, answer, cwd, { ok });
  const result = { ...observation, output: answer.stdout,
    ...parseRunUsage({ usage: answer.usage, cost_usd: answer.cost_usd, stderr: answer.stderr }) };
  if (ok) return { ...result, exit_code: 0, status: 'completed', outcome: 'landed' };
  if (answer.cancelled) return { ...result, exit_code: 130, status: 'cancelled', outcome: 'failed', detail: 'dispatch cancelled' };
  const stalled = engineStallReason(answer);
  const detail = observation.settings_drift ? 'provider settings differ from the launch'
    : stalled?.text || answer.stderr.trim() || 'the provider returned no answer';
  return { ...result, exit_code: answer.exit_code || 1, status: stalled ? 'timed_out' : 'failed',
    outcome: stalled ? 'stalled' : 'failed', detail };
}

async function runTask(run, dispatchId, signal, flightOptions) {
  const flight = await runDispatchFlight({
    scoutAsk: false, ...flightOptions,
    root: run.cwd, taskIds: [run.task], ...run.effective, maxSeconds: run.maxSeconds,
    dispatchRun: { id: dispatchId, signal, started: Date.now(), startupSeconds: run.startupSeconds, effective: run.effective },
  });
  const row = flight.results[0];
  const result = {
    ...row?.attempt,
    observed: row?.observed || {},
    provider_session_id: row?.provider_session_id,
    settings_drift: row?.settings_drift ?? null,
    flight_receipt: flight.receipt,
  };
  if (signal.aborted) return { ...result, exit_code: 130, status: 'cancelled', outcome: 'failed', detail: 'dispatch cancelled' };
  const exitCode = row?.exitCode || flightExitCode(flight);
  if (!exitCode) return { ...result, exit_code: 0, status: 'completed', outcome: flight.held_for_review?.length ? 'held' : 'landed' };
  const stalled = exitCode === 124 || exitCode === 125;
  const outcome = row?.attempt?.outcome;
  return { ...result, exit_code: exitCode, status: stalled ? 'timed_out' : 'failed',
    outcome: outcome && outcome !== 'landed' ? outcome : 'failed',
    detail: flight.paused[0]?.detail || row?.attempt?.detail || 'task dispatch failed' };
}

async function runEngineRunCommand(args, root, deps = {}) {
  if (args.length === 1 && ['--help', '-h'].includes(args[0])) {
    console.log(usage);
    console.log('models: astra, sol, terra, neon, opus, fable, haiku. prompts are read-only. tasks use the build workflow.');
    console.log('example: atris engine run "astra ultrafast" --prompt "explain this project"');
    return 0;
  }
  let run;
  try {
    run = parseRun(args, root);
  } catch (error) {
    console.error(error.message);
    return 2;
  }
  const dispatchId = randomUUID();
  const receiptPath = path.join(run.cwd, 'atris/runs', 'engine-run-' + dispatchId + '.json');
  const started = {
    dispatch_id: dispatchId, requested: run.requested, effective: run.effective,
    started_at: new Date().toISOString(), status: 'running', pid: process.pid, receipt_path: receiptPath,
    ...(run.task ? { task: run.task } : {}),
  };
  fs.mkdirSync(path.dirname(receiptPath), { recursive: true });
  atomicWriteEngineAskReceipt(receiptPath, started);
  console.log(JSON.stringify(started));

  const abort = new AbortController();
  const cancel = () => abort.abort();
  const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'];
  for (const signal of signals) process.once(signal, cancel);
  let result;
  try {
    result = run.job ? await runPrompt(run, dispatchId, abort.signal) : await runTask(run, dispatchId, abort.signal, deps.flightOptions);
  } catch (error) {
    result = { status: 'failed', exit_code: 1, outcome: 'failed', detail: error.message };
  } finally {
    for (const signal of signals) process.removeListener(signal, cancel);
  }

  const finished = { ...started, ...result, finished_at: new Date().toISOString() };
  const row = appendRosterRun(run.cwd, {
    ...run.effective, ...finished, job: run.job ? 'ask' : 'build', source: 'dispatch',
    at: started.started_at, model_ran: result.observed?.model, max_seconds: run.maxSeconds,
    seconds: (Date.now() - Date.parse(started.started_at)) / 1000,
  });
  if (!row) Object.assign(finished, { status: 'failed', exit_code: 1, detail: 'could not save the roster record' });
  atomicWriteEngineAskReceipt(receiptPath, finished);
  if (finished.output) console.log(finished.output);
  if (finished.detail) console.error(finished.detail);
  console.log(JSON.stringify({ status: finished.status, exit_code: finished.exit_code, observed: finished.observed, settings_drift: finished.settings_drift, receipt_path: receiptPath }));
  return finished.exit_code;
}

module.exports = { runEngineRunCommand, usage };
