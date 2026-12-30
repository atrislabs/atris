'use strict';

// The measuring half of the CI speed loop (atris/loops/ci-speed.md). It reads
// finished runs from GitHub and answers four questions:
//   measure   how long do people wait, and how much machine time does it take?
//   next      what held up this run, and what would fixing it save?
//   weights   refresh test/ci-file-durations.json from what the runs recorded
//   judge     exit 0 only when recent green runs meet the targets
// Reads only, except weights --write. Needs a signed-in gh.
const fs = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');
const zlib = require('node:zlib');

const root = path.resolve(__dirname, '..');
const REPO = 'atrislabs/atris';
const TARGETS = path.join(root, 'atris/loops/ci-speed.json');
const WEIGHTS = path.join(root, 'test/ci-file-durations.json');

const at = (value) => Date.parse(value) / 1000;
const round = (value) => Math.round(value * 10) / 10;
function quantile(values, q) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted.length ? sorted[Math.min(sorted.length - 1, Math.ceil(q * sorted.length) - 1)] : null;
}

function gh(args, { binary = false } = {}) {
  return new Promise((resolve, reject) => {
    execFile('gh', ['api', ...args], { encoding: binary ? 'buffer' : 'utf8', maxBuffer: 256 * 1024 * 1024 }, (err, stdout, stderr) => {
      const errorText = Buffer.isBuffer(stderr) ? stderr.toString('utf8') : stderr;
      if (err) reject(new Error(`gh api ${args[0]}: ${(errorText || err.message).trim().split('\n')[0]}`));
      else resolve(stdout);
    });
  });
}

async function listRuns(repo, days, now = Date.now(), { workflow = '', enough = null, read = gh } = {}) {
  const since = new Date(now - days * 86400000).toISOString().slice(0, 10);
  const runs = [];
  const route = workflow ? `repos/${repo}/actions/workflows/${encodeURIComponent(workflow)}/runs` : `repos/${repo}/actions/runs`;
  for (let page = 1; ; page++) {
    const found = JSON.parse(await read([`${route}?per_page=100&page=${page}&created=>=${since}`])).workflow_runs;
    runs.push(...found);
    // GitHub serves at most 1,000 runs for one search.
    if ((enough && enough(runs)) || found.length < 100 || page === 10) return runs;
  }
}

async function listJobs(repo, id) {
  const jobs = [];
  for (let page = 1; ; page++) {
    const found = JSON.parse(await gh([`repos/${repo}/actions/runs/${id}/jobs?per_page=100&page=${page}`])).jobs;
    jobs.push(...found);
    if (found.length < 100) return jobs;
  }
}

// A lane can name the job that answers the person. Later asynchronous work in
// the same workflow still matters, but it is not time that person spent waiting.
function gateForRun(run, targets = { lanes: [] }) {
  const lane = (targets.lanes || []).find(({ workflow, workflow_file: file, events, gate_job: gateJob }) => gateJob
    && workflow === run.name
    && events.includes(run.event)
    && (!file || !run.path || run.path === `.github/workflows/${file}`));
  return lane?.gate_job || '';
}

function measuredWall(run, gateJob, jobsByRun = new Map()) {
  if (!gateJob) return at(run.updated_at) - at(run.run_started_at);
  const gate = (jobsByRun.get(run.id) || []).find((job) => job.name === gateJob && job.conclusion === 'success' && job.completed_at);
  if (!gate) return null;
  const wall = at(gate.completed_at) - at(run.run_started_at);
  return wall >= 0 ? wall : null;
}

// Wall time by workflow and trigger. Only green runs set the speed: a run that
// failed or was replaced can stop early and would read as fast.
function summarize(runs, { targets = { lanes: [] }, jobsByRun = new Map() } = {}) {
  const lanes = new Map();
  for (const run of runs) {
    if (run.status !== 'completed') continue;
    const key = `${run.name} / ${run.event}`;
    const lane = lanes.get(key) || { lane: key, runs: 0, green: 0, walls: [] };
    const gateJob = gateForRun(run, targets);
    if (gateJob) lane.gate_job = gateJob;
    lane.runs += 1;
    if (run.conclusion === 'success') {
      lane.green += 1;
      const wall = measuredWall(run, gateJob, jobsByRun);
      if (Number.isFinite(wall)) lane.walls.push(wall);
    }
    lanes.set(key, lane);
  }
  return [...lanes.values()].map(({ walls, ...lane }) => ({
    ...lane,
    ...(lane.gate_job ? { timed: walls.length } : {}),
    median_s: quantile(walls, 0.5),
    p90_s: quantile(walls, 0.9),
    waited_hours: round(walls.reduce((sum, wall) => sum + wall, 0) / 3600),
  })).sort((a, b) => b.waited_hours - a.waited_hours);
}

// Follow the run backwards from its last job: each step names the job that
// finished last before the next one could start, and how long it sat waiting.
function criticalPath(jobs) {
  const done = jobs.filter((job) => job.conclusion !== 'skipped' && job.started_at && job.completed_at)
    .map((job) => ({ name: job.name, created: at(job.created_at), started: at(job.started_at), ended: at(job.completed_at) }))
    // A rerun can reset created_at after a reused job ran; those jobs did not hold up this attempt.
    .filter((job) => job.started >= job.created && job.ended >= job.created)
    .sort((a, b) => b.ended - a.ended);
  const steps = [];
  const seen = new Set();
  let current = done[0];
  while (current && !seen.has(current)) {
    seen.add(current);
    steps.unshift({ job: current.name, queued_s: round(current.started - current.created), ran_s: round(current.ended - current.started) });
    const before = current.created;
    // GitHub stamps whole seconds, so a job can be created in the second its last need ended.
    current = done.find((job) => !seen.has(job) && job.ended <= before + 1 && job.started < before && job.name !== current.name);
  }
  return steps;
}

const stripped = (line) => line.replace(/^\uFEFF?\d{4}-\S+Z /, '');
function readLog(text) {
  const tests = [];
  const files = {};
  const fileEnds = {};
  let wall = null;
  for (const raw of text.split('\n')) {
    const stamp = /^\uFEFF?(\d{4}-\S+Z) /.exec(raw);
    const line = stripped(raw);
    const timing = /^ci-file-timing (\[.*\])$/.exec(line);
    if (timing) {
      const [file, ms, ok] = JSON.parse(timing[1]);
      if (ok) {
        files[file] = ms;
        if (stamp) fileEnds[file] = at(stamp[1]);
      }
      continue;
    }
    const test = /^[✔✖] (.*) \((\d+(?:\.\d+)?)ms\)$/.exec(line);
    if (test) tests.push({ name: test[1], seconds: Number(test[2]) / 1000 });
    const total = /^ℹ duration_ms (\d+(?:\.\d+)?)/.exec(line);
    if (total) wall = Number(total[1]) / 1000;
  }
  return { tests, files, fileEnds, wall };
}

// GitHub names each top-level job log <n>_<job name>.txt, with slashes flattened.
function zipLogFileName(jobName) {
  return `${jobName.replaceAll('/', '_')}.txt`;
}

function logFromZip(entries, jobName) {
  const wanted = zipLogFileName(jobName);
  for (const [name, text] of entries) {
    if (name.includes('/')) continue;
    if (name.replace(/^\d+_/, '') === wanted) return text;
  }
  return null;
}

// The run log archive is a small zip. Reading it inline keeps the measurement
// tool dependency-free and costs one API call for the run, not one for every shard.
function zipTextEntries(buffer) {
  if (!Buffer.isBuffer(buffer)) throw new Error('the run log archive was not binary');
  const END = 0x06054b50;
  const CENTRAL = 0x02014b50;
  const LOCAL = 0x04034b50;
  let end = -1;
  const firstPossibleEnd = Math.max(0, buffer.length - 22 - 65535);
  for (let at = buffer.length - 22; at >= firstPossibleEnd; at -= 1) {
    if (buffer.readUInt32LE(at) === END && at + 22 + buffer.readUInt16LE(at + 20) === buffer.length) {
      end = at;
      break;
    }
  }
  if (end === -1) throw new Error('the run log archive is not a zip');
  const count = buffer.readUInt16LE(end + 10);
  const directorySize = buffer.readUInt32LE(end + 12);
  let offset = buffer.readUInt32LE(end + 16);
  if (offset + directorySize > end) throw new Error('the run log zip central directory is outside the archive');
  const entries = new Map();
  let uncompressedTotal = 0;
  for (let index = 0; index < count; index += 1) {
    if (offset + 46 > buffer.length || buffer.readUInt32LE(offset) !== CENTRAL) throw new Error('the run log zip central directory is corrupt');
    const flags = buffer.readUInt16LE(offset + 8);
    const method = buffer.readUInt16LE(offset + 10);
    const compressedSize = buffer.readUInt32LE(offset + 20);
    const uncompressedSize = buffer.readUInt32LE(offset + 24);
    const nameSize = buffer.readUInt16LE(offset + 28);
    const extraSize = buffer.readUInt16LE(offset + 30);
    const commentSize = buffer.readUInt16LE(offset + 32);
    const localOffset = buffer.readUInt32LE(offset + 42);
    const recordEnd = offset + 46 + nameSize + extraSize + commentSize;
    if (recordEnd > end) throw new Error('the run log zip central directory is corrupt');
    if ((flags & 1) || compressedSize === 0xffffffff || uncompressedSize === 0xffffffff || localOffset === 0xffffffff) {
      throw new Error('the run log zip uses an encrypted or zip64 entry');
    }
    if (![0, 8].includes(method)) throw new Error(`the run log zip uses unsupported compression method ${method}`);
    uncompressedTotal += uncompressedSize;
    if (uncompressedTotal > 256 * 1024 * 1024) throw new Error('the run log zip is too large when inflated');
    const name = buffer.toString('utf8', offset + 46, offset + 46 + nameSize);
    if (!name.endsWith('/')) {
      if (localOffset + 30 > buffer.length || buffer.readUInt32LE(localOffset) !== LOCAL) throw new Error(`the run log zip entry ${name} is corrupt`);
      const localNameSize = buffer.readUInt16LE(localOffset + 26);
      const localExtraSize = buffer.readUInt16LE(localOffset + 28);
      const start = localOffset + 30 + localNameSize + localExtraSize;
      const finish = start + compressedSize;
      if (finish > buffer.length) throw new Error(`the run log zip entry ${name} ends outside the archive`);
      const compressed = buffer.subarray(start, finish);
      const data = method === 8 ? zlib.inflateRawSync(compressed) : compressed;
      if (data.length !== uncompressedSize) throw new Error(`the run log zip entry ${name} is corrupt`);
      entries.set(name, data.toString('utf8'));
    }
    offset = recordEnd;
  }
  return entries;
}

function unitSpans(jobs) {
  return jobs.filter((job) => /^unit \(/.test(job.name) && job.conclusion !== 'skipped')
    .map((job) => {
      const started = at(job.started_at);
      const jobEnded = at(job.completed_at);
      const steps = (job.steps || []).filter((step) => step.started_at && step.completed_at)
        .map((step) => ({ name: step.name, started: at(step.started_at), ended: at(step.completed_at), ran: at(step.completed_at) - at(step.started_at) }));
      const testStep = steps.find((step) => step.name === 'Run selected tests');
      const workStarted = testStep ? testStep.started : started;
      const ended = testStep ? testStep.ended : jobEnded;
      const outsideSteps = testStep ? steps.filter((step) => step !== testStep) : [];
      const slowestOutside = outsideSteps.sort((a, b) => b.ran - a.ran)[0] || null;
      const ran = ended - workStarted;
      return { job, name: job.name, ran, jobEnded, outside: Math.max(0, jobEnded - started - ran), slowestOutside };
    })
    .sort((a, b) => b.jobEnded - a.jobEnded || b.ran - a.ran);
}

function groupSlack(spans, members) {
  const memberSet = new Set(members);
  const others = spans.filter((span) => !memberSet.has(span));
  if (!others.length) return Number.POSITIVE_INFINITY;
  const memberEnd = Math.max(...members.map((span) => span.jobEnded));
  const otherEnd = Math.max(...others.map((span) => span.jobEnded));
  return Math.max(0, memberEnd - otherEnd);
}

function parallelSlack(spans, span) {
  return groupSlack(spans, [span]);
}

function fileSlack(log) {
  const files = Object.keys(log.files || {});
  if (files.length < 2) return Number.POSITIVE_INFINITY;
  const ends = files.map((file) => log.fileEnds?.[file]).filter((end) => Number.isFinite(end)).sort((a, b) => b - a);
  if (ends.length === files.length) return Math.max(0, ends[0] - ends[1]);
  const times = files.map((file) => log.files[file] / 1000).sort((a, b) => b - a);
  return Math.max(0, times[0] - times[1]);
}

function rebalancedSlack(spans, typical) {
  const overloaded = new Set(spans.filter((span) => span.ran > typical * 1.2));
  if (!overloaded.size) return 0;
  const currentEnd = Math.max(...spans.map((span) => span.jobEnded));
  const rebalancedEnd = Math.max(...spans.map((span) => {
    const reduction = overloaded.has(span) ? Math.max(0, span.ran - typical) : 0;
    return span.jobEnded - reduction;
  }));
  return Math.max(0, currentEnd - rebalancedEnd);
}

function setupOutliers(spans) {
  const typical = quantile(spans.map((span) => span.outside), 0.5) || 0;
  // Recent green runs stay under 13s outside the test step unless checkout stalls.
  const limit = Math.max(15, typical + 10);
  return spans.filter((span) => span.slowestOutside && span.outside >= limit)
    .map((span) => ({ span, typical }))
    .sort((a, b) => b.span.outside - a.span.outside);
}

// What to fix first. Each finding says how many seconds the run would lose if
// that one thing were gone, so the list is already in order of worth.
function findings(jobs, logs) {
  const out = [];
  const steps = criticalPath(jobs);
  for (const step of steps.slice(0, -1)) {
    if (!/^unit \(/.test(step.job)) out.push({ saves_s: round(step.queued_s + step.ran_s), what: `every test machine waits for ${step.job}` });
  }
  const spans = unitSpans(jobs);
  for (const setup of setupOutliers(spans)) {
    const excess = setup.span.outside - setup.typical;
    const saves = round(Math.min(excess, parallelSlack(spans, setup.span)));
    if (saves <= 0) continue;
    out.push({
      saves_s: saves,
      what: `${setup.span.name} spent ${round(setup.span.outside)}s outside its test step, mostly ${setup.span.slowestOutside.name} (${round(setup.span.slowestOutside.ran)}s)`,
    });
    break;
  }
  if (spans.length) {
    const critical = spans[0];
    const typical = quantile(spans.map((span) => span.ran), 0.5);
    const log = logs[critical.name];
    const longest = log && [...log.tests].sort((a, b) => b.seconds - a.seconds)[0];
    const slack = parallelSlack(spans, critical);
    if (longest && log.wall && longest.seconds > log.wall * 0.8) {
      const saves = round(Math.min(longest.seconds, fileSlack(log), slack));
      if (saves > 0) out.push({ saves_s: saves, what: `one test sets the pace of ${critical.name}: ${longest.name} (${round(longest.seconds)}s)` });
    } else if (critical.ran > typical * 1.2) {
      const saves = round(Math.min(critical.ran - typical, rebalancedSlack(spans, typical)));
      if (saves > 0) out.push({ saves_s: saves, what: `${critical.name} has more work than the others (${round(critical.ran)}s, typical ${round(typical)}s); refresh the weights` });
    }
  }
  return { steps, findings: out.sort((a, b) => b.saves_s - a.saves_s) };
}

// findings reads only the wall-critical unit machine's log. weights needs every
// shard's log, so readLogs first tries the whole-run archive before per-job fallback.
function jobsNeedingLogs(jobs) {
  const [critical] = unitSpans(jobs);
  return critical ? [critical.job] : [];
}

async function readLogs(repo, jobs, runId, tools = {}) {
  const call = tools.gh || gh;
  const logs = {};
  const wanted = jobs.filter((job) => /^unit \(/.test(job.name) && job.conclusion === 'success');
  if (runId && wanted.length) {
    try {
      const entries = zipTextEntries(await call([`repos/${repo}/actions/runs/${runId}/logs`], { binary: true }));
      for (const job of wanted) {
        const text = logFromZip(entries, job.name);
        if (text) logs[job.name] = readLog(text);
      }
    } catch {
      // A missing or unreadable archive falls back to the per-job endpoints below.
    }
  }
  const queue = wanted.filter((job) => !logs[job.name]);
  await Promise.all(Array.from({ length: 8 }, async () => {
    for (let job = queue.shift(); job; job = queue.shift()) logs[job.name] = readLog(await call([`repos/${repo}/actions/jobs/${job.id}/logs`]));
  }));
  return logs;
}

// Median of what the runs recorded. A file no run timed keeps its old weight.
// A split file's own entry stays the whole file: its parts carry their shares.
function mergeWeights(current, samples, splitParent) {
  const seen = new Map();
  for (const files of samples) {
    for (const [file, ms] of Object.entries(files)) seen.set(file, [...(seen.get(file) || []), ms]);
  }
  const measured = Object.fromEntries([...seen].map(([file, list]) => [file, Math.max(1, Math.round(quantile(list, 0.5)))]));
  const next = { ...current, ...measured };
  const whole = new Map();
  for (const [file, ms] of Object.entries(measured)) {
    const parent = splitParent(file);
    if (parent) whole.set(parent, (whole.get(parent) ?? measured[parent] ?? 0) + ms);
  }
  for (const [parent, ms] of whole) if (measured[parent]) next[parent] = ms;
  // Drift too small to move a file between machines is not worth a changed line.
  for (const [file, ms] of Object.entries(next)) {
    if (current[file] > 0 && Math.abs(ms - current[file]) < Math.max(500, current[file] * 0.15)) next[file] = current[file];
  }
  return Object.fromEntries(Object.entries(next).sort(([a], [b]) => (a < b ? -1 : 1)));
}

function latestGreen(runs, workflow, events, wanted) {
  return runs.filter((run) => run.name === workflow && events.includes(run.event) && run.conclusion === 'success')
    .sort((a, b) => at(b.created_at) - at(a.created_at)).slice(0, wanted);
}

// Enough recent green runs, and their median at or under the target. A lane
// that names a gate job measures until that job finishes: later asynchronous
// work in the same workflow is not what the person releasing is waiting for.
function verdict(runs, targets, jobsByRun = new Map()) {
  return targets.lanes.map(({ workflow, events, target_s: target, runs: wanted, gate_job: gateJob }) => {
    const chosen = latestGreen(runs, workflow, events, wanted);
    const walls = chosen.map((run) => measuredWall(run, gateJob, jobsByRun)).filter((wall) => Number.isFinite(wall));
    const median = quantile(walls, 0.5);
    return { lane: `${workflow} / ${events.join(', ')}${gateJob ? ` through ${gateJob}` : ''}`, target_s: target, median_s: median, runs: walls.length, pass: walls.length === wanted && median <= target };
  });
}

async function runsForJudge(repo, targets, days, { readRuns = listRuns } = {}) {
  const lanesByWorkflow = new Map();
  for (const lane of targets.lanes) {
    const workflow = lane.workflow_file || '';
    if (!lanesByWorkflow.has(workflow)) lanesByWorkflow.set(workflow, []);
    lanesByWorkflow.get(workflow).push(lane);
  }
  const now = Date.now();
  const parts = await Promise.all([...lanesByWorkflow].map(async ([workflow, lanes]) => readRuns(repo, days, now, {
    workflow,
    enough: (runs) => lanes.every(({ workflow: name, events, runs: wanted }) => latestGreen(runs, name, events, wanted).length === wanted),
  })));
  return parts.flat();
}

async function gateJobsByRun(repo, runs, targets, { allGreen = false, readJobs = listJobs } = {}) {
  const ids = new Set();
  for (const { workflow, events, runs: wanted, gate_job: gateJob } of targets.lanes) {
    if (!gateJob) continue;
    const chosen = allGreen
      ? runs.filter((run) => run.name === workflow && events.includes(run.event) && run.conclusion === 'success')
      : latestGreen(runs, workflow, events, wanted);
    for (const run of chosen) ids.add(run.id);
  }
  const jobs = new Map();
  await Promise.all([...ids].map(async (id) => jobs.set(id, await readJobs(repo, id))));
  return jobs;
}

function options(args) {
  const read = (name, fallback) => {
    const index = args.indexOf(`--${name}`);
    return index === -1 ? fallback : args[index + 1];
  };
  return { repo: read('repo', REPO), days: Number(read('days', 30)), run: read('run', ''), json: args.includes('--json'), write: args.includes('--write') };
}

async function main(args) {
  const [action] = args;
  const { repo, days, run, json, write } = options(args);
  const ids = run.split(',').filter(Boolean);
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo) || !(days > 0) || ids.some((id) => !/^\d+$/.test(id))) throw new Error('check --repo owner/name, --days N and --run ID.');
  if (action === 'measure') {
    const targets = JSON.parse(fs.readFileSync(TARGETS, 'utf8'));
    const runs = await listRuns(repo, days);
    const lanes = summarize(runs, { targets, jobsByRun: await gateJobsByRun(repo, runs, targets, { allGreen: true }) });
    if (json) console.log(JSON.stringify(lanes, null, 2));
    else for (const lane of lanes) {
      const name = `${lane.lane}${lane.gate_job ? ` through ${lane.gate_job}` : ''}`;
      const timed = lane.gate_job ? `, ${lane.timed} timed` : '';
      console.log(`${name}: ${lane.green} of ${lane.runs} green${timed}, median ${lane.median_s ?? '-'}s, slow end ${lane.p90_s ?? '-'}s, ${lane.waited_hours} hours waited`);
    }
    return 0;
  }
  if (action === 'next' && ids.length === 1) {
    const jobs = await listJobs(repo, ids[0]);
    const report = findings(jobs, await readLogs(repo, jobsNeedingLogs(jobs), ids[0]));
    if (json) console.log(JSON.stringify(report, null, 2));
    else {
      for (const step of report.steps) console.log(`${step.job}: waited ${step.queued_s}s for a machine, ran ${step.ran_s}s`);
      console.log(report.findings.length ? '\nfix first:' : '\nnothing stands out; raise the target.');
      for (const finding of report.findings) console.log(`  up to ${finding.saves_s}s: ${finding.what}`);
    }
    return 0;
  }
  if (action === 'weights' && ids.length) {
    const { discover, splitParent } = require('./ci-test-shard');
    const samples = [];
    for (const id of ids) samples.push(...Object.values(await readLogs(repo, await listJobs(repo, id), id)).map((log) => log.files));
    const present = new Set(discover(root));
    const current = JSON.parse(fs.readFileSync(WEIGHTS, 'utf8'));
    const next = Object.fromEntries(Object.entries(mergeWeights(current, samples, splitParent)).filter(([file]) => present.has(file)));
    const moved = Object.keys(next).filter((file) => next[file] !== current[file]).length;
    if (!samples.some((files) => Object.keys(files).length)) throw new Error('those runs recorded no file timings.');
    if (write) fs.writeFileSync(WEIGHTS, `${JSON.stringify(next, null, 2)}\n`);
    console.log(`${moved} of ${Object.keys(next).length} weights ${write ? 'changed' : 'would change; add --write to save'}.`);
    return 0;
  }
  if (action === 'judge') {
    const targets = JSON.parse(fs.readFileSync(TARGETS, 'utf8'));
    const runs = await runsForJudge(repo, targets, days);
    const lanes = verdict(runs, targets, await gateJobsByRun(repo, runs, targets));
    for (const lane of lanes) console.log(`${lane.pass ? 'pass' : 'fail'} ${lane.lane}: median ${lane.median_s ?? '-'}s over ${lane.runs} runs, target ${lane.target_s}s`);
    console.log(`ℹ pass ${lanes.filter((lane) => lane.pass).length}\nℹ fail ${lanes.filter((lane) => !lane.pass).length}`);
    return lanes.every((lane) => lane.pass) ? 0 : 1;
  }
  console.error('use measure [--days 30], next --run ID, weights --run ID[,ID] [--write] or judge. Add --repo owner/name for another repo.');
  return 1;
}

if (require.main === module) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; }, (err) => {
    console.error(err.message);
    process.exitCode = 1;
  });
}
module.exports = { summarize, criticalPath, readLog, zipLogFileName, logFromZip, zipTextEntries, findings, jobsNeedingLogs, readLogs, mergeWeights, verdict, listRuns, runsForJudge, gateJobsByRun };
