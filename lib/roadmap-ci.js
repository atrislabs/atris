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

// A green job can include skipped steps. Keep only the workflow steps in the
// receipt so both fresh and saved checks can validate the actual work.
const setup = 'Run actions/setup-node@v6';
function requiredSteps(name) {
  if (name === 'plan') return [];
  if (name === 'test') return ['All checks passed'];
  return ['Run actions/checkout@v6', 'Check preinstalled Node', setup,
    name === 'decks' ? 'Lint shipped deck specs' : 'Run selected tests'];
}

function stepsPassed(job) {
  const expected = requiredSteps(job.name);
  if (!Array.isArray(job.steps) || job.steps.length !== expected.length) return false;
  let previous = 0;
  return job.steps.every((step, index) => {
    if (!step || step.name !== expected[index] || step.status !== 'completed' ||
        !Number.isSafeInteger(step.number) || step.number <= previous) return false;
    previous = step.number;
    return step.conclusion === 'success' || (step.name === setup && step.conclusion === 'skipped');
  });
}

const unsupportedRun = 'the run used a different workflow trigger or branch';

function issue(row) {
  if (row.attempt !== 1) return 'it was retried';
  if (row.status !== 'completed') return 'it has not finished';
  if (row.conclusion !== 'success') return 'it did not pass';
  const n = shards(row);
  if (!n) return unsupportedRun;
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
    if (!stepsPassed(job)) return 'a required step was missing, repeated, out of order or unsuccessful';
  }
  return expected.size ? 'a required job is missing' : null;
}

function github(run, path) {
  const response = run('gh', ['api', '--hostname', 'github.com', 'repos/' + repo + '/' + path],
    { encoding:'utf8', timeout:20000, maxBuffer:5000000 });
  if (response.status !== 0 || response.error || response.signal) throw Error('job details unavailable');
  return JSON.parse(response.stdout);
}

function firstJobs(run, id) {
  const { jobs, total_count } = github(run, 'actions/runs/' + id + '/attempts/1/jobs?per_page=100');
  if (!Array.isArray(jobs) || jobs.length !== total_count) throw Error('partial job list');
  return jobs;
}

function testLine(path, line) {
  return typeof path === 'string' && path.length <= 160 && /^test\/[a-zA-Z0-9_-][a-zA-Z0-9_.-]*\.test\.js$/.test(path)
    && Number.isSafeInteger(line) && line > 0;
}

// Optional context for the first break only. A missing annotation or job
// cannot turn a known failure into an unknown result or extend a streak.
function explainFailure(row, run) {
  const count = shards(row);
  if (!count || row.status !== 'completed' || row.conclusion !== 'failure' || row.attempt !== 1 ||
      !Number.isSafeInteger(row.id) || row.id <= 0 || typeof row.sha !== 'string' || !/^[0-9a-f]{40}$/.test(row.sha)) return;
  try {
    const jobs = firstJobs(run, row.id);
    for (let unit = 1; unit <= count; unit++) {
      const job = jobs.find(j => j.name === 'unit (' + unit + '/' + count + ')');
      if (!job || job.run_id !== row.id || job.head_sha !== row.sha || job.run_attempt !== 1 ||
          job.status !== 'completed' || job.conclusion !== 'failure' || !Number.isSafeInteger(job.id) || job.id < 1 ||
          job.check_run_url !== 'https://api.github.com/repos/' + repo + '/check-runs/' + job.id ||
          !job.steps?.some(s => s.name === 'Run selected tests' && s.status === 'completed' && s.conclusion === 'failure')) continue;
      row.failure = { unit, job_id: job.id };
      // Only show locations from master. Never store free-form annotation text.
      if (row.event === 'pull_request') return;
      const notes = github(run, 'check-runs/' + job.id + '/annotations?per_page=100');
      const note = notes.find(n => n.annotation_level === 'failure' && testLine(n.path, n.start_line) &&
        n.blob_href === 'https://github.com/' + repo + '/blob/' + row.sha + '/' + n.path);
      if (note) Object.assign(row.failure, { path: note.path, line: note.start_line });
      return;
    }
  } catch { /* The run conclusion is sufficient. */ }
}

// The card uses the visible workflow number. Keep the existing run ID in
// command output for callers looking it up with gh run view.
function summary(observation, { useId = false } = {}) {
  const row = observation.rows[observation.value];
  if (!row) return 'Fewer than 20 runs are available.';
  const reason = issue(row);
  const ref = useId ? row.id : '#' + row.number;
  const { unit, path, line } = row.failure || {};
  if (row.attempt === 1 && row.status === 'completed' && row.conclusion === 'failure' &&
      Number.isSafeInteger(unit) && unit > 0 && unit <= shards(row)) {
    const where = row.event !== 'pull_request' && testLine(path, line) ? ' Check ' + path + ' line ' + line + '.' : '';
    return 'Run ' + ref + ' failed in unit ' + unit + ' of ' + shards(row) + '.' + where;
  }
  if (reason === unsupportedRun && row.event === 'workflow_dispatch') {
    return 'Run ' + ref + ' passed. Manual runs count only on master.';
  }
  return 'Stopped at run ' + ref + ' because ' + reason + '.';
}

// Export only fixed categories and validated commit IDs. Provider errors
// can contain paths, private repository text or credential diagnostics.
function unavailable(error) {
  switch (error?.message) {
    case 'missing local commit':
      if (typeof error.commit === 'string' && /^[a-f0-9]{40}$/.test(error.commit)) {
        return { reason: 'missing_commit', commit: error.commit };
      }
      break;
    case 'run history changed during inspection': return { reason: 'history_changed' };
    case 'partial job list': return { reason: 'incomplete_jobs' };
    case 'gap in workflow history':
    case 'incomplete run history': return { reason: 'incomplete_history' };
    case 'github unavailable':
    case 'job details unavailable': return { reason: 'github_unavailable' };
  }
  return {};
}

function recovery({ reason, commit }) {
  switch (reason) {
    case 'missing_commit':
      if (typeof commit === 'string' && /^[a-f0-9]{40}$/.test(commit)) {
        return 'fetch commit ' + commit.slice(0, 9) + ' in the Atris checkout and retry.';
      }
      break;
    case 'history_changed': return 'the run list changed during the check. retry when it settles.';
    case 'incomplete_jobs': return 'the job list was incomplete. retry after GitHub finishes reporting jobs.';
    case 'incomplete_history': return 'the run history was incomplete. check for missing runs in GitHub Actions.';
    case 'github_unavailable': return 'could not read GitHub Actions. check your connection and gh access.';
  }
  return '';
}

function inspect(readRuns, run, root) {
  const data = readRuns();
  const snapshot = JSON.stringify(data);
  for (const row of data.rows) {
    if (row.status !== 'completed' || row.conclusion !== 'success' || row.attempt !== 1 || !shards(row)) {
      explainFailure(row, run);
      break;
    }
    if (!Number.isSafeInteger(row.id) || row.id <= 0 || typeof row.sha !== 'string' || !/^[0-9a-f]{40}$/.test(row.sha)) {
      throw Error('invalid workflow run');
    }
    const files = baseline.map(line => line.split('\t')[1]);
    const tree = run('git', ['--no-replace-objects','ls-tree',row.sha,'--',...files], {
      cwd:root, encoding:'utf8', timeout:5000, env:{...process.env, GIT_NO_LAZY_FETCH:'1'} });
    if (tree.status !== 0 || tree.error || tree.signal) throw Object.assign(Error('missing local commit'), { commit: row.sha });
    row.tree = tree.stdout.trimEnd();
    if (row.tree !== baseline.join('\n')) break;
    const jobs = firstJobs(run, row.id);
    row.jobs = jobs.map(({ name, run_id, head_sha, run_attempt, status, conclusion, steps }) => {
      if (!Array.isArray(steps)) throw Error('job steps unavailable');
      const expected = requiredSteps(name);
      return { name, run_id, head_sha, run_attempt, status, conclusion,
        steps: steps.filter(step => expected.includes(step.name))
          .map(({ name, number, status, conclusion }) => ({ name, number, status, conclusion })) };
    });
    if (issue(row)) break;
  }
  if (JSON.stringify(readRuns()) !== snapshot) throw Error('run history changed during inspection');
  return data;
}

module.exports = { unavailable, recovery, repo, inspect, issue, summary };
