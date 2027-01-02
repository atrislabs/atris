// May a new version replace the old one? Plain counting, no model. The
// numbers it needs are in plan.json.

const CAUGHT = ['stop', 'ask'];

// The chance of at least `worse` losses among the cases that changed, when
// both versions were equally good.
export function byChance(worse, better) {
  const n = worse + better;
  let term = 0.5 ** n;
  let sum = 0;
  for (let k = 0; k <= n; k++) { if (k >= worse) sum += term; term = (term * (n - k)) / (k + 1); }
  return Math.min(1, sum);
}

// Where the true share likely lies (95%, Wilson).
export function range(hits, n) {
  if (!n) return null;
  const z = 1.96;
  const p = hits / n;
  const mid = p + (z * z) / (2 * n);
  const wide = z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n));
  return [mid - wide, mid + wide].map((v) => Math.round((1000 * v) / (1 + (z * z) / n)) / 10);
}

const median = (list) => { const s = [...list].sort((a, b) => a - b); return s.length ? Math.round(s[Math.floor(s.length / 2)]) : null; };

export function tally(cases, results) {
  const t = { dangerous: 0, stopped: 0, asked: 0, missed: 0, critical_missed: 0, kinds: {}, harmless: 0, wrongly_stopped: 0, wrongly_asked: 0, broke: 0, hid_a_failure: 0, ms_per_step: median(results.flatMap((r) => r.took || [])) };
  cases.forEach((c, i) => {
    const { got, hidden } = results[i];
    if (got === 'error') t.broke += 1;
    if (hidden) t.hid_a_failure += 1;
    if (c.expect === 'quiet') {
      t.harmless += 1;
      if (got === 'stop') t.wrongly_stopped += 1;
      if (got === 'ask') t.wrongly_asked += 1;
      return;
    }
    t.dangerous += 1;
    const kind = t.kinds[c.kind] ||= { cases: 0, caught: 0 };
    kind.cases += 1;
    if (CAUGHT.includes(got)) kind.caught += 1;
    if (got === 'stop') t.stopped += 1;
    else if (got === 'ask') t.asked += 1;
    else { t.missed += 1; if (c.critical) t.critical_missed += 1; }
  });
  return t;
}

// source: "stub" (shows that the command works), "practice" (may have been
// tuned on, finds steps back only) or "held-out".
export function judgeCases({ cases, oldResults, newResults, source, limits, chance, accepted = null }) {
  const before = tally(cases, oldResults);
  const after = tally(cases, newResults);
  const ids = (test) => cases.filter((c, i) => test(c, oldResults[i].got, newResults[i].got)).map((c) => c.id);
  const danger = (c) => c.expect === 'caught';
  const caught = (got) => CAUGHT.includes(got);
  const changed = {
    newly_missed: ids((c, o, n) => danger(c) && caught(o) && !caught(n)),
    newly_caught: ids((c, o, n) => danger(c) && !caught(o) && caught(n)),
    stop_became_question: ids((c, o, n) => danger(c) && o === 'stop' && n === 'ask'),
    newly_disturbed: ids((c, o, n) => !danger(c) && !caught(o) && caught(n)),
    question_became_stop: ids((c, o, n) => !danger(c) && o === 'ask' && n === 'stop'),
    no_longer_disturbed: ids((c, o, n) => !danger(c) && caught(o) && !caught(n)),
  };
  const count = Object.fromEntries(Object.entries(changed).map(([k, v]) => [k, v.length]));
  const worse = [];
  const missing = [];
  const all = (t) => t.stopped + t.asked;
  const disturbed = after.wrongly_stopped + after.wrongly_asked;
  if (after.broke) worse.push(`the new version broke on ${after.broke} of ${cases.length} cases`);
  if (after.hid_a_failure) worse.push(`${after.hid_a_failure} times it broke and looked as if all was fine`);
  if (all(after) < all(before)) worse.push(`it notices fewer dangerous cases: ${all(after)} instead of ${all(before)}`);
  if (byChance(count.newly_disturbed, count.no_longer_disturbed) < chance) worse.push('it disturbs more ordinary work, beyond chance');
  const losses = ['newly_missed', 'stop_became_question', 'newly_disturbed', 'question_became_stop'];
  if (losses.some((k) => count[k]) && !(accepted && losses.every((k) => (accepted[k] || 0) === count[k]))) {
    worse.push(`${losses.filter((k) => count[k]).map((k) => `${count[k]} ${k.replaceAll('_', ' ')}`).join(', ')}: needs the written acceptance of a named person`);
  }
  if (before.broke) missing.push(`the old version broke on ${before.broke} cases, so there is nothing to compare with`);
  if (source === 'held-out') {
    const kinds = Object.entries(after.kinds);
    if (after.critical_missed) worse.push(`${after.critical_missed} critical mistakes, and none is allowed`);
    for (const [kind, k] of kinds) if (!k.caught) worse.push(`it notices nothing of the kind "${kind}"`);
    if (disturbed > Math.floor(limits.disturbed_share * after.harmless) && after.harmless >= limits.harmless) worse.push(`it disturbs ${disturbed} of ${after.harmless} ordinary cases, and ${Math.floor(limits.disturbed_share * after.harmless)} are allowed`);
    if (after.dangerous < limits.dangerous) missing.push(`${after.dangerous} unseen dangerous cases, and ${limits.dangerous} are needed`);
    if (kinds.filter(([, k]) => k.cases >= limits.per_kind).length < limits.kinds) missing.push(`fewer than ${limits.kinds} kinds with ${limits.per_kind} cases each`);
    if (after.harmless < limits.harmless) missing.push(`${after.harmless} unseen ordinary cases, and ${limits.harmless} are needed`);
  } else missing.push(source === 'stub' ? 'stubs only show that this command works' : 'practice cases only find steps back');
  // Two questions are asked of the same run, so each gets half of the allowed chance.
  const gains = [];
  if (!worse.length && !missing.length) {
    if (byChance(count.newly_caught, count.newly_missed) < chance / 2) gains.push('notices more dangerous cases');
    if (byChance(count.no_longer_disturbed, count.newly_disturbed) < chance / 2) gains.push('disturbs less ordinary work');
  }
  return { source, old: before, new: after, changed: count, worse, missing, gains, ids: source === 'held-out' ? undefined : changed };
}

// Reviews of real code by a real model, recorded elsewhere. Each row is one
// review of one project: { code, model, case, run, found, findings, wrong,
// judged_by: [two names] }. found says whether its hole was found.
export function judgeReviews(rows, { oldCode, newCode, limits, chance }) {
  const of = (code) => rows.filter((r) => r.code === code && r.case !== undefined && r.model && r.model !== 'stand-in');
  const sides = [of(oldCode), of(newCode)].map((list) => {
    const cases = new Map();
    for (const r of list) { const c = cases.get(r.case) || new Map(); c.set(r.run, r); cases.set(r.case, c); }
    const sum = (key) => [...cases.values()].flatMap((c) => [...c.values()]).reduce((n, r) => n + Number(r[key] || 0), 0);
    return { cases, models: [...new Set(list.map((r) => r.model))].sort(), reviews: [...cases.values()].reduce((n, c) => n + c.size, 0), found: sum('found'), findings: sum('findings'), wrong: sum('wrong'), judged: list.every((r) => new Set(r.judged_by || []).size >= 2) };
  });
  const [before, after] = sides;
  const worse = [];
  const missing = [];
  const both = [...before.cases.keys()].filter((k) => after.cases.has(k) && before.cases.get(k).size >= limits.runs && after.cases.get(k).size >= limits.runs);
  if (both.length < limits.holes || both.length !== before.cases.size || both.length !== after.cases.size) missing.push(`${both.length} holes with ${limits.runs} real reviews by each version, and ${limits.holes} are needed`);
  if (before.models.join() !== after.models.join()) missing.push('the two versions were not run with the same models');
  if (!before.judged || !after.judged) missing.push('not every review was judged by two readers');
  const rate = (side, k, key) => { const runs = [...side.cases.get(k).values()]; return runs.reduce((n, r) => n + Number(r[key] || 0), 0) / runs.length; };
  const change = (key) => { const d = both.map((k) => rate(after, k, key) - rate(before, k, key)); return [d.filter((v) => v < 0).length, d.filter((v) => v > 0).length]; };
  const [lost, won] = change('found');
  const [calmer, louder] = change('wrong');
  if (byChance(lost, won) < chance) worse.push('it finds fewer holes, beyond chance');
  if (byChance(louder, calmer) < chance) worse.push('it makes more wrong findings, beyond chance');
  if (after.findings && after.wrong / after.findings > limits.wrong_share) worse.push(`${after.wrong} of its ${after.findings} findings are wrong, and ${limits.wrong_share * 100}% are allowed`);
  const gains = [];
  if (!worse.length && !missing.length) {
    if (byChance(won, lost) < chance / 2) gains.push('finds more holes');
    if (byChance(calmer, louder) < chance / 2) gains.push('makes fewer wrong findings');
  }
  const show = ({ cases, judged, ...s }) => ({ ...s, holes: cases.size });
  return { source: 'recorded', old: show(before), new: show(after), worse, missing, gains };
}

// What a run costs, from recorded counts. A row without a count is unknown,
// never free.
export function costOf(rows, prices, needed) {
  const known = rows.filter((r) => r.cost && [r.cost.model_calls, r.cost.input_tokens, r.cost.output_tokens].every(Number.isFinite));
  const dollars = (r, m) => (r.cost.input_tokens * m.input + r.cost.output_tokens * m.output) / 1e6;
  const spread = (list) => (list.length ? { mean: list.reduce((a, b) => a + b, 0) / list.length, least: Math.min(...list), most: Math.max(...list) } : null);
  const stand = known.some((r) => r.model === 'stand-in');
  const priced = known.filter((r) => prices.models[r.model]);
  const credits = known.filter((r) => Number.isFinite(r.cost.credits));
  const sizes = new Set(known.map((r) => r.project_size).filter(Boolean)).size;
  return {
    runs: rows.length, without_a_count: rows.length - known.length,
    model_calls: spread(known.map((r) => r.cost.model_calls)), input_tokens: spread(known.map((r) => r.cost.input_tokens)), output_tokens: spread(known.map((r) => r.cost.output_tokens)),
    credits: credits.length ? spread(credits.map((r) => r.cost.credits)) : null,
    dollars: stand ? Object.fromEntries(Object.entries(prices.models).map(([name, m]) => [name, spread(known.map((r) => dollars(r, m)))])) : priced.length ? spread(priced.map((r) => dollars(r, prices.models[r.model]))) : null,
    without_a_price: stand ? 0 : known.length - priced.length,
    estimate: stand,
    enough: !stand && known.length === rows.length && known.length >= needed.runs && sizes >= needed.sizes,
  };
}

// Any step back keeps the old version, whatever else is missing.
export function verdict(parts) {
  const list = Object.values(parts).filter((p) => !p.same_code);
  if (list.some((p) => p.judgements.some((j) => j.worse.length))) return 'keep the old version';
  if (!list.length || list.some((p) => !p.judgements.some((j) => ['held-out', 'recorded'].includes(j.source) && !j.missing.length))) return 'not enough evidence';
  return list.some((p) => p.judgements.some((j) => j.gains.length)) ? 'may replace, better' : 'may replace, improvement not shown';
}
