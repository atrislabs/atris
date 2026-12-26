'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { createHash, randomUUID } = require('node:crypto');
const { evaluate, reread } = require('./verifier-block');

const usage = 'atris element check ci <owner/repo> | networks | test <file.test.js> [--json]';
const labels = { ci: 'first-pass CI runs', networks: 'active networks with a joined group', test: 'test file' };

function specification(name, target) {
  if (name === 'ci' && typeof target === 'string' && /^[A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9_][A-Za-z0-9._-]*$/.test(target)) {
    return { kind: 'adapter', adapter: 'github', query: { repo: target, workflow: 'ci.yml' },
      predicate: { op: 'gte', value: 20 }, currency: 'consecutive runs', max_age_seconds: 900 };
  }
  if (name === 'networks' && typeof target === 'string' && require('./network-api').isPiece(target)) {
    return { kind: 'adapter', adapter: 'atris', query: { team: target },
      predicate: { op: 'gte', value: 1 }, currency: 'networks', max_age_seconds: 900 };
  }
  if (name === 'test' && typeof target === 'string' && /^[\w.][\w./-]*\.test\.[cm]?js$/.test(target) && !target.split('/').includes('..')) {
    return { kind: 'command', argv: ['node', '--test', target],
      predicate: { op: 'eq', value: 1 }, currency: 'passing files', max_age_seconds: 300 };
  }
  return null;
}

function ciRows(spec, run) {
  const repo = spec.query.repo;
  const endpoint = 'repos/' + repo + '/actions/workflows/ci.yml/runs?per_page=20';
  const response = run('gh', ['api', '--hostname', 'github.com', endpoint], { encoding: 'utf8', timeout: 20000, maxBuffer: 5000000 });
  if (response.status !== 0 || response.error || response.signal) throw Error('github unavailable');
  const { workflow_runs: runs, total_count: count } = JSON.parse(response.stdout);
  if (!Array.isArray(runs) || !Number.isSafeInteger(count) || runs.length !== Math.min(20, count) ||
      runs.some(r => r.repository?.full_name?.toLowerCase() !== repo.toLowerCase())) throw Error('incomplete run history');
  const rows = runs.map(r => ({ id: r.id, attempt: r.run_attempt, conclusion: r.conclusion, status: r.status }));
  return { source: 'https://github.com/' + repo + '/actions/workflows/ci.yml', rows };
}

// The rendered number must agree with the underlying rows, even if a
// previously stored summary or verdict was copied from a different check.
function measurement(name, data) {
  const { rows } = data;
  if (name === 'test') {
    if (![0, 1].includes(data.exit) || typeof data.selected !== 'boolean') throw Error('invalid test result');
    return Number(data.exit === 0 && data.selected);
  }
  if (!Array.isArray(rows)) throw Error('missing rows');
  if (name === 'ci') {
    if (rows.length > 20 || new Set(rows.map(r => r.id)).size !== rows.length ||
        rows.some(r => !Number.isSafeInteger(r.id) || !Number.isSafeInteger(r.attempt) || r.attempt < 1 ||
          typeof r.status !== 'string' || (r.status === 'completed' && typeof r.conclusion !== 'string'))) {
      throw Error('invalid run history');
    }
    const firstMiss = rows.findIndex(r => r.attempt !== 1 || r.status !== 'completed' || r.conclusion !== 'success');
    return firstMiss === -1 ? rows.length : firstMiss;
  }
  if (rows.some(r => !Number.isSafeInteger(r.joined) || r.joined < 0)) throw Error('invalid group count');
  return rows.filter(r => r.joined > 0).length;
}

async function networkRows(spec, deps) {
  const { withApi, isPiece } = require('./network-api');
  let result;
  await withApi({ ...deps, log: () => {}, err: () => {} }, true, async api => {
    const teams = (await api.call('GET', '/computers')).computers;
    const matches = teams.filter(t => t.kind === 'team' && t.id === spec.query.team);
    if (matches.length !== 1 || !Array.isArray(matches[0].networks)) return 1;
    const rows = [];
    const seen = new Set();
    for (const n of matches[0].networks) {
      if (!n.paused && !n.state) return 1;
      if (n.paused || n.state !== 'in') continue;
      if (typeof n.slug !== 'string' || !isPiece(n.slug) || seen.has(n.slug)) return 1;
      seen.add(n.slug);
      const route = '/networks/' + n.slug + '/groups';
      const { groups, count } = await api.call('GET', route);
      if (!Array.isArray(groups) || (count !== undefined && groups.length !== count) || groups.some(g => typeof g.you?.member !== 'boolean')) return 1;
      rows.push({ source: route, joined: groups.filter(g => g.you.member).length });
    }
    result = { source: '/computers', rows };
    return 0;
  });
  if (!result) throw Error('team unavailable');
  return result;
}

function testIdentity(spec, root) {
  const file = spec.argv.at(-1);
  const base = fs.realpathSync(root);
  const resolved = fs.realpathSync(path.join(base, file));
  if (!resolved.startsWith(base + path.sep) || !fs.statSync(resolved).isFile() || fs.statSync(resolved).size > 5000000) throw Error('invalid test');
  return createHash('sha256').update(fs.readFileSync(resolved)).digest('hex');
}

function testFile(spec, root, run) {
  const identity = testIdentity(spec, root);
  const env = require('./auto-accept-certified').verifyCommandEnv();
  // Node's exit code alone also passes an empty file. The task reporter
  // observes the same run and requires a real, non-skipped test.
  const result = require('./task-proof').runWithTestSelection(spec.argv.join(' '), childEnv =>
    run(process.execPath, spec.argv.slice(1), { cwd: root, env: childEnv, timeout: 120000, encoding: 'utf8' }), env);
  if (result.signal || result.error || ![0, 1].includes(result.status)) throw Error('test did not finish');
  if (identity !== testIdentity(spec, root)) throw Error('test changed');
  return { source: spec.argv.at(-1), test_sha256: identity, exit: result.status, selected: result.status === 0 && !result.selectionIssue };
}

function linkedTeam(root, deps) {
  return require('./business-target').resolveBusiness({}, { ...deps, cwd: root })?.id;
}

function location(root, name) {
  return path.join(root, '.atris', 'state', 'element-check-' + name + '.json');
}

function latest(root, now = Date.now()) {
  const checks = [];
  for (const name of Object.keys(labels)) {
    try {
      const file = fs.realpathSync(location(root, name));
      if (!file.startsWith(fs.realpathSync(root) + path.sep)) continue;
      const stat = fs.statSync(file);
      if (!stat.isFile() || stat.size > 5000000) continue;
      const record = JSON.parse(fs.readFileSync(file, 'utf8'));
      const target = name === 'networks' ? linkedTeam(root) : name === 'ci' ? record.spec.query.repo : record.spec.argv.at(-1);
      const spec = specification(name, target);
      const result = spec && reread(spec, record, now);
      if (!result) continue;
      if (result.observation && measurement(name, result.observation) !== result.observation.value) continue;
      if (name === 'test' && result.observation) {
        try {
          if (testIdentity(spec, root) !== result.observation.test_sha256) result.verdict = 'stale';
        } catch { result.verdict = 'stale'; }
      }
      checks.push({ name, label: labels[name], target, verdict: result.verdict,
        value: result.verdict === 'unknown' ? null : result.observation.value, goal: spec.predicate.value, expires_at: result.expires_at, observed_at: result.verdict === 'unknown' ? null : result.observation.observed_at });
    } catch { /* no readable check for this project */ }
  }
  return checks;
}

async function check(args, { root, deps = {} }) {
  const json = args.includes('--json');
  const [name, arg, ...rest] = args.filter(s => s !== '--json');
  const target = name === 'networks' ? linkedTeam(root, deps) : arg;
  const spec = specification(name, target);
  const print = deps.log || console.log;
  if (!spec || rest.length || (name === 'networks' && arg !== undefined)) {
    const message = name === 'networks' && !target ? 'open a linked business folder first' : usage;
    print(json ? JSON.stringify({ ok: false, error: message }) : message);
    return 2;
  }
  const file = location(root, name);
  const base = fs.realpathSync(root);
  for (const dir of [path.join(root, '.atris'), path.dirname(file)]) {
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (!fs.realpathSync(dir).startsWith(base + path.sep)) throw Error('check folder is outside the project');
  }
  let result;
  try {
    const run = deps.runCheck || spawnSync;
    const data = name === 'test' ? testFile(spec, root, run) :
      name === 'ci' ? ciRows(spec, run) : await networkRows(spec, deps);
    result = evaluate(spec, { ...data, value: measurement(name, data), observed_at: new Date().toISOString(), currency: spec.currency });
  } catch {
    result = evaluate(spec, null);
  }
  const temp = file + '.' + randomUUID();
  if (!fs.realpathSync(path.dirname(file)).startsWith(fs.realpathSync(root) + path.sep)) throw Error('check folder is outside the project');
  try {
    fs.writeFileSync(temp, JSON.stringify(result) + '\n', { flag: 'wx', mode: 0o600 });
    fs.renameSync(temp, file);
  } finally { fs.rmSync(temp, { force: true }); }
  print(json ? JSON.stringify(result) : result.verdict === 'unknown' ? 'could not verify this. check the source and try again.' :
    labels[name].toLowerCase() + ' · ' + result.observation.value + ' of ' + spec.predicate.value + ' · ' + (result.passed ? 'passed' : 'target not met'));
  return result.passed ? 0 : result.verdict === 'failed' ? 1 : 2;
}

module.exports = { check, latest };
