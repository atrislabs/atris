'use strict';

const { spawnSync } = require('node:child_process');

// Accept only known questions. A caller cannot supply a URL, method, command
// or credentials through the question. Transport dependencies stay separate.
function validQuestion(question) {
  if (!question || Object.keys(question).sort().join(',') !== 'adapter,query') return false;
  const { adapter, query } = question;
  if (!query || typeof query !== 'object' || Array.isArray(query)) return false;
  const keys = Object.keys(query).sort().join(',');
  if (adapter === 'github') {
    if (keys === 'audit,repo') return query.audit === 'open-pulls' && query.repo === require('./roadmap-ci').repo;
    if (keys === 'audit,repo,workflow' && query.audit === 'first-use') {
      return query.repo === require('./roadmap-ci').repo && query.workflow === 'first-use.yml';
    }
    if (keys === 'audit,repo,workflow') return query.audit === 'roadmap' &&
      query.repo === require('./roadmap-ci').repo && query.workflow === 'ci.yml';
    return keys === 'repo,workflow' && query.workflow === 'ci.yml' && typeof query.repo === 'string' &&
      /^[A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9_][A-Za-z0-9._-]*$/.test(query.repo);
  }
  return adapter === 'atris' && keys === 'team' && typeof query.team === 'string' &&
    require('./network-api').isPiece(query.team);
}

function pendingFirstAttempt(row) {
  return row.attempt === 1 && row.conclusion === null &&
    ['queued', 'in_progress', 'pending', 'requested', 'waiting'].includes(row.status);
}

function validateRows({ adapter, query }, { source, rows, team, pending = [], waiting = 0, paused = 0 }) {
  if (!validQuestion({ adapter, query })) throw Error('unsupported question');
  if (!Array.isArray(rows)) throw Error('missing rows');
  if (adapter === 'github') {
    if (query.audit === 'first-use') return require('./roadmap-first-use').validate({ source, rows });
    if (query.audit === 'open-pulls') return require('./roadmap-prs').validate({ source, rows });
    if (!Array.isArray(pending) || pending.length > (query.audit ? 20 : 0) ||
        !pending.every(pendingFirstAttempt)) throw Error('invalid pending runs');
    const history = [...pending, ...rows];
    if (rows.length > 20 || new Set(history.map(r => r.id)).size !== history.length ||
        history.some(r => !Number.isSafeInteger(r.id) || !Number.isSafeInteger(r.attempt) || r.attempt < 1 ||
          typeof r.status !== 'string' || (r.status === 'completed' && typeof r.conclusion !== 'string'))) {
      throw Error('invalid run history');
    }
    if (query.audit && history.some((row, index) => !Number.isSafeInteger(row.number) || row.number < 1 ||
        (index && history[index - 1].number !== row.number + 1))) throw Error('gap in workflow history');
    if (source !== 'https://github.com/' + query.repo + '/actions/workflows/ci.yml') throw Error('wrong repository');
    return;
  }
  if (![waiting, paused].every(n => Number.isSafeInteger(n) && n >= 0) ||
      team !== query.team || source !== '/computers' || new Set(rows.map(r => r.source)).size !== rows.length ||
      rows.some(r => typeof r.source !== 'string' || !/^\/networks\/[A-Za-z0-9][A-Za-z0-9_-]*\/groups$/.test(r.source) ||
        !Number.isSafeInteger(r.joined) || r.joined < 0 ||
        (r.visible !== undefined && (!Number.isSafeInteger(r.visible) || r.visible < r.joined)))) throw Error('invalid group rows');
}

function ciRows(spec, run) {
  const repo = spec.query.repo;
  // Leave room for unfinished runs ahead of the last 20 results.
  const limit = spec.query.audit ? 40 : 20;
  const endpoint = 'repos/' + repo + '/actions/workflows/ci.yml/runs?per_page=' + limit;
  const response = run('gh', ['api', '--hostname', 'github.com', endpoint], { encoding: 'utf8', timeout: 20000, maxBuffer: 5000000 });
  if (response.status !== 0 || response.error || response.signal) throw Error('github unavailable');
  const { workflow_runs: runs, total_count: count } = JSON.parse(response.stdout);
  if (!Array.isArray(runs) || !Number.isSafeInteger(count) || runs.length !== Math.min(limit, count) ||
      runs.some(r => r.repository?.full_name?.toLowerCase() !== repo.toLowerCase())) throw Error('incomplete run history');
  const rows = runs.map(r => ({ id: r.id, attempt: r.run_attempt, conclusion: r.conclusion, status: r.status,
    ...(spec.query.audit ? { sha: r.head_sha, number: r.run_number, branch: r.head_branch, event: r.event } : {}) }));
  const source = 'https://github.com/' + repo + '/actions/workflows/ci.yml';
  if (!spec.query.audit) return { source, rows };
  // Never skip a retry, or bridge an unfinished run between two passes.
  const pending = [];
  while (rows.length && pendingFirstAttempt(rows[0])) pending.push(rows.shift());
  return { source, pending, rows: rows.slice(0, 20) };
}

async function networkRows(spec, deps) {
  const { withApi } = require('./network-api');
  let result;
  await withApi({ ...deps, log: () => {}, err: () => {} }, true, async api => {
    const teams = (await api.call('GET', '/computers')).computers;
    const matches = teams.filter(t => t.kind === 'team' && t.id === spec.query.team);
    if (matches.length !== 1) return 1;
    const networks = await require('./business-networks').connections(api, matches[0], { requireComplete: true });
    if (!networks) return 1;
    const rows = [];
    for (const network of networks) {
      if (network.state !== 'in') continue;
      if (!network.groups) return 1;
      rows.push({ source: '/networks/' + network.slug + '/groups',
        visible: network.groups.length, joined: network.groups.filter(group => group.joined).length });
    }
    result = { source: '/computers', team: spec.query.team, rows,
      waiting: networks.filter(n => n.state === 'waiting').length,
      paused: networks.filter(n => n.state === 'paused').length };
    return 0;
  });
  if (!result) throw Error('team unavailable');
  return result;
}

async function ask(question, deps = {}) {
  if (!validQuestion(question)) throw Error('unsupported question');
  const run = deps.runCheck || spawnSync;
  const history = () => ciRows(question, run);
  const data = question.adapter === 'atris' ? await networkRows(question, deps) :
    question.query.audit === 'first-use' ? require('./roadmap-first-use').inspect(run, deps.root) :
    question.query.audit === 'open-pulls' ? require('./roadmap-prs').inspect(run) :
    question.query.audit ? require('./roadmap-ci').inspect(history, run, deps.root) : history();
  validateRows(question, data);
  return { ...data, observed_at: new Date().toISOString() };
}

module.exports = { ask, validQuestion, validateRows };
