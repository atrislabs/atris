'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const zlib = require('node:zlib');
const { summarize, criticalPath, readLog, zipLogFileName, logFromZip, zipTextEntries, findings, jobsNeedingLogs, readLogs, mergeWeights, verdict, listRuns, runsForJudge, gateJobsByRun } = require('../scripts/ci-speed');
const { splitParent } = require('../scripts/ci-test-shard');

const time = (seconds) => new Date(Date.UTC(2026, 11, 25) + seconds * 1000).toISOString();
const run = (seconds, conclusion = 'success', event = 'pull_request', start = 0) => ({
  name: 'CI', event, status: 'completed', conclusion, created_at: time(start), run_started_at: time(start), updated_at: time(start + seconds),
});
const job = (name, created, started, completed, conclusion = 'success') => ({
  name, conclusion, created_at: time(created), started_at: time(started), completed_at: time(completed),
});

const crcTable = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let bit = 0; bit < 8; bit += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function crc32(buffer) {
  let c = 0xffffffff;
  for (const byte of buffer) c = crcTable[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function makeZip(rows) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;
  for (const [name, text] of rows) {
    const nameBytes = Buffer.from(name);
    const plain = Buffer.from(text);
    const compressed = zlib.deflateRawSync(plain);
    const crc = crc32(plain);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(plain.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    localParts.push(local, nameBytes, compressed);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(8, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(plain.length, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt32LE(offset, 42);
    centralParts.push(central, nameBytes);
    offset += local.length + nameBytes.length + compressed.length;
  }
  const directory = Buffer.concat(centralParts);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(rows.length, 8);
  end.writeUInt16LE(rows.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...localParts, directory, end]);
}

test('only green runs set the speed: a failed or replaced run stops early and would read as fast', () => {
  const [lane] = summarize([run(90), run(100), run(110), run(5, 'failure'), run(3, 'cancelled')]);
  assert.deepEqual(lane, { lane: 'CI / pull_request', runs: 5, green: 3, median_s: 100, p90_s: 110, waited_hours: 0.1 });
});

test('measure stops a gate-job lane at the job a person waits for', () => {
  const targets = { lanes: [{ workflow: 'Publish atris', workflow_file: 'publish.yml', events: ['push'], gate_job: 'publish', target_s: 60, runs: 2 }] };
  const publishRun = (id, start, end) => ({ ...run(end - start, 'success', 'push', start), id, name: 'Publish atris', path: '.github/workflows/publish.yml' });
  const runs = [publishRun(1, 100, 1000), publishRun(2, 200, 2000)];
  const jobsByRun = new Map([
    [1, [job('publish', 101, 102, 155), job('mcp-registry', 155, 156, 995)]],
    [2, [job('publish', 201, 202, 260), job('mcp-registry', 260, 261, 1995)]],
  ]);
  assert.deepEqual(summarize(runs, { targets, jobsByRun }), [{
    lane: 'Publish atris / push', gate_job: 'publish', timed: 2, runs: 2, green: 2, median_s: 55, p90_s: 60, waited_hours: 0,
  }]);

  const missing = summarize(runs, { targets })[0];
  assert.equal(missing.timed, 0);
  assert.equal(missing.median_s, null, 'a missing gate job is no evidence of speed');
  const retried = publishRun(3, 300, 400);
  const reused = summarize([retried], { targets, jobsByRun: new Map([[3, [job('publish', 100, 101, 200)]]]) })[0];
  assert.equal(reused.timed, 0, 'a gate reused from before a retry is no evidence of speed');
});

test('measure reads gate jobs for every green run in the window', async () => {
  const targets = { lanes: [{ workflow: 'Publish atris', events: ['push'], gate_job: 'publish', target_s: 60, runs: 1 }] };
  const publishRun = (id, start, end) => ({ ...run(end - start, 'success', 'push', start), id, name: 'Publish atris' });
  const failed = { ...publishRun(3, 300, 400), conclusion: 'failure' };
  const manual = { ...publishRun(4, 400, 500), event: 'workflow_dispatch' };
  const runs = [publishRun(1, 100, 1000), publishRun(2, 200, 2000), failed, manual];
  const calls = [];
  const readJobs = async (repo, id) => {
    calls.push(id);
    return [];
  };
  await gateJobsByRun('owner/repo', runs, targets, { allGreen: true, readJobs });
  assert.deepEqual(calls, [1, 2], 'measure needs evidence for every green run it totals');
  calls.length = 0;
  await gateJobsByRun('owner/repo', runs, targets, { readJobs });
  assert.deepEqual(calls, [2], 'judge still reads only the latest evidence it uses');
});

test('the critical path names each job the next one waited for, and a skipped job is not on it', () => {
  const jobs = [job('plan', 0, 6, 16), job('decks', 0, 5, 12), job('unit (1/2)', 16, 22, 74), job('unit (2/2)', 16, 22, 50), job('test', 75, 81, 83)];
  assert.deepEqual(criticalPath(jobs), [
    { job: 'plan', queued_s: 6, ran_s: 10 },
    { job: 'unit (1/2)', queued_s: 6, ran_s: 52 },
    { job: 'test', queued_s: 6, ran_s: 2 },
  ]);
  jobs[0] = job('plan', 0, 0, 0, 'skipped');
  assert.deepEqual(criticalPath([jobs[0], job('unit (1/1)', 0, 5, 40), job('test', 40, 46, 48)]).map(s => s.job), ['unit (1/1)', 'test']);
});

test('the critical path ignores reused sibling jobs when a rerun resets their creation times', () => {
  const path = criticalPath([job('unit (1/3)', 100, 0, 50), job('unit (2/3)', 100, 0, 60), job('unit (3/3)', 100, 114, 160), job('test', 161, 165, 167)]);
  assert.deepEqual(path.map((step) => step.job), ['unit (3/3)', 'test']);
});

test('findings tell one slow test from an uneven split, with the seconds each would save', () => {
  const jobs = [job('plan', 0, 6, 16), job('unit (1/3)', 16, 20, 100), job('unit (2/3)', 16, 20, 60), job('unit (3/3)', 16, 20, 58), job('test', 101, 105, 107)];
  const one = { tests: [{ name: 'a long one', seconds: 74 }], files: {}, wall: 75 };
  assert.deepEqual(findings(jobs, { 'unit (1/3)': one }).findings, [
    { saves_s: 40, what: 'one test sets the pace of unit (1/3): a long one (74s)' },
    { saves_s: 16, what: 'every test machine waits for plan' },
  ]);
  const many = { tests: [{ name: 'short', seconds: 9 }], files: {}, wall: 75 };
  assert.match(findings(jobs, { 'unit (1/3)': many }).findings[0].what, /has more work than the others.*refresh the weights/);
});

test('next reads only the wall-critical unit machine log findings can use', () => {
  const jobs = [
    job('decks', 0, 5, 12),
    job('unit (1/3)', 16, 20, 60),
    job('unit (2/3)', 16, 20, 100),
    job('unit (3/3)', 16, 20, 120, 'skipped'),
    job('test', 101, 105, 107),
  ];
  assert.deepEqual(jobsNeedingLogs(jobs).map((row) => row.name), ['unit (2/3)']);
  assert.deepEqual(jobsNeedingLogs([jobs[0], jobs[4]]), []);
});

test('findings name a slow checkout instead of blaming tests for setup time', () => {
  const unitJob = (name, checkoutSeconds, testSeconds) => {
    let atSecond = 16;
    const step = (stepName, seconds) => {
      const started = atSecond;
      atSecond += seconds;
      return { name: stepName, started_at: time(started), completed_at: time(atSecond) };
    };
    const steps = [
      step('Set up job', 1),
      step('Run actions/checkout@v6', checkoutSeconds),
      step('Run selected tests', testSeconds),
      step('Complete job', 1),
    ];
    return { name, conclusion: 'success', created_at: time(16), started_at: time(16), completed_at: time(atSecond), steps };
  };
  const jobs = [
    unitJob('unit (1/3)', 170, 32),
    unitJob('unit (2/3)', 2, 50),
    unitJob('unit (3/3)', 2, 30),
    job('test', 220, 226, 228),
  ];
  const logs = { 'unit (1/3)': { tests: [{ name: 'short', seconds: 9 }], files: {}, wall: 32 } };
  assert.deepEqual(jobsNeedingLogs(jobs).map((row) => row.name), ['unit (1/3)']);
  const report = findings(jobs, logs);
  assert.deepEqual(report.findings, [
    { saves_s: 150, what: 'unit (1/3) spent 172s outside its test step, mostly Run actions/checkout@v6 (170s)' },
  ]);
});

test('findings count the finish lead of a late-starting dominant test', () => {
  const jobs = [
    job('unit (1/3)', 100, 105, 155),
    job('unit (2/3)', 0, 5, 50),
    job('unit (3/3)', 0, 5, 50),
  ];
  const log = { tests: [{ name: 'long', seconds: 40 }], files: {}, wall: 45 };
  const report = findings(jobs, { 'unit (1/3)': log });
  assert.equal(report.findings[0].saves_s, 40);
  assert.match(report.findings[0].what, /one test sets the pace of unit \(1\/3\): long/);
  const overlapped = { ...log, files: { 'slow.test.js': 40000, 'other.test.js': 39000 } };
  assert.equal(findings(jobs, { 'unit (1/3)': overlapped }).findings[0].saves_s, 1);
  const staggered = { ...log, files: { 'slow.test.js': 40000, 'other.test.js': 40000 }, fileEnds: { 'slow.test.js': 155, 'other.test.js': 100 } };
  assert.equal(findings(jobs, { 'unit (1/3)': staggered }).findings[0].saves_s, 40);
});

test('findings refresh weights when overloaded shards tie', () => {
  const jobs = [
    job('unit (1/4)', 0, 20, 100),
    job('unit (2/4)', 0, 20, 100),
    job('unit (3/4)', 0, 20, 60),
    job('unit (4/4)', 0, 20, 60),
  ];
  const log = { tests: [{ name: 'short', seconds: 9 }], files: {}, wall: 75 };
  assert.deepEqual(jobsNeedingLogs(jobs).map((row) => row.name), ['unit (1/4)']);
  const report = findings(jobs, { 'unit (1/4)': log });
  assert.equal(report.findings[0].saves_s, 40);
  assert.match(report.findings[0].what, /unit \(1\/4\) has more work than the others/);

  const staggeredJobs = [
    job('unit (1/4)', 0, 20, 100),
    job('unit (2/4)', 20, 40, 100),
    job('unit (3/4)', 0, 20, 60),
    job('unit (4/4)', 0, 20, 60),
  ];
  assert.equal(findings(staggeredJobs, { 'unit (1/4)': log }).findings[0].saves_s, 20);
});

test('a hosted log gives file times, top-level tests and the machine total', () => {
  const stamp = '2026-12-25T02:18:05.1418546Z ';
  const log = readLog(['ci-file-timing ["test/a.test.js",1200.4,true]', 'ci-file-timing ["test/broken.test.js",9,false]', '✔ outer (1500.5ms)', '  ✔ inner (3ms)', 'ℹ duration_ms 2000.5']
    .map(line => stamp + line).join('\n'));
  const ended = Date.parse(stamp.trim()) / 1000;
  assert.deepEqual(log, { tests: [{ name: 'outer', seconds: 1.5005 }], files: { 'test/a.test.js': 1200.4 }, fileEnds: { 'test/a.test.js': ended }, wall: 2.0005 });
});

test('a run log zip inflates a deflated top-level job log and ignores nested step copies', () => {
  const stamp = '2026-12-25T02:18:05.1418546Z ';
  const wanted = `${stamp}ci-file-timing ["test/a.test.js",1200,true]\n${stamp}✔ outer (1400ms)\n${stamp}ℹ duration_ms 2000\n`;
  const archive = makeZip([
    ['1_unit (2_3).txt', wanted],
    ['unit (2_3)/5_Run selected tests.txt', `${stamp}ci-file-timing ["test/duplicate.test.js",1,true]\n`],
  ]);
  const entries = zipTextEntries(archive);
  assert.equal(zipLogFileName('unit (2/3)'), 'unit (2_3).txt');
  assert.equal(logFromZip(entries, 'unit (2/3)'), wanted);
  assert.deepEqual(readLog(logFromZip(entries, 'unit (2/3)')), {
    tests: [{ name: 'outer', seconds: 1.4 }],
    files: { 'test/a.test.js': 1200 },
    fileEnds: { 'test/a.test.js': Date.parse(stamp.trim()) / 1000 },
    wall: 2,
  });
});

test('readLogs takes one archive request for a run and falls back only for a missing job log', async () => {
  const zipped = 'ci-file-timing ["test/a.test.js",1200,true]\nℹ duration_ms 2000\n';
  const loose = 'ci-file-timing ["test/b.test.js",1300,true]\nℹ duration_ms 2100\n';
  const archive = makeZip([['1_unit (1_2).txt', zipped]]);
  const calls = [];
  const fakeGh = async (args, options = {}) => {
    calls.push([args[0], Boolean(options.binary)]);
    if (args[0] === 'repos/owner/repo/actions/runs/123/logs') return archive;
    if (args[0] === 'repos/owner/repo/actions/jobs/22/logs') return loose;
    throw new Error(`unexpected ${args[0]}`);
  };
  const logs = await readLogs('owner/repo', [
    { ...job('unit (1/2)', 0, 1, 2), id: 11 },
    { ...job('unit (2/2)', 0, 1, 2), id: 22 },
  ], '123', { gh: fakeGh });
  assert.deepEqual(calls, [
    ['repos/owner/repo/actions/runs/123/logs', true],
    ['repos/owner/repo/actions/jobs/22/logs', false],
  ]);
  assert.deepEqual(logs, {
    'unit (1/2)': { tests: [], files: { 'test/a.test.js': 1200 }, fileEnds: {}, wall: 2 },
    'unit (2/2)': { tests: [], files: { 'test/b.test.js': 1300 }, fileEnds: {}, wall: 2.1 },
  });
});

test('new weights keep a split file whole, ignore small drift and never drop an unmeasured file', () => {
  const current = { 'test/big.test.js': 9000, 'test/big.part-2.test.js': 2000, 'test/steady.test.js': 1000, 'test/unseen.test.js': 700, 'test/slower.test.js': 1000 };
  const samples = [
    { 'test/big.test.js': 8000, 'test/big.part-2.test.js': 6000, 'test/steady.test.js': 1200 },
    { 'test/slower.test.js': 4000, 'test/new.test.js': 50 },
  ];
  assert.deepEqual(mergeWeights(current, samples, splitParent), {
    'test/big.part-2.test.js': 6000, 'test/big.test.js': 14000, 'test/new.test.js': 50, 'test/slower.test.js': 4000, 'test/steady.test.js': 1000, 'test/unseen.test.js': 700,
  });
});

test('the judge wants enough recent green runs, and only the newest count', () => {
  const targets = { lanes: [{ workflow: 'CI', events: ['pull_request'], target_s: 45, runs: 3 }] };
  const fast = [run(40, 'success', 'pull_request', 3000), run(44, 'success', 'pull_request', 2000), run(60, 'success', 'pull_request', 1000)];
  assert.equal(verdict([run(200, 'success', 'pull_request', 0), ...fast], targets)[0].pass, true);
  const rerun = { ...run(5, 'success', 'pull_request', 4000), created_at: time(500) };
  assert.equal(verdict([rerun, ...fast], targets)[0].median_s, 44, 'a rerun keeps its original place in the page order');
  assert.equal(verdict(fast.slice(0, 2), targets)[0].pass, false, 'two runs prove nothing');
  assert.equal(verdict([run(50, 'success', 'pull_request', 4000), run(50, 'success', 'pull_request', 5000), ...fast], targets)[0].pass, false);
});

test('a gate-job lane measures the answer to the release, not later asynchronous work', () => {
  const targets = { lanes: [{ workflow: 'Publish atris', events: ['push'], gate_job: 'publish', target_s: 60, runs: 2 }] };
  const publishRun = (id, start, end) => ({ ...run(end - start, 'success', 'push', start), id, name: 'Publish atris' });
  const runs = [publishRun(1, 100, 1000), publishRun(2, 200, 2000)];
  const jobsByRun = new Map([[1, [job('publish', 101, 102, 155), job('mcp-registry', 155, 156, 995)]],
    [2, [job('publish', 201, 202, 260), job('mcp-registry', 260, 261, 1995)]]]);
  assert.deepEqual(verdict(runs, targets, jobsByRun), [{ lane: 'Publish atris / push through publish', target_s: 60, median_s: 55, runs: 2, pass: true }]);
  const missing = verdict(runs, targets)[0];
  assert.equal(missing.runs, 0);
  assert.equal(missing.pass, false, 'a missing gate job is no evidence of speed');
  const retryLane = { lanes: [{ ...targets.lanes[0], runs: 1 }] };
  const retried = publishRun(3, 300, 400);
  const reused = new Map([[3, [job('publish', 100, 101, 200)]]]);
  assert.equal(verdict([retried], retryLane, reused)[0].pass, false, 'a gate reused from before a retry is no evidence of speed');
});

test('a workflow run read stops as soon as its lane has enough green runs', async () => {
  const page = Array.from({ length: 100 }, (_, id) => ({ ...run(10, id < 2 ? 'success' : 'failure'), id }));
  const calls = [];
  const read = async (args) => {
    calls.push(args[0]);
    return JSON.stringify({ workflow_runs: page });
  };
  await listRuns('owner/repo', 30, Date.UTC(2026, 11, 29), { workflow: 'publish.yml', read, enough: (rows) => rows.filter((row) => row.conclusion === 'success').length === 2 });
  assert.deepEqual(calls, ['repos/owner/repo/actions/workflows/publish.yml/runs?per_page=100&page=1&created=>=2026-11-29']);
});

test('the judge reads each workflow once and waits for every lane using it', async () => {
  const targets = { lanes: [
    { workflow: 'CI', workflow_file: 'ci.yml', events: ['pull_request'], target_s: 45, runs: 1 },
    { workflow: 'CI', workflow_file: 'ci.yml', events: ['workflow_dispatch'], target_s: 60, runs: 1 },
    { workflow: 'Publish atris', workflow_file: 'publish.yml', events: ['push'], target_s: 90, runs: 1 },
  ] };
  const calls = [];
  await runsForJudge('owner/repo', targets, 30, { readRuns: async (repo, days, now, options) => {
    calls.push(options);
    return [];
  } });
  assert.deepEqual(calls.map((call) => call.workflow).sort(), ['ci.yml', 'publish.yml']);
  const ci = calls.find((call) => call.workflow === 'ci.yml');
  assert.equal(ci.enough([run(10), run(10, 'success', 'workflow_dispatch')]), true);
  assert.equal(ci.enough([run(10)]), false);
});
