'use strict';

// What is open in the code after the newest AI review. A review that read only
// a part of the code, or ran out of budget, puts the problems it did not look
// at aside. Aside is still open: a problem is over when a review looked at it
// again and found it fixed, or read all of the code and its code was not there.

const path = require('path');
const health = require('./sentinel-health');

const readList = (dir, name) => { try { const l = health.readJson(path.join(dir, name), []); return Array.isArray(l) ? l : []; } catch { return []; } };
const MOST_UNITS = 10000; // a review keeps no more, and then something may be missing from its list

// Did this review read all there is to read?
function isWhole(meta, ledger) {
  return meta.run_status === 'complete' && !(meta.scope_paths || []).length && ledger.length < MOST_UNITS
    && ledger.length > 0 && ledger.every((u) => u && ['covered', 'candidate', 'not_applicable'].includes(u.status));
}

// Goes back to the last review that says something about this problem. Gone is
// only what a whole review came after and had no such code on its list.
function isGone(rec, dir) {
  const files = new Set((rec.trace || []).slice(-1).map((t) => t && t.file));
  const ids = new Set(rec.coverage_ids || []);
  const seen = new Set();
  while (dir && !seen.has(dir)) {
    seen.add(dir);
    let meta;
    try { meta = health.readJson(path.join(dir, 'run-metadata.json'), null); } catch { return false; }
    if (!meta || readList(dir, 'findings.json').some((r) => r && r.fingerprint === rec.fingerprint && r.verdict === 'confirmed')) return false;
    const ledger = meta.mode === 'recheck' ? [] : readList(dir, 'coverage-ledger.json');
    if (isWhole(meta, ledger)) return !ledger.some((u) => ids.has(u.coverage_id) || (u.starting_paths || []).some((f) => files.has(f)));
    dir = meta.prior_run && String(meta.prior_run);
  }
  return false;
}

// The problems put aside by this review that are still open.
function aside(last) {
  if (!last || !last.dir) return [];
  const here = new Set((last.records || []).map((r) => r && r.fingerprint));
  return readList(last.dir, 'carried-pending.json').filter((r) => r && r.verdict === 'confirmed' && r.fingerprint && !here.has(r.fingerprint) && here.add(r.fingerprint) && !isGone(r, last.dir));
}

// The records of a review with what it put aside.
const recordsOf = (last) => [...((last && last.records) || []), ...aside(last)];

module.exports = { isWhole, recordsOf };
