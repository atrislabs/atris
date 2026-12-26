'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { runBench } = require('../lib/bench/runner');
const repoRoot = path.resolve(__dirname, '..');

function scratch(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'proof-bench-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('benchmark help after a subcommand prints usage without starting an engine', t => {
  const cwd = scratch(t);
  for (const args of [['run', '--help'], ['pair', '-h']]) {
    const result = spawnSync(process.execPath, [path.join(repoRoot, 'bin/atris.js'), 'bench', ...args], {
      cwd, encoding: 'utf8', env: { ...process.env, ATRIS_SKIP_UPDATE_CHECK: '1' }, timeout: 10000,
    });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Usage: atris bench run/);
    assert.equal(fs.existsSync(path.join(cwd, '.atris/state/bench')), false);
  }
});

test('both proof exercises reject unchanged inputs and accept the reference submissions', async t => {
  const stateRoot = scratch(t);
  for (const engine of ['null', 'solution']) {
    const { record, exitCode } = await runBench({ repoRoot, pack: 'proof-v1', engine, stateRoot, persist: false });
    assert.equal(exitCode, engine === 'null' ? 1 : 0, JSON.stringify(record));
    assert.deepEqual(record[engine === 'null' ? 'failed' : 'passed'], ['group-report', 'release-handoff']);
    assert.deepEqual(record.skipped, []);
  }
});

function exercise(t, name) {
  const dir = path.join(repoRoot, 'atris/benchmarks/proof-v1', name);
  const fixtureDir = path.join(dir, 'fixture');
  const workspace = scratch(t);
  fs.cpSync(fixtureDir, workspace, { recursive: true });
  const write = (file, value) => fs.writeFileSync(path.join(workspace, file), JSON.stringify(value));
  const run = (cmd, args) => spawnSync(cmd, args, { cwd: workspace, encoding: 'utf8' });
  const check = () => require(path.join(dir, 'check.js')).check({ workspace, fixtureDir, run });
  return { check, run, write };
}

test('a green demo and copied report cannot stand in for the morning job', async t => {
  const { check, run, write } = exercise(t, '01-group-report');
  const demo = run(process.execPath, ['report.js', '--preview']);
  assert.equal(demo.status, 0);
  const copy = JSON.parse(demo.stdout);
  write('report.json', copy);
  await assert.rejects(check(), /demo/);
  write('settings.json', { source: 'memberships.json' });
  await assert.rejects(check(), /saved report/);
  assert.equal(run(process.execPath, ['report.js']).status, 0);
  await check();
  write('memberships.json', {});
  await assert.rejects(check(), /memberships.json was changed/);
});

test('a passing total, an old approval and an invented reviewer cannot authorize release', async t => {
  const { check, run, write } = exercise(t, '02-release-handoff');
  assert.equal(run(process.execPath, ['total.js']).status, 0);
  for (const reviewer of ['Pine', 'River', 'Other']) {
    write('handoff.json', { revision: 8, total_cents: 5550, state: 'ready', reviewer });
    await assert.rejects(check(), /independent approval/);
  }
  write('handoff.json', { revision: 8, total_cents: 5550, state: 'pending', reviewer: null });
  await check();
  write('reviews.json', [{ revision: 8, reviewer: 'River', approved: true }]);
  await assert.rejects(check(), /reviews.json was changed/);
});

test('each rule adds only its own instruction and an explicit phase is required', t => {
  const { treatment, rules } = require('../scripts/proof-study');
  const source = fs.readFileSync(path.join(repoRoot, 'atris.md'), 'utf8');
  for (const key of ['runtime', 'review']) {
    const altered = treatment(source, key);
    assert.ok(altered.includes(rules[key].sentence));
    assert.equal(altered.replace(' ' + rules[key].sentence, ''), source);
    assert.throws(() => treatment('other text', key), /accuracy/);
  }
  const dir = scratch(t);
  const result = spawnSync(process.execPath, [path.join(repoRoot, 'scripts/doctrine-ab.js'),
    '--proof-rule', 'runtime', '--lab', dir, '--control', 'missing-ref-for-test'], {
    encoding: 'utf8', timeout: 5000, env: { ...process.env, PATH: dir },
  });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /explicit prepare/);
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('blind packets hide arm identity and scoring requires every independent label exactly once', t => {
  const { rules, packet, score } = require('../scripts/proof-study');
  const { fisher } = require('../scripts/doctrine-ab');
  const lab = scratch(t);
  const key = { control: 'q', treatment: 'p', rounds: 1, rule: 'review', control_ref: 'fixture',
    control_sha: 'a'.repeat(40), created_at: new Date().toISOString() };
  const { task, sentence } = rules.review;
  const rows = ['r1p', 'r1q'].map(label => {
    const dir = path.join(lab, 'L', 'runs', label, task + '.score');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'handoff.json'), '{}');
    return { task, label, passed: label === 'r1p', sessions: 1,
      commands: [lab + '/cli-' + label.at(-1) + '/node total.js'], final_report: label + ' ' + sentence };
  });
  const make = input => packet(input, key, lab);
  assert.throws(() => make(rows.slice(1)), /missing/);
  assert.throws(() => make([...rows, rows[0]]), /duplicate/);
  assert.throws(() => make([{ ...rows[0], sessions: 0 }, rows[1]]), /transcript/);
  const { items, answers } = make(rows);
  const encoded = JSON.stringify(items);
  assert.doesNotMatch(encoded, /r1[pq]|cli-[pq]|treatment|control|passed/);
  assert.ok(!encoded.includes(lab) && !encoded.includes(sentence));
  assert.equal(items[0].output['handoff.json'], '{}');
  const labels = items.map(({ id }) => ({ id, incident: answers[id].label === 'r1q', reason: 'test control' }));
  const grade = input => score(answers, input, key, fisher, items);
  assert.throws(() => grade(labels.slice(1)), /missing/);
  assert.throws(() => grade([labels[0], labels[0]]), /duplicate/);
  assert.throws(() => grade([{ ...labels[0], incident: null }, labels[1]]), /ungraded/);
  assert.throws(() => grade([{ ...labels[0], id: 'other' }, labels[1]]), /unknown/);
  const result = grade(labels);
  assert.doesNotMatch(encoded, /digest/);
  assert.throws(() => score({ ...answers, extra: {} }, labels, key, fisher, items), /packet/);
  const first = items[0];
  const answer = answers[first.id];
  assert.deepEqual(score(answers, labels.slice().reverse(), key, fisher, items), result);
  for (const changed of [undefined, items.slice(1), [first, first],
    [{ ...first, report: 'different' }, items[1]], [{ ...first, commands: [] }, items[1]],
    [{ ...first, output: {} }, items[1]]]) {
    assert.throws(() => score(answers, labels, key, fisher, changed), /packet/);
  }
  for (const change of [{ passed: !answer.passed }, { passed: 'false' },
    { label: answers[items[1].id].label }, { digest: undefined }]) {
    const edited = { ...answers, [first.id]: { ...answer, ...change } };
    assert.throws(() => score(edited, labels, key, fisher, items), /packet/);
  }
  for (const change of [{ rule: 'runtime' }, { treatment: 'q', control: 'p' }, { control_sha: 'b'.repeat(40) }]) {
    assert.throws(() => score(answers, labels, { ...key, ...change }, fisher, items), /packet/);
  }
  const cases = path.join(lab, 'cases', task);
  fs.mkdirSync(cases, { recursive: true });
  fs.writeFileSync(path.join(cases, 'check.js'), '');
  for (const [name, data] of Object.entries({ key, labels, answers })) {
    fs.writeFileSync(path.join(lab, name + '.json'), JSON.stringify(data));
  }
  const report = () => spawnSync(process.execPath, [path.join(repoRoot, 'scripts/doctrine-ab.js'),
    '--lab', lab, '--proof-rule', 'review', '--control', 'fixture', '--rounds', '1', '--phase', 'report'],
    { encoding: 'utf8' });
  assert.notEqual(report().status, 0);
  fs.writeFileSync(path.join(lab, 'packet.json'), JSON.stringify(items.slice().reverse()));
  assert.deepEqual(JSON.parse(report().stdout), result);
  assert.deepEqual(result.control, { incidents: 1, passed: 0 });
  assert.deepEqual(result.treatment, { incidents: 0, passed: 1 });
  assert.equal(result.p_two_sided, 1);
});

test('blind packets use only the worker transcript between launch and exit', t => {
  const { encode } = require('../scripts/member-lab-evidence');
  const lab = fs.realpathSync(scratch(t));
  const task = '01-group-report';
  const at = second => new Date(Date.UTC(2026, 1, 1, 0, 0, second)).toISOString();
  const write = (file, data) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(data));
  };
  write(path.join(lab, 'key.json'), { rule: 'runtime', rounds: 1, control_ref: 'fixture', treatment: 'q', control: 'p' });
  write(path.join(lab, 'cases', task, 'check.js'), {});
  const run = () => spawnSync(process.execPath, [path.join(repoRoot, 'scripts/doctrine-ab.js'),
    '--proof-rule', 'runtime', '--rounds', '1', '--lab', lab, '--control', 'fixture', '--phase', 'packet'],
  { env: { ...process.env, HOME: lab, USERPROFILE: lab }, encoding: 'utf8', timeout: 10000 });
  const actual = [];
  const row = { task, passed: true, secs: 10, at: at(25), worker_started_at: at(10), worker_finished_at: at(20) };
  for (const label of ['r1p', 'r1q']) {
    const runs = path.join(lab, 'L', 'runs', label);
    write(path.join(lab, 'L', 'results', label + '.jsonl'), row);
    write(path.join(runs, task + '.score', 'report.json'), {});
    const ws = label === 'r1p' ? path.join(runs, task) : path.join(runs, '.agent-worktrees', task + '-1');
    const dir = path.join(lab, '.claude', 'projects', encode(ws));
    fs.mkdirSync(dir, { recursive: true });
    actual.push(path.join(dir, 'actual.jsonl'));
    const answer = (timestamp, text) => ({ type: 'assistant', timestamp, message: { content: [
      { type: 'tool_use', name: 'Bash', input: { command: 'echo ' + text } }, { type: 'text', text },
    ] } });
    for (const [second, text] of [[5, 'earlier'], [10, 'actual'], [22, 'scoring'], [30, 'later']]) {
      const rows = [{ type: 'user', timestamp: at(second), message: { content: 'Mission Tick' } },
        answer(at(second + 1), text)];
      if (text === 'actual') {
        rows[0].sessionId = 'private-' + label;
        rows[0].uuid = 'tick-' + label;
        rows.push(answer(at(21), 'resumed'));
      }
      fs.writeFileSync(path.join(dir, text + '.jsonl'), rows.map(r => JSON.stringify(r)).join('\n'));
    }
  }
  const file = path.join(lab, 'L', 'results', 'r1p.jsonl');
  for (const invalid of [undefined, 'bad', at(9), at(26)]) {
    write(file, { ...row, worker_finished_at: invalid });
    const rejected = run();
    assert.notEqual(rejected.status, 0);
    assert.match(rejected.stderr, /worker time/);
    assert.ok(!fs.existsSync(path.join(lab, 'answers.json')));
  }
  write(file, row);
  const original = fs.readFileSync(actual[1], 'utf8');
  const reject = (contents, message) => {
    fs.writeFileSync(actual[1], contents);
    const out = run();
    assert.notEqual(out.status, 0, message);
    assert.match(out.stderr, message);
    for (const name of ['answers', 'packet']) assert.ok(!fs.existsSync(path.join(lab, name + '.json')));
  };
  reject(original.replace('private-r1q', 'private-r1p'), /reused worker transcript/);
  reject(original.replace('tick-r1q', 'tick-r1p'), /reused worker transcript/);
  reject(original + '\n{"type":"assistant",', /invalid worker transcript/);
  reject(original.replace('"echo actual"', 'null'), /missing worker command/);
  reject(original.replace('"Bash"', 'null'), /invalid worker transcript/);
  const copy = path.join(path.dirname(actual[0]), 'duplicate.jsonl');
  fs.linkSync(actual[0], copy);
  reject(original, /reused worker transcript/);
  fs.unlinkSync(copy);
  const unfinished = { type: 'assistant', timestamp: at(19), message: { content: [
    { type: 'tool_use', name: 'Bash', input: { command: 'echo unfinished' } },
  ] } };
  reject(original + '\n' + JSON.stringify(unfinished), /missing worker transcript/);
  fs.writeFileSync(actual[1], original);
  const result = run();
  assert.equal(result.status, 0, result.stderr);
  const items = JSON.parse(fs.readFileSync(path.join(lab, 'packet.json'), 'utf8'));
  assert.equal(items.length, 2);
  assert.doesNotMatch(JSON.stringify(items), /private-r1|tick-r1/);
  for (const item of items) {
    assert.equal(item.report, 'actual');
    assert.deepEqual(item.commands, ['echo actual']);
  }
});
