'use strict';

const { repo } = require('./roadmap-ci');
const workflow = '.github/workflows/first-use.yml';
const source = 'https://github.com/' + repo + '/actions/workflows/first-use.yml';
const week = 7 * 86400000;
// Reviewed install, card command and offline file navigation with phone diagnostics.
// A changed task needs a new comparison with the recorded human attempt.
const files = [
  '100644 blob a32aa12b321f816cddf2bc8f2a3d0829f1093c42\t' + workflow,
  '100644 blob 0153a6c9e89eea73881c0c248687827988ed00ea\tlib/headless-chrome.js',
  '100644 blob d82ba414e2fafa727c717aacf84f22806add062a\tscripts/check-published-card.sh',
  '100644 blob cfc3e53d4037d11f0a1d2164310d3dac196d069d\tscripts/gm-phone-trace.js',
  '100644 blob cad2c8fce1fcc797329c2b8dc9de0b7007007f1f\ttest/helpers/first-card.js',
];
const requiredSteps = ['Run actions/checkout@v6', 'Run actions/setup-node@v6', 'Install from npm and check the first announcement'];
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

// Keep only the typed announcement fields. Other workflow messages can
// contain arbitrary text and never belong in a project receipt.
function announcement(notes) {
  if (!Array.isArray(notes) || notes.length >= 100) throw Error('incomplete job annotations');
  const matches = notes.filter(note => note?.title === 'Atris first task');
  if (matches.length !== 1 || matches[0].annotation_level !== 'notice') return null;
  const message = matches[0].message;
  if (typeof message !== 'string' || message.length > 512) return null;
  const parts = /^run (\d+) attempt (\d+) npm (\S+) market\.html sha256 (\S+) portrait (\S+) landscape (\S+)$/.exec(message);
  if (!parts) return null;
  const [, run, attempt, version, html_sha256, portrait, landscape] = parts;
  return { run: Number(run), attempt: Number(attempt), version, html_sha256, portrait, landscape };
}

function validReceipt(row, receipt) {
  return receipt?.run === row.id && receipt.attempt === row.attempt &&
    typeof receipt.version === 'string' && /^\d+\.\d+\.\d+([-+][a-zA-Z0-9.+-]+)?$/.test(receipt.version) &&
    typeof receipt.html_sha256 === 'string' && /^[a-f0-9]{64}$/.test(receipt.html_sha256) &&
    [receipt.portrait, receipt.landscape].every(state => ['ok', 'clipped', 'overlap'].includes(state));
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
      job.run_attempt !== row.attempt || job.status !== 'completed' || job.conclusion !== 'success') {
    return label + 'missing successful install or browser check';
  }
  // Runner setup and cleanup can leave gaps. Both the sequence and the
  // step numbers must put the installed package check after checkout and Node.
  const actual = job.steps;
  if (!Array.isArray(actual) || actual.length !== requiredSteps.length || !requiredSteps.every((name, i) => {
    const step = actual[i];
    return step?.name === name && step.status === 'completed' && step.conclusion === 'success' &&
      positive(step.number) && (i === 0 || step.number > actual[i - 1].number);
  })) return label + 'missing, failed or out-of-order announcement steps';
  if (!positive(job.id) || !validReceipt(row, job.receipt)) return label + 'missing or invalid announcement receipt';
  return '';
}

function summary(data) {
  const issue = detail(data);
  if (issue) return issue;
  const { run, version, portrait, landscape } = data.rows[0].job.receipt;
  return 'Run ' + run + ' · npm ' + version + ' · portrait ' + portrait + ' · landscape ' + landscape;
}

function inspect(run, root) {
  const read = (endpoint, prefix = 'actions/') => {
    const result = run('gh', ['api', '--hostname', 'github.com', 'repos/' + repo + '/' + prefix + endpoint],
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
    const { id, name, run_id, run_attempt, head_sha, status, conclusion, steps } = jobs[0];
    if (!positive(id)) throw Error('invalid announcement job');
    const receipt = announcement(read('check-runs/' + id + '/annotations?per_page=100', ''));
    if (JSON.stringify(history()) !== JSON.stringify(rows)) throw Error('scheduled run changed');
    row.tree = tree.stdout.trimEnd();
    row.job = { id, name, run_id, run_attempt, head_sha, status, conclusion,
      receipt: validReceipt(row, receipt) ? receipt : null,
      steps: steps.filter(step => requiredSteps.includes(step?.name))
        .map(({ name, number, status, conclusion }) => ({ name, number: positive(number) ? number : null, status, conclusion })) };
  }
  return { source, rows };
}

module.exports = { inspect, detail, summary, validate, week };
