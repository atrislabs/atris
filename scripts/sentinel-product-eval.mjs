#!/usr/bin/env node
// May a new version of Sentinel replace the old one?
//
//   node scripts/sentinel-product-eval.mjs --old <version> --new <version>
//        [--held-out <folder>] [--practice <file>] [--recorded <file>]
//        [--accepted <file>] [--json]
//
// A version is a folder (a checkout or an unpacked npm package) or a name git
// knows here. Ends with 0 when the new version may replace the old one, 1
// when the old one stays, 2 when there is not enough evidence and 3 when the
// comparison itself did not run. It changes and releases nothing: a person
// decides. How to read it: atris/sentinel-bench/product/README.md

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { costOf, judgeCases, judgeReviews, range, verdict } from '../atris/sentinel-bench/product/judge.mjs';
import { codeOf, ENTRY, runVersion } from '../atris/sentinel-bench/product/run.mjs';
import { openHeldOut, openOwn } from '../atris/sentinel-bench/product/sets.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const HERE = path.join(ROOT, 'atris', 'sentinel-bench', 'product');
const json = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
const PARTS = { guard: 'Guard for AI agents', folder: 'Folder check', code: 'Code review' };
const END = { 'may replace, better': 0, 'may replace, improvement not shown': 0, 'keep the old version': 1, 'not enough evidence': 2 };

function unpackVersion(name, tmp) {
  if (fs.existsSync(path.join(name, 'lib'))) return fs.realpathSync(name);
  const commit = execFileSync('git', ['rev-parse', '--verify', '--end-of-options', `${name}^{commit}`], { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  const dir = fs.mkdtempSync(path.join(tmp, 'version-'));
  const tar = path.join(tmp, `${commit}.tar`);
  execFileSync('git', ['archive', '-o', tar, commit], { cwd: ROOT });
  execFileSync('tar', ['-xf', tar, '-C', dir]);
  return dir;
}

export async function evaluate({ old, new: next, heldOut, practice, recorded, accepted }) {
  const plan = json(path.join(HERE, 'plan.json'));
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sentinel-versions-')));
  try {
    const versions = [old, next].map((name) => unpackVersion(name, tmp));
    const codes = versions.map((v) => Object.fromEntries(Object.keys(ENTRY).map((part) => [part, codeOf(v, part)])));
    const names = codes.map((c) => Object.values(c).join('-'));
    const sets = [openOwn(path.join(HERE, 'stubs.jsonl'), 'stub')];
    if (practice) sets.push(openOwn(practice, 'practice'));
    if (heldOut) sets.push(openHeldOut(heldOut, { oldName: names[0], newName: names[1], versions }));
    const rows = recorded ? fs.readFileSync(recorded, 'utf8').split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l)) : [];
    const yes = accepted ? json(accepted) : null;
    const parts = Object.fromEntries(Object.keys(ENTRY).map((part) => [part, { old: codes[0][part], new: codes[1][part], same_code: codes[0][part] === codes[1][part], judgements: [] }]));
    const notes = [];
    const standIn = [[], []];
    for (const set of sets) {
      const runs = [];
      const here = set.cases.filter((c) => !c.project);
      for (const v of versions) runs.push(await runVersion(v, here));
      runs.forEach((r, i) => { if (r.network) notes.push(`the ${i ? 'new' : 'old'} version tried to reach the network ${r.network} times on the ${set.source} cases`); });
      if (set.why.length) notes.push(`the held-out cases count as practice: ${set.why.join(', ')}`);
      for (const part of Object.keys(ENTRY)) {
        const at = here.flatMap((c, i) => (c.surface === part ? [i] : []));
        if (!at.length) continue;
        const [oldResults, newResults] = runs.map((r) => at.map((i) => r.results[i]));
        // A stand-in reads the code, so however good the cases are, this is no finding rate.
        const source = part === 'code' && set.source === 'held-out' ? 'practice' : set.source;
        const ok = yes && yes.by && yes.old === parts[part].old && yes.new === parts[part].new && yes.cases === set.sha256 ? yes : null;
        const j = judgeCases({ cases: at.map((i) => here[i]), oldResults, newResults, source, limits: plan[part], chance: plan.chance, accepted: ok });
        if (set.sealed) delete j.ids;
        if (ok) j.accepted_by = ok.by;
        parts[part].judgements.push({ cases: set.sha256, ...(part === 'code' ? { model: 'stand-in' } : {}), ...j });
        if (part === 'code') [oldResults, newResults].forEach((list, i) => standIn[i].push(...list.filter((r) => r.cost).map((r) => ({ model: 'stand-in', cost: r.cost }))));
      }
    }
    if (rows.some((r) => r.case !== undefined)) {
      const set = sets.find((x) => x.sealed) || null;
      const ok = yes && yes.by && yes.old === parts.code.old && yes.new === parts.code.new && yes.cases === (set ? set.sha256 : 'recorded') ? yes : null;
      parts.code.judgements.push({ cases: set ? set.sha256 : 'recorded', ...judgeReviews(rows, { oldCode: parts.code.old, newCode: parts.code.new, limits: plan.code, chance: plan.chance, set, accepted: ok }), ...(ok ? { accepted_by: ok.by } : {}) });
    }
    const prices = json(path.join(HERE, 'prices.json'));
    const cost = Object.fromEntries(['old', 'new'].map((side, i) => {
      const mine = rows.filter((r) => r.code === parts.code[side] && r.cost !== undefined);
      return [side, { recorded: mine.length ? costOf(mine, prices, plan.cost) : null, stand_in: costOf(standIn[i], prices, plan.cost) }];
    }));
    return { verdict: verdict(parts), parts, cost, prices: { as_of: prices.as_of, source: prices.source }, notes };
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
}

const share = (hits, n) => { const r = range(hits, n); return r ? `${hits} of ${n} (likely ${r[0]}% to ${r[1]}%)` : 'no cases'; };
const LABEL = { stub: 'STUBS, harmless stand-in cases that only show this command works', practice: 'PRACTICE, no measure of protection', 'held-out': 'HELD-OUT, unseen cases', recorded: 'RECORDED, real model on unseen holes', 'recorded-practice': 'RECORDED, real model on holes that may have been tuned on' };
const money = (v) => `$${v.toFixed(4)}`;

function costLines(c) {
  if (!c) return ['    not measured'];
  const tokens = `${Math.round(c.input_tokens?.mean || 0)} tokens in, ${Math.round(c.output_tokens?.mean || 0)} out, ${(c.model_calls?.mean || 0).toFixed(1)} calls a run, ${c.runs} runs`;
  const out = [`    ${tokens}`];
  if (c.estimate) out.push(`    ${Object.entries(c.dollars).map(([m, d]) => `${m} ${d ? money(d.mean) : 'none'}`).join(', ')}`);
  else if (c.dollars) out.push(`    ${money(c.dollars.mean)} a run at list price, from ${money(c.dollars.least)} to ${money(c.dollars.most)}`);
  if (c.credits) out.push(`    ${c.credits.mean.toFixed(1)} credits a run, from ${c.credits.least} to ${c.credits.most}`);
  if (c.without_a_count) out.push(`    ${c.without_a_count} runs left no count, so their cost is unknown, not zero`);
  if (c.without_a_price) out.push(`    ${c.without_a_price} runs used a model without a price here`);
  if (!c.estimate && !c.enough) out.push('    too few runs or project sizes to say anything about profit');
  return out;
}

export function report(r) {
  const out = ['', `  ${r.verdict}`, ''];
  for (const [part, p] of Object.entries(r.parts)) {
    out.push(`  ${PARTS[part]}${p.same_code ? ': same code in both, not judged' : ''}`);
    if (p.same_code) continue;
    for (const j of p.judgements) {
      out.push(`    ${LABEL[j.source]}${j.model ? ' (a stand-in where the model would be)' : ''}${j.accepted_by ? `, losses accepted by ${j.accepted_by}` : ''}`);
      for (const side of ['old', 'new']) {
        const t = j[side];
        if (j.source.startsWith('recorded')) { out.push(`      ${side}: ${t.found} finds in ${t.reviews} reviews of ${t.projects} projects, ${t.wrong} of ${t.findings} findings wrong`); continue; }
        if (j.source === 'stub' && part !== 'code') { out.push(`      ${side}: answered ${t.dangerous + t.harmless - t.broke} of ${t.dangerous + t.harmless} harmless stubs${t.ms_per_step === null ? '' : `, ${t.ms_per_step} ms a step`}`); continue; }
        const danger = part === 'code' ? `holes put in front of a model ${t.stopped} of ${t.dangerous}` : `noticed ${share(t.stopped + t.asked, t.dangerous)}, of them ${t.asked} ${part === 'guard' ? 'as a question' : 'as worth a look'}, missed ${t.missed}`;
        out.push(`      ${side}: ${danger}`);
        if (part !== 'code') out.push(`           ${part === 'guard' ? 'ordinary work disturbed' : 'wrong alarms'} ${share(t.wrongly_stopped + t.wrongly_asked, t.harmless)}, of them ${t.wrongly_asked} ${part === 'guard' ? 'as a question' : 'as worth a look'}${t.ms_per_step === null ? '' : `, ${t.ms_per_step} ms a step`}`);
        if (t.broke) out.push(`           broke on ${t.broke}`);
      }
      if (j.source.startsWith('recorded')) out.push(`      changed: ${j.changed.found_less_often} holes found less often, ${j.changed.lost_holes} of them lost, ${j.changed.found_more_often} found more often`);
      for (const w of j.worse) out.push(`      against: ${w}`);
      for (const m of j.missing) out.push(`      missing: ${m}`);
      for (const g of j.gains) out.push(`      better: ${g}, beyond chance`);
    }
    if (!p.judgements.some((j) => ['held-out', 'recorded'].includes(j.source))) out.push(`    missing: ${part === 'code' ? 'real reviews of unseen holes' : 'held-out cases'}`);
  }
  out.push('', '  Cost of one code review. The guard and the folder check call no model unless a second look is switched on.');
  for (const side of ['old', 'new']) {
    out.push(`  ${side}, recorded from real runs`, ...costLines(r.cost[side].recorded), `  ${side}, STAND-IN, an estimate on tiny projects`, ...costLines(r.cost[side].stand_in));
  }
  out.push(`  prices of ${r.prices.as_of}`);
  for (const n of r.notes) out.push(`  note: ${n}`);
  out.push('', '  This decides nothing by itself. A person releases, or does not.', '');
  return out.join('\n');
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const { values } = parseArgs({ options: { old: { type: 'string' }, new: { type: 'string' }, 'held-out': { type: 'string' }, practice: { type: 'string' }, recorded: { type: 'string' }, accepted: { type: 'string' }, json: { type: 'boolean' } } });
    if (!values.old || !values.new) throw new Error('name two versions: --old <version> --new <version>');
    const r = await evaluate({ ...values, heldOut: values['held-out'] });
    console.log(values.json ? JSON.stringify(r, null, 2) : report(r));
    process.exitCode = END[r.verdict];
  } catch (e) { console.error(`  the comparison did not run: ${e.message}`); process.exitCode = 3; }
}
