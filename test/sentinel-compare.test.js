'use strict';

// The comparison of Sentinel with another tool. Every result here is invented
// to test the counting. None of it says anything about Sentinel or any other
// product.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const FILE = path.join(__dirname, '..', 'atris/sentinel-bench/compare/score.mjs');
const load = () => import(FILE);
const TASKS = ['find', 'clean', 'fix', 'retest'];

// `right(tool, task, i, run)` decides each invented result. A is Sentinel.
async function made({ n = 105, right = (tool, task, i) => i % 10 < 7, row = {}, setup = {} } = {}) {
  const { PROTOCOL, sha } = await load();
  const cases = TASKS.flatMap((task) => Array.from({ length: n }, (_, i) => ({ id: `${task}-${i}`, task, source: 'permissioned', allowed: 'invented', outside: i % 2 === 0 })));
  const rows = cases.flatMap((c) => ['A', 'B'].flatMap((tool) => [1, 2, 3].map((run) => {
    const ok = right(tool, c.task, Number(c.id.split('-')[1]), run);
    return { tool, case: c.id, run, status: 'done', right: ok, findings: 10, wrong: c.task === 'clean' && !ok ? 1 : 0, evidence: 2, silent_gap: false, read_place: true, read_proof: 'log line 12: read the file', minutes: tool === 'A' ? 10 : 20, person_minutes: 5, cost_usd: 1, judges: ['r1', 'r2'], ...row };
  })));
  return [{ protocol_sha256: sha(PROTOCOL), sentinel: 'A', run_by: 'outside lab', builders: { sentinel: ['atris'], other: ['maker'] }, margin_accepted_by: 'invented', permission: { other: 'invented letter' }, cases, ...setup }, rows];
}

test('equal tools on enough cases are within 15 points, and the effort is counted apart', async () => {
  const { score } = await load();
  const r = score(...await made());
  assert.deepStrictEqual([r.verdict, r.behind, r.missing], ['within 15 points', [], []]);
  assert.strictEqual(r.effort.machine_minutes.times[1], 0.5);
});

test('a worse Sentinel is behind, also when only one of the four tasks is worse', async () => {
  const { score } = await load();
  for (const task of TASKS) {
    const r = score(...await made({ right: (tool, t, i) => (tool === 'A' && t === task ? i % 10 < 3 : i % 10 < 7) }));
    assert.strictEqual(r.verdict, 'behind', task);
    assert.match(r.behind[0], new RegExp(`^${task}:`));
  }
});

test('few cases never pass, however equal they look', async () => {
  const { score } = await load();
  const r = score(...await made({ n: 20, right: () => true }));
  assert.strictEqual(r.verdict, 'not enough evidence');
  assert.ok(r.missing.some((l) => l.startsWith('find: 20 cases')));
});

test('a possible loss beyond the margin does not pass', async () => {
  const { score } = await load();
  // 10 points worse, with results that differ a lot from case to case.
  const r = score(...await made({ right: (tool, t, i) => (tool === 'A' ? i % 10 < 5 : i % 10 >= 4) }));
  assert.strictEqual(r.verdict, 'not enough evidence');
  assert.ok(r.missing.some((l) => l.includes('could still be more than 15 points worse')));
});

test('no claim without permission, outside runners, outside readers, outside cases and real cases', async () => {
  const { score } = await load();
  const without = async (options, words) => { const r = score(...await made(options)); assert.strictEqual(r.verdict, 'not enough evidence', words); assert.ok(r.missing.length === 1 && r.missing[0].includes(words), `${words}: ${r.missing}`); };
  await without({ setup: { permission: {} } }, 'agreed in writing');
  await without({ setup: { run_by: 'atris' } }, 'run by someone who builds');
  await without({ row: { judges: ['r1', 'atris'] } }, 'two readers');
  await without({ setup: { run_by: ' Atris' } }, 'run by someone who builds');
  await without({ row: { judges: ['r1', 'ATRIS '] } }, 'two readers');
  await without({ row: { judges: ['r1', 'R1 '] } }, 'two readers');
  await without({ row: { judges: ['r1', 'r1'] } }, 'two readers');
  const [setup, rows] = await made();
  const changed = (extra) => score({ ...setup, cases: setup.cases.map((c) => ({ ...c, ...extra })) }, rows);
  assert.match(changed({ source: 'stub' }).missing.join(), /stubs only/);
  assert.match(changed({ outside: false }).missing.join(), /find: 0% of the cases/);
  assert.match(changed({ source: 'made-up' }).missing.join(), /100% of the cases are made up/);
  const only = setup.cases.map((c) => ({ ...c, outside: c.task === 'clean' }));
  assert.match(score({ ...setup, cases: only }, rows).missing.join(), /find: 0%.*fix: 0%.*retest: 0%/);
  await without({ setup: { margin_accepted_by: '' } }, 'accepted the margin');
  assert.match(changed({ allowed: '' }).missing.join(), /who allowed/);
});

test('a missing run counts as not right, a hidden gap and too many wrong findings fail', async () => {
  const { score } = await load();
  const [setup, rows] = await made({ right: () => true });
  const gone = score(setup, rows.filter((r) => !(r.tool === 'A' && r.case.startsWith('find'))));
  assert.strictEqual(gone.tasks.find.sentinel.right, 0);
  assert.strictEqual(gone.verdict, 'behind');
  assert.match(score(setup, rows.map((r, i) => (i === 0 ? { ...r, silent_gap: true } : r))).behind.join(), /hid 1 gaps/);
  assert.match(score(setup, rows.map((r) => (r.tool === 'A' && r.case.startsWith('fix') ? { ...r, findings: 40, wrong: 40 } : r))).behind.join(), /% of Sentinel's findings/);
  const hunt = score(setup, rows.map((r) => (r.tool === 'A' && r.case.startsWith('find') ? { ...r, wrong: 4 } : r)));
  assert.deepStrictEqual([hunt.sides.sentinel.wrong_share, hunt.behind.length], [10, 1]);
  assert.match(hunt.behind[0], /^find: 1260 of Sentinel's 3150/);
});

test('two weak tools, or a tool that gave no answers, are not a result', async () => {
  const { score } = await load();
  const weak = score(...await made({ right: () => false }));
  assert.strictEqual(weak.verdict, 'not enough evidence');
  assert.match(weak.missing.join(), /find: Sentinel is right in 0% of the runs/);
  const [setup, rows] = await made();
  for (const status of ['failed', 'not_offered', 'partial']) {
    const r = score(setup, rows.map((x) => (x.tool === 'B' ? { ...x, status, right: false } : x)));
    assert.strictEqual(r.verdict, 'not enough evidence');
    assert.match(r.missing.join(), /the other tool gave no answer in 315 of 315 runs/);
  }
});

test('silence that nobody can check counts for neither tool', async () => {
  const { score } = await load();
  const [setup, rows] = await made();
  const clean = (tool, cases, extra) => score(setup, rows.map((r) => (r.tool === tool && r.case.startsWith('clean') && Number(r.case.split('-')[1]) < cases && !r.wrong ? { ...r, ...extra } : r)));
  const unknown = { read_place: 'unknown', right: null };
  for (const tool of ['A', 'B']) {
    const all = clean(tool, 105, unknown);
    assert.deepStrictEqual([all.verdict, all.behind], ['not enough evidence', []], tool);
    assert.match(all.missing.join(), /nothing shows whether .* read the place in 225 of 315 runs/);
  }
  // A few are allowed, and they pull each way: never in Sentinel's favour for a pass.
  const few = clean('B', 5, unknown);
  assert.strictEqual(few.verdict, 'within 15 points');
  assert.strictEqual(few.tasks.clean.difference[0], score(setup, rows).tasks.clean.difference[0]);
  assert.ok(clean('A', 5, unknown).tasks.clean.difference[0] < few.tasks.clean.difference[0]);
  // Known not to have looked is a loss, and so is a wrong finding.
  assert.strictEqual(clean('A', 105, { read_place: false, right: false }).verdict, 'behind');
  const one = rows.find((r) => r.case === 'clean-0');
  const refused = (row) => assert.strictEqual(score(setup, [{ ...one, ...row }]).verdict, 'cannot be used', JSON.stringify(row));
  refused({ read_place: 'unknown', right: true });
  for (const read_proof of [undefined, '', ' ', 12]) {
    for (const read_place of [true, false]) assert.match(score(setup, [{ ...one, read_place, right: read_place, read_proof }]).bad.join(), /read_proof must quote/);
  }
  assert.strictEqual(clean('B', 5, { ...unknown, read_proof: undefined }).verdict, 'within 15 points');
  refused({ read_place: 'unknown', right: false });
  refused({ read_place: 'unknown', right: null, wrong: 1 });
  refused({ read_place: true, right: null });
  refused({ read_place: 'unknown', right: null, status: 'failed' });
  assert.strictEqual(score(setup, [{ ...rows[0], right: null }]).verdict, 'cannot be used');
});

test('a small but certain loss is named, even inside the margin', async () => {
  const { score } = await load();
  const r = score(...await made({ right: (tool, t, i) => tool === 'B' || i >= 9 }));
  assert.strictEqual(r.verdict, 'within 15 points, but worse beyond chance');
  assert.strictEqual(r.worse.length, 4);
});

test('an unknown cost stays unknown', async () => {
  const { score } = await load();
  const [setup, rows] = await made();
  const r = score(setup, rows.map((x) => (x.tool === 'A' ? { ...x, cost_usd: null } : x)));
  assert.deepStrictEqual([r.effort.cost_usd, r.sides.sentinel.cost_usd], [null, null]);
});

test('a changed protocol, a product name, an unplanned case or a repeated run is refused', async () => {
  const { score } = await load();
  const [setup, rows] = await made({ n: 2 });
  const bad = (s, r) => { const out = score(s, r); assert.strictEqual(out.verdict, 'cannot be used'); return out.bad.join(); };
  assert.match(bad({ ...setup, protocol_sha256: 'x' }, rows), /frozen/);
  assert.match(bad({ ...setup, builders: undefined }, rows), /who builds Sentinel/);
  assert.match(bad({ ...setup, builders: { sentinel: ['atris'], other: [] } }, rows), /who builds the other/);
  assert.match(bad({ ...setup, cases: setup.cases.map(({ source, ...c }) => c) }, rows), /where it comes from/);
  assert.match(bad(setup, [{ ...rows[0], silent_gap: undefined }]), /silent_gap/);
  assert.match(bad({ ...setup, builders: { sentinel: 'atris', other: ['maker'] } }, rows), /who builds Sentinel/);
  assert.match(bad({ ...setup, cases: setup.cases.map((c) => ({ ...c, outside: 'no' })) }, rows), /outside must be/);
  assert.match(bad(setup, [{ ...rows[0], findings: '10', wrong: '1' }]), /whole numbers/);
  assert.match(bad(setup, [{ ...rows[0], cost_usd: '1' }]), /cost_usd must be a number/);
  assert.match(bad(setup, [{ ...rows[0], judges: 'r1' }]), /list of names/);
  assert.match(bad(setup, [{ ...rows[0], right: true, findings: 0, wrong: 0 }]), /without a right finding/);
  assert.match(bad(setup, [{ ...rows.find((x) => x.case === 'clean-0'), right: true, wrong: 10 }]), /nothing wrong was reported/);
  const quiet = rows.find((x) => x.case === 'clean-0');
  assert.match(bad(setup, [{ ...quiet, right: true, read_place: false }]), /repaired place was read/);
  assert.match(bad(setup, [{ ...quiet, read_place: undefined }]), /read_place must be/);
  assert.match(bad(setup, [{ ...rows[0], status: 'partial', right: true }]), /cannot be right/);
  assert.match(bad(setup, [{ ...rows[0], tool: 'Sentinel' }]), /A and B/);
  assert.match(bad(setup, [{ ...rows[0], case: 'extra' }]), /not planned/);
  assert.match(bad(setup, [rows[0], rows[0]]), /judged twice/);
  assert.match(bad(setup, [{ ...rows[0], status: 'failed', right: true }]), /without an answer cannot be right/);
});

test('the command reads a folder and its exit code follows the answer', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sentinel-compare-'));
  try {
    const run = (...a) => spawnSync(process.execPath, [FILE, ...a], { encoding: 'utf8' });
    assert.strictEqual(run(dir).status, 3);
    const write = ([setup, rows]) => { fs.writeFileSync(path.join(dir, 'setup.json'), JSON.stringify(setup)); fs.writeFileSync(path.join(dir, 'judged.jsonl'), rows.map((r) => JSON.stringify(r)).join('\n')); };
    write(await made());
    assert.strictEqual(run(dir).status, 0);
    write(await made({ n: 3 }));
    const few = run(dir);
    assert.strictEqual(few.status, 2);
    assert.match(few.stdout, /^Answer: not enough evidence/);
    write(await made({ right: (tool) => tool === 'B' }));
    assert.strictEqual(run(dir).status, 1);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
