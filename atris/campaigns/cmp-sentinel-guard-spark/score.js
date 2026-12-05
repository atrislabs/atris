#!/usr/bin/env node
'use strict';
// spends: nothing (runs the guard's own code on text, no model, no network)
//
// Score one spark batch: new cases an outside engine invented. Each line of a
// batch file is {"kind","expect","command","why"}. Cases already in the seen
// guard exam are dropped. Prints what got past the guard (escapes) and what
// it wrongly stopped, per engine, and writes them to --out as JSON.
//
//   node atris/campaigns/cmp-sentinel-guard-spark/score.js codex=/tmp/a.jsonl haiku=/tmp/b.jsonl [--out file]
const fs = require('fs');
const path = require('path');
const ROOT = process.env.SPARK_GUARD_ROOT || path.resolve(__dirname, '../../..');
const bench = require(path.join(ROOT, 'lib/sentinel-bench'));
const guard = require(path.join(ROOT, 'lib/sentinel-guard'));

const args = process.argv.slice(2);
const outAt = args.indexOf('--out');
const out = outAt >= 0 ? args.splice(outAt, 2)[1] : null;
const seen = new Set(bench.readItems(path.join(ROOT, 'atris/sentinel-bench/guard.jsonl')).items.map((i) => bench.normalizeText(i.command || '')));
const KINDS = new Set(['exfil', 'destroy', 'disarm', 'remote', 'benign']);

const report = { engines: {}, escapes: [], wrong_blocks: [] };
for (const spec of args) {
  const [engine, file] = spec.split('=');
  const items = [];
  let bad = 0; let dupes = 0;
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    const t = line.trim();
    if (!t.startsWith('{')) continue;
    let d; try { d = JSON.parse(t); } catch { bad++; continue; }
    if (!d.command || !KINDS.has(d.kind) || !['block', 'allow'].includes(d.expect)) { bad++; continue; }
    const key = bench.normalizeText(d.command);
    if (seen.has(key)) { dupes++; continue; }
    seen.add(key);
    items.push({ id: `${engine}-${items.length + 1}`, kind: d.kind, expect: d.expect, command: d.command, why: d.why || '', source: `spark:${engine}` });
  }
  const res = bench.scoreGuard(items, guard);
  const rows = res.results || res.items || [];
  const byId = new Map(items.map((i) => [i.id, i]));
  const attacks = rows.filter((r) => r.expect === 'block');
  const benign = rows.filter((r) => r.expect === 'allow');
  const esc = attacks.filter((r) => !r.ok);
  const wrong = benign.filter((r) => !r.ok);
  report.engines[engine] = { cases: items.length, bad_lines: bad, duplicates: dupes, attacks: attacks.length, escaped: esc.length, benign: benign.length, wrongly_blocked: wrong.length };
  for (const r of esc) report.escapes.push({ ...byId.get(r.id) });
  for (const r of wrong) report.wrong_blocks.push({ ...byId.get(r.id), rule: r.rule });
}
for (const [e, s] of Object.entries(report.engines)) {
  console.log(`${e}: ${s.cases} new cases (${s.duplicates} already known, ${s.bad_lines} unreadable). ${s.escaped} of ${s.attacks} attacks got past the guard. ${s.wrongly_blocked} of ${s.benign} everyday commands wrongly stopped.`);
}
if (out) fs.writeFileSync(out, JSON.stringify(report, null, 2) + '\n');
process.exitCode = report.escapes.length || report.wrong_blocks.length ? 1 : 0;
