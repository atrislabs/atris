'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { createHash, createHmac, randomUUID } = require('node:crypto');
const { ask, validQuestion, validateRows } = require('./adapter-block');
const { evaluate, reread } = require('./verifier-block');

const usage = 'atris element check ci <owner/repo> | roadmap-ci | roadmap-prs | first-use [--compare <file.html>] | networks | test <file.test.js> [--json]';
const labels = { 'first-use': 'Weekly first task', 'roadmap-prs': 'PRs older than 7 days', 'roadmap-ci': 'verified Atris CI runs', ci: 'first-pass CI runs', networks: 'active networks with a joined group', test: 'test file' };

function specification(name, target) {
  if (name === 'first-use') {
    const question = { adapter: 'github', query: { repo: target, workflow: 'first-use.yml', audit: 'first-use' } };
    return validQuestion(question) ? { kind: 'adapter', ...question, predicate: { op: 'eq', value: 1 },
      currency: 'scheduled checks', max_age_seconds: 900 } : null;
  }
  if (name === 'roadmap-prs') {
    const question = { adapter: 'github', query: { repo: target, audit: 'open-pulls' } };
    return validQuestion(question) ? { kind: 'adapter', ...question, predicate: { op: 'eq', value: 0 },
      currency: 'overdue pull requests', max_age_seconds: 900 } : null;
  }
  const ci = name === 'ci' || name === 'roadmap-ci';
  const question = name === 'roadmap-ci' ? { adapter: 'github', query: { repo:target, workflow:'ci.yml', audit:'roadmap' } } :
    name === 'ci' ? { adapter: 'github', query: { repo: target, workflow: 'ci.yml' } } :
    name === 'networks' ? { adapter: 'atris', query: { team: target } } : null;
  if (question && validQuestion(question)) {
    return { kind: 'adapter', ...question, predicate: { op: 'gte', value: ci ? 20 : 1 },
      currency: ci ? 'consecutive runs' : 'networks', max_age_seconds: 900 };
  }
  if (name === 'test' && typeof target === 'string' && /^[\w.][\w./-]*\.test\.[cm]?js$/.test(target) && !target.split('/').includes('..')) {
    return { kind: 'command', argv: ['node', '--test', target],
      predicate: { op: 'eq', value: 1 }, currency: 'passing files', max_age_seconds: 300 };
  }
  return null;
}

// The rendered number must agree with the underlying rows, even if a
// previously stored summary or verdict was copied from a different check.
function measurement(name, spec, data) {
  const { rows } = data;
  if (name === 'test') {
    if (![0, 1].includes(data.exit) || typeof data.selected !== 'boolean') throw Error('invalid test result');
    return Number(data.exit === 0 && data.selected);
  }
  validateRows(spec, data);
  if (name === 'first-use') return Number(!require('./roadmap-first-use').detail(data));
  if (name === 'roadmap-prs') return require('./roadmap-prs').overdue(data).length;
  if (name === 'ci' || name === 'roadmap-ci') {
    const firstMiss = rows.findIndex(name === 'roadmap-ci' ? require('./roadmap-ci').issue :
      r => r.attempt !== 1 || r.status !== 'completed' || r.conclusion !== 'success');
    return firstMiss === -1 ? rows.length : firstMiss;
  }
  return rows.filter(r => r.joined > 0).length;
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

// The computer belongs to a team, but group membership belongs to the
// viewer. Bind this local cache entry to the credential used for the GETs.
// Keep the tag off the wire and out of exported receipts.
function viewerTag(token, result) {
  // Earlier counts could credit the same group to multiple networks.
  return createHmac('sha256', token).update('atris.networks.v2\0').update(JSON.stringify(result)).digest('hex');
}

function sameViewer(record) {
  const { viewer, ...result } = record;
  if (!viewer) return false;
  const token = require('../utils/auth').readActiveCredentials()?.token;
  return !!token && viewer === viewerTag(token, result);
}

function latest(root, now = Date.now(), only) {
  const checks = [];
  for (const name of Object.keys(labels)) {
    if (only && name !== only) continue;
    try {
      const file = fs.realpathSync(location(root, name));
      if (!file.startsWith(fs.realpathSync(root) + path.sep)) continue;
      const stat = fs.statSync(file);
      if (!stat.isFile() || stat.size > 5000000) continue;
      const record = JSON.parse(fs.readFileSync(file, 'utf8'));
      const target = name === 'networks' ? linkedTeam(root) : name !== 'test' ? record.spec.query.repo : record.spec.argv.at(-1);
      const spec = specification(name, target);
      let result = spec && reread(spec, record, now);
      if (name === 'networks' && result?.observation && !sameViewer(record)) {
        result = evaluate(spec, null, now);
      }
      if (!result) continue;
      if (result.observation && measurement(name, spec, result.observation) !== result.observation.value) continue;
      if (name === 'test' && result.observation) {
        try {
          if (testIdentity(spec, root) !== result.observation.test_sha256) result.verdict = 'stale';
        } catch { result.verdict = 'stale'; }
      }
      const overdue = name === 'roadmap-prs' && result.observation && require('./roadmap-prs').overdue(result.observation);
      const detail = name === 'roadmap-ci' && result.verdict === 'unknown' ?
        require('./roadmap-ci').recovery(record) :
        name === 'roadmap-ci' && result.verdict === 'failed' ?
        require('./roadmap-ci').summary(result.observation) :
        name === 'networks' && result.observation ? networkDetail(result.observation) :
        name === 'first-use' && result.observation ?
        require('./roadmap-first-use').summary(result.observation) :
        overdue?.length ? overdue.slice(0, 6).map(n => '#' + n).join(', ') + (overdue.length > 6 ? '…' : '') : '';
      checks.push({ name, label: labels[name], target, verdict: result.verdict,
        ...(detail ? { detail } : {}),
        ...(result.verdict === 'pending' ? { pending: result.observation.pending.length } : {}),
        value: result.verdict === 'unknown' ? null : result.observation.value, goal: spec.predicate.value, expires_at: result.expires_at, observed_at: result.verdict === 'unknown' ? null : result.observation.observed_at });
    } catch { /* no readable check for this project */ }
  }
  return checks;
}

function networkDetail(observation) {
  const notes = [];
  if (observation.waiting) notes.push(observation.waiting + ' awaiting approval');
  if (observation.paused) notes.push(observation.paused + ' paused');
  return membershipDetail(observation) + (notes.length ? ' ' + notes.join(', ') + '.' : '');
}

function membershipDetail(observation) {
  const active = observation.rows.length;
  if (!active) return 'this business has no active networks.';
  const count = active + (active === 1 ? ' active network' : ' active networks');
  if (observation.rows.every(row => row.visible === 0)) {
    return count + '. no visible groups. ask a network admin how to join a group.';
  }
  if (!observation.value) return count + (active === 1 ? '. join a group there to take part.' : '. join a group in one of them to take part.');
  const joined = observation.rows.reduce((sum, row) => sum + row.joined, 0);
  return 'you joined ' + joined + (joined === 1 ? ' group' : ' groups') +
    ' across ' + observation.value + ' of ' + count + '.';
}

// Read only a small, regular HTML file chosen by the reviewer. Never execute
// it, send it to GitHub, or include its path or digest in the weekly receipt.
function announcementDigest(file) {
  const max = 1024 * 1024;
  if (!/\.html$/i.test(file) || !fs.lstatSync(file).isFile()) return null;
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const info = fs.fstatSync(fd);
    if (!info.isFile() || !info.size || info.size > max) return null;
    const bytes = Buffer.alloc(info.size + 1);
    if (fs.readSync(fd, bytes) !== info.size) return null;
    return createHash('sha256').update(bytes.subarray(0, info.size)).digest('hex');
  } finally { fs.closeSync(fd); }
}

async function compareAnnouncement(file, { root, spec, deps, print, json }) {
  const read = () => { try { return announcementDigest(file); } catch { return null; } };
  const digest = read();
  if (!digest) {
    const error = 'choose a regular .html file up to 1 MiB, without a symbolic link.';
    print(json ? JSON.stringify({ ok: false, error }) : error);
    return 2;
  }
  const weekly = await recordCheck(root, 'first-use', spec, deps);
  const changed = digest !== read();
  const comparison = changed || !weekly.passed ? 'unverified'
    : digest === weekly.observation.rows[0].job.receipt.html_sha256 ? 'match' : 'different';
  const messages = {
    match: 'the file matches the weekly announcement.',
    different: 'the file differs from the weekly announcement.',
    unverified: changed ? 'the file changed. compare it again.' : 'no current weekly result to compare.',
  };
  const detail = weekly.observation ? require('./roadmap-first-use').summary(weekly.observation) : 'weekly check unavailable';
  print(json ? JSON.stringify({ comparison, weekly, recording_review: 'required' })
    : messages[comparison] + ' ' + detail + ' · independent recording review still required.');
  if (changed || (!weekly.passed && weekly.verdict !== 'failed')) return 2;
  return comparison === 'match' ? 0 : 1;
}

async function check(args, { root, cwd = root, deps = {} }) {
  const json = args.includes('--json');
  const [name, arg, ...rest] = args.filter(s => s !== '--json');
  const target = ['first-use', 'roadmap-ci', 'roadmap-prs'].includes(name) ? require('./roadmap-ci').repo :
    name === 'networks' ? linkedTeam(root, deps) : arg;
  const spec = specification(name, target);
  const print = deps.log || console.log;
  const compare = name === 'first-use' && arg === '--compare' && rest.length === 1 && !rest[0].startsWith('-');
  const noTarget = ['networks','first-use','roadmap-ci','roadmap-prs'].includes(name);
  if (!spec || (!compare && (rest.length || (noTarget && arg !== undefined)))) {
    const message = name === 'networks' && !target ? 'open a linked business folder first' : usage;
    print(json ? JSON.stringify({ ok: false, error: message }) : message);
    return 2;
  }
  if (compare) return compareAnnouncement(path.resolve(cwd, rest[0]), { root, spec, deps, print, json });
  const result = await recordCheck(root, name, spec, deps);
  if (!json && name === 'networks') {
    if (result.observation) print(networkDetail(result.observation));
    else if (result.next_action === 'atris login') print('sign in with atris login to check which groups you joined.');
    else print('could not verify group membership. check your account and business access, then try again.');
    return result.passed ? 0 : result.verdict === 'failed' ? 1 : 2;
  }
  if (!json && name === 'first-use' && result.observation) {
    const summary = require('./roadmap-first-use').summary(result.observation);
    print('Weekly first task · ' + summary + ' · ' + result.verdict);
    return result.passed ? 0 : result.verdict === 'failed' ? 1 : 2;
  }
  if (!json && name === 'roadmap-prs' && result.observation) {
    const numbers = require('./roadmap-prs').overdue(result.observation);
    print(labels[name] + ' · ' + numbers.length + (numbers.length ? ' · ' + numbers.map(n => '#' + n).join(', ') : ''));
    return result.passed ? 0 : 1;
  }
  if (!json && result.verdict === 'pending') {
    const n = result.observation.pending.length;
    print('Verified streak · ' + result.observation.value + ' of ' + spec.predicate.value +
      ' · ' + n + (n === 1 ? ' run pending' : ' runs pending'));
    return 2;
  }
  print(json ? JSON.stringify(result) : result.verdict === 'unknown' ? 'could not verify this. check the source and try again.' :
    labels[name].toLowerCase() + ' · ' + result.observation.value + ' of ' + spec.predicate.value + ' · ' + (result.passed ? 'passed' : 'target not met'));
  if (!json && name === 'roadmap-ci' && !result.passed) {
    if (result.observation) print(require('./roadmap-ci').summary(result.observation, { useId: true }));
    else print(require('./roadmap-ci').recovery(result) || 'Use an up-to-date Atris checkout with GitHub Actions read access and retry once the run list is stable.');
  }
  return result.passed ? 0 : result.verdict === 'failed' ? 1 : 2;
}

// Pack observations may only refresh the two read-only adapters. Resolve the
// project link again before any request and never take a spec from a caller.
async function observeAdapter(root, name, target, deps = {}) {
  const spec = specification(name, target);
  if (!['networks', 'ci'].includes(name) || spec?.kind !== 'adapter' || (name === 'networks' && linkedTeam(root, deps) !== target)) {
    throw Error('check the selected project and target');
  }
  return recordCheck(root, name, spec, deps);
}

// Only serialize reservation and publication. A slow provider or test must
// never hold up a new observation, including one from a different process.
function withCheckLock(file, action) {
  const { acquireFileLock } = require('./file-lock');
  for (let i = 0; i < 100; i++) {
    const lock = acquireFileLock(file + '.lock');
    if (lock.ok) {
      try { return action(); } finally { lock.release(); }
    }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
  }
  throw Error('check is busy. try again shortly.');
}

async function recordCheck(root, name, spec, deps) {
  const file = location(root, name);
  const base = fs.realpathSync(root);
  for (const dir of [path.join(root, '.atris'), path.dirname(file)]) {
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (!fs.realpathSync(dir).startsWith(base + path.sep)) throw Error('check folder is outside the project');
  }
  const ticket = randomUUID();
  const marker = file + '.refresh';
  withCheckLock(file, () => {
    fs.rmSync(marker, { force: true });
    fs.writeFileSync(marker, ticket, { flag: 'wx', mode: 0o600 });
  });
  let result, viewer, signedOut;
  let changed = false;
  const useActiveSession = name === 'networks' && !deps.token && !deps.ensureCredentials;
  const activeToken = () => require('../utils/auth').readActiveCredentials()?.token;
  let sessionToken = useActiveSession ? activeToken() : undefined;
  const sameContext = () => {
    if (name !== 'networks') return true;
    if (linkedTeam(root, deps) !== spec.query.team ||
        (useActiveSession && activeToken() !== sessionToken)) changed = true;
    return !changed;
  };
  try {
    if (name === 'networks') {
      const { token, error } = await require('./business-target').quickToken(deps, deps.apiRequestJson);
      signedOut = !token && error === require('./developer-api').NOT_LOGGED_IN;
      if (!token) throw Error('sign in to check group membership');
      // Credential refresh may have rotated the token. Pin the one used for the reads.
      sessionToken = token;
      const request = deps.apiRequestJson || require('../utils/api').apiRequestJson;
      deps = { ...deps, token, apiRequestJson: (...args) => {
        if (!sameContext()) throw Error('the business or sign-in changed');
        return request(...args);
      } };
    }
    const run = deps.runCheck || spawnSync;
    const data = name === 'test' ? testFile(spec, root, run) :
      await ask({ adapter: spec.adapter, query: spec.query }, { ...deps, root });
    result = evaluate(spec, { observed_at: new Date().toISOString(), ...data, value: measurement(name, spec, data), currency: spec.currency });
    if (name === 'networks') viewer = viewerTag(deps.token, result);
  } catch (error) {
    result = evaluate(spec, null);
    if (name === 'roadmap-ci') Object.assign(result, require('./roadmap-ci').unavailable(error));
  }
  if (!fs.realpathSync(path.dirname(file)).startsWith(base + path.sep)) throw Error('check folder is outside the project');
  return withCheckLock(file, () => {
    if (!fs.existsSync(marker) || !fs.lstatSync(marker).isFile() || fs.readFileSync(marker, 'utf8') !== ticket) {
      return evaluate(spec, null);
    }
    fs.rmSync(marker);
    if (!sameContext()) return evaluate(spec, null);
    const temp = file + '.' + ticket;
    try {
      fs.writeFileSync(temp, JSON.stringify({ ...result, viewer }) + '\n', { flag: 'wx', mode: 0o600 });
      fs.renameSync(temp, file);
    } finally { fs.rmSync(temp, { force: true }); }
    return signedOut ? { ...result, next_action: 'atris login' } : result;
  });
}

module.exports = { check, observeAdapter, latest, specification, linkedTeam };
