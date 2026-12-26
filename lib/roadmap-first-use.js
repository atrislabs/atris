'use strict';

const { repo } = require('./roadmap-ci');
const workflow = '.github/workflows/first-use.yml';
const source = 'https://github.com/' + repo + '/actions/workflows/first-use.yml';
const week = 7 * 86400000;
// Reviewed install, card command and offline file navigation with phone diagnostics.
// A changed task needs a new comparison with the recorded human attempt.
const files = [
  '100644 blob a32aa12b321f816cddf2bc8f2a3d0829f1093c42\t' + workflow,
  '100644 blob 86757d40bb39dcab703870942583de477ecffd45\tscripts/check-published-card.sh',
  '100644 blob cfc3e53d4037d11f0a1d2164310d3dac196d069d\tscripts/gm-phone-trace.js',
  '100644 blob e114b25939fce8e3573ede6b7f0f54301ca4f792\ttest/helpers/first-card.js',
];
const steps = ['Run actions/checkout@v6', 'Run actions/setup-node@v6', 'Install from npm and check the first announcement'];
const positive = n => Number.isSafeInteger(n) && n > 0;

function validate(data) {
  if (data.source !== source || !Array.isArray(data.rows) || data.rows.length > 1) throw Error('invalid weekly source');
  const row = data.rows[0];
  if (data.rows.length && (!positive(row?.id) || !positive(row.attempt) || row.repo !== repo ||
      row.path !== workflow || row.event !== 'schedule' || row.branch !== 'master' ||
      typeof row.sha !== 'string' || !/^[a-f0-9]{40}$/.test(row.sha) ||
      !Number.isFinite(Date.parse(row.created)) || Date.parse(row.created) > Date.now())) {
    throw Error('invalid scheduled run');
  }
}

function detail({ rows }) {
  const row = rows[0];
  if (!row) return 'No scheduled run yet';
  const label = 'Run ' + row.id + ' · ';
  if (row.status !== 'completed') return label + 'unfinished';
  if (row.conclusion !== 'success') return label + 'did not pass';
  if (row.tree !== files.join('\n')) return label + 'task files need review';
  const job = row.job;
  if (job?.name !== 'announcement' || job.run_id !== row.id || job.head_sha !== row.sha ||
      job.run_attempt !== row.attempt || job.status !== 'completed' || job.conclusion !== 'success' ||
      !Array.isArray(job.steps) || !steps.every(name => {
        const matches = job.steps.filter(s => s.name === name);
        return matches.length === 1 && matches[0].status === 'completed' && matches[0].conclusion === 'success';
      })) return label + 'missing successful install or browser check';
  return '';
}

function inspect(run, root) {
  const read = endpoint => {
    const result = run('gh', ['api', '--hostname', 'github.com', 'repos/' + repo + '/actions/' + endpoint],
      { encoding: 'utf8', timeout: 20000 });
    if (result.status !== 0 || result.error || result.signal) throw Error('GitHub unavailable');
    return JSON.parse(result.stdout);
  };
  function history() {
    const { total_count, workflow_runs } = read('workflows/first-use.yml/runs?branch=master&event=schedule&per_page=1');
    if (!Number.isSafeInteger(total_count) || total_count < 0 || !Array.isArray(workflow_runs) ||
        workflow_runs.length !== Math.min(1, total_count)) throw Error('incomplete history');
    const rows = workflow_runs.map(r => ({ id: r.id, repo: r.repository?.full_name, path: r.path,
      event: r.event, branch: r.head_branch, attempt: r.run_attempt, sha: r.head_sha,
      created: r.created_at, status: r.status, conclusion: r.conclusion }));
    validate({ source, rows });
    return rows;
  }
  const rows = history();
  const row = rows[0];
  if (row?.status === 'completed' && row.conclusion === 'success') {
    const tree = run('git', ['--no-replace-objects', 'ls-tree', row.sha, '--', ...files.map(f => f.split('\t')[1])],
      { cwd: root, encoding: 'utf8', timeout: 5000, env: { ...process.env, GIT_NO_LAZY_FETCH: '1' } });
    if (tree.status !== 0 || tree.signal || tree.error) throw Error('missing local commit');
    const { jobs, total_count } = read('runs/' + row.id + '/attempts/' + row.attempt + '/jobs?per_page=100');
    if (total_count !== 1 || !Array.isArray(jobs) || jobs.length !== 1) throw Error('unexpected weekly jobs');
    const { name, run_id, run_attempt, head_sha, status, conclusion, steps } = jobs[0];
    if (JSON.stringify(history()) !== JSON.stringify(rows)) throw Error('scheduled run changed');
    row.tree = tree.stdout.trimEnd();
    row.job = { name, run_id, run_attempt, head_sha, status, conclusion,
      steps: steps.map(({ name, status, conclusion }) => ({ name, status, conclusion })) };
  }
  return { source, rows };
}

module.exports = { inspect, detail, validate, week };
