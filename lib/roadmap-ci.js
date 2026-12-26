'use strict';

// The three files at 71f14fa92, before the roadmap changes. A new
// configuration needs review before its results count against this baseline.
const baseline = [
  '100644 blob f499841f37506dc463de950633fc4aab99daed10\t.github/workflows/ci.yml',
  '100644 blob e2446b12812fb60b14bff7a2de2ec4fd94b5edf5\tscripts/ci-test-plan.js',
  '100644 blob 0b81cef688e0bb160270b3037a660a614edc7357\tscripts/ci-test-shard.js',
];
const repo = 'atrislabs/atris';

function shards(row) {
  if (row.event === 'pull_request') return 12;
  return ['workflow_dispatch', 'schedule'].includes(row.event) && row.branch === 'master' ? 30 : 0;
}

function issue(row) {
  if (row.status !== 'completed') return 'still waiting for a result';
  if (row.attempt !== 1) return 'it was retried';
  if (row.conclusion !== 'success') return 'it did not pass';
  const n = shards(row);
  if (!n) return 'the run used a different workflow trigger or branch';
  if (typeof row.sha !== 'string' || !/^[0-9a-f]{40}$/.test(row.sha) || row.tree !== baseline.join('\n')) {
    return 'the CI configuration needs review';
  }
  if (!Array.isArray(row.jobs)) return 'no job evidence';
  const expected = new Set(['plan', 'decks', 'test']);
  for (let i = 1; i <= n; i++) expected.add('unit (' + i + '/' + n + ')');
  for (const job of row.jobs) {
    if (!expected.delete(job.name) || job.run_id !== row.id || job.head_sha !== row.sha ||
        job.run_attempt !== 1 || job.status !== 'completed' ||
        job.conclusion !== (job.name === 'plan' ? 'skipped' : 'success')) return 'the jobs did not match the required checks';
  }
  return expected.size ? 'a required job is missing' : null;
}

function inspect(readRuns, run, root) {
  const data = readRuns();
  const snapshot = JSON.stringify(data);
  for (const row of data.rows) {
    if (row.status !== 'completed' || row.conclusion !== 'success' || row.attempt !== 1 || !shards(row)) break;
    if (!Number.isSafeInteger(row.id) || row.id <= 0 || typeof row.sha !== 'string' || !/^[0-9a-f]{40}$/.test(row.sha)) {
      throw Error('invalid workflow run');
    }
    const files = baseline.map(line => line.split('\t')[1]);
    const tree = run('git', ['--no-replace-objects','ls-tree',row.sha,'--',...files], {
      cwd:root, encoding:'utf8', timeout:5000, env:{...process.env, GIT_NO_LAZY_FETCH:'1'} });
    if (tree.status !== 0 || tree.error || tree.signal) throw Error('missing local commit');
    row.tree = tree.stdout.trimEnd();
    if (row.tree !== baseline.join('\n')) break;
    const endpoint = 'repos/' + repo + '/actions/runs/' + row.id + '/attempts/1/jobs?per_page=100';
    const response = run('gh', ['api', '--hostname', 'github.com', endpoint],
      { encoding:'utf8', timeout:20000, maxBuffer:5000000 });
    if (response.status !== 0 || response.error || response.signal) throw Error('job details unavailable');
    const { jobs, total_count } = JSON.parse(response.stdout);
    if (!Array.isArray(jobs) || jobs.length !== total_count) throw Error('partial job list');
    row.jobs = jobs.map(({ name, run_id, head_sha, run_attempt, status, conclusion }) =>
      ({ name, run_id, head_sha, run_attempt, status, conclusion }));
    if (issue(row)) break;
  }
  if (JSON.stringify(readRuns()) !== snapshot) throw Error('run history changed during inspection');
  return data;
}

module.exports = { repo, inspect, issue };
