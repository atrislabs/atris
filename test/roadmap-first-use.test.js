'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { check, latest } = require('../lib/element-check');
const { validQuestion } = require('../lib/adapter-block');
const { week } = require('../lib/roadmap-first-use');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'weekly-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const run = { id: 5, run_attempt: 1, head_sha: 'b'.repeat(40), head_branch: 'master',
    event: 'schedule', path: '.github/workflows/first-use.yml', created_at: new Date().toISOString(),
    repository: { full_name: 'atrislabs/atris' }, status: 'completed', conclusion: 'success' };
  const passed = { status: 'completed', conclusion: 'success' };
  const job = { ...passed, id: 79, run_id: 5, run_attempt: 1, head_sha: run.head_sha, name: 'announcement',
    steps: ['Run actions/checkout@v6', 'Run actions/setup-node@v6', 'Install from npm and check the first announcement']
      .map((name, i) => ({ ...passed, name, number: i + 2 })) };
  const state = { root, run, job, calls: [], output: [],
    annotations: [{ annotation_level: 'notice', title: 'Atris first task',
      message: 'run 5 attempt 1 npm 3.103.1 market.html sha256 ' + 'a'.repeat(64) + ' portrait ok landscape clipped' }],
    history: { total_count: 1, workflow_runs: [run] }, jobs: { total_count: 1, jobs: [job] } };
  const runCheck = (cmd, args) => {
    state.calls.push([cmd, ...args]);
    state.onCheck?.();
    if (cmd === 'git') {
      const stdout = args.slice(4).map(file => {
        const data = fs.readFileSync(path.join(__dirname, '..', file));
        if (state.changedFile === file) return "100644 blob " + "b".repeat(40) + "\t" + file;
        const hash = require('node:crypto').createHash('sha1').update('blob ' + data.length + '\0').update(data).digest('hex');
        return '100644 blob ' + hash + '\t' + file;
      }).join('\n');
      return { status: 0, stdout: state.changed ? stdout + 'changed' : stdout };
    }
    if (args.at(-1).includes('/annotations?')) return { status: 0, stdout: JSON.stringify(state.annotations) };
    const history = args.at(-1).includes('/workflows/');
    if (!history && state.race) run.run_attempt++;
    return { status: 0, stdout: JSON.stringify(history ? state.history : state.jobs) };
  };
  state.execute = (...args) => check(['first-use', ...args], { root, deps: { runCheck, log: x => state.output.push(x) } });
  return state;
}

test('weekly first task accepts only the fixed scheduled job with the reviewed browser and install steps', async t => {
  const f = fixture(t);
  assert.equal(await f.execute(), 0);
  assert.equal(latest(f.root)[0].verdict, 'passed');
  assert.equal(f.calls.length, 5);
  assert.deepEqual(f.calls[0], ['gh', 'api', '--hostname', 'github.com',
    'repos/atrislabs/atris/actions/workflows/first-use.yml/runs?branch=master&event=schedule&per_page=1']);
  assert.deepEqual(f.calls[1].slice(0, 5), ['git', '--no-replace-objects', 'ls-tree', f.run.head_sha, '--']);
  assert.match(f.calls[2].at(-1), /\/runs\/5\/attempts\/1\/jobs\?/);
  assert.equal(f.calls[3].at(-1), 'repos/atrislabs/atris/check-runs/79/annotations?per_page=100');
  assert.deepEqual(f.calls[4], f.calls[0]);
  f.job.steps.at(-1).conclusion = 'skipped';
  assert.equal(await f.execute(), 1);
  assert.equal(latest(f.root)[0].verdict, 'failed');
  f.job.steps.at(-1).conclusion = 'success';
  f.job.run_attempt++;
  assert.equal(await f.execute(), 1);
  f.job.run_attempt--;
  f.changed = true;
  assert.equal(await f.execute(), 1);
  assert.match(latest(f.root)[0].detail, /files need review/);
});

test('manual, foreign, missing and unstable runs cannot substitute for a scheduled first task', async t => {
  const f = fixture(t);
  assert.equal(await f.execute('other/project'), 2);
  assert.equal(f.calls.length, 0);
  assert.equal(validQuestion({ adapter: 'github', query: { repo: 'other/project', audit: 'first-use', workflow: 'first-use.yml' } }), false);
  f.history.workflow_runs = [];
  assert.equal(await f.execute(), 2);
  f.history.total_count = 0;
  assert.equal(await f.execute(), 1);
  assert.match(f.output.at(-1), /No scheduled run/);
  f.history = { total_count: 1, workflow_runs: [f.run] };
  for (const change of [{ event: 'workflow_dispatch' }, { path: 'ci.yml' }, { head_branch: 'review' },
    { repository: { full_name: 'other/project' } }, { head_sha: '--help' }]) {
    f.history.workflow_runs = [{ ...f.run, ...change }];
    assert.equal(await f.execute(), 2);
    assert.equal(latest(f.root)[0].verdict, 'unknown');
  }
  f.history.workflow_runs = [f.run];
  f.race = true;
  assert.equal(await f.execute(), 2);
});

test('rechecking a week-old run cannot renew the weekly result', async t => {
  const f = fixture(t);
  const at = Date.now() - week + 60000;
  f.run.created_at = new Date(at).toISOString();
  assert.equal(await f.execute(), 0);
  assert.equal(latest(f.root, at + week)[0].verdict, 'stale');
  f.run.created_at = new Date(at - 120000).toISOString();
  assert.equal(await f.execute(), 2);
  assert.equal(latest(f.root)[0].verdict, 'stale');
});

test('weekly evidence binds the package and saved HTML to one attempt without copying unrelated annotations', async t => {
  const f = fixture(t);
  const [note] = f.annotations;
  f.annotations.push({ annotation_level: 'warning', message: 'private data' });
  assert.equal(await f.execute('--json'), 0);
  const record = JSON.parse(f.output.at(-1));
  assert.deepEqual(record.observation.rows[0].job.receipt, {
    run: 5, attempt: 1, version: '3.103.1', html_sha256: 'a'.repeat(64), portrait: 'ok', landscape: 'clipped',
  });
  assert.doesNotMatch(JSON.stringify(record), /private data/);
  assert.match(latest(f.root)[0].detail, /npm 3\.103\.1.*landscape clipped/);
  assert.equal(await f.execute(), 0);
  assert.match(f.output.at(-1), /npm 3\.103\.1.*landscape clipped/);
  for (const notes of [[], [note,note], [{ ...note, annotation_level: 'warning' }],
    ...[['attempt 1','attempt 2'], ['run 5','run 6'], ['3.103.1','private data'], ['aaaa','xyz'],
      ['landscape clipped','landscape unknown']].map(([from,to]) => [{ ...note, message: note.message.replace(from,to) }])]) {
    f.annotations = notes;
    assert.equal(await f.execute(), 1);
    assert.match(latest(f.root)[0].detail, /announcement receipt/);
  }
  f.annotations = Array(100).fill({}).concat(note);
  assert.equal(await f.execute(), 2);
  f.job.id = '../other';
  assert.equal(await f.execute(), 2);
});

test('weekly checks require one ordered checkout, setup and install in the recorded job', async t => {
  const f = fixture(t);
  const [checkout, setup, install] = f.job.steps;
  for (const invalid of [
    [install, setup, checkout],
    [checkout, install],
    [checkout, setup, setup, install],
    [checkout, setup, { ...install, number: setup.number }],
    [checkout, { ...setup, number: 9 }, install],
    [checkout, setup, { ...install, number: null }],
  ]) {
    f.job.steps = invalid;
    assert.equal(await f.execute(), 1);
    assert.equal(latest(f.root)[0].verdict, 'failed');
    assert.match(latest(f.root)[0].detail, /steps/);
  }
});

test('weekly receipts retain required step numbers and omit unrelated job text', async t => {
  const f = fixture(t);
  const extra = { status: 'completed', conclusion: 'success', name: 'private runner detail', number: 1 };
  f.job.steps[2].number = 6;
  f.job.steps.unshift(extra);
  f.job.steps.push({ ...extra, number: 7 });
  assert.equal(await f.execute('--json'), 0);
  const receipt = f.output.at(-1);
  assert.doesNotMatch(receipt, /private runner detail/);
  const row = JSON.parse(receipt).observation.rows[0];
  assert.deepEqual(row.job.steps.map(step => step.number), [2, 3, 6]);
  assert.equal(latest(f.root)[0].verdict, 'passed');
});

test('weekly evidence requires the reviewed Chrome launcher and visibility check', async t => {
  const f = fixture(t);
  for (const file of ['lib/headless-chrome.js', 'test/helpers/first-card.js']) {
    f.changedFile = file;
    assert.equal(await f.execute(), 1, file);
    assert.match(latest(f.root)[0].detail, /files need review/);
  }
});

test('compare a private announcement with the scheduled file without storing local details', async t => {
  const f = fixture(t);
  const html = '<h1>Saturday market</h1>';
  const file = path.join(f.root, 'private-attempt.html');
  const digest = value => require('node:crypto').createHash('sha256').update(value).digest('hex');
  f.annotations[0].message = f.annotations[0].message.replace('a'.repeat(64), digest(html));
  fs.writeFileSync(file, html);
  const run = () => f.execute('--compare', 'private-attempt.html', '--json');
  assert.equal(await run(), 0);
  const result = () => JSON.parse(f.output.at(-1));
  assert.equal(result().comparison, 'match');
  assert.equal(result().weekly.passed, true);
  assert.equal(result().recording_review, 'required');
  assert.equal(await f.execute('--compare', file), 0);
  assert.match(f.output.at(-1), /matches.*landscape clipped.*review/i);
  fs.appendFileSync(file, 'Private note');
  assert.equal(await run(), 1);
  assert.equal(result().comparison, 'different');
  assert.equal(latest(f.root)[0].verdict, 'passed');
  const cache = fs.readFileSync(path.join(f.root, '.atris/state/element-check-first-use.json'), 'utf8');
  for (const privateValue of ['private-attempt', 'Private note', digest(html + 'Private note')]) {
    assert.ok(!cache.includes(privateValue));
    assert.ok(!f.output.join('').includes(privateValue));
  }
  assert.ok(!cache.includes('comparison'));
  fs.writeFileSync(file, html);
  f.history = { total_count: 0, workflow_runs: [] };
  assert.equal(await run(), 1);
  assert.equal(result().comparison, 'unverified');
  f.history = { total_count: 1, workflow_runs: [f.run] };
  f.run.created_at = new Date(Date.now() - week - 1000).toISOString();
  assert.notEqual(await run(), 0);
  assert.equal(result().comparison, 'unverified');
});

test('first task comparison refuses missing, oversized or linked files before contacting GitHub', async t => {
  const f = fixture(t);
  const file = path.join(f.root, 'market.html');
  const reject = async (...args) => assert.equal(await f.execute('--compare', ...args), 2);
  await reject();
  await reject(file);
  await reject(file, file);
  fs.writeFileSync(file, 'x');
  fs.symlinkSync(file, file + '.html');
  await reject(file + '.html');
  fs.truncateSync(file, 2 * 1024 * 1024);
  await reject(file);
  assert.equal(f.calls.length, 0);
});

test('an announcement changed while GitHub responds cannot earn a match', async t => {
  const f = fixture(t);
  const file = path.join(f.root, 'market.html');
  const html = '<h1>Saturday market</h1>';
  fs.writeFileSync(file, html);
  const hash = require('node:crypto').createHash('sha256').update(html).digest('hex');
  f.annotations[0].message = f.annotations[0].message.replace('a'.repeat(64), hash);
  f.onCheck = () => fs.writeFileSync(file, 'changed');
  assert.equal(await f.execute('--compare', file, '--json'), 2);
  const result = JSON.parse(f.output.at(-1));
  assert.equal(result.weekly.passed, true);
  assert.equal(result.comparison, 'unverified');
  assert.ok(!JSON.stringify(f.calls).includes(file));
});
