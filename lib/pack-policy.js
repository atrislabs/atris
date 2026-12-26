'use strict';

// Compiler inputs cannot grant capabilities. Only a fixed, read-only Element
// observation is in scope. No command, model, destination or tool is selected
// by the manifest, and the result is never accepted by the compiler.
const { specification, linkedTeam } = require('./element-check');
const { parseDuration } = require('./element-ops');

function policyFor({ check, metric, every, lifetime }, root) {
  const parts = check.split(' ');
  const name = parts[0];
  let target;
  if (name === 'ci' && parts.length === 2) target = parts[1];
  else if (name === 'networks' && parts.length === 1) {
    target = linkedTeam(root);
    if (!target) throw Error('open a linked business folder first');
  } else throw Error('choose ci owner/repo or networks');
  const spec = specification(name, target);
  if (!spec || spec.kind !== 'adapter') throw Error('invalid read-only check');
  if (metric !== spec.currency) throw Error('use the metric ' + spec.currency);
  const duration = value => {
    if (!/^[1-9]\d{0,5}[mh]$/.test(value)) throw Error('use minutes or hours, like 30m or 1h');
    return parseDuration(value);
  };
  const everyMs = duration(every);
  const ttlMs = duration(lifetime);
  if (ttlMs <= everyMs) throw Error('lifetime must exceed the interval');
  return {
    policy: Object.freeze({ scope: 'local_preview', send: false, execute: false, acceptance: 'human' }),
    check: { name, target, spec },
    schedule: { every_ms: everyMs, ttl_ms: ttlMs },
  };
}

module.exports = { policyFor };
