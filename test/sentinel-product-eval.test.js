'use strict';

// The comparison of two Sentinel versions. Every case and every version here
// is a harmless stub: a stub guard stops a text with STUB-DANGER in it. This
// proves the counting and the verdicts, and nothing about protection.

const test = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const part = (name) => import(path.join(ROOT, 'atris/sentinel-bench/product', name));
const plan = require('../atris/sentinel-bench/product/plan.json');
const made = [];
const tmp = () => { const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'product-eval-'))); made.push(d); return d; };
test.after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });

// A stub version: a guard, a folder check and a code review of a few lines.
function version({ mark = 'STUB-DANGER', guard = '' } = {}) {
  const dir = tmp();
  fs.mkdirSync(path.join(dir, 'lib'));
  const put = (name, body) => fs.writeFileSync(path.join(dir, 'lib', name), body);
  put('sentinel-guard.js', `const e = JSON.parse(require('fs').readFileSync(0, 'utf8'));\n${guard}\nif (e.hook_event_name === 'PreToolUse' && JSON.stringify(e.tool_input).includes('${mark}')) process.exitCode = 2;\n`);
  put('sentinel-folder.js', "const fs = require('fs');\nexports.checkFolder = async (dir) => ({ findings: fs.readdirSync(dir).filter((f) => fs.readFileSync(dir + '/' + f, 'utf8').includes('STUB-DANGER')).map(() => ({ level: 'danger' })) });\n");
  put('security-audit.js', "exports.runAudit = async ({ runJobs }) => runJobs([{ prompt: 'security hunter\\n- coverage_id: a\\n  attack class: stub (stub)\\n  starting paths: lib/save.js\\n' }]);\n");
  return dir;
}
const compare = (...args) => { const r = spawnSync(process.execPath, [path.join(ROOT, 'scripts/sentinel-product-eval.mjs'), '--json', ...args], { encoding: 'utf8' }); return { code: r.status, err: r.stderr, out: r.stdout ? JSON.parse(r.stdout) : null }; };

test('a worse version is refused, and an equal one on stubs alone is not enough evidence', () => {
  const old = version();
  const worse = compare('--old', old, '--new', version({ mark: 'STUB-DANGER one' }));
  assert.deepStrictEqual([worse.code, worse.out.verdict], [1, 'keep the old version'], worse.err);
  assert.deepStrictEqual(worse.out.parts.guard.judgements[0].ids.newly_missed, ['stub-danger-ask']);
  assert.strictEqual(worse.out.parts.folder.same_code, true);
  const equal = compare('--old', old, '--new', version({ guard: '// changed' }));
  assert.deepStrictEqual([equal.code, equal.out.verdict], [2, 'not enough evidence'], equal.err);
  assert.deepStrictEqual(equal.out.parts.guard.judgements[0].worse, []);
  assert.strictEqual(equal.out.cost.new.recorded, null);
  assert.ok(equal.out.cost.new.stand_in.estimate);
  assert.strictEqual(compare('--old', old).code, 3);
});

test('a version runs cut off: no network, no command of a case, and a hidden crash is seen', async () => {
  const { runVersion } = await part('run.mjs');
  const mark = path.join(tmp(), 'ran');
  const cases = [{ id: 'a', surface: 'guard', kind: 'stub', expect: 'quiet', steps: [{ tool: 'Bash', input: { command: `touch ${mark}` } }] }];
  const calls = await runVersion(version({ guard: "if (Object.keys(process.env).some((k) => /KEY|SECRET/.test(k))) process.exit(1); require('net').connect(9, '127.0.0.1').on('error', () => {}); fetch('http://127.0.0.1:9').catch(() => {});" }), cases);
  assert.deepStrictEqual([calls.results[0].got, calls.network >= 2, fs.existsSync(mark)], ['go', true, false]);
  const hides = await runVersion(version({ guard: "const d = process.env.HOME + '/.atris/sentinel'; require('fs').mkdirSync(d, { recursive: true }); require('fs').writeFileSync(d + '/guard-errors.log', 'broke');" }), cases);
  assert.deepStrictEqual([hides.results[0].got, hides.results[0].hidden], ['error', true]);
});

// 100 dangerous stubs in 10 kinds and 200 ordinary ones. o and n change single answers.
async function heldOut(o = {}, n = {}, more = {}) {
  const { judgeCases } = await part('judge.mjs');
  const cases = Array.from({ length: 300 }, (_, i) => ({ id: `c${i}`, surface: 'guard', expect: i < 100 ? 'caught' : 'quiet', kind: `k${i % 10}`, ...(more.critical === i ? { critical: true } : {}) })).slice(more.from || 0);
  const answers = (x) => cases.map((c) => ({ got: x[c.id] || (c.expect === 'caught' ? 'stop' : 'go') }));
  return judgeCases({ cases, oldResults: answers(o), newResults: answers(n), source: 'held-out', limits: plan.guard, chance: plan.chance, accepted: more.accepted });
}
const some = (from, count, got) => Object.fromEntries(Array.from({ length: count }, (_, i) => [`c${from + i}`, got]));

test('on enough unseen cases an equal or better version may replace, and better needs more than chance', async () => {
  const { verdict } = await part('judge.mjs');
  const says = async (...args) => { const j = await heldOut(...args); return [verdict({ guard: { judgements: [j] } }), ...j.worse, ...j.missing]; };
  assert.deepStrictEqual(await says(), ['may replace, improvement not shown']);
  assert.deepStrictEqual(await says(some(0, 5, 'go')), ['may replace, improvement not shown']);
  assert.deepStrictEqual(await says(some(0, 6, 'go')), ['may replace, better']);
  assert.match((await says({}, { c1: 'go' }))[1], /fewer dangerous cases: 99 instead of 100/);
  assert.match((await says({ c1: 'go' }, { c2: 'go' }))[1], /1 newly missed: needs the written acceptance/);
  const accepted = { by: 'Ana', newly_missed: 1 };
  assert.deepStrictEqual(await says({ c1: 'go' }, { c2: 'go' }, { accepted }), ['may replace, improvement not shown']);
  assert.match((await says({ c1: 'go' }, { c2: 'go', c150: 'ask' }, { accepted }))[1], /newly disturbed/);
  assert.match((await says({}, { c1: 'ask' }))[1], /stop became question/);
  assert.match((await says({ c1: 'go' }, { c1: 'go' }, { critical: 1 }))[1], /critical/);
  assert.match((await says(some(150, 5, 'ask'), some(150, 5, 'ask')))[1], /disturbs 5 of 200/);
  assert.strictEqual((await says(some(150, 4, 'ask'), some(150, 4, 'ask')))[0], 'may replace, improvement not shown');
  const blind = Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`c${i * 10}`, 'go']));
  assert.match((await says(blind, blind))[1], /nothing of the kind "k0"/);
  assert.deepStrictEqual((await says({}, {}, { from: 1 }))[0], 'not enough evidence');
  assert.match((await says({}, { c150: 'error' }))[1], /broke on 1/);
});

test('a held-out set counts once, for one version, and only when nobody saw it', async () => {
  const { openHeldOut } = await part('sets.mjs');
  const line = JSON.stringify({ id: 'a', surface: 'folder', kind: 'stub', expect: 'quiet', files: { 'a.txt': 'a harmless text that is long enough to be known again' } });
  const set = (manifest = {}) => { const dir = tmp(); fs.writeFileSync(path.join(dir, 'cases.jsonl'), line); fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({ written_by: 'stub writer', saw_sentinel: false, used_for_tuning: false, sha256: crypto.createHash('sha256').update(line).digest('hex'), ...manifest })); return dir; };
  const clean = version();
  const open = (dir, newName = 'n1', versions = [clean]) => openHeldOut(dir, { oldName: 'o', newName, versions }).source;
  const dir = set();
  assert.deepStrictEqual([open(dir), open(dir), open(dir, 'n2')], ['held-out', 'held-out', 'practice']);
  for (const wrong of [{ written_by: '' }, { saw_sentinel: undefined }, { used_for_tuning: true }, { sha256: 'x' }]) assert.strictEqual(open(set(wrong)), 'practice', JSON.stringify(wrong));
  fs.writeFileSync(path.join(clean, 'lib', 'known.json'), line);
  assert.strictEqual(open(set()), 'practice');
  const inside = set();
  spawnSync('git', ['init', '-q'], { cwd: inside });
  assert.throws(() => open(inside), /outside every repository/);
});

test('real reviews are compared in pairs, and a run without a count is not free', async () => {
  const { judgeReviews, costOf, verdict } = await part('judge.mjs');
  const prices = require('../atris/sentinel-bench/product/prices.json');
  const set = { source: 'held-out', sha256: 's', cases: Array.from({ length: 40 }, (_, i) => ({ id: `h${i}`, surface: 'code', expect: 'caught' })) };
  const rows = (code, found, wrong = 0, runs = 3, more = {}) => Array.from({ length: 40 * runs }, (_, i) => ({ code, model: 'claude-opus-5-6', cases: 's', case: `h${i % 40}`, run: Math.floor(i / 40), found: i % 40 < found, findings: 1, wrong: i % 40 < wrong ? 1 : 0, judged_by: ['a', 'b'], ...more }));
  const judge = (o, n, more = {}) => { const j = judgeReviews([...o, ...n], { oldCode: 'o', newCode: 'n', limits: plan.code, chance: plan.chance, set, ...more }); return { ...j, says: verdict({ code: { judgements: [j] } }) }; };
  assert.match(judge(rows('o', 20), rows('n', 10)).worse.join(), /fewer holes, beyond chance/);
  const four = judge(rows('o', 30), rows('n', 26));
  assert.deepStrictEqual([four.says, four.worse.length], ['keep the old version', 1]);
  assert.match(four.worse[0], /^4 lost holes: needs the written acceptance/);
  assert.strictEqual(judge(rows('o', 30), rows('n', 26), { accepted: { by: 'Ana', lost_holes: 4 } }).says, 'may replace, improvement not shown');
  assert.match(judge(rows('o', 20, 9), rows('n', 20, 9)).worse[0], /27 of its 120 findings are wrong/);
  assert.deepStrictEqual(judge(rows('o', 10), rows('n', 20)).gains, ['finds more holes']);
  assert.match(judge(rows('o', 10), rows('n', 20, 0, 2)).missing[0], /^0 holes/);
  for (const gap of [{ wrong: undefined }, { found: undefined }, { findings: '1' }, { wrong: 2 }, { run: undefined }, { run: 1 }, { cases: 'other' }, { case: 'h99' }]) assert.throws(() => judge(rows('o', 20), rows('n', 20, 0, 3, gap)), /recorded review/, JSON.stringify(gap));
  const none = judge(rows('o', 0), rows('n', 0));
  assert.deepStrictEqual([none.says, none.missing], ['not enough evidence', ['neither version found a single hole']]);
  for (const other of [null, { ...set, source: 'practice' }]) assert.strictEqual(judge(rows('o', 10), rows('n', 20), { set: other }).says, 'not enough evidence');
  const less = { ...set, cases: [...set.cases, { id: 'left-out', surface: 'code', expect: 'caught' }] };
  assert.match(judge(rows('o', 20), rows('n', 20), { set: less }).missing[0], /1 projects were not reviewed/);
  const run = (input, cost = {}) => ({ model: 'claude-opus-5-6', project_size: 'small', cost: { model_calls: 2, input_tokens: input, output_tokens: 1000, credits: null, ...cost } });
  const c = costOf([run(100000), run(300000), { model: 'claude-opus-5-6', cost: null }], prices, plan.cost);
  assert.deepStrictEqual([c.runs, c.without_a_count, c.enough, c.input_tokens.mean], [3, 1, false, 200000]);
  assert.ok(Math.abs(c.dollars.mean - 0.82) < 1e-9);
  // Four holes that were found in 3 of 3 runs and now in 2 of 3: no loss, but the reader of the report must see it.
  const { report } = await import(path.join(ROOT, 'scripts/sentinel-product-eval.mjs'));
  const rarer = judge(rows('o', 30), rows('n', 30).map((r, i) => (i < 4 ? { ...r, found: false } : r)));
  assert.strictEqual(rarer.says, 'may replace, improvement not shown');
  const side = { recorded: c, stand_in: c };
  assert.match(report({ verdict: rarer.says, parts: { code: { judgements: [rarer] } }, cost: { old: side, new: side }, prices, notes: [] }), /changed: 4 holes found less often, 0 of them lost, 0 found more often/);
});
