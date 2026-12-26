'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { project } = require('./helpers/feed-project');
const { check, latest } = require('../lib/element-check');

const tree = [
  '100644 blob f499841f37506dc463de950633fc4aab99daed10\t.github/workflows/ci.yml',
  '100644 blob e2446b12812fb60b14bff7a2de2ec4fd94b5edf5\tscripts/ci-test-plan.js',
  '100644 blob 0b81cef688e0bb160270b3037a660a614edc7357\tscripts/ci-test-shard.js',
];
function steps(name) {
  const action = name === 'decks' ? 'Lint shipped deck specs' : 'Run selected tests';
  const labels = name === 'plan' ? [] : name === 'test' ? ['All checks passed'] :
    ['Run actions/checkout@v6', 'Check preinstalled Node', 'Run actions/setup-node@v6', action];
  return labels.map((name, i) => ({ name, number: i+2, status: 'completed',
    conclusion: name === 'Run actions/setup-node@v6' ? 'skipped' : 'success' }));
}

function fixture(t) {
  const { root } = project(t);
  const runs = Array.from({ length: 20 }, (_, i) => ({ id: 40 - i, run_number: 80 - i, run_attempt: 1, status: 'completed',
    repository: { full_name: 'atrislabs/atris' }, event: i === 1 ? 'pull_request' : 'workflow_dispatch',
    head_branch: i === 1 ? 'feature' : 'master', head_sha: String(40 - i).padStart(40, '0'), conclusion: 'success' }));
  const jobs = runs.map(r => {
    const n = r.event === 'pull_request' ? 12 : 30;
    return ['plan', 'decks', 'test', ...Array.from({length:n}, (_,i) => 'unit (' + (i+1) + '/' + n + ')')]
      .map(name => ({ name, steps: steps(name), head_sha: r.head_sha, run_attempt: 1, run_id: r.id, status: 'completed',
        conclusion: name === 'plan' ? 'skipped' : 'success' }));
  });
  const state = { runs, jobs, root, reads: 0, tree: [...tree] };
  const runCheck = (cmd, args) => {
    if (cmd === 'git') return { status: state.noCommit ? 1 : 0, stdout: state.tree.join('\n')+'\n' };
    const endpoint = args.at(-1);
    if (endpoint.includes('ci.yml/runs?per_page=')) {
      const limit = Number(endpoint.split('=').at(-1));
      state.reads++;
      if (state.change && state.reads === 2) runs[0].run_attempt++;
      return { status: 0, stdout: JSON.stringify({ total_count: runs.length, workflow_runs: runs.slice(0,limit) }) };
    }
    if (endpoint.includes('/annotations')) {
      state.annotationRequest = endpoint;
      return { status: state.unavailable ? 1 : 0, stdout: JSON.stringify(state.annotations) };
    }
    const id = endpoint.match(/runs\/(\d+)\/attempts\/1\/jobs\?per_page=100$/)?.[1];
    const list = jobs[40 - Number(id)];
    return { status: 0, stdout: JSON.stringify({ total_count: list.length + (state.partial ? 1 : 0), jobs: list }) };
  };
  state.lines = [];
  state.run = (json = true) => check(json ? ['roadmap-ci','--json'] : ['roadmap-ci'], {
    root, deps: { runCheck, log: s => { if (json) state.reply = JSON.parse(s); else state.lines.push(s); } },
  });
  return state;
}

test('a full first-attempt streak requires the master and pull request matrices', async t => {
  const x = fixture(t);
  assert.equal(await x.run(), 0);
  assert.equal(latest(x.root)[0].value,20);
  const record = x.reply;
  record.observation.rows[0].jobs.pop();
  fs.writeFileSync(path.join(x.root,'.atris/state/element-check-roadmap-ci.json'),JSON.stringify(record));
  assert.deepEqual(latest(x.root), []);
});

test('an overall green run with missing, skipped, duplicate or unrelated jobs breaks the streak', async t => {
  for (const change of [jobs => jobs.pop(), jobs => { jobs[3].conclusion='skipped'; },
    jobs => { jobs[4]=jobs[3]; }, jobs => { jobs[1].head_sha='a'.repeat(40); },
    jobs => { jobs[1].run_attempt=2; }, jobs => { jobs[1].run_id=40; }]) {
    const x = fixture(t);
    change(x.jobs[1]);
    assert.equal(await x.run(), 1);
    assert.equal(x.reply.observation.value,1);
  }
});

test('changed CI files, a retry and a moving snapshot cannot produce a pass', async t => {
  const x = fixture(t);
  x.tree.pop();
  assert.equal(await x.run(),1);
  assert.equal(x.reply.observation.value,0);
  x.tree = tree;
  x.runs[2].run_attempt=2;
  assert.equal(await x.run(),1);
  assert.equal(x.reply.observation.value,2);
  x.change=true;
  x.reads=0;
  assert.equal(await x.run(),2);
  assert.equal(latest(x.root)[0].verdict,'unknown');
});

test('a missing commit, partial jobs or gap in history retires the previous pass', async t => {
  const x = fixture(t);
  assert.equal(await x.run(), 0);
  for (const flag of ['noCommit', 'partial']) {
    x[flag] = true;
    assert.equal(await x.run(), 2);
    assert.equal(latest(x.root)[0].verdict, 'unknown');
    x[flag] = false;
  }
  x.runs[2].run_number--;
  assert.equal(await x.run(), 2);
  assert.equal(latest(x.root)[0].verdict, 'unknown');
});

test('the CLI explains the first missed run without printing job details', async t => {
  const x = fixture(t);
  x.runs[3].run_attempt = 2;
  assert.equal(await x.run(false), 1);
  assert.match(x.lines[0], /3 of 20/);
  assert.equal(x.lines[1], 'Stopped at run 37 because it was retried.');
});

function start(x, status = 'in_progress') {
  const first = x.runs[0];
  x.runs.unshift({ ...first, id: first.id + 1, run_number: first.run_number + 1, status, conclusion: null });
}

test('pending runs preserve twenty verified results without approving the goal', async t => {
  const x = fixture(t);
  start(x);
  start(x, 'queued');
  assert.equal(await x.run(), 2);
  assert.equal(x.reply.passed, false);
  assert.equal(x.reply.verdict, 'pending');
  assert.equal(x.reply.observation.value, 20);
  assert.deepEqual(x.reply.observation.pending.map(r => r.id), [42,41]);
  const [saved] = latest(x.root);
  assert.equal(saved.verdict, 'pending');
  assert.equal(saved.value, 20);
  const { loopLines, loopSnapshot } = require('../lib/element-loops');
  assert.match(loopLines(loopSnapshot(x.root)).join(' '), /2 runs pending.*20 of 20/);
  assert.equal(latest(x.root, Date.parse(saved.expires_at))[0].verdict, 'stale');
  assert.equal(await x.run(false), 2);
  assert.match(x.lines.join(' '), /20 of 20.*2 runs pending/);
  x.runs[0].status = 'completed';
  x.runs[0].conclusion = 'failure';
  assert.equal(await x.run(), 1);
  assert.equal(x.reply.observation.value, 0);
});

test('only consecutive unfinished first attempts at the front can be set aside', async t => {
  const x = fixture(t);
  start(x);
  x.runs[4].status = 'in_progress';
  x.runs[4].conclusion = null;
  assert.equal(await x.run(), 2);
  assert.equal(x.reply.observation.value, 3);
  x.runs[0].run_attempt = 2;
  assert.equal(await x.run(), 1);
  assert.equal(x.reply.observation.value, 0);
});

test('pending history must join the checked runs without gaps or duplicate ids', async t => {
  const x = fixture(t);
  start(x);
  x.runs[0].run_number++;
  assert.equal(await x.run(), 2);
  assert.equal(x.reply.verdict, 'unknown');
  x.runs[0].run_number--;
  x.runs[0].id = x.runs[1].id;
  assert.equal(await x.run(), 2);
  assert.equal(x.reply.verdict, 'unknown');
});

test('a green job must have run the required steps once and in order', async t => {
  for (const change of [
    jobs => { jobs[3].steps.at(-1).conclusion = 'skipped'; },
    jobs => { jobs[1].steps.pop(); },
    jobs => { jobs[2].steps[0].status = 'in_progress'; },
    jobs => { jobs[3].steps.push(jobs[3].steps.at(-1)); },
    jobs => { jobs[1].steps.reverse(); },
    jobs => { jobs[3].steps.at(-1).number = 1; },
    jobs => { jobs[1].steps[0].conclusion = 'failure'; },
  ]) {
    const x = fixture(t);
    change(x.jobs[1]);
    assert.equal(await x.run(), 1);
    assert.equal(x.reply.observation.value, 1);
  }
});

test('missing step evidence retires a saved pass and the optional Node setup may run', async t => {
  const x = fixture(t);
  x.jobs[0][3].steps[2].conclusion = 'success';
  assert.equal(await x.run(), 0);
  const record = x.reply;
  delete record.observation.rows[0].jobs[3].steps;
  fs.writeFileSync(path.join(x.root,'.atris/state/element-check-roadmap-ci.json'), JSON.stringify(record));
  assert.deepEqual(latest(x.root), []);
  delete x.jobs[0][3].steps;
  assert.equal(await x.run(), 2);
  assert.equal(latest(x.root)[0].verdict, 'unknown');
});

test('Element explains a green manual run outside master without echoing branch text', async t => {
  const x = fixture(t);
  x.runs[0].head_branch = 'other/private-notes';
  assert.equal(await x.run(), 1);
  const [saved] = latest(x.root);
  assert.equal(saved.value, 0);
  assert.equal(saved.detail, 'Run #80 passed. Manual runs count only on master.');
  const { loopLines, loopSnapshot } = require('../lib/element-loops');
  const text = loopLines(loopSnapshot(x.root)).join('\n');
  assert.ok(text.includes(saved.detail));
  assert.doesNotMatch(text, /private-notes/);
  assert.equal(await x.run(false), 1);
  assert.match(x.lines.join(' '), /Manual runs count only on master/);
});

test('the card names the first interrupted run and keeps pending and expired states distinct', async t => {
  const x = fixture(t);
  x.runs[3].run_attempt = 2;
  x.runs[4].conclusion = 'failure';
  assert.equal(await x.run(), 1);
  const [saved] = latest(x.root);
  assert.equal(saved.detail, 'Stopped at run #77 because it was retried.');
  assert.equal(latest(x.root, Date.parse(saved.expires_at))[0].detail, undefined);
  start(x);
  assert.equal(await x.run(), 2);
  assert.equal(latest(x.root)[0].detail, undefined);
});

test('Element separates a short history from a failed run and a complete streak', async t => {
  const x = fixture(t);
  assert.equal(await x.run(), 0);
  assert.equal(latest(x.root)[0].detail, undefined);
  x.runs.length = 3;
  assert.equal(await x.run(), 1);
  assert.equal(latest(x.root)[0].detail, 'Fewer than 20 runs are available.');
  x.runs[2].conclusion = 'failure';
  assert.equal(await x.run(), 1);
  assert.equal(latest(x.root)[0].detail, 'Stopped at run #78 because it did not pass.');
});

test('a retry or failure on another branch takes priority over the manual run explanation', async t => {
  const x = fixture(t);
  x.runs[0].head_branch = 'feature';
  x.runs[0].conclusion = 'failure';
  assert.equal(await x.run(), 1);
  assert.equal(latest(x.root)[0].detail, 'Stopped at run #80 because it did not pass.');
  x.runs[0].conclusion = 'success';
  x.runs[0].run_attempt = 2;
  assert.equal(await x.run(), 1);
  assert.equal(latest(x.root)[0].detail, 'Stopped at run #80 because it was retried.');
});

function failedUnit(t) {
  const x = fixture(t);
  x.runs[2].conclusion = 'failure';
  const job = x.jobs[2][11];
  Object.assign(job, { id: 123, conclusion: 'failure',
    check_run_url: 'https://api.github.com/repos/atrislabs/atris/check-runs/123' });
  job.steps.at(-1).conclusion = 'failure';
  x.annotations = [{ path: '.github', message: 'private output' }, {
    annotation_level: 'failure', path: 'test/idea-ledger.test.js', start_line: 199, message: 'private output',
    blob_href: 'https://github.com/atrislabs/atris/blob/' + job.head_sha + '/test/idea-ledger.test.js',
  }];
  return x;
}

test('Element points to the failed unit and test line without saving logs or changing the streak', async t => {
  const x = failedUnit(t);
  assert.equal(await x.run(), 1);
  assert.equal(x.reply.observation.value, 2);
  assert.equal(x.annotationRequest, 'repos/atrislabs/atris/check-runs/123/annotations?per_page=100');
  assert.doesNotMatch(JSON.stringify(x.reply), /private output/);
  const detail = 'Run #78 failed in unit 9 of 30. Check test/idea-ledger.test.js line 199.';
  assert.equal(latest(x.root)[0].detail, detail);
  const { loopSnapshot, loopLines } = require('../lib/element-loops');
  assert.ok(loopLines(loopSnapshot(x.root)).join(' ').includes(detail));
  assert.equal(await x.run(false), 1);
  assert.ok(x.lines.includes(detail.replace('#78', '38')));
  x.reply.observation.rows[2].failure.path = '../private-file';
  fs.writeFileSync(path.join(x.root,'.atris/state/element-check-roadmap-ci.json'),JSON.stringify(x.reply));
  assert.equal(latest(x.root)[0].detail, 'Run #78 failed in unit 9 of 30.');
});

test('unavailable or unrelated annotations never replace a confirmed failure', async t => {
  const x = failedUnit(t);
  for (const patch of [{ blob_href: 'https://example.org' }, { start_line: -1 },
    { path: 'test/../private.test.js' }, { annotation_level: 'warning' }]) {
    const original = x.annotations[1];
    x.annotations[1] = { ...original, ...patch };
    assert.equal(await x.run(), 1);
    assert.equal(latest(x.root)[0].detail, 'Run #78 failed in unit 9 of 30.');
    x.annotations[1] = original;
  }
  x.unavailable = true;
  assert.equal(await x.run(), 1);
  assert.equal(latest(x.root)[0].detail, 'Run #78 failed in unit 9 of 30.');
  for (const patch of [{ run_id: 37 }, { run_attempt: 2 }, { head_sha: x.runs[0].head_sha },
    { name: 'unit (31/30)' }, { check_run_url: 'https://example.org' }]) {
    const job = x.jobs[2][11];
    x.jobs[2][11] = { ...job, ...patch };
    delete x.annotationRequest;
    assert.equal(await x.run(), 1);
    assert.equal(x.annotationRequest, undefined);
    assert.equal(latest(x.root)[0].detail, 'Stopped at run #78 because it did not pass.');
    x.jobs[2][11] = job;
  }
});

test('a failed pull request shows only its unit and never requests annotation content', async t => {
  const x = fixture(t);
  x.runs[1].conclusion = 'failure';
  Object.assign(x.jobs[1][3], { id: 123, conclusion: 'failure',
    check_run_url: 'https://api.github.com/repos/atrislabs/atris/check-runs/123' });
  x.jobs[1][3].steps.at(-1).conclusion = 'failure';
  assert.equal(await x.run(), 1);
  assert.equal(latest(x.root)[0].detail, 'Run #79 failed in unit 1 of 12.');
  assert.equal(x.annotationRequest, undefined);
  x.jobs[1][3].steps.at(-1).conclusion = 'skipped';
  assert.equal(await x.run(), 1);
  assert.equal(latest(x.root)[0].detail, 'Stopped at run #79 because it did not pass.');
});

test('unknown CI checks explain the recovery on the card and CLI without carrying forward a score', async t => {
  for (const [flag, reason, match] of [
    ['change', 'history_changed', /run list changed/i],
    ['noCommit', 'missing_commit', /fetch commit 000000000 /i],
    ['partial', 'incomplete_jobs', /job list was incomplete/i],
    ['gap', 'incomplete_history', /run history was incomplete/i],
  ]) {
    const x = fixture(t);
    assert.equal(await x.run(), 0);
    x.reads = 0;
    x[flag] = true;
    if (flag === 'gap') x.runs[2].run_number--;
    assert.equal(await x.run(), 2);
    assert.equal(x.reply.reason, reason);
    if (flag === 'noCommit') assert.equal(x.reply.commit, x.runs[0].head_sha);
    assert.equal(x.reply.observation, null);
    assert.equal(x.reply.passed, false);
    const [card] = latest(x.root);
    assert.equal(card.verdict, 'unknown');
    assert.equal(card.value, null);
    assert.match(card.detail, match);
    x.reads = 0;
    assert.equal(await x.run(false), 2);
    assert.ok(x.lines.includes(card.detail));
    const file = path.join(x.root,'.atris/state/element-check-roadmap-ci.json');
    fs.writeFileSync(file, JSON.stringify({ ...x.reply, reason: '__proto__', commit: 'private input' }));
    assert.equal(latest(x.root)[0].detail, undefined);
  }
});

test('a GitHub access failure never copies private diagnostic text into Element', async t => {
  const { root } = project(t);
  const lines = [];
  const deps = { runCheck: () => ({ status: 1, stderr: 'private provider diagnostic' }), log: line => lines.push(line) };
  assert.equal(await check(['roadmap-ci', '--json'], { root, deps }), 2);
  assert.equal(JSON.parse(lines[0]).reason, 'github_unavailable');
  assert.match(latest(root)[0].detail, /gh access/);
  const file = path.join(root, '.atris/state/element-check-roadmap-ci.json');
  assert.doesNotMatch(lines[0] + fs.readFileSync(file, 'utf8'), /private provider diagnostic/);
  fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(lines[0]), reason: 'missing_commit', commit: 'private input' }));
  assert.equal(latest(root)[0].detail, undefined);
  deps.runCheck = () => { throw Error('private provider diagnostic'); };
  assert.equal(await check(['roadmap-ci', '--json'], { root, deps }), 2);
  assert.equal(JSON.parse(lines[1]).reason, undefined);
  assert.doesNotMatch(lines[1], /private provider diagnostic/);
});
