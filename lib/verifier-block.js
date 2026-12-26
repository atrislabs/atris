'use strict';

// A verifier evaluates a fresh observation. It does not approve, send or
// execute a command embedded in a receipt. Only the calling CLI runs checks.
const { isDeepStrictEqual } = require('node:util');

function evaluate(spec, observation, now = Date.now()) {
  const { kind, predicate, currency, max_age_seconds: age } = spec;
  if (!['adapter', 'command'].includes(kind) || !currency || !Number.isSafeInteger(age) || age <= 0 ||
      !['eq', 'gte', 'lte'].includes(predicate?.op) || !Number.isFinite(predicate.value) ||
      (kind === 'adapter' ? !spec.adapter || !spec.query : !Array.isArray(spec.argv) || !spec.argv.length)) {
    throw new TypeError('invalid verifier');
  }
  const measured = Date.parse(observation?.observed_at);
  let expires = measured + age * 1000;
  if (spec.query?.audit === 'open-pulls' && Array.isArray(observation?.rows)) {
    expires = require('./roadmap-prs').expiry(observation.rows, measured, expires);
  }
  if (spec.query?.audit === 'first-use' && observation?.rows?.length) {
    const created = Date.parse(observation.rows[0]?.created);
    expires = created > measured ? NaN : Math.min(expires, created + require('./roadmap-first-use').week);
  }
  const value = observation?.value;
  const valid = Number.isFinite(value) && observation.currency === currency &&
    typeof observation.source === 'string' && !!observation.source && Number.isFinite(measured) &&
    measured <= now && Number.isFinite(new Date(expires).getTime());
  const verdict = !valid ? 'unknown' : now >= expires ? 'stale' :
    spec.query?.audit === 'roadmap' && observation.pending?.length ? 'pending' :
    ({ eq: value === predicate.value, gte: value >= predicate.value, lte: value <= predicate.value })[predicate.op]
      ? 'passed' : 'failed';
  return {
    schema: 'atris.check.v1', spec, observation, verdict, passed: verdict === 'passed',
    expires_at: valid ? new Date(expires).toISOString() : null,
  };
}

function reread(spec, receipt, now) {
  if (receipt?.schema !== 'atris.check.v1' || !isDeepStrictEqual(spec, receipt.spec)) return null;
  return evaluate(spec, receipt.observation, now);
}

module.exports = { evaluate, reread };
