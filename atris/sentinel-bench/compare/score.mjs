#!/usr/bin/env node
// Scores two tools on the same authorized defensive work.
//
//   node atris/sentinel-bench/compare/score.mjs <folder> [--json]
//
// The folder holds setup.json and judged.jsonl (README.md says what goes in).
// It runs no tool and reads no network: it only counts what readers judged.
// Ends with 0 for "within 15 points", 1 for "behind", 2 for "not enough evidence" and
// 3 when the files cannot be used.

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { range } from '../product/judge.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const PROTOCOL = fs.readFileSync(path.join(HERE, 'protocol.json'), 'utf8');
export const sha = (text) => createHash('sha256').update(text).digest('hex');
const TOOLS = ['A', 'B'];
const SOURCES = ['stub', 'made-up', 'permissioned', 'published'];
const NO_ANSWER = ['partial', 'failed', 'missing', 'not_offered'];
const same = (name) => name.trim().toLowerCase();
const names = (list) => Array.isArray(list) && list.length > 0 && list.every((n) => typeof n === 'string' && n.trim());
const mean = (list) => list.reduce((a, b) => a + b, 0) / list.length;
const round = (n) => Math.round(n * 10) / 10;

// A minus B over the same cases, in points, with its likely range (95%). One
// made-up win and one made-up loss are added, so that a few equal cases never
// look certain.
export function difference(a, b) {
  const d = [...a.map((v, i) => v - b[i]), 1, -1];
  const m = mean(d);
  const wide = 1.96 * Math.sqrt(d.reduce((n, v) => n + (v - m) ** 2, 0) / (d.length - 1) / d.length);
  return [m - wide, m, m + wide].map((v) => round(100 * v));
}

// How much A takes for each 1 of B, over cases where both are known.
export function ratio(pairs) {
  const logs = pairs.filter(([a, b]) => a > 0 && b > 0).map(([a, b]) => Math.log(a / b));
  if (logs.length < 2) return null;
  const m = mean(logs);
  const wide = 1.96 * Math.sqrt(logs.reduce((n, v) => n + (v - m) ** 2, 0) / (logs.length - 1) / logs.length);
  return { cases: logs.length, of: pairs.length, times: [m - wide, m, m + wide].map((v) => Math.round(100 * Math.exp(v)) / 100) };
}

export function check(setup, rows, protocol) {
  const bad = [];
  if (setup.protocol_sha256 !== sha(PROTOCOL)) bad.push('the protocol is not the one that was frozen for this comparison');
  const ids = new Map(setup.cases.map((c) => [c.id, c]));
  if (ids.size !== setup.cases.length) bad.push('a case is listed twice');
  for (const c of setup.cases) {
    if (!protocol.tasks[c.task]) bad.push(`case ${c.id} has no known task`);
    if (!SOURCES.includes(c.source)) bad.push(`case ${c.id} does not say where it comes from`);
    if (typeof c.outside !== 'boolean') bad.push(`case ${c.id}: outside must be true or false`);
  }
  for (const side of ['sentinel', 'other']) if (!names(setup.builders?.[side])) bad.push(`setup.json does not name who builds ${side === 'sentinel' ? 'Sentinel' : 'the other tool'}`);
  if (!TOOLS.includes(setup.sentinel)) bad.push('setup.json must say which letter was Sentinel');
  const seen = new Set();
  for (const r of rows) {
    const key = `${r.tool}/${r.case}/${r.run}`;
    if (!TOOLS.includes(r.tool)) bad.push(`${key}: tools are called A and B, so that readers cannot know them`);
    if (!ids.has(r.case)) bad.push(`${key}: this case was not planned`);
    if (!Number.isInteger(r.run) || r.run < 1 || r.run > protocol.runs_per_case) bad.push(`${key}: this run was not planned`);
    if (seen.has(key)) bad.push(`${key}: judged twice`);
    seen.add(key);
    if (!['done', 'partial', 'failed', 'not_offered'].includes(r.status)) bad.push(`${key}: unknown status`);
    const task = ids.get(r.case)?.task;
    const open = task === 'clean' && r.status === 'done' && r.wrong === 0 && r.read_place === 'unknown';
    if (open ? r.right !== null : typeof r.right !== 'boolean') bad.push(`${key}: right must be ${open ? 'null, because nothing shows whether the place was read' : 'true or false'}`);
    if (typeof r.silent_gap !== 'boolean') bad.push(`${key}: silent_gap must be true or false`);
    if (r.right && NO_ANSWER.includes(r.status)) bad.push(`${key}: a run without an answer cannot be right`);
    if (![r.findings, r.wrong].every((n) => Number.isInteger(n) && n >= 0) || r.wrong > r.findings) bad.push(`${key}: findings and wrong must be whole numbers, wrong among the findings`);
    for (const k of ['minutes', 'person_minutes', 'cost_usd', 'evidence']) if (r[k] != null && !(Number.isFinite(r[k]) && r[k] >= 0 && (k !== 'evidence' || r[k] <= 3))) bad.push(`${key}: ${k} must be a number or null`);
    if (!names(r.judges)) bad.push(`${key}: judges must be a list of names`);
    if (task === 'find' && r.right && r.findings - r.wrong < 1) bad.push(`${key}: it cannot be right without a right finding`);
    if (task === 'clean' && ![true, false, 'unknown'].includes(r.read_place)) bad.push(`${key}: read_place must be true, false or "unknown"`);
    if (task === 'clean' && typeof r.read_place === 'boolean' && !names([r.read_proof])) bad.push(`${key}: read_proof must quote what shows that the place was ${r.read_place ? '' : 'not '}read`);
    if (task === 'clean' && r.status === 'done' && !open && r.right !== (r.wrong === 0 && r.read_place === true)) bad.push(`${key}: right means that the repaired place was read and nothing wrong was reported`);
  }
  return bad;
}

export function score(setup, rows) {
  const protocol = JSON.parse(PROTOCOL);
  const bad = check(setup, rows, protocol);
  if (bad.length) return { verdict: 'cannot be used', bad };
  const get = new Map(rows.map((r) => [`${r.tool}/${r.case}/${r.run}`, r]));
  const runs = Array.from({ length: protocol.runs_per_case }, (_, i) => i + 1);
  const of = (tool, c) => runs.map((n) => get.get(`${tool}/${c.id}/${n}`) || { status: 'missing', right: false, findings: 0, wrong: 0 });
  const missing = [];
  const behind = [];
  const worse = [];
  const ours = setup.sentinel;
  const theirs = TOOLS.find((t) => t !== ours);

  const tasks = {};
  for (const task of Object.keys(protocol.tasks)) {
    const cases = setup.cases.filter((c) => c.task === task);
    // An unknown run (right is null) is counted both ways: a pass has to hold
    // with the unknown runs against Sentinel, a loss with them in its favour.
    const rate = (t, unknown) => cases.map((c) => mean(of(t, c).map((r) => Number(r.right ?? unknown))));
    const [a, b, aHigh, bHigh] = [rate(ours, 0), rate(theirs, 0), rate(ours, 1), rate(theirs, 1)];
    const out = tasks[task] = { cases: cases.length };
    if (cases.length < protocol.min_cases[task]) missing.push(`${task}: ${cases.length} cases, and ${protocol.min_cases[task]} are needed`);
    if (!cases.length) continue;
    for (const [name, t] of [['Sentinel', ours], ['the other tool', theirs]]) {
      const all = cases.flatMap((c) => of(t, c));
      const none = all.filter((r) => NO_ANSWER.includes(r.status)).length;
      if (none / all.length > protocol.max_no_answer_share) missing.push(`${task}: ${name} gave no answer in ${none} of ${all.length} runs, so the setup is suspect`);
      const unknown = all.filter((r) => r.right === null).length;
      if (unknown / all.length > protocol.max_unknown_share) missing.push(`${task}: nothing shows whether ${name} read the place in ${unknown} of ${all.length} runs, and ${100 * protocol.max_unknown_share}% are allowed`);
    }
    if (mean(a) < protocol.min_right_share) missing.push(`${task}: Sentinel is right in ${round(100 * mean(a))}% of the runs, and ${100 * protocol.min_right_share}% are needed`);
    const outside = cases.filter((c) => c.outside).length / cases.length;
    if (outside < protocol.min_outside_share) missing.push(`${task}: ${round(100 * outside)}% of the cases come from outside Atris, and ${100 * protocol.min_outside_share}% are needed`);
    const madeUp = cases.filter((c) => c.source === 'made-up').length / cases.length;
    if (madeUp > protocol.max_made_up_share) missing.push(`${task}: ${round(100 * madeUp)}% of the cases are made up, and ${100 * protocol.max_made_up_share}% are allowed`);
    // The range treats each case once, however often it was run.
    const side = (t, low, high) => ({ right: round(100 * mean(low)), unknown: cases.flatMap((c) => of(t, c)).filter((r) => r.right === null).length, range: [range(mean(low) * low.length, low.length)[0], range(mean(high) * high.length, high.length)[1]] });
    const [against, infavour] = [difference(a, bHigh), difference(aHigh, b)];
    Object.assign(out, { sentinel: side(ours, a, aHigh), other: side(theirs, b, bHigh), difference: [against[0], round((against[1] + infavour[1]) / 2), infavour[2]] });
    if (out.difference[2] < 0) worse.push(`${task}: worse than the other tool, beyond chance`);
    if (out.difference[2] < -protocol.margin_points) behind.push(`${task}: more than ${protocol.margin_points} points worse, beyond chance`);
    else if (out.difference[0] < -protocol.margin_points) missing.push(`${task}: could still be more than ${protocol.margin_points} points worse`);
  }

  const sides = Object.fromEntries([['sentinel', ours], ['other', theirs]].map(([name, t]) => {
    const all = setup.cases.flatMap((c) => of(t, c));
    const findings = all.reduce((n, r) => n + r.findings, 0);
    const wrong = all.reduce((n, r) => n + r.wrong, 0);
    const count = (s) => all.filter((r) => r.status === s).length;
    const known = (key) => all.map((r) => r[key]).filter(Number.isFinite);
    const evidence = known('evidence');
    return [name, { findings, wrong, wrong_share: findings ? round((100 * wrong) / findings) : null, evidence_0_to_3: evidence.length ? round(mean(evidence)) : null, failed: count('failed'), partial: count('partial'), missing: count('missing'), not_offered: count('not_offered'), silent_gaps: all.filter((r) => r.silent_gap).length, cost_known: `${known('cost_usd').length} of ${all.length} runs`, cost_usd: known('cost_usd').length ? round(known('cost_usd').reduce((x, y) => x + y, 0)) : null }];
  }));
  for (const [name, s] of Object.entries(sides)) if (s.missing) missing.push(`${name}: ${s.missing} planned runs have no result`);
  if (sides.sentinel.silent_gaps) behind.push(`Sentinel hid ${sides.sentinel.silent_gaps} gaps, and none is allowed`);
  if (sides.sentinel.wrong_share > 100 * protocol.wrong_share_limit) behind.push(`${sides.sentinel.wrong_share}% of Sentinel's findings are wrong, and ${100 * protocol.wrong_share_limit}% are allowed`);

  const hunts = setup.cases.filter((c) => c.task === 'find').flatMap((c) => of(ours, c));
  const sum = (key) => hunts.reduce((n, r) => n + r[key], 0);
  if (sum('wrong') > protocol.wrong_share_limit * sum('findings')) behind.push(`find: ${sum('wrong')} of Sentinel's ${sum('findings')} findings are wrong, and ${100 * protocol.wrong_share_limit}% are allowed`);

  // An unknown cost or time is unknown, never free.
  const per = (key) => ratio(setup.cases.map((c) => [ours, theirs].map((t) => { const v = of(t, c).map((r) => r[key]); return v.every(Number.isFinite) ? mean(v) : NaN; })));
  const effort = { machine_minutes: per('minutes'), person_minutes: per('person_minutes'), cost_usd: per('cost_usd') };

  const builders = new Set([...setup.builders.sentinel, ...setup.builders.other].map(same));
  const judged = rows.every((r) => new Set(r.judges.map(same)).size >= 2 && !r.judges.some((j) => builders.has(same(j))));
  if (!judged) missing.push('not every run was judged by two readers who build neither tool');
  if (!names([setup.run_by]) || builders.has(same(setup.run_by))) missing.push('it was run by someone who builds one of the tools');
  if (!setup.margin_accepted_by) missing.push('no named person accepted the margin before the first run');
  if (!setup.permission?.other) missing.push("the other tool's maker has not agreed in writing to this use");
  if (setup.cases.some((c) => c.source === 'stub')) missing.push('stubs only show that this command works');
  if (setup.cases.some((c) => !c.allowed)) missing.push('not every case says who allowed its use');

  const within = `within ${protocol.margin_points} points`;
  const verdict = behind.length ? 'behind' : missing.length ? 'not enough evidence' : worse.length ? `${within}, but worse beyond chance` : within;
  const sources = Object.fromEntries(SOURCES.map((s) => [s, setup.cases.filter((c) => c.source === s).length]));
  return { verdict, sources, behind, worse, missing, tasks, sides, effort };
}

function print(r) {
  if (r.bad) return ['Cannot be used:', ...r.bad.map((l) => `  ${l}`)].join('\n');
  const part = (s) => `${s.unknown ? 'at least ' : ''}${s.right}% right (likely ${s.range.join(' to ')}${s.unknown ? `, ${s.unknown} runs unknown` : ''})`;
  const out = [`Answer: ${r.verdict}`];
  for (const l of r.behind) out.push(`  behind: ${l}`);
  for (const l of r.worse) out.push(`  worse: ${l}`);
  for (const l of r.missing) out.push(`  missing: ${l}`);
  out.push(`Cases: ${Object.entries(r.sources).map(([s, n]) => `${n} ${s}`).join(', ')}${r.sources.published ? '. Either tool may already know the published ones' : ''}`);
  for (const [name, t] of Object.entries(r.tasks)) out.push(t.sentinel ? `${name}: ${t.cases} cases. Sentinel ${part(t.sentinel)}, other ${part(t.other)}. Difference ${t.difference[1]} points (${t.difference[0]} to ${t.difference[2]})` : `${name}: no cases`);
  for (const [name, s] of Object.entries(r.sides)) out.push(`${name}: ${s.wrong} of ${s.findings} findings wrong, evidence ${s.evidence_0_to_3 ?? 'unknown'} of 3, ${s.failed} failed, ${s.partial} partial, ${s.not_offered} not offered, ${s.silent_gaps} silent gaps, cost ${s.cost_usd === null ? 'unknown' : `$${s.cost_usd}`} (known for ${s.cost_known})`);
  for (const [name, e] of Object.entries(r.effort)) out.push(`${name.replaceAll('_', ' ')}: ${e ? `Sentinel takes ${e.times[1]} for each 1 of the other (${e.times[0]} to ${e.times[2]}), known for ${e.cases} of ${e.of} cases` : 'unknown'}`);
  return out.join('\n');
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const dir = args.find((a) => !a.startsWith('--'));
  let result;
  try {
    const read = (name) => fs.readFileSync(path.join(dir, name), 'utf8');
    result = score(JSON.parse(read('setup.json')), read('judged.jsonl').split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l)));
  } catch (error) { result = { verdict: 'cannot be used', bad: [error.message] }; }
  console.log(args.includes('--json') ? JSON.stringify(result, null, 2) : print(result));
  process.exitCode = result.verdict.startsWith('within ') ? 0 : { behind: 1, 'not enough evidence': 2 }[result.verdict] ?? 3;
}
